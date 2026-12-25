#!/usr/bin/env node
/**
 * **看门狗 —— 盯住两条命：daemon 和 DisplayHost**（2026-12-02 加，2026-12-04 扩）。
 *
 * ## 为什么要盯两条
 *
 * 虚拟屏的持有者是 **DisplayHost**（独立的 app_process 进程），不是 daemon。
 * DisplayHost 一死，VirtualDisplay 被销毁，屏上的 App 的 Task 跟着没。
 * 而 daemon 是一次性的 Node 进程，负责协调和工具调用。
 *
 * 两条命都会死，死法不同：
 *   · daemon：空闲 10 分钟主动退出 / 被 OOM 杀 / 未捕获异常
 *   · DisplayHost：被系统回收 / app_process 崩溃 / 被手动 pkill
 *
 * 只盯 daemon 等于漏掉最要命的那条。
 *
 * ## 检查频率（用户 2026-12-04 要求调短）
 *
 * 15 秒一轮。原来 45 秒一轮、3 次失败才动手，最坏情况要等 135 秒。
 * 现在 daemon 3 次（~45 秒）、DisplayHost 2 次（~30 秒）。
 *
 * ## 它自己绝不做重活
 *
 * 不建屏、不读 dumpsys、不碰设备状态。发现 DisplayHost 没了就**请求 daemon 重建**
 * （POST /cmd {"action":"start"}），重建逻辑仍然只有一份，在 tools.js 里。
 *
 * ## 只在「本来应该有屏」时才修
 *
 * 判据是持久化状态文件里的 displayId。用户主动关屏时 `vd.stop()` 会清空它并落盘，
 * 所以看门狗不会把用户关掉的屏又拉起来。
 *
 * ## 用法
 *
 * ```
 * node bin/watchdog.mjs            # 前台跑（调试用）
 * node bin/watchdog.mjs --detach   # 后台跑（生产用，单例）
 * ```
 */

import { spawn, execFile } from 'node:child_process';
import { readFileSync, existsSync, unlinkSync, writeFileSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { diag } from '../src/diaglog.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON = join(HERE, 'vdisplayd.mjs');
/* 跟 vd.js / vdisplayd.mjs 用同一套路径解析：只认 homedir 在 DSH_HOME 不同步时会
 * 读写另一个目录，看门狗静默失效（对抗审查 M8）。 */
const DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen');
const STATE_FILE = join(DIR, 'cli-daemon.json');   // daemon 的 pid/port
const VD_STATE = join(DIR, 'vdisplay.json');       // 虚拟屏状态（displayId 等）
const LOCK_FILE = join(DIR, 'watchdog.lock');      // 单例锁
const DAEMON_LOCK_FILE = join(DIR, 'vdisplayd.lock');

const PING_INTERVAL_MS = 15 * 1000;        // 每 15 秒一轮
const FAIL_THRESHOLD = 3;                  // daemon 连续 3 次失败才重启（建屏时可能长时间忙）
const HOST_FAIL_THRESHOLD = 2;             // DisplayHost 连续 2 次探不到就修
const RESTART_COOLDOWN_MS = 90 * 1000;     // 拉起 daemon 后的冷却
const HOST_REPAIR_COOLDOWN_MS = 5 * 60 * 1000; // 重建成功后等 5 分钟（重建要 60-120 秒）
const HOST_REPAIR_RETRY_MS = 60 * 1000;    // 重建**失败**后只等 60 秒：常见失败是屏被别人占着，
                                          // 操作锁 61 秒无操作就释放，等 5 分钟纯属浪费
const HOST_PORT = 38890;
const ADB_LOOPBACK = '127.0.0.1:5555';

let failStreak = 0;
let hostFailStreak = 0;
let lastRestartAt = 0;
let lastHostRepairAt = 0;
let lastRepairOk = true;   // 上一次重建成功还是失败，决定冷却多久
let repairFailCount = 0;   // 连续失败次数，用来退避和放弃
let prevNeedsRecovery = false;  // 上一轮的状态，用来判断「新的一轮丢屏」
let hungStreak = 0;             // daemon 活着但不响应的连续次数
let busy = false;          // 一轮没跑完不开下一轮（建屏可能要好几分钟）
let adbTargetCache = null;
let adbTargetAt = 0;
let tickTimer = null;
let exiting = false;

function log(msg) {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`[watchdog ${t}] ${msg}`);
}

