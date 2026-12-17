#!/usr/bin/env node
'use strict';

/**
 * moshuo-video-publish 统一入口：一条视频同时发布到抖音 / 视频号 / B 站。
 *
 *   node cli.js login    [--platform douyin|channels|bili|all]
 *   node cli.js check    [--platform all] [--json]
 *   node cli.js plan     --video <mp4> [--title ..] [--tags a,b] [--desc ..] [--platforms douyin,channels,bili] [--json]
 *   node cli.js publish  --video <mp4> [同上] [--cover png] [--draft] [--dry-run] [--force] [--retry-uncertain] [--json]
 *   node cli.js publish  --manifest batch.json [--json]
 *   node cli.js status   [--json]
 *   node cli.js list-remote --platform douyin|channels|bili
 *
 * 零 npm 依赖（仅复用本机 playwright-core 与 Chrome）。所有路径支持 `~` 与 ${ENV} 展开。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('./lib/core');
const stateLib = require('./lib/state');
const { expandHome } = require('./lib/browser');

const PLATFORM_MODULES = {
  douyin: require('./lib/platforms/douyin'),
  channels: require('./lib/platforms/channels'),
  bili: require('./lib/platforms/bili'),
};

const DEFAULT_CONFIG_PATH = path.join(__dirname, 'config.json');
const EXIT = {
  OK: 0, ARG: 2, FAILED: 1, NEED_LOGIN: 10, LOCKED: 11, UNCERTAIN: 12, PARTIAL: 3,
};
/** 适配器状态 → 账本状态 */
const STATUS_MAP = {
  UPLOADED: 'published', ALREADY_ON_DOUYIN: 'published', ALREADY_ON_CHANNELS: 'published', ALREADY_ON_BILI: 'published',
  SAVED_DRAFT: 'draft',
  UNCERTAIN: 'uncertain',
};

/* ------------------------------------------------------------------ 参数 */

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
  const positional = [];
  const flags = {};
  for (let i = cmd === 'help' ? 0 : 1; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, positional, flags };
}

const flagBool = (v, dflt = false) => (v === undefined || v === true ? (v === true ? true : dflt) : String(v).toLowerCase() !== 'false');

function emit(payload, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return;
  }
  if (payload && payload.message && typeof payload.message === 'string') {
    console.log(payload.message);
    return;
  }
  console.log(JSON.stringify(payload, null, 2));
}

/* ------------------------------------------------------------------ 配置 */

function deepMerge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function platformDefaults(id, home) {
  const base = `~/.moshuo-video-publish`;
  return {
    enabled: true,
    profileDir: `${base}/profiles/${id}`,
    storageStateFile: `${base}/storage/${id}-storage-state.json`,
    artifactsDir: `${base}/artifacts/${id}`,
    headless: false,
    proxyServer: '',
    declaration: core.PLATFORMS[id].declaration,
    requireDeclaration: true,
    collectionName: '',
    requireCollection: false,
    publishMode: 'publish',
    uploadTimeoutMs: id === 'bili' ? 600000 : (id === 'channels' ? 1800000 : 300000),
    loginTimeoutMs: 300000,
    realtimeVerifyTimeoutMs: 180000,
    // 风控保护：每日发布上限、当日尝试上限（熔断）。视频号新号对高频最敏感，默认更保守
    dailyLimit: id === 'channels' ? 3 : 5,
    maxAttemptsPerDay: 4,
    limits: { ...core.PLATFORMS[id].limits },
    descFooter: '',
    defaultTags: [],
    autoTagBlacklist: undefined,
  };
}

/**
 * 加载配置：默认值 → config.json → 环境变量路径覆盖；全部路径做 ~/${ENV} 展开。
 */
