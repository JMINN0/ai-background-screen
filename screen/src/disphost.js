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

/* **全局互斥锁**（2026-12-02 加）。
 *
 * 实测：daemon 启动时预热（warmUp）还没完成，第一个 start 请求就来了，
 * 两个 ensure/warmUp 并发跑同一套 adb 命令 → 互相干扰 → 都失败。
 *
 * 用最简单的 Promise 链串行化。
 */
let _opChain = Promise.resolve();
function serialize(fn) {
  const next = _opChain.then(fn, fn);
  /* 无论成败都让链继续，不把异常传下去 */
  _opChain = next.then(() => {}, () => {});
  return next;
}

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
const TARGET_CACHE_TTL_MS = 30_000;
let _cachedTarget = null;
let _cachedTargetAt = 0;

function invalidateTargetCache() {
  _cachedTarget = null;
  _cachedTargetAt = 0;
}

export async function adbTarget() {
  const _dsh = String(process.env.DSH_ADB_TARGET || '').trim();
  if (_dsh) return _dsh;
  const _legacy = String(process.env.ADB_TARGET || '').trim();
  if (_legacy) return _legacy;
  /* **缓存一下**（2026-12-02 加）：每次调 adb devices 要 100-300ms，
   * ensure 里几十次调用会累积成几秒，看起来像"无响应"。
   * 30 秒 TTL：adb 重连/换端口后不会永久打死旧地址。
   */
  if (_cachedTarget && Date.now() - _cachedTargetAt < TARGET_CACHE_TTL_MS) return _cachedTarget;
  try {
    const { stdout } = await run('adb', ['devices'], { timeout: 8000 });
    const lines = String(stdout || '').split('\n')
      .map((l) => l.trim()).filter((l) => /\d+\.\d+\.\d+\.\d+:\d+\s+device/.test(l));
    if (lines.length) {
      _cachedTarget = lines[0].split(/\s+/)[0];
      _cachedTargetAt = Date.now();
      return _cachedTarget;
    }
  } catch { /* ignore */ }
  /* **退回 vd.js 已经解析好的目标**，它更可靠（有 fallback 列表） */
  try {
    const vd = await import('./vd.js');
    if (typeof vd.adbTarget === 'function') {
      const t = await vd.adbTarget();
      if (t) {
        _cachedTarget = t;
        _cachedTargetAt = Date.now();
        return t;
      }
    }
  } catch { /* ignore */ }
  _cachedTarget = '127.0.0.1:5555';
  _cachedTargetAt = Date.now();
  return _cachedTarget;
}

/* adb 的「传输/设备层」失败才清目标缓存。正常 adb shell 里 curl 连不上 DisplayHost
 * （exit 7 / -m 超时）也会让 execFile 抛，那不是换端口，不能清缓存。 */
