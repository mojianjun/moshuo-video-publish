'use strict';

/**
 * B 站创作中心适配器（member.bilibili.com）。
 * 选择器与流程沿用本机已实测投稿成功（稿件审核通过）的 B 站上传器，仅把「剧集」解耦为通用「资产」。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { matchRemoteWork } = require('../core');
const {
  launchProfileContext,
  persistStorageState,
  nativeClick,
  humanPause,
  typeHuman,
  safeScreenshot,
} = require('../browser');

const LOGIN_URL = 'https://passport.bilibili.com/login';
const UPLOAD_URL = 'https://member.bilibili.com/platform/upload/video/frame';
const MANAGE_URL = 'https://member.bilibili.com/platform/upload-manager/article';
const NAV_API = 'https://api.bilibili.com/x/web-interface/nav';
const ARCHIVES_API = 'https://member.bilibili.com/x/web/archives';
const ALREADY_STATUS = 'ALREADY_ON_BILI';

const IRRELEVANT_TAG_BLACKLIST = ['影视剪辑', '电视剧', '经典电影', '电影', '影视剧', '影视', '综艺', '纪录片', '搞笑', '游戏', '美食', 'VLOG', 'ASMR', '明星', '娱乐', '八卦', '汽车', '数码', '穿搭', '化妆', '旅游'];

function epTagOf(asset) {
  return String(asset.tag || 'video').slice(0, 60);
}

/**
 * 通过 nav 接口判断登录态（必须在 bilibili 同源页面上 fetch 才带 Cookie）。
 */
async function queryNav(context, page) {
  const cookies = await context.cookies('https://www.bilibili.com').catch(() => []);
  const sess = cookies.find(c => c.name === 'SESSDATA' && c.value);
  if (!sess) return { isLogin: false, uname: '', mid: 0, hasSessdata: false };
  const uidCookie = cookies.find(c => c.name === 'DedeUserID' && c.value);
  if (!page) return { isLogin: true, uname: '', mid: Number(uidCookie && uidCookie.value) || 0, hasSessdata: true, source: 'cookie' };
  try {
    const url = page.url();
    if (!/^https:\/\/[a-z0-9.-]*bilibili\.com\//i.test(url)) {
      await page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    }
    const data = await page.evaluate(async (api) => {
      try {
        const r = await fetch(api, { credentials: 'include' });
        const j = await r.json();
        return { code: j.code, isLogin: !!(j.data && j.data.isLogin), uname: (j.data && j.data.uname) || '', mid: (j.data && j.data.mid) || 0 };
      } catch (e) {
        return { code: -1, error: String(e && e.message ? e.message : e) };
      }
    }, NAV_API);
    if (data.error) return { isLogin: true, uname: '', mid: Number(uidCookie && uidCookie.value) || 0, hasSessdata: true, source: 'cookie-fallback', error: data.error };
    return { isLogin: data.isLogin, uname: data.uname, mid: data.mid || Number(uidCookie && uidCookie.value) || 0, hasSessdata: true, source: 'nav-api' };
  } catch (e) {
    return { isLogin: true, uname: '', mid: Number(uidCookie && uidCookie.value) || 0, hasSessdata: true, source: 'cookie-fallback', error: String(e && e.message ? e.message : e) };
  }
}

async function evaluateLoginState(context, page) {
  const nav = await queryNav(context, page);
  return { loggedIn: Boolean(nav.isLogin), nickname: nav.uname || '', mid: nav.mid || 0, hasSessionCookie: nav.hasSessdata, url: page ? page.url() : '' };
}

/**
 * 提取登录二维码（img[alt="Scan me!"] 的 base64 PNG）并落盘。
 */
async function extractAndSaveQrCode(page, qrPath, fullPagePath, maxWaitSec = 25) {
  for (let i = 0; i < maxWaitSec; i++) {
    const src = await page.evaluate(() => {
      const img = document.querySelector('img[alt="Scan me!"]') || document.querySelector('img[src^="data:image/png;base64,"]');
      return img ? (img.getAttribute('src') || '') : '';
    });
    if (src) {
      const m = src.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
      if (m) fs.writeFileSync(qrPath, Buffer.from(m[1], 'base64'));
      if (fullPagePath) await safeScreenshot(page, fullPagePath);
      return { found: true, qrPath, fullPagePath };
    }
    await page.waitForTimeout(1000);
  }
  if (fullPagePath) await safeScreenshot(page, fullPagePath);
  return { found: false, qrPath: null, fullPagePath };
}

