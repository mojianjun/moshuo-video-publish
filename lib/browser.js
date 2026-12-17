'use strict';

/**
 * 公共浏览器层：三个平台共用 playwright-core 加载、Chrome 查找、持久化 Profile 启动、
 * 真人级点击、截图与 storageState 备份。平台差异全部留在各自适配器里。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * 动态加载 playwright-core：环境变量 → 技能本地 node_modules → 各常见宿主已装版本 → 裸模块名。
 */
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    path.join(__dirname, '..', 'node_modules', 'playwright-core'),
    path.join(os.homedir(), '.dsh', 'skills', 'visual-explainer', 'node_modules', 'playwright-core'),
    path.join(os.homedir(), '.dsh', 'plugins', 'node_modules', 'playwright-core'),
    'playwright-core',
    'playwright',
  ].filter(Boolean);
  for (const modPath of candidates) {
    try {
      return require(modPath);
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error(
    '未找到 playwright-core。请在技能目录执行 `npm install playwright-core`，或设置环境变量 PLAYWRIGHT_CORE_PATH 指向已安装的 playwright-core 目录。'
  );
}

/**
 * 自动查找本机可用的完整版 Chrome / Edge / Playwright Chromium。
 * @param {{ chromePath?: string }} [config]
 * @param {string} [envKey] 优先读取的环境变量名（如 DOUYIN_CHROME_PATH）
 */
function findChromeExecutable(config = {}, envKey = '') {
  const candidates = [
    envKey ? process.env[envKey] : '',
    process.env.MOSHUO_CHROME_PATH,
    config.chromePath,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'D:\\Programs\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const pwRoot = path.join(localAppData, 'ms-playwright');
  if (fs.existsSync(pwRoot)) {
    const dirs = fs.readdirSync(pwRoot).filter(d => /^chromium-\d+/.test(d)).sort().reverse();
    for (const d of dirs) {
      const exe = path.join(pwRoot, d, 'chrome-win64', 'chrome.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  throw new Error('未找到本机 Chrome/Edge/Chromium，请在 config.json 的 chromePath 中指定浏览器可执行文件路径。');
}

/**
 * 以独立持久化 Profile 启动浏览器上下文（设备指纹与 Cookie 稳定，降低风控概率）。
 * @param {object} cfg  { profileDir, artifactsDir, headless, proxyServer, windowSize, chromePath }
 * @param {{ headless?: boolean, chromeEnvKey?: string }} [opts]
 */
async function launchProfileContext(cfg, opts = {}) {
  const { chromium } = loadPlaywright();
  const executablePath = findChromeExecutable(cfg, opts.chromeEnvKey);
  const profileDir = expandHome(cfg.profileDir);
  fs.mkdirSync(profileDir, { recursive: true });
  if (cfg.artifactsDir) fs.mkdirSync(expandHome(cfg.artifactsDir), { recursive: true });

  const headless = typeof opts.headless === 'boolean' ? opts.headless : Boolean(cfg.headless);
  // 默认强制直连（忽略可能已失效的系统代理）；配置了 proxyServer 则走代理
  const proxyArgs = cfg.proxyServer
    ? [`--proxy-server=${cfg.proxyServer}`]
    : ['--no-proxy-server', '--proxy-bypass-list=*'];
  const [w, h] = String(cfg.windowSize || '1440,900').split(',').map(n => Number(n) || 1440);

  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath,
    headless,
    viewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      ...proxyArgs,
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      `--window-size=${w},${h}`,
    ],
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  const page = context.pages()[0] || await context.newPage();
  return { context, page, executablePath };
}

/**
 * 备份 Cookie storageState（持久 Profile 为主存储，备份失败不阻断主流程）。
 */
async function persistStorageState(context, storageStateFile) {
  if (!storageStateFile) return;
  try {
    const file = expandHome(storageStateFile);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await context.storageState({ path: file });
  } catch {
    // 忽略
  }
}

/**
 * 随机等待：模拟真人操作间隔，避免每步固定 sleep 形成机器节奏特征。
 * @param {number} [minMs=600]
 * @param {number} [maxMs=2200]
 */
async function humanPause(page, minMs = 600, maxMs = 2200) {
  const span = Math.max(0, maxMs - minMs);
  await page.waitForTimeout(minMs + Math.random() * span);
}

/**
 * 逐字键入文本（每字随机延迟），比一次性 insertText 更接近真人打字；'\n' 以 Enter 换行。
 * 长文本按 2~3 字一组键入，控制总耗时。
 */
async function typeHuman(page, text, { min = 45, max = 150 } = {}) {
  const chars = Array.from(String(text || ''));
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (ch === '\n') {
      await page.keyboard.press('Enter');
      i += 1;
    } else if (chars.length > 400) {
      const group = chars.slice(i, i + 2 + Math.floor(Math.random() * 2)).join('');
      await page.keyboard.type(group);
      i += Array.from(group).length;
    } else {
      await page.keyboard.type(ch);
      i += 1;
    }
    await page.waitForTimeout(min + Math.random() * Math.max(0, max - min));
  }
}

/**
 * 真人级点击：滚动 → 取包围盒 → 从附近随机起点多段轨迹滑向目标 → 点击 → 派发完整 pointer/mouse 事件序列。
 * 自绘组件（抖音 Semi、B 站投稿按钮、微信 weui-desktop）对合成 click 不敏感时用它。
 * @returns {Promise<boolean>} 是否完成了点击
 */
async function nativeClick(page, locator) {
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 5000 });
  } catch {
    // 忽略滚动异常
  }
  let box = null;
  try {
    box = await locator.boundingBox();
  } catch {
    box = null;
  }
  if (!box) {
    try {
      await locator.click({ timeout: 6000, force: true });
      return true;
    } catch {
      return false;
    }
  }
  // 落点在元素中心附近随机偏移，避免每次都精确命中几何中心
  const x = box.x + box.width / 2 + (Math.random() * 6 - 3);
  const y = box.y + box.height / 2 + (Math.random() * 6 - 3);
  try {
    // 从目标附近的随机起点分两段滑过去，而不是直线瞬移
    const sx = x + (Math.random() * 160 - 80);
    const sy = y + (Math.random() * 120 - 60);
    await page.mouse.move(sx, sy, { steps: 3 });
    await page.waitForTimeout(80 + Math.random() * 160);
    await page.mouse.move(x, y, { steps: 8 + Math.floor(Math.random() * 10) });
    await page.waitForTimeout(60 + Math.random() * 160);
    await page.mouse.click(x, y);
    await page.waitForTimeout(120 + Math.random() * 160);
    await page.evaluate(({ cx, cy }) => {
      const el = document.elementFromPoint(cx, cy);
      if (!el) return;
      const evOpts = {
        bubbles: true, cancelable: true, composed: true,
        clientX: cx, clientY: cy, view: window,
        pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1,
      };
      for (const t of ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const Ctor = t.startsWith('pointer') ? PointerEvent : MouseEvent;
        try {
          el.dispatchEvent(new Ctor(t, evOpts));
        } catch {
          try { el.dispatchEvent(new MouseEvent(t, evOpts)); } catch { /* 忽略 */ }
        }
      }
    }, { cx: x, cy: y });
    return true;
  } catch {
    return false;
  }
}

