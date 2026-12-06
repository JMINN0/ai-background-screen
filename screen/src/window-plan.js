/**
 * 窗口对账的**纯决策函数** —— 不碰设备、不碰文件，只做判断。
 *
 * 为什么单独抽出来：
 * 关窗口的调用点有 11 处以上，各自用不同判据（有的看端口、有的看 displayId、
 * 有的看 vd 状态），这就是「悬浮窗用着就消失」的来源。抽成纯函数后可以离线穷举测试。
 *
 * 三条从对抗审查来的硬约束（2026-12-06）：
 * 1. **只决定「关」，不决定「开」**。开窗不是事故来源，自动补开会引入一个
 *    会自己坏的新机制，而且会和 OverlayService 自己的恢复路径抢活。
 * 2. **必须连续两轮一致才关**。dumpsys 偶尔短暂缺一块屏，一轮就动手会误关。
 * 3. **不确定就不动**。查询失败（null）时本轮什么都不做。
 */

/** 连续多少轮看到同一结论才真正关闭。 */
export const CLOSE_STREAK = 2;

/**
 * @param {object} o
 * @param {Set<number>|number[]|null} o.ownedDisplayIds 我们拥有的屏（null = 本轮查询失败）
 * @param {Array<{port:number, displayId:number|null, answers?:boolean}>} o.windows
 * @param {Map<number, number>} [o.prevStreak] 上一轮的连续计数（port → 次数）
 * @param {Map<number, number>} [o.updatedAt] 每块屏在 screens.json 里的最后修改时间
 * @param {number} [o.roundStartedAt] 本轮开始时间：比它新的意图记录说明用户刚改过
 * @returns {{closeNow:number[], closePending:Map<number,number>, keep:number[], skipped:Array, nextOwnedKnown:boolean}}
 */
export function planWindowReconcile({
  ownedDisplayIds = null,
  windows = [],
  prevStreak = new Map(),
  updatedAt = new Map(),
  roundStartedAt = Date.now(),
} = {}) {
  const closeNow = [];
  const closePending = new Map();
  const keep = [];
  const skipped = [];

  /* 查询失败时不能假设「屏都没了」：dumpsys 超时是常见现象。
   * 这一轮什么都不做，计数也不推进。 */
  if (ownedDisplayIds == null) {
    for (const w of windows) if (Number(w?.port)) keep.push(Number(w.port));
    return { closeNow, closePending: new Map(prevStreak), keep, skipped: [{ why: 'display-query-failed' }], nextOwnedKnown: false };
  }

  const owned = new Set([...ownedDisplayIds].map(Number).filter((n) => n > 0));

  for (const w of windows) {
    const p = Number(w?.port);
    if (!p) continue;
    const did = w?.displayId == null ? null : Number(w.displayId);

    /* 没有屏号的旧窗口：不猜，保留（可以由调用方补发一次标题）。 */
    if (did == null) {
      keep.push(p);
      skipped.push({ port: p, why: 'no-display-in-title' });
      continue;
    }

    if (owned.has(did)) {
      keep.push(p);
      continue;
    }

    /* 屏不在我们拥有的集合里。可能真没了，也可能只是这一轮没读到，
     * 所以要连续两轮一致；并且用户刚改过的屏本轮不动。 */
    const touchedAt = Number(updatedAt.get(did)) || 0;
    if (touchedAt > roundStartedAt) {
      keep.push(p);
      skipped.push({ port: p, displayId: did, why: 'intent-just-changed' });
      continue;
    }

    const n = (Number(prevStreak.get(p)) || 0) + 1;
    if (n >= CLOSE_STREAK) {
      closeNow.push(p);
    } else {
      closePending.set(p, n);
      keep.push(p);
    }
  }

  return { closeNow, closePending, keep, skipped, nextOwnedKnown: true };
}
