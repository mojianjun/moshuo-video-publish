'use strict';

/**
 * 抖音创作者中心适配器（creator.douyin.com）。
 * 选择器与流程沿用本机已连续实测发布 36+ 集的抖音上传器，仅把「剧集」解耦为通用「资产」。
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

const LOGIN_URL = 'https://creator.douyin.com/';
const UPLOAD_URL = 'https://creator.douyin.com/creator-micro/content/upload';
const MANAGE_URL = 'https://creator.douyin.com/creator-micro/content/manage';
const ALREADY_STATUS = 'ALREADY_ON_DOUYIN';

function epTagOf(asset) {
  return String(asset.tag || 'video').slice(0, 60);
}

/**
 * 清理会遮挡点击的浮层（话题下拉、新手引导、残留非模态 Semi 浮层）并让当前焦点失焦。
 */
async function clearBlockingOverlays(page) {
  try {
    await page.keyboard.press('Escape');
  } catch {
    // 忽略
  }
  try {
    await page.evaluate(() => {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      document.querySelectorAll('.shepherd-element, .shepherd-modal-overlay-container').forEach(e => e.remove());
      document.querySelectorAll('[class*="mention-wrapper"]').forEach(e => {
        const portal = e.closest('.semi-portal');
        (portal || e).remove();
      });
      document.querySelectorAll('.semi-portal').forEach(e => {
        if (!e.querySelector('.semi-modal, .semi-modal-content')) e.remove();
      });
    });
  } catch {
    // 忽略
  }
  await page.waitForTimeout(350);
}

/**
 * 检查当前页面与 Cookie 是否真正处于已登录状态。
 */
async function evaluateLoginState(context, page) {
  const url = page.url();
  const cookies = await context.cookies('https://creator.douyin.com');
  const hasSessionCookie = cookies.some(
    c => (c.name === 'sessionid' || c.name === 'sessionid_ss' || c.name === 'sid_tt') && Boolean(c.value)
  );

  const inCreatorMicro = url.includes('creator.douyin.com/creator-micro');
  let hasLoginMarker = false;
  try {
    const markers = [
      page.getByText('扫码登录', { exact: true }).first(),
      page.getByText('手机号登录', { exact: true }).first(),
      page.getByText('验证码登录', { exact: true }).first(),
      page.locator('img[aria-label="二维码"]').first(),
    ];
    for (const m of markers) {
      if (await m.count() > 0 && await m.isVisible()) {
        hasLoginMarker = true;
        break;
      }
    }
  } catch {
    // 忽略瞬态 DOM 检测异常
  }

  let nickname = '';
  if (inCreatorMicro && !hasLoginMarker) {
    try {
      nickname = await page.evaluate(() => {
        const sels = [
          '[class*="avatar"] + [class*="name"]',
          '[class*="header"] [class*="name"]',
          '[class*="user-info"] [class*="name"]',
          '[class*="nickname"]',
        ];
        for (const s of sels) {
          const el = document.querySelector(s);
          const txt = el ? (el.textContent || '').trim() : '';
          if (txt && txt.length <= 32 && !/创作者|发布|首页/.test(txt)) return txt;
        }
        return '';
      });
    } catch {
      nickname = '';
    }
  }

  const loggedIn = inCreatorMicro && !hasLoginMarker && hasSessionCookie;
  return { loggedIn, inCreatorMicro, hasLoginMarker, hasSessionCookie, nickname, url };
}

/**
 * 提取抖音登录二维码 data URL 并落盘为 PNG。
 */
