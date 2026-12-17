'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const core = require('../lib/core');
const stateLib = require('../lib/state');
const cli = require('../cli');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-test-'));
}

test('parsePlatformList：别名、顺序、空值与非法值', () => {
  assert.deepStrictEqual(core.parsePlatformList(''), ['douyin', 'channels', 'bili']);
  assert.deepStrictEqual(core.parsePlatformList('bili,抖音'), ['douyin', 'bili']);
  assert.deepStrictEqual(core.parsePlatformList('视频号 B站 微信视频号'), ['channels', 'bili']);
  assert.deepStrictEqual(core.parsePlatformList('all'), ['douyin', 'channels', 'bili']);
  assert.throws(() => core.parsePlatformList('kuaishou'), /未知平台/);
});

test('fitTitle：不超长不动；超长在标点处断句且不留悬空标点', () => {
  assert.deepStrictEqual(core.fitTitle('短标题', 30), { title: '短标题', truncated: false });
  const r = core.fitTitle('为什么古人百岁不衰、今人五十显老？《黄帝内经》第一讲：一图看懂阴阳之道', 30);
  assert.strictEqual(r.truncated, true);
  assert.ok(Array.from(r.title).length <= 30);
  assert.ok(!/[｜|:：，,、\s]$/.test(r.title));
  assert.ok(r.title.length >= 10);
});

test('formatShortTitle：落在 7~15 字之间并剔除特殊符号', () => {
  for (const s of ['', 'abc', '为什么古人百岁不衰、今人五十显老？《黄帝内经》第一讲', '这是一个刚好十六个字符的标题例子吗']) {
    const v = core.formatShortTitle(s);
    const len = Array.from(v).length;
    assert.ok(len >= 7 && len <= 15, `「${v}」长度 ${len} 不在 7~15`);
    assert.ok(!/[、，。？?！!｜]/.test(v), `「${v}」仍含被剔除符号`);
  }
});

test('parsePublishTxt：标题、#话题、简介', () => {
  const parsed = core.parsePublishTxt('标题：为什么古人百岁不衰\n话题：#黄帝内经 #中医养生 #养生\n简介：这是简介第一行。\n\n⚠ 其他段落');
  assert.strictEqual(parsed.rawTitle, '为什么古人百岁不衰');
  assert.deepStrictEqual(parsed.tags, ['黄帝内经', '中医养生', '养生']);
  assert.strictEqual(parsed.description, '这是简介第一行。');
});

test('formatMeta：抖音 30 字截断并把完整标题补进简介，话题 ≤5', () => {
  const m = core.formatMeta('douyin', {
    rawTitle: '为什么古人百岁不衰、今人五十显老？《黄帝内经》第一讲：一图看懂阴阳之道',
    description: '简介内容',
    tags: ['a', 'b', 'c', 'd', 'e', 'f'],
  });
  assert.strictEqual(m.titleTruncated, true);
  assert.ok(Array.from(m.title).length <= 30);
  assert.ok(m.description.startsWith('为什么古人百岁不衰、今人五十显老？《黄帝内经》第一讲：一图看懂阴阳之道。简介内容'));
  assert.strictEqual(m.tags.length, 5);
  assert.strictEqual(m.shortTitle, undefined);
});

test('formatMeta：视频号生成短标题、话题 ≤10', () => {
  const m = core.formatMeta('channels', { rawTitle: '跑步越狠身体越虚？《黄帝内经》讲透走路为什么最养人', tags: ['1', '2', '3', '4', '5', '6', '7', '8'] });
  assert.ok(m.shortTitle);
  assert.strictEqual(m.tags.length, 8);
  assert.strictEqual(m.platform, 'channels');
});

test('formatMeta：B 站 80 字不截断，追加简介页脚，话题不占正文', () => {
  const longTitle = '为什么古人百岁不衰、今人五十显老？《黄帝内经》第一讲：一图看懂阴阳之道，顺带讲清楚四气调神';
  const m = core.formatMeta('bili', { rawTitle: longTitle, description: '简介', tags: ['a'], descFooter: '页脚声明' });
  assert.strictEqual(m.titleTruncated, false);
  assert.strictEqual(m.title, longTitle);
  assert.ok(m.description.endsWith('页脚声明'));
  assert.strictEqual(m.platform, 'bili');
});

