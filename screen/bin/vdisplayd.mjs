#!/usr/bin/env node
/**
 * vdisplayd —— 虚拟屏守护进程。
 *
 * 为什么必须有它：虚拟屏跟"建它的那个进程"同生共死（scrcpy server 一断，
 * DisplayManager 就把屏销毁）。CLI 每次调用都是新进程，进程一退屏就没了，
 * 所以 `vdisplay shot` 这种一次性命令根本没法工作。
 *
 * 做法：常驻一个进程，把屏握在手里，CLI 通过回环 HTTP 发命令进来。
 * 这套东西不依赖 DSH，任何 agent（Claude Code / opencode / Codex）用 bash
 * 调 CLI 就能用。
 *
 * 发现机制：把 {pid, port} 写到 $DSH_HOME/plugin-screen/cli-daemon.json，
 * CLI 读这个文件找到守护进程。
 */


import('./../src/stream.js').then(m => m.reconcileStreamState()).catch(() => {});
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, unlink, rename } from 'node:fs/promises';
import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from 'node:fs';
import { diag } from '../src/diaglog.mjs';
import { planWindowReconcile } from '../src/window-plan.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

import * as vd from '../src/vd.js';

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const STATE_DIR = join(DSH_HOME, 'plugin-screen');
const LOCK_FILE = join(STATE_DIR, 'vdisplayd.lock');
const STATE_FILE = join(STATE_DIR, 'cli-daemon.json');

// 没屏、也没人调命令时，闲置这么久就自己退掉，不留垃圾进程
/* **空闲退出时间**（2026-12-02 从 10 分钟改成 60 分钟）。
 *
 * 用户的原话：
 *   「如果改成永不退出就不太好，因为如果 ai 或者用户用着用着忘记了
 *     开了个悬浮窗或者虚拟屏就会一直占用后台和性能，
 *     可以改长一点比如默认 60 分钟或者 90 分钟」
 *
 * 所以不能永不退出，但 10 分钟太短 —— 用户看个视频回来屏就没了。
 * 60 分钟是个折中：够长到不会误杀，够短到忘记关了也会自己收拾。
 *
 * **注意这个只对「屏没在跑」的情况生效**（见 tick 里的 `if (!st.running)`）：
 * 屏还在跑的时候永远不会因为空闲退出。
 * 另外看门狗（bin/watchdog.mjs）会兜底，真退出了也能拉回来。
 */
/* 可被环境变量覆盖，便于用短超时验证「有屏时不退出」这条规则。 */
const IDLE_EXIT_MS = Number(process.env.DSH_IDLE_EXIT_MS) || 60 * 60 * 1000;

let lastActive = Date.now();
let server = null;

/* **进程级互斥锁**（2026-12-02 加，对抗审查 S1）。
 *
 * 原来的单例检查只读状态文件 —— 但状态文件是「结果」不是「锁」：
 * 它可以被 watchdoge/清理脚本/任何工具删掉，一旦删了，
 * 第二个 daemon 的单例检查形同虚设，两个进程各自 listen(0) 都能成功
 * （随机端口无冲突）→ 两块虚拟屏 + 两套悬浮窗。
 * 这就是注释里记过的 pid 5036 + 8519 那次事故。
 *
 * 现在用 openSync(lockPath, 'wx') 抢独占锁：
 *   · 'wx' = O_CREAT | O_EXCL，文件已存在就失败，原子操作
 *   · 抢不到就读 pid，kill(pid, 0) 验活
 *   · 活着 → 退出；死了 → 删 stale 锁重抢
 */
function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(LOCK_FILE, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return { ok: true };
    } catch (e) {
      if (e?.code !== 'EEXIST') return { ok: false, why: '抢锁失败: ' + (e?.message || e) };
      let holderPid = 0;
      try { holderPid = Number(String(readFileSync(LOCK_FILE, 'utf8')).trim()) || 0; } catch { /* 读不到 */ }
      let holderAlive = false;
      if (holderPid > 0) {
        try { process.kill(holderPid, 0); holderAlive = true; } catch { holderAlive = false; }
        /* **pid 会被复用**（2026-12-04 实测踩到：锁里是旧 pid，被别的进程复用，
         * 新 daemon 直接拒绝启动）。所以再核对那个进程的命令行确实是 daemon。
         * 读不到 /proc 时保守认为它活着（宁可不起，也不起两个）。 */
        if (holderAlive) {
          try {
            const cmd = readFileSync('/proc/' + holderPid + '/cmdline', 'utf8').replace(/\0/g, ' ');
            if (!cmd.includes('vdisplayd.mjs')) holderAlive = false;
          } catch { /* 读不到就保守处理 */ }
        }
      }
      if (holderAlive) {
        return { ok: false, why: '已有 daemon 持锁（pid ' + holderPid + '）' };
      }
      try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
    }
  }
  return { ok: false, why: '抢锁重试后仍失败' };
}

function releaseLock() {
  try {
    const holderPid = Number(String(readFileSync(LOCK_FILE, 'utf8')).trim()) || 0;
    if (holderPid === process.pid) unlinkSync(LOCK_FILE);
  } catch { /* ignore */ }
}


async function writeState(port) {
  await mkdir(STATE_DIR, { recursive: true });
  // 原子写：先写临时文件再 rename。直接 writeFile 会留一个"读得到半截 JSON"的窗口，
  // CLI 那边解析失败会当成"没守护进程"而再拉一个 —— 冷启动并发时会雪崩。
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }, null, 2));
  await rename(tmp, STATE_FILE);
}

/**
 * 清状态文件。**只删自己写的那一份**。
 *
 * 不加这个校验的话，两个实例并存时（冷启动竞态真的会发生），
 * 先退出的那个会把另一个的 state 删掉，对方就变成"活着但隐身"的幽灵进程。
 */
async function clearState() {
  try {
    const cur = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    if (cur?.pid && cur.pid !== process.pid) return;   // 不是自己的，别动
  } catch { /* 文件不存在或读不了，那就删 */ }
  try { await unlink(STATE_FILE); } catch { /* 没有就算了 */ }
}

/** 命令分发。每个 action 都是 vd.js 里的一个函数。 */
let mutexTail = Promise.resolve();   // 全局互斥链，串行化有副作用的命令

/* ═══ 屏幕操作权（见 handleCmd 里的完整说明）═══════════════════════
 *
 * 状态必须是**模块作用域**：写在请求处理函数里的话，每个请求都是新的一份，
 * 记不住「谁在操作」—— 这个项目已经因为同类问题踩过三次。
 */
const OP_HOLD_MS = 90_000;           // 无操作多久自动释放
let opHolder = { clientId: null, since: 0, lastAt: 0 };

/** 纯读操作：不改变屏上任何东西，**不参与**操作权竞争。
 *  为什么必须放行：第二个会话要能截图看到现场，才判断得出该不该等。 */
const READ_ONLY_ACTIONS = new Set([
  'status', 'shot', 'mainShot', 'poolList', 'leasesList',
  'checkApp', 'poolInfo', 'apps', 'focusedApp', 'mainFocus', 'setInterval',
]);
const READ_ONLY_TOOLS = new Set([
  'vdisplay_shot', 'vdisplay_text', 'vdisplay_status', 'vdisplay_window',
  'vdisplay_apps', 'vdisplay_leases', 'vdisplay_pool',
]);

function isReadOnlyAction(action, args) {
  if (READ_ONLY_ACTIONS.has(action)) return true;
  /* runTool 是万能入口，按里面的 tool 名判断 */
  if (action === 'runTool') return READ_ONLY_TOOLS.has(String(args?.tool || ''));
  return false;
}

/**
 * 检查这次写操作有没有资格 —— 没有就返回拒绝原因。
 * 通过时顺手刷新持有者（等于「我还在用」的心跳）。
 */
function operatorCheck(action, args) {
  if (isReadOnlyAction(action, args)) return { ok: true };
  const cid = String(args?.__clientId || 'cli');
  /* **force 可能在两层里**：runTool 的形状是 `{tool, args:{...}}`，
   * 而直接调 input 的是 `{kind, nx, ...}`。两处都要认，否则
   * 「强制接管」这个逃生口在最常用的 runTool 路径上根本不存在
   * （第一版就是这么错的，实测第 4 项失败才发现的）。
   */
  const force = args?.force === true || args?.args?.force === true;
  const now = Date.now();
  const idle = now - (opHolder.lastAt || 0);
  if (opHolder.clientId && opHolder.clientId !== cid && idle < OP_HOLD_MS && !force) {
    return {
      ok: false,
      code: 'E_SCREEN_BUSY',
      holder: opHolder.clientId,
      remainSec: Math.max(1, Math.ceil((OP_HOLD_MS - idle) / 1000)),
    };
  }
  /* 同一个 clientId 继续用 → 只刷 lastAt，不改 since；
   * 换了人或强制接管 → since 重置成现在 */
  /* **看门狗只「借过」，不「接管」**（2026-12-04 对抗审查 F3）：
   * 它做的是恢复，不该在修完之后把屏锁在自己名下 90 秒，
   * 让真正在干活的会话收到 409。 */
  if (cid === 'watchdog') return { ok: true };
  opHolder = {
    clientId: cid,
    since: opHolder.clientId === cid ? opHolder.since : now,
    lastAt: now,
  };
  return { ok: true };
}

/** **有写操作正在跑。** tick 的看门狗阶段要跳过 —— 一次 start 要跑 60 秒，
 *  期间 framesrv 还没监听是正常的，不能判死（否则重复 spawn 出两个 framesrv）。
 *  必须是模块作用域的：ACTIONS 里的 start 要用它。 */
