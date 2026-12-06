/**
 * planWindowReconcile 的离线测试 —— 不碰设备、不需要虚拟屏。
 * 跑法：node test/window-plan.test.mjs
 */
import assert from 'node:assert/strict';
import { planWindowReconcile, CLOSE_STREAK } from '../src/window-plan.js';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed += 1; console.log('PASS | ' + name); }
  catch (e) { console.log('FAIL | ' + name + ' → ' + e.message); process.exitCode = 1; }
};

test('查询失败时什么都不关（dumpsys 超时是常态）', () => {
  const r = planWindowReconcile({
    ownedDisplayIds: null,
    windows: [{ port: 38820, displayId: 500 }],
  });
  assert.deepEqual(r.closeNow, []);
  assert.deepEqual(r.keep, [38820]);
  assert.equal(r.nextOwnedKnown, false);
});

test('属于我们的屏：保留', () => {
  const r = planWindowReconcile({
    ownedDisplayIds: [500, 501],
    windows: [{ port: 38820, displayId: 500 }],
  });
  assert.deepEqual(r.closeNow, []);
  assert.deepEqual(r.keep, [38820]);
});

test('屏不在了：第一轮只记待定，不关', () => {
  const r = planWindowReconcile({
    ownedDisplayIds: [501],
    windows: [{ port: 38820, displayId: 500 }],
  });
  assert.deepEqual(r.closeNow, []);
  assert.equal(r.closePending.get(38820), 1);
  assert.deepEqual(r.keep, [38820]);
});

test('屏不在了：连续第二轮才关', () => {
  const r = planWindowReconcile({
    ownedDisplayIds: [501],
    windows: [{ port: 38820, displayId: 500 }],
    prevStreak: new Map([[38820, 1]]),
  });
  assert.deepEqual(r.closeNow, [38820]);
  assert.equal(CLOSE_STREAK, 2);
});

test('窗口没有屏号：保留，不猜', () => {
  const r = planWindowReconcile({
    ownedDisplayIds: [500],
    windows: [{ port: 38821, displayId: null }],
  });
  assert.deepEqual(r.keep, [38821]);
  assert.equal(r.skipped[0].why, 'no-display-in-title');
});

test('用户刚改过这块屏的意图：本轮不动，也不累加计数', () => {
  const now = 1_000_000;
  const r = planWindowReconcile({
    ownedDisplayIds: [501],
    windows: [{ port: 38822, displayId: 500 }],
    prevStreak: new Map([[38822, 1]]),
    updatedAt: new Map([[500, now + 5]]),
    roundStartedAt: now,
  });
  assert.deepEqual(r.closeNow, []);
  assert.equal(r.closePending.get(38822), undefined);
  assert.equal(r.skipped[0].why, 'intent-just-changed');
});

test('没有窗口：什么都不做', () => {
  const r = planWindowReconcile({ ownedDisplayIds: [500], windows: [] });
  assert.deepEqual(r.closeNow, []);
  assert.deepEqual(r.keep, []);
});

test('多窗口时只关该关的那个', () => {
  const r = planWindowReconcile({
    ownedDisplayIds: [500],
    windows: [
      { port: 38820, displayId: 500 },   // 活的
      { port: 38825, displayId: 499 },   // 屏没了，第二轮
      { port: 38826, displayId: null },  // 不知道
    ],
    prevStreak: new Map([[38825, 1]]),
  });
  assert.deepEqual(r.closeNow, [38825]);
  assert.deepEqual(r.keep.sort(), [38820, 38826]);
});

console.log('─'.repeat(46));
console.log(`${passed} 项通过`);