function loadConfig(flags) {
  const cfgPath = expandHome(flags.config || process.env.MOSHUO_VIDEO_PUBLISH_CONFIG || DEFAULT_CONFIG_PATH);
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }
  const home = os.homedir();
  const base = {
    stateFile: '~/.moshuo-video-publish/state.json',
    lockFile: '~/.moshuo-video-publish/publish.lock',
    headless: false,
    timeZone: 'Asia/Shanghai',
    platformIntervalSeconds: '60-180',
    videoIntervalSeconds: 20,
    continueOnError: true,
    platforms: {},
  };
  const cfg = deepMerge(base, fileCfg);
  cfg.chromePath = process.env.MOSHUO_CHROME_PATH || cfg.chromePath || '';
  for (const id of core.PLATFORM_ORDER) {
    cfg.platforms[id] = {
      ...platformDefaults(id, home),
      chromePath: cfg.chromePath,
      headless: cfg.headless,
      proxyServer: cfg.proxyServer || '',
      ...(cfg.platforms && cfg.platforms[id] ? cfg.platforms[id] : {}),
    };
  }
  // 路径展开
  for (const k of ['stateFile', 'lockFile']) cfg[k] = expandHome(cfg[k]);
  for (const id of core.PLATFORM_ORDER) {
    const p = cfg.platforms[id];
    for (const k of ['profileDir', 'storageStateFile', 'artifactsDir', 'chromePath']) if (p[k]) p[k] = expandHome(p[k]);
  }
  cfg._configPath = cfgPath;
  cfg._configExists = fs.existsSync(cfgPath);
  return cfg;
}

function enabledPlatforms(cfg, requested) {
  const list = requested && requested.length ? requested : [...core.PLATFORM_ORDER];
  return list.filter(id => {
    if (!cfg.platforms[id] || cfg.platforms[id].enabled === false) return false;
    return true;
  });
}

/* ------------------------------------------------------------------ 资产与元数据 */

/**
 * 根据命令行/清单条目解析资产，并为每个目标平台生成元数据。
 */
function buildPlan(cfg, item) {
  const asset = core.resolveAsset({
    video: item.video,
    vertical: item.vertical,
    horizontal: item.horizontal,
    cover: item.cover,
    portraitCover: item.portraitCover,
    landscapeCover: item.landscapeCover,
    publishTxt: item.publishTxt,
    title: item.title,
    tags: item.tags,
    description: item.description != null ? item.description : item.desc,
  });
  const platforms = core.parsePlatformList(item.platforms);
  const metas = {};
  const videos = {};
  const collections = {};
  for (const id of platforms) {
    const pc = cfg.platforms[id];
    collections[id] = item.collection != null ? String(item.collection) : (pc.collectionName || '');
    metas[id] = core.formatMeta(id, {
      rawTitle: asset.input.rawTitle,
      description: asset.input.description,
      tags: asset.input.tags,
      shortTitle: item.shortTitle,
      limits: pc.limits,
      descFooter: item.footer != null ? String(item.footer) : pc.descFooter,
      defaultTags: pc.defaultTags && pc.defaultTags.length ? pc.defaultTags : [asset.id],
    });
    videos[id] = core.selectVideoForPlatform(asset, id);
  }
  return { asset, platforms, metas, videos, collections };
}

function platformView(cfg, plan, id) {
  const m = plan.metas[id];
  const v = plan.videos[id];
  const pc = cfg.platforms[id];
  return {
    platform: id,
    label: core.PLATFORMS[id].label,
    title: m.title,
    titleLength: Array.from(m.title).length,
    titleTruncated: m.titleTruncated,
    shortTitle: m.shortTitle || undefined,
    tags: m.tags,
    descriptionLength: Array.from(m.description).length,
    videoPath: v.videoPath,
    videoVariant: v.variant,
    videoFallback: v.fallback,
    cover: id === 'bili' ? (plan.asset.landscapeCoverPath || plan.asset.coverPath) : (plan.asset.portraitCoverPath || plan.asset.coverPath),
    declaration: pc.declaration,
    collectionName: plan.collections[id] || undefined,
  };
}

/* ------------------------------------------------------------------ 读取清单 */