/** 读 JSON 文件，坏了返回 null。 */
function readJson(p) {
  try {
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch { return null; }
}

function procAlive(pid, marker) {
  const n = Number(pid) || 0;
  if (n <= 1) return false;
  try { process.kill(n, 0); } catch { return false; }
  try {
    const cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8').replace(/\0/g, ' ');
    return cmd.includes(marker);
  } catch { return true; }
}

function liveDaemonPid() {
  const statePid = Number(readJson(STATE_FILE)?.pid) || 0;
  if (procAlive(statePid, 'vdisplayd.mjs')) return statePid;
  let lockPid = 0;
  try { lockPid = Number(String(readFileSync(DAEMON_LOCK_FILE, 'utf8')).trim()) || 0; } catch { /* ignore */ }
  if (procAlive(lockPid, 'vdisplayd.mjs')) return lockPid;
  return 0;
}

function daemonProcessAlive() {
  return liveDaemonPid() > 1;
}

function cleanupLock() {
  try {
    if (Number(readJson(LOCK_FILE)?.pid) === process.pid) unlinkSync(LOCK_FILE);
  } catch { /* ignore */ }
}

function stopWatchdog(reason) {
  if (exiting) return;
  exiting = true;
  try { log(`退出：${reason}`); } catch { /* ignore */ }
  if (tickTimer) clearInterval(tickTimer);
  cleanupLock();
  process.exit(0);
}

/**
 * 把状态文件里的所有屏聚合成一个整体视图（2026-12-04 状态文件改成按屏分条）。
 * 兼容旧的平铺格式。
 * @returns {{needsRecovery:boolean, displayId:number|null}|null} null = 读不到
 */
function screenSummary() {
  if (!existsSync(VD_STATE)) {
    return { missing: true, needsRecovery: false, recoveryKey: null, displayIds: [], displayId: null, count: 0 };
  }
  const j = readJson(VD_STATE);
  if (!j) return null;
  const screens = (j.screens && typeof j.screens === 'object') ? j.screens : { default: j };
  const list = Object.values(screens).filter(Boolean);
  const keys = Object.keys(screens).filter((k) => screens[k]);
  const lostKey = keys.find((k) => screens[k].needsRecovery) || null;
  return {
    missing: false,
    needsRecovery: Boolean(lostKey),
    /* **丢屏的是哪一块**：修复要打到它身上，否则会修错屏并循环（复核 W2）。 */
    recoveryKey: lostKey,
    displayIds: keys.map((k) => Number(screens[k].displayId)).filter((x) => x > 0),
    displayId: keys.map((k) => Number(screens[k].displayId)).find((x) => x > 0) || null,
    count: list.length,
  };
}

/** 读 daemon 端口。 */
function daemonPort() {
  return Number(readJson(STATE_FILE)?.port) || 0;
}


/** ping daemon /health。 */
async function pingDaemon() {
  const port = daemonPort();
  if (!port) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, {
      /* 建屏要 60-120 秒，期间 event loop 可能被同步 IO 阻塞，超时不能太短 */
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch { return false; }
}

/** 解析一次 adb 目标（缓存 60 秒）。 */
async function adbTarget() {
  if (adbTargetCache && Date.now() - adbTargetAt < 60 * 1000) return adbTargetCache;
  const _envT = String(process.env.DSH_ADB_TARGET || '').trim() || String(process.env.ADB_TARGET || '').trim();
  if (_envT) { adbTargetCache = _envT; adbTargetAt = Date.now(); return _envT; }
  try {
    const { stdout } = await exec('adb', ['devices'], { timeout: 10000 });
    const lines = String(stdout).split('\n').slice(1)
      .map((l) => l.trim()).filter((l) => /\sdevice$/.test(l))
      .map((l) => l.split(/\s+/)[0]);
    /* 优先回环：插件全程用 127.0.0.1:5555，坐标和 forward 都按它算 */
    const t = lines.find((x) => x === ADB_LOOPBACK) || lines[0] || null;
    adbTargetCache = t; adbTargetAt = Date.now();
    return t;
  } catch { return null; }
}

/**
 * DisplayHost 活着吗。
 * @returns {Promise<boolean|null>} true/false，null = 没法判断（adb 不通）
 */
async function pingHost() {
  const target = await adbTarget();
  if (!target) return null;
  try {
    const { stdout } = await exec('adb', [
      '-s', target, 'shell',
      `curl -s --noproxy '*' -m 5 "http://127.0.0.1:${HOST_PORT}/status" 2>/dev/null`,
    ], { timeout: 20000, maxBuffer: 1024 * 1024 });
    const txt = String(stdout).trim();
    if (!txt) return false;
    try { return Boolean(JSON.parse(txt)?.ok); } catch { return false; }
  } catch { return false; }
}

/**
 * 这块 display 在系统里还存在吗。
 * 路径③ 只是探不到 DisplayHost，可能是一次 adb 堵塞的假阴性；
 * 真去 start 会重起推流并可能自动投一个 App，把前台换掉（2026-12-04 复核）。
 */
async function displayExists(displayId) {
  const target = await adbTarget();
  if (!target || !displayId) return null;
  try {
    /* **必须精确匹配**（2026-12-04 复核 D1）：`grep -c "mDisplayId=278"`
     * 会把 mDisplayId=2780 也算进去，于是丢了的屏被判定成还在、永不修复。 */
    const { stdout } = await exec('adb', ['-s', target, 'shell',
      /* `grep -c` 零匹配时退出码是 1，execFile 会 reject → 被当成「查询失败」。
       * 加 `|| true` 让「确实不存在」和「查不到」区分开（2026-12-04 复核实测）。 */
      `dumpsys display 2>/dev/null | grep -cE "mDisplayId=${displayId}([^0-9]|$)" || true`], { timeout: 20000 });
    return Number(String(stdout).trim()) > 0;
  } catch { return null; }   // 查不到 = 不知道，不能当成「屏不存在」（D2）
}

/** 拉起 daemon（detached，不阻塞看门狗）。 */
function startDaemon() {
  try {
    /* **绝不能无条件删状态文件**（2026-12-02 对抗审查抓到的致命洞）。
     *
     * 原来的写法：spawn 之前无条件 `unlinkSync(STATE_FILE)`。
     * 后果链：
     *   1. daemon 还活着但**忙**（建屏要 60-120 秒）→ /health 超时
     *   2. watchdog 判死 → 删掉活 daemon 的状态文件
     *   3. spawn 第二个 daemon → 它的单例检查读到空 → 通过
     *   4. 两个 daemon 并发建屏 → **两块虚拟屏 + 两套悬浮窗**
     *
     * 现在：**只有确认原进程真的死了（kill -0 失败）才清状态文件**。
     */
    const oldPid = liveDaemonPid();
    const oldAlive = oldPid > 0;
    if (oldAlive) {
      /* **hang 住的 daemon 也要能重启**（2026-12-04 复核）：
       * 只判「pid 活着」的话，它死锁了就永远不会被换掉。连续 3 次无响应
       * 就发 SIGTERM，下一轮 pid 没了自然会被重新拉起。 */
      hungStreak += 1;
      if (hungStreak >= 3) {
        /* **发信号前必须核对命令行**（2026-12-04 复核 S1）：
         * 状态文件里可能是陈旧 pid，被同 uid 的别的 node 进程复用，
         * SIGTERM 打过去会直接杀掉引擎或 MCP server。读不到 /proc 就不发。 */
        let isOurs = false;
        try {
          const cmd = readFileSync(`/proc/${oldPid}/cmdline`, 'utf8').replace(/\0/g, ' ');
          isOurs = cmd.includes('vdisplayd.mjs');
        } catch { isOurs = false; }
        if (isOurs) {
          log(`daemon pid ${oldPid} 连续 ${hungStreak} 次无响应，发 SIGTERM 强制重启`);
          try { process.kill(oldPid, 'SIGTERM'); } catch { /* ignore */ }
        } else {
          log(`pid ${oldPid} 不是 daemon（pid 被复用），不发信号`);
        }
        hungStreak = 0;
      } else {
        log('原 daemon 进程还活着（只是没响应 /health），不重启，避免双实例');
      }
      lastRestartAt = Date.now();
      return false;
    }
    try { unlinkSync(STATE_FILE); } catch { /* 文件不存在，正常 */ }
    hungStreak = 0;
    let outFd = 'ignore';
    try { mkdirSync(DIR, { recursive: true }); outFd = openSync(join(DIR, 'vdisplayd.log'), 'a'); } catch { outFd = 'ignore'; }
    const child = spawn(process.execPath, [DAEMON], { detached: true, stdio: ['ignore', outFd, outFd] });
    if (typeof outFd === 'number') { try { closeSync(outFd); } catch { /* ignore */ } }
    child.unref();
    log(`已拉起 daemon（pid ${child.pid}）`);
    lastRestartAt = Date.now();
    return true;
  } catch (e) {
    log(`拉起失败: ${e?.message || e}`);
    return false;
  }
}

/** 请求 daemon 重建屏（DisplayHost 已死 → 屏一定已经没了）。 */
async function repairHost({ force = false, screenId = null } = {}) {
  const port = daemonPort();
  if (!port) { log('没有 daemon 端口，无法修屏'); return false; }
  log('判定 DisplayHost 已死，请求 daemon 重建屏（会尽量把 App 拉回来）');
  try {
    const r = await fetch(`http://127.0.0.1:${port}/cmd`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-id': 'watchdog' },
      /* **必须带 force**（2026-12-04 实测）：屏是刚被别的会话创建的，操作锁
       * 还挂在它名下（OP_HOLD_MS=90 秒无操作才释放），不带 force 的重建会被 409 挡住，
       * 退避重试也只是白等。屏已经没了，强制接手是安全的。
       * 代价：修复成功后锁归看门狗，之后最多 90 秒内别的会话写操作会被挡（已知取舍）。 */
      body: JSON.stringify({ action: 'start', args: { ...(force ? { force: true } : {}), ...(screenId ? { screenId } : {}) } }),
      /* 建屏 + 自检 + 恢复 App，给足时间 */
      /* 120 秒：建屏正常 60-120 秒。原来给 300 秒，而 busy 标志会把 daemon 探活
       * 一起挡住，等于 daemon 死了 5 分钟都没人发现（对抗审查 M5）。 */
      signal: AbortSignal.timeout(120000),
    });
    const j = await r.json().catch(() => null);
    log(`重建结果: ok=${Boolean(j?.ok)} ${j?.ok ? '' : String(j?.error || '').slice(0, 120)}`);
    return Boolean(j?.ok);
  } catch (e) {
    log(`重建失败: ${e?.message || e}`);
    return false;
  }
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    /* ---- 第一条命：daemon ---- */
    const daemonAlive = await pingDaemon();
    if (daemonAlive) {
      if (failStreak > 0) log('daemon 重新响应了');
      failStreak = 0;
      hungStreak = 0;   // 恢复就清零，否则累积到 3 会误杀健康的 daemon（复核 S2）
    } else {
      failStreak += 1;
      log(`daemon 无响应（连续 ${failStreak}/${FAIL_THRESHOLD} 次）`);
      if (failStreak >= FAIL_THRESHOLD && Date.now() - lastRestartAt >= RESTART_COOLDOWN_MS) {
        /* **没有屏在跑时不要跟 daemon 的空闲退出对着干**（2026-12-04 P0 决策）。
         *
         * daemon 自己会在「没屏 + 空闲 60 分钟」后退出，这是用户明确要的
         *（不能让虚拟屏和悬浮窗永远占后台）。看门狗如果无条件拉起，
         * 等于每小时复活一次，把那个设计彻底抵消。
         * 只在「应该有屏」或「有待恢复的屏」时才守它。
         */
        /* **读不到状态文件 ≠ 没有屏**（2026-12-04 复核 W1）：
         * 文件可能被清理或损坏，而屏还在。只有明确读到「没有屏、也没有待恢复」
         * 才放行空闲退出；读不到时保守地继续拉起 daemon。 */
        const st = screenSummary();
        if (st && !st.missing && !st.displayId && !st.needsRecovery) {
          if (daemonProcessAlive()) {
            log('daemon 进程还活着但 /health 连续无响应（卡死？），不退出；交给挂起恢复');
            if (startDaemon()) failStreak = 0;
          } else {
            log('没有屏需要守护，daemon 已退出，看门狗退出');
            stopWatchdog('daemon-idle-or-stopped');
            return;
          }
        } else {
          log('判定 daemon 已死，尝试重启');
          if (startDaemon()) failStreak = 0;
        }
      }
    }

    /* ---- 第二条命：DisplayHost ---- */
    const st = screenSummary() || {};

    /* ① 意外丢屏：daemon 已经在状态文件里打了 needsRecovery 标记。
     *    这时不用探 DisplayHost —— 宿主可能还活着但没有屏，探活会误判成正常。 */
    if (st.needsRecovery && !prevNeedsRecovery) repairFailCount = 0;   // 新的一轮，重新给机会
    prevNeedsRecovery = Boolean(st.needsRecovery);
    if (st.needsRecovery) {
      log('检测到 needsRecovery：屏意外丢失，准备重建');
      if (!daemonAlive) { log('daemon 不在，等 daemon 起来再说'); return; }
      /* **失败要退避，也要有上限**（对抗审查 M2）：
       * 原来每次失败固定 60 秒重试，状态一直修不好时会无休止地跑完整的
       * start（adb + 悬浮窗 + 自检），耗电且没有任何放弃日志。 */
      if (repairFailCount >= 8) {
        /* **熔断之后还要慢重试**（2026-12-04 复核 #5）：
         * 完全放弃的话，阻塞条件消失（adb 恢复、设备唤醒）也不会再试，
         * 而看门狗是长驻进程、日志又被丢弃，用户永远看不到它已经放弃。 */
        if (Date.now() - lastHostRepairAt < 30 * 60 * 1000) { log('已熔断，等慢重试'); return; }
        log('熔断期满，慢重试一次');
        repairFailCount = 0;
      }
      const _backoff = Math.min(HOST_REPAIR_RETRY_MS * 2 ** repairFailCount, 10 * 60 * 1000);
      const _cool = lastRepairOk ? HOST_REPAIR_COOLDOWN_MS : _backoff;
      if (Date.now() - lastHostRepairAt < _cool) { log('刚修过，等冷却'); return; }
      lastHostRepairAt = Date.now();
      diag('watchdog', 'repair-request', { screenId: st.recoveryKey || null });
      lastRepairOk = await repairHost({ force: true, screenId: st.recoveryKey });
      if (lastRepairOk) { hostFailStreak = 0; repairFailCount = 0; log('重建完成'); }
      else repairFailCount += 1;
      return;
    }

    /* ② 用户主动关屏：stop() 会清掉 displayId 并落盘，没有「应该有屏」的证据，不探也不修。 */
    if (!st.displayId) {
      if (hostFailStreak > 0) log('屏已关闭，停止盯 DisplayHost');
      hostFailStreak = 0;
      return;
    }

    /* ③ 屏应该还在：探 DisplayHost，连续失败就修。 */
    const hostAlive = await pingHost();
    if (hostAlive === null) return;           // adb 不通，不算失败
    if (hostAlive) {
      if (hostFailStreak > 0) log('DisplayHost 重新响应了');
      hostFailStreak = 0;
      return;
    }
    hostFailStreak += 1;
    log(`DisplayHost 无响应（连续 ${hostFailStreak}/${HOST_FAIL_THRESHOLD} 次）`);
    if (hostFailStreak < HOST_FAIL_THRESHOLD) return;
    if (!daemonAlive) { log('daemon 也不在，先等 daemon 起来'); return; }
    if (Date.now() - lastHostRepairAt < HOST_REPAIR_COOLDOWN_MS) { log('刚修过，等冷却'); return; }
    /* 先确认屏真的不在了：探不到宿主可能只是 adb 抖动。 */
    /* 多屏时逐块查：第一块活着不代表第二块没丢（复核 W1）。 */
    const _ids = st.displayIds || (st.displayId ? [st.displayId] : []);
    let _exists = false;
    for (const _id of _ids) {
      const r = await displayExists(_id);
      if (r === null) { log('查不到屏是否存在（adb 不通），本轮不修'); return; }
      if (r) _exists = true;
    }
    if (_exists && _ids.length <= 1) {
      log(`屏 ${st.displayId} 还在系统里，只是探不到 DisplayHost，不重建`);
      hostFailStreak = 0;
      return;
    }
    lastHostRepairAt = Date.now();
    /* 分支③ 只是「探不到宿主」，没有 needsRecovery 那种「daemon 判定屏已丢」的证据，
     * 所以不抢租约（对抗审查 F1）：探活可能是 adb 堵塞造成的假阴性。 */
    if (await repairHost({ force: false })) hostFailStreak = 0;
  } finally {
    busy = false;
  }
}

