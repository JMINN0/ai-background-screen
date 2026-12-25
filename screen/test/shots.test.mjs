import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, writeFileSync, rmSync, readFileSync, utimesSync,
  truncateSync, symlinkSync, statSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as shots from '../src/shots.js';
import * as SPEC from '../src/tool-spec.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

async function withRoot(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'shots-test-'));
  const oldShots = process.env.VD_SHOTS_DIR;
  const oldHome = process.env.DSH_HOME;
  process.env.VD_SHOTS_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (oldShots === undefined) delete process.env.VD_SHOTS_DIR;
    else process.env.VD_SHOTS_DIR = oldShots;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  }
}

function writeJpeg(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JPEG);
}

test('shots 默认路径不在 /sdcard，可被 VD_SHOTS_DIR 覆盖，配置到相册目录会被拒绝', async () => {
  const oldShots = process.env.VD_SHOTS_DIR;
  const oldHome = process.env.DSH_HOME;
  const dir = await mkdtemp(join(tmpdir(), 'shots-home-'));
  try {
    delete process.env.VD_SHOTS_DIR;
    process.env.DSH_HOME = dir;
    assert.equal(shots.shotsRoot(), join(dir, 'plugin-screen', 'shots'));
    assert.equal(shots.framesDir(), join(dir, 'plugin-screen', 'shots', 'frames'));
    assert.equal(shots.burstsDir(), join(dir, 'plugin-screen', 'shots', 'bursts'));
    assert.ok(!shots.shotsRoot().startsWith('/sdcard'));
    assert.ok(!shots.shotsRoot().startsWith('/storage/emulated'));

    process.env.VD_SHOTS_DIR = join(dir, 'custom');
    assert.equal(shots.shotsRoot(), join(dir, 'custom'));

    process.env.VD_SHOTS_DIR = '/sdcard/DCIM/shots';
    assert.throws(() => shots.shotsRoot(), /\/sdcard|VD_SHOTS_DIR/);
    assert.throws(() => shots.framesDir(), /\/sdcard|VD_SHOTS_DIR/);
  } finally {
    if (oldShots === undefined) delete process.env.VD_SHOTS_DIR;
    else process.env.VD_SHOTS_DIR = oldShots;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('文件名只含安全字符与可读短包名，路径在 shots/frames 与 shots/bursts', async () => {
  await withRoot(async (root) => {
    const now = new Date(2026, 11, 23, 12, 34, 56).getTime();
    const burst = shots.makeBurstPath({ now, displayId: 12, pkg: 'com.example.Calculator 2/evil; rm' });
    const b = basename(burst);
    assert.match(b, /^\d{8}-\d{6}_d12_[A-Za-z0-9._-]+_burst\.jpg$/);
    assert.doesNotMatch(b, /[;\/\s\u4e00-\u9fff]/);
    assert.equal(dirname(burst), join(root, 'bursts'));

    const frame = shots.makeFramePath({ now, displayId: 3, pkg: 'com.android.calculator2', kind: 'shot', ext: 'png' });
    assert.match(basename(frame), /^\d{8}-\d{6}_d3_[A-Za-z0-9._-]+_shot\.png$/);
    assert.equal(dirname(frame), join(root, 'frames'));

    const noPkg = shots.makeBurstPath({ now: now + 1000, displayId: 0, pkg: '' });
    assert.match(basename(noPkg), /_d0_unknown_burst\.jpg$/);

    const temp = shots.makeTempPath('h264');
    assert.equal(dirname(temp), join(root, 'frames'));
    assert.match(basename(temp), /^tmp-\d+-\d+-\d+\.h264$/);
    assert.equal(shots.remotePath('vd-1.png'), '/data/local/tmp/dsh-shots/vd-1.png');
    assert.throws(() => shots.remotePath('../x.png'));
    assert.throws(() => shots.remotePath('*.png'));
  });
});

test('recordBurstMeta 写 sidecar 与 index.jsonl，字段完整可回查', async () => {
  await withRoot(async () => {
    const path = shots.makeBurstPath({ now: 1798000000000, displayId: 7, pkg: 'com.demo.app' });
    writeJpeg(path);
    const r = shots.recordBurstMeta({
      path,
      createdAt: 1798000000000,
      displayId: 7,
      pkg: 'com.demo.app',
      activity: 'MainActivity',
      action: { kind: 'tap', nx: 0.5, ny: 0.25, label: '点击' },
      label: '点击',
      cells: 9,
      cols: 3,
      rows: 3,
      fps: 24,
      durationMs: 4000,
      sourceKind: 'h265',
      cellOffsetsMs: [-1000, -500, 0, 250, 500, 750, 1000, 1250, 1500],
    });
    assert.equal(r.ok, true);
    assert.equal(r.metaPath, path.replace(/\.jpg$/, '.json'));
    assert.ok(existsSync(r.metaPath));
    const side = JSON.parse(readFileSync(r.metaPath, 'utf8'));
    for (const k of ['id', 'createdAt', 'path', 'metaPath', 'bytes', 'displayId', 'pkg', 'activity', 'action', 'label', 'cells', 'fps', 'durationMs', 'sourceKind', 'cellOffsetsMs', 'pinned']) {
      assert.ok(k in side, `sidecar 缺字段 ${k}`);
    }
    assert.equal(side.path, path);
    assert.equal(side.pkg, 'com.demo.app');
    assert.equal(side.activity, 'MainActivity');
    assert.equal(side.action.kind, 'tap');
    assert.equal(side.label, '点击');
    assert.equal(side.pinned, false);
    assert.equal(side.sourceKind, 'h265');
    assert.deepEqual(side.cellOffsetsMs, [-1000, -500, 0, 250, 500, 750, 1000, 1250, 1500]);

    const idx = readFileSync(r.indexFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(idx.length, 1);
    assert.equal(idx[0].id, side.id);
    assert.equal(idx[0].metaPath, r.metaPath);
  });
});

test('vdisplay_burst 暴露可选 pinned 参数，默认 false 透传元数据', async () => {
  await withRoot(async () => {
    const spec = SPEC.burstSpec();
    const p = spec.parameters.pinned;
    assert.ok(p, 'burstSpec 缺 pinned 参数');
    assert.equal(p.type, 'boolean');
    assert.notEqual(p.required, true, 'pinned 必须是可选参数');
    assert.match(String(p.description || ''), /跳过不删/);
    const path = shots.makeBurstPath({ now: Date.now(), displayId: 1, pkg: 'demo' });
    writeJpeg(path);
    const r = shots.recordBurstMeta({ path, pinned: true });
    assert.equal(r.ok, true);
    assert.equal(JSON.parse(readFileSync(r.metaPath, 'utf8')).pinned, true);
  });
});

test('pruneShots 清理 frames 的超 24h TTL、超 200 个/80MB 最旧，dryRun 不删除', async () => {
  await withRoot(async () => {
    const now = Date.now();
    const frames = shots.framesDir();
    mkdirSync(frames, { recursive: true });
    // 3 个超龄 + 205 个近期；另有不匹配文件必须保留
    const old = [];
    for (let i = 0; i < 3; i += 1) {
      const p = shots.makeFramePath({ now: now - 25 * 3600 * 1000 + i * 1000, kind: 'shot', pkg: 'old' });
      writeFileSync(p, Buffer.from('old'));
      utimesSync(p, new Date(now - 25 * 3600 * 1000), new Date(now - 25 * 3600 * 1000));
      old.push(p);
    }
    const recent = [];
    for (let i = 0; i < 205; i += 1) {
      const p = shots.makeFramePath({ now: now - (205 - i) * 1000, kind: 'shot', pkg: 'recent' });
      writeFileSync(p, Buffer.from('new'));
      utimesSync(p, new Date(now - (205 - i) * 1000), new Date(now - (205 - i) * 1000));
      recent.push(p);
    }
    const keepTxt = join(frames, 'notes.txt');
    writeFileSync(keepTxt, 'keep me');
    utimesSync(keepTxt, new Date(now - 99 * 3600 * 1000), new Date(now - 99 * 3600 * 1000));

    const dry = shots.pruneShots({ now, dryRun: true });
    assert.equal(dry.ok, true);
    assert.ok(old.every((p) => existsSync(p)), 'dryRun 不应删除');
    assert.ok(recent.every((p) => existsSync(p)), 'dryRun 不应删除近期帧');

    const r = shots.pruneShots({ now });
    assert.equal(r.ok, true);
    for (const p of old) assert.equal(existsSync(p), false, '超 24h 应删');
    assert.equal(existsSync(keepTxt), true, '不匹配命名的文件必须保留');
    const remain = recent.filter((p) => existsSync(p));
    assert.equal(remain.length, 200, '近期帧只留最多 200 个');
    assert.equal(existsSync(recent[0]), false, '203 个近期里最旧的 5 个应删');
    assert.equal(existsSync(recent[204]), true, '最新帧应保留');

    // 体积超限：独立根目录，用稀疏大文件验证按最旧删到 <= 80MB
    process.env.VD_SHOTS_DIR = join(tmpdir(), `shots-size-${process.pid}-${Date.now()}`);
    try {
      const root = process.env.VD_SHOTS_DIR;
      const a = shots.makeFramePath({ now: now - 2000, kind: 'shot', pkg: 'bigold' });
      const b = shots.makeFramePath({ now: now - 1000, kind: 'shot', pkg: 'bignew' });
      mkdirSync(dirname(a), { recursive: true });
      writeFileSync(a, 'x'); writeFileSync(b, 'x');
      truncateSync(a, 45 * 1024 * 1024);
      truncateSync(b, 45 * 1024 * 1024);
      utimesSync(a, new Date(now - 2000), new Date(now - 2000));
      utimesSync(b, new Date(now - 1000), new Date(now - 1000));
      const rr = shots.pruneShots({ now });
      assert.equal(rr.ok, true);
      assert.equal(existsSync(a), false, '总大小 90MB 应删最旧');
      assert.equal(existsSync(b), true, '删到 45MB 后最新保留');
      assert.ok(statSync(b).size > 0);
      rmSync(root, { recursive: true, force: true });
    } finally {
      delete process.env.VD_SHOTS_DIR;
    }
  });
});

test('pruneShots 清理 bursts 的 TTL/数量/体积、跳过 pinned、成对删并压缩 index', async () => {
  await withRoot(async () => {
    const now = Date.now();
    const add = (createdAt, pinned, label) => {
      const p = shots.makeBurstPath({ now: createdAt, displayId: 5, pkg: 'demo' });
      writeJpeg(p);
      const r = shots.recordBurstMeta({ path: p, createdAt, displayId: 5, pkg: 'demo', label, pinned, cells: 9, sourceKind: 'h264' });
      assert.equal(r.ok, true);
      return { jpg: p, json: r.metaPath, id: r.entry.id };
    };
    const oldA = add(now - 8 * 24 * 3600 * 1000, false, 'oldA');
    const oldB = add(now - 8 * 24 * 3600 * 1000 + 1000, false, 'oldB');
    const pinnedOld = add(now - 8 * 24 * 3600 * 1000 + 2000, true, 'pinnedOld');
    const recent = add(now - 1000, false, 'recent');
    const keepTxt = join(shots.burstsDir(), 'keep.txt');
    writeFileSync(keepTxt, 'keep');

    const r = shots.pruneShots({ now });
    assert.equal(r.ok, true);
    assert.equal(existsSync(oldA.jpg), false);
    assert.equal(existsSync(oldA.json), false);
    assert.equal(existsSync(oldB.jpg), false);
    assert.equal(existsSync(oldB.json), false);
    assert.equal(existsSync(pinnedOld.jpg), true, 'pinned 旧组应保留');
    assert.equal(existsSync(pinnedOld.json), true);
    assert.equal(JSON.parse(readFileSync(pinnedOld.json, 'utf8')).pinned, true, 'pinned 字段应保存为 true');
    assert.equal(existsSync(recent.jpg), true);
    assert.equal(existsSync(keepTxt), true);
    assert.equal(r.bursts.indexCompacted, true);
    const idxLines = readFileSync(join(shots.burstsDir(), 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const ids = idxLines.map((x) => x.id);
    assert.ok(!ids.includes(oldA.id));
    assert.ok(!ids.includes(oldB.id));
    assert.ok(ids.includes(pinnedOld.id));
    assert.ok(ids.includes(recent.id));

    // 数量上限 300：独立目录生成 302 个近期组，留最新的 300
    const countRoot = join(tmpdir(), `shots-count-${process.pid}-${Date.now()}`);
    const oldShots = process.env.VD_SHOTS_DIR;
    process.env.VD_SHOTS_DIR = countRoot;
    try {
      const groups = [];
      for (let i = 0; i < 302; i += 1) {
        const p = shots.makeBurstPath({ now: now - (100000 - i), displayId: 1, pkg: 'p' });
        writeJpeg(p);
        const r = shots.recordBurstMeta({ path: p, createdAt: now - (100000 - i), displayId: 1, pkg: 'p', pinned: false });
        groups.push(p);
      }
      const rr = shots.pruneShots({ now });
      assert.equal(rr.bursts.kept, 300);
      assert.equal(existsSync(groups[0]), false, '最旧组应被数量上限删除');
      assert.equal(existsSync(groups[1]), false, '第二旧组也应删除');
      assert.equal(existsSync(groups[301]), true, '最新组保留');
    } finally {
      if (oldShots === undefined) delete process.env.VD_SHOTS_DIR;
      else process.env.VD_SHOTS_DIR = oldShots;
      rmSync(countRoot, { recursive: true, force: true });
    }

    // 体积上限 200MB：两个 unpinned 稀疏 110MB 组 → 删最旧，最新保留
    const sizeRoot = join(tmpdir(), `shots-burst-size-${process.pid}-${Date.now()}`);
    process.env.VD_SHOTS_DIR = sizeRoot;
    try {
      const a = shots.makeBurstPath({ now: now - 2000, displayId: 2, pkg: 'big' });
      const b = shots.makeBurstPath({ now: now - 1000, displayId: 2, pkg: 'big' });
      writeJpeg(a); writeJpeg(b);
      truncateSync(a, 110 * 1024 * 1024);
      truncateSync(b, 110 * 1024 * 1024);
      const ra = shots.recordBurstMeta({ path: a, createdAt: now - 2000, displayId: 2, pkg: 'big' });
      const rb = shots.recordBurstMeta({ path: b, createdAt: now - 1000, displayId: 2, pkg: 'big' });
      assert.equal(ra.ok, true); assert.equal(rb.ok, true);
      const rr = shots.pruneShots({ now });
      assert.equal(rr.ok, true);
      assert.equal(existsSync(a), false, '总大小 220MB 应删最旧组');
      assert.equal(existsSync(b), true, '删到 110MB 后保留最新组');
    } finally {
      if (oldShots === undefined) delete process.env.VD_SHOTS_DIR;
      else process.env.VD_SHOTS_DIR = oldShots;
      rmSync(sizeRoot, { recursive: true, force: true });
    }
  });
});

test('pruneShots 不删符号链接目标、非法命名；maybePruneShots 5 分钟节流', async () => {
  await withRoot(async (dir) => {
    const now = Date.now();
    const frames = shots.framesDir();
    mkdirSync(frames, { recursive: true });
    const outside = join(dir, 'outside-secret.jpg');
    writeFileSync(outside, 'secret');
    const link = join(frames, '20260101-000000_d0_unknown_shot.jpg');
    symlinkSync(outside, link);
    const bad = join(frames, 'evil.jpg');
    writeFileSync(bad, 'bad');
    const r = shots.pruneShots({ now });
    assert.equal(existsSync(outside), true, '不能跟随符号链接删外面目标');
    assert.equal(existsSync(bad), true, '不匹配命名的文件不能删');

    const n1 = now + 1_000_000;
    const first = shots.maybePruneShots({ now: n1 });
    assert.notEqual(first.skipped, true);
    const second = shots.maybePruneShots({ now: n1 + 60_000 });
    assert.equal(second.skipped, true, '5 分钟内应节流');
    const third = shots.maybePruneShots({ now: n1 + 5 * 60_000 + 1 });
    assert.notEqual(third.skipped, true, '超过 5 分钟应重新执行');
    assert.equal(r.ok, true);
  });
});

test('selfCheck 探针清理在 finally 用 unlinkSync + 管理目录校验，不引用块级 run', () => {
  const src = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
  const start = src.indexOf("tmp = shots.makeFramePath({ kind: 'probe', ext: 'jpg', pkg: 'selfcheck' })");
  const end = src.indexOf('/* **量不了就说量不了', start);
  assert.ok(start >= 0 && end > start, '找不到 selfCheck 探针块');
  const block = src.slice(start, end);
  assert.ok(block.includes('unlinkSync'), 'finally 应使用 unlinkSync');
  assert.ok(block.includes('framesDir'), '应校验管理目录');
  assert.ok(!block.includes("run('rm', ['-f', tmp]"), '不能继续引用块级 run 删除');
});