function loadManifest(manifestPath) {
  const p = path.resolve(expandHome(String(manifestPath)));
  if (!fs.existsSync(p)) throw new Error(`清单文件不存在：${p}`);
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const list = Array.isArray(raw) ? raw : (raw.videos || raw.items || []);
  if (!Array.isArray(list) || list.length === 0) throw new Error('清单里没有 videos 条目');
  const defaults = Array.isArray(raw) ? {} : (raw.defaults || {});
  return {
    path: p,
    items: list.map((it, idx) => ({ ...defaults, ...it, _index: idx + 1, video: path.resolve(path.dirname(p), expandHome(String(it.video || ''))) })),
  };
}

/* ------------------------------------------------------------------ 命令：login */

async function cmdLogin(cfg, flags) {
  const ids = enabledPlatforms(cfg, core.parsePlatformList(flags.platform || 'all'));
  if (flags.platform && String(flags.platform).toLowerCase() !== 'all' && ids.length === 0) {
    emit({ ok: false, message: `平台「${flags.platform}」已在配置中禁用或不存在。` }, flagBool(flags.json));
    return EXIT.ARG;
  }
  const timeoutMs = Number(flags.timeout || 300) * 1000;
  const results = [];
  let code = EXIT.OK;
  for (const id of ids) {
    const mod = PLATFORM_MODULES[id];
    const res = await mod.loginInteractive(cfg.platforms[id], {
      timeoutMs,
      onQrReady: qr => console.error(`[${mod.label}] 二维码截图：${qr.qrPath || '（未截到，请直接在浏览器窗口扫码）'}\n[${mod.label}] 登录页截图：${qr.fullPagePath || '-'}`),
      onQrRefreshed: qr => console.error(`[${mod.label}] 二维码已刷新：${qr.qrPath || '请在浏览器窗口中扫码'}`),
      onNeed2fa: () => console.error(`[${mod.label}] 检测到短信/安全二次验证，请在弹出的 Chrome 窗口内完成验证…`),
      onScanned: () => console.error(`[${mod.label}] 已扫码，请在手机上确认登录…`),
    });
    console.error(`[${mod.label}] ${res.message}`);
    results.push({ platform: id, label: mod.label, ...res });
    if (!res.ok) code = res.status === 'LOGIN_TIMEOUT' ? EXIT.FAILED : EXIT.NEED_LOGIN;
  }
  const okCount = results.filter(r => r.ok).length;
  emit({
    ok: okCount === results.length,
    status: okCount === results.length ? 'ALL_LOGGED_IN' : (okCount > 0 ? 'PARTIAL' : 'LOGIN_FAILED'),
    results,
    message: `登录完成：${results.map(r => `${r.label}${r.ok ? '✅' : '❌'}`).join(' ')}${okCount < results.length ? '；未成功的平台请重新执行 login --platform <id>' : ''}`,
  }, flagBool(flags.json));
  return code;
}

/* ------------------------------------------------------------------ 命令：check */

async function cmdCheck(cfg, flags) {
  const ids = enabledPlatforms(cfg, core.parsePlatformList(flags.platform || 'all'));
  const results = [];
  for (const id of ids) {
    const mod = PLATFORM_MODULES[id];
    const res = await mod.checkLogin(cfg.platforms[id], { headless: flagBool(flags.headless, cfg.headless) });
    results.push({ platform: id, label: mod.label, ...res });
    console.error(`[${mod.label}] ${res.message}`);
  }
  const allOk = results.every(r => r.loggedIn);
  emit({ ok: allOk, status: allOk ? 'ALL_LOGGED_IN' : 'NEED_LOGIN', results }, flagBool(flags.json));
  return allOk ? EXIT.OK : EXIT.NEED_LOGIN;
}

/* ------------------------------------------------------------------ 命令：list-remote */