test('matchRemoteWork：完全相等与长串包含才命中，短串不命中', () => {
  const meta = core.formatMeta('bili', { rawTitle: '跑步越狠身体越虚？《黄帝内经》讲透走路为什么最养人' });
  assert.strictEqual(core.matchRemoteWork([{ title: '跑步越狠身体越虚？《黄帝内经》讲透走路为什么最养人' }], meta).matched, true);
  assert.strictEqual(core.matchRemoteWork([{ title: '完全无关的另一个视频标题内容' }], meta).matched, false);
  assert.strictEqual(core.matchRemoteWork([{ title: '养人' }], meta).matched, false);
});

test('resolveAsset：按命名约定自动发现竖版/横版/封面/发布单', () => {
  const dir = tmpDir();
  const write = (name, size = 20000) => fs.writeFileSync(path.join(dir, name), Buffer.alloc(size, 1));
  write('ep001.mp4');
  write('ep001-vertical.mp4');
  fs.writeFileSync(path.join(dir, 'ep001-cover.png'), Buffer.alloc(5000, 1));
  fs.writeFileSync(path.join(dir, 'ep001-vertical-cover.png'), Buffer.alloc(5000, 1));
  fs.writeFileSync(path.join(dir, 'ep001.publish.txt'), '标题：自动发现的标题\n话题：#甲 #乙\n简介：自动简介', 'utf8');

  const a = core.resolveAsset({ video: path.join(dir, 'ep001-vertical.mp4') });
  assert.strictEqual(a.id, 'ep001');
  assert.strictEqual(path.basename(a.verticalPath), 'ep001-vertical.mp4');
  assert.strictEqual(path.basename(a.horizontalPath), 'ep001.mp4');
  assert.strictEqual(path.basename(a.portraitCoverPath), 'ep001-vertical-cover.png');
  assert.strictEqual(path.basename(a.landscapeCoverPath), 'ep001-cover.png');
  assert.strictEqual(a.input.rawTitle, '自动发现的标题');
  assert.deepStrictEqual(a.input.tags, ['甲', '乙']);
  assert.strictEqual(a.input.description, '自动简介');

  const dv = core.selectVideoForPlatform(a, 'douyin');
  assert.strictEqual(dv.variant, 'vertical');
  assert.strictEqual(dv.fallback, false);
  const hb = core.selectVideoForPlatform(a, 'bili');
  assert.strictEqual(path.basename(hb.videoPath), 'ep001.mp4');
  assert.strictEqual(hb.fallback, false);

  // 命令行标题/话题优先于发布单
  const b = core.resolveAsset({ video: path.join(dir, 'ep001-vertical.mp4'), title: '命令行标题', tags: 'x,y' });
  assert.strictEqual(b.input.rawTitle, '命令行标题');
  assert.deepStrictEqual(b.input.tags, ['x', 'y']);
});

test('resolveAsset：缺竖版时 B 站/抖音回退主视频并标记 fallback', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'only.mp4'), Buffer.alloc(20000, 1));
  const a = core.resolveAsset({ video: path.join(dir, 'only.mp4') });
  const v = core.selectVideoForPlatform(a, 'douyin');
  assert.strictEqual(v.variant, 'main');
  assert.strictEqual(v.fallback, true);
  const h = core.selectVideoForPlatform(a, 'bili');
  assert.strictEqual(path.basename(h.videoPath), 'only.mp4');
  assert.strictEqual(h.variant, 'horizontal');
});