async function isQrExpired(page) {
  try {
    return await page.evaluate(() => {
      const t = document.body.innerText || '';
      return /二维码.{0,6}(失效|过期)|点击刷新|刷新二维码/.test(t);
    });
  } catch {
    return false;
  }
}

async function loginInteractive(cfg, opts = {}) {
  const timeoutMs = opts.timeoutMs || cfg.loginTimeoutMs || 300000;
  fs.mkdirSync(cfg.artifactsDir, { recursive: true });
  const qrPath = path.join(cfg.artifactsDir, 'bili-login-qr.png');
  const pageShotPath = path.join(cfg.artifactsDir, 'bili-login-page.png');
  const { context, page } = await launchProfileContext(cfg, { headless: false, chromeEnvKey: 'BILI_CHROME_PATH' });

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500);

    let state = await evaluateLoginState(context, page);
    if (state.loggedIn) {
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, status: 'ALREADY_LOGGED_IN', nickname: state.nickname, url: page.url(), message: `B 站已处于登录状态（账号：${state.nickname}）。` };
    }

    const qr = await extractAndSaveQrCode(page, qrPath, pageShotPath, 25);
    await page.bringToFront().catch(() => {});
    await page.evaluate(() => {
      if (document.getElementById('moshuo-bili-login-banner')) return;
      const bar = document.createElement('div');
      bar.id = 'moshuo-bili-login-banner';
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#111827;color:#fef08a;padding:12px 20px;font-size:15px;font-weight:700;text-align:center;box-shadow:0 2px 10px rgba(0,0,0,.35);font-family:"Microsoft YaHei",sans-serif;';
      bar.textContent = '【自动化任务提示】请用手机「哔哩哔哩 App」扫左侧二维码登录；登录成功后窗口会自动关闭并保存登录态。';
      document.body.appendChild(bar);
    }).catch(() => {});
    if (opts.onQrReady) opts.onQrReady(qr);

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      state = await evaluateLoginState(context, page);
      if (state.loggedIn) {
        await page.waitForTimeout(2000);
        await persistStorageState(context, cfg.storageStateFile);
        return { ok: true, status: 'LOGGED_IN', nickname: state.nickname, mid: state.mid, url: page.url(), qrPath: qr.qrPath, message: `B 站扫码登录成功并已持久化登录态（账号：${state.nickname}）。` };
      }
      if (await isQrExpired(page)) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await page.waitForTimeout(2500);
        const refreshed = await extractAndSaveQrCode(page, qrPath, pageShotPath, 15);
        if (opts.onQrRefreshed) opts.onQrRefreshed(refreshed);
      }
      await page.waitForTimeout(2000);
    }
    return { ok: false, status: 'LOGIN_TIMEOUT', qrPath: qr.qrPath, url: page.url(), message: `等待 B 站扫码登录超时（${Math.round(timeoutMs / 1000)} 秒），请重新执行 login 命令扫码。` };
  } finally {
    await context.close().catch(() => {});
  }
}

