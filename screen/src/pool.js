/**
 * pool.js — 多块后台屏的池化管理。
 *
 * ## 为什么需要
 *
 * `vd.js` 原来是模块级单例，一次只能一块屏。要让「每个会话/子代理一块屏」，
 * 就得有多块屏并存。实测两块 scrcpy 虚拟屏能同时存在（见
 * `tests/risk-sim/MULTI-SCREEN-FINDINGS.md` U8）。
 *
 * ## 屏身份怎么认
 *
 * 最大的障碍：所有 scrcpy 屏的名字都是 `"scrcpy"`（scrcpy 5.0.1 没有改名参数，
 * 见同一个文件的 U6）。所以没法按名字分。
 *
 * **解法是 dpi 金丝雀**：第 i 块屏用 `dpi = 320 + i`，之后从
 * `dumpsys display` 的 `density` 反查是哪一块。差 1 dpi 肉眼无感，
 * 但数值上是唯一的。U4 实测 density 可读，U8 实测 320/321 能区分。
 *
 * ## 设计取舍
 *
 * 不做完整的 broker（租约、抢占、优先级队列）—— 那是 2.5-4 天的活，设计在
 * `BROKER-DESIGN.md`。这里做的是**能真正用起来的最小版**：
 *
 *   · 建/销毁/列举屏
 *   · 每块屏有稳定的 screenId（`sd-1`、`sd-2`…），一次开机内不复用
 *   · 按 screenId 切换活动上下文，之后所有 vd.* 调用都作用在那块屏上
 *   · 屏没了能检测、能重建
 *
 * 抢占和租约留给下一层 —— 因为没有它们，多屏本身也是有用的（不同会话用不同屏，
 * 撞了就报错让人决定，比默默抢走好）。
 */