async function cmdListRemote(cfg, flags) {
  const ids = enabledPlatforms(cfg, core.parsePlatformList(flags.platform || 'all'));
  const results = [];
  for (const id of ids) {
    const mod = PLATFORM_MODULES[id];
    const res = await mod.listRemoteWorks(cfg.platforms[id], { headless: flagBool(flags.headless, cfg.headless) });
    results.push({ platform: id, label: mod.label, ...res });
  }
  const needLogin = results.some(r => r.status === 'NEED_LOGIN');
  emit({ ok: !needLogin, status: needLogin ? 'NEED_LOGIN' : 'OK', results }, true);
  return needLogin ? EXIT.NEED_LOGIN : EXIT.OK;
}

/* ------------------------------------------------------------------ 命令：plan */

async function cmdPlan(cfg, flags) {
  if (!flags.video) {
    emit({ ok: false, message: '用法：node cli.js plan --video <mp4> [--title ..] [--tags a,b] [--desc ..] [--platforms douyin,channels,bili]' }, flagBool(flags.json, true));
    return EXIT.ARG;
  }
  const plan = buildPlan(cfg, flags);
  const views = plan.platforms.map(id => platformView(cfg, plan, id));
  const warnings = [];
  for (const v of views) {
    if (v.videoFallback) warnings.push(`${v.label}：未找到${v.videoVariant === 'vertical' ? '竖版' : '横版'}变体，将使用主视频 ${v.videoPath}`);
    if (!v.cover) warnings.push(`${v.label}：未找到封面，将由平台自动截帧`);
  }
  emit({
    ok: true,
    status: 'PLAN_OK',
    id: plan.asset.id,
    platforms: views,
    warnings,
    message: views.map(v => `【${v.label}】${v.titleLength}字｜${v.shortTitle ? `短标题「${v.shortTitle}」｜` : ''}#${v.tags.join(' #')}｜${v.videoVariant}`).join('\n'),
  }, flagBool(flags.json, true));
  return EXIT.OK;
}

/* ------------------------------------------------------------------ 命令：publish */

async function sha256Of(file) {
  try {
    return await stateLib.computeFileSha256(file);
  } catch {
    return '';
  }
}

function mapStatus(adapterStatus) {
  return STATUS_MAP[adapterStatus] || 'failed';
}

/**
 * 对一条资产执行多平台发布，返回 { results, anyOk, allOk, needLogin, uncertain }。
 */
