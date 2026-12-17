'use strict';

/**
 * 核心纯函数层：三平台发布口径适配、发布单解析、资产自动发现、云端查重。
 * 不触碰浏览器与磁盘写入，方便单元测试。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

/**
 * 平台口径表：顺序即默认发布顺序（抖音 → 视频号 → B 站）。
 * limits 可被 config.json 的 platforms.<id>.limits 覆盖。
 */
const PLATFORMS = {
  douyin: {
    id: 'douyin',
    label: '抖音',
    videoPreference: 'vertical',
    limits: { maxTitleLength: 30, maxDescLength: 1000, maxTags: 5 },
    declaration: '内容由AI生成',
  },
  channels: {
    id: 'channels',
    label: '视频号',
    videoPreference: 'vertical',
    limits: { maxTitleLength: 30, maxDescLength: 1000, maxTags: 10, minShortTitle: 7, maxShortTitle: 15 },
    declaration: '含AI生成内容',
  },
  bili: {
    id: 'bili',
    label: 'B站',
    videoPreference: 'horizontal',
    limits: { maxTitleLength: 80, maxDescLength: 2000, maxTags: 10 },
    declaration: '含AI生成内容',
  },
};

const PLATFORM_ORDER = ['douyin', 'channels', 'bili'];
const PLATFORM_ALIASES = {
  douyin: 'douyin', dy: 'douyin', 抖音: 'douyin',
  channels: 'channels', channel: 'channels', weixin: 'channels', wechat: 'channels', wx: 'channels', sph: 'channels', 视频号: 'channels', 微信视频号: 'channels',
  bili: 'bili', bilibili: 'bili', b: 'bili', b站: 'bili', 'B站': 'bili', 哔哩哔哩: 'bili',
  all: 'all',
};

/**
 * 把用户输入的平台名（含别名、大小写）规范化为平台 id；不识别的抛错。
 * @param {string} name
 * @returns {'douyin'|'channels'|'bili'|'all'}
 */
function normalizePlatform(name) {
  const key = String(name || '').trim();
  const hit = PLATFORM_ALIASES[key] || PLATFORM_ALIASES[key.toLowerCase()];
  if (!hit) {
    throw new Error(`未知平台「${name}」，可用：douyin（抖音）、channels（视频号）、bili（B站）、all`);
  }
  return hit;
}

/**
 * 解析逗号/顿号/空格分隔的平台列表；空值返回默认顺序全部平台。
 * @param {string} raw
 * @returns {string[]}
 */
function parsePlatformList(raw) {
  if (raw == null || raw === true || String(raw).trim() === '') return [...PLATFORM_ORDER];
  const parts = String(raw).split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    const id = normalizePlatform(p);
    if (id === 'all') return [...PLATFORM_ORDER];
    if (!out.includes(id)) out.push(id);
  }
  // 保持默认顺序
  return PLATFORM_ORDER.filter(id => out.includes(id));
}

/**
 * 规范化文本用于去重比对：去掉空白、常见中英文标点与 #话题，统一小写。
 */
