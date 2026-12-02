/**
 * **DisplayHost 的 Node 侧管理**（2026-12-02 加）。
 *
 * ## 为什么需要
 *
 * 原来虚拟屏由 scrcpy 的 `new_display` 创建，屏的生命周期绑死在 scrcpy 进程上。
 * scrcpy 一退出（daemon 重启、网络抖动、EPIPE），屏就没了。
 *
 * DisplayHost 是一个独立 Java 进程，只负责建屏和守着，
 * scrcpy 用 `display_id=` 连接它 —— 只当编码器，不持有屏。
 *
 * ## 架构
 *
 * ```
 * DisplayHost（Java 进程，uid 2000）
 *   ├── 建 VirtualDisplay，state ON
 *   ├── 持续读帧（否则 ImageReader 卡住）
 *   └── HTTP :38890  /status /create /destroy /quit
 *
 *   ↓ display_id
 *
 * scrcpy（只编码，崩了无所谓）
 *   ↓ video socket
 *
 * videoReader（给 AI 分析 / burst 拼图）
 * ```
 *
 * ## 关键实现细节（都是实测踩出来的）
 *
 * 1. 用**静态** createVirtualDisplay（invoke 第一个参数 null）——
 *    实例版会用 app_process 的 "android" 包名，被系统 SecurityException 拒
 * 2. 必须传**真实 Surface**（ImageReader 的），传 null 会得到 state OFF
 * 3. 必须**持续读帧**，否则 ImageReader 缓冲满屏就不更新
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const run = promisify(execFile);

const REMOTE_DIR = '/data/local/tmp/dshhost';
const REMOTE_DEX = REMOTE_DIR + '/displayhost.dex';
const HOST_PORT = 38890;

/** 找本地 dex（多路径兜底，和 framesrv 一样的思路）。 */
function localDex() {
  const here = dirname(fileURLToPath(import.meta.url));
  const cands = [
    join(here, '..', 'assets', 'displayhost.dex'),
    join(here, '..', 'displayhost', 'build', 'classes.dex'),
    join(here, '..', '..', 'displayhost', 'build', 'classes.dex'),
  ];
  for (const p of cands) { try { if (existsSync(p)) return p; } catch { /* ignore */ } }
  return null;
}

/** 当前 daemon 用的 adb target。 */
async function adbTarget() {
  if (process.env.DSH_ADB_TARGET) return process.env.DSH_ADB_TARGET;
  try {
    const { stdout } = await run('adb', ['devices'], { timeout: 8000 });
    const lines = String(stdout || '').split('\n')
      .map((l) => l.trim()).filter((l) => /\d+\.\d+\.\d+\.\d+:\d+\s+device/.test(l));
    if (lines.length) return lines[0].split(/\s+/)[0];
  } catch { /* ignore */ }
  return '127.0.0.1:5555';
}

async function adb(args, timeout = 30000) {
  const target = await adbTarget();
  return run('adb', ['-s', target, ...args], { timeout, maxBuffer: 8 * 1024 * 1024 });
}

/** 简单 HTTP GET（走 127.0.0.1，不需要 forward —— displayhost 监听在设备回环上）。 */
async function httpGet(path, timeoutMs = 8000) {
  /* **必须走 adb shell curl**，不能从宿主机直接连。
   * DisplayHost 监听在设备的 127.0.0.1:38890，
   * 而我们的 Node 跑在 proot 里，网络命名空间和 Android 不同。
   */
  /* **execFile 在非零退出时会抛**，而 curl 连不上就是 exit 7 —— 那是正常情况
   * （DisplayHost 还没起来），不是错误。所以要把异常当「没响应」处理。
   */
  let stdout = '';
  try {
    const r = await adb(['shell', `curl -s --noproxy '*' -m 5 "http://127.0.0.1:${HOST_PORT}${path}" 2>/dev/null`], timeoutMs);
    stdout = String(r?.stdout || '');
  } catch (e) {
    stdout = String(e?.stdout || '');
  }
  const txt = stdout.trim();
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

/** DisplayHost 活着吗。 */
export async function isRunning() {
  const j = await httpGet('/status');
  return Boolean(j && j.ok);
}

/** 拿当前屏信息。 */
export async function status() {
  return httpGet('/status');
}

/** 部署 dex 到设备（幂等）。 */
async function deployDex() {
  const local = localDex();
  if (!local) return { ok: false, why: '找不到 displayhost.dex（先跑 displayhost/build.sh）' };
  try {
    await adb(['shell', `mkdir -p ${REMOTE_DIR} && chmod 755 ${REMOTE_DIR}`], 10000);
    await adb(['push', local, REMOTE_DEX], 30000);
    await adb(['shell', `chmod 644 ${REMOTE_DEX}`], 10000);
    return { ok: true };
  } catch (e) {
    return { ok: false, why: String(e?.message || e).slice(0, 200) };
  }
}

/**
 * **确保 DisplayHost 在跑，并建好屏。**
 *
 * @param {{width?:number, height?:number}} [o]
 * @returns {Promise<{ok:boolean, displayId?:number, width?:number, height?:number, why?:string}>}
 */
export async function ensure(o = {}) {
  const w = Number(o.width) || 720;
  const h = Number(o.height) || 1592;

  /* 已经活着：直接返回现有屏 */
  let st = await status();
  if (st && st.ok && st.ready && st.displayId > 0) {
    return { ok: true, displayId: st.displayId, width: st.width, height: st.height, reused: true };
  }

  /* 没在跑：部署 + 启动 */
  if (!st) {
    const dep = await deployDex();
    if (!dep.ok) return { ok: false, why: dep.why };
    try {
      await adb(['shell',
        `cd ${REMOTE_DIR} && CLASSPATH=displayhost.dex nohup app_process / com.dsh.displayhost.Main --port=${HOST_PORT} > /data/local/tmp/dshhost/h.log 2>&1 &`], 15000);
    } catch { /* spawn 的返回码不一定是 0，继续探活 */ }

    /* 等它起来 */
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      st = await status();
      if (st && st.ok) break;
    }
    if (!st || !st.ok) {
      return { ok: false, why: 'DisplayHost 起不来（看 /data/local/tmp/dshhost/h.log）' };
    }
  }

  /* 起来了但没屏：建一块 */
  if (!st.ready || !(st.displayId > 0)) {
    const j = await httpGet(`/create?w=${w}&h=${h}`, 20000);
    if (!j || !j.ok) {
      return { ok: false, why: '建屏失败：' + String(j?.error || '无响应').slice(0, 160) };
    }
    return { ok: true, displayId: j.displayId, width: j.width, height: j.height, created: true };
  }

  return { ok: true, displayId: st.displayId, width: st.width, height: st.height };
}

/** 销毁屏（进程留着，下次还能建）。 */
export async function destroy() {
  const j = await httpGet('/destroy');
  return { ok: Boolean(j && j.ok) };
}

/** 停掉整个 DisplayHost 进程。 */
export async function quit() {
  try { await httpGet('/quit', 4000); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 500));
  try { await adb(['shell', `pkill -9 -f 'com.dsh.displayhost.Main' 2>/dev/null; true`], 8000); } catch { /* ignore */ }
  return { ok: true };
}
