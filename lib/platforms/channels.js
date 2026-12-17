'use strict';

/**
 * 微信视频号助手适配器（channels.weixin.qq.com）。
 *
 * 页面要点（2026-12 实测口径，参考开源实现 social-auto-upload 的视频号上传器）：
 *  - 直接打开 /platform/post/create 会被跳回首页且表单 iframe 是空壳；正确入口是先进首页再点「发表视频」做客户端跳转。
 *  - 上传表单嵌在 iframe（micro/content/post/create）里，file input 要遍历所有 frame 找。
 *  - 页面组件库为 weui-desktop：按钮 button.weui-desktop-btn、禁用态 class 含 weui-desktop-btn_disabled、弹窗 div.weui-desktop-dialog。
 *  - 「标题」即描述编辑区（div.input-editor）首行；另有独立「短标题」输入框（7~15 字）。
 *  - 合规字段「视频标注」可选「含AI生成内容」；归集字段「添加到合集」。
 *  - 新账号首次发表可能弹「实名验证」需管理员微信扫码。
 */

const fs = require('fs');
const path = require('path');
const { matchRemoteWork } = require('../core');
const {
  launchProfileContext,
  persistStorageState,
  nativeClick,
  clickLocator,
  safeScreenshot,
  waitUntil,
  findFirstInAnyFrame,
  humanPause,
  typeHuman,
} = require('../browser');

const LOGIN_URL = 'https://channels.weixin.qq.com';
const HOME_URL = 'https://channels.weixin.qq.com/platform';
const UPLOAD_URL = 'https://channels.weixin.qq.com/platform/post/create';
const MANAGE_URL = 'https://channels.weixin.qq.com/platform/post/list';
const ALREADY_STATUS = 'ALREADY_ON_CHANNELS';

function epTagOf(asset) {
  return String(asset.tag || 'video').slice(0, 60);
}

/** 页面内是否出现微信扫码登录 iframe。 */
function hasQrConnectFrame(page) {
  return page.frames().some(fr => fr.url().includes('open.weixin.qq.com/connect/qrconnect'));
}

/**
 * 判断登录态：首页若在数秒内跳到 login.html 或出现扫码 iframe 即未登录。
 */
async function evaluateLoginState(context, page) {
  const url = page.url();
  const onLogin = /\/login\.html/.test(url) || hasQrConnectFrame(page);
  let nickname = '';
  if (!onLogin) {
    try {
      nickname = await page.evaluate(() => {
        const sels = ['.weui-desktop-account__name', '[class*="finder-nickname"]', '[class*="nick-name"]', '[class*="nickname"]', '[class*="account-name"]'];
        for (const s of sels) {
          const el = document.querySelector(s);
          const txt = el ? (el.textContent || '').trim() : '';
          if (txt && txt.length <= 40) return txt;
        }
        return '';
      });
    } catch {
      nickname = '';
    }
  }
  return { loggedIn: !onLogin, url, nickname };
}

/**
 * 提取登录二维码为 data URL：先 iframe 内 img.qrcode，再主页面兜底；相对路径的二维码图片下载后转 base64。
 */
async function extractQrDataUrl(page, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 旧版：login-for-iframe 内 div#app img.qrcode（data URL）
    try {
      const fl = page.frameLocator('[src*="login-for-iframe"]').locator('div#app img.qrcode').first();
      const src = await fl.getAttribute('src', { timeout: 1500 }).catch(() => null);
      if (src && src.startsWith('data:image/')) return src;
    } catch {
      // 继续
    }
    // 新版：open.weixin.qq.com/connect/qrconnect iframe 内 img.qrcode
    for (const fr of page.frames()) {
      if (!fr.url().includes('open.weixin.qq.com/connect/qrconnect')) continue;
      try {
        const img = fr.locator('img.qrcode').first();
        if (!(await img.count())) continue;
        const src = await img.getAttribute('src').catch(() => null);
        if (!src) continue;
        if (src.startsWith('data:image/')) return src;
        const abs = new URL(src, fr.url()).toString();
        const resp = await page.context().request.get(abs);
        if (resp.ok()) {
          const ct = (resp.headers()['content-type'] || 'image/png').split(';')[0];
          return `data:${ct};base64,${Buffer.from(await resp.body()).toString('base64')}`;
        }
      } catch {
        // 继续
      }
    }
    // 兜底：主页面二维码
    try {
      const src = await page.evaluate(() => {
        for (const sel of ['div.login-qrcode-wrap img.qrcode', 'div.qrcode-wrap img.qrcode', 'img.qrcode', 'img[src^="data:image/"]']) {
          const el = document.querySelector(sel);
          const s = el ? (el.getAttribute('src') || '') : '';
          if (s.startsWith('data:image/')) return s;
        }
        return '';
      });
      if (src) return src;
    } catch {
      // 继续
    }
    await page.waitForTimeout(1000);
  }
  return null;
}