async function publishOne(cfg, item, flags, state) {
  const plan = buildPlan(cfg, item);
  const sha256 = await sha256Of(plan.asset.videoPath);
  const key = stateLib.assetKey(sha256, item.key);
  const asset = { ...plan.asset, sha256, title: plan.asset.input.rawTitle };
  const dryRun = flagBool(flags['dry-run']);
  const force = flagBool(flags.force);
  const retryUncertain = flagBool(flags['retry-uncertain']);
  const continueOnError = flagBool(flags['continue-on-error'], cfg.continueOnError !== false);
  // 平台间隔取随机区间（如 "60-180"），避免每次都在固定秒数后切下一个平台
  const iv = core.parseIntervalSeconds(flags.interval != null ? flags.interval : cfg.platformIntervalSeconds, { min: 30, max: 30 });
  const intervalMs = (iv.min + Math.random() * Math.max(0, iv.max - iv.min)) * 1000;
  const results = [];

  const targets = plan.platforms.filter(id => enabledPlatforms(cfg, [id]).length > 0);
  if (targets.length === 0) {
    return { key, results: [], anyOk: false, allOk: false, needLogin: false, uncertain: false, skippedAll: true, message: '目标平台均已被配置禁用。' };
  }

  for (let i = 0; i < targets.length; i++) {
    const id = targets[i];
    const mod = PLATFORM_MODULES[id];
    const meta = plan.metas[id];
    const video = plan.videos[id];
    const label = core.PLATFORMS[id].label;
    const decision = dryRun ? { action: 'run', reason: 'DRY_RUN' } : stateLib.decidePlatformAction(state, key, id, { force, retryUncertain, dryRun });

    if (decision.action !== 'run') {
      results.push({ platform: id, label, ok: decision.action === 'skip', action: decision.action, status: decision.action === 'skip' ? 'SKIPPED' : 'BLOCKED_UNCERTAIN', reason: decision.reason, itemId: decision.record && decision.record.itemId, url: decision.record && decision.record.url, message: `${label}：${decision.reason}` });
      if (decision.action === 'blocked' && !continueOnError) break;
      continue;
    }

    // 熔断与每日上限（干跑不计）：当天该平台出现风控信号或达尝试上限即停发；达每日发布上限即跳过
    if (!dryRun && !flagBool(flags['ignore-fuse'])) {
      const pc = cfg.platforms[id];
      const today = stateLib.countTodayByPlatform(state, id, cfg.timeZone);
      const fuse = stateLib.decideFuse(today, pc);
      if (fuse.tripped) {
        results.push({ platform: id, label, ok: false, action: 'fused', status: 'SKIPPED_FUSE', reason: fuse.reason, message: `${label}：${fuse.reason}（可用 --ignore-fuse 强制继续）` });
        console.error(`[${label}] ⛔ ${fuse.reason}`);
        continue;
      }
      const dailyLimit = Number(flags['daily-limit'] != null ? flags['daily-limit'] : (pc.dailyLimit || 0));
      if (dailyLimit > 0 && today.published >= dailyLimit) {
        const reason = `今日该平台已发布 ${today.published} 条，达到每日上限 ${dailyLimit}`;
        results.push({ platform: id, label, ok: true, action: 'skipped', status: 'SKIPPED_DAILY_LIMIT', reason, message: `${label}：${reason}` });
        console.error(`[${label}] ⏭️ ${reason}`);
        continue;
      }
    }

    const adapterCfg = {
      ...cfg.platforms[id],
      limits: { ...core.PLATFORMS[id].limits, ...(cfg.platforms[id].limits || {}) },
      collectionName: plan.collections[id],
    };
    let res;
    try {
      res = await mod.publishVideo(adapterCfg, { ...asset, videoPath: video.videoPath }, meta, {
        dryRun,
        draft: flagBool(flags.draft),
        skipRemoteDedup: flagBool(flags['skip-remote-dedup']),
        headless: flagBool(flags.headless, cfg.headless),
      });
    } catch (err) {
      res = { ok: false, status: 'UNHANDLED_ERROR', message: String(err && err.message ? err.message : err), stack: err && err.stack };
    }

    const ledgerStatus = dryRun ? null : mapStatus(res.status);
    if (ledgerStatus) {
      stateLib.recordResult(state, key, asset, id, {
        status: ledgerStatus,
        adapterStatus: res.status,
        itemId: res.itemId || res.bvid || '',
        url: res.url || '',
        note: res.message || res.status,
      });
      stateLib.saveStateAtomic(cfg.stateFile, state);
    }

    const row = {
      platform: id,
      label,
      ok: Boolean(res.ok),
      action: 'run',
      status: res.status,
      itemId: res.itemId || res.bvid || '',
      url: res.url || '',
      videoVariant: video.variant,
      screenshot: res.screenshot || res.afterScreenshot || res.beforeScreenshot || '',
      screenshotBottom: res.screenshotBottom || res.afterScreenshot || '',
      message: res.message || res.status,
      detail: {
        shortTitle: res.shortTitle || undefined,
        label: res.label || res.declaration || undefined,
        collection: res.collection || undefined,
        cover: res.cover || res.thumbnails || undefined,
        form: res.form || undefined,
      },
    };
    if (res.detail && !res.ok) row.detail.error = res.detail;
    results.push(row);
    console.error(`[${label}] ${res.ok ? '✅' : '❌'} ${res.status}${row.itemId ? `（${row.itemId}）` : ''} ${row.message}`);

    if (!res.ok && !continueOnError) break;
    if (i < targets.length - 1 && intervalMs > 0) await new Promise(r => setTimeout(r, intervalMs));
  }

  const ran = results.filter(r => r.action === 'run');
  const anyOk = results.some(r => r.ok);
  const allOk = results.every(r => r.ok);
  const needLogin = ran.some(r => r.status === 'NEED_LOGIN');
  const uncertain = ran.some(r => r.status === 'UNCERTAIN');
  return { key, sha256, results, anyOk, allOk, needLogin, uncertain, id: plan.asset.id, title: asset.title };
}