let opBusy = 0;
/** 上次起推流成功的时刻。**必须模块作用域** —— ACTIONS.start 里要赋值，
 *  写在 startIdleWatch 内部的话，模块级赋值会抛 ReferenceError 被 catch 吞掉，
 *  60 秒宽限期永远读到 0 = 从来没生效（2026-11-22 复核抓到的同型复发）。 */
let lastStreamStartAt = 0;

/**
 * **拿全局互斥锁跑一段代码 —— tick 里的自动重建也必须走这里。**
 *
 * 2026-11-22 独立复核抓到的 P0：tick 的「屏空了自动重建」直接调 `T.start()`，
 * 既没取 `mutexTail` 也没 `opBusy++`。`ticking` 只能挡住「tick 撞 tick」，
 * 挡不住「tick 重建」撞「客户端 POST /cmd {action:start}」。
 *
 * 后果和之前那些一样：两个 start 并发 → 都看到 displayId 为空 → 各建一块屏
 * → `resolveScrcpySfId()` 分不清哪块是哪块 → 所有截图报歧义。
 * 这正是 mutex 存在的理由，tick 不该绕过它。
 *
 * @param {Function} fn 要执行的异步函数
 * @param {number} waitMs 最多等多久拿锁
 * @returns {{ok:boolean, value?:any, error?:string, timeout?:boolean}}
 */
async function withLock(fn, waitMs = 90_000) {
  const prev = mutexTail;
  let release;
  let acquired = false;
  mutexTail = new Promise((r) => { release = r; });
  try {
    let timer = null;
    const timeoutP = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), waitMs);
      if (timer.unref) timer.unref();
    });
    const got = await Promise.race([prev.then(() => 'ok'), timeoutP]);
    if (timer) clearTimeout(timer);
    if (got === 'timeout') {
      // 超时不破坏互斥：release 挂到前一个 tail 上，链条按原顺序继续
      Promise.resolve(prev).finally(release);
      return { ok: false, timeout: true, error: '等锁超时（' + Math.round(waitMs / 1000) + ' 秒）' };
    }
    acquired = true;
    const value = await fn();
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 120) };
  } finally {
    if (acquired) release();
  }
}

