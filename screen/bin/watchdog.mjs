#!/usr/bin/env node
/**
 * **看门狗 —— daemon 死了就把它拉起来**（2026-12-02 加）。
 *
 * ## 为什么需要
 *
 * 虚拟屏的生命完全绑在 daemon 的 socket 连接上：daemon 一死，
 * scrcpy 检测到 EPIPE 就 `VirtualDisplay.release()`，屏立刻消失，
 * 屏上的 App 也跟着没（Task 被销毁）。
 *
 * 而 daemon 有三条会死掉的路径，**没有一条会自动重启**：
 *   · 空闲 10 分钟主动退出（IDLE_EXIT_MS）
 *   · 被系统 OOM 杀
 *   · 未捕获异常导致进程崩溃
 *
 * 用户的要求是「尽可能保证虚拟屏和悬浮窗一直在跑，哪怕对话结束了」。
 * 那就必须有人盯着 daemon。
 *
 * ## 这个进程做什么
 *
 * 极其简单，每 N 秒 ping 一次 `/health`：
 *   · 通 → 什么都不做
 *   · 连续 K 次不通 → 拉起 daemon
 *
 * **它自己绝不做重活**：不建屏、不读 dumpsys、不碰设备。
 * 这样即使主逻辑有 bug，看门狗也不会成为新的故障源。
 *
 * ## 用法
 *
 * ```
 * node bin/watchdog.mjs            # 前台跑（调试用）
 * node bin/watchdog.mjs --detach   # 后台跑（生产用）
 * ```
 */

import { spawn } from 'node:child_process';
import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON = join(HERE, 'vdisplayd.mjs');
const STATE_FILE = join(homedir(), '.dsh', 'plugin-screen', 'cli-daemon.json');

const PING_INTERVAL_MS = 45 * 1000;   // 每 45 秒 ping 一次
const FAIL_THRESHOLD = 3;             // 连续 3 次失败才重启（容忍 ~135 秒的忙状态）
const RESTART_COOLDOWN_MS = 90 * 1000; // 重启后至少等 90 秒（建屏要 60-120 秒）

let failStreak = 0;
let lastRestartAt = 0;

function log(msg) {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`[watchdog ${t}] ${msg}`);
}

/** 读 daemon 端口（从发现文件）。 */
function daemonPort() {
  try {
    if (!existsSync(STATE_FILE)) return 0;
    const j = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return Number(j?.port) || 0;
  } catch { return 0; }
}

/** ping /health，返回 true 表示活着。 */
async function ping() {
  const port = daemonPort();
  if (!port) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, {
      /* **超时不能太短**：daemon 建屏要 60-120 秒，期间 event loop 可能被
       * 同步 IO 阻塞。/health 虽然不占锁，但 4 秒太容易误判。
       */
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch { return false; }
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
     * 这正是 vdisplayd.mjs 注释里记过的那个事故（pid 5036 + 8519）。
     * 看门狗差点把它重新打开。
     *
     * 现在：**只有确认原进程真的死了（kill -0 失败）才清状态文件**。
     */
    let oldAlive = false;
    try {
      const j = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      const pid = Number(j?.pid) || 0;
      if (pid > 0) {
        try { process.kill(pid, 0); oldAlive = true; } catch { oldAlive = false; }
      }
    } catch { /* 文件不存在或坏了 → 当作没有旧实例 */ }

    if (oldAlive) {
      log('原 daemon 进程还活着（只是没响应 /health），不重启，避免双实例');
      lastRestartAt = Date.now();
      return false;
    }

    try { unlinkSync(STATE_FILE); } catch { /* 文件不存在，正常 */ }

    const child = spawn(process.execPath, [DAEMON], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    log(`已拉起 daemon（pid ${child.pid}）`);
    lastRestartAt = Date.now();
    return true;
  } catch (e) {
    log(`拉起失败: ${e?.message || e}`);
    return false;
  }
}

async function tick() {
  const alive = await ping();
  if (alive) {
    if (failStreak > 0) log('daemon 重新响应了');
    failStreak = 0;
    return;
  }

  failStreak += 1;
  log(`daemon 无响应（连续 ${failStreak}/${FAIL_THRESHOLD} 次）`);

  if (failStreak < FAIL_THRESHOLD) return;

  /* 刚重启过就多等一会，避免 daemon 启动慢被连着拉起多次 */
  if (Date.now() - lastRestartAt < RESTART_COOLDOWN_MS) {
    log('刚重启过，等冷却');
    return;
  }

  log('判定 daemon 已死，尝试重启');
  if (startDaemon()) failStreak = 0;
}

function main() {
  log(`启动，每 ${PING_INTERVAL_MS / 1000}s 检查一次 daemon`);
  // 立刻检查一次
  tick().catch((e) => log(`tick 异常: ${e?.message || e}`));
  setInterval(() => {
    tick().catch((e) => log(`tick 异常: ${e?.message || e}`));
  }, PING_INTERVAL_MS).unref?.();

  process.on('uncaughtException', (e) => log(`uncaught: ${e?.message || e}`));
  process.on('unhandledRejection', (e) => log(`unhandled: ${e?.message || e}`));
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