async function extractAndSaveQrCode(page, qrPath, fullPagePath, maxWaitSec = 25) {
  const selectors = [
    'img[aria-label="二维码"][src^="data:image"]',
    'div#animate_qrcode_container img[src^="data:image"]',
    'div[class*="animate_qrcode_container"] img[src^="data:image"]',
    'div[class*="scan_qrcode_login_content"] img[src^="data:image"]',
  ];

  for (let i = 0; i < maxWaitSec; i++) {
    const src = await page.evaluate((sels) => {
      for (const sel of sels) {
        const el = document.querySelector(sel);
        const s = el ? (el.getAttribute('src') || '') : '';
        if (s.startsWith('data:image/')) return s;
      }
      const imgs = Array.from(document.querySelectorAll('img'));
      for (const img of imgs) {
        const s = img.getAttribute('src') || '';
        const r = img.getBoundingClientRect();
        if (s.startsWith('data:image/png;base64,') && r.width >= 100 && r.width <= 320 && Math.abs(r.width - r.height) <= 15) {
          return s;
        }
      }
      return '';
    }, selectors);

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

/**
 * 启动交互式扫码登录（有头浏览器 + 导出二维码 PNG + 自动刷新失效二维码 + 等待登录完成）。
 */
async function loginInteractive(cfg, opts = {}) {
  const timeoutMs = opts.timeoutMs || cfg.loginTimeoutMs || 300000;
  const artifactsDir = cfg.artifactsDir;
  fs.mkdirSync(artifactsDir, { recursive: true });
  const qrPath = path.join(artifactsDir, 'douyin-login-qr.png');
  const pageShotPath = path.join(artifactsDir, 'douyin-login-page.png');
  const { context, page } = await launchProfileContext(cfg, { headless: false, chromeEnvKey: 'DOUYIN_CHROME_PATH' });

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);

    let state = await evaluateLoginState(context, page);
    if (state.loggedIn) {
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, status: 'ALREADY_LOGGED_IN', nickname: state.nickname, url: state.url, message: `抖音创作者中心已处于登录状态${state.nickname ? `（账号：${state.nickname}）` : ''}。` };
    }

    const qr = await extractAndSaveQrCode(page, qrPath, pageShotPath, 25);
    await page.bringToFront().catch(() => {});
    await page.evaluate(() => {
      if (document.getElementById('moshuo-douyin-login-banner')) return;
      const bar = document.createElement('div');
      bar.id = 'moshuo-douyin-login-banner';
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#111827;color:#fef08a;padding:12px 20px;font-size:15px;font-weight:700;text-align:center;box-shadow:0 2px 10px rgba(0,0,0,.35);font-family:"Microsoft YaHei",sans-serif;';
      bar.textContent = '【自动化任务提示】请用手机「抖音 App」扫下方二维码登录创作者中心；登录成功后窗口会自动关闭并保存登录态。';
      document.body.appendChild(bar);
    }).catch(() => {});
    if (opts.onQrReady) opts.onQrReady(qr);

    const deadline = Date.now() + timeoutMs;
    let saw2fa = false;
    while (Date.now() < deadline) {
      state = await evaluateLoginState(context, page);
      if (state.loggedIn) {
        await page.waitForTimeout(2000);
        await persistStorageState(context, cfg.storageStateFile);
        return { ok: true, status: 'LOGGED_IN', nickname: state.nickname, url: state.url, qrPath: qr.qrPath, message: `抖音扫码登录成功并已持久化登录态${state.nickname ? `（账号：${state.nickname}）` : ''}。` };
      }

      try {
        const expired = page.getByText(/二维码已?失效/).first();
        if (await expired.count() > 0 && await expired.isVisible()) {
          await expired.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1500);
          const refreshed = await extractAndSaveQrCode(page, qrPath, pageShotPath, 15);
          if (opts.onQrRefreshed) opts.onQrRefreshed(refreshed);
        }
      } catch {
        // 忽略瞬态异常
      }

      if (!saw2fa) {
        try {
          const sms = page.locator('input[placeholder*="验证码"], input[placeholder*="短信"]').first();
          if (await sms.count() > 0 && await sms.isVisible() && page.url() !== LOGIN_URL) {
            saw2fa = true;
            if (opts.onNeed2fa) opts.onNeed2fa();
          }
        } catch {
          // 忽略
        }
      }

      await page.waitForTimeout(2000);
    }

    return { ok: false, status: 'LOGIN_TIMEOUT', qrPath: qr.qrPath, url: page.url(), message: `等待抖音扫码登录超时（${Math.round(timeoutMs / 1000)} 秒），请重新执行 login 命令扫码。` };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * 校验持久 Profile 的抖音登录态是否有效。
 */
async function checkLogin(cfg, opts = {}) {
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'DOUYIN_CHROME_PATH' });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3500);
      const st = await evaluateLoginState(context, page);
      if (st.loggedIn) {
        await persistStorageState(context, cfg.storageStateFile);
        return { ok: true, loggedIn: true, platform: 'douyin', nickname: st.nickname, url: st.url, message: `抖音登录态有效${st.nickname ? `（账号：${st.nickname}）` : ''}。` };
      }
      await page.waitForTimeout(1500);
    }
    const finalState = await evaluateLoginState(context, page);
    return { ok: true, loggedIn: false, platform: 'douyin', nickname: '', url: finalState.url, message: '抖音未登录或登录态已过期，请先执行 `node cli.js login --platform douyin` 扫码登录。' };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * 递归从抖音作品管理 JSON 响应体中抽取作品条目。
 */