import * as vd from './vd.js';
import { writeFileSync, readFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');

/** screenId → 上下文。一次开机内 screenId 不复用。 */
const screens = new Map();
let nextId = 1;
let nextDpiOffset = 0;

/* ═══ **池账本落盘**（2026-12-02 加，对抗审查指出这是最根本的缺口）═══
 *
 * ## 为什么必须落盘
 *
 * `screens` 是纯内存 Map。daemon 一重启（空闲退出 / OOM / 看门狗拉起），
 * 账本就空了，于是一连串后果：
 *   · `pool.info().count = 0`、`active = null`
 *   · `screen_claim_app` 直接返回 E_NO_SCREEN
 *   · `checkApp` 把**我们自己的屏**判成 FOREIGN → 拒绝操作
 *   · `nextId` 归零 → 新屏又叫 sd-1，和旧屏重名
 *
 * 屏明明还在设备上（vdisplay.json 里 displayId 还在），但账本没了 ——
 * 这就是「下个 AI 用不了这块屏」最硬的一层原因。
 *
 * ## 只存可序列化的字段
 *
 * `ctx` 里含 socket / child / videoReader，全都不能序列化。
 * 恢复时用 `vd.newContext()` 建空 ctx，再回填 displayId / sfId / dpi。
 */
const POOL_FILE = join(DSH_HOME, 'plugin-screen', 'pool.json');

function savePool() {
  try {
    mkdirSync(dirname(POOL_FILE), { recursive: true });
    const data = JSON.stringify({
      nextId,
      nextDpiOffset,
      at: Date.now(),
      screens: [...screens].map(([id, s]) => ({
        screenId: id,
        displayId: s.displayId,
        sfId: s.sfId,
        dpi: s.dpi,
        createdAt: s.createdAt,
        owner: s.owner,
        lastOpAt: s.lastOpAt,
      })),
    });
    /* 原子写：先写临时文件再 rename（和 vd.js 一样的原因：
     * 直接覆盖有个瞬间文件是空的，读到就解析失败）。 */
    const tmp = `${POOL_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, POOL_FILE);
  } catch { /* 落盘失败不影响内存操作 */ }
}

function loadPool() {
  try {
    const raw = readFileSync(POOL_FILE, 'utf8');
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.screens)) {
      for (const r of j.screens) {
        if (!r || !r.screenId) continue;
        /* ctx 不能序列化，用 newContext() 建空的再回填。
         * 如果 vd 那时还没准备好（模块加载顺序），先放 null，
         * 由 activeFor / use 时惰性补。 */
        let ctx = null;
        try { ctx = vd.newContext(); } catch { /* ignore */ }
        if (ctx) {
          ctx.displayId = r.displayId || null;
          ctx.sfId = r.sfId || null;
          ctx.dpi = r.dpi || 320;
        }
        if (ctx) ctx.screenId = r.screenId;   // 从盘恢复的屏也要有自己的槽位
        screens.set(r.screenId, {
          screenId: r.screenId,
          displayId: r.displayId || null,
          sfId: r.sfId || null,
          dpi: r.dpi || 320,
          createdAt: r.createdAt || Date.now(),
          owner: r.owner || null,
          lastOpAt: r.lastOpAt || 0,
          ctx,
          restored: true,   // 标记：这是从磁盘恢复的
        });
      }
      nextId = Number(j.nextId) || (screens.size + 1);
      nextDpiOffset = Number(j.nextDpiOffset) || 0;
    }
  } catch { /* 没有文件或坏了，正常空池 */ }
}

/* 模块加载时就恢复一次 */
loadPool();
/** dpi 金丝雀的下一个偏移。320 是基础值，每块屏 +1。 */

/** **每个客户端最后一次用的屏**（2026-11-30 多 AI 隔离）。
 *
 * 核心问题：活动屏是 `vd.js` 的模块级单例。
 * A 调 poolUse(sd-1)、B 调 poolUse(sd-2)，A 再操作就落到 sd-2 上。
 *
 * 解法：记住每个 clientId 用的是哪块，每次请求进来先切回去。
 * 这是「无感」的 —— AI 还是用 poolUse，不需要每次传 screenId。
 */
const clientScreens = new Map();   // clientId -> screenId

/** 这个客户端最后用的是哪块屏（daemon 每次请求前调）。 */
export function activeFor(clientId) {
  const cid = String(clientId || 'cli');
  const id = clientScreens.get(cid);
  if (id) {
    const s = screens.get(id);
    if (s) return s;
  }

  /* **新 clientId 接不上旧屏的问题**（2026-12-02 修）。
   *
   * 现象：对话 A 建的屏，对话 B 完全看不到，只能重新建。
   * 根因：CLIENT_ID 是每个 MCP server 进程随机生成的 UUID，
   * 对话结束 → UUID 消失 → 新对话的 UUID 在 clientScreens 里查不到。
   *
   * 但屏本身还活着（在 `screens` 里）。判定「没有屏」是错的。
   *
   * 修法：**新 clientId 落到「最近有人在用的那块屏」**。
   * 这样对话 B 能直接接着用对话 A 的屏，而不是重建。
   *
   * 选择策略：取 lastOpAt 最新的那块（最近有操作的）。
   * 如果都没人操作过，取最后创建的那块。
   */
  /* **不能抢别人正在用的屏**（2026-12-02 对抗审查抓到）。
   *
   * 我最初写的是「谁最近活跃就归谁」，结果：
   *   · 对话 A 正在用 sd-1，对话 B 新来 → B 直接接管 sd-1
   *   · 两个 AI 对同一块屏抢输入，互相打断
   *
   * 加一个「占用中」判断：
   *   · 最近 60 秒内有操作（lastOpAt）→ 视为占用中，不让接管
   *   · 但**纯读操作**（截图/OCR）现在不更新 lastOpAt，
   *     所以在 vd.js 里补上读操作也要打点（见 __vdOnOp 的调用点）
   */
  const BUSY_MS = 60 * 1000;
  const now = Date.now();
  let best = null;
  let bestScore = -1;
  for (const [, s] of screens) {
    if (!s) continue;
    if (!s.displayId) continue;
    const lastOp = Number(s.lastOpAt || 0);
    const busy = lastOp > 0 && (now - lastOp) < BUSY_MS;
    if (busy) continue;                      // 有人在用，不抢
    const score = lastOp || Number(s.createdAt || 0) || 0;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  if (best) {
    /* 记下来，后续同一 clientId 就稳定用这块 */
    clientScreens.set(cid, best.screenId);
    return best;
  }

  /* 所有屏都在忙（或没有屏）：返回 null，让调用方自己决定
   * （建新屏 or 等）。**不抢**。 */
  return null;
}


const BASE_DPI = 320;

/* **接住 vd 的操作通知，更新 lastOpAt**（2026-11-30）。
 *
 * vd.js 是底层，不能反过来 import pool（循环依赖），
 * 所以用全局钩子的方式：vd 每次 input 都调它，
 * 我们按 displayId 找回是哪块屏、更新最后操作时间。
 *
 * 这是「别的 AI 知道刚才有人在操作」的数据来源。
 */
globalThis.__vdOnOp = ({ displayId } = {}) => {
  if (!displayId) return;
  for (const [, s] of screens) {
    if (String(s.displayId) === String(displayId)) {
      s.lastOpAt = Date.now();
      return;
    }
  }
};

/**
 * 建一块新屏。
 *
 * @param {object} [o]
 * @param {number} [o.width]  省略则按物理屏比例
 * @param {number} [o.height]
 * @param {string} [o.orientation] 'portrait' | 'landscape'
 * @param {boolean} [o.hwc]
 * @returns {Promise<{ok:boolean, screenId?:string, displayId?:number, dpi?:number, hint?:string}>}
 */
export async function create(o = {}) {
  // 切换到一个全新的空上下文来建屏，建完再把它存进池
  /* **身份要先定，再 setActive**（2026-12-04）：setActive 会按 ctx 的 key 从状态文件
   * 读回状态；先切过去、后设 screenId 的话，新屏会误读 'default' 槽位
   *（那是独立屏的 displayId），直接继承别人的屏。 */
  const screenId = `sd-${nextId}`;
  nextId += 1;
  nextDpiOffset += 1;
  const ctx = vd.newContext();
  ctx.screenId = screenId;
  vd.setActive(ctx);

  const dpi = BASE_DPI + nextDpiOffset;
  const r = await vd.start({
    width: Number(o.width) || 0,
    height: Number(o.height) || 0,
    dpi,
    systemDecorations: false,
    orientation: o.orientation,
    hwc: o.hwc || 'auto',
  });

  if (!r.ok) {
    return { ok: false, hint: r.hint || '建屏失败' };
  }

  // 建屏过程中 dpi 可能被系统重算，以实际生效的为准

  screens.set(screenId, {
    screenId,
    ctx,
    dpi,
    displayId: r.displayId,
    sfId: r.sfId,
    createdAt: Date.now(),
    /* **谁建的、最后谁动过**（2026-11-30 多 AI 隔离）。
     *
     * 用户的场景：「不同 AI 对话互相要知道有 AI 现在或刚才在操作虚拟屏」。
     * 没这个信息，B 看到闲置的屏只会当僵尸。
     *
     * owner 来自 MCP server 的 UUID（daemon 注入 args.__clientId）。
     */
    owner: String(o.owner || o.__clientId || 'unknown').slice(0, 24),
    lastOpAt: Date.now(),
  });
  savePool();   // 池的身份要能跨进程重启（原来这函数没人调）

  return { ok: true, screenId, displayId: r.displayId, dpi, requestedDpi: dpi };
}

/**
 * 切换当前活动屏。之后所有 vd.* 调用都作用在它上面。
 * @returns {{ok:boolean, hint?:string, displayId?:number}}
 */
export function use(a) {
  const screenId = (typeof a === "string") ? a : String(a?.screenId || a?.screen || "").trim();
  const s = screens.get(screenId);
  if (!s) {
    return {
      ok: false,
      hint: `没有这块屏「${screenId}」。现有的：${[...screens.keys()].join(', ') || '（空，先建一块）'}`,
    };
  }
  vd.setActive(s.ctx);
  /* **记住这个客户端用的是哪块**（多 AI 隔离） */
  /* **记住这个客户端用的是哪块**（2026-11-30 多 AI 隔离）。
   * 从 a 里取 clientId（daemon 注入的 args.__clientId）。
   * 下次这个客户端发请求时，daemon 会先切回这块屏。
   */
  if (typeof a === 'object' && a && a.__clientId) {
    clientScreens.set(String(a.__clientId), screenId);
  }
  return { ok: true, displayId: s.displayId };
}

/**
 * 销毁一块屏。
 *
 * 注意：**必须先把活动上下文切到它**，因为 vd.stop() 操作的是当前 state。
 */
/** **destroy / use 也从工具层调，签名要接受对象**（2026-11-30）。 */
export async function destroy(a = {}, oo = {}) {
  const screenId = (typeof a === "string") ? a : String(a.screenId || a.screen || "").trim();
  const o = (typeof a === "string") ? oo : a;
  const s = screens.get(screenId);
  if (!s) return { ok: false, hint: `没有这块屏「${screenId}」` };

  /*
   * **先关这块屏自己的浮窗和推流。**
   *
   * 2026-11-22 实机：destroy 只 stop 掉 display，浮窗还开着，
   * 一直去连一个没人监听的端口 —— 多建几块屏再关就攒一堆僵尸窗口。
   * 只关这一块的（按 displayId 查端口），不要全关。
   */
  const dispId = s.ctx?.displayId;
  let p = 0;
  try {
    const T = await import('./tools.js');
    p = dispId != null ? (T.screenPorts?.get?.(Number(dispId)) || 0) : 0;
    try { await T.overlayStop(p || undefined, 'pool-destroy'); } catch { /* 窗口本来就不在 */ }
  } catch { /* tools 加载失败不阻塞销毁 */ }

  /* **停 framesrv 也要按 displayId，否则是全停。**
   * 2026-11-22 对抗审查：池里销毁一块屏时如果不指定 displayId，
   * 会把其它池屏的推流一起停掉。 */
  try {
    const fsrv = await import('./framesrv.js');
    await fsrv.stop(dispId != null ? Number(dispId) : undefined);
  } catch { /* 推流本来就没起 */ }

  vd.setActive(s.ctx);
  try {
    await vd.stop({ forceStopApps: o.forceStopApps === true });
  } catch { /* 尽力而为 */ }
  screens.delete(screenId);
  savePool();   // 池的身份要能跨进程重启（原来这函数没人调）
  try {
    if (dispId != null) {
      const stream = await import('./stream.js');
      const fr = await stream.forgetDisplay(Number(dispId), p);
      if (fr?.remaining === 0) {
        await stream.stop().catch(() => {});
        await stream.forgetDisplay(null, 0).catch(() => {});
      }
    }
  } catch { /* stream 状态清理失败不影响销毁 */ }

  // 活动上下文被销毁了，切到剩下的任意一块（或重置）
  const rest = [...screens.values()];
  vd.setActive(rest.length ? rest[0].ctx : vd.newContext());

  return { ok: true, screenId, remaining: screens.size };
}

/**
 * 列出池里所有屏，并**对账**：系统里还在不在。
 *
 * 为什么要对账：DisplayHost 是 uid 2000 普通进程，oom_adj 不占优，
 * 可能被 LMK 杀掉，屏跟着消失，而我们的账本还以为它在。
 */
export async function list() {
  const out = [];
  /* **查完必须还原活动屏。**
   *
   * 2026-11-23 审查抓到：list() 逐块 setActive() 去查状态，查完不还原 ——
   * 于是调一次 screen_pool（只读工具）就把活动屏切到列表最后一块，
   * 之后 vdisplay_launch / input / shot 全作用在错的屏上，且没有任何提示。
   */
  const prevActive = vd.getActive ? vd.getActive() : null;
  try {
  for (const [id, s] of screens) {
    let alive = false;
    let actualDpi = null;
    try {
      // 切到它再查，vd.status() 看的是当前 state
      vd.setActive(s.ctx);
      const st = await vd.status();
      alive = st.running === true;
      actualDpi = st.dpi ?? null;
    } catch { /* 查不到就当死了 */ }
    out.push({
      screenId: id,
      displayId: s.displayId,
      dpi: actualDpi ?? s.dpi,
      dpiCanary: s.dpi,
      alive,
      ageSec: Math.round((Date.now() - s.createdAt) / 1000),
      /* **谁在用、多久没动了** —— 「互相知道」的关键 */
      owner: s.owner || null,
      lastOpAt: s.lastOpAt || s.createdAt,
      idleSec: Math.round((Date.now() - (s.lastOpAt || s.createdAt)) / 1000),
    });
  }
  } finally {
    // 还原原活动屏（setActive 传 null 表示不切）
    try { if (prevActive) vd.setActive(prevActive); } catch { /* ignore */ }
  }
  return { ok: true, count: out.length, screens: out };
}

/**
 * 按 dpi 找回 screenId。
 *
 * 这是金丝雀方案的核心：拿到一块屏的 dpi，就能知道它是池里的哪一个。
 * 用于「重启 daemon 后认领已有的屏」这种场景。
 */
export function findByDpi(dpi) {
  for (const [id, s] of screens) {
    if (s.dpi === dpi) return id;
  }
  return null;
}

/** 池的概况（给 screen_pool 工具用） */
export function info() {
  const active = vd.getActive();
  let activeId = null;
  for (const [id, s] of screens) {
    if (s.ctx === active) { activeId = id; break; }
  }
  return {
    count: screens.size,
    active: activeId,
      screens: [...screens.entries()].map(([id, s]) => {
        /* **判定这块屏是「有人在用」还是「僵尸」**（2026-11-30）。
         *
         * 用户需求：「不同 AI 对话互相要知道有 AI 现在或刚才在操作虚拟屏，
         * 并不是僵尸屏不需要清理，但如果是僵尸屏太久没动也可以选择清理或接管」。
         *
         * 三个状态：
         *   active —— 60 秒内有人操作过，**绝对不能动**
         *   idle   —— 60 秒到 10 分钟，可以用但应先问
         *   stale  —— 超过 10 分钟，可以清理或接管
         *
         * 阈值依据：L3 风控一次操作最长等 9 秒，60 秒够覆盖；
         * 10 分钟和 daemon 的空闲退出阈值一致。
         */
        const _idle = Math.round((Date.now() - (s.lastOpAt || s.createdAt)) / 1000);
        const st = _idle < 60 ? 'active' : (_idle < 600 ? 'idle' : 'stale');
        return {
          screenId: id,
          displayId: s.displayId,
          dpi: s.dpi,
          owner: s.owner || null,
          idleSec: _idle,
          state: st,
        };
      }),
  };
}

/**
 * **接管一块屏**（2026-11-30 加）。
 *
 * 用户的场景：「如果是僵尸屏太久没动也可以选择清理或者接管」。
 *
 * 规则：
 *   · `active`（60 秒内动过）→ 拒绝，除非显式 `force: true`
 *   · `idle`（1-10 分钟）→ 允许，但要 `force: true`（等于确认「我知道它在被用」）
 *   · `stale`（超过 10 分钟）→ 直接允许
 *
 * **为什么 active 默认拒绝**：别的 AI 可能正在操作，
 * 你抢过来会让它的点击落到你的屏上 —— 这正是要避免的。
 *
 * @param {string} screenId
 * @param {object} [o]
 * @param {string} [o.owner]  新主人（来自 __clientId）
 * @param {boolean} [o.force] 跳过 active 检查
 */
export function claim(a = {}) {
  const screenId = String(a.screenId || a.screen || "").trim();
  const o = a;
  const s = screens.get(screenId);
  if (!s) {
    return { ok: false, hint: `没有这块屏「${screenId}」。现有的：${[...screens.keys()].join(', ') || '（空）'}` };
  }

  const idle = Math.round((Date.now() - (s.lastOpAt || s.createdAt)) / 1000);
  const st = idle < 60 ? 'active' : (idle < 600 ? 'idle' : 'stale');
  const prevOwner = s.owner || 'unknown';

  if (st === 'active' && o.force !== true) {
    return {
      ok: false,
      state: st,
      idleSec: idle,
      owner: prevOwner,
      hint: `${screenId} 正在被 ${prevOwner} 使用（${idle} 秒前还在操作）。`
        + '\n如果确定要接管，传 force:true。但**先确认对方不是在跑任务** —— '
        + '你抢过来会让它的操作落到你的屏上。',
    };
  }
  if (st === 'idle' && o.force !== true) {
    return {
      ok: false,
      state: st,
      idleSec: idle,
      owner: prevOwner,
      hint: `${screenId} 属于 ${prevOwner}，已经 ${idle} 秒没动了（可能是暂时离开）。`
        + '\n要接管就传 force:true；要清理就用 screen_close。',
    };
  }

  s.owner = String(o.owner || o.__clientId || 'unknown').slice(0, 24);
  s.lastOpAt = Date.now();
  return {
    ok: true,
    screenId,
    displayId: s.displayId,
    prevOwner,
    state: st,
    idleSec: idle,
    hint: `已接管 ${screenId}（原主人 ${prevOwner}，闲置 ${idle} 秒）`,
  };
}

/**
 * **主动释放一块屏**（2026-11-30 加）。
 *
 * 让别的 AI 知道「我用完了」。
 * 不销毁 —— 销毁用 `destroy`。
 */
export function release(a = {}) {
  const screenId = String(a.screenId || a.screen || "").trim();
  const o = a;
  const s = screens.get(screenId);
  if (!s) return { ok: false, hint: `没有这块屏「${screenId}」` };
  const prev = s.owner;
  s.owner = null;
  /* **时间往前拨，让它立刻可被接管。** */
  s.lastOpAt = Date.now() - 601 * 1000;
  return { ok: true, screenId, prevOwner: prev, hint: `已释放 ${screenId}（现在可被任何人接管）` };
}


/** 销毁全部（daemon 退出时用） */
export async function destroyAll() {
  const ids = [...screens.keys()];
  for (const id of ids) {
    try { await destroy(id); } catch { /* 尽力而为 */ }
  }
  return { ok: true, destroyed: ids.length };
}