async function checkLogin(cfg, opts = {}) {
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'BILI_CHROME_PATH' });
  try {
    await page.goto(MANAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(2500);
    const st = await evaluateLoginState(context, page);
    if (st.loggedIn) {
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, loggedIn: true, platform: 'bili', nickname: st.nickname, url: st.url, message: `B 站登录态有效（账号：${st.nickname}）。` };
    }
    return { ok: true, loggedIn: false, platform: 'bili', nickname: '', url: page.url(), message: 'B 站未登录或登录态已过期，请先执行 `node cli.js login --platform bili` 扫码登录。' };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * 调用稿件管理接口拉取最近稿件（含已发布/审核中/未发布）。
 */
async function fetchRecentRemoteWorks(page) {
  const works = await page.evaluate(async (api) => {
    const out = [];
    try {
      const r = await fetch(`${api}?status=is_pubing,pubed,not_pubed&pn=1&ps=50`, { credentials: 'include' });
      const j = await r.json();
      const list = (j.data && (j.data.arc_audits || j.data.archives || j.data.list)) || [];
      for (const it of list) {
        const a = it.Archive || it;
        const title = a.title || '';
        if (title && title.trim().length >= 2) {
          out.push({
            itemId: String(a.aid || a.bvid || ''),
            bvid: a.bvid || '',
            title: title.trim(),
            state: a.state,
            stateDesc: a.state_desc || a.stateDesc || '',
            ptime: a.ptime || 0,
          });
        }
      }
    } catch (e) {
      out.push({ itemId: '', title: '', error: String(e && e.message ? e.message : e) });
    }
    return out;
  }, ARCHIVES_API);
  return works.filter(w => w.title);
}

async function listRemoteWorks(cfg, opts = {}) {
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'BILI_CHROME_PATH' });
  try {
    await page.goto(MANAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(3000);
    const st = await evaluateLoginState(context, page);
    if (!st.loggedIn) return { ok: false, status: 'NEED_LOGIN', works: [], message: 'B 站未登录或登录态已过期。' };
    const works = await fetchRecentRemoteWorks(page);
    await persistStorageState(context, cfg.storageStateFile);
    return { ok: true, status: 'OK', platform: 'bili', nickname: st.nickname, count: works.length, works };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * 关闭「上传完成通知」引导弹窗。
 */
async function dismissGuides(page) {
  for (let i = 0; i < 3; i++) {
    const know = page.getByRole('button', { name: '知道了' }).first();
    if (await know.count() > 0 && (await know.isVisible().catch(() => false))) {
      await know.click().catch(() => {});
      await page.waitForTimeout(700);
    } else {
      break;
    }
  }
}

/**
 * 将 16:9 横版封面按底色补边为 1440×1080（4:3），供首页推荐封面使用（需 Python + Pillow）。
 */
function prepareCover43(coverPath, artifactsDir, epTag) {
  if (!coverPath || !fs.existsSync(coverPath)) return null;
  const outPath = path.join(artifactsDir, `${epTag}-bili-cover-4x3.png`);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) return outPath;
  const pyBin = ['python', 'python3', 'py'].find(p => {
    try {
      execFileSync(p, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 8000 });
      return true;
    } catch {
      return false;
    }
  });
  const script = path.join(__dirname, '..', 'fit_cover.py');
  if (!pyBin || !fs.existsSync(script)) return null;
  try {
    execFileSync(pyBin, ['-X', 'utf8', script, 'landscape', coverPath, outPath, '0.02'], { stdio: 'ignore', timeout: 20000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) return outPath;
  } catch {
    // 降级使用原图
  }
  return null;
}

async function findCoverInputIndex(page, label) {
  const list = await page.evaluate(() => {
    const res = [];
    for (const i of document.querySelectorAll('.cover-editor input[type=file][accept*="image"], input[type=file][accept*="image"]')) {
      let p = i;
      let lab = '';
      for (let k = 0; k < 10 && p; k++) {
        p = p.parentElement;
        if (p) {
          const t = p.innerText || '';
          const m = t.match(/(首页推荐封面[（(]4:3[)）]|个人空间封面[（(]16:9[)）])/);
          if (m && t.length < 600) {
            lab = m[1];
            break;
          }
        }
      }
      res.push(lab);
    }
    return res;
  });
  return list.indexOf(label);
}

async function countCoverPlaceholders(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.cover-editor') || document.body;
    return Array.from(root.querySelectorAll('*'))
      .filter(e => e.children.length === 0 && (e.textContent || '').includes('拖拽图片或点击上传')).length;
  });
}

async function handleCoverSyncDialog(page) {
  const btn = page.getByText('确认同步', { exact: true }).first();
  if (await btn.count() > 0 && (await btn.isVisible().catch(() => false))) {
    await btn.click().catch(() => {});
    await page.waitForTimeout(2500);
    return true;
  }
  return false;
}

