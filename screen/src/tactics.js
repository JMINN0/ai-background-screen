/**
 * tactics.js — 风控等级 × human 模式 → 操作手段计划。
 *
 * 原则：
 *   · 默认 human:"auto"：L0/L1 走快路径（零额外等待、无随机散布）；L2+ 自动拟人。
 *   · 显式 human:"on" 可让 L0/L1 也进入拟人节奏；human:"off" 只关闭拟人节奏，
 *     不能绕过 L3/L4 的 forbid/readOnly 等安全拦截（拦截在 vd.input 更早执行）。
 *   · L3/L4 的 forbid 拦截不依赖本文件；本文件只决定节奏/散布参数。
 */

import { thinkDelay } from './human.js';

/** 人形计划档位（human 真正启用时使用）。 */
export const TACTICS = {
  L0: { intervalMs: [120, 350],       size: 24, overshoot: 0,    jitter: 0.6 },
  L1: { intervalMs: [150, 500],       size: 48, overshoot: 0,    jitter: 0.6 },
  L2: { intervalMs: [0, 0], useThink: true, size: 48, overshoot: 0.3,  jitter: 1.2 },
  L3: { intervalMs: [0, 0], useThink: true, size: 32, overshoot: 0.15, jitter: 0.8 },
  L4: { intervalMs: [0, 0], useThink: true, size: 32, overshoot: 0.15, jitter: 0.8 },
  L5: { intervalMs: [0, 0],           size: 0,  overshoot: 0,    jitter: 0.6 },
};

const FAST = { intervalMs: [0, 0], size: 0, overshoot: 0, jitter: 0 };

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** 规整等级写法：'2' / 'l2' / ' L2 ' → 'L2'；认不出返回 ''。 */
function normLevel(level) {
  const s = String(level == null ? '' : level).trim().toUpperCase();
  return /^L[0-5]$/.test(s) ? s : '';
}

/** auto | on | off；缺省/未知 → auto。 */
export function normHumanMode(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'on' || s === 'true' || s === '1') return 'on';
  if (s === 'off' || s === 'false' || s === '0') return 'off';
  return 'auto';
}

/**
 * 某等级 + human 模式的注入计划。
 *
 * @param {string} level L0..L5 / 0..5 / '?'（未知按 L3 兜底）
 * @param {'auto'|'on'|'off'|boolean} [humanMode='auto']
 * @returns {{level:string, human:boolean, humanMode:string,
 *            intervalMs:[number,number], useThink:boolean,
 *            size:number, overshoot:number, jitter:number}}
 */
export function planFor(level, humanMode = 'auto') {
  let lv = normLevel(level);
  if (!lv) lv = normLevel(String(level == null ? '' : level).trim().replace(/^(\d)$/, 'L$1')) || 'L3';
  const hm = normHumanMode(humanMode);
  const human = hm === 'on' ? true : (hm === 'off' ? false : (lv === 'L2' || lv === 'L3' || lv === 'L4'));
  const t = human ? (TACTICS[lv] || TACTICS.L3) : FAST;
  const iv = Array.isArray(t.intervalMs) ? t.intervalMs : [0, 0];
  const lo = Math.max(0, num(iv[0], 0));
  const hi = Math.max(lo, num(iv[1], 0));
  return {
    level: lv,
    human,
    humanMode: hm,
    intervalMs: [lo, hi],
    useThink: human && t.useThink === true,
    size: human ? Math.max(0, num(t.size, 0)) : 0,
    overshoot: human ? clamp01(num(t.overshoot, 0)) : 0,
    jitter: human ? Math.max(0, num(t.jitter, 0)) : 0,
  };
}

/**
 * 是否允许把固定 settle 等待换成帧驱动短等。
 * 仅 L0/L1 + human auto/off + 调用方未显式传 settleMs；L2+ 与 human:on 一律保持原节奏。
 * 注意：只决定等待方式，不放行/绕过任何 forbid/readOnly 拦截（那在 vd.input 更早做）。
 */
export function canFrameSettle(level, humanMode = 'auto', args = {}) {
  const lv = normLevel(level);
  if (lv !== 'L0' && lv !== 'L1') return false;
  const hm = normHumanMode(humanMode);
  if (hm !== 'auto' && hm !== 'off') return false;
  if (args && args.settleMs !== undefined && args.settleMs !== null) return false;
  if (args && String(args.human || '').trim().toLowerCase() === 'on') return false;
  return true;
}

/** 按计划等待。L0/L1 auto 与 human:off 返回 0，不拖慢默认快路径。 */
export async function waitFor(level, humanMode = 'auto') {
  const p = planFor(level, humanMode);
  if (!p.human) return 0;
  let ms = 0;
  if (p.useThink) {
    ms = thinkDelay(1600);
  } else if (p.intervalMs[1] > 0) {
    const [lo, hi] = p.intervalMs;
    ms = lo + Math.random() * (hi - lo);
  }
  ms = Math.round(ms);
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  return ms;
}