async function cmdPublish(cfg, flags) {
  const asJson = flagBool(flags.json, true);
  let items;
  if (flags.manifest) {
    items = loadManifest(flags.manifest).items;
  } else if (flags.video) {
    // 单视频模式：把命令行上的发布参数原样作为唯一条目，否则 --platforms/--title/--tags/--cover 会被忽略
    items = [{
      _index: 1,
      video: flags.video,
      title: flags.title,
      tags: flags.tags,
      description: flags.description,
      desc: flags.desc,
      shortTitle: flags['short-title'],
      platforms: flags.platforms,
      cover: flags.cover,
      portraitCover: flags['portrait-cover'],
      landscapeCover: flags['landscape-cover'],
      vertical: flags.vertical,
      horizontal: flags.horizontal,
      publishTxt: flags['publish-txt'],
      key: flags.key,
      collection: flags.collection,
      footer: flags.footer,
    }];
  } else {
    emit({ ok: false, message: '用法：node cli.js publish --video <mp4> [--title ..] [--tags a,b] [--desc ..] [--platforms ..] 或 --manifest batch.json' }, asJson);
    return EXIT.ARG;
  }

  const lock = stateLib.acquireLock(cfg.lockFile, 'publish');
  if (!lock.acquired) {
    emit({ ok: false, status: 'LOCKED', holder: lock.holder, message: `已有发布进程正在运行（PID=${lock.holder ? lock.holder.pid : '未知'}），本次跳过以防重复发布。` }, asJson);
    return EXIT.LOCKED;
  }

  try {
    const state = stateLib.loadState(cfg.stateFile);
    const videoIntervalMs = Math.max(0, Number(flags['video-interval'] != null ? flags['video-interval'] : cfg.videoIntervalSeconds || 0)) * 1000;
    const batch = [];
    for (let i = 0; i < items.length; i++) {
      const r = await publishOne(cfg, items[i], flags, state);
      batch.push(r);
      if (i < items.length - 1 && videoIntervalMs > 0) await new Promise(res => setTimeout(res, videoIntervalMs));
    }
    stateLib.saveStateAtomic(cfg.stateFile, state);

    const flat = batch.flatMap(b => b.results);
    const anyOk = flat.some(r => r.ok);
    const allOk = batch.every(b => b.results.length > 0 && b.results.every(r => r.ok));
    const needLogin = flat.some(r => r.status === 'NEED_LOGIN');
    const uncertain = flat.some(r => r.status === 'UNCERTAIN' || r.status === 'BLOCKED_UNCERTAIN');
    let code = EXIT.OK;
    if (uncertain) code = EXIT.UNCERTAIN;
    else if (needLogin) code = EXIT.NEED_LOGIN;
    else if (!allOk) code = anyOk ? EXIT.PARTIAL : EXIT.FAILED;

    const lines = batch.map(b => `《${b.title || b.id}》\n` + (b.results.length ? b.results.map(r => `${r.ok ? '✅' : '❌'} ${r.label}：${r.status}${r.itemId ? `（${r.itemId}）` : ''} ${r.message}`).join('\n') : `  ⚠️ ${b.message || '无可执行平台'}`));
    emit({
      ok: allOk,
      status: allOk ? 'ALL_PUBLISHED' : (uncertain ? 'UNCERTAIN' : (needLogin ? 'NEED_LOGIN' : (anyOk ? 'PARTIAL' : 'FAILED'))),
      dryRun: flagBool(flags['dry-run']),
      draft: flagBool(flags.draft),
      batch: batch.map(b => ({ key: b.key, id: b.id, title: b.title, sha256: b.sha256, results: b.results })),
      stateFile: cfg.stateFile,
      message: lines.join('\n\n'),
    }, asJson);
    return code;
  } finally {
    stateLib.releaseLock(cfg.lockFile);
  }
}