/**
 * 打开封面制作 → 先传 16:9（个人空间）再传 4:3（首页推荐）→ 完成。失败不阻断（封面非硬性）。
 */
async function setCover(page, cover169Path, cfg, epTag) {
  const editor = page.locator('.cover-editor').first();
  const isOpen = async () => (await editor.count() > 0) && (await editor.isVisible().catch(() => false));
  const addCover = page.getByText('添加封面', { exact: true }).first();
  if (!(await isOpen())) {
    if (await addCover.count() === 0) return { ok: true, skipped: true, reason: '封面已存在，无「添加封面」入口' };
    await addCover.scrollIntoViewIfNeeded().catch(() => {});
    await addCover.click();
    await page.waitForTimeout(3500);
  }
  if (!(await isOpen())) return { ok: false, reason: 'COVER_EDITOR_NOT_OPENED' };

  const result = { ok: false, uploaded43: false, uploaded169: false };
  const uploadTo = async (label, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) return false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await countCoverPlaceholders(page);
      if (before === 0) return true;
      const idx = await findCoverInputIndex(page, label);
      if (idx < 0) return false;
      await page.locator('input[type=file][accept*="image"]').nth(idx).setInputFiles(filePath);
      await page.waitForTimeout(4000);
      const after = await countCoverPlaceholders(page);
      if (after < before || before <= 1) return true;
    }
    return false;
  };

  result.uploaded169 = await uploadTo('个人空间封面（16:9）', cover169Path);
  await safeScreenshot(page, path.join(cfg.artifactsDir, `${epTag}-bili-cover-editor-169.png`));
  const cover43 = prepareCover43(cover169Path, cfg.artifactsDir, epTag);
  result.uploaded43 = await uploadTo('首页推荐封面（4:3）', cover43 || cover169Path);
  await safeScreenshot(page, path.join(cfg.artifactsDir, `${epTag}-bili-cover-editor-43.png`));
  result.cover43Path = cover43;
  result.cover169Path = cover169Path;
  if (!result.uploaded43 && !result.uploaded169) result.reason = 'COVER_UPLOAD_NOT_APPLIED';

  const done = page.locator('.cover-editor .cover-editor-button .button.submit').first();
  if (await done.count() === 0) return { ...result, reason: 'COVER_DONE_BUTTON_NOT_FOUND' };
  for (let round = 0; round < 3; round++) {
    await nativeClick(page, done);
    await page.waitForTimeout(3000);
    if (!(await isOpen())) break;
    if (await handleCoverSyncDialog(page)) continue;
    const anyConfirm = page.locator('.cover-editor').getByRole('button', { name: /确认|确定|继续/ }).first();
    if (await anyConfirm.count() > 0 && (await anyConfirm.isVisible().catch(() => false))) {
      await anyConfirm.click().catch(() => {});
      await page.waitForTimeout(2000);
    }
  }
  const closed = !(await isOpen());
  return closed ? { ...result, ok: true } : { ...result, ok: false, reason: 'COVER_EDITOR_NOT_CLOSED' };
}

/**
 * 删除 B 站按画面误推荐的影视娱乐类自动标签（只删黑名单内的）。
 */
async function removeIrrelevantAutoTags(page, blacklist) {
  const removed = [];
  for (const tag of blacklist || []) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const clicked = await page.evaluate((t) => {
        const wrp = document.querySelector('.tag-input-wrp');
        if (!wrp) return false;
        const leaves = Array.from(wrp.querySelectorAll('*')).filter(e => e.children.length === 0 && (e.textContent || '').trim() === t);
        if (!leaves.length) return false;
        const leaf = leaves[0];
        let chip = leaf.parentElement;
        for (let k = 0; k < 4 && chip && chip !== wrp; k++) {
          const closeEl = Array.from(chip.querySelectorAll('*')).find(e => e !== leaf && e.children.length === 0 && /^[×✕xX]$/.test((e.textContent || '').trim()))
            || chip.querySelector('svg, i, [class*="close"], [class*="delete"], [class*="del"]');
          if (closeEl) {
            // 关闭图标可能是 <svg>（SVGElement 没有 .click()），统一派发 MouseEvent
            closeEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
            return true;
          }
          chip = chip.parentElement;
        }
        return false;
      }, tag);
      if (!clicked) break;
      await page.waitForTimeout(500);
      if (!removed.includes(tag)) removed.push(tag);
    }
  }
  return removed;
}