function extractWorksFromJson(obj, out, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item && typeof item === 'object') {
        const itemId = item.item_id_str || item.item_id || item.aweme_id || item.id_str || '';
        const title = item.item_title || item.title || item.desc || item.text || '';
        if (title && typeof title === 'string' && title.trim().length >= 4) {
          out.push({ itemId: itemId ? String(itemId) : '', title: title.trim(), text: typeof item.desc === 'string' ? item.desc.trim() : title.trim(), source: 'api' });
        }
        extractWorksFromJson(item, out, depth + 1);
      }
    }
    return;
  }
  for (const key of Object.keys(obj)) {
    if (key === 'aweme_list' || key === 'item_info_list' || key === 'items' || key === 'data' || key === 'list' || key === 'work_list') {
      extractWorksFromJson(obj[key], out, depth + 1);
    }
  }
}

/**
 * 拉取抖音作品管理页最近作品（API 拦截 + DOM 兜底双路采集）。
 */
async function fetchRecentRemoteWorks(page) {
  const apiWorks = [];
  const onResponse = async (res) => {
    try {
      const url = res.url();
      if (!/creator\.douyin\.com/i.test(url)) return;
      if (!/(work_list|item\/list|aweme\/list|content\/manage|micro\/content)/i.test(url)) return;
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (!ct.includes('json')) return;
      const json = await res.json().catch(() => null);
      if (json) extractWorksFromJson(json, apiWorks);
    } catch {
      // 忽略单条解析异常
    }
  };

  page.on('response', onResponse);
  try {
    await page.goto(MANAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(4500);
  } finally {
    page.off('response', onResponse);
  }

  const domWorks = await page.evaluate(() => {
    const out = [];
    const seen = new Set();
    const selectors = [
      '[class*="video-card"] [class*="title"]',
      '[class*="work-card"] [class*="title"]',
      '[class*="info-title"]',
      '[class*="content-title"]',
      '[class*="item-title"]',
    ];
    for (const sel of selectors) {
      document.querySelectorAll(sel).forEach(el => {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length >= 4 && !seen.has(txt)) {
          seen.add(txt);
          out.push({ itemId: '', title: txt, text: txt, source: 'dom' });
        }
      });
    }
    return out.slice(0, 50);
  }).catch(() => []);

  const merged = [];
  const seenKeys = new Set();
  for (const w of [...apiWorks, ...domWorks]) {
    const key = `${w.itemId || ''}::${w.title}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push(w);
  }
  return merged.slice(0, 60);
}

async function listRemoteWorks(cfg, opts = {}) {
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'DOUYIN_CHROME_PATH' });
  try {
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
    const st = await evaluateLoginState(context, page);
    if (!st.loggedIn) return { ok: false, status: 'NEED_LOGIN', works: [], message: '抖音未登录或登录态已过期。' };
    const works = await fetchRecentRemoteWorks(page);
    await persistStorageState(context, cfg.storageStateFile);
    return { ok: true, status: 'OK', platform: 'douyin', nickname: st.nickname, count: works.length, works };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * 填写标题、简介与话题。
 */
async function fillTitleAndDescription(page, meta) {
  const titleInput = page.locator('input[placeholder*="填写作品标题"]').first();
  await titleInput.waitFor({ state: 'visible', timeout: 120000 });
  await humanPause(page, 800, 2000);
  await titleInput.click();
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Delete');
  // 逐字键入标题：避免 fill() 一次性赋值留下"非键盘输入"特征
  await typeHuman(page, meta.title);
  await humanPause(page, 600, 1600);

  const descEditor = page.locator('div.zone-container[contenteditable="true"]').first();
  await descEditor.waitFor({ state: 'visible', timeout: 60000 });
  await descEditor.click();
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Delete');

  if (meta.description && meta.description.trim()) {
    await page.keyboard.insertText(meta.description.trim());
  }

  for (const tag of meta.tags || []) {
    await page.keyboard.type(` #${tag}`, { delay: 30 });
    await humanPause(page, 350, 900);
    await page.keyboard.press('Space');
    await humanPause(page, 250, 700);
  }

  await page.keyboard.press('Escape');
  await clearBlockingOverlays(page);
}

/**
 * 设置抖音「自主声明」（默认「内容由AI生成」）。
 */