function normalizeForMatch(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/#[^\s#]+/g, ' ')
    .replace(/[\s\u3000《》〈〉「」『』【】（）()\[\]｜|：:；;，,。\.？?！!、\-—_~·"'“”‘’]/g, '')
    .toLowerCase();
}

/**
 * 话题去重清洗并限制数量（去掉前导 #、内部空白）。
 */
function deduplicateTags(tags, maxTags = 5) {
  const seen = new Set();
  const out = [];
  for (const raw of tags || []) {
    const cleaned = String(raw || '').replace(/^#+/, '').replace(/\s+/g, '').trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxTags) break;
  }
  return out;
}

/**
 * 解析逗号/顿号/空格/# 分隔的话题字符串。
 */
function parseTagString(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  return String(raw).split(/[\s,，、]+/).map(t => t.replace(/^#+/, '').trim()).filter(Boolean);
}

/**
 * 将原始标题按硬上限安全缩短，优先在中文断句标点处截断，避免悬空标点与未闭合书名号。
 * @returns {{ title: string, truncated: boolean }}
 */
function fitTitle(rawTitle, maxLen = 30) {
  const clean = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return { title: clean, truncated: false };

  const head = clean.slice(0, maxLen);
  const delimiters = ['｜', '|', '？', '?', '！', '!', '：', ':', '。', '，', ','];
  let bestPos = -1;
  for (const d of delimiters) {
    const idx = head.lastIndexOf(d);
    const keepPunct = d === '？' || d === '?' || d === '！' || d === '!';
    const endIdx = keepPunct ? idx + 1 : idx;
    if (idx >= 0 && endIdx >= 12 && endIdx <= maxLen && endIdx > bestPos) bestPos = endIdx;
  }
  if (bestPos >= 12) {
    const candidate = clean.slice(0, bestPos).replace(/[｜|:：，,、\s]+$/, '').trim();
    if (candidate.length >= 10 && candidate.length <= maxLen) return { title: candidate, truncated: true };
  }

  let cut = clean.slice(0, maxLen).replace(/[｜|:：，,、\s《「『【（(]+$/, '').trim();
  const openBooks = (cut.match(/《/g) || []).length;
  const closeBooks = (cut.match(/》/g) || []).length;
  if (openBooks > closeBooks) {
    const lastOpen = cut.lastIndexOf('《');
    if (lastOpen >= 10) cut = cut.slice(0, lastOpen).replace(/[｜|:：，,、\s]+$/, '').trim();
  }
  return { title: cut || clean.slice(0, maxLen), truncated: true };
}

/**
 * 生成视频号「短标题」：平台要求 6~16 字符，从严控制在 7~15；只保留字母数字汉字与少量符号。
 */
function formatShortTitle(origin, minLen = 7, maxLen = 15) {
  const allowed = '《》“”:+?%°';
  let s = String(origin || '');
  if (s.length > maxLen) s = fitTitle(s, maxLen).title || s.slice(0, maxLen);
  const filtered = Array.from(s)
    .map(ch => (/\p{Script=Han}|\p{L}|\p{N}/u.test(ch) || allowed.includes(ch)) ? ch : (ch === ',' ? ' ' : ''))
    .join('')
    .trim();
  if (filtered.length > maxLen) return Array.from(filtered).slice(0, maxLen).join('');
  if (filtered.length >= minLen) return filtered;
  // 不足下限时用无标点的填充语补足（尾部空格会被平台 trim 掉，不能用）
  const filler = '精彩内容分享';
  if (!filtered) return '精彩视频内容分享';
  return Array.from(filtered + filler).slice(0, Math.max(minLen, Array.from(filtered).length)).join('');
}

/**
 * 解析发布单（.publish.txt）内容：支持「标题：」「话题：」「简介：」三个字段。
 * 与 explainer-video-v2 / moshuo-video 的产出格式一致。
 */
function parsePublishTxt(content) {
  const text = String(content || '').replace(/\r\n/g, '\n');
  let rawTitle = '';
  let tags = [];
  let description = '';

  const titleMatch = text.match(/^标题[^：:]*[：:]\s*(.+)$/m);
  if (titleMatch) rawTitle = titleMatch[1].trim();

  const tagsMatch = text.match(/^话题[^：:]*[：:]\s*(.+)$/m);
  if (tagsMatch) {
    const rawTags = tagsMatch[1].trim();
    const hashMatches = rawTags.match(/#([^\s#]+)/g);
    tags = hashMatches
      ? hashMatches.map(t => t.replace(/^#+/, '').trim()).filter(Boolean)
      : rawTags.split(/[\s,，、]+/).map(t => t.replace(/^#+/, '').trim()).filter(Boolean);
  }

  const descMatch = text.match(/^简介[^：:]*[：:]\s*([\s\S]*?)(?:\n\s*\n|\n⚠|$)/m);
  if (descMatch) description = descMatch[1].replace(/\n+/g, ' ').trim();

  return { rawTitle, tags: deduplicateTags(tags, 20), description };
}

/**
 * 按平台口径格式化发布元数据。
 * @param {string} platformId
 * @param {{ rawTitle: string, description?: string, tags?: string[], limits?: object, descFooter?: string, defaultTags?: string[] }} input
 */
function formatMeta(platformId, input = {}) {
  const platform = PLATFORMS[platformId];
  if (!platform) throw new Error(`未知平台：${platformId}`);
  const limits = { ...platform.limits, ...(input.limits || {}) };
  const rawTitle = String(input.rawTitle || '').trim();
  if (!rawTitle) throw new Error('标题不能为空');

  const maxTags = limits.maxTags || 5;
  const tags = deduplicateTags(
    input.tags && input.tags.length ? input.tags : (input.defaultTags || []),
    maxTags
  );

  const { title, truncated } = fitTitle(rawTitle, limits.maxTitleLength || 30);
  let description = String(input.description || '').trim();
  if (truncated && !description.includes(rawTitle)) {
    description = description ? `${rawTitle}。${description}` : rawTitle;
  }

  // 预留 #话题 占用长度（抖音/视频号话题写在正文里；B 站话题是独立字段，不占正文）
  const tagsInBody = platformId !== 'bili';
  const tagsSuffixLen = tagsInBody ? tags.reduce((acc, t) => acc + t.length + 3, 0) : 0;
  const allowedDescLen = Math.max(80, (limits.maxDescLength || 1000) - tagsSuffixLen);
  if (description.length > allowedDescLen) description = description.slice(0, allowedDescLen - 1).trim() + '…';

  if (input.descFooter) {
    description = description ? `${description}\n\n${input.descFooter}` : input.descFooter;
  }

  const matchTokens = [];
  for (const s of [title, rawTitle]) {
    const norm = normalizeForMatch(s);
    if (norm.length >= 6 && !matchTokens.includes(norm)) matchTokens.push(norm);
  }

  const meta = {
    platform: platformId,
    title,
    rawTitle,
    titleTruncated: truncated,
    description,
    tags,
    matchTokens,
  };
  if (limits.minShortTitle) {
    meta.shortTitle = formatShortTitle(input.shortTitle || title, limits.minShortTitle, limits.maxShortTitle);
  }
  return meta;
}

/**
 * 云端作品列表查重：仅当标准化标题完全相等，或较长一方包含另一方（≥12 字）才判命中，严格防假阳性。
 * @param {Array<{ itemId?: string, title?: string, text?: string }>} remoteWorks
 * @param {{ title: string, rawTitle?: string, matchTokens?: string[] }} targetMeta
 */
function matchRemoteWork(remoteWorks, targetMeta) {
  const works = Array.isArray(remoteWorks) ? remoteWorks : [];
  const tokens = targetMeta.matchTokens && targetMeta.matchTokens.length
    ? targetMeta.matchTokens
    : [normalizeForMatch(targetMeta.title), normalizeForMatch(targetMeta.rawTitle)].filter(s => s.length >= 6);
  const titleNorm = normalizeForMatch(targetMeta.title);

  for (const w of works) {
    for (const c of [w.title, w.text].filter(Boolean)) {
      const remoteNorm = normalizeForMatch(c);
      if (remoteNorm.length < 6) continue;
      if (titleNorm && remoteNorm === titleNorm) return { matched: true, work: w, matchReason: 'EXACT_TITLE_MATCH' };
      for (const tok of tokens) {
        if (tok.length >= 10 && (remoteNorm.includes(tok) || (tok.includes(remoteNorm) && remoteNorm.length >= 12))) {
          return { matched: true, work: w, matchReason: 'SUBSTRING_TITLE_MATCH' };
        }
      }
    }
  }
  return { matched: false, work: null, matchReason: null };
}

/**
 * 文件名主干：去掉扩展名及 -vertical / -horizontal / _vertical / _horizontal 后缀。
 */
function stemOf(filePath) {
  const base = path.basename(filePath).replace(/\.[^.]+$/, '');
  return base.replace(/[-_](vertical|horizontal)$/i, '');
}

/**
 * 取指定时区的本地日期键（YYYY-MM-DD），用于"当天"统计。
 * @param {Date} [date=new Date()]
 * @param {string} [timeZone='Asia/Shanghai']
 */
function localDateKey(date = new Date(), timeZone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const m = {};
  for (const p of parts) if (p.type !== 'literal') m[p.type] = p.value;
  return `${m.year}-${m.month}-${m.day}`;
}

/**
 * 解析秒数配置：数字（30）或区间（"45-120"），区间返回 { min, max }。
 * @returns {{ min: number, max: number }}
 */
function parseIntervalSeconds(raw, dflt = { min: 30, max: 30 }) {
  if (raw == null || raw === true || String(raw).trim() === '') return dflt;
  const m = String(raw).trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
  if (!m) return dflt;
  const a = Number(m[1]);
  const b = m[2] != null ? Number(m[2]) : a;
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

/**
 * 在视频同目录按命名约定自动发现配套资产（与 explainer-video-v2 / moshuo-video 产出一致）：
 *   <stem>.mp4（横版）、<stem>-vertical.mp4（竖版）、<stem>-cover.png（横封面）、
 *   <stem>-vertical-cover.png（竖封面）、<stem>.publish.txt（发布单）
 * @param {object} opts  { video, vertical?, horizontal?, cover?, portraitCover?, landscapeCover?, publishTxt?, title?, tags?, description? }
 */
function resolveAsset(opts = {}) {
  if (!opts.video) throw new Error('必须提供 --video <视频路径>');
  const videoPath = path.resolve(String(opts.video));
  if (!fs.existsSync(videoPath)) throw new Error(`视频文件不存在：${videoPath}`);
  if (fs.statSync(videoPath).size < 10240) throw new Error(`视频文件过小（<10KB），可能未生成完整：${videoPath}`);

  const dir = path.dirname(videoPath);
  const stem = stemOf(videoPath);
  const pick = (explicit, ...candidates) => {
    if (explicit) {
      const p = path.resolve(String(explicit));
      if (!fs.existsSync(p)) throw new Error(`指定的文件不存在：${p}`);
      return p;
    }
    for (const c of candidates) {
      const p = path.join(dir, c);
      if (fs.existsSync(p) && fs.statSync(p).size > 0) return p;
    }
    return null;
  };

  const verticalPath = pick(opts.vertical, `${stem}-vertical.mp4`, `${stem}_vertical.mp4`, `${stem}-vertical.mov`, `${stem}-vertical.webm`);
  const horizontalPath = pick(opts.horizontal, `${stem}.mp4`, `${stem}-horizontal.mp4`, `${stem}.mov`, `${stem}.webm`, `${stem}-horizontal.mov`);
  const portraitCoverPath = pick(opts.portraitCover, `${stem}-vertical-cover.png`, `${stem}-vertical-cover.jpg`, `${stem}_vertical-cover.png`);
  const landscapeCoverPath = pick(opts.landscapeCover, `${stem}-cover.png`, `${stem}-cover.jpg`, `${stem}.png`);
  const coverPath = pick(opts.cover, portraitCoverPath || landscapeCoverPath || '');
  const publishTxtPath = pick(opts.publishTxt, `${stem}.publish.txt`, `${path.basename(videoPath).replace(/\.[^.]+$/, '')}.publish.txt`);

  let fromPublishTxt = { rawTitle: '', tags: [], description: '' };
  if (publishTxtPath) {
    try {
      fromPublishTxt = parsePublishTxt(fs.readFileSync(publishTxtPath, 'utf8'));
    } catch {
      fromPublishTxt = { rawTitle: '', tags: [], description: '' };
    }
  }

  const rawTitle = String(opts.title || fromPublishTxt.rawTitle || stem).trim();
  const tags = parseTagString(opts.tags != null ? opts.tags : fromPublishTxt.tags);
  const description = String(opts.description || opts.desc || fromPublishTxt.description || '').trim();

  return {
    id: stem,
    tag: stem.replace(/[^\w\u4e00-\u9fa5.-]+/g, '_'),
    dir,
    videoPath,
    verticalPath,
    horizontalPath,
    coverPath,
    portraitCoverPath,
    landscapeCoverPath,
    publishTxtPath,
    sizeBytes: fs.statSync(videoPath).size,
    input: { rawTitle, tags, description },
  };
}

/**
 * 按平台偏好选择视频变体：抖音/视频号优先竖版，B 站优先横版；缺失时回退主视频。
 * @returns {{ videoPath: string, variant: 'vertical'|'horizontal'|'main', fallback: boolean }}
 */
function selectVideoForPlatform(asset, platformId) {
  const pref = (PLATFORMS[platformId] || {}).videoPreference;
  if (pref === 'vertical' && asset.verticalPath) return { videoPath: asset.verticalPath, variant: 'vertical', fallback: false };
  if (pref === 'horizontal' && asset.horizontalPath) return { videoPath: asset.horizontalPath, variant: 'horizontal', fallback: false };
  // 主视频恰好就是偏好变体时不算回退
  const main = asset.videoPath;
  if (pref === 'vertical' && main === asset.verticalPath) return { videoPath: main, variant: 'vertical', fallback: false };
  if (pref === 'horizontal' && main === asset.horizontalPath) return { videoPath: main, variant: 'horizontal', fallback: false };
  return { videoPath: main, variant: 'main', fallback: true };
}

/**
 * 用 ffprobe 探测视频宽高（可选；不可用时返回 null，不影响流程）。
 * @returns {{ width: number, height: number, orientation: 'vertical'|'horizontal'|'square' }|null}
 */
function probeVideo(filePath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'csv=p=0', filePath,
    ], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    const [w, h] = out.trim().split(/\s*,\s*/).map(Number);
    if (!w || !h) return null;
    return { width: w, height: h, orientation: w > h ? 'horizontal' : (w < h ? 'vertical' : 'square') };
  } catch {
    return null;
  }
}

/**
 * 汇总一次多平台发布为人类可读文本。
 */
function buildPublishMessage(results) {
  const lines = [];
  for (const r of results) {
    const mark = r.ok ? '✅' : '❌';
    const extra = r.itemId ? `（ID：${r.itemId}）` : '';
    lines.push(`${mark} ${r.label}：${r.status}${extra}${r.message ? ' ' + r.message : ''}`);
  }
  return lines.join('\n');
}

module.exports = {
  PLATFORMS,
  PLATFORM_ORDER,
  normalizePlatform,
  parsePlatformList,
  normalizeForMatch,
  deduplicateTags,
  parseTagString,
  fitTitle,
  formatShortTitle,
  parsePublishTxt,
  formatMeta,
  matchRemoteWork,
  stemOf,
  localDateKey,
  parseIntervalSeconds,
  resolveAsset,
  selectVideoForPlatform,
  probeVideo,
  buildPublishMessage,
};