function saveDataUrlImage(dataUrl, filePath) {
  const m = String(dataUrl).match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
  if (!m) return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from(m[1], 'base64'));
  return true;
}

async function isQrExpired(page) {
  try {
    const tip = page.locator('p.refresh-tip').filter({ hasText: /二维码已过期|网络不可用/ }).first();
    return (await tip.count() > 0) && (await tip.isVisible().catch(() => false));
  } catch {
    return false;
  }
}

async function refreshQr(page) {
  const candidates = [
    page.locator('div.login-qrcode-wrap div.mask.show div.refresh-wrap').first(),
    page.locator('div.login-qrcode-wrap .refresh-wrap').first(),
    page.locator('p.refresh-tip').filter({ hasText: /二维码已过期|网络不可用/ }).first(),
  ];
  for (const c of candidates) {
    try {
      if ((await c.count()) > 0 && (await c.isVisible().catch(() => false))) {
        await clickLocator(page, c, 3000);
        return true;
      }
    } catch {
      // 继续
    }
  }
  return false;
}

/** 登录是否完成：落在 /platform 且出现发表入口，或已离开登录页且无二维码。 */
async function isLoginCompleted(page) {
  try {
    const entry = page.locator('button.weui-desktop-btn').filter({ hasText: '发表视频' }).first();
    if ((await entry.count()) > 0 && (await entry.isVisible().catch(() => false))) return true;
  } catch {
    // 继续
  }
  const url = page.url();
  if (/channels\.weixin\.qq\.com\/platform/.test(url) && !/\/login\.html/.test(url) && !hasQrConnectFrame(page)) {
    // 再确认页面上没有二维码
    const qr = await page.locator('img.qrcode').first().count().catch(() => 0);
    return qr === 0;
  }
  return false;
}

/**
 * 扫码登录（有头浏览器 + 二维码 PNG 落盘 + 过期自动刷新 + 等待完成）。
 */
async function loginInteractive(cfg, opts = {}) {
  const timeoutMs = opts.timeoutMs || cfg.loginTimeoutMs || 300000;
  fs.mkdirSync(cfg.artifactsDir, { recursive: true });
  const qrPath = path.join(cfg.artifactsDir, 'channels-login-qr.png');
  const pageShotPath = path.join(cfg.artifactsDir, 'channels-login-page.png');
  const { context, page } = await launchProfileContext(cfg, { headless: false, chromeEnvKey: 'CHANNELS_CHROME_PATH' });

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // cookie 失效时前端 JS 会延迟数秒才跳登录页：开头等满 8 秒，并用「出现发表入口」作硬证据，避免把未跳转的瞬间误判为已登录
    const already = await waitUntil(() => isLoginCompleted(page), 8000, 1000);
    let state = await evaluateLoginState(context, page);
    if (already && state.loggedIn) {
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, status: 'ALREADY_LOGGED_IN', nickname: state.nickname, url: page.url(), message: `视频号助手已处于登录状态${state.nickname ? `（账号：${state.nickname}）` : ''}。` };
    }

    // 落在登录页则提取二维码
    const emitQr = async () => {
      const dataUrl = await extractQrDataUrl(page, 20000);
      let saved = null;
      if (dataUrl && saveDataUrlImage(dataUrl, qrPath)) saved = qrPath;
      await safeScreenshot(page, pageShotPath);
      return { found: Boolean(saved), qrPath: saved, fullPagePath: pageShotPath };
    };
    const qr = await emitQr();
    await page.bringToFront().catch(() => {});
    await page.evaluate(() => {
      if (document.getElementById('moshuo-channels-login-banner')) return;
      const bar = document.createElement('div');
      bar.id = 'moshuo-channels-login-banner';
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#111827;color:#fef08a;padding:12px 20px;font-size:15px;font-weight:700;text-align:center;box-shadow:0 2px 10px rgba(0,0,0,.35);font-family:"Microsoft YaHei",sans-serif;';
      bar.textContent = '【自动化任务提示】请用手机「微信」扫页面二维码登录视频号助手；登录成功后窗口会自动关闭并保存登录态。';
      document.body.appendChild(bar);
    }).catch(() => {});
    if (opts.onQrReady) opts.onQrReady(qr);

    const deadline = Date.now() + timeoutMs;
    let scannedNotified = false;
    while (Date.now() < deadline) {
      state = await evaluateLoginState(context, page);
      if (await isLoginCompleted(page) || state.loggedIn) {
        await page.waitForTimeout(2500);
        await persistStorageState(context, cfg.storageStateFile);
        const fin = await evaluateLoginState(context, page);
        return { ok: true, status: 'LOGGED_IN', nickname: fin.nickname, url: page.url(), qrPath: qr.qrPath, message: `视频号扫码登录成功并已持久化登录态${fin.nickname ? `（账号：${fin.nickname}）` : ''}。` };
      }
      if (!scannedNotified) {
        try {
          const tip = page.locator('div.qr-tip').filter({ hasText: /已扫码|需在手机上进行确认/ }).first();
          if ((await tip.count()) > 0 && (await tip.isVisible().catch(() => false))) {
            scannedNotified = true;
            if (opts.onScanned) opts.onScanned();
          }
        } catch {
          // 忽略
        }
      }
      if (await isQrExpired(page)) {
        await refreshQr(page);
        await page.waitForTimeout(1500);
        const refreshed = await emitQr();
        if (opts.onQrRefreshed) opts.onQrRefreshed(refreshed);
      }
      await page.waitForTimeout(2000);
    }
    return { ok: false, status: 'LOGIN_TIMEOUT', qrPath: qr.qrPath, url: page.url(), message: `等待视频号扫码登录超时（${Math.round(timeoutMs / 1000)} 秒），请重新执行 login 命令扫码。` };
  } finally {
    await context.close().catch(() => {});
  }
}