/** 单例：已有活着的看门狗就直接退出。 */
function claimSingleton() {
  try {
    const pid = Number(readJson(LOCK_FILE)?.pid) || 0;
    if (pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        /* **pid 会被复用**（对抗审查 H2）：只验「pid 活着」会让看门狗永久静默，
         * 所以再核对一次那个进程的命令行确实是看门狗。 */
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cmd.includes('watchdog.mjs')) {
          console.log(`watchdog 已在运行（pid ${pid}），本实例退出`);
          return false;
        }
      } catch { /* 旧的锁，进程已死 */ }
    }
  } catch { /* ignore */ }
  /* 陈旧锁必须先删掉再抢（对抗审查 L3-5）：只判断「pid 死了」却不删，
   * 新看门狗会「不拥有锁但继续跑」，多个看门狗并存。 */
  try {
    const oldPid = Number(readJson(LOCK_FILE)?.pid) || 0;
    if (oldPid > 0 && oldPid !== process.pid) {
      let alive = false;
      try { process.kill(oldPid, 0); alive = true; } catch { alive = false; }
      if (alive) {
        try {
          const cmd = readFileSync(`/proc/${oldPid}/cmdline`, 'utf8').replace(/\0/g, ' ');
          if (!cmd.includes('watchdog.mjs')) alive = false;
        } catch { /* 读不到就保守 */ }
      }
      if (!alive) unlinkSync(LOCK_FILE);
    }
  } catch { /* ignore */ }
  try {
    mkdirSync(DIR, { recursive: true });
    /* `wx` = 只在文件不存在时创建，两个看门狗同时启动只有一个能拿到锁
     *（对抗审查 M6：原来用覆盖写，非原子）。 */
    writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
  } catch {
    /* 拿不到锁有两种可能：别人刚建好（正常）或目录不可写（异常）。
     * 复查一次：锁里是别的活进程就退出，否则继续跑（宁可多一个也别没有）。 */
    const pid = Number(readJson(LOCK_FILE)?.pid) || 0;
    if (pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); return false; } catch { /* 陈旧锁 */ }
    }
  }
  return true;
}

function main() {
  if (!claimSingleton()) return;
  log(`启动，每 ${PING_INTERVAL_MS / 1000}s 检查一次（daemon + DisplayHost）`);
  tick().catch((e) => log(`tick 异常: ${e?.message || e}`));
  /* **不能 unref**：unref 的定时器不维持事件循环，进程会在第一轮结束后直接退出
   * （原来的写法就是这样，看门狗其实活不过第一轮）。 */
  tickTimer = setInterval(() => { tick().catch((e) => log(`tick 异常: ${e?.message || e}`)); }, PING_INTERVAL_MS);

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => stopWatchdog(sig));
  }
  process.on('uncaughtException', (e) => log(`uncaught: ${e?.message || e}`));
  process.on('unhandledRejection', (e) => log(`unhandled: ${e?.message || e}`));
  process.on('exit', cleanupLock);
}

if (process.argv.includes('--detach')) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  console.log(`watchdog 已后台启动（pid ${child.pid}）`);
} else {
  main();
}