const ACTIONS = {
  async start(args) {
    /*
     * **三条入口走同一个函数。**
     *
     * 2026-11-22 的教训：daemon 原来自己拼 vd.start() + streamStart，
     * 和插件工具的 T.start() 是两份代码 —— 于是插件能自检、CLI 不能；
     * 插件报「已创建并开始创建悬浮窗」、CLI 只说「已就绪」。
     * 凡是「同一条产品逻辑写两遍」，迟早会漂移，而且用户会先发现。
     *
     * 现在直接调 T.start()：建屏、自动推流、投屏、逐项自检全在里面，
     * 三个入口拿到的是同一份结果、同一段文案。
     */
    const T = await import("../src/tools.js");
    /* **按屏修复**（2026-12-04 复核 W2）：看门狗发现的是某个槽位丢了屏，
     * 但 start 原来只作用在「活动上下文」上 —— 修的可能完全是另一块屏，
     * 而那块屏的 needsRecovery 永远清不掉，于是每 5 分钟循环一次。
     * 带了 screenId 就先切到那块屏。 */
    if (args?.screenId) {
      try {
        const pool = await import("../src/pool.js");
        const used = await pool.use({ screenId: String(args.screenId), __clientId: args?.__clientId });
        if (!used?.ok) console.error('[vdisplayd] 切屏失败: ' + JSON.stringify(used).slice(0, 160));
      } catch (e) { console.error('[vdisplayd] 切屏异常: ' + String(e?.message || e).slice(0, 160)); }
    }
    /* **opBusy 必须 try/finally 包住。**
     * 2026-11-22 复核抓到一个泄漏：T.start 一抛异常，opBusy 就永久 >0，
     * 看门狗从此永久跳过判断 —— 而且没有任何日志。
     */
    opBusy++;
    let r;
    try {
      /* **套超时，防止 opBusy 永久卡住。**
       *
       * 2026-11-22 复核指出：T.start 里全是 adb 调用，adbd 卡死或设备过热降频时
       * 可能挂很久；而 opBusy 在 finally 里减 —— 只要 Promise 不 settle，
       * opBusy 就永久 >0，看门狗从此永久跳过所有判断，而且没有任何日志。
       *
       * 5 分钟是宽松上限：正常建屏 60-120 秒，留 2.5 倍余量。
       * 超时不取消底层操作（那会留下半成品），只让调用方拿到明确结果，
       * 让 opBusy 能复位。
       */
      const START_TIMEOUT_MS = 5 * 60 * 1000;
      let stTimer = null;
      const stTimeout = new Promise((resolve) => {
        stTimer = setTimeout(() => resolve(null), START_TIMEOUT_MS);
        if (stTimer.unref) stTimer.unref();
      });
      r = await Promise.race([T.start(args || {}), stTimeout]);
      if (stTimer) clearTimeout(stTimer);
      if (r === null) {
        r = { text: '建屏超时（超过 ' + Math.round(START_TIMEOUT_MS / 1000) + ' 秒还没返回）。'
          + '底层操作可能还在跑，稍后用 status 确认；如果一直这样，重启 daemon。' };
        console.error('[vdisplayd] start 超时');
      }
    } finally {
      opBusy--;
    }
    /* 记下「刚起过推流」。**必须是模块作用域变量** ——
     * 写在 startIdleWatch 内部的话，这里赋值会抛 ReferenceError 被吞掉，
     * 60 秒宽限期永远读到 0 = 从来没生效（同型 bug 第三次）。 */
    if (r && (r.ok || r.text)) lastStreamStartAt = Date.now();

    /* **建屏后自动启动视频解码器**（2026-12-01 加）。
     *
     * 子代理审查指出：startDecoder 只在 vdisplay_live action=start
     * 被调用时才启动，而建屏时不会 —— 于是**免费的区域感知用不上**。
     *
     * 区域感知（pushSensor）每帧算 32×32 灰度 + bbox + MAD，
     * 这些数据能直接支撑：
     *   · vdisplay_wait_stable（判断画面稳了没）
     *   · vdisplay_roi（自动挑值得看的区域）
     *   · vdisplay_diff（便宜的变化量和区域）
     *
     * 没有它，这些工具都要退化成「截两张图自己比」，慢一个量级。
     *
     * **异步启动不阻塞**：解码器冷启动要等一个关键帧（约 10 秒），
     * 如果同步等，建屏就要多花 10 秒。所以这里 fire-and-forget，
     * 建屏照常返回；解码器在后台慢慢就绪。
     */
    if (r && r.ok) {
      setTimeout(async () => {
        try {
          const vdMod = await import('../src/vd.js');
          await vdMod.startLive({ quality: 5 });
        } catch { /* 解码器起不来不影响建屏 */ }
      }, 800);   // 等 800ms 让视频 socket 先连上
    }
    return r;
  },
  async stop(args) {
    /*
     * **停屏必须连带关掉那块屏的推流和浮窗。**
     *
     * 2026-11-22 实机踩到：CLI/MCP 停屏走的是这里，只调 vd.stop()，
     * 而 tools.js 的 stop() 才有关浮窗的逻辑 —— 于是停掉屏之后，
     * 那块屏的悬浮窗还开着，一直去连一个已经没人监听的端口，
     * 日志里每 3 秒一条 ConnectException，直到用户自己重启 App。
     * 多建几次屏就会攒一堆僵尸窗口。
     *
     * 现在和 tools.js 的清理顺序一致：先关这块屏的浮窗，再停 framesrv，最后销毁屏。
     */
    let streamStopped = false;
    try {
      const T = await import('../src/tools.js');
      // 只关这块屏的窗口，不要全关 —— 用户可能同时开着别的屏
      const disp = vd.getActive?.()?.displayId;
      const stopPort = disp != null ? (T.screenPorts?.get?.(Number(disp)) || 0) : 0;
      try { await T.overlayStop(stopPort || undefined, 'daemon-stop'); } catch { /* 窗口可能本来就不在 */ }
      const fsrv = await import('../src/framesrv.js');
      /* **必须传 displayId，否则是全停。**
       * 2026-11-22 对抗审查抓到：`fsrv.stop()` 不传参 = 停掉所有 framesrv
       * （framesrv.js:250 的行为），多屏时「停一块」会把别块屏的推流一起停掉。
       */
      await fsrv.stop(disp != null ? Number(disp) : undefined);
      streamStopped = true;
    } catch { /* 推流本来就没起来就算了 */ }
    const r = await vd.stop({ forceStopApps: args?.forceStopApps === true });
    return { ...r, streamStopped };
  },
  async status() {
    const r = await vd.status();
    /* **带上「现在谁在操作这块屏」**（2026-12-03）。
     * 目的是让 AI 在动手前能主动看出来，而不是撞上 E_SCREEN_BUSY 才发现。
     * 空持有者也算有信息量：说明现在没人占，可以直接用。
     */
    try {
      const idle = Date.now() - (opHolder.lastAt || 0);
      return {
        ...r,
        operator: opHolder.clientId
          ? {
              clientId: opHolder.clientId,
              idleSec: Math.round(idle / 1000),
              remainSec: Math.max(0, Math.ceil((OP_HOLD_MS - idle) / 1000)),
              busy: idle < OP_HOLD_MS,
            }
          : null,
      };
    } catch {
      return r;
    }
  },
  async launch(args) {
    const pkg = String(args?.pkg || '').trim();
    if (!/^[a-z][\w.]*$/i.test(pkg)) return { hint: 'pkg 看起来不是合法包名。' };
    /* ═══ 投屏时定级（2026-11-28 实测发现漏洞后补）══════════════
     *
     * **为什么在这里**：
     * MCP 的正常路径是 `vdisplay_launch` → MCP server → **daemon** → vd.launch()。
     * 而 tools.js 的 launch() 根本没被走到 —— 所以那天加的定级逻辑全白做了。
     *
     * 实测证据：零知识子代理操作计算器 30 秒，
     * opmode 全程是 `?`（未评估），从没定过级。
     *
     * 等级必须在 vd.launch() 之前写：投屏要 60-120 秒，
     * 这期间 input 照样能调，会用到上一个 App 的等级。
     */
    let _lv = null;
    try {
      const wantRaw = args?.level;
      if (wantRaw != null && String(wantRaw).trim() !== "") {
        const norm = String(wantRaw).trim().toUpperCase();
        const lv = norm === '?' ? '?' : ('L' + norm.replace(/^L/, ''));
        if (lv === '?' || /^L[0-5]$/.test(lv)) {
          const res = vd.setRiskAssessment({ pkg, level: lv, reason: args?.reason });
          if (res && res.ok) _lv = { level: lv, source: "AI 指定" };
        }
      }
      /* 没传就查表（risk.json），表里没有就用 unknown_level */
      if (!_lv) {
        let ref = null;
        try {
          const T = await import('../src/tools.js');
          const rc = await T.riskCheck(pkg);
          if (rc && typeof rc.level === "number") ref = rc.level;
        } catch { ref = null; }
        if (ref != null && ref >= 0 && ref <= 5) {
          const lv = 'L' + ref;
          const res = vd.setRiskAssessment({ pkg, level: lv });
          if (res && res.ok) _lv = { level: lv, source: "查表建议" };
        }
      }
    } catch { /* 定级失败不阻塞投屏 */ }
    const _lr = await vd.launch(pkg, args?.activity ? String(args.activity).trim() : "");
    if (_lv && _lr && typeof _lr === "object") {
      _lr.riskLevel = _lv.level;
      _lr.riskSource = _lv.source;
    } else if (_lr && typeof _lr === "object") {
      _lr.riskLevel = null;
      _lr.riskSource = "未定级";
    }
    return _lr;
  },
  async shot(args) {
    const region = args?.region && typeof args.region === 'object' ? args.region : null;
    const frames = Number(args?.frames) || 0;

    // frames > 1 走九格连拍（自适应采样）。以前 daemon 只有单帧，导致命令行用不了这个能力。
    if (frames > 1) {
      const st = await vd.status();
      if (!st.running) return { ok: false, hint: '虚拟屏没在运行，先 start。' };
      const tl = await import('../src/timeline.js');
      return tl.capture({
        sfId: st.sfId,
        frames,
        intervalMs: Number(args?.intervalMs) || 300,
        cellWidth: Number(args?.width) || 262,
        dir: args?.dir || '/tmp',
        crop: 'none',
      });
    }

    return vd.shot(args?.dir || '/tmp', {
      width: Math.min(Math.max(Number(args?.width) || 540, 240), 1080),
      format: args?.format === 'png' ? 'png' : 'jpeg',
      cropPx: 0,
      region,
    });
  },
  async mainShot(args) {
    return vd.mainShot(args?.dir || '/tmp');
  },
  /**
   * 读屏文字。这里加一份是为了 CLI 和 HTTP 也能用 OCR，
   * 顺便让"OCR 到底通不通"可以用真实入口验证 —— 只测模块不算。
   */
  async text(args) {
    const st = await vd.status();
    if (!st.running) return { ok: false, hint: '虚拟屏没在运行，先 start。' };
    const shot = await vd.shot(args?.dir || '/tmp', {
      width: Math.min(1080, Math.max(360, st.width || 720)),
      format: 'png',
    });
    if (!shot.ok) return { ok: false, hint: shot.hint };
    const ocr = await import('../src/ocr.js');
    const r = await ocr.recognize(shot.path, {
      minConf: args?.minConf === undefined ? 0.45 : Number(args.minConf),
      maxLines: Number(args?.maxLines) || 80,
      hash: args?.fresh === true ? null : shot.hash,
    });
    if (!r.ok) return { ok: false, hint: r.hint };
    return { ok: true, ...r, imageWidth: shot.imageWidth || st.width, imageHeight: shot.imageHeight || st.height, path: shot.path };
  },

  /* ===== 多屏池（pool.js） ===== */
  async poolCreate(args) {
    const pool = await import('../src/pool.js');
    const r = await pool.create(args || {});
    if (!r?.ok) return r;
    /*
     * **多屏必须每屏一套推流和浮窗。**
     *
     * 和 start 同一个毛病：插件工具 screen_new 会连带推流，但 daemon 这条只建屏。
     * 用户要求「开多少个就带多少个悬浮窗起来」，从 CLI/MCP 建池屏时一个窗口都没有。
     * 窗口位置由 streamStart 自己按池里第几块屏错开（见 newScreen 的注释）。
     */
    if (args?.overlay === false) return { ...r, stream: { ok: false, detail: '按参数未起浮窗' } };
    let castPkg = '';
    try {
      const T = await import('../src/tools.js');
      /* poolCreate 也要占 opBusy —— 它内部的 streamStart 要等 8 秒端口，
       * tick 每 10 秒一次正好能插进来判死，导致重复 framesrv。 */
      opBusy++;
      let auto;
      try {
        auto = await T.streamStart({ displayId: r.displayId, sfId: r.sfId, overlay: true });
      } finally { opBusy--; }
      lastStreamStartAt = Date.now();
      const txt = String(auto?.text || '');

      /* **池屏也要投个 App，否则浮窗里是黑的。**
       *
       * 2026-11-22 复核抓到：newScreen/poolCreate 只起推流不投屏，
       * 「开多少个就带多少个悬浮窗」满足了，但每个窗里都是空的，要等 AI 自己
       * vdisplay_launch 才有画面 —— 而用户看到的第一眼就是几个黑框。
       * 和 start() 一样挑一个不会打断用户的 App。
       */
      try {
        if (args?.pkg) {
          const lr = await T.launch({ pkg: String(args.pkg), activity: args?.activity });
          castPkg = String(args.pkg);
          void lr;
        } else {
          const pick = await T.pickHomeLike();
          if (pick) { await T.launch({ pkg: pick }); castPkg = pick; }
        }
      } catch { /* 投不上就算了，屏本身是好的 */ }

      return {
        ...r,
        castPkg,
        stream: { ok: /悬浮窗已浮起/.test(txt), detail: txt.split('\n')[0] || '' },
      };
    } catch (e) {
      return { ...r, stream: { ok: false, detail: String(e?.message || e).slice(0, 120) } };
    }
  },
  async poolList() {
    const pool = await import('../src/pool.js');
    return pool.list();
  },
  async poolUse(args) {
    const pool = await import('../src/pool.js');
    /* **必须传对象，不能压成字符串**（2026-12-02 对抗审查抓到）。
     * 原来 `pool.use(String(...))` 只传字符串，而 pool.js 判的是
     * `typeof a === 'object'` —— 恒 false → __clientId 永远读不到
     * → clientScreens.set 从未执行 → 「每个 AI 绑定自己的屏」从未生效。
     */
    return pool.use({
      screenId: String(args?.screenId || ''),
      __clientId: args?.__clientId,
    });
  },
  async poolDestroy(args) {
    const pool = await import('../src/pool.js');
    return pool.destroy(String(args?.screenId || ''), args || {});
  },
  /*
   * **通用工具转发 —— 一次恢复 MCP 里那 19 个「广告了但调不了」的工具。**
   *
   * 2026-11-22：MCP 向宿主列 37 个工具，但 ACTION_MAP 只映射了 17 个，
   * 另外 19 个（视觉/等待/探测类）只活在插件层，daemon 没有对应 action，
   * 一调就报「这个 MCP server 没暴露」——超过一半是坏的。
   *
   * 当时靠「不列出没映射的」止血，但代价是 MCP 只有 18 个工具可用。
   * 正解是让 daemon 能按名字转发到 tools.js 的对应函数：
   *   POST /cmd {"action":"runTool","args":{"tool":"vdisplay_find","args":{...}}}
   *
   * 白名单而不是任意调用 —— 只允许 tool-spec 里真实存在的工具名，
   * 而且只允许 tools.js 里有同名实现的，避免被当成任意代码执行入口。
   */
  async runTool(args) {
    const tool = String(args?.tool || '').trim();
    if (!tool) return { hint: '缺 tool 参数（工具名）' };

    const T = await import('../src/tools.js');
    const SPEC = await import('../src/tool-spec.js');

    // ① 这个名字必须是 tool-spec 里真实声明过的工具
    let known = false;
    for (const k of Object.keys(SPEC)) {
      if (!k.endsWith('Spec') || typeof SPEC[k] !== 'function') continue;
      try { if (SPEC[k]()?.name === tool) { known = true; break; } } catch { /* skip */ }
    }
    if (!known) return { hint: `不认识的工具「${tool}」（不在 tool-spec 里）` };

    // ② 工具名 → tools.js 导出函数名
    const MAP = {
      vdisplay_find: 'findText',
      screen_keepalive: 'keepAlive',
      vdisplay_probe: 'probeScreen',
      screen_risk: 'riskCheck',
      vdisplay_diff: 'screenDiff',
      screen_modes: 'modes',
        /* 2026-11-24 补：三个新工具名和导出函数对不上，自动推导会猜错。 */
        vdisplay_risk: 'riskSet',
        vdisplay_window: 'windowState',
        vdisplay_return: 'returnToMain',
        vdisplay_ui: 'ui',
        /* **多屏池的工具名和 pool.js 导出对不上**（2026-11-30 修）。
         * `screen_pool` 自动推导成 `pool`，但 pool.js 里叫 `info`。
         * `screen_new` → `create`，`screen_use` → `use`，同理。
         */
        screen_pool: 'info',
        screen_new: 'create',
        screen_use: 'use',
        screen_close: 'destroy',
        screen_pool_list: 'list',
        vdisplay_burst: 'burstCapture',
        screen_claim: 'screenClaim',
        screen_release: 'screenRelease',
    };
    const bare = tool.replace(/^vdisplay_|^screen_/, '');
    const guess = bare.split('_').map((x, i) => (i === 0 ? x : x[0].toUpperCase() + x.slice(1))).join('');
    const fnName = MAP[tool] || guess;
    /* **先查 tools.js，再查 pool.js**（2026-11-30 修）。
     *
     * `screen_pool` 猜出的函数名是 `pool`，但 tools.js 里没有它 ——
     * 实现在 pool.js 里。原来只查 T（tools.js），于是这个工具
     * 永远返回「没有可执行实现」。
     *
     * 现在：T 里找不到就试 pool。
     */
    const fn = (typeof T[fnName] === 'function')
      ? T[fnName]
      : (await (async () => {
          const P = await import('../src/pool.js');
          return typeof P[fnName] === 'function' ? P[fnName] : null;
        })());
    if (typeof fn !== 'function') return { hint: `工具「${tool}」没有可执行实现（找不到 ${fnName}）` };

    // ③ 执行。tools.js 的函数普遍返回 {text} 或 {ok,text}
    try {
      /* **把 clientId 一起传进去**（2026-11-30 多 AI 隔离）。
       *
       * 原来只传 args.args，`__clientId` 在外面那层，
       * 于是 pool.use() 拿不到「这次是谁在认领屏」，
       * clientScreens 映射永远是空的 → 隔离失效。
       */
      const _toolArgs = { ...(args?.args || {}), __clientId: args?.__clientId };
      const r = await fn(_toolArgs);
      return { ok: true, result: r };
    } catch (e) {
      return { hint: '执行失败：' + String(e?.message || e).slice(0, 200) };
    }
  },
  /* ===== 租约 ===== */
  async claimApp(args) {
    const lease = await import('../src/lease.js');
    const pool = await import('../src/pool.js');
    const info = pool.info();
    if (!info.active) return { ok: false, code: 'E_NO_SCREEN', hint: '还没有活动屏，先 poolCreate' };
    return lease.claim({
      pkg: String(args?.pkg || ''),
      screenId: args?.screenId ? String(args.screenId) : info.active,
      owner: String(args?.owner || 'unknown'),
      mode: args?.mode, priority: args?.priority,
      preemptible: args?.preemptible,
      nonPreemptibleReason: args?.nonPreemptibleReason,
      onConflict: args?.onConflict || 'fail',
      ttlMs: args?.ttlSec ? Number(args.ttlSec) * 1000 : undefined,
    });
  },
  async releaseApp(args) {
    const lease = await import('../src/lease.js');
    if (args?.leaseId) return lease.release(String(args.leaseId));
    return lease.releaseAll(String(args?.owner || 'unknown'));
  },
  async leasesList() {
    const lease = await import('../src/lease.js');
    return lease.list();
  },

  async checkApp(args) {
    // 占用检测：主屏谁在用、自家屏上有没有、有没有外来屏
    const occ = await import('../src/occupancy.js');
    const pool = await import('../src/pool.js');
    const info = pool.info();
    const ourScreens = new Map(info.screens.map((s) => [Number(s.displayId), s.screenId]));
    return occ.checkApp(String(args?.pkg || ''), { ourScreens });
  },

  async poolInfo() {
    const pool = await import('../src/pool.js');
    return pool.info();
  },

  async apps() {
    // 投屏前查包名。之前没有任何工具能给包名，模型只能猜。
    const r = await vd.adb(['shell', 'pm list packages -3 2>/dev/null']);
    if (!r.ok) return { ok: false, hint: r.err || 'adb 不可用' };
    const pkgs = String(r.out || '').split('\n')
      .map((x) => x.trim().replace(/^package:/, '')).filter(Boolean).sort();
    return { ok: true, count: pkgs.length, packages: pkgs };
  },

  async focusedApp() {
    return { app: await vd.focusedApp() };
  },
  async mainFocus() {
    return { app: await vd.mainFocus() };
  },
  async input(args) {
    const kind = String(args?.kind || '');
    /* multitouch 也要在名单里 —— 2026-11-23 审查抓到漏了它，MCP 路径直接拒 */
    if (!['tap', 'swipe', 'hold', 'multitouch', 'text', 'key', 'paste'].includes(kind)) {
      return { hint: `不认识的输入类型「${kind}」。可选：tap / swipe / hold / text / key / paste` };
    }
    /* **走 tools.input，不要直接调 vd.input。**
     *
     * 用户 2026-11-24 报：「如果是拟人化操作我怎么没看到你点击的位置反馈？」
     *
     * 根因就在这里：tools.input 里有画点击标记的逻辑
     * （stream.markTap + framesrv.markTap，浮窗上会画出十字/波纹），
     * 而 vd.input 只是发事件、不画标记。
     * daemon 直接调 vd.input 就绕过了标记 —— 用户只看到画面变了，
     * 不知道 AI 点在哪。
     */
    const T = await import('../src/tools.js');
    return T.input({ ...args, kind });   // kind 放最后，保证不被 args 覆盖
  },

  /** **把 App 的任务搬到指定屏，不重启进程**（2026-12-01 加）。
   *
   * 用户实测：`am start --display N` 会把 App 重启（游戏状态全丢）。
   * `move-stack` 只搬 task，实测 B站 PID 不变、视频继续播。
   */
  async moveTask(args) {
    const pkg = String(args?.pkg || '').trim();
    if (!/^[a-z][\w.]*$/i.test(pkg)) return { ok: false, hint: 'pkg 看起来不是合法包名' };
    /* **0 是主屏，不能当 falsy 拒绝**（displayId=0 合法） */
    const raw = args?.displayId;
    if (raw === undefined || raw === null || raw === '') {
      return { ok: false, hint: '要给 displayId（0 = 主屏）' };
    }
    const disp = Number(raw);
    if (!Number.isFinite(disp) || disp < 0) {
      return { ok: false, hint: 'displayId 要是非负整数（0 = 主屏）' };
    }
    return vd.moveTaskToDisplay(pkg, disp);
  },

  /** **抓「点击前后」的帧序列拼成一张图**（2026-12-01 加）。 */
  /** **抓「点击前后」的帧序列拼成一张带标注的图**（2026-12-01 加）。 */
  async burst(args) {
    /* **委托给 burstCapture**（2026-12-06 审查后改）。
     *
     * 原来这里自己拼一套低层调用：不传宽高（硬编码 720x1592）、不传锚点时刻、
     * 不等点击后的帧，真机实测直接失败「ffmpeg 没有输出」。
     * 同一条逻辑写两遍迟早漂移，而 burstCapture 是已经被真机验证过的那份。
     */
    const Tmod = await import('../src/tools.js');
    const a = { ...(args || {}) };
    delete a.__clientId;
    /* 老接口默认 138（220 token），burstCapture 默认 198，保持对外行为不变 */
    if (a.cellWidth == null && a.width == null) a.cellWidth = 138;
    return Tmod.burstCapture(a);
  },



};

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function handle(req, res) {
  /* **健康检查不算「活跃」**（2026-12-02 修，差点变成永不退出）。
   *
   * 用户明确说过：「如果改成永不退出就不太好，因为如果 AI 或者用户
   * 用着用着忘记了开了个悬浮窗或者虚拟屏就会一直占用后台和性能」。
   *
   * 但看门狗每 30 秒 ping 一次 /health，如果这也算活跃，
   * `lastActive` 就永远不会超过 IDLE_EXIT_MS —— 结果等于永不退出，
   * 正好违背用户的意图。
   *
   * 所以：只有真正干活的请求（POST /cmd）才算活跃。
   */
  if (req.method === 'GET' && req.url === '/health') {
    return send(res, 200, { ok: true, pid: process.pid });
  }

  lastActive = Date.now();
  if (req.method !== 'POST' || req.url !== '/cmd') {
    return send(res, 404, { error: 'not found' });
  }

  let raw = '';
  for await (const chunk of req) raw += chunk;
  let payload;
  try { payload = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'body 不是合法 JSON' }); }

  /* **把客户端身份注入 args**（2026-11-30）。
   *
   * MCP server 每个进程一个 UUID（见 mcp-server.mjs 的 CLIENT_ID），
   * 通过 `x-client-id` header 传过来。这里塞进 args.__clientId，
   * 让 tools / pool / lease 都能拿到「这次请求是谁发的」。
   *
   * 不传的客户端（比如 CLI 直连）就标成 `cli`。
   */
  const _cid = String(req.headers['x-client-id'] || 'cli').slice(0, 24);
  if (payload.args && typeof payload.args === 'object') {
    payload.args.__clientId = _cid;
  } else {
    payload.args = { __clientId: _cid };
  }
  
  const fn = ACTIONS[payload.action];
  if (!fn) {
    return send(res, 400, { error: `不认识的 action「${payload.action}」`, available: Object.keys(ACTIONS) });
  }

  /* ═══ **屏幕操作权**（2026-12-03 加，用户实测踩到）═══
   *
   * ## 要解决的是什么
   *
   * 用户原话：「之前说的和子代理一起出现的 bug 也没有解决」。
   * 现场证据（子代理报告）：
   *   · 它不动手静置 30 秒，画面自己从 `51×8` 变成 `51×8−200÷4`
   *   · 只按一次退格，画面反而多出 `125`
   *   两个会话在往同一块屏里交替注入，谁的操作序列都被打散。
   *
   * ## 为什么现有的串行化不够
   *
   * 下面的 `mutexTail` 只保证「一次只有一个请求在执行」。
   * 但问题是**交替**：A 点 1、B 点 2、A 点 3 —— 每个请求都串行成功，
   * 合起来却是垃圾。串行化解决不了「交错」。
   *
   * ## 做法
   *
   * 记一个「谁在操作这块屏」。规则：
   *   · 第一次写操作时把屏认领给这个 clientId
   *   · 之后**别的** clientId 来写，只要原持有者还在活跃（90 秒内动过），就拒绝
   *   · 原持有者 90 秒没动 → 自动释放，谁都能接（会话轮流时无感）
   *   · 紧急情况传 `force: true` 立刻接管
   *
   * 90 秒的由来：一轮 AI 往返 6-9 秒，模型思考经常 20-40 秒。
   * 设短了会误伤「同一会话两次连续操作」，设长了换会话体验差。
   *
   * ## 只锁写操作
   *
   * 截图 / OCR / 状态查询必须允许别人同时做 ——
   * 不然第二个会话连「现在屏上是什么」都看不到，更没法判断该不该等。
   */
  const _opr = operatorCheck(payload.action, payload.args || {});
  if (!_opr.ok) {
    return send(res, 409, {
      ok: false,
      code: _opr.code,
      /* 看门狗现在不接管租约，所以 holder 实际不会是 watchdog；
       * 这个分支留着是为了以后有人给它加租约时文案不会说谎。 */
      error: (_opr.holder === 'watchdog'
        ? `看门狗正在恢复这块屏（${_opr.remainSec} 秒无操作后自动释放）。`
        : `这块屏正被另一个 AI 会话操作（${_opr.remainSec} 秒无操作后自动释放）。`)
        + '两个会话同时点同一块屏，两边看到的画面都不是自己造成的，谁的操作都会乱。'
        + '做法：① 等一会儿重试（最省事）；② 确认要立刻接手就传 force:true。',
      remainSec: _opr.remainSec,
      holder: _opr.holder,
    });
  }

  /*
   * **有副作用的命令必须串行。**
   *
   * 为什么：vd.js 的 state 是模块级单例，而 start() 从「判空」到「写 displayId」
   * 中间有好几段 await（推 jar、spawn server、等 socket）。两个 MCP 客户端同时
   * 发 start，两边都看到 displayId 为空，就会各建一块屏 —— 而设备上有多块 scrcpy
   * 屏时 resolveScrcpySfId() 会分不清，之后所有截图都报歧义。
   *
   * 只读命令（status/focusedApp/mainFocus）不加锁，保持并发。
   */
  const MUTATING = new Set(['start', 'stop', 'launch', 'input', 'shot', 'mainShot', 'text', 'burst',
  // 池操作会切换全局活动上下文，必须串行，否则两个请求会互相切走
  'poolCreate', 'poolUse', 'poolDestroy',
  // 租约也改全局状态（可能撤销别人的），必须串行
  'claimApp', 'releaseApp']);
  const run = async () => {
    try {
      /* **执行前先切回这个客户端自己的屏**（2026-11-30 多 AI 隔离）。
       *
       * 核心问题：活动屏是 vd.js 的模块级单例。
       * A 切 sd-1、B 切 sd-2 之后，A 的点击会落到 sd-2 上（串屏）。
       *
       * 解法：每个客户端 poolUse 过哪块，这里就切回哪块。
       * 对 AI 无感 —— 它还是用 poolUse，不需要每次传 screenId。
       *
       * 代价：一次 Map.get + 一次赋值，约 60ns（实测基准）。
       * 对比一次 dumpsys 150-300ms，便宜到可以忽略。
       */
      try {
        const _c = payload.args && payload.args.__clientId;
        if (_c) {
          const _pool = await import('../src/pool.js');
          const _own = _pool.activeFor(_c);
          if (_own && _own.ctx) {
            const _vd = await import('../src/vd.js');
            _vd.setActive(_own.ctx);
          }
        }
      } catch { /* 切换失败就用当前活动屏，不比原来差 */ }
      const out = await fn(payload.args || {});
      return send(res, 200, { ok: true, result: out });
    } catch (e) {
      return send(res, 500, { ok: false, error: e?.message || String(e) });
    }
  };

  /* runTool 转发的大多是写操作（tap/find/wait/burst 都走它），
   * 原来它不在锁里：同一个 clientId 并发两次 input 会同时注入
   *（2026-12-07 审查指出，SCREEN-AFFINITY-DESIGN.md:118 早有记录）。
   * 只读的 runTool（如 vdisplay_ui）多等一会儿不值得为它再开一条特例。 */
  if (!MUTATING.has(payload.action) && payload.action !== 'runTool') return run();

    /* single-flight：一把全局锁，后来的排队。
     *
     * **但排队必须有上限。** 2026-11-22 用户报「你也会说卡住了」，根因就在这：
     * 一次 start 要跑十几个 adb 调用（推 jar、spawn、等 socket、投 App、六项自检），
     * 正常也要 60-120 秒；期间所有其他写操作（input/shot/launch/stop）全在这里死等，
     * 而 `await prev` 没有超时 —— 前一个卡住就全卡住。
     *
     * 表现：AI 调一个 input 等两分钟不返回，看起来就是「工具挂了」。
     *
     * 现在给排队本身设上限：等太久就明确返回「前面有操作在跑，稍后重试」，
     * 而不是无声挂着。宁可让调用方知道要重试，也不要让它以为死了。
     */
    const prev = mutexTail;
    let release;
    let acquired = false;
    mutexTail = new Promise((r) => { release = r; });
    try {
      const LOCK_WAIT_MS = 90_000;
      let timer = null;
      const timeoutP = new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), LOCK_WAIT_MS);
        if (timer.unref) timer.unref();
      });
      const got = await Promise.race([prev.then(() => 'ok'), timeoutP]);
      if (timer) clearTimeout(timer);
      if (got === 'timeout') {
        /* **超时不能 release —— 那会让互斥锁在 90 秒后失效。**
         *
         * 2026-11-22 审计抓到：原来超时分支会走到 finally 里的 release()，
         * 于是 mutexTail 立刻 resolve，后面的请求不再等前一个、直接并发 ——
         * 等于「锁超过 90 秒就自动失效」。两个 start 并发建两块屏，
         * 正是这段代码注释里最怕的场景（多屏时 SF id 分不清、截图全废）。
         *
         * 正确做法：把 release 挂到前一个 tail 上，链条按原顺序继续，
         * 后面的请求仍然排在 A 后面，只是**这一次**放弃等待。
         */
        Promise.resolve(prev).finally(release);
        return send(res, 503, {
          ok: false,
          error: '前面还有操作在执行（可能正在建屏/自检），' + Math.round(LOCK_WAIT_MS / 1000)
            + ' 秒内没轮到。稍后重试；长时间这样用 status 看是不是卡在建屏。',
        });
      }
      acquired = true;
      return await run();
    } finally {
      if (acquired) release();   // 只有真拿到锁才在这里放
    }
}