async function setSelfDeclaration(page, declaration) {
  if (!declaration) return { ok: true, skipped: true };

  const targetNorm = declaration.replace(/\s+/g, '');
  await clearBlockingOverlays(page);

  const entryTexts = ['请选择自主声明', '请选择声明类型', '添加自主声明', '自主声明', '作品声明'];
  let entry = null;
  for (const txt of entryTexts) {
    const cand = page.getByText(txt).first();
    if (await cand.count() > 0) {
      entry = cand;
      break;
    }
  }
  if (!entry) return { ok: false, reason: 'DECLARATION_ENTRY_NOT_FOUND' };

  try {
    await entry.scrollIntoViewIfNeeded({ timeout: 4000 });
  } catch {
    // 忽略
  }
  try {
    await entry.click({ timeout: 5000 });
  } catch {
    await nativeClick(page, entry);
  }
  await page.waitForTimeout(1200);

  let dialog = page.locator('.semi-modal-content').filter({ hasText: /请选择声明类型|添加声明/ }).first();
  if (await dialog.count() === 0) {
    dialog = page.locator('.semi-modal-body').filter({ hasText: /请选择声明类型|添加声明/ }).first();
  }
  if (await dialog.count() === 0) return { ok: false, reason: 'DECLARATION_DIALOG_NOT_OPENED' };
  await dialog.waitFor({ state: 'visible', timeout: 6000 });

  const radios = dialog.locator('label.semi-radio');
  const radioCount = await radios.count();
  let picked = false;
  for (let i = 0; i < radioCount; i++) {
    const r = radios.nth(i);
    const txt = ((await r.innerText().catch(() => '')) || '').replace(/\s+/g, '');
    if (txt.includes(targetNorm)) {
      try {
        await r.click({ timeout: 5000 });
      } catch {
        await nativeClick(page, r);
      }
      picked = true;
      break;
    }
  }
  if (!picked) {
    const fallbackOpt = dialog.getByText(new RegExp(declaration.split('').join('\\s*'))).first();
    if (await fallbackOpt.count() > 0) {
      await nativeClick(page, fallbackOpt);
      picked = true;
    }
  }
  if (!picked) return { ok: false, reason: `DECLARATION_OPTION_NOT_FOUND:${declaration}` };

  await page.waitForTimeout(400);

  let confirmBtn = dialog.locator('button.semi-button-primary').filter({ hasText: '确定' }).first();
  if (await confirmBtn.count() === 0) confirmBtn = dialog.getByRole('button', { name: '确定' }).first();
  if (await confirmBtn.count() === 0) confirmBtn = page.getByRole('button', { name: '确定' }).first();
  try {
    await confirmBtn.click({ timeout: 5000 });
  } catch {
    await nativeClick(page, confirmBtn);
  }
  await dialog.waitFor({ state: 'hidden', timeout: 6000 }).catch(() => {});
  return { ok: true, declaration };
}

/**
 * 可选：添加到已存在的抖音合集。
 */
async function applyCollection(page, collectionName) {
  if (!collectionName || !collectionName.trim()) return { ok: true, skipped: true };
  try {
    await clearBlockingOverlays(page);
    const trigger = page.locator('[class*="select-collection-"]').first();
    if (await trigger.count() === 0) return { ok: false, reason: 'COLLECTION_SELECT_NOT_FOUND' };
    const selection = trigger.locator('.semi-select-selection');
    try {
      await selection.click({ timeout: 5000 });
    } catch {
      await clearBlockingOverlays(page);
      await nativeClick(page, selection);
    }
    await page.waitForTimeout(800);

    const option = page.locator('.semi-select-option.collection-option').filter({
      has: page.locator(`[class*="option-title-"]:text-is("${collectionName.trim()}")`),
    }).first();
    if (await option.count() === 0) {
      await page.keyboard.press('Escape');
      return { ok: false, reason: `COLLECTION_NOT_FOUND:${collectionName}` };
    }
    try {
      await option.click({ timeout: 5000 });
    } catch {
      await nativeClick(page, option);
    }
    await page.waitForTimeout(500);
    return { ok: true, collectionName: collectionName.trim() };
  } catch (err) {
    await page.keyboard.press('Escape').catch(() => {});
    return { ok: false, reason: String(err && err.message ? err.message : err) };
  }
}

/**
 * 将封面按原图底色适配为抖音 3:4 / 4:3（需 Python + Pillow），失败回退原图。
 */
function prepareFittedCover(mode, srcPath, artifactsDir, epTag) {
  if (!srcPath || !fs.existsSync(srcPath)) return srcPath;
  const pyBin = ['python', 'python3', 'py'].find(p => {
    try {
      execFileSync(p, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 8000 });
      return true;
    } catch {
      return false;
    }
  });
  const scriptPath = path.join(__dirname, '..', 'fit_cover.py');
  if (!pyBin || !fs.existsSync(scriptPath)) return srcPath;

  const outPath = path.join(artifactsDir, `${epTag}-cover-${mode === 'portrait' ? '3x4' : '4x3'}.png`);
  try {
    execFileSync(pyBin, ['-X', 'utf8', scriptPath, mode, srcPath, outPath, mode === 'portrait' ? '0.03' : '0.04'], {
      stdio: 'ignore',
      timeout: 15000,
    });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) return outPath;
  } catch {
    // 降级使用原封面图
  }
  return srcPath;
}