/**
 * 填写标题、创作声明（含AI生成内容）、标签、简介。
 */
async function fillForm(page, meta, cfg) {
  const titleInput = page.locator('input[placeholder="请输入稿件标题"]').first();
  await titleInput.waitFor({ state: 'visible', timeout: 60000 });
  await humanPause(page, 800, 2000);
  await titleInput.click();
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Delete');
  // 逐字键入标题：避免一次性插入留下"非键盘输入"特征
  await typeHuman(page, meta.title);
  await humanPause(page, 600, 1600);
  const titleValue = await titleInput.inputValue();

  // 创作声明：含AI生成内容（合规必需）
  await humanPause(page, 500, 1400);
  const declText = cfg.declaration || '含AI生成内容';
  let declaration = { ok: true, skipped: true };
  const declInput = page.locator('input[placeholder*="创作声明"]').first();
  if (await declInput.count() > 0) {
    await declInput.scrollIntoViewIfNeeded().catch(() => {});
    await declInput.click({ force: true });
    await page.waitForTimeout(1200);
    const opt = page.locator('.bcc-option').filter({ hasText: declText }).first();
    if (await opt.count() > 0) {
      await opt.click();
      await page.waitForTimeout(600);
      declaration = { ok: true, value: declText };
    } else {
      await page.keyboard.press('Escape');
      declaration = { ok: false, reason: 'DECLARATION_OPTION_NOT_FOUND' };
    }
  } else {
    declaration = { ok: false, reason: 'DECLARATION_INPUT_NOT_FOUND' };
  }

  const tagInput = page.locator('input[placeholder="按回车键Enter创建标签"]').first();
  const tagsAdded = [];
  const tagsSkipped = [];
  let tagsRemoved = [];
  const maxTags = cfg.maxTags || 10;
  if (await tagInput.count() > 0) {
    tagsRemoved = await removeIrrelevantAutoTags(page, cfg.autoTagBlacklist || IRRELEVANT_TAG_BLACKLIST);
    for (const tag of meta.tags) {
      const existing = await page.evaluate(() => Array.from(document.querySelectorAll('.tag-input-wrp *')).filter(e => e.children.length === 0).map(e => (e.textContent || '').replace(/×/g, '').trim()).filter(Boolean));
      if (existing.includes(tag)) { tagsSkipped.push(tag); continue; }
      if (existing.length >= maxTags) { tagsSkipped.push(tag); continue; }
      await tagInput.click();
      await page.keyboard.insertText(tag);
      await page.waitForTimeout(300);
      await page.keyboard.press('Enter');
      await humanPause(page, 600, 1500);
      tagsAdded.push(tag);
    }
    await page.keyboard.press('Escape');
  }

  const descEditor = page.locator('div.ql-editor[contenteditable="true"]').first();
  await descEditor.waitFor({ state: 'visible', timeout: 30000 });
  await descEditor.click();
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText(meta.description);
  await humanPause(page, 700, 1800);

  return { titleValue, declaration, tagsAdded, tagsSkipped, tagsRemoved };
}

/**
 * 执行单条视频的完整 B 站投稿流程：
 * 登录检查 → 恢复/丢弃未提交草稿 → 云端查重 → 投放视频 → 等上传 → 填表 → 封面 → 投稿/草稿 → 回查确认。
 * @param {object} cfg    平台配置
 * @param {object} asset  { videoPath, landscapeCoverPath?, coverPath?, tag }
 * @param {object} meta   { title, description, tags, matchTokens, rawTitle }
 * @param {object} opts   { dryRun, draft, skipRemoteDedup, headless }
 */