async function checkLogin(cfg, opts = {}) {
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'CHANNELS_CHROME_PATH' });
  try {
    await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // cookie 失效时页面先停在首页再由前端 JS 跳登录页，必须等跳转完成再判断
    await page.waitForTimeout(8000);
    const st = await evaluateLoginState(context, page);
    if (st.loggedIn) {
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, loggedIn: true, platform: 'channels', nickname: st.nickname, url: st.url, message: `视频号登录态有效${st.nickname ? `（账号：${st.nickname}）` : ''}。` };
    }
    return { ok: true, loggedIn: false, platform: 'channels', nickname: '', url: page.url(), message: '视频号未登录或登录态已过期，请先执行 `node cli.js login --platform channels` 扫码登录。' };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * 作品管理页（/platform/post/list）尽力而为的标题采集：先按常见标题选择器，兜底按可见文本行。
 * 视频号管理页为前端渲染、无公开接口，这里只做「首屏可见作品」的弱查重。
 */
async function fetchRecentRemoteWorks(page) {
  try {
    await page.goto(MANAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2500);
  } catch {
    // 忽略
  }
  const works = await page.evaluate(() => {
    const out = [];
    const seen = new Set();
    const push = (title, itemId) => {
      const t = String(title || '').replace(/\s+/g, ' ').trim();
      if (t.length >= 6 && t.length <= 120 && !seen.has(t)) {
        seen.add(t);
        out.push({ itemId: itemId || '', title: t, text: t, source: 'dom' });
      }
    };
    const selectors = [
      '[class*="post-title"]', '[class*="video-title"]', '[class*="finder-title"]',
      '[class*="post-item"] [class*="title"]', '[class*="list-item"] [class*="title"]', '.weui-desktop-table [class*="title"]',
    ];
    for (const sel of selectors) document.querySelectorAll(sel).forEach(el => push(el.textContent));
    if (out.length === 0) {
      // 兜底：取正文文本中像标题的行（≥8 字，不含操作词）
      const lines = (document.body.innerText || '').split(/\n+/).map(s => s.trim());
      for (const line of lines.slice(0, 200)) {
        if (line.length >= 8 && line.length <= 80 && !/^(发表视频|首页|互动|数据|设置|管理|草稿|已发表|审核中|全部|操作|编辑|删除|分享|更多|暂无|加载)/.test(line)) push(line);
      }
    }
    return out.slice(0, 60);
  }).catch(() => []);
  return works;
}