/**
 * 上传竖版(3:4) + 横版(4:3) 适配双封面。
 */
async function setVideoCovers(page, portraitCoverPath, landscapeCoverPath, artifactsDir, epTag) {
  const fittedPortrait = portraitCoverPath ? prepareFittedCover('portrait', portraitCoverPath, artifactsDir, epTag) : null;
  const fittedLandscape = landscapeCoverPath ? prepareFittedCover('landscape', landscapeCoverPath, artifactsDir, epTag) : null;
  const hasPortrait = Boolean(fittedPortrait && fs.existsSync(fittedPortrait));
  const hasLandscape = Boolean(fittedLandscape && fs.existsSync(fittedLandscape));
  if (!hasPortrait && !hasLandscape) return { ok: true, skipped: true };

  await clearBlockingOverlays(page);
  let coverArea = page.locator('[class*="cover-"]').filter({ has: page.locator('img') }).first();
  if (await coverArea.count() === 0) coverArea = page.locator('[class*="cover"]').first();
  await coverArea.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(1200);

  const modalSelector = 'div.dy-creator-content-modal';
  const modal = page.locator(modalSelector).first();
  let opened = false;

  for (let attempt = 0; attempt < 4; attempt++) {
    let trigger = null;
    for (let h = 0; h < 2; h++) {
      await coverArea.hover({ force: true }).catch(() => {});
      await page.waitForTimeout(500);
      for (const txt of ['编辑封面', '选择封面', '设置封面']) {
        const t = page.getByText(txt, { exact: true }).first();
        if (await t.count() > 0 && await t.isVisible()) {
          trigger = t;
          break;
        }
      }
      if (trigger) break;
    }
    await nativeClick(page, trigger || coverArea);
    try {
      await page.waitForSelector(modalSelector, { timeout: 5000 });
      opened = true;
      break;
    } catch {
      // 重试打开封面弹窗
    }
  }

  if (!opened) return { ok: false, reason: 'COVER_MODAL_NOT_OPENED' };

  await page.waitForTimeout(1200);

  async function pickCoverUploadInput() {
    let inp = modal.locator('.semi-upload:has(.semi-upload-drag-area-main-text) input.semi-upload-hidden-input').first();
    if (await inp.count() === 0) inp = modal.locator('input.semi-upload-hidden-input').last();
    return inp;
  }

  let portraitUploaded = false;
  let landscapeUploaded = false;

  if (hasPortrait) {
    await modal.getByText('设置竖封面', { exact: true }).first().click({ timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(600);
    const inp = await pickCoverUploadInput();
    await inp.setInputFiles(fittedPortrait);
    await page.waitForTimeout(2500);
    portraitUploaded = true;
  }

  if (hasLandscape && fittedLandscape !== fittedPortrait) {
    const hTab = modal.getByText('设置横封面', { exact: true }).first();
    if (await hTab.count() > 0) {
      await hTab.click({ timeout: 3000 }).catch(async () => { await nativeClick(page, hTab); });
      await page.waitForTimeout(900);
      const inp = await pickCoverUploadInput();
      await inp.setInputFiles(fittedLandscape);
      await page.waitForTimeout(2500);
      landscapeUploaded = true;
    }
  }

  const getFinishBtn = () => modal.getByRole('button', { name: '完成', exact: true }).first();
  for (let i = 0; i < 30; i++) {
    const b = getFinishBtn();
    if (await b.count() > 0) {
      const cls = (await b.getAttribute('class')) || '';
      if (!cls.includes('semi-button-disabled')) break;
    }
    await page.waitForTimeout(500);
  }

  let closed = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    let btn = getFinishBtn();
    if (await btn.count() === 0) btn = modal.locator('button.semi-button').filter({ hasText: '完成' }).first();
    if (await btn.count() > 0 && await btn.isVisible()) {
      await btn.click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(1200);
      if (await modal.count() === 0) {
        closed = true;
        break;
      }
      await nativeClick(page, btn);
      await page.waitForTimeout(1200);
      if (await modal.count() === 0) {
        closed = true;
        break;
      }
    }
    for (const cname of ['确定', '确认', '仍然完成', '仍要完成', '继续']) {
      const confirm = page.locator('.semi-modal-content').getByRole('button', { name: cname, exact: true }).first();
      if (await confirm.count() > 0 && await confirm.isVisible()) {
        await nativeClick(page, confirm);
        await page.waitForTimeout(1200);
        break;
      }
    }
    if (await modal.count() === 0) {
      closed = true;
      break;
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(800);
    if (await modal.count() === 0) {
      closed = true;
      break;
    }
  }

  return closed
    ? { ok: true, portraitUploaded, landscapeUploaded, portraitCoverPath, landscapeCoverPath }
    : { ok: false, reason: 'COVER_MODAL_NOT_CLOSED', portraitUploaded, landscapeUploaded };
}

/**
 * 若发布前提示「请设置封面后再发布」，自动选择首个推荐封面兜底。
 */
async function handleAutoCoverFallback(page) {
  try {
    const tip = page.getByText('请设置封面后再发布').first();
    if (await tip.count() === 0 || !(await tip.isVisible())) return false;
    const rec = page.locator('[class^="recommendCover-"]').first();
    if (await rec.count() > 0) {
      await rec.click();
      await page.waitForTimeout(1000);
      const confirmBtn = page.getByRole('button', { name: '确定' }).first();
      if (await confirmBtn.count() > 0 && await confirmBtn.isVisible()) {
        await confirmBtn.click();
        await page.waitForTimeout(1000);
      }
      return true;
    }
  } catch {
    // 忽略
  }
  return false;
}

/**
 * 执行单条视频的完整抖音发布流程：
 * 登录检查 → 云端查重 → 投放视频 → 填表 → 等上传 → AI 声明 → 合集 → 封面 → 发布/草稿 → 回查确认。
 * @param {object} cfg      平台配置
 * @param {object} asset    { videoPath, portraitCoverPath, landscapeCoverPath, tag }
 * @param {object} meta     { title, description, tags, matchTokens, rawTitle }
 * @param {object} opts     { dryRun, draft, skipRemoteDedup, headless }
 */
async function publishVideo(cfg, asset, meta, opts = {}) {
  const epTag = epTagOf(asset);
  const dryRun = Boolean(opts.dryRun);
  const saveDraft = Boolean(opts.draft || cfg.publishMode === 'draft');
  const { context, page } = await launchProfileContext(cfg, { headless: opts.headless, chromeEnvKey: 'DOUYIN_CHROME_PATH' });
  const label = meta.title;

  try {
    // 1. 校验登录态
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3500);
    const loginState = await evaluateLoginState(context, page);
    if (!loginState.loggedIn) {
      return { ok: false, status: 'NEED_LOGIN', message: '抖音未登录或登录态已失效，请先执行 `node cli.js login --platform douyin` 扫码登录。' };
    }

    // 2. 上传前云端作品管理页查重
    if (!opts.skipRemoteDedup) {
      const beforeWorks = await fetchRecentRemoteWorks(page);
      const dupCheck = matchRemoteWork(beforeWorks, meta);
      if (dupCheck.matched) {
        await persistStorageState(context, cfg.storageStateFile);
        return {
          ok: true,
          status: ALREADY_STATUS,
          itemId: dupCheck.work.itemId || '',
          matchedTitle: dupCheck.work.title,
          matchReason: dupCheck.matchReason,
          nickname: loginState.nickname,
          message: `上传前云端查重命中：抖音作品管理页已存在「${dupCheck.work.title}」，已跳过上传防止重复，并补记本地账本。`,
        };
      }
    }

    // 3. 进入视频上传页并投放视频文件
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await humanPause(page, 1500, 3500);

    let fileInput = page.locator("input.upload-btn-input, div[class^='container'] input[accept*='video']").first();
    if (await fileInput.count() === 0) {
      fileInput = page.locator("div[class^='container'] input[type='file'], input[type='file']").first();
    }
    await fileInput.waitFor({ state: 'attached', timeout: 45000 });
    await fileInput.setInputFiles(asset.videoPath);
    await humanPause(page, 1200, 2600);

    // 4. 等待跳转至发布表单页
    const enterDeadline = Date.now() + 60000;
    let enteredPublishPage = false;
    while (Date.now() < enterDeadline) {
      const cur = page.url();
      if (cur.includes('creator-micro/content/publish') || cur.includes('creator-micro/content/post/video')) {
        enteredPublishPage = true;
        break;
      }
      await page.waitForTimeout(800);
    }
    if (!enteredPublishPage) {
      const errShot = path.join(cfg.artifactsDir, `${epTag}-douyin-enter-publish-failed.png`);
      await safeScreenshot(page, errShot, { fullPage: true });
      return { ok: false, status: 'ENTER_PUBLISH_PAGE_FAILED', screenshot: errShot, url: page.url(), message: '投递视频文件后未能进入抖音发布编辑页，请查看截图排查。' };
    }

    // 5. 填写标题、简介与话题
    await fillTitleAndDescription(page, meta);

    // 6. 等待视频上传处理完成（监控上传失败并重试 1 次）
    const uploadDeadline = Date.now() + (cfg.uploadTimeoutMs || 300000);
    let uploadFinished = false;
    let retried = false;
    while (Date.now() < uploadDeadline) {
      const doneCount = await page.locator('[class^="long-card"] div:has-text("重新上传"), :text("重新上传")').count();
      if (doneCount > 0) {
        uploadFinished = true;
        break;
      }
      const failCount = await page.locator('div.progress-div > div:has-text("上传失败"), :text("上传失败")').count();
      if (failCount > 0 && !retried) {
        retried = true;
        const retryInput = page.locator('div.progress-div [class^="upload-btn-input"], input[type="file"]').first();
        if (await retryInput.count() > 0) await retryInput.setInputFiles(asset.videoPath);
      }
      await page.waitForTimeout(2000);
    }
    if (!uploadFinished) {
      const errShot = path.join(cfg.artifactsDir, `${epTag}-douyin-upload-timeout.png`);
      await safeScreenshot(page, errShot, { fullPage: true });
      return { ok: false, status: 'VIDEO_UPLOAD_TIMEOUT', screenshot: errShot, message: '等待抖音视频上传处理超时，未点击发布。' };
    }

    // 7. 设置合规自主声明
    await humanPause(page, 800, 2000);
    const declText = cfg.declaration || '内容由AI生成';
    const declRes = await setSelfDeclaration(page, declText);
    if (!declRes.ok && cfg.requireDeclaration !== false) {
      const errShot = path.join(cfg.artifactsDir, `${epTag}-douyin-declaration-failed.png`);
      await safeScreenshot(page, errShot, { fullPage: true });
      return { ok: false, status: 'DECLARATION_FAILED', detail: declRes, screenshot: errShot, message: `合规自主声明「${declText}」设置失败（${declRes.reason}），已中止发布以避免违规限流。` };
    }

    // 8. 归入指定合集
    const collectionRes = await applyCollection(page, cfg.collectionName);
    if (cfg.collectionName && !collectionRes.ok && cfg.requireCollection !== false && !dryRun) {
      const errShot = path.join(cfg.artifactsDir, `${epTag}-douyin-collection-failed.png`);
      await safeScreenshot(page, errShot, { fullPage: true });
      return { ok: false, status: 'COLLECTION_FAILED', detail: collectionRes, screenshot: errShot, message: `合集「${cfg.collectionName}」选择失败（${collectionRes.reason}），已中止发布以避免漏归合集。` };
    }

    // 9. 上传双封面
    const coverRes = await setVideoCovers(page, asset.portraitCoverPath, asset.landscapeCoverPath, cfg.artifactsDir, epTag);

    // 10. 发布前全景截图
    await clearBlockingOverlays(page);
    await humanPause(page, 1200, 2800);
    const beforeShot = path.join(cfg.artifactsDir, `${epTag}-douyin-before-publish.png`);
    await safeScreenshot(page, beforeShot, { fullPage: true });

    if (dryRun) {
      await persistStorageState(context, cfg.storageStateFile);
      return {
        ok: true,
        status: 'DRY_RUN_OK',
        nickname: loginState.nickname,
        declaration: declRes,
        collection: collectionRes,
        cover: coverRes,
        screenshot: beforeShot,
        message: `抖音干跑验证完成（未点击发布）：表单、声明与封面已填写，截图见 ${beforeShot}。`,
      };
    }

    // 11. 草稿模式
    if (saveDraft) {
      const draftBtn = page.getByRole('button', { name: /存草稿/ }).first();
      if (await draftBtn.count() === 0) return { ok: false, status: 'DRAFT_BUTTON_NOT_FOUND', screenshot: beforeShot, message: '未找到抖音「存草稿」按钮。' };
      await draftBtn.click({ force: true });
      await page.waitForTimeout(4000);
      const afterShot = path.join(cfg.artifactsDir, `${epTag}-douyin-after-draft.png`);
      await safeScreenshot(page, afterShot, { fullPage: true });
      await persistStorageState(context, cfg.storageStateFile);
      return { ok: true, status: 'SAVED_DRAFT', nickname: loginState.nickname, declaration: declRes, collection: collectionRes, cover: coverRes, screenshot: afterShot, message: `「${label}」已保存到抖音草稿箱。` };
    }

    // 12. 正式发布：拦截 create_v2 响应拿 item_id
    await humanPause(page, 1500, 3500);
    let capturedItemId = '';
    let capturedCreateOk = false;
    const onPublishResponse = async (res) => {
      try {
        const u = res.url();
        if (!/(create_v2|aweme\/create|item\/create)/i.test(u)) return;
        const json = await res.json().catch(() => null);
        if (!json) return;
        const id = json.item_id_str || json.item_id || json.aweme_id || (json.data && (json.data.item_id_str || json.data.item_id || json.data.aweme_id));
        if (id) capturedItemId = String(id);
        if (json.status_code === 0 || (json.data && json.data.status_code === 0) || Boolean(id)) capturedCreateOk = true;
      } catch {
        // 忽略
      }
    };
    page.on('response', onPublishResponse);

    let clickedPublish = false;
    let reachedManage = false;
    let needSms = false;
    try {
      const pubDeadline = Date.now() + 40000;
      while (Date.now() < pubDeadline) {
        await clearBlockingOverlays(page);

        const smsInput = page.locator('input[placeholder*="验证码"], input[placeholder*="短信"]').first();
        if (await smsInput.count() > 0 && await smsInput.isVisible()) {
          needSms = true;
          break;
        }

        if (!clickedPublish) {
          const pubBtn = page.getByRole('button', { name: '发布', exact: true }).first();
          if (await pubBtn.count() > 0) {
            await pubBtn.click({ force: true });
            clickedPublish = true;
          }
        }

        await page.waitForTimeout(2000);

        if (page.url().includes('creator-micro/content/manage')) {
          reachedManage = true;
          break;
        }
        if (capturedCreateOk && capturedItemId) {
          await page.waitForTimeout(2500);
          reachedManage = page.url().includes('creator-micro/content/manage');
          break;
        }

        const handledCover = await handleAutoCoverFallback(page);
        if (handledCover) clickedPublish = false;
      }
    } finally {
      page.off('response', onPublishResponse);
    }

    const afterShot = path.join(cfg.artifactsDir, `${epTag}-douyin-after-publish.png`);
    await safeScreenshot(page, afterShot, { fullPage: true });

    if (needSms) {
      return { ok: false, status: 'NEED_SMS_VERIFY', screenshot: afterShot, message: '发布环节触发抖音短信验证码风控，已暂停发布并截屏；人工完成一次验证后可继续。' };
    }

    // 13. 发布后云端回查确认
    let verifyMatch = { matched: false, work: null, matchReason: null };
    for (let round = 0; round < 3; round++) {
      await page.waitForTimeout(round === 0 ? 3000 : 4000);
      const afterWorks = await fetchRecentRemoteWorks(page);
      verifyMatch = matchRemoteWork(afterWorks, meta);
      if (verifyMatch.matched) break;
    }

    await persistStorageState(context, cfg.storageStateFile);

    const finalItemId = capturedItemId || (verifyMatch.work && verifyMatch.work.itemId) || '';
    if (finalItemId || verifyMatch.matched) {
      return {
        ok: true,
        status: 'UPLOADED',
        itemId: finalItemId,
        url: finalItemId ? `https://www.douyin.com/video/${finalItemId}` : '',
        verifiedOnManagePage: verifyMatch.matched,
        verifyReason: verifyMatch.matchReason || (capturedItemId ? 'CREATE_V2_ITEM_ID' : 'MANAGE_URL'),
        nickname: loginState.nickname,
        declaration: declRes,
        collection: collectionRes,
        cover: coverRes,
        beforeScreenshot: beforeShot,
        afterScreenshot: afterShot,
        message: `「${label}」已成功发布到抖音并完成确认${finalItemId ? `（作品 ID：${finalItemId}）` : ''}。`,
      };
    }

    if (clickedPublish) {
      return {
        ok: false,
        status: 'UNCERTAIN',
        reachedManage,
        beforeScreenshot: beforeShot,
        afterScreenshot: afterShot,
        message: `「${label}」已点击发布但回查未确认，已记为 uncertain 并锁定重发，避免重复发布；请运行 list-remote --platform douyin 或到抖音创作者中心核实。`,
      };
    }

    return { ok: false, status: 'PUBLISH_BUTTON_NOT_FOUND', screenshot: afterShot, message: '未找到可用的抖音「发布」按钮，未触发发布。' };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = {
  id: 'douyin',
  label: '抖音',
  LOGIN_URL,
  UPLOAD_URL,
  MANAGE_URL,
  ALREADY_STATUS,
  loginInteractive,
  checkLogin,
  listRemoteWorks,
  publishVideo,
};
