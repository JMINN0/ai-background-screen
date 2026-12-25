import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as human from '../src/human.js';
import * as inject from '../src/inject.js';
import * as tactics from '../src/tactics.js';
import { isForbidden } from '../src/vd.js';

function withSeed(seed, fn) {
  const orig = Math.random;
  let s = seed >>> 0;
  Math.random = () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  try { return fn(); } finally { Math.random = orig; }
}
function mean(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }
function cv(xs) {
  const m = mean(xs);
  const v = xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length;
  return Math.sqrt(v) / (m || 1);
}

test('human.buildTap：落点散布、压力变化、按住时长分布符合拟人模型', () => {
  const taps = withSeed(42, () => Array.from({ length: 1200 }, () => human.buildTap(300, 400, { size: 100 })));
  const xs = taps.map((t) => t.events[0].x);
  const ys = taps.map((t) => t.events[0].y);
  const holds = taps.map((t) => t.holdMs);
  const pressures = taps.flatMap((t) => t.events.map((e) => e.pressure));
  assert.ok(xs.every((x) => Math.abs(x - 300) <= 55), '落点必须留在目标安全范围内');
  assert.ok(ys.every((y) => Math.abs(y - 400) <= 55), '落点必须留在目标安全范围内');
  assert.ok(new Set(xs).size > 20 && new Set(ys).size > 20, '落点不能固定同一像素');
  assert.ok(holds.every((h) => h >= 55 && h <= 180), 'holdMs 应在 55–180ms');
  assert.ok(new Set(holds).size > 50, 'holdMs 不能集中在单点');
  assert.ok(cv(holds) > 0.15, 'holdMs 应有自然离散');
  assert.ok(new Set(pressures.map((p) => p.toFixed(2))).size > 15, '压力应沿轨迹变化');
  assert.ok(Math.min(...pressures) < 0.3 && Math.max(...pressures) > 0.7, '压力应有起落');
});

test('inject.buildTap：真正使用 holdMs，压力/移动具备变化且 totalMs 如实返回', () => {
  const r = withSeed(7, () => inject.buildTap({
    x: 360, y: 800, screenW: 720, screenH: 1592,
    holdMs: 95, moves: 2, size: 48, overshoot: 0.3, jitter: 1.2,
  }));
  assert.equal(r.totalMs, 95, 'totalMs 必须等于传入的 holdMs');
  assert.equal(r.bufs.length, 4, 'DOWN + 2 MOVE + UP');
  const actions = r.bufs.map((b) => b[1]);
  assert.deepEqual(actions, [inject.ACTION.DOWN, inject.ACTION.MOVE, inject.ACTION.MOVE, inject.ACTION.UP]);
  const pressures = r.bufs.map((b) => b.readUInt16BE(22) / 0xffff);
  assert.ok(Math.max(...pressures) - Math.min(...pressures) > 0.3, '压力应有变化');
  const xs = r.bufs.map((b) => b.readInt32BE(10));
  assert.ok(new Set(xs).size > 1, '点击过程应有实际坐标微移');
});