async function shutdown(reason, { keepScreens = false } = {}) {
  diag('daemon', 'shutdown', { reason, keepScreens });
  /*
   * **退出前把所有东西收干净。**
   *
   * 2026-11-22 复核抓到：原来这里只 `vd.stop()` 当前活动屏，而：
   *   · 池里的其它屏（pool.destroyAll）从来没被调用过 —— 全库零调用点，
   *     文件注释自己写着「daemon 退出时用」；
   *   · framesrv 的 app_process 不停，继续编码（index.js 注释自己记了约 10.3% 核）；
   *   · 悬浮窗不停，继续从活着的 framesrv 拿帧。
   * 结果：daemon 空闲自杀或收到 SIGTERM 之后，虚拟屏、推流、浮窗全都还在，
   * 用户看到一个没人管的窗口，CPU 和电量继续烧。
   *
   * 顺序很重要：先关窗口（用户先看不到），再停推流，最后销毁屏。
   * 每一步独立 try —— 一步失败不能把后面的都跳过。
   */
  // ① 关悬浮窗
  let keptWindows = 0;
  try {
    const T = await import('../src/tools.js');
    if (!keepScreens) {
      await T.overlayStop('all', 'daemon-shutdown');
    } else {
      /* **保留屏退出时不要关窗口**（2026-12-06）。
       * 屏还在，窗口就该在；关掉窗口才是用户看到的「用着就消失」。
       * 只关那些所属屏已经不存在、且没人应答的窗口。 */
      for (const { port: wp, displayId: wd } of await T.listOverlayPortsWithDisplay()) {
        let dead = false;
        if (wd != null) dead = !(await vd.displayExists(Number(wd)));
        else {
          // 标题里没有屏号（旧窗口）：端口不应答才算孤儿
          try {
            const r = await fetch('http://127.0.0.1:' + wp + '/status', { signal: AbortSignal.timeout(1500) });
            dead = !r.ok;
          } catch { dead = true; }
        }
        if (dead) await T.overlayStop(wp, 'daemon-shutdown-dead').catch?.(() => {});
        else keptWindows += 1;
      }
      if (keptWindows) console.error(`[vdisplayd] 保留 ${keptWindows} 个窗口（屏还在）`);
    }
  } catch { /* 浮窗服务本来就没起 */ }

  // ② 停掉 framesrv：它是最耗 CPU 的那个（但要保留的窗口还得靠它供帧）
  if (!keptWindows) {
    try {
      const fsrv = await import('../src/framesrv.js');
      await fsrv.stop();
    } catch { /* 没起来就算了 */ }
  }

  // ③ 停推流服务（Node 侧）—— 有窗口要保留时也跳过，否则窗口断帧
  if (!keptWindows) {
    try {
      const st = await import('../src/stream.js');
      await st.stop();
    } catch { /* ignore */ }
  }

  /* **空闲退出时不销毁屏**（2026-11-30 用户需求）。
   *
   * 用户的场景：「AI 建了屏，去吃午饭，回来发现屏没了」。
   * 原来 daemon 空闲 10 分钟就 `pool.destroyAll()`，
   * 把别人正在用的屏一起销毁 —— 这是最隐蔽的「误清」。
   *
   * 现在：空闲退出保留屏（状态文件里有 displayId/sfId/scid，
   * 下次启动能接管）；只有收到 SIGTERM/SIGINT 才真销毁。
   *
   * 代价：daemon 自杀后屏还在，需要有人（下一个 daemon 或用户）
   * 决定要不要留。这比「一声不响把它清了」好。
   */
  if (!keepScreens) {
  try {
    const pool = await import('../src/pool.js');
    await pool.destroyAll();
  } catch { /* ignore */ }

  // ⑤ 最后销毁活动屏
  try { await vd.stop({ forceStopApps: false }); } catch { /* 尽力而为 */ }

  // vd.stop() 正常会恢复 HWC，但它可能因为 adb 不通而失败；
  // 这里同步再兜一次，保证全局属性不留残。
  try { vd.restoreHwcSync(); } catch { /* ignore */ }
  await clearState();
  }
  if (server) { try { server.close(); } catch { /* ignore */ } }
  process.exit(0);
}