const ADB_TRANSPORT_FAIL_RE = /(?:^|\n)\s*(?:adb:\s*)?(?:error:\s*)?device\s+(?:(?:'[^']+'|"[^"]+"|\S+)\s+)?(?:not found|offline|unauthorized)|no devices\/emulators found|protocol fault|cannot connect to daemon|failed to connect to\s+['"]?[^'"\s]+['"]?:\s*connection refused/i;

function isAdbTransportFailure(e) {
  if (e?.code === 'ENOENT') return true;
  const detail = `${e?.stderr || ''}\n${e?.stdout || ''}`;
  return ADB_TRANSPORT_FAIL_RE.test(detail);
}

async function adb(args, timeout = 30000) {
  const target = await adbTarget();
  try {
    return await run('adb', ['-s', target, ...args], { timeout, maxBuffer: 8 * 1024 * 1024 });
  } catch (e) {
    if (isAdbTransportFailure(e)) invalidateTargetCache();
    throw e;
  }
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
  /* **curl 的 -m 必须跟随 timeoutMs**（2026-12-02 修，关键 bug）。
   *
   * 原来写死 `curl -m 5`（5 秒），而 /create 要建屏 + 起编码器，
   * 实测要 10-15 秒 → curl 提前断开 → httpGet 返回 null →
   * ensure 报「无响应」→ 降级 scrcpy。
   *
   * 这就是「DisplayHost 明明在工作，daemon 却一直说无响应」的根因。
   */
  const curlMax = Math.max(3, Math.floor((timeoutMs - 1000) / 1000));
  let stdout = '';
  try {
    const r = await adb(['shell', `curl -s --noproxy '*' -m ${curlMax} "http://127.0.0.1:${HOST_PORT}${path}" 2>/dev/null`], timeoutMs);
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
export function ensure(o = {}) {
  return serialize(() => _ensureInner(o));
}

async function _ensureInner(o = {}) {
  const w = Number(o.width) || 720;
  const h = Number(o.height) || 1592;
  console.error('[disphost] ensure 开始 ' + w + 'x' + h);

  /* 立刻探一次，把结果打出来，方便看是真没响应还是别的问题 */
  const _probe0 = await status();
  console.error('[disphost] 初次探活: ' + JSON.stringify(_probe0).slice(0, 160));

  /* 已经活着：直接返回现有屏 */
  let st = await status();
  if (st && st.ok && st.ready && st.displayId > 0) {
    /* **尺寸不符要明确报错**（2026-12-02 对抗审查抓到）。
     *
     * DisplayHost 是单例（端口写死 38890），但 pool.create() 可能
     * 想要第二块不同尺寸的屏。原来这里无条件返回现有的那块，
     * 于是 screen_new 建两块屏拿到同一个 displayId，两个 AI 互相踩。
     *
     * 现在：尺寸一致才复用，不一致明确报错让调用方知道。
     */
    if (Number(st.width) !== w || Number(st.height) !== h) {
      return {
        ok: false,
        why: `已有的屏是 ${st.width}x${st.height}，本次请求 ${w}x${h}。`
          + 'DisplayHost 目前单实例，不支持同时存在两块不同尺寸的屏。'
          + '需要多屏请先 vdisplay_stop 再建。',
        sizeMismatch: true,
        currentWidth: st.width, currentHeight: st.height,
      };
    }
    return { ok: true, displayId: st.displayId, width: st.width, height: st.height, reused: true };
  }

  /* 没在跑：部署 + 启动 */
  if (!st) {
    const dep = await deployDex();
    console.error('[disphost] deployDex: ' + JSON.stringify(dep).slice(0, 120));
    if (!dep.ok) return { ok: false, why: dep.why };
    try {
      await adb(['shell',
        /* 用 `;` 分隔，不要写 `cd X && ... &`：mksh 会把整条 AND 列表放后台并让 adb shell 一直等，
         * 实测 cold start 平白卡到 15 秒超时。这里只需要启动后台进程后立刻返回。 */
        `cd ${REMOTE_DIR}; CLASSPATH=displayhost.dex nohup app_process / com.dsh.displayhost.Main --port=${HOST_PORT} </dev/null > /data/local/tmp/dshhost/h.log 2>&1 &`], 15000);
    } catch { /* spawn 的返回码不一定是 0，继续探活 */ }

    /* **等它起来**（2026-12-02 修：原来 30×300ms=9 秒不够）。
     *
     * 实测：daemon 第一次调用时 DisplayHost 还没就绪，
     * 9 秒内探活失败 → 降级 scrcpy。而手动调用时它是热的 → 成功。
     *
     * 现在：最多等 20 秒（50×400ms），并且每次失败都记下原因，
     * 真起不来时能看出卡在哪一步。
     */
    let _lastWhy = '';
    for (let i = 0; i < 50; i += 1) {
      await new Promise((r) => setTimeout(r, 400));
      st = await status();
      if (st && st.ok) break;
      /* 每 5 次看一眼设备上进程在不在 */
      if (i % 5 === 4) {
        try {
          const psOut = await adb(['shell',
            `ps -A -o PID,ARGS 2>/dev/null | grep 'com.dsh.displayhost.Main' | grep -v grep`], 8000);
          const t = String(psOut?.stdout || '');
          if (!t.trim()) _lastWhy = '进程不在了（可能启动就崩了）';
        } catch { /* ignore */ }
      }
    }
    if (!st || !st.ok) {
      let logTail = '';
      try {
        const lg = await adb(['shell', 'cat /data/local/tmp/dshhost/h.log 2>/dev/null | tail -5'], 8000);
        logTail = String(lg?.stdout || '').trim().slice(-200);
      } catch { /* ignore */ }
      return {
        ok: false,
        why: 'DisplayHost 起不来'
          + (_lastWhy ? '（' + _lastWhy + '）' : '')
          + (logTail ? '：' + logTail : ''),
      };
    }
  }

  /* 起来了但没屏：建一块 */
  if (!st.ready || !(st.displayId > 0)) {
    console.error('[disphost] 调 /create…');
    const j = await httpGet(`/create?w=${w}&h=${h}`, 40000);
    console.error('[disphost] /create 返回: ' + JSON.stringify(j).slice(0, 200));
    if (!j || !j.ok) {
      return { ok: false, why: '建屏失败：' + String(j?.error || '无响应').slice(0, 160) };
    }
    return { ok: true, displayId: j.displayId, width: j.width, height: j.height, created: true };
  }

  return { ok: true, displayId: st.displayId, width: st.width, height: st.height };
}

/** 销毁屏（进程留着，下次还能建）。 */
/**
 * **取最近 N 毫秒的 H.265 裸流**（2026-12-02 加）。
 *
 * 这是替代 scrcpy 视频流的关键：DisplayHost 的编码器一直在跑，
 * 环形缓冲里存着最近几秒的包。取出来写进临时文件，
 * ffmpeg 就能解（含 VPS/SPS/PPS，已经在设备端拼好了）。
 *
 * @param {number} [ms=5000] 取多少毫秒
 * @param {string} [outPath] 写到哪个文件（不传就返回 Buffer）
 * @param {number} [displayId] **必须传**：要取哪块屏的流。宿主会把参数和它当前
 *   编码的屏号比对，对不上直接 409，绝不返回别的屏（2026-12-09 隐私泄漏修复）。
 * @returns {Promise<{ok:boolean, bytes?:number, path?:string, buf?:Buffer, packets?:number, spanMs?:number, why?:string}>}
 */
export async function streamH265(ms = 5000, outPath = null, displayId = 0) {
  /* **必须走 adb 取二进制**：DisplayHost 在设备的回环地址上，
   * proot 里的 Node 连不到。用 `adb shell curl` 输出到设备文件，
   * 再 adb pull 回来。
   */
  const devPath = `/data/local/tmp/dshhost/last.h265`;
  try {
    const r = await adb(['shell',
      /* **必须声明要哪块屏**（2026-12-09）：不带 display 时宿主会返回 400，
       * 带了但和宿主当前编的不是同一块会返回 409 —— 绝不再把主屏当虚拟屏返回。 */
      `curl -s --noproxy '*' -m 20 "http://127.0.0.1:${HOST_PORT}/stream.h265?ms=${Number(ms) || 5000}&display=${Number(displayId) || 0}" -o ${devPath} -w "\nHTTPCODE:%{http_code}\nPACKETS:%{size_download}"`], 30000);
    const out = String(r?.stdout || '') + String(r?.stderr || '');
    if (!out.includes('HTTPCODE:200')) {
      return { ok: false, why: '取流失败：' + out.slice(-120) };
    }
    /* 设备上的文件大小 */
    const sizeOut = await adb(['shell', `stat -c %s ${devPath} 2>/dev/null || echo 0`], 8000);
    const bytes = Number(String(sizeOut?.stdout || '0').trim()) || 0;
    if (bytes < 100) return { ok: false, why: '流太小（' + bytes + ' 字节），编码器可能还没出帧' };

    if (outPath) {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const run = promisify(execFile);
      const target = await adbTarget();
      await run('adb', ['-s', target, 'pull', devPath, outPath], { timeout: 30000 });
      return { ok: true, bytes, path: outPath };
    }

    /* 不传路径就拉成 Buffer（走 base64 避免二进制损坏） */
    const b64 = await adb(['shell', `base64 -w0 ${devPath}`], 40000);
    const buf = Buffer.from(String(b64?.stdout || '').trim(), 'base64');
    return { ok: true, bytes: buf.length, buf };
  } catch (e) {
    return { ok: false, why: String(e?.message || e).slice(0, 160) };
  }
}

/**
 * **只确保 DisplayHost 进程在跑，不建屏**（2026-12-02 加）。
 *
 * 用途：daemon 启动时预热。等真正要建屏时进程已经热了，
 * 不会因为「刚 spawn 还没就绪」而超时降级。
 *
 * 不建屏的原因：屏的尺寸由调用方决定，这里建一块固定尺寸的
 * 反而会和后续请求冲突（被尺寸校验拒绝）。
 */
export function warmUp() {
  return serialize(() => _warmUpInner());
}

async function _warmUpInner() {
  const st = await status();
  if (st && st.ok) return { ok: true, reused: true };

  const dep = await deployDex();
  if (!dep.ok) return { ok: false, why: dep.why };

  try {
    await adb(['shell',
      `cd ${REMOTE_DIR}; CLASSPATH=displayhost.dex nohup app_process / com.dsh.displayhost.Main --port=${HOST_PORT} </dev/null > /data/local/tmp/dshhost/h.log 2>&1 &`], 15000);
  } catch { /* spawn 的返回码不一定是 0，继续探活 */ }

  for (let i = 0; i < 50; i += 1) {
    await new Promise((r) => setTimeout(r, 400));
    const s2 = await status();
    if (s2 && s2.ok) return { ok: true, spawned: true };
  }
  return { ok: false, why: 'warmUp 超时（20 秒）' };
}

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