/* ------------------------------------------------------------------ 命令：status */

async function cmdStatus(cfg, flags) {
  const state = stateLib.loadState(cfg.stateFile);
  const summary = stateLib.summarizeState(state);
  const videos = Object.values(state.videos || {}).map(v => ({
    key: v.key,
    title: v.title,
    videoPath: v.videoPath,
    sha256: v.sha256,
    platforms: v.platforms,
  }));
  const asJson = flagBool(flags.json, true);
  emit({ ok: true, status: 'OK', summary, videos, recentHistory: (state.history || []).slice(-20).reverse(), stateFile: cfg.stateFile }, asJson);
  if (!asJson) {
    console.log(`=== 视频多平台发布账本（${cfg.stateFile}）===`);
    console.log(`视频数：${summary.videos}`);
    for (const [id, s] of Object.entries(summary.platforms)) {
      console.log(`  ${core.PLATFORMS[id].label}：已发布 ${s.published}｜草稿 ${s.draft}｜待核验 ${s.uncertain}｜失败 ${s.failed}`);
    }
  }
  return EXIT.OK;
}

/* ------------------------------------------------------------------ help */

function usage() {
  return [
    'moshuo-video-publish：一条视频同时发布到抖音 / 视频号 / B 站',
    '',
    '  node cli.js login    --platform douyin|channels|bili|all [--timeout 300]   首次扫码登录（登录态持久化复用）',
    '  node cli.js check    [--platform all] [--json]                               检查各平台登录态',
    '  node cli.js plan     --video <mp4> [--title T] [--tags a,b] [--desc D] [--platforms douyin,channels,bili] [--json]',
    '                                                                                   只预览各平台标题/标签/视频变体，不开浏览器',
    '  node cli.js publish  --video <mp4> [同 plan 参数] [--cover png] [--key 账本键] [--draft] [--dry-run] [--force]',
    '                              [--collection 合集名] [--footer 简介页脚] [--retry-uncertain]',
    '                              [--continue-on-error true|false] [--interval 60-180] [--daily-limit N] [--ignore-fuse] [--json]   正式发布',
    '  node cli.js publish  --manifest batch.json [--json]                           批量（清单格式见 SKILL.md）',
    '  node cli.js status   [--json]                                                查看防重账本',
    '  node cli.js list-remote --platform <id>                                      拉取平台作品列表（核对/排查）',
    '',
    `配置：--config <path> 或环境变量 MOSHUO_VIDEO_PUBLISH_CONFIG（默认 ${DEFAULT_CONFIG_PATH}）`,
  ].join('\n');
}

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv);
  if (cmd === 'help' || cmd === '--help' || flags.help) {
    console.log(usage());
    return EXIT.OK;
  }
  let cfg;
  try {
    cfg = loadConfig(flags);
  } catch (err) {
    emit({ ok: false, status: 'CONFIG_ERROR', message: `配置加载失败：${err && err.message ? err.message : err}` }, flagBool(flags.json, true));
    return EXIT.ARG;
  }
  switch (cmd) {
    case 'login': return cmdLogin(cfg, flags);
    case 'check': return cmdCheck(cfg, flags);
    case 'list-remote': return cmdListRemote(cfg, flags);
    case 'plan': return cmdPlan(cfg, flags);
    case 'publish': return cmdPublish(cfg, flags);
    case 'status': return cmdStatus(cfg, flags);
    default:
      console.error(`未知命令：${cmd}\n\n${usage()}`);
      return EXIT.ARG;
  }
}

if (require.main === module) {
  main().then(code => process.exit(code)).catch(err => {
    process.stderr.write(JSON.stringify({ ok: false, status: 'UNHANDLED_ERROR', message: err && err.message ? err.message : String(err), stack: err && err.stack ? err.stack : '' }, null, 2) + '\n');
    process.exit(EXIT.FAILED);
  });
}

module.exports = { parseArgs, loadConfig, buildPlan, platformView, loadManifest, mapStatus, usage };
