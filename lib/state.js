'use strict';

/**
 * 防重账本：按视频 SHA-256 记录每个平台的发布状态，原子写入、进程互斥锁。
 * 重跑同一视频时，已发布/已存草稿的平台默认跳过，uncertain 的平台默认锁定不重发。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { localDateKey } = require('./core');

const STATE_SCHEMA_VERSION = 1;
const TERMINAL_OK = new Set(['published', 'draft']);
const BLOCKING = new Set(['uncertain']);
/** 平台风控信号：出现任一即视为账号已被盯上，当日该平台不再尝试 */
const RISK_SIGNAL_STATUS = new Set(['NEED_SMS_VERIFY', 'DAILY_LIMIT_REACHED', 'UNCERTAIN', 'REALTIME_VERIFY_TIMEOUT', 'NEED_LOGIN']);

function createEmptyState() {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    videos: {},
    history: [],
  };
}

/**
 * 加载账本；文件不存在返回空账本；JSON 损坏直接抛错，绝不静默覆盖造成重复发布。
 */
function loadState(stateFile) {
  if (!stateFile || !fs.existsSync(stateFile)) return createEmptyState();
  const raw = fs.readFileSync(stateFile, 'utf8');
  if (!raw.trim()) return createEmptyState();
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`状态账本格式异常（非 JSON 对象）：${stateFile}`);
  }
  parsed.schemaVersion = parsed.schemaVersion || STATE_SCHEMA_VERSION;
  parsed.videos = parsed.videos && typeof parsed.videos === 'object' ? parsed.videos : {};
  parsed.history = Array.isArray(parsed.history) ? parsed.history : [];
  return parsed;
}

/**
 * 原子持久化（临时文件 + 重命名），历史最多保留 500 条。
 */
function saveStateAtomic(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  state.updatedAt = new Date().toISOString();
  if (Array.isArray(state.history) && state.history.length > 500) state.history = state.history.slice(-500);
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, stateFile);
}

/**
 * 计算文件 SHA-256（大文件流式读取）。
 */