async function publishVideo(cfg, asset, meta, opts = {}) {
  const epTag = epTagOf(asset);
  const dryRun = Boolean(opts.dryRun);
  const saveDraft = Boolean(opts.draft || cfg.publishMode === 'draft');
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'BILI_CHROME_PATH' });
  const assetTag = asset.tag;
  const label = meta.title;

  try {
    // 1. 登录态
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
    const loginState = await evaluateLoginState(context, page);
    if (!loginState.loggedIn) {
      return { ok: false, status: 'NEED_LOGIN', message: 'B 站未登录或登录态已失效，请先执行 `node cli.js login --platform bili` 扫码登录。' };
    }

    // 2. 处理「本地浏览器存在未提交的视频」：恢复后校验是否本条；不是则丢弃重来
    let resumed = false;
    for (let round = 0; round < 3; round++) {
      const resume = page.getByText('继续编辑', { exact: true }).first();
      const discard = page.getByText('不用了', { exact: true }).first();
      const hasPrompt = (await resume.count() > 0) && (await resume.isVisible().catch(() => false));
      if (!hasPrompt) break;
      await resume.click();
      await page.waitForTimeout(6000);
      await dismissGuides(page);
      const pageText = await page.evaluate(() => document.body.innerText || '');
      if (pageText.includes(assetTag) || pageText.includes(meta.title)) {
        resumed = true;
        break;
      }
      await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3000);
      const discard2 = page.getByText('不用了', { exact: true }).first();
      if (await discard2.count() > 0) {
        await discard2.click();
        await page.waitForTimeout(1200);
        for (const name of ['确定', '确认', '不用了', '放弃']) {
          const btn = page.getByRole('button', { name, exact: true }).first();
          if (await btn.count() > 0 && (await btn.isVisible().catch(() => false))) {
            await btn.click();
            await page.waitForTimeout(1500);
            break;
          }
        }
      }
    }
    await dismissGuides(page);

    // 3. 云端查重
    if (!opts.skipRemoteDedup) {
      const beforeWorks = await fetchRecentRemoteWorks(page);
      const dup = matchRemoteWork(beforeWorks, meta);
      if (dup.matched) {
        await persistStorageState(context, cfg.storageStateFile);
        return {
          ok: true,
          status: ALREADY_STATUS,
          itemId: dup.work.itemId || '',
          bvid: dup.work.bvid || '',
          matchedTitle: dup.work.title,
          matchReason: dup.matchReason,
          nickname: loginState.nickname,
          message: `上传前云端查重命中：B 站稿件管理已存在「${dup.work.title}」，已跳过防止重复，并补记本地账本。`,
        };
      }
    }

    // 4. 投放视频（未恢复到本条草稿时）
    if (!resumed) {
      const fileInput = page.locator('input[type=file][accept*=".mp4"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 45000 });
      await fileInput.setInputFiles(asset.videoPath);
      await humanPause(page, 3000, 6000);
      await dismissGuides(page);
    }

    // 5. 等待上传完成
    const uploadDeadline = Date.now() + (cfg.uploadTimeoutMs || 600000);
    let uploadFinished = false;
    while (Date.now() < uploadDeadline) {
      const st = await page.evaluate(() => {
        const t = document.body.innerText || '';
        return { done: /上传完成/.test(t), fail: /上传失败|重新上传/.test(t) && !/上传完成/.test(t) };
      });
      if (st.done) { uploadFinished = true; break; }
      if (st.fail) {
        const retry = page.getByText('重新上传', { exact: true }).first();
        if (await retry.count() > 0) { await retry.click(); await page.waitForTimeout(3000); continue; }
      }
      await page.waitForTimeout(3000);
    }
    if (!uploadFinished) {
      const shot = path.join(cfg.artifactsDir, `${epTag}-bili-upload-timeout.png`);
      await safeScreenshot(page, shot);
      return { ok: false, status: 'VIDEO_UPLOAD_TIMEOUT', screenshot: shot, message: '等待 B 站视频上传完成超时，未点击投稿。' };
    }

    // 6. 填表单
    const form = await fillForm(page, meta, cfg);
    if (!form.declaration.ok && cfg.requireDeclaration !== false) {
      const shot = path.join(cfg.artifactsDir, `${epTag}-bili-declaration-failed.png`);
      await safeScreenshot(page, shot);
      return { ok: false, status: 'DECLARATION_FAILED', detail: form.declaration, screenshot: shot, message: `创作声明「${cfg.declaration || '含AI生成内容'}」设置失败（${form.declaration.reason}），已中止投稿。` };
    }

    // 7. 封面
    const coverRes = await setCover(page, asset.landscapeCoverPath || asset.coverPath, cfg, epTag);
    const coverEditorOpen = (await page.locator('.cover-editor').count() > 0) && (await page.locator('.cover-editor').first().isVisible().catch(() => false));
    if (coverEditorOpen) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(1500);
      const stillOpen = (await page.locator('.cover-editor').count() > 0) && (await page.locator('.cover-editor').first().isVisible().catch(() => false));
      if (stillOpen) {
        const shot = path.join(cfg.artifactsDir, `${epTag}-bili-cover-editor-stuck.png`);
        await safeScreenshot(page, shot);
        return { ok: false, status: 'COVER_EDITOR_STUCK', cover: coverRes, screenshot: shot, message: `封面编辑器未能关闭（${coverRes.reason || '未知'}），已中止以免投稿按钮被遮挡；本次未触发投稿。` };
      }
    }

    // 8. 发布前截图
    await humanPause(page, 1000, 2400);
    const beforeShot = path.join(cfg.artifactsDir, `${epTag}-bili-before-publish.png`);
    await safeScreenshot(page, beforeShot);
    await page.evaluate(() => { const b = document.querySelector('.cc-content-scroll'); if (b) b.scrollTop = b.scrollHeight; });
    await page.waitForTimeout(600);
    const beforeShotBottom = path.join(cfg.artifactsDir, `${epTag}-bili-before-publish-bottom.png`);
    await safeScreenshot(page, beforeShotBottom);

    if (dryRun) {
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, status: 'DRY_RUN_OK', nickname: loginState.nickname, resumed, form, cover: coverRes, screenshot: beforeShot, message: `B 站干跑验证完成（未点投稿）：表单已填写，标题「${form.titleValue}」，截图见 ${beforeShot}。` };
    }

    // 9. 草稿模式
    if (saveDraft) {
      const draftBtn = page.locator('.submit-container .submit-draft').first();
      if (await draftBtn.count() === 0) return { ok: false, status: 'DRAFT_BUTTON_NOT_FOUND', screenshot: beforeShotBottom, message: '未找到 B 站「存草稿」按钮。' };
      await nativeClick(page, draftBtn);
      await page.waitForTimeout(4000);
      const afterDraft = path.join(cfg.artifactsDir, `${epTag}-bili-after-draft.png`);
      await safeScreenshot(page, afterDraft);
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, status: 'SAVED_DRAFT', nickname: loginState.nickname, form, cover: coverRes, screenshot: afterDraft, message: `「${label}」已保存到 B 站草稿箱。` };
    }

    // 10. 发布：拦截 add 接口拿 aid/bvid
    await humanPause(page, 1500, 3500);
    let captured = null;
    const onResp = async (res) => {
      try {
        const u = res.url();
        if (!/member\.bilibili\.com\/x\/vu\/web\/add/.test(u)) return;
        const j = await res.json().catch(() => null);
        if (j && j.code === 0 && j.data) captured = { aid: String(j.data.aid || ''), bvid: j.data.bvid || '' };
        else if (j) captured = captured || { error: j.code, message: j.message };
      } catch {
        // 忽略
      }
    };
    page.on('response', onResp);
    let clickedPublish = false;
    let afterShot = '';
    let limitReached = false;
    try {
      const pubBtn = page.locator('.submit-actions .submit-button-anchor').first();
      if (await pubBtn.count() === 0) return { ok: false, status: 'PUBLISH_BUTTON_NOT_FOUND', screenshot: beforeShotBottom, message: '未找到 B 站「立即投稿」按钮。' };
      await nativeClick(page, pubBtn);
      clickedPublish = true;
      const pubDeadline = Date.now() + 60000;
      while (Date.now() < pubDeadline) {
        await page.waitForTimeout(2000);
        if (captured && captured.aid) { await page.waitForTimeout(3000); break; }
        const t = await page.evaluate(() => document.body.innerText || '');
        if (/投稿成功|稿件投递成功|发布成功/.test(t)) { await page.waitForTimeout(2000); break; }
        if (/投稿数量已达上限|投稿次数已达上限|今日投稿已达|每日投稿上限|投稿过于频繁|操作频繁|上传稿件数量已达/.test(t)) { limitReached = true; break; }
        for (const name of ['确定', '确认', '继续投稿', '知道了']) {
          const btn = page.getByRole('button', { name, exact: true }).first();
          if (await btn.count() > 0 && (await btn.isVisible().catch(() => false))) { await btn.click().catch(() => {}); await page.waitForTimeout(1500); break; }
        }
      }
      afterShot = path.join(cfg.artifactsDir, `${epTag}-bili-after-publish.png`);
      await safeScreenshot(page, afterShot);
    } finally {
      page.off('response', onResp);
    }

    // 11. 回查稿件管理接口
    let verify = { matched: false, work: null };
    for (let round = 0; round < 3; round++) {
      await page.waitForTimeout(round === 0 ? 2000 : 4000);
      const works = await fetchRecentRemoteWorks(page);
      verify = matchRemoteWork(works, meta);
      if (verify.matched) break;
    }
    await persistStorageState(context, cfg.storageStateFile);

    const itemId = (captured && captured.aid) || (verify.work && verify.work.itemId) || '';
    const bvid = (captured && captured.bvid) || (verify.work && verify.work.bvid) || '';
    if (itemId || verify.matched) {
      return {
        ok: true,
        status: 'UPLOADED',
        itemId,
        bvid,
        url: bvid ? `https://www.bilibili.com/video/${bvid}` : '',
        remoteState: verify.work ? verify.work.stateDesc || verify.work.state || '' : '',
        verifiedOnManage: verify.matched,
        nickname: loginState.nickname,
        form,
        cover: coverRes,
        beforeScreenshot: beforeShot,
        afterScreenshot: afterShot,
        message: `「${label}」已投稿到 B 站${verify.work && verify.work.stateDesc ? `（稿件状态：${verify.work.stateDesc}）` : ''}${itemId ? `（稿件 ID：${itemId}）` : ''}。`,
      };
    }
    if (limitReached) {
      return { ok: false, status: 'DAILY_LIMIT_REACHED', detail: captured, cover: coverRes, form, beforeScreenshot: beforeShot, afterScreenshot: afterShot, message: `「${label}」点击「立即投稿」后 B 站提示投稿数量/次数达到上限或操作频繁，本次未发布；当日不要再补投。` };
    }
    const stillOnForm = await page.evaluate(() => {
      const t = document.body.innerText || '';
      const formVisible = !!document.querySelector('.submit-actions') && (document.querySelector('.submit-actions').getBoundingClientRect().width > 0);
      return formVisible && !/投稿成功|稿件投递成功|发布成功|恭喜你上传/.test(t);
    });
    if (!(captured && captured.aid) && !verify.matched && stillOnForm) {
      return { ok: false, status: 'PUBLISH_NOT_TRIGGERED', detail: captured, cover: coverRes, form, beforeScreenshot: beforeShot, afterScreenshot: afterShot, message: `「${label}」已点击「立即投稿」但页面仍停留在表单，未触发投稿接口；本次未发布，可直接重跑。` };
    }
    if (clickedPublish) {
      return { ok: false, status: 'UNCERTAIN', detail: captured, cover: coverRes, form, beforeScreenshot: beforeShot, afterScreenshot: afterShot, message: `「${label}」已点击投稿但回查未确认，已记为 uncertain 并锁定重发，避免重复；请运行 list-remote --platform bili 或到 B 站创作中心核实。` };
    }
    return { ok: false, status: 'PUBLISH_NOT_CLICKED', screenshot: afterShot || beforeShotBottom, message: '未触发投稿。' };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = {
  id: 'bili',
  label: 'B站',
  LOGIN_URL,
  UPLOAD_URL,
  MANAGE_URL,
  ALREADY_STATUS,
  loginInteractive,
  checkLogin,
  listRemoteWorks,
  fetchRecentRemoteWorks,
  publishVideo,
};