async function listRemoteWorks(cfg, opts = {}) {
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'CHANNELS_CHROME_PATH' });
  try {
    await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(8000);
    const st = await evaluateLoginState(context, page);
    if (!st.loggedIn) return { ok: false, status: 'NEED_LOGIN', works: [], message: '视频号未登录或登录态已过期。' };
    const works = await fetchRecentRemoteWorks(page);
    await persistStorageState(context, cfg.storageStateFile);
    return { ok: true, status: 'OK', platform: 'channels', nickname: st.nickname, count: works.length, works, message: works.length ? undefined : '作品管理页未解析到作品标题（页面结构可能已变化），云端查重不可用，仅靠本地账本防重。' };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * 进首页 → 点「发表视频」→ 等 URL 到 /post/create → 等表单 iframe 挂载。
 */
async function openUploadPage(page) {
  await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
  // cookie 失效会被前端跳到登录页
  try {
    await page.waitForURL(/\/login\.html/, { timeout: 8000 });
    return { ok: false, status: 'NEED_LOGIN' };
  } catch {
    // 8 秒内未跳转，正常
  }
  if (hasQrConnectFrame(page)) return { ok: false, status: 'NEED_LOGIN' };
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

  const entry = page.locator('button.weui-desktop-btn').filter({ hasText: '发表视频' }).first();
  try {
    await entry.waitFor({ state: 'visible', timeout: 30000 });
    await entry.click();
  } catch {
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
  }
  await page.waitForURL(/\/platform\/post\/create/, { timeout: 60000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  return { ok: true };
}

/**
 * 遍历主 frame 与所有 iframe 寻找 file input（最长等 60 秒，期间重试点「发表视频」）。
 */
async function findFileInput(page, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let clicked = false;
  while (Date.now() < deadline) {
    const hit = await findFirstInAnyFrame(page, 'input[type="file"]');
    if (hit) return hit;
    if (!clicked) {
      try {
        const btns = await page.getByRole('button').all();
        for (const b of btns) {
          const txt = ((await b.innerText().catch(() => '')) || '').trim();
          if (txt.includes('发表视频') && (await b.isVisible().catch(() => false))) {
            await b.click({ force: true });
            clicked = true;
            break;
          }
        }
      } catch {
        // 忽略
      }
    }
    await page.waitForTimeout(1000);
  }
  return null;
}

/** 关闭「切换视频号」弹窗（非强制，点取消/×/Esc）。 */
async function dismissSwitchAccountDialog(page) {
  const candidates = [
    page.locator('.changeAccount-dialog button').filter({ hasText: '取消' }).first(),
    page.locator('.changeAccount-dialog .weui-desktop-dialog__close-btn').first(),
    page.locator('.common-dialog button').filter({ hasText: '取消' }).first(),
  ];
  for (const c of candidates) {
    try {
      if ((await c.count()) > 0 && (await c.isVisible().catch(() => false))) {
        await c.click({ timeout: 2000 });
        await page.waitForTimeout(600);
        return true;
      }
    } catch {
      // 继续
    }
  }
  await page.keyboard.press('Escape').catch(() => {});
  return false;
}

/** 移除会遮挡点击的遮罩层（只删可见的）。 */
async function clearOverlays(page) {
  await dismissSwitchAccountDialog(page);
  try {
    await page.evaluate(() => {
      document.querySelectorAll('.changeAccount-dialog, .common-dialog').forEach(e => {
        const r = e.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) e.remove();
      });
    });
  } catch {
    // 忽略
  }
}

/** 若出现「实名验证」弹窗：截图并等待管理员扫码，超时返回 false。 */
async function waitRealtimeVerification(page, cfg, epTag) {
  const dialog = page.locator('div.weui-desktop-dialog__wrp:visible').filter({ hasText: '实名验证' }).first();
  if (!(await dialog.count()) || !(await dialog.isVisible().catch(() => false))) return { needed: false, ok: true };
  const shot = path.join(cfg.artifactsDir, `${epTag}-channels-realtime-verify.png`);
  await safeScreenshot(page, shot);
  const timeoutMs = cfg.realtimeVerifyTimeoutMs || 180000;
  const done = await waitUntil(async () => !(await dialog.count()) || !(await dialog.isVisible().catch(() => false)), timeoutMs, 2000);
  return { needed: true, ok: done, screenshot: shot };
}

/**
 * 在描述编辑区写入标题、话题与简介。编辑器点击被弹窗遮挡时关弹窗重试。
 */
async function fillDescription(page, meta) {
  const editor = page.locator('div.input-editor').first();
  await editor.waitFor({ state: 'visible', timeout: 60000 });
  let clicked = false;
  for (let i = 0; i < 4; i++) {
    try {
      await editor.click({ timeout: 5000 });
      clicked = true;
      break;
    } catch {
      await dismissSwitchAccountDialog(page);
      await page.waitForTimeout(500);
    }
  }
  if (!clicked) await editor.click({ timeout: 8000, force: true });
  await humanPause(page, 500, 1300);
  // 清空已有内容
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Delete');
  // 标题 / 话题逐字键入，行间随机停顿
  await typeHuman(page, meta.title);
  await humanPause(page, 400, 1100);
  await page.keyboard.press('Enter');
  await humanPause(page, 300, 900);
  for (const tag of meta.tags || []) {
    await typeHuman(page, `#${tag}`, { min: 40, max: 110 });
    await humanPause(page, 300, 800);
    await page.keyboard.press('Space');
    await humanPause(page, 250, 700);
  }
  if (meta.description && meta.description.trim()) {
    await page.keyboard.press('Enter');
    await humanPause(page, 300, 800);
    // 逐行键入：contenteditable 内 Enter 为换行，不会触发表单提交
    const lines = meta.description.trim().split(/\n+/);
    for (let i = 0; i < lines.length; i++) {
      await typeHuman(page, lines[i], { min: 12, max: 40 });
      if (i < lines.length - 1) await page.keyboard.press('Enter');
    }
  }
}

/** 填短标题（7~15 字）。 */
async function fillShortTitle(page, meta) {
  if (!meta.shortTitle) return { ok: true, skipped: true };
  let field = page.locator('input[placeholder="填写短标题有机会获得更多流量"]').first();
  if (!(await field.count())) {
    field = page.getByText('短标题', { exact: true }).first().locator('..').locator('xpath=following-sibling::div').locator('span input[type="text"]').first();
  }
  if (!(await field.count())) return { ok: true, skipped: true, reason: 'SHORT_TITLE_INPUT_NOT_FOUND' };
  await field.fill(meta.shortTitle);
  return { ok: true, value: meta.shortTitle };
}

/** 合集：按名字精确选中；找不到则保持未选（界面允许留空）。 */
async function applyCollection(page, collectionName) {
  if (!collectionName) return { ok: true, skipped: true };
  try {
    const trigger = page.getByText('添加到合集').first();
    if (!(await trigger.count())) return { ok: false, reason: 'COLLECTION_ENTRY_NOT_FOUND' };
    const dropdown = trigger.locator('xpath=following-sibling::div').first();
    await dropdown.click({ timeout: 8000 });
    await page.waitForTimeout(800);
    const option = dropdown.locator('.option-list-wrap .option-item').filter({
      has: page.locator(`.name:text-is("${collectionName.trim()}")`),
    }).first();
    if (!(await option.count())) {
      await page.keyboard.press('Escape');
      return { ok: false, reason: `COLLECTION_NOT_FOUND:${collectionName}` };
    }
    try {
      await option.scrollIntoViewIfNeeded({ timeout: 3000 });
    } catch {
      // 忽略
    }
    try {
      await option.click({ timeout: 4000 });
    } catch {
      try {
        await option.click({ force: true, timeout: 4000 });
      } catch {
        await option.dispatchEvent('click');
      }
    }
    await page.waitForTimeout(500);
    return { ok: true, collectionName: collectionName.trim() };
  } catch (err) {
    await page.keyboard.press('Escape').catch(() => {});
    return { ok: false, reason: String(err && err.message ? err.message : err) };
  }
}

/** 视频标注：选「含AI生成内容」。 */
async function applyContentLabel(page, label) {
  if (!label) return { ok: true, skipped: true };
  try {
    const entry = page.getByText('选择视频标注', { exact: true }).first();
    if (!(await entry.count())) return { ok: false, reason: 'LABEL_ENTRY_NOT_FOUND' };
    await entry.click();
    await page.waitForTimeout(800);
    const option = page.getByText(label, { exact: true }).first();
    await option.waitFor({ state: 'visible', timeout: 5000 });
    await option.click();
    await page.waitForTimeout(500);
    return { ok: true, value: label };
  } catch (err) {
    await page.keyboard.press('Escape').catch(() => {});
    return { ok: false, reason: String(err && err.message ? err.message : err) };
  }
}

async function confirmCropDialog(page) {
  const crop = page.locator('div.weui-desktop-dialog').filter({ hasText: '裁剪封面图' }).first();
  if (!(await crop.count())) return;
  try {
    await crop.waitFor({ state: 'visible', timeout: 10000 });
    const ok = crop.locator('div.weui-desktop-dialog__ft button.weui-desktop-btn_primary').filter({ hasText: '确定' }).first();
    if (await ok.count()) {
      await ok.waitFor({ state: 'visible', timeout: 5000 });
      await ok.click();
      await page.waitForTimeout(1000);
    }
  } catch {
    // 继续尝试保存主弹窗
  }
}

async function setSingleThumbnail(page, thumbnailPath, selectors, dialogTitles, label) {
  let dialog = null;
  for (const sel of selectors) {
    const entry = page.locator(sel).first();
    try {
      if (!(await entry.count())) continue;
      await entry.waitFor({ state: 'visible', timeout: 3000 });
      await entry.click();
      await page.waitForTimeout(500);
      break;
    } catch {
      // 继续
    }
  }
  for (const t of dialogTitles) {
    const d = page.locator('div.weui-desktop-dialog').filter({ hasText: t }).first();
    if (await d.count()) {
      dialog = d;
      break;
    }
  }
  if (!dialog) return { ok: true, skipped: true, reason: `${label}封面弹窗未出现` };
  try {
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const input = dialog.locator('.single-cover-uploader-wrap input[type="file"]').first();
    await input.waitFor({ state: 'attached', timeout: 10000 });
    await input.setInputFiles(thumbnailPath);
    await page.waitForTimeout(2000);
    const confirm = dialog.locator('div.weui-desktop-dialog__ft button.weui-desktop-btn_primary').filter({ hasText: '确认' }).first();
    await confirm.waitFor({ state: 'visible', timeout: 10000 });
    await confirm.click();
    await page.waitForTimeout(800);
    await confirmCropDialog(page);
    return { ok: true, label };
  } catch (err) {
    return { ok: true, skipped: true, reason: `${label}封面设置失败：${String(err && err.message ? err.message : err)}` };
  }
}

async function setThumbnails(page, asset) {
  const out = { ok: true, landscape: null, portrait: null };
  if (asset.landscapeCoverPath && fs.existsSync(asset.landscapeCoverPath)) {
    out.landscape = await setSingleThumbnail(
      page, asset.landscapeCoverPath,
      ['div.horizontal-cover-wrap:has-text("4:3")', 'div[class*="cover-wrap"]:has-text("4:3")', 'div:has-text("横版封面"):has-text("4:3")'],
      ['编辑视频号动态封面', '编辑动态封面', '编辑封面'],
      '4:3 横版'
    );
  }
  if (asset.portraitCoverPath && fs.existsSync(asset.portraitCoverPath)) {
    out.portrait = await setSingleThumbnail(
      page, asset.portraitCoverPath,
      ['div.vertical-cover-wrap:has-text("3:4")', 'div.vertical-cover-wrap:has-text("个人主页卡片")', 'div[class*="cover-wrap"]:has-text("3:4")'],
      ['编辑个人主页卡片', '编辑封面'],
      '3:4 竖版'
    );
  }
  return out;
}

/** 发表按钮（排除「发表视频」入口按钮）。 */
function publishButton(page, isDraft) {
  if (isDraft) return page.getByRole('button', { name: '保存草稿', exact: true }).first();
  return page.locator('div.form-btns button').filter({ hasText: /^\s*发表\s*$/ }).first();
}

async function isPublishEnabled(page, isDraft) {
  const btn = publishButton(page, isDraft);
  if (!(await btn.count())) return false;
  const cls = (await btn.getAttribute('class')) || '';
  const disabled = (await btn.isDisabled().catch(() => false)) || cls.includes('weui-desktop-btn_disabled');
  return !disabled;
}

/** 发表后可能出现二次确认（确认/继续发表/知道了）。 */
async function clickSecondaryConfirm(page) {
  for (const name of ['确认', '确定', '继续发表', '知道了', '继续']) {
    const btn = page.locator('div.weui-desktop-dialog:visible').getByRole('button', { name, exact: true }).first();
    if ((await btn.count()) > 0 && (await btn.isVisible().catch(() => false))) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(1200);
      return true;
    }
  }
  return false;
}

/**
 * 执行单条视频的完整视频号发表流程：
 * 登录检查 → 进发表页 → 云端弱查重 → 投放视频 → 填描述/话题/简介 → 等上传 → 合集 → 视频标注 → 短标题 → 封面 → 发表/草稿 → 回查。
 * @param {object} cfg    平台配置
 * @param {object} asset  { videoPath, portraitCoverPath?, landscapeCoverPath?, tag }
 * @param {object} meta   { title, shortTitle, description, tags, matchTokens, rawTitle }
 * @param {object} opts   { dryRun, draft, skipRemoteDedup, headless }
 */
async function publishVideo(cfg, asset, meta, opts = {}) {
  const epTag = epTagOf(asset);
  const dryRun = Boolean(opts.dryRun);
  const saveDraft = Boolean(opts.draft || cfg.publishMode === 'draft');
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'CHANNELS_CHROME_PATH' });
  const label = meta.title;

  try {
    // 1. 进发表页（同时验证登录态）
    const opened = await openUploadPage(page);
    if (!opened.ok) {
      return { ok: false, status: 'NEED_LOGIN', url: page.url(), message: '视频号未登录或登录态已失效，请先执行 `node cli.js login --platform channels` 扫码登录。' };
    }
    const loginState = await evaluateLoginState(context, page);
    if (!loginState.loggedIn) {
      return { ok: false, status: 'NEED_LOGIN', url: page.url(), message: '视频号登录态已失效，请先执行 `node cli.js login --platform channels` 扫码登录。' };
    }

    // 2. 云端弱查重（管理页首屏可见作品）
    if (!opts.skipRemoteDedup) {
      const beforeWorks = await fetchRecentRemoteWorks(page);
      const dup = matchRemoteWork(beforeWorks, meta);
      if (dup.matched) {
        await persistStorageState(context, cfg.storageStateFile);
        return {
          ok: true,
          status: ALREADY_STATUS,
          itemId: dup.work.itemId || '',
          matchedTitle: dup.work.title,
          matchReason: dup.matchReason,
          nickname: loginState.nickname,
          message: `上传前云端查重命中：视频号作品管理页已存在「${dup.work.title}」，已跳过上传防止重复，并补记本地账本。`,
        };
      }
      // 回到发表页
      const reopened = await openUploadPage(page);
      if (!reopened.ok) return { ok: false, status: 'NEED_LOGIN', url: page.url(), message: '视频号登录态已失效。' };
    }

    // 3. 实名验证弹窗（新账号首次发表）
    const verify0 = await waitRealtimeVerification(page, cfg, epTag);
    if (verify0.needed && !verify0.ok) {
      return { ok: false, status: 'REALTIME_VERIFY_TIMEOUT', screenshot: verify0.screenshot, message: '视频号要求管理员微信扫码完成实名验证，等待超时；本次未发表。请先手动完成实名验证后重试。' };
    }

    // 4. 投放视频
    const fi = await findFileInput(page, 60000);
    if (!fi) {
      const shot = path.join(cfg.artifactsDir, `${epTag}-channels-no-file-input.png`);
      await safeScreenshot(page, shot, { fullPage: true });
      return { ok: false, status: 'FILE_INPUT_NOT_FOUND', screenshot: shot, url: page.url(), message: '未找到视频号文件上传框（表单 iframe 可能未挂载或页面已改版），请查看截图。' };
    }
    await fi.locator.setInputFiles(asset.videoPath);
    await humanPause(page, 2500, 5000);
    await clearOverlays(page);

    // 5. 描述区：标题 / 话题 / 简介
    await humanPause(page, 1000, 2500);
    await fillDescription(page, meta);

    // 6. 等上传完成（「发表」按钮可用），失败自动删掉重传，最多 3 次
    const uploadDeadline = Date.now() + (cfg.uploadTimeoutMs || 1800000);
    let uploadFinished = false;
    let retries = 0;
    const maxRetries = 3;
    while (Date.now() < uploadDeadline) {
      await clearOverlays(page);
      if (await isPublishEnabled(page, saveDraft)) { uploadFinished = true; break; }
      const failed = (await page.locator('div.status-msg.error').count()) > 0
        && (await page.locator('div.media-status-content div.tag-inner').filter({ hasText: '删除' }).count()) > 0;
      if (failed) {
        retries += 1;
        if (retries > maxRetries) {
          const shot = path.join(cfg.artifactsDir, `${epTag}-channels-upload-failed.png`);
          await safeScreenshot(page, shot, { fullPage: true });
          return { ok: false, status: 'VIDEO_UPLOAD_FAILED', screenshot: shot, message: `视频号上传连续失败 ${maxRetries} 次，已停止重试（常见原因：文件过大、上行带宽慢、走了代理）。` };
        }
        await page.locator('div.media-status-content div.tag-inner').filter({ hasText: '删除' }).first().click().catch(() => {});
        const delBtn = page.getByRole('button', { name: '删除', exact: true }).first();
        if (await delBtn.count()) await delBtn.click().catch(() => {});
        await page.waitForTimeout(2000);
        const again = await findFileInput(page, 30000);
        if (!again) break;
        await again.locator.setInputFiles(asset.videoPath);
        await page.waitForTimeout(3000);
      }
      await page.waitForTimeout(2000);
    }
    if (!uploadFinished) {
      const shot = path.join(cfg.artifactsDir, `${epTag}-channels-upload-timeout.png`);
      await safeScreenshot(page, shot, { fullPage: true });
      return { ok: false, status: 'VIDEO_UPLOAD_TIMEOUT', screenshot: shot, message: '等待视频号视频上传完成超时（「发表」按钮一直不可用），未点击发表。' };
    }

    // 7. 合集（上传完成、表单稳定后再选，否则上传中选的会被重置）
    await humanPause(page, 900, 2200);
    const collectionRes = await applyCollection(page, cfg.collectionName);
    if (cfg.collectionName && !collectionRes.ok && cfg.requireCollection && !dryRun) {
      const shot = path.join(cfg.artifactsDir, `${epTag}-channels-collection-failed.png`);
      await safeScreenshot(page, shot, { fullPage: true });
      return { ok: false, status: 'COLLECTION_FAILED', detail: collectionRes, screenshot: shot, message: `视频号合集「${cfg.collectionName}」选择失败（${collectionRes.reason}），已中止发表。` };
    }

    // 8. 视频标注（合规）
    await humanPause(page, 700, 1800);
    const labelText = cfg.declaration || '含AI生成内容';
    const labelRes = await applyContentLabel(page, labelText);
    if (!labelRes.ok && cfg.requireDeclaration !== false) {
      const shot = path.join(cfg.artifactsDir, `${epTag}-channels-label-failed.png`);
      await safeScreenshot(page, shot, { fullPage: true });
      return { ok: false, status: 'DECLARATION_FAILED', detail: labelRes, screenshot: shot, message: `视频标注「${labelText}」设置失败（${labelRes.reason}），已中止发表以合规。` };
    }

    // 9. 短标题
    const shortRes = await fillShortTitle(page, meta);

    // 10. 封面（失败不阻断）
    const thumbRes = await setThumbnails(page, asset);

    // 11. 发表前截图
    await clearOverlays(page);
    await humanPause(page, 1000, 2600);
    const verify1 = await waitRealtimeVerification(page, cfg, epTag);
    if (verify1.needed && !verify1.ok) {
      return { ok: false, status: 'REALTIME_VERIFY_TIMEOUT', screenshot: verify1.screenshot, message: '发表前要求管理员实名验证，等待超时；本次未发表。' };
    }
    const beforeShot = path.join(cfg.artifactsDir, `${epTag}-channels-before-publish.png`);
    await safeScreenshot(page, beforeShot, { fullPage: true });
    // 页面是内部滚动容器，fullPage 截不到下半部分：把「发表」按钮滚进视野再截一张，用于核对视频标注/合集
    try {
      await publishButton(page, saveDraft).scrollIntoViewIfNeeded({ timeout: 5000 });
      await page.waitForTimeout(500);
    } catch {
      // 忽略
    }
    const beforeShotBottom = path.join(cfg.artifactsDir, `${epTag}-channels-before-publish-bottom.png`);
    await safeScreenshot(page, beforeShotBottom);

    if (dryRun) {
      await persistStorageState(context, cfg.storageStateFile);
      return {
        ok: true,
        status: 'DRY_RUN_OK',
        nickname: loginState.nickname,
        shortTitle: shortRes,
        label: labelRes,
        collection: collectionRes,
        thumbnails: thumbRes,
        screenshot: beforeShot,
        screenshotBottom: beforeShotBottom,
        message: `视频号干跑验证完成（未点发表）：描述、短标题、视频标注与封面已填写，截图见 ${beforeShot}。`,
      };
    }

    // 12. 发表 / 存草稿
    const ready = await waitUntil(() => isPublishEnabled(page, saveDraft), 60000, 1000);
    if (!ready) {
      return { ok: false, status: 'PUBLISH_BUTTON_DISABLED', screenshot: beforeShot, message: `视频号「${saveDraft ? '保存草稿' : '发表'}」按钮在 60 秒内未变为可用，未触发发表。` };
    }
    const btn = publishButton(page, saveDraft);
    await humanPause(page, 1500, 3500);
    let clicked = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        if (!(await btn.count())) break;
        try {
          await btn.click({ timeout: 4000 });
        } catch {
          await btn.evaluate('el => el.click()');
        }
        clicked = true;
        await page.waitForTimeout(1000);
        await clickSecondaryConfirm(page);
        const cur = page.url();
        if (saveDraft) {
          if (/\/post\/list/.test(cur) || /draft/.test(cur)) break;
        } else if (!cur.includes('/post/create') || !(await btn.count())) {
          break;
        }
        const verify2 = await waitRealtimeVerification(page, cfg, epTag);
        if (verify2.needed && !verify2.ok) {
          return { ok: false, status: 'REALTIME_VERIFY_TIMEOUT', clicked, screenshot: verify2.screenshot, message: '点「发表」后要求管理员实名验证，等待超时；发表结果未确认。' };
        }
      } catch {
        await page.waitForTimeout(1000);
      }
    }

    const afterShot = path.join(cfg.artifactsDir, `${epTag}-channels-after-publish.png`);
    await safeScreenshot(page, afterShot, { fullPage: true });
    const curUrl = page.url();

    if (saveDraft) {
      if (/\/post\/list/.test(curUrl) || /draft/.test(curUrl) || clicked) {
        await persistStorageState(context, cfg.storageStateFile);
        return { ok: true, status: 'SAVED_DRAFT', nickname: loginState.nickname, shortTitle: shortRes, label: labelRes, collection: collectionRes, screenshot: afterShot, message: `「${label}」已保存到视频号草稿箱。` };
      }
      return { ok: false, status: 'PUBLISH_NOT_TRIGGERED', screenshot: afterShot, message: '未触发视频号「保存草稿」。' };
    }

    const leftCreate = !curUrl.includes('/post/create');
    const btnGone = clicked && !(await btn.count());
    await persistStorageState(context, cfg.storageStateFile);

    // 13. 回查作品管理页（弱查重）
    let verify = { matched: false, work: null };
    if (leftCreate || btnGone) {
      for (let round = 0; round < 3; round++) {
        await page.waitForTimeout(round === 0 ? 3000 : 5000);
        const works = await fetchRecentRemoteWorks(page);
        verify = matchRemoteWork(works, meta);
        if (verify.matched) break;
      }
    }

    if (verify.matched || leftCreate || btnGone) {
      return {
        ok: true,
        status: 'UPLOADED',
        itemId: (verify.work && verify.work.itemId) || '',
        verifiedOnManage: verify.matched,
        verifyReason: verify.matched ? verify.matchReason : (leftCreate ? 'LEFT_CREATE_PAGE' : 'PUBLISH_BUTTON_GONE'),
        nickname: loginState.nickname,
        shortTitle: shortRes,
        label: labelRes,
        collection: collectionRes,
        beforeScreenshot: beforeShot,
        afterScreenshot: afterShot,
        message: `「${label}」已发表到视频号${verify.matched ? '并在作品管理页回查确认' : '（页面已离开发表页；管理页未解析到标题时属弱确认）'}。`,
      };
    }

    if (clicked) {
      return { ok: false, status: 'UNCERTAIN', beforeScreenshot: beforeShot, afterScreenshot: afterShot, message: `「${label}」已点击发表但页面未变化且回查未确认，已记为 uncertain 并锁定重发；请到视频号助手作品管理页核实。` };
    }
    return { ok: false, status: 'PUBLISH_NOT_TRIGGERED', screenshot: afterShot, message: '未触发视频号「发表」，本次未发表，可直接重跑。' };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = {
  id: 'channels',
  label: '视频号',
  LOGIN_URL,
  HOME_URL,
  UPLOAD_URL,
  MANAGE_URL,
  ALREADY_STATUS,
  loginInteractive,
  checkLogin,
  listRemoteWorks,
  fetchRecentRemoteWorks,
  publishVideo,
};