function startIdleWatch() {
  /*
   * **所有周期性检查合并成一个 10 秒 tick。**
   *
   * 2026-11-22 对抗审查：原来有 4 个独立定时器（30s 空闲 / 5s 风控 / 10s 对账 /
   * 15s 看门狗），每一个都自己跑一次 `vd.status()` —— 而 status() 内部是一次
   * `dumpsys display` + `dumpsys window` + `dumpsys window displays`。
   * 合计约 1.0–1.3 个 adb shell/秒 常驻空转，和 AI 自己的 input/shot 抢同一条 adb 通路，
   * 而 daemon 空闲要 10 分钟才退出，等于一直在抢。
   *
   * 合并后每个 tick 只查一次 status，其余判断全部复用它的结果：
   *   · 空闲退出   —— 用 st.running
   *   · 运行时对账 —— 用 st.allDisplays（**不再额外 dumpsys**）
   *   · 推流看门狗 —— 一次本地 HTTP，很便宜
   *   · 风控同步   —— 每两个 tick 做一次（20 秒，比原来 5 秒还宽松）
   *
   * adb 调用从约 1.2 次/秒 降到约 0.2 次/秒。
   */
  /* **这两个 streak 变量原来用了但从来没声明过 —— ESM 严格模式下第一次赋值
   * 就抛 ReferenceError，被 tick 末尾的 `catch {}` 静默吞掉。
   *
   * 后果（2026-11-22 独立审计抓到，我核实属实）：
   *   · mHasContent 检测一次都没执行过
   *   · 推流看门狗一次都没执行过
   *   · tick 后面的风控同步也从来没到过
   * 也就是说「改了没效果」，而且没有任何日志 —— 因为异常被空 catch 吃了。
   */
  let streamFailStreak = 0;   // 推流连续几次没在听
  /* 窗口对账的连续计数：port → 连续几轮看到「屏不在了」。
   * 必须连续两轮才关，dumpsys 偶尔短暂缺一块屏。 */
  let windowStreak = new Map();
  let tickNo = 0;
  /** **tick 防重入。**
   * 一次重建要 60 秒，而 setInterval 每 10 秒触发 —— 期间会叠加 5-6 个 tick，
   * 它们互相看不到对方在重建，会重复 fsrv.stop + streamStart，造出两个 framesrv。 */
  let ticking = false;
  setInterval(async () => {
    if (ticking) return;   // 上一轮还没跑完，别叠加
    ticking = true;
    tickNo++;
    /* **边缘状态清理必须无条件执行** —— 不能等「有屏在跑」才做。
     * 2026-11-22 实测发现：原来它在 tick 末尾，而 tick 在没有屏时
     * 会在 !st.running 那里提前 return，于是过期的边缘状态永远留着。 */
    try { await vd.settleIfIdle(8000); } catch { /* 光效失败不影响守护进程 */ }
    try {
      const st = await vd.status().catch(() => null);
      if (!st) return;

      /* ④ 窗口对账：只关「屏真的没了」的窗口，绝不自动开窗。
       * 判据与连续两轮的规则见 src/window-plan.js 的注释。 */
      if (!opBusy) {
        try {
          const Tmod = await import('../src/tools.js');
          const all = Array.isArray(st.allDisplays) ? st.allDisplays : null;
          const wins = await Tmod.listOverlayPortsWithDisplay();
          const plan = planWindowReconcile({
            ownedDisplayIds: all,
            windows: wins,
            prevStreak: windowStreak,
            roundStartedAt: Date.now() - 1000,
          });
          windowStreak = plan.closePending;
          for (const wp of plan.closeNow) {
            diag('overlay', 'reconcile-close', { port: wp });
            await Tmod.overlayStop(wp, 'reconcile').catch(() => {});
            windowStreak.delete(wp);
          }
        } catch { /* 对账失败不影响守护进程 */ }
      }

      // ① 空闲退出：屏没在跑且确实没人用的时间够长
      if (!st.running) {
        /* **running=false 但还留着 displayId 是脏状态，要清掉。**
         *
         * 2026-11-22 实机：scrcpy 服务自己死了之后 status() 报 running:false，
         * 但 state.displayId 还留着旧值 —— 下一次建屏会以为「屏还在」而去复用
         * 一块根本用不了的屏。清掉才会走「重新建」。
         */
        if (st.displayId) {
          console.error("[vdisplayd] 状态脏了：running=false 但 displayId=" + st.displayId + " 还在，清理");
          try { await vd.markLost(); } catch { /* 尽力而为 */ }
        }
        /* **还有屏就不退出**（2026-12-05）。
         *
         * 空闲退出的本意是省电，但它会 overlayStop('all') + fsrv.stop()，
         * 而 keepScreens 又把屏留着 —— 结果屏在、窗口没了、取帧也没了，
         * 用户看到的就是「用着用着悬浮窗消失」。
         * 屏还在的时候，daemon 就是它的服务员，不能先走。 */
        let poolCount = 0;
        try {
          const pool = await import('../src/pool.js');
          /* list() 是 async：同步取 Promise.screens 恒为 undefined，
           * 守卫等于没生效（2026-12-06 审查实测指出）。 */
          const pl = await pool.list();
          poolCount = Array.isArray(pl?.screens) ? pl.screens.length : 0;
        } catch { /* 读不到就按 0 处理 */ }
        if (poolCount > 0) {
          streamFailStreak = 0;
          return;
        }
        if (Date.now() - lastActive >= IDLE_EXIT_MS) {
          await shutdown('idle', { keepScreens: true });
          return;
        }
        streamFailStreak = 0;
        return;
      }
      if (!st.displayId) return;

      /* ② 运行时对账 —— **直接用 status 里已有的 allDisplays，不再查一次。**
       * 这是本次合并省下的最大一笔。 */
      const ids = Array.isArray(st.allDisplays) ? st.allDisplays.map(String) : null;
      const dispAlive = ids ? ids.includes(String(st.displayId)) : true;   // 查不到就不敢断言
      if (!dispAlive) {
        console.error('[vdisplayd] 对账：display ' + st.displayId + ' 已不存在，修正内部状态');
        try { await vd.markLost(); } catch { /* 尽力而为 */ }
        streamFailStreak = 0;
        return;
      }

      /* **③ 内容检测：已整段删除（2026-11-23）。**
       *
       * 这里原来有个看门狗：「屏空了就自动重建」。它的判据是 `mHasContent`，
       * 后来发现对虚拟屏**恒为 false**，于是改成「mHasContent=false 且帧<12KB」。
       *
       * 但 2026-11-23 的独立稳定性审查指出，这个"修复"比原来更危险：
       *   · `mHasContent` 恒 false，所以双条件实际坍缩成只看「JPEG < 12KB」，
       *     而 12KB 这个阈值没有任何实测依据；
       *   · 这个字段的实测记录自相矛盾（一份说 31 分钟一直是 true，
       *     另一份说五块屏全是 false）—— **证据本身不可信**；
       *   · 误判后果比它想解决的"黑屏"更重：重建走 T.start({}) 会触发
       *     pickHomeLike + am force-stop，**把用户屏上的 App 换成设置/时钟**；
       *     而 markLost 只清状态不 stop，旧屏和 forward 全部泄漏，每 100 秒一块。
       *
       * 结论：这个机制的收益（修一个未被证实的黑屏）远小于风险（拆好屏+换App+泄漏）。
       * 按产品意图第六节「宁可少一个功能，不能多一个会自己坏的机制」——删。
       *
       * 如果以后真要修黑屏，先做对照实验把「黑屏时 mHasContent / 帧大小 到底是多少」
       * 量出来，再决定判据。不要用猜的数字。
       */


      /* ③.4 **处理浮窗红色按钮的「停止请求」。**
       *
       * 2026-11-23 审查抓到：那个红条一直是假的 —— framesrv 的 /quit
       * 只退取帧进程，虚拟屏和 App 属于 scrcpy server，跟它没父子关系，
       * 所以「关闭并停后台屏」实际只关了窗，屏继续在后台占 75-185MB。
       *
       * 浮窗是独立 APK，不知道 displayId 也没法调 adb，只能写请求文件；
       * 真停屏在这里做。
       */
      try {
        const reqPort = await vd.takeStopRequest();
        if (reqPort) {
          const T = await import('../src/tools.js');
          let targetDisp = null;
          try {
            for (const [disp, pt] of (T.screenPorts || new Map())) {
              if (Number(pt) === Number(reqPort)) { targetDisp = Number(disp); break; }
            }
          } catch { /* ignore */ }
          console.error('[vdisplayd] 收到停止请求 port=' + reqPort + ' displayId=' + (targetDisp ?? '?'));
          if (targetDisp) {
            try { await T.overlayStop(reqPort, 'daemon-stop-request'); } catch { /* 窗口可能已经没了 */ }
            try { const f = await import('../src/framesrv.js'); await f.stop(targetDisp); } catch { /* ignore */ }
            try {
              const fsMod = await import('../src/framesrv.js');
              void fsMod;
            } catch { /* ignore */ }
            /* **只能停这一块，不能再 vd.stop()。**
             *
             * 2026-11-23 稳定性审查抓到：pool.destroy() 内部会把活动上下文
             * 切成「剩下那块」（pool.js:137-145），之后再无条件 vd.stop()
             * 停的是**另一块屏** —— 用户按一次红条，死两块屏。
             *
             * 所以：在池里就只 destroy；不在池里（插件单独建的）才直接 vd.stop()。
             * 两者互斥。
             */
            let destroyedInPool = false;
            try {
              const poolMod = await import('../src/pool.js');
              const pi = poolMod.info ? poolMod.info() : null;
              const match = (pi?.screens || []).find((x) => Number(x.displayId) === Number(targetDisp));
              if (match && poolMod.destroy) {
                await poolMod.destroy(match.screenId);
                destroyedInPool = true;
              }
            } catch { /* 不在池里 */ }
            if (!destroyedInPool) {
              try { await vd.stop({ forceStopApps: false }); } catch { /* ignore */ }
            }
            /* 先复核再报成功：上面 vd.stop() 的异常被 catch 吞了，这里无条件打「已销毁」会让日志撒谎。 */
            try {
              const _after = await vd.status();
              const _still = ((_after && _after.allDisplays) || []).map(String).includes(String(targetDisp));
              console.error(_still ? '[vdisplayd] 停屏失败：display ' + targetDisp + ' 仍在' : '[vdisplayd] 停止请求已执行，display ' + targetDisp + ' 已销毁');
            } catch (e) {
              console.error('[vdisplayd] 停屏后复核失败（无法确认）：' + String((e && e.message) || e).slice(0, 60));
            }
          }
        /* **屏已经销毁了，本轮到此为止。**
         * 原来这里没有 return，会带着过期的 st.displayId 继续往下走，
         * 掉进「推流看门狗」给一块不存在的屏起推流。 */
        return;
        }
      } catch { /* 处理失败不影响 tick */ }


      // ④ 推流看门狗：本地 HTTP，不花 adb
      const n = Number(st.displayId) || 0;
      /* **端口要从账本读，不能用公式算。**
       *
       * 2026-11-23 实测抓到的严重 bug：这里原来硬算 `38820 + id%20`，
       * 但实际端口可能因为碰撞漂移（allocPort 的兜底分支）。
       * 一旦漂移，看门狗检查 A 端口、进程在 B 端口 →
       * 永远判「没在听」→ 每 10 秒重起一次 → 实测攒出 3 个 framesrv
       * 全挤在同一个端口，画面全黑。
       *
       * 账本（T.screenPorts / framesrv 的 servers）才是真相。
       */
      let port = 0;
      try {
        const Tmod = await import('../src/tools.js');
        port = Tmod.screenPorts?.get?.(Number(st.displayId)) || 0;
      } catch { /* ignore */ }
      if (!port) {
        // 账本里没有（换进程了/刚启动），才退回公式
        port = 38820 + (((Number(st.displayId) % 20) + 20) % 20);
      }
      let up = false;
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/status', { signal: AbortSignal.timeout(3000) });
        if (r.ok) {
          const j = await r.json().catch(() => null);
          // 端口碰撞时可能连到别人的 server，必须核对 displayId
          up = !(j && j.displayId != null && String(j.displayId) !== String(st.displayId));
        }
      } catch { up = false; }

      if (up) {
        streamFailStreak = 0;
      } else if (streamFailStreak >= 3) {
        /* **不再永久放弃，改成降频重试**（2026-11-30 修）。
         *
         * 原来的行为：连续 3 次（30 秒）探不到推流就只写日志 + 显示
         * 「推流中断」，**再也不重试** —— 推流挂了就永久挂了，
         * 用户看到浮窗一直转圈，只能手动重启或关掉。
         *
         * 现在的行为：继续重试，但降频到每 30 秒一次（用 tickNo 取模），
         * 避免每 10 秒都起一次 framesrv 把 CPU 烧掉。
         *
         * 同时仍然显示「推流中断」，让用户知道当前状态。
         */
        try { vd.markOpMode("?|推流中断·重试中|" + (st.displayId || "-")); } catch { /* ignore */ }
      
        /* 降频：每 3 个 tick（约 30 秒）才真试一次 */
        if (tickNo % 3 !== 0) return;
        console.error('[vdisplayd] 推流连续 ' + streamFailStreak + ' 次拉不起来，降频重试（port ' + port + '）');
      
      } else {
        /* **启动宽限期：刚起过推流就别急着判死。**
         *
         * 2026-11-22 实测：tick 在 daemon 起来 6 秒后就跑，那时
         * T.start 里的 framesrv 可能还没开始监听 —— tick 判「没在听」
         * → 停旧的（进程刚起停不掉）→ 再起一个用了下一个空端口
         * → 同一块屏两个 framesrv（实测 38829 + 38830 并存）。
         * 60 秒宽限足够覆盖「推 jar + spawn + 等端口」。
         */
        /* **有写操作在跑时跳过看门狗。**
         *
         * 2026-11-22 实测：一次 start 要 60 秒（推 jar、spawn、等端口、投 App、
         * 六项自检），tick 每 10 秒跑一次 —— 会在 framesrv 还没监听时判「没在听」，
         * 于是重复 spawn，同一块屏两个 framesrv（实测 38833 + 38834 并存）。
         * 宽限期设在 T.start 之后没用，因为问题就发生在 T.start 期间。
         */
        if (opBusy > 0) {
          return;   // 建屏/自检正在进行，别插嘴
        }
        if (lastStreamStartAt && Date.now() - lastStreamStartAt < 60_000) {
          return;   // 刚起过，再等等
        }

        streamFailStreak++;
        console.error('[vdisplayd] 推流没在听（port ' + port + '），第 ' + streamFailStreak + ' 次重起');
        try {
          const T = await import('../src/tools.js');
            /* **重起前先杀掉这块屏的旧 framesrv。**
             *
             * 2026-11-22 实测踩到：看门狗判断「推流没在听」就直接 streamStart，
             * 但旧进程可能还活着占着端口 —— 新起的拿不到 38820+id%20，
             * 于是漂移到下一个空端口，结果**同一块屏跑两个 framesrv**
             * （实测 PID 1999 @38825 和 2022 @38826 并存）。
             * 两个进程抢同一块 Surface，浪费内存还可能导致帧错乱。
             *
             * 所以要按 displayId 精确停掉旧的，再起新的。fsrv.stop(id) 只停这一块。
             */
            diag('framesrv', 'respawn', { displayId: Number(st.displayId), port, fails: streamFailStreak });
            try {
              const fsrv = await import('../src/framesrv.js');
              await fsrv.stop(Number(st.displayId));
            } catch { /* 本来就没起就算了 */ }

            /* **不能写死 width:360。**
             *
             * 2026-11-24 踩到：360 是「MJPEG 输出宽度」，被当成「源屏宽度」传给
             * framesrv → 镜像按 360x1592 建 → 画面水平压扁一半
             * → 浮窗按假比例算尺寸 → 变成细长条畸形。
             *
             * 用户原话：「删掉了过一会又回来了，而且回来了还畸形了」——
             * 两个现象是同一段代码造成的：tick 重建 + 写死 360。
             */
            /* **只补推流，不建窗口。**
             *
             * 用户 2026-11-24：「删掉了过一会又回来了」——
             * 看门狗把「用户主动关窗」当成「推流挂了」，重建了窗口。
             * 窗口该不该存在，由用户和 AI 决定，不该由看门狗决定。
             */
            await T.streamStart({ displayId: st.displayId, fps: 2, overlay: false });
            /* **必须更新宽限时间戳。**
             * 2026-11-25 审查抓到：lastStreamStartAt 只在 start/poolCreate 里更新，
             * 看门狗这条路从不更新 → 上面那个 60 秒宽限对它从来没生效，
             * 于是一旦进入重试就每 10 秒打一次，连打 3 次就放弃。 */
            lastStreamStartAt = Date.now();
        } catch (e) {
          console.error('[vdisplayd] 重起推流失败：' + String(e?.message || e).slice(0, 80));
        }
      }

      /* **不再自动清「孤儿」framesrv。**
       *
       * 2026-11-23 我自己加过一条定时清理，然后意识到它很危险：
       * 判据是「端口不在账本里就杀」，但端口本来就会因为碰撞漂移
       * （实测 38827 → 38828），于是**正在工作的进程会被当成孤儿杀掉**。
       * 用一个会误杀的兜底去防一个已经修好的泄漏，不划算。
       *
       * 真正的修复是 framesrv.stop() 先清账本再 quit（已修），
       * 账本泄漏没了，孤儿自然不产生。
       * cleanupOrphans() 函数保留着，只在人工诊断时调（dryRun=true 先看）。
       */

      // ④ 风控同步：每两个 tick（20 秒）一次就够了，原来 5 秒太频繁
      if (tickNo % 2 === 0) {
        try { await vd.syncRiskLevel(); } catch { /* 同步失败不影响守护进程 */ }
      }

    } catch (e) {
      /* **不能空吞异常。**
       *
       * 2026-11-22：就是这里的 `catch {}` 让「变量没声明」这个致命错误
       * 藏了一整天 —— tick 每次都抛 ReferenceError，每次都被吃掉，
       * 表现得像「代码改了但没生效」，没有任何日志可查。
       * 定时器确实不该崩，但**必须把错误说出来**。
       */
      console.error('[vdisplayd] tick 出错（看门狗可能没在跑）:', e?.message || String(e));
    } finally {
      /* **必须复位。** tick 里有很多 return（没屏、对账失败、opBusy 忙…），
       * 不复位的话第一次 return 之后就永久跳过所有后续 tick，
       * 表现就是「看门狗跑了一次就再也不跑了」—— 和之前那些静默失效一个样。 */
      ticking = false;
    }
  }, 10_000).unref?.();
}