/**
 * 点击定位器：先常规点击，失败再用真人级点击兜底。
 */
async function clickLocator(page, locator, timeout = 5000) {
  try {
    await locator.click({ timeout });
    return true;
  } catch {
    return nativeClick(page, locator);
  }
}

/**
 * 安全截图（失败不抛错，返回截图路径或空串）。
 */
async function safeScreenshot(page, filePath, opts = {}) {
  if (!filePath) return '';
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    await page.screenshot({ path: filePath, fullPage: Boolean(opts.fullPage) });
    return filePath;
  } catch {
    return '';
  }
}

/**
 * 展开 `~` 与环境变量到绝对路径。
 */
function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  let out = p.replace(/^~(?=$|[\\/])/, os.homedir());
  out = out.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a, b) => process.env[a || b] || '');
  return path.resolve(out);
}

/**
 * 等待谓词为真，超时返回 false。
 * @param {() => Promise<boolean>} predicate
 * @param {number} timeoutMs
 * @param {number} [intervalMs=1000]
 */
async function waitUntil(predicate, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return true;
    } catch {
      // 瞬态异常继续轮询
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * 在页面内寻找所有 frame（含 iframe）中的定位器，返回第一个可用的 { frame, locator }。
 * 视频号的上传表单嵌在 iframe 里，抖音/B 站在主 frame。
 */
async function findFirstInAnyFrame(page, selector) {
  for (const fr of page.frames()) {
    try {
      const loc = fr.locator(selector).first();
      if (await loc.count()) return { frame: fr, locator: loc };
    } catch {
      // 跨域 frame 访问失败时跳过
    }
  }
  return null;
}

module.exports = {
  loadPlaywright,
  findChromeExecutable,
  launchProfileContext,
  persistStorageState,
  humanPause,
  typeHuman,
  nativeClick,
  clickLocator,
  safeScreenshot,
  expandHome,
  waitUntil,
  findFirstInAnyFrame,
};