test('账本决策：published 跳过、uncertain 锁定、failed 重试、force 解锁', () => {
  const st = stateLib.createEmptyState();
  const asset = { sha256: 'abc', videoPath: 'x.mp4', title: 't' };
  assert.strictEqual(stateLib.decidePlatformAction(st, 'k', 'douyin').action, 'run');

  stateLib.recordResult(st, 'k', asset, 'douyin', { status: 'published', itemId: '1' });
  assert.strictEqual(stateLib.decidePlatformAction(st, 'k', 'douyin').action, 'skip');
  assert.strictEqual(stateLib.decidePlatformAction(st, 'k', 'douyin', { force: true }).action, 'run');
  assert.strictEqual(stateLib.decidePlatformAction(st, 'k', 'douyin', { force: true, dryRun: true }).action, 'skip');

  stateLib.recordResult(st, 'k', asset, 'channels', { status: 'uncertain' });
  assert.strictEqual(stateLib.decidePlatformAction(st, 'k', 'channels').action, 'blocked');
  assert.strictEqual(stateLib.decidePlatformAction(st, 'k', 'channels', { retryUncertain: true }).action, 'run');

  stateLib.recordResult(st, 'k', asset, 'bili', { status: 'failed' });
  assert.strictEqual(stateLib.decidePlatformAction(st, 'k', 'bili').action, 'run');

  const summary = stateLib.summarizeState(st);
  assert.strictEqual(summary.platforms.douyin.published, 1);
  assert.strictEqual(summary.platforms.channels.uncertain, 1);
  assert.strictEqual(summary.platforms.bili.failed, 1);
});

test('账本原子写入与重新加载一致', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const st = stateLib.createEmptyState();
  stateLib.recordResult(st, 'k', { sha256: 'abc' }, 'bili', { status: 'draft', itemId: 'bv1' });
  stateLib.saveStateAtomic(file, st);
  const back = stateLib.loadState(file);
  assert.strictEqual(back.videos.k.platforms.bili.status, 'draft');
  assert.strictEqual(back.videos.k.platforms.bili.itemId, 'bv1');
  assert.strictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')).length, 0);
});

test('适配器状态码映射到账本状态', () => {
  assert.strictEqual(cli.mapStatus('UPLOADED'), 'published');
  assert.strictEqual(cli.mapStatus('ALREADY_ON_BILI'), 'published');
  assert.strictEqual(cli.mapStatus('SAVED_DRAFT'), 'draft');
  assert.strictEqual(cli.mapStatus('UNCERTAIN'), 'uncertain');
  assert.strictEqual(cli.mapStatus('NEED_LOGIN'), 'failed');
});

test('parseIntervalSeconds：数字、区间与非法值', () => {
  assert.deepStrictEqual(core.parseIntervalSeconds('30'), { min: 30, max: 30 });
  assert.deepStrictEqual(core.parseIntervalSeconds('45-120'), { min: 45, max: 120 });
  assert.deepStrictEqual(core.parseIntervalSeconds('120-45'), { min: 45, max: 120 });
  assert.deepStrictEqual(core.parseIntervalSeconds('abc', { min: 1, max: 2 }), { min: 1, max: 2 });
  assert.deepStrictEqual(core.parseIntervalSeconds(undefined, { min: 7, max: 9 }), { min: 7, max: 9 });
});

test('localDateKey：按 Asia/Shanghai 取日期，UTC 前一天 20:00 属上海次日', () => {
  assert.strictEqual(core.localDateKey(new Date('2026-12-16T20:30:00Z'), 'Asia/Shanghai'), '2026-12-17');
  assert.strictEqual(core.localDateKey(new Date('2026-12-17T02:30:00Z'), 'Asia/Shanghai'), '2026-12-17');
  assert.strictEqual(core.localDateKey(new Date('2026-12-17T02:30:00Z'), 'UTC'), '2026-12-17');
});