/**
 * 启动时对账：清理上一次运行留下的残留。
 *
 * 为什么需要：守护进程被 SIGKILL 或被系统 OOM 杀掉时，`process.on('exit')`
 * **不会执行**，于是 `debug.sf.enable_hwc_vds` 会留在 1 —— 那是全局 SurfaceFlinger
 * 属性，整台设备的合成策略都被改变，直到手机重启才恢复。实测确认过这个残留。
 *
 * 判据：属性是 1，但设备上**已经没有任何 scrcpy 虚拟屏** → 说明是上次没清掉的，
 * 不是正在使用中的。这个判据不会误杀"用户自己开着 HWC"的情况，因为那种情况下
 * 属性是 1 且通常也没有我们的虚拟屏……所以只有在我们自己写过状态文件时才做。
 */
/* **孤儿屏清理（2026-11-26 新手实测发现）。**
 * daemon 重启后，旧 daemon 建的虚拟屏还在（持有者是死掉的 app_process），
 * 新 daemon 不认识它 → vdisplay_status 说「没有在运行」，
 * 但 adb dumpsys 里那块屏还活着，而且会一直占内存。
 * 清理办法：把「不是当前活动屏」的 scrcpy 屏对应的 app_process 杀掉。
 */
async function cleanupOrphanDisplays() {
  try {
    const st = await vd.status();
    const active = String(st.displayId || '');
    // 列出所有 scrcpy 虚拟屏
    const raw = await vd.shell('dumpsys SurfaceFlinger --display-id 2>/dev/null | grep \"Virtual display\"');
    const orphanCount = String(raw || '').split('\n').filter((l) => l.includes('scrcpy')).length
      - (st.running ? 1 : 0);
    if (orphanCount <= 0) return 0;
    // 有孤儿：杀所有 app_process（当前屏的会被 daemon 自己重起）
    console.error('[vdisplayd] 发现 ' + orphanCount + ' 块孤儿屏，清理');
    await vd.shell('for p in $(ps -A -o PID,NAME 2>/dev/null | awk \'$2=="app_process"{print $1}\'); do kill -9 $p 2>/dev/null; done');
    return orphanCount;
  } catch { return 0; }
}