test('inject.buildSwipe/buildMultiTouch：human 模式弯曲、变速与可变步长，默认不误改', () => {
  const swHuman = withSeed(123, () => inject.buildSwipe({
    x1: 100, y1: 300, x2: 420, y2: 300, screenW: 720, screenH: 1592,
    ms: 300, bend: 24, human: true,
  }));
  assert.ok(swHuman.delays.length >= 18, '默认应按时长/60Hz 自适应步长，不锁死 14 步');
  assert.ok(new Set(swHuman.delays).size > 3, '步间延时应可变');
  const moveYs = swHuman.bufs.slice(1, -1).map((b) => b.readInt32BE(14));
  assert.ok(Math.max(...moveYs.map((y) => Math.abs(y - 300))) > 2, 'human swipe 应有弯曲/扰动');

  const swLong = withSeed(123, () => inject.buildSwipe({
    x1: 100, y1: 300, x2: 420, y2: 300, screenW: 720, screenH: 1592,
    ms: 600, bend: 24, human: true,
  }));
  assert.ok(swLong.delays.length > swHuman.delays.length, '更久滑动应产生更多步子');

  const mtHuman = withSeed(11, () => inject.buildMultiTouch({
    p1: { x: 120, y: 1200 }, p2: { x: 400, y: 500 }, p2To: { x: 650, y: 500 },
    screenW: 720, screenH: 1592, ms: 400, human: true,
  }));
  assert.ok(mtHuman.delays.length > 4);
  assert.ok(new Set(mtHuman.delays).size > 2, 'human 双指帧间隔应可变');
  const mtDefault = withSeed(11, () => inject.buildMultiTouch({
    p1: { x: 120, y: 1200 }, p2: { x: 400, y: 500 }, p2To: { x: 650, y: 500 },
    screenW: 720, screenH: 1592, ms: 400,
  }));
  assert.equal(new Set(mtDefault.delays.slice(2, -1)).size, 1, '非 human 默认保持固定帧间隔');
});

test('human 打字/按住时长分布：keyFlightDelay/keyDwellDelay 有自然离散与长尾', () => {
  const { flights, dwells } = withSeed(99, () => ({
    flights: Array.from({ length: 1500 }, () => human.keyFlightDelay()),
    dwells: Array.from({ length: 1500 }, () => human.keyDwellDelay()),
  }));
  assert.ok(cv(flights) > 0.45, `keyFlightDelay CV 太低：${cv(flights)}`);
  assert.ok(cv(dwells) > 0.45, `keyDwellDelay CV 太低：${cv(dwells)}`);
  assert.ok(Math.max(...flights) > 280, '打字飞行时间应有思考长尾');
  assert.ok(Math.min(...dwells) >= 42 && Math.max(...dwells) > 250, '按住时长应有短按与长按');
});

test('tactics：auto 下 L0/L1 快路径、L2+ 自动拟人；human:on/off 不改变安全结论', async () => {
  for (const lv of ['L0', 'L1']) {
    const p = tactics.planFor(lv, 'auto');
    assert.equal(p.human, false);
    assert.equal(p.mode, undefined);
    assert.deepEqual(p.intervalMs, [0, 0]);
    assert.equal(p.size, 0);
    assert.equal(p.jitter, 0);
    assert.equal(await tactics.waitFor(lv, 'auto'), 0, `${lv} auto 不应额外等待`);
  }
  for (const lv of ['L2', 'L3', 'L4']) {
    const p = tactics.planFor(lv, 'auto');
    assert.equal(p.human, true, `${lv} auto 应自动拟人`);
    assert.equal(p.useThink, true);
  }
  const l3off = tactics.planFor('L3', 'off');
  assert.equal(l3off.human, false);
  assert.deepEqual(l3off.intervalMs, [0, 0]);
  const l0on = tactics.planFor('L0', 'on');
  assert.equal(l0on.human, true);
  assert.ok(l0on.intervalMs[1] > 0);
});

test('L3/L4 forbid/readOnly 护栏保持在 human 计划之前，human:off 不能绕过', () => {
  assert.equal(isForbidden(['login', 'pay', 'face', 'write'], true, 'pay'), 'pay');
  assert.equal(isForbidden(['login', 'pay', 'face', 'write'], true, 'write'), 'write');
  assert.equal(isForbidden(['all'], true, 'read'), 'all');
  assert.ok(isForbidden(['batch', 'pay'], false, undefined), '未声明 intent 对有 forbid 的包应拦截');
  const src = readFileSync(new URL('../src/vd.js', import.meta.url), 'utf8');
  const forbidAt = src.indexOf('const _hit = isForbidden');
  const planAt = src.indexOf('tactic = ta.planFor(riskLevel, humanMode)');
  assert.ok(forbidAt > 0 && planAt > forbidAt, 'forbid 拦截必须先于 planFor（human:off 无法绕过）');
  assert.ok(src.includes("if (riskLevel === 'L4' && !_hit)"), 'L4 兜底拦截必须保留');
});