test('熔断：当天出现风控信号即停；尝试达上限即停；无信号则放行', () => {
  const st = stateLib.createEmptyState();
  const now = new Date('2026-12-17T02:00:00Z'); // 上海 10:00
  const asset = { sha256: 'abc' };
  let today = stateLib.countTodayByPlatform(st, 'douyin', 'Asia/Shanghai', now);
  assert.strictEqual(stateLib.decideFuse(today, { maxAttemptsPerDay: 4 }).tripped, false);

  // 昨天的失败不计入今天
  stateLib.recordResult(st, 'k1', asset, 'douyin', { status: 'failed', adapterStatus: 'DAILY_LIMIT_REACHED', at: '2026-12-16T02:00:00Z' });
  today = stateLib.countTodayByPlatform(st, 'douyin', 'Asia/Shanghai', now);
  assert.strictEqual(today.riskSignals, 0);
  assert.strictEqual(stateLib.decideFuse(today, { maxAttemptsPerDay: 4 }).tripped, false);

  // 今天一次短信验证 → 熔断
  stateLib.recordResult(st, 'k2', asset, 'douyin', { status: 'failed', adapterStatus: 'NEED_SMS_VERIFY', at: '2026-12-17T01:50:00Z' });
  today = stateLib.countTodayByPlatform(st, 'douyin', 'Asia/Shanghai', now);
  assert.strictEqual(today.riskSignals, 1);
  assert.strictEqual(today.attempts, 1);
  const fuse = stateLib.decideFuse(today, { maxAttemptsPerDay: 4 });
  assert.strictEqual(fuse.tripped, true);
  assert.ok(/NEED_SMS_VERIFY/.test(fuse.reason));

  // 其他平台不受影响
  assert.strictEqual(stateLib.decideFuse(stateLib.countTodayByPlatform(st, 'bili', 'Asia/Shanghai', now), { maxAttemptsPerDay: 4 }).tripped, false);

  // 今天多次普通失败达上限 → 熔断
  const st2 = stateLib.createEmptyState();
  for (let i = 0; i < 4; i++) stateLib.recordResult(st2, 'k', asset, 'bili', { status: 'failed', adapterStatus: 'PUBLISH_NOT_TRIGGERED', at: '2026-12-17T01:00:00Z' });
  const t2 = stateLib.countTodayByPlatform(st2, 'bili', 'Asia/Shanghai', now);
  assert.strictEqual(t2.attempts, 4);
  assert.strictEqual(t2.riskSignals, 0);
  assert.strictEqual(stateLib.decideFuse(t2, { maxAttemptsPerDay: 4 }).tripped, true);
  // 发布成功也计入尝试次数
  assert.strictEqual(t2.published, 0);
  const st3 = stateLib.createEmptyState();
  stateLib.recordResult(st3, 'k', asset, 'channels', { status: 'published', adapterStatus: 'UPLOADED', at: '2026-12-17T01:00:00Z' });
  const t3 = stateLib.countTodayByPlatform(st3, 'channels', 'Asia/Shanghai', now);
  assert.strictEqual(t3.published, 1);
  assert.strictEqual(t3.attempts, 1);
});

test('loadConfig：合并默认值、展开 ~ 与环境变量、平台禁用', () => {
  const dir = tmpDir();
  const cfgFile = path.join(dir, 'c.json');
  process.env.MVP_TEST_HOME = dir;
  fs.writeFileSync(cfgFile, JSON.stringify({
    stateFile: '${MVP_TEST_HOME}/ledger.json',
    platforms: { bili: { enabled: false, collectionName: '合集A' }, douyin: { profileDir: '~/pw-dy' } },
  }), 'utf8');
  const cfg = cli.loadConfig({ config: cfgFile });
  assert.strictEqual(cfg.stateFile, path.join(dir, 'ledger.json'));
  assert.strictEqual(cfg.platforms.douyin.profileDir, path.join(os.homedir(), 'pw-dy'));
  assert.strictEqual(cfg.platforms.bili.enabled, false);
  assert.strictEqual(cfg.platforms.bili.collectionName, '合集A');
  assert.strictEqual(cfg.platforms.bili.limits.maxTitleLength, 80);
  assert.strictEqual(cfg.platforms.channels.declaration, '含AI生成内容');
  assert.strictEqual(cfg.platforms.channels.dailyLimit, 3);
  assert.strictEqual(cfg.platforms.douyin.dailyLimit, 5);
  assert.strictEqual(cfg.platforms.bili.maxAttemptsPerDay, 4);
  assert.deepStrictEqual(cfg.platformIntervalSeconds, '60-180');
  delete process.env.MVP_TEST_HOME;
});