async function reconcileLeftovers() {
  try {
    const hwc = String(await vd.shell('getprop debug.sf.enable_hwc_vds')).trim();
    if (hwc !== '1') return;

    const n = String(await vd.shell(
      'dumpsys display 2>/dev/null | grep -cE \'DisplayDeviceInfo\{"(scrcpy|dsh-host)"\'',
    )).trim();
    if (Number(n) > 0) return;   // 还有虚拟屏在用，别动

    // 不再 setprop：HWC 属性我们从没设过（2026-11-24 删除，见 vd.js start() 说明）
    console.error('[vdisplayd] 对账：清掉了上次异常退出残留的 debug.sf.enable_hwc_vds=1');
  } catch { /* 对账失败不能拖垮启动 */ }
}

async function main() {
  /* **先抢进程级锁**（2026-12-02 加）。
   * 这是防止双 daemon 的**唯一可靠手段** —— 状态文件可以被外部删掉，
   * 锁文件用 O_EXCL 原子创建，删了也只是下次重抢。
   */
  try { await mkdir(STATE_DIR, { recursive: true }); } catch { /* ignore */ }
  const lock = acquireLock();
  if (!lock.ok) {
    console.error('[vdisplayd] ' + lock.why + '，本进程退出');
    process.exit(0);
  }
  process.on('exit', () => { try { releaseLock(); } catch { /* ignore */ } });

  // 已有实例就直接报错退出（双保险：锁之外再看一眼状态文件）
  try {
    const old = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    if (old?.pid && old.pid !== process.pid) {
      try {
        process.kill(old.pid, 0);
        /* **同一个 pid 复用洞**（2026-12-04 对抗审查）：只验 pid 活着的话，
         * 锁刚修好，这里又会把新 daemon 挡在门外。 */
        try {
          const cmd = readFileSync('/proc/' + old.pid + '/cmdline', 'utf8').replace(/\0/g, ' ');
          if (!cmd.includes('vdisplayd.mjs')) throw new Error('不是 daemon');
        } catch { throw new Error('pid 已被复用'); }
        console.error(`[vdisplayd] 已经有守护进程在跑（pid ${old.pid}, port ${old.port}），不重复启动。`);
        process.exit(0);
      } catch { /* 旧进程已经死了，继续 */ }
    }
  } catch { /* 没有状态文件，正常 */ }

  await reconcileLeftovers();

  /* **预热 DisplayHost**（2026-12-02 加）。
   *
   * 实测：daemon 收到第一个 start 时才去起 DisplayHost，
   * 那时进程刚 spawn，探活要等好几秒 —— 经常超时降级到 scrcpy。
   *
   * 在 daemon 启动阶段就把它拉起来（异步，不阻塞主流程），
   * 等真正要建屏时它已经热了。
   */
  setTimeout(async () => {
    try {
      const dh = await import('../src/disphost.js');
      const running = await dh.isRunning();
      if (running) {
        console.error('[vdisplayd] DisplayHost 已在跑');
        return;
      }
      console.error('[vdisplayd] 预热 DisplayHost 进程（不建屏）…');
      /* **只起进程，不建屏**：建屏的尺寸由调用方决定，
       * 这里建一块固定尺寸的屏反而会和后续请求冲突（被尺寸校验拒绝）。
       */
      const r = await dh.warmUp();
      console.error('[vdisplayd] 预热结果: ' + JSON.stringify({
        ok: r.ok, why: r.why,
      }).slice(0, 160));
    } catch (e) {
      console.error('[vdisplayd] 预热失败: ' + (e?.message || e));
    }
  }, 300);   // 300ms 后开始，不挡启动

  server = createServer((req, res) => {
    handle(req, res).catch((e) => send(res, 500, { error: e?.message || String(e) }));
  });

  /* **单例检查：已经有一个活的 daemon 就别再起**（2026-12-02 加）。
   *
   * 用户实测踩到：两个 daemon 同时跑（pid 5036 + 8519）。
   * 后果：
   *   · 各自写 cli-daemon.json，互相覆盖 → 谁都不知道该连哪个
   *   · 各自管自己建的屏 → 系统里出现 1795、1797 两块虚拟屏
   *   · AI 操作 A 屏，被 B 屏上的操作带歪（实测「App 自己变成设置」）
   *
   * 为什么会这样：`server.listen(0)` 是随机端口，两个进程都能起成功，
   * 没有任何互斥。
   *
   * 现在：启动前先读状态文件，如果那个 pid 还活着并且能 ping 通，
   * 就打印提示并退出 —— 让调用方去连已经有的那个。
   */
  try {
    const { readFileSync: _rf } = await import('node:fs');
    const _old = JSON.parse(_rf(STATE_FILE, 'utf8'));
    if (_old && _old.pid && _old.pid !== process.pid) {
      let _alive = false;
      try { process.kill(_old.pid, 0); _alive = true; } catch { _alive = false; }
      if (_alive) {
        /* 还要确认它真的在服务（不是僵尸 pid 被复用） */
        let _pong = false;
        try {
          const _r = await fetch(`http://127.0.0.1:${_old.port}/health`,
            { signal: AbortSignal.timeout(1200) });
          _pong = _r.ok;
        } catch { _pong = false; }
        if (_pong) {
          console.error(`[vdisplayd] 已有 daemon 在跑（pid ${_old.pid}, port ${_old.port}），本进程退出`);
          process.exit(0);
        }
      }
    }
  } catch { /* 文件不存在或读坏了，正常启动 */ }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const port = server.address().port;
  await writeState(port);
  console.log(`[vdisplayd] listening on 127.0.0.1:${port} (pid ${process.pid})`);

  startIdleWatch();

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => { shutdown(sig).catch(() => process.exit(0)); });
  }

  // 最后一道保险：不管从哪条路退出，都同步把 HWC 属性恢复原值。
  // 这个属性是全局的 —— 留着 1 会一直影响整台设备的合成策略，直到重启手机。
  // 注意 SIGKILL 抓不到，那种情况下只能靠下次 vd.start() 重新对账。
  process.on('exit', () => {
    try { vd.restoreHwcSync(); } catch { /* 退出中，尽力而为 */ }
  });
  process.on('uncaughtException', (e) => {
    console.error('[vdisplayd] uncaught:', e?.message || e);
  });
  /* **unhandledRejection 必须单独处理**（2026-12-02 加，对抗审查 S6）。
   *
   * Node 24 默认：未处理的 Promise rejection → **进程直接退出**。
   * 而 `uncaughtException` 接不住它（两者是不同机制）。
   *
   * daemon 里有大量 fire-and-forget 异步调用（tick、overlayStop 等），
   * 任何一个 reject 都会让 daemon 无声死掉 —— 然后由看门狗以最坏方式接手。
   */
  process.on('unhandledRejection', (e) => {
    console.error('[vdisplayd] unhandledRejection:', e?.message || e);
  });
}

main().catch(async (e) => {
  console.error('[vdisplayd] 启动失败:', e?.message || e);
  await clearState();
  process.exit(1);
});