function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function computeFileSha256Sync(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * 账本主键：默认取视频 SHA-256 前 16 位；可用显式 key 覆盖（如按集号）。
 */
function assetKey(sha256, explicitKey) {
  if (explicitKey) return String(explicitKey);
  return sha256 ? sha256.slice(0, 16) : 'unknown';
}

function getVideoRecord(state, key) {
  return (state.videos && state.videos[key]) || null;
}

function getPlatformRecord(state, key, platformId) {
  const rec = getVideoRecord(state, key);
  return rec && rec.platforms ? (rec.platforms[platformId] || null) : null;
}

/**
 * 登记某视频在某平台的一次结果。
 * @param {object} state
 * @param {string} key
 * @param {{ sha256?: string, videoPath?: string, title?: string }} asset
 * @param {string} platformId
 * @param {{ status: string, adapterStatus?: string, itemId?: string, url?: string, note?: string, at?: string }} result
 */
function recordResult(state, key, asset, platformId, result) {
  if (!state.videos[key]) {
    state.videos[key] = {
      key,
      sha256: asset.sha256 || '',
      videoPath: asset.videoPath || '',
      title: asset.title || '',
      firstSeenAt: new Date().toISOString(),
      platforms: {},
    };
  }
  const rec = state.videos[key];
  if (asset.videoPath && !rec.videoPath) rec.videoPath = asset.videoPath;
  if (asset.sha256 && !rec.sha256) rec.sha256 = asset.sha256;
  rec.platforms[platformId] = {
    ...(rec.platforms[platformId] || {}),
    status: result.status,
    adapterStatus: result.adapterStatus || '',
    itemId: result.itemId || '',
    url: result.url || '',
    note: result.note || '',
    attempts: ((rec.platforms[platformId] || {}).attempts || 0) + 1,
    at: result.at || new Date().toISOString(),
  };
  rec.updatedAt = new Date().toISOString();
  // 历史时间以调用方传入的 at 为准（熔断按"当天"统计依赖它），未传则取当前时间
  const at = result.at || rec.updatedAt;
  state.history.push({
    at,
    key,
    platform: platformId,
    result: result.status,
    adapterStatus: result.adapterStatus || '',
    message: result.note || '',
  });
  return rec.platforms[platformId];
}

/**
 * 统计某平台"今天"（指定时区）在账本里的尝试与结果，用于熔断与每日上限判断。
 * 只统计本技能自己的发布记录；其他工具（如系列上传器）的发布不计入。
 * @returns {{ attempts: number, published: number, draft: number, failed: number, riskSignals: number, lastAdapterStatus: string }}
 */
function countTodayByPlatform(state, platformId, timeZone = 'Asia/Shanghai', now = new Date()) {
  const dateKey = localDateKey(now, timeZone);
  const out = { attempts: 0, published: 0, draft: 0, failed: 0, riskSignals: 0, lastAdapterStatus: '' };
  for (const h of (state && state.history) || []) {
    if (h.platform !== platformId || !h.at) continue;
    if (localDateKey(new Date(h.at), timeZone) !== dateKey) continue;
    out.attempts += 1;
    out.lastAdapterStatus = h.adapterStatus || h.result || '';
    if (h.result === 'published') out.published += 1;
    else if (h.result === 'draft') out.draft += 1;
    else out.failed += 1;
    if (RISK_SIGNAL_STATUS.has(h.adapterStatus)) out.riskSignals += 1;
  }
  return out;
}

/**
 * 熔断判定：当天该平台出现过风控信号，或尝试次数达上限 → 不再尝试。
 * @param {ReturnType<countTodayByPlatform>} today
 * @param {{ maxAttemptsPerDay?: number }} [limits]
 * @returns {{ tripped: boolean, reason: string }}
 */
function decideFuse(today, limits = {}) {
  const maxAttempts = Number(limits.maxAttemptsPerDay || 4);
  if (today.riskSignals > 0) {
    return { tripped: true, reason: `今日该平台已出现风控信号（最近状态：${today.lastAdapterStatus}），自动停发以免升级为账号处罚` };
  }
  if (today.attempts >= maxAttempts) {
    return { tripped: true, reason: `今日该平台已尝试 ${today.attempts} 次（上限 ${maxAttempts}），自动停发` };
  }
  return { tripped: false, reason: '' };
}

/**
 * 决定某平台本次是否应执行。
 * @param {object} state
 * @param {string} key
 * @param {string} platformId
 * @param {{ force?: boolean, retryUncertain?: boolean, dryRun?: boolean }} opts
 * @returns {{ action: 'run'|'skip'|'blocked', reason: string, record?: object }}
 */
function decidePlatformAction(state, key, platformId, opts = {}) {
  const rec = getPlatformRecord(state, key, platformId);
  if (!rec) return { action: 'run', reason: 'NO_RECORD' };
  if (BLOCKING.has(rec.status)) {
    if (opts.force || opts.retryUncertain) return { action: 'run', reason: 'FORCE_RETRY_UNCERTAIN', record: rec };
    return { action: 'blocked', reason: `上次发布结果未确认（${rec.at}），先用 list-remote / reconcile 核实，或 --retry-uncertain 强制重试`, record: rec };
  }
  if (TERMINAL_OK.has(rec.status)) {
    if (opts.force && !opts.dryRun) return { action: 'run', reason: 'FORCE_REPUBLISH', record: rec };
    return { action: 'skip', reason: `已于 ${rec.at} ${rec.status === 'draft' ? '存入草稿箱' : '发布'}${rec.itemId ? `（${rec.itemId}）` : ''}`, record: rec };
  }
  return { action: 'run', reason: `上次结果为 ${rec.status}，重试`, record: rec };
}

/**
 * 账本摘要：各平台已发布/草稿/待核验/失败计数。
 */
function summarizeState(state) {
  const summary = { videos: 0, platforms: {} };
  for (const id of ['douyin', 'channels', 'bili']) summary.platforms[id] = { published: 0, draft: 0, uncertain: 0, failed: 0 };
  const videos = (state && state.videos) || {};
  summary.videos = Object.keys(videos).length;
  for (const rec of Object.values(videos)) {
    for (const [pid, p] of Object.entries(rec.platforms || {})) {
      if (!summary.platforms[pid]) summary.platforms[pid] = { published: 0, draft: 0, uncertain: 0, failed: 0 };
      if (p.status === 'published') summary.platforms[pid].published += 1;
      else if (p.status === 'draft') summary.platforms[pid].draft += 1;
      else if (p.status === 'uncertain') summary.platforms[pid].uncertain += 1;
      else summary.platforms[pid].failed += 1;
    }
  }
  return summary;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * 获取进程互斥锁（陈旧死锁自动清理）。
 */
function acquireLock(lockFile, label = 'publish') {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, label, startedAt: new Date().toISOString() }, null, 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(fd, payload, 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      } catch {
        holder = null;
      }
      if (holder && holder.pid && isProcessAlive(holder.pid)) return { acquired: false, holder };
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // 忽略并发清理竞态
      }
    }
  }
  return { acquired: false };
}

function releaseLock(lockFile) {
  try {
    if (!fs.existsSync(lockFile)) return;
    const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (holder && holder.pid === process.pid) fs.unlinkSync(lockFile);
  } catch {
    // 忽略清理异常
  }
}

module.exports = {
  STATE_SCHEMA_VERSION,
  createEmptyState,
  loadState,
  saveStateAtomic,
  computeFileSha256,
  computeFileSha256Sync,
  assetKey,
  getVideoRecord,
  getPlatformRecord,
  recordResult,
  countTodayByPlatform,
  decideFuse,
  decidePlatformAction,
  summarizeState,
  isProcessAlive,
  acquireLock,
  releaseLock,
};
