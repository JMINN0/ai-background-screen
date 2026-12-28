/**
 * vd.js — 私有虚拟屏（headless virtual display）的核心。
 *
 * 原理：用 uid 2000 调 scrcpy-server 的 `new_display`，它走
 * DisplayManager.createNewVirtualDisplay，带回这些标志：
 *   FLAG_OWN_CONTENT_ONLY  内容不跟主屏同步（不是镜像）
 *   FLAG_OWN_FOCUS         这块屏「自己算自己的焦点」—— **不是「不抢主屏焦点」**
 *
 *     ❌ 之前这行注释写的是「不抢主屏焦点」，2026-11-27 子代理用 AOSP 原文推翻：
 *        "Indicates that the display maintains its own focus and touch mode...
 *         but only applies to the specific display instead of system-wide"
 *
 *     真正表示「不抢焦点」的是另一位：
 *        VIRTUAL_DISPLAY_FLAG_STEAL_TOP_FOCUS_DISABLED = 1 << 16
 *
 *     所以：带 OWN_FOCUS 的屏会参与「顶层焦点屏」这唯一名额的竞争。
 *     它赢了之后，主屏 hasOwnFocus()=false 且 topFocusedDisplayId 有效，
 *     主屏就不再搜索焦点窗口 → mCurrentFocus=null → 按键事件落到虚拟屏的 App。
 *     这就是用户报的「按返回键给了悬浮窗里的 App」。
 *
 *     **但这个 flag 不能删** —— 删了 App 在虚拟屏上收不到按键（canHost 判断也依赖它）。
 *   FLAG_TRUSTED / FLAG_OWN_DISPLAY_GROUP / FLAG_PRESENTATION …
 * 关键：**没有 FLAG_PUBLIC**，所以这块屏不画在物理屏幕上，用户完全看不见。
 *
 * 四个实测坑（都会让人白折腾半天）：
 * 1. socket 名是 `scrcpy_<scid>`，**有下划线**。写成 scrcpy<scid> 会连不上，
 *    server 卡在 accept 不建屏，日志只打到 "Device:" 那一行。
 * 2. screencap -d 要的是 SurfaceFlinger 的 64 位 display id，不是逻辑 displayId。
 *    传逻辑 id 会报 "Display Id '64' is not valid"；不带 -d 就截到主屏，
 *    于是看起来像"这块屏在镜像主屏"，其实是截图截错了。
 * 3. scrcpy-server 启动后会删自己的 jar（unlinkSelf），所以要放在 chmod 555 的目录里。
 * 4. 客户端一断，server 退出、屏立刻消失。必须常驻一个哑客户端。
 *
 * 判据：`dumpsys display` 里看 **DisplayDeviceInfo** 那一行，
 * 同时有 FLAG_OWN_CONTENT_ONLY + FLAG_OWN_FOCUS 才是"能托管 App"的屏。
 * mBaseDisplayInfo 那一段永远不带这两个标志，别拿它判断（我踩过）。
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
  openSync, writeSync, closeSync, fsyncSync, unlinkSync } from 'node:fs';
import { diag } from './diaglog.mjs';
import { atomicWriteSync } from './atomic-write.js';
import { deleteMode } from './screens-mode.js';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adbTarget } from './target.js';
import * as shots from './shots.js';
import * as human from './human.js';

const pexec = promisify(execFile);
const ADB = process.env.ADB_BIN || 'adb';
const REMOTE_DIR = '/data/local/tmp/dshvd';
const REMOTE_JAR = `${REMOTE_DIR}/scrcpy-server.jar`;
const SERVER_VER = '5.0.1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


/**
 * watchFrames —— 高密度采样视频流帧计数，返回「变化时间线」
 *
 * ## 为什么需要它
 *
 * 现在 input() 里的 waitChanged 只回答「有没有变」，回答不了：
 *   - **什么时候变的**（点击后 50ms 就变，还是 800ms 才变）
 *   - **变了多久**（瞬时弹窗 300ms，还是一直保持）
 *   - **变化了几次**（弹出来又消失 = 两次变化）
 *
 * 「弹出又消失」这类瞬时状态，用首尾截图对比永远看不见。
 * 帧计数是 **0 成本、约 30ms 分辨率**（34fps 流），采样它就能还原时间线。
 *
 * ## 返回
 *
 * ```
 * {
 *   totalFrames: 期间新增总帧数,
 *   samples: [{ t, frames, delta }],   // 时间线
 *   bursts: [{ startMs, endMs, frames }],  // 连续重绘段
 *   firstChangeMs: 第一次重绘的时间点（相对开始）,
 *   changed: bool
 * }
 * ```
 */
export async function watchFrames(ms = 2000, intervalMs = 40) {
  // **用 state.videoReader.frames（单调递增），不是 packets.length。**
  // packets 数组有 PACKET_KEEP=400 上限，跑久了会饱和，饱和后 delta 恒为 0，
  // 看起来像「画面不动」—— 这个坑之前踩过。
  const rd = () => (state.videoReader ? state.videoReader.frames : 0);
  const t0 = Date.now();
  const samples = [];
  let prev = rd();
  while (Date.now() - t0 < ms) {
    await sleep(intervalMs);
    const cur = rd();
    samples.push({ t: Date.now() - t0, frames: cur, delta: cur - prev });
    prev = cur;
  }
  // 把连续有增量的采样合并成「重绘段」
  const bursts = [];
  let curBurst = null;
  for (const sm of samples) {
    if (sm.delta > 0) {
      if (!curBurst) curBurst = { startMs: sm.t, endMs: sm.t, frames: 0 };
      curBurst.endMs = sm.t;
      curBurst.frames += sm.delta;
    } else if (curBurst) {
      // 允许 200ms 的空档，超过才算一段结束
      if (sm.t - curBurst.endMs > 200) { bursts.push(curBurst); curBurst = null; }
    }
  }
  if (curBurst) bursts.push(curBurst);
  const totalFrames = samples.reduce((a, b) => a + b.delta, 0);
  return {
    totalFrames,
    samples,
    bursts,
    firstChangeMs: bursts.length ? bursts[0].startMs : null,
    changed: totalFrames > 0,
  };
}

/* 节流：20 秒内只 touch 一次，避免每次点击都多一次 adb 往返。 */
let _lastKeepAwakeAt = 0;

/**
 * 告诉悬浮窗「AI 还在操作」，让它给自己的窗口挂 FLAG_KEEP_SCREEN_ON。
 *
 * 原理和视频播放不熄屏一样：窗口持有 keep-screen-on 时系统不因超时熄屏，
 * 不需要任何特殊权限，也不改用户的系统设置。
 * 悬浮窗读的是文件 mtime，所以这里只要 touch 一下，不涉及时钟对齐。
 */
export function touchKeepAwake() {
  const now = Date.now();
  if (now - _lastKeepAwakeAt < 20000) return;
  _lastKeepAwakeAt = now;
  try { adb(['shell', 'mkdir -p /data/local/tmp/dshframe 2>/dev/null; touch /data/local/tmp/dshframe/keepawake'], 5000).catch(() => {}); } catch { /* ignore */ }
}

export async function adb(args, timeout = 30000) {
  let target = '';
  try {
    // 目标地址每次现取：adb 插件会把 adbd 迁到别的端口并写在 state.json 里。
    target = await adbTarget();
    const { stdout, stderr } = await pexec(ADB, ['-s', target, ...args], { timeout, maxBuffer: 16 * 1024 * 1024 });
    return { ok: true, out: stdout || '', err: stderr || '' };
  } catch (e) {
    const out = typeof e.stdout === 'string' ? e.stdout : '';
    const err = typeof e.stderr === 'string' && e.stderr ? e.stderr : String(e.message || e);
    /* 只有真正的 adb/传输错误才清快缓存；grep 无匹配等正常非零退出不能误杀。
     * 例如 `... | grep x` 没命中会 exit 1 且 stderr 为空。 */
    const _emsg = `${err}\n${out}\n${String(e?.message || '')}`;
    /* 引擎重启后 host 侧 adb server 可能是一个新进程，127.0.0.1:5555 的 transport 不会自动恢复
     *（adb 只会把监听在 5555 的 adbd 自动认成 emulator-5554）。这里遇到明确的传输错误时
     * 主动重现 connect 一次再重试命令，免得每次重启引擎都要人手动连。 */
    if (target.includes(':') && /device\s+\S+\s+not found|device offline|no devices\/emulators found|protocol fault|connection refused|broken pipe/i.test(_emsg)) {
      try {
        await pexec(ADB, ['connect', target], { timeout: 10000, maxBuffer: 1024 * 1024 });
        await new Promise((r) => setTimeout(r, 500));
        const retry = await pexec(ADB, ['-s', target, ...args], { timeout, maxBuffer: 16 * 1024 * 1024 });
        return { ok: true, out: retry.stdout || '', err: retry.stderr || '' };
      } catch { /* 重连失败就返回原始错误 */ }
    }
    if (e?.code === 'ENOENT' || e?.killed || e?.signal
        || /device\s+\S+\s+not found|device offline|unauthorized|no devices\/emulators found|protocol fault|cannot connect to daemon|failed to connect|connection refused|broken pipe|ECONN|ETIMEDOUT|timed out|\badb: error:/i.test(_emsg)) {
      invalidateFastReuse('adb-error');
    }
    return { ok: false, out, err };
  }
}

export async function shell(cmd, timeout = 30000) {
  const r = await adb(['shell', cmd], timeout);
  return `${r.out}${r.err}`.trim();
}

/** 插件自带的 jar 路径（打包在 assets 里）。 */
function localJar() {
  // import.meta.url 在常规 ESM 下是有的，但宿主用 bundle 方式加载插件时会是 undefined，
  // 实测表现：vdisplay_start 直接报
  //   The "path" argument must be of type string or an instance of URL. Received undefined
  // 这是发布版必须兜住的坑——不能假设宿主一定按 ESM 文件加载。
  // 三级兜底，取第一个真实存在的：
  //   ① 常规 ESM：从模块自身位置往上找 assets/
  //   ② 环境变量 DSH_SCREEN_JAR（给特殊部署留的口子）
  //   ③ 从 DSH_HOME 推 profile 里的安装位置
  const cands = [];
  try {
    const u = import.meta?.url;
    if (typeof u === 'string' && u) {
      cands.push(join(dirname(fileURLToPath(u)), '..', 'assets', 'scrcpy-server.jar'));
    }
  } catch { /* import.meta.url 不可用，走后面的兜底 */ }
  if (process.env.DSH_SCREEN_JAR) cands.push(process.env.DSH_SCREEN_JAR);
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  // 不写死 profile 名：别人可能装在 web / desktop / 自建 profile 下，逐个扫一遍。
  const profilesDir = join(home, 'profiles');
  try {
    for (const p of readdirSync(profilesDir)) {
      cands.push(join(profilesDir, p, 'node_modules', 'dsh-go-plugin-screen', 'assets', 'scrcpy-server.jar'));
    }
  } catch { /* 没有 profiles 目录就跳过 */ }

  for (const c of cands) {
    try { if (existsSync(c)) return c; } catch { /* ignore */ }
  }
  return cands[0];   // 一个都不存在时返回首选，交给调用方报清晰的错
}

/** 确保设备上有 jar，且在 555 目录里（防自杀）。 */
export async function ensureJar() {
  const local = localJar();
  let localSize = 0;
  try {
    const { stat } = await import('node:fs/promises');
    localSize = (await stat(local)).size;
  } catch { /* 见下面的报错 */ }

  // 目录必须可写才推得进去。早期版本推完会把目录 chmod 555「保护」起来，
  // 结果是**永远无法升级 jar**，而且一旦目录已是 555 又缺 jar，就直接死锁
  // （实测 push 报 Permission denied）。所以每次先确保可写。
  await shell(`mkdir -p ${REMOTE_DIR} 2>/dev/null; chmod 777 ${REMOTE_DIR} 2>/dev/null`);

  const remoteSize = await shell(`stat -c '%s' ${REMOTE_JAR} 2>/dev/null || echo 0`);
  const have = Number(String(remoteSize).trim()) || 0;

  if (!localSize) {
    if (have > 0) {
      // **必须把 jar 设成 444 并且目录设成 555。**
      // scrcpy-server 启动时会 unlinkSelf（删自己），目录可写就删得掉 ——
      // 然后下一次启动就 Aborted，而报错只有一句「Aborted」，极难定位。
      // 这个坑代码注释里写着，但实现一直用 chmod 777 目录，等于没防。
      await shell(`chmod 444 ${REMOTE_JAR} 2>/dev/null; chmod 555 ${REMOTE_DIR} 2>/dev/null`);
      return { ok: true, existed: true, remote: REMOTE_JAR, hint: '插件包里没有 jar，用设备上已有的（版本可能与客户端不匹配）' };
    }
    return { ok: false, hint: `设备上没有 jar，插件包里也没有：${local}（需要 scrcpy-server-v${SERVER_VER}，可从 GitHub 下载放进 assets/）` };
  }

  // 大小一致就当作同一个版本，跳过推送（省一次 700KB 传输）
  if (have === localSize) {
    // **必须把 jar 设成 444 并且目录设成 555。**
      // scrcpy-server 启动时会 unlinkSelf（删自己），目录可写就删得掉 ——
      // 然后下一次启动就 Aborted，而报错只有一句「Aborted」，极难定位。
      // 这个坑代码注释里写着，但实现一直用 chmod 777 目录，等于没防。
      await shell(`chmod 444 ${REMOTE_JAR} 2>/dev/null; chmod 555 ${REMOTE_DIR} 2>/dev/null`);
    return { ok: true, existed: true, remote: REMOTE_JAR };
  }

  const p = await adb(['push', local, REMOTE_JAR], 120000);
  if (!p.ok) return { ok: false, hint: `推送 jar 失败：${p.err}` };
  // 文件本身设只读（防误改），目录保持可写（否则下次升级又会失败）
  // **必须把 jar 设成 444 并且目录设成 555。**
      // scrcpy-server 启动时会 unlinkSelf（删自己），目录可写就删得掉 ——
      // 然后下一次启动就 Aborted，而报错只有一句「Aborted」，极难定位。
      // 这个坑代码注释里写着，但实现一直用 chmod 777 目录，等于没防。
      await shell(`chmod 444 ${REMOTE_JAR} 2>/dev/null; chmod 555 ${REMOTE_DIR} 2>/dev/null`);
  return { ok: true, existed: false, remote: REMOTE_JAR, hint: have > 0 ? 'jar 版本已更新' : '' };
}

/** 列出当前的 displayId 集合，用于差集。 */
/**
 * 读屏 id 列表。
 * **查询失败时返回 null**，而不是空集合——空集和"屏真的没了"无法区分，
 * 早期版本因此把一次 adb 抖动当成"虚拟屏消失"，直接把正常屏拆了重建
 * （复核实测：单次失败 3.6 秒后重建、旧屏上 App 的上下文全丢）。
 */
async function displayIds() {
  const out = await shell(`dumpsys display 2>/dev/null | grep -oE "mDisplayId=[0-9]+" | sort -u`);
  if (!String(out || '').trim() || /error|not found|failed/i.test(String(out))) return null;
  return new Set(out.split('\n').map((s) => s.replace('mDisplayId=', '').trim()).filter(Boolean));
}

async function sfIds() {
  // 不要先 grep 再判空：grep 无匹配时输出为空，和"dumpsys 查询失败"长得一模一样，
  // 于是屏真的没了也会被当成"查询失败"，alive() 保守判活，start() 复用一块死屏，
  // 最后 am start --display 抛 SecurityException（性能测试那路实测踩到）。
  // 现在拿全量输出：只要里面有 Display 行，就说明 dumpsys 正常工作过，
  // 此时"没有 scrcpy 行"= 确实不存在虚拟屏，返回空集合。
  const out = await shell(`dumpsys SurfaceFlinger --display-id 2>/dev/null`);
  const text = String(out || '');
  if (!/Display\s+\d+/.test(text)) return null;   // 一行 Display 都没有 → 查询失败
  const ids = new Set();
  for (const line of text.split('\n')) {
    /* **DisplayHost 建的屏叫 "dsh-host"，不是 "scrcpy"**（2026-12-02）。
     *
     * 架构改造后屏由 DisplayHost 持有，SurfaceFlinger 里的 displayName
     * 是 "dsh-host"。只认 scrcpy 的话，这块屏的 sfId 永远拿不到，
     * 后续 screencap / 截图全都会失败。
     *
     * 认三种：
     *   scrcpy    —— 老的 new_display 路径
     *   dsh-host  —— 新的 DisplayHost 路径
     */
    if (!/scrcpy|dsh-host/i.test(line)) continue;
    const m = line.match(/Display\s+(\d+)/);
    if (m) ids.add(m[1]);
  }
  return ids;   // 空集合 = 确实没有 scrcpy 虚拟屏，不是查询失败
}

/* ═══ 虚拟屏状态持久化 ═══
 *
 * 为什么必须做：state 是进程内的。DSH 引擎重启、插件热重载、或者任何一个
 * 新 Node 进程调工具时，state.displayId 都是 null → alive() 直接判死 →
 * start() 又建一块新屏。
 *
 * 实机表现（用户报的）：
 *   · display 号一路涨：448 → 452 → 453 → 457 → 460
 *   · framesrv/悬浮窗还指着旧屏 → 画面看起来"变成前台画面"
 *   · 屏越积越多，stop 也停不对
 *
 * 修法：把 displayId/sfId/scid 写盘，模块加载时读回来。
 */
const VD_STATE_FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen', 'vdisplay.json');
/* **墓碑单独一个文件**（2026-12-04 复核）：它原来放在 vdisplay.json 里，
 * 任何进程的一次普通落盘都会把它写成 0 抹掉，正好破坏它要防的那个场景。 */
const VD_STOPPING_FILE = join(dirname(VD_STATE_FILE), 'stopping.json');
/* 每块屏各自记录「我从盘上读过没有」（原来是全局一个，多屏时互相挡）。 */

/* **上一块屏上有过哪些 App**（2026-12-04 加，实测发现恢复功能从来不生效）。
 *
 * 现场：建屏投计算器 → 输入 789 → vdisplay_stop → vdisplay_start →
 * 新屏上出现的是「设置」，计算器没回来，789 也没了。
 *
 * 根因：`stop()` 结尾把 `state.launchedPkgs = []` 清掉了，
 * 而 `start()` 里的自动恢复读的就是这个列表 —— 关了屏，恢复清单就没了，
 * 于是「关屏→重建→拉回」在**同一个 daemon 进程里永远不可能生效**。
 * 注释里写它只服务于「daemon 崩溃后重启」（那时从磁盘读得到），
 * 但用户要的是主动关屏再重建也能回来。
 *
 * 修法：关屏时把清单挪到这个模块级变量，不清空；
 * start() 恢复时优先用它。`launchedPkgs` 仍只表示「当前屏上有什么」。
 */
/* **恢复清单现在是每块屏自己的**（2026-12-04 复核：原来是模块级全局，
 * 池里 A 屏关掉后的清单会被 B 屏拿去恢复）。字段定义在 makeState 里。 */
let _baseNeedsRecovery = null;   // needsRecovery 的加载基线（单个字段，跟活动上下文走）

/**
 * 读状态文档，统一成 `{ version: 2, screens: { [key]: snapshot } }`。
 *
 * 旧格式是平铺的一份快照，读到时迁成 `screens.default`，不丢数据。
 * 所有读写都经过这里，格式只有一个出口。
 */
function readStateDoc() {
  try {
    const j = JSON.parse(readFileSync(VD_STATE_FILE, 'utf8'));
    if (j && j.screens && typeof j.screens === 'object') return { version: 2, screens: j.screens };
    if (j && typeof j === 'object') return { version: 2, screens: { default: j } };  // 旧格式迁移
  } catch { /* 没有或读坏了 */ }
  return { version: 2, screens: {} };
}

/** 这块屏在状态文件里的键。 */
function screenKey() { return state.screenId || 'default'; }

function loadPersistedState() {
  if (state._stateLoaded) return;
  state._stateLoaded = true;
  try {
    const j = readStateDoc().screens[screenKey()];
    /* **恢复相关的字段要在 displayId 判断之外读**（2026-12-04）：
     * 屏意外丢失时文件里 displayId 是空的，但恢复清单和 needsRecovery 正是
     * 这时候才最需要。放在 if (j.displayId) 里面等于永远读不到。 */
    if (j) {
      if (Array.isArray(j.lastScreenPkgs)) {
        state.lastScreenPkgs = j.lastScreenPkgs.filter((x) => typeof x === 'string' && x);
        state.lastScreenPkgsAt = j.lastScreenPkgsAt || 0;
      }
      state.needsRecovery = Boolean(j.needsRecovery);
      state.needsRecoveryAt = j.needsRecoveryAt || 0;
      state.needsRecoveryBase = state.needsRecovery;
      state.lastScreenPkgsBase = JSON.stringify(state.lastScreenPkgs);
    }
    if (j && j.displayId) {
      /* 陈旧 byHost 从这里进来，必须留痕：事后才知道「这个标志是哪次读盘带来的」。 */
      diag('state', 'slot-load', {
        key: screenKey(), displayId: j.displayId, byHost: Boolean(j.byHost),
      });
      state.displayId = j.displayId;
      state.sfId = j.sfId || null;
      state.scid = j.scid || null;
      /* **port 也要恢复**（2026-12-01 修）：没有它 reconnectControl 直接 return false，
       * 控制通道连不上 → videoReader 不建 → burst 报「视频流没接上」。
       */
      state.port = j.port || null;
      state.byHost = Boolean(j.byHost);
      /* 把上次屏上的 App 列表读回来，重建时用来恢复 */
      if (Array.isArray(j.launchedPkgs)) {
        state.launchedPkgs = j.launchedPkgs.filter((x) => typeof x === 'string' && x);
      }
      /* 关屏后留下的恢复清单（2026-12-04）：上面已经读过了 */
      if (j.width) state.width = j.width;
      if (j.height) state.height = j.height;
      state.startedAt = j.startedAt || 0;
    }
  } catch { /* 没有或读坏了就算了 */ }
}

/* **同步小睡**：save 是同步函数，等锁时不能 await。
 * Atomics.wait 在 Node 主线程可用（本机实测），不占 CPU。 */
const _sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function syncSleep(ms) { try { Atomics.wait(_sleepBuf, 0, 0, ms); } catch { /* 不支持就忙等 */ } }

/**
 * 在状态文件锁里执行 fn（2026-12-04 复核建议）。
 *
 * 时间戳合并解决了「旧内存覆盖新值」，但「读-合并-写」本身不是原子的：
 * 两个进程可能都读完再各自写，后 rename 的那个就算旧也赢。
 * 加一把 O_EXCL 锁把这段临界区串起来。
 *
 * 拿不到锁时**仍然执行** fn：宁可偶尔有一次非原子写，也不能因为锁写不进去
 * 就整份状态不落盘。锁是改善，不是前置条件。
 */
function withStateLock(fn) {
  const lockPath = VD_STATE_FILE + '.lock';
  try { mkdirSync(dirname(lockPath), { recursive: true }); } catch { /* ignore */ }
  for (let i = 0; i < 40; i += 1) {
    try {
      const fd = openSync(lockPath, 'wx');
      /* **锁带所有权 token**（2026-12-04 复核 #3）：只按路径解锁的话，
       * 一旦锁被判定陈旧、被别人重建，持有者收尾时会把别人的锁删掉，
       * 于是第三个进程也能进来。 */
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try { writeSync(fd, JSON.stringify({ pid: process.pid, token })); } finally { closeSync(fd); }
      try { return fn(); } finally {
        try {
          const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
          if (cur?.token === token) unlinkSync(lockPath);
        } catch { /* 锁已经不在或不是自己的，不动 */ }
      }
    } catch (e) {
      if (e?.code !== 'EEXIST') return fn();   // 锁不可用（只读目录等）：照常写
      /* 陈旧锁：持有者已死，或超过 5 秒（正常临界区只有几毫秒） */
      try {
        let pid = 0;
        try { pid = Number(JSON.parse(readFileSync(lockPath, 'utf8'))?.pid) || 0; }
        catch { pid = Number(readFileSync(lockPath, 'utf8').trim()) || 0; }   // 兼容旧格式
        let alive = false;
        if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
        const age = Date.now() - statSync(lockPath).mtimeMs;
        /* 只在持有者确实死了、或锁老得离谱（60 秒）时才接管：
         * 5 秒在慢设备上可能短于一次 fsync+rename（复核 #3）。 */
        if (!alive || age > 60000) { try { unlinkSync(lockPath); } catch { /* ignore */ } continue; }
      } catch { /* 锁文件刚被删，下一轮重试 */ }
      syncSleep(15);
    }
  }
  return fn();   // 等太久就不等了，保证数据能写出去
}

function savePersistedState() {
  return withStateLock(savePersistedStateUnlocked);
}

function savePersistedStateUnlocked() {
  try {
    mkdirSync(dirname(VD_STATE_FILE), { recursive: true });
    /* 读整份文档，只改自己这块屏的槽位（2026-12-04 状态模型改造）。
     * 合并逻辑仍然按字段比较，但作用范围从「整个文件」缩到「这一个 key」。 */
    const doc = readStateDoc();
    const key = screenKey();
    const disk = doc.screens[key] || null;
    if (disk) {
      if (state.needsRecoveryBase !== null && state.needsRecovery === state.needsRecoveryBase) {
        /* 本进程没改过 → 盘上的说了算 */
        state.needsRecovery = Boolean(disk.needsRecovery);
        state.needsRecoveryAt = Number(disk.needsRecoveryAt) || 0;
      } else {
        /* 本进程改过 → 用自己的值，时间戳至少比盘上新 1（时钟回拨也单调） */
        state.needsRecoveryAt = Math.max(Date.now(), (Number(disk.needsRecoveryAt) || 0) + 1, state.needsRecoveryAt || 0);
      }
      state.needsRecoveryBase = state.needsRecovery;

      const _diskPAt = Number(disk.lastScreenPkgsAt) || 0;
      if (state.lastScreenPkgsBase !== null && JSON.stringify(state.lastScreenPkgs) === state.lastScreenPkgsBase) {
        state.lastScreenPkgs = Array.isArray(disk.lastScreenPkgs) ? disk.lastScreenPkgs : [];
        state.lastScreenPkgsAt = _diskPAt;
      } else {
        state.lastScreenPkgsAt = Math.max(Date.now(), _diskPAt + 1, state.lastScreenPkgsAt || 0);
      }
      state.lastScreenPkgsBase = JSON.stringify(state.lastScreenPkgs);
    }
    doc.screens[key] = {

      displayId: state.displayId, sfId: state.sfId, scid: state.scid,
      /* byHost 一起落盘：它决定 stop() 时要不要销毁 DisplayHost 的屏，
       * 弄错就会留下无人认领的孤儿屏（2026-12-07 现场：宿主 551、文件 553）。 */
      /* **port 必须持久化**（2026-12-01 修）。
       *
       * 原来漏了它，导致一个连锁故障：
       *   1. 进程重启（引擎重启 / 插件热重载）
       *   2. start() 走复用分支，读到 displayId 就返回
       *   3. 调 reconnectControl() → 检查 `!state.port` → **直接 return false**
       *   4. 控制通道没连上 → videoReader 没建 → vdisplay_burst 报
       *      「视频流没接上（屏可能没起）」，但屏明明在跑
       *
       * 这个 bug 很难看出来，因为：
       *   · reconnectControl 的失败被 try/catch 吞掉了
       *   · 返回值里 controlChannel:false 也没人检查
       */
      port: state.port,
      /* **记下屏是谁建的**（2026-12-02）：daemon 重启后要能认出
       * 「这块是 DisplayHost 的屏，杀 scrcpy 不会丢」，据此决定恢复策略。
       */
      byHost: Boolean(state.byHost),
      /* **记下屏上有哪些 App**（2026-12-02 加）。
       *
       * 用途：屏重建后要能把这些 App 拉回来。
       * 之前没存，于是 daemon 重启后完全不知道屏上原本有什么，
       * 只能让调用方重新 vdisplay_launch。
       */
      launchedPkgs: [...(state.launchedPkgs || [])],
      /* 「正在主动关屏」的墓碑（2026-12-04 对抗审查 H3）：别的进程据此跳过 markLost */
      stoppingAt: state.stoppingAt || 0,
      /* **关屏后的恢复清单也要落盘**（2026-12-04）。
       *
       * 原来 `state.lastScreenPkgs` 只活在模块变量里：进程一旦死掉
       * （OOM / 引擎重启 / daemon 崩溃），恢复清单就没了，
       * 重建屏时完全不知道该把哪些 App 拉回来。
       * 现在跟其他状态一起原子写盘，重启后还能读回来。
       */
      lastScreenPkgs: [...(state.lastScreenPkgs || [])],
      lastScreenPkgsAt: state.lastScreenPkgsAt,
      /* 意外丢屏的标记：看门狗看到它就会重建（2026-12-04） */
      needsRecovery: Boolean(state.needsRecovery),
      needsRecoveryAt: state.needsRecoveryAt || 0,
      width: state.width, height: state.height, startedAt: state.startedAt,
      at: Date.now(),

    };
    const data = JSON.stringify(doc);
    try {
      const tmp = VD_STATE_FILE + '.tmp-' + process.pid;
      /* **fsync 再 rename**（2026-12-04 复核）：只 rename 不 fsync 时，
       * 掉电/重启可能得到 0 字节或旧内容。 */
      writeFileSync(tmp, data);
      try {
        const fd = openSync(tmp, 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      } catch { /* fsync 失败不丢原子性：内容已完整，照常 rename */ }
      renameSync(tmp, VD_STATE_FILE);
      try { const dfd = openSync(dirname(VD_STATE_FILE), 'r'); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch { /* 目录 fsync 尽力而为 */ }
      /* **落盘留痕**：只有「决定窗口生死」的字段变化时才记，避免每次落盘都写。 */
      {
        const _sig = String(state.displayId) + '|' + (state.byHost ? '1' : '0');
        if (globalThis.__vdLastSavedSig !== _sig) {
          globalThis.__vdLastSavedSig = _sig;
          diag('state', 'persist', { displayId: state.displayId, byHost: Boolean(state.byHost) });
        }
      }
    } catch (e) {
      // 原子写失败退回直接写 —— 宁可有一个极小概率的窗口，也不能完全不落盘
      writeFileSync(VD_STATE_FILE, data);
    }
  } catch { /* ignore */ }
}

function clearPersistedState() {
  /* 和 save 用同一把锁（2026-12-04 复核 S3）：不锁的话，clear 与另一个进程的
   * save 交错会把对方刚写的槽位覆盖掉。 */
  return withStateLock(clearPersistedStateUnlocked);
}

function clearPersistedStateUnlocked() {
  /* **只删自己那块屏的槽位**（2026-12-04）：整份删掉会把别的屏的
   * displayId 和恢复信息一起丢掉。空了才删文件。 */
  try {
    const doc = readStateDoc();
    delete doc.screens[screenKey()];
    if (Object.keys(doc.screens).length === 0) {
      rmSync(VD_STATE_FILE, { force: true });
    } else {
      const tmp = VD_STATE_FILE + '.tmp-' + process.pid;
      writeFileSync(tmp, JSON.stringify(doc));
      renameSync(tmp, VD_STATE_FILE);
    }
  } catch { /* ignore */ }
}

/**
 * 一块屏的完整上下文。
 *
 * **为什么改成工厂函数**：多屏需要 N 份独立的 state（各自的 displayId、sockets、
 * 截图缓存）。原来 `const state = {...}` 是模块级单例，148 处引用全都指着它。
 *
 * 改成「一个可切换的当前上下文」是改动最小的做法：
 *   · 所有 148 处 `state.xxx` 逻辑一行不用动
 *   · pool 切换时执行 `setActive(ctx)`，之后的调用自然作用在那块屏上
 *   · 没有并发问题，因为 daemon 已经把有副作用的命令串行化了
 */
/**
 * 清掉「上一次截图」留下的全部坐标基准。
 *
 * **必须一次清全 8 个字段。** 原来 stop() 只清 3 个（hash/path/imgWidth），
 * 漏了 lastShotRegion 和 lastShotImgHeight —— 于是 `shot(region) → stop → start → 点击`
 * 会拿上一块屏的 region 偏移和缩放比去换算，点歪（对抗审查 S15）。
 *
 * forget() 当时清了 region，stop() 没清，两处不一致本身就是 bug 的温床。
 */
function resetShotBasis() {
  state.lastShotHash = null;
  state.lastShotPath = null;
  state.lastShotImgWidth = 0;
  state.lastShotImgHeight = 0;
  state.lastShotW = 0;
  state.lastShotH = 0;
  state.lastShotRegion = null;
  state.lastShotCacheKey = null;
}

function makeState() {
  return {
  child: null,
  sockets: [],
  // 视频流解析状态（src/video.js）。以前 socket[0] 的数据是直接丢掉的，
  // 现在喂给它 —— 实测这条流是 720x1592 的 H.264，约 25fps。
  videoReader: null,
  scid: null,
  port: null,
  displayId: null,
  sfId: null,
  width: 720,
  height: 1280,
  startedAt: 0,
  lastShotHash: null,
  lastShotPath: null,
  lastShotImgWidth: 0,
  /* **以下字段原来没声明，靠隐式赋值挂在对象上**（2026-11-30 补）。
   *
   * 后果：新 ctx 里它们是 undefined，行为和「有值但为空」不同 ——
   * 比如 lastInputAt 是 undefined 时，兜底 ROI 会拿到 NaN，
   * framesrvPort 是 undefined 时，推流端口判断走错分支。
   * 多屏时更明显：两个 ctx 各自缺这些字段，行为不可预测。
   */
  lastShotImgHeight: 0,
  lastShotW: 0,
  lastShotH: 0,
  lastShotRegion: null,
  lastShotCacheKey: null,
  lastPkg: '',
  lastActivity: '',
  lastFocus: '',
  logPath: null,
  lastInputAt: 0,
  framesrvPort: null,
  lastInjectVia: '',
  systemDecorations: false,
  hwc: null,                                   // 建屏时请求的 hwc 值（'auto'/'on'/'off'）。
                                               // **之前没有这个字段**，导致 :292 的
                                               // `state.hwc !== hwc` 恒真 —— 复用一块
                                               // 已经开着 HWC 的屏时也会报"请求 hwc=on，实际 undefined"。
  /* **这块屏是不是 DisplayHost 持有的**（2026-12-02 架构改造）。
   *
   * true  = 屏由独立 Java 进程持有，杀 scrcpy 不会销毁它
   * false = 老的 new_display 路径，屏随 scrcpy 死
   */
  byHost: false,
  dpi: 320,                                    // 建屏时用的 dpi，池用来做身份金丝雀
  maxFps: 60,
  imePolicy: 'hide',
  launchedPkgs: [],
  /* 屏是**意外**没的（DisplayHost 被杀 / 被系统回收），不是用户主动关的。
   * 落盘后看门狗据此重建；用户 stop() 时清零。2026-12-04 加。 */
  needsRecovery: false,
  needsRecoveryAt: 0,   // needsRecovery 最后一次改变的时刻
  /* 关屏后的恢复清单（原来在模块级，多屏时会串） */
  lastScreenPkgs: [],
  lastScreenPkgsAt: 0,
  lastScreenPkgsBase: null,
  /* 这块屏在状态文件里的键。pool 建屏时设成 sd-N，独立屏是 'default'。
   * 没有它，多块屏只能共用同一个槽位、互相覆盖。 */
  screenId: null,
  _stateLoaded: false,        // 本上下文是否已经从盘上读过
  needsRecoveryBase: null,    // needsRecovery 的加载基线
  // HWC 虚拟屏：部分 Qualcomm 设备的 HWC 支持合成虚拟屏，能让 3D 游戏不再黑屏。
  // hwcPrev 记的是开启前的原值，hwcChanged 表示这次是不是我们改的——只恢复自己改过的。
  hwcPrev: null,
  hwcChanged: false,
  lastSizeCheckAt: 0,
  lastSizeDisplayId: null,
  /* 短 TTL 复用缓存：10 秒内已验证屏与编码器仍活着，避免每次 input/shot/text 重复全套 dumpsys。
   * stop()/forget()/markLost()/adb 失败/显式 forceCheck 立即失效。 */
  fastReuseAt: 0,
  fastReuseMeta: null,
};
}

/** 当前活动的屏幕上下文。pool 通过 setActive() 切换它。 */
let state = makeState();

/** 取出当前上下文（pool 用，用来保存/恢复） */
export function getActive() { return state; }

/**
 * 切换当前活动屏。
 * @param {object} ctx 之前的 getActive() 返回值，或新的 makeState()
 */
export function setActive(ctx) {
  state = ctx || makeState();
  /* 每块屏第一次变成活动上下文时，从它自己的槽位读回状态。 */
  try { loadPersistedState(); } catch { /* 读不到就用空状态 */ }
}

/** 新造一个空上下文（pool 建新屏时用） */
export function newContext() { return makeState(); }

/** 建一块私有虚拟屏。返回 {ok, displayId, sfId} */
/**
 * **重启编码器 —— 屏不动，只换一个 scrcpy 连上去**（2026-12-02）。
 *
 * 这是 DisplayHost 架构的核心价值：
 *   · 老的 new_display 模式：scrcpy 死 = 屏死，只能整个重建
 *   · 新架构：屏由 DisplayHost 持有，scrcpy 只是个编码器，
 *     死了就换一个新的连回同一块屏，App 和它的状态全都还在
 *
 * 做的事：
 *   ① 清掉旧的 forward 和 socket
 *   ② 用 `display_id=<现有屏>` 起一个新的 scrcpy
 *   ③ 建立 video + control 两条 socket
 *   ④ 重建 videoReader
 *
 * **不碰**：屏本身、屏上的 App、DisplayHost 进程。
 */
let _restarting = null;   /* 互斥：同一时刻只允许一个重启在跑 */

/**
 * **重建屏后，把上次屏上的 App 拉回来**（2026-12-02 加）。
 *
 * ## 为什么需要
 *
 * 屏是 scrcpy 建的，scrcpy 一死屏就没了（实测：daemon SIGKILL → 屏立刻消失）。
 * 屏没了，上面的 App Task 也被销毁，但**进程通常还活着**（`pidof` 能查到）。
 *
 * 用户的要求：
 *   「如果实在操作不了必须重新投屏，就把虚拟屏的应用放回后台，
 *     重建屏再拉回来尽可能不损失数据」
 *
 * ## 能保住什么、保不住什么
 *
 * 保得住：
 *   · 进程（PID 不变，内存里的数据、登录态、后台服务全在）
 *   · App 的数据（已写入磁盘的）
 *
 * 保不住：
 *   · Activity 的界面状态（滚动位置、输入框草稿、正在看的页面）
 *   · 因为 Task 被销毁了，重建必然走 onCreate 而不是 onResume
 *
 * 实测证据（子代理 + 我自己）：
 *   · 屏销毁 → PID 不变
 *   · am start --display 新屏 → PID 还是不变
 *   · 但 taskId 变了、ActivityRecord 变了 → 界面重建
 *
 * ## 实现要点
 *
 * 用 `mode: 'move'` 而不是 `fresh`：
 *   · move  → 不 force-stop，进程复用
 *   · fresh → 先 force-stop，进程重开，数据可能丢
 *
 * @param {number[]} pkgs 要恢复的包名列表（按顺序拉起）
 * @returns {Promise<{restored: string[], failed: string[], kept: string[]}>}
 */
export async function restoreApps(pkgs) {
  const list = (Array.isArray(pkgs) ? pkgs : []).filter((x) => typeof x === 'string' && x);
  const restored = [];
  const failed = [];
  const kept = [];

  if (!state.displayId) return { restored, failed, kept };

  for (const pkg of list) {
    try {
      /* 先看进程还在不在 —— 在的话 move 模式能复用，保住内存状态 */
      const pid = String(await shell(`pidof ${pkg} 2>/dev/null || true`)).trim();
      if (pid) kept.push(pkg);

      /* **必须是三个位置参数**（2026-12-04 修，实测抓到的真 bug）。
       *
       * `launch` 的签名是 `launch(pkg, activity, mode = 'move')`，
       * 而这里原来传的是对象 `launch({ pkg, mode: 'move' })` ——
       * 于是 pkg 变成了一个对象，拼进 `am start -n` 后是 `[object Object]`，
       * 必然失败。表现：关屏重建后 restored 恒为空、failed 里只有包名没有原因。
       *
       * 这个 bug 让「重建后把 App 拉回来」从写下的那天起就从来没生效过。
       */
      const r = await launch(pkg, undefined, 'move');
      if (r && r.ok) {
        restored.push(pkg);
      } else {
        failed.push(pkg + (r?.hint ? '：' + String(r.hint).slice(0, 60) : ''));
      }
      /* 每个 App 之间留 800ms，避免同时拉起多个把系统打爆
       * （2026-12-02 用户手机因为并发操作卡死过） */
      await sleep(800);
    } catch (e) {
      failed.push(pkg + '：' + String(e?.message || e).slice(0, 60));
    }
  }

  return { restored, failed, kept };
}


export async function restartEncoder() {
  /* **必须互斥**（2026-12-02 踩到）。
   *
   * 实测：start() 和并发的其它调用同时触发重启，
   * 两个 scrcpy 抢同一个 forward，互相把对方的 socket 踢掉，
   * 结果两个进程都死、屏还在但没编码器。
   */
  if (_restarting) return _restarting;
  _restarting = (async () => {
  let _videoMod = null;
  invalidateFastReuse('restartEncoder');
  const did = Number(state.displayId);
  if (!did) return { ok: false, why: '没有屏，无从重启编码器' };

  /* ① 清旧连接 */
  for (const sk of state.sockets || []) { try { sk?.destroy(); } catch { /* ignore */ } }
  state.sockets = [];
  if (state.child) { try { state.child.kill('SIGKILL'); } catch { /* ignore */ } state.child = null; }
  if (state.port) {
    try { await adb(['forward', '--remove', `tcp:${state.port}`]); } catch { /* ignore */ }
  }
  state.videoReader = null;

  /* ② 起新 scrcpy，display_id 连现有屏 */
  const scid = (1 + Math.floor(Math.random() * 0x7ffffffe)).toString(16).padStart(8, '0');
  const port = 28000 + Math.floor(Math.random() * 900);
  state.scid = scid;
  state.port = port;

  const target = await adbTarget();
  try {
    await adb(['forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`]);
  } catch (e) {
    return { ok: false, why: '建 forward 失败：' + (e?.message || e) };
  }

  const cmd = `CLASSPATH=${REMOTE_JAR} app_process / com.genymobile.scrcpy.Server ${SERVER_VER} `
    + `log_level=info tunnel_forward=true display_ime_policy=hide vd_system_decorations=false `
    + `display_id=${did} control=true audio=false scid=${scid}`;

  try {
    state.child = spawn(ADB, ['-s', target, 'shell', cmd], {
      detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    /* **必须消费 stdout/stderr**（2026-12-02 踩到）。
     *
     * 用 `stdio: ['ignore','pipe','pipe']` 却没人读，
     * 管道缓冲（64KB）填满后子进程写 stdout 会阻塞，
     * scrcpy 就不再干活 —— 表现是「进程起来了但 socket 0 字节，然后消失」。
     *
     * start() 里一直有这两行，我写 restartEncoder 时漏了。
     */
    if (state.child) {
      state.child.stdout?.on('data', () => {});
      state.child.stderr?.on('data', () => {});
      state.child.on('error', () => { state.child = null; });
      state.child.on('exit', (code) => { state.child = null; });
      state.child.unref?.();
    }
  } catch (e) {
    return { ok: false, why: 'spawn 失败：' + (e?.message || e) };
  }

  /* ③ 等 server listen 再连（串行 accept：video 先，control 后）
   *
   * **时序是关键**（2026-12-02 实测）：
   *   · 900ms  → 连上，video 收到 286517 字节 ✅
   *   · 2500ms → 连上，但 0 字节 ❌
   *
   * scrcpy 的串行 accept 有超时：第一条连上后等太久没等到第二条，
   * server 就自己退了（表现为「进程消失 + socket 能连但没数据」）。
   * 所以不能等太久，900~1200ms 是窗口。
   */
  await sleep(1000);

  /* **自己连 socket，不走 reconnectControl**（2026-12-02 踩到）。
   *
   * reconnectControl 内部有几个针对「复用旧屏」的假设
   * （比如重新建 adb forward、检查 socks 数量），
   * 在「刚起了一个新 scrcpy」这个场景下会把刚建好的隧道拆掉或跳过。
   *
   * 这里直接写最小连接逻辑，实测可用（video 收到 1.4MB）。
   */
  try {
    _videoMod = await import('./video.js');
    state.videoReader = _videoMod.createReader();
  } catch { /* ignore */ }

  const net = await import('node:net');
  const connectOne = (isVideo) => new Promise((res) => {
    const sk = net.connect(port, '127.0.0.1', () => res(sk));
    sk.on('error', () => res(null));
    if (isVideo) {
      const _myReader = state.videoReader;
      
      let _dbgBytes = 0;
      sk.on('data', (d) => {
        _dbgBytes += d.length;
        if (_dbgBytes % 100000 < d.length) console.error('[vd-restart] video 收到 ' + _dbgBytes + ' 字节');
        try { _videoMod.push(_myReader, d); } catch { /* ignore */ }
      });
    } else {
      sk.on('data', () => {});
    }
  });

  const a1 = await connectOne(true);
  await sleep(500);
  const a2 = await connectOne(false);
  const socks = [a1, a2].filter(Boolean);
  if (socks.length < 2) {
    for (const sk of socks) { try { sk.destroy(); } catch { /* ignore */ } }
    return { ok: false, why: '编码器起了但 socket 没连上' };
  }
  state.sockets = socks;
  console.error('[vd-restart] socket 已连: ' + socks.length + ' 条, port=' + port);

  savePersistedState();
  return { ok: true, displayId: did, port, scid };
  })().finally(() => { _restarting = null; });
  return _restarting;
}

const FAST_REUSE_TTL_MS = 10_000;

/** 清掉短 TTL 快速复用缓存。任何 stop/错误/丢屏都必须调用。 */
function invalidateFastReuse(reason = '') {
  try {
    if (state.fastReuseAt || state.fastReuseMeta) {
      state.fastReuseAt = 0;
      state.fastReuseMeta = null;
    }
  } catch { /* ignore */ }
}

function _rememberFastReuse(meta) {
  try {
    state.fastReuseAt = Date.now();
    state.fastReuseMeta = meta && typeof meta === 'object' ? { ...meta } : null;
  } catch { /* ignore */ }
}

/** 仅在活跃屏、短 TTL 内且请求配置兼容时返回缓存结果；任何不确定都返回 null 走深检。 */
function _tryFastReuse(o = {}) {
  try {
    if (!state || !state.displayId || !state.fastReuseAt || !state.fastReuseMeta) return null;
    if (o.forceCheck === true || o.fresh === true || state.needsRecovery) return null;
    if (Date.now() - state.fastReuseAt > FAST_REUSE_TTL_MS) { invalidateFastReuse('ttl'); return null; }
    const m = state.fastReuseMeta;
    if (!m.ok || Number(m.displayId) !== Number(state.displayId) || !m.controlChannel) return null;
    if (!Array.isArray(state.sockets) || state.sockets.length < 2) return null;
    if (o.width || o.height) return null;           // 显式尺寸走原来的复用/配置不一致检查
    if (Number(o.dpi || 320) !== Number(state.dpi || 320)) return null;
    if (o.systemDecorations !== undefined && Boolean(o.systemDecorations) !== Boolean(state.systemDecorations)) return null;
    if (o.hwc !== undefined && o.hwc !== 'auto' && String(o.hwc) !== String(state.hwc)) return null;
    if (Number(o.maxFps ?? 60) !== Number(state.maxFps ?? 60)) return null;
    if (String(o.imePolicy || 'hide') !== String(state.imePolicy || 'hide')) return null;
    const ori = o.orientation || 'auto';
    if (ori === 'landscape' && !(state.width > state.height)) return null;
    if (ori === 'portrait' && !(state.height > state.width)) return null;
    if (ori === 'square' && state.width !== state.height) return null;
    return {
      controlChannel: true, ok: true, displayId: state.displayId, sfId: state.sfId, reused: true,
      width: state.width, height: state.height,
      canHost: !!m.canHost, flags: m.flags || '', hwc: !!m.hwc,
      configMismatch: null, fastReuse: true,
    };
  } catch { return null; }
}

export async function start({ width = 0, height = 0, dpi = 320, systemDecorations = false, orientation = 'auto', hwc = 'auto', maxFps = 60, imePolicy = 'hide', forceCheck = false, fresh = false } = {}) {
  const explicitSize = width > 0 && height > 0;
  /* 10 秒内验证过的活跃屏直接复用缓存，跳过 wm size/僵尸扫描/alive/dhStatus/fl/fsync/ps。
   * forceCheck/fresh 或参数不匹配时走原来的深检路径。 */
  const _fast = _tryFastReuse({ width, height, dpi, systemDecorations, orientation, hwc, maxFps, imePolicy, forceCheck, fresh });
  if (_fast) return _fast;
  invalidateFastReuse('deep-start');
  try { shots.maybePruneShots(); } catch { /* 清理失败不影响建屏 */ }

  // **尺寸自动探测**：不传 width/height 时按物理屏比例生成同比例的虚拟屏。
  // 虚拟屏是合成的（scrcpy new_display），跟物理屏大小无关，但比例会影响 App 的
  // 布局判断（平板/手机模式、横竖屏）。写死 720x1280 在 9:19.4 的屏上窄 25%，
  // 少数 App 会进错布局。默认值从设备真实比例推，换手机也适用。
  if (!width || !height) {
    let pw = 0;
    let ph = 0;
    try {
      const r = await shell('wm size 2>/dev/null');
      const m = String(r || '').match(/(\d+)x(\d+)/);
      if (m) { pw = Number(m[1]); ph = Number(m[2]); }
    } catch { /* 拿不到就用兜底 */ }
    if (pw > 0 && ph > 0) {
      // 宽度基准 720，长边不超过 1600（太高的屏会拖慢截图和编码）
      const scale = Math.min(720 / pw, 1600 / ph);
      width = Math.max(320, Math.round(pw * scale));
      height = Math.max(320, Math.round(ph * scale));
    } else {
      width = 720; height = 1280;
    }
  }

  // 处理 orientation 参数：landscape 时自动交换宽高
  let finalWidth = width;
  let finalHeight = height;
  if (orientation === 'landscape') {
    // 横屏：确保宽 > 高
    if (width < height) {
      finalWidth = height;
      finalHeight = width;
    }
  } else if (orientation === 'portrait') {
    // 竖屏：确保高 > 宽
    if (width > height) {
      finalWidth = height;
      finalHeight = width;
    }
  } else if (orientation === 'square') {
      /* **正方形：旋转不变的尺寸。**
       *
       * 虚拟屏带 FLAG_ROTATES_WITH_CONTENT —— App 强制横屏时屏的**尺寸会真的变**
       * （720×1592 → 1592×720），而取帧服务的镜像是建的时候定死的，
       * 结果投横屏游戏时画面挤在顶部一条、其余全黑（2026-11-20 实测）。
       *
       * 720×720 转 90° 还是 720×720，**尺寸不变**，从根上绕开这个问题。
       *
       * 边长取「短边」再夹在 720~1080：太小横屏游戏看不清，太大拖慢编码。
       */
      /* **边长 1080px，不是短边。**
       *
       * dpi 320 时 dp = px/2：
       *   720×720   = 360dp  ⚠️ 低于「正常屏」门槛 470dp，部分 App 进小屏布局
       *   1080×1080 = 540dp  ✅ 高于 470dp、低于平板门槛 600dp —— 唯一两边都安全
       *   1280×1280 = 640dp  ⚠️ 触发 sw600dp，微信/Chrome/设置切平板双栏
       *
       * 之前按「短边」算，720 宽的屏上会给出 720×720，正好踩进风险区。
       * 调用方显式传了 width/height 就尊重它（夹在 720~1080）。
       */
      const side = explicitSize
        ? Math.min(1080, Math.max(720, Math.min(width, height)))
        : 1080;
    finalWidth = side;
    finalHeight = side;
  }
  // 如果 orientation 是具体数值（旋转角度），这里暂时不处理，
  // 因为 scrcpy new_display 不直接支持旋转参数，只支持尺寸。
  // 旋转由 App 自己根据屏幕尺寸判断（横屏 App 看到宽>高的屏会自动横屏）。
  if (state.displayId) {
    /* **旧版这里有一段「建屏前清残留」，已删除**（2026-12-02）。
     *
     * 它的结构有两个致命问题：
     *   ① 条件 `nLeft > 0 && !state.displayId` 写在 `if (state.displayId)`
     *      内部 → **恒为 false，从未执行过**（子代理审查 F1 记录）
     *   ② 万一真的执行，`pkill -9 -f 'framesrv.Main --display='`
     *      **会杀掉设备上所有 framesrv** —— 多屏场景下是灾难
     *
     * 真正要防的「新屏建出来是 state OFF」问题，
     * 根源是「有别的虚拟屏在占用显示资源」，
     * 应该在池子层面判断（pool 有几块屏），而不是无条件 pkill。
     */

  /* **检测僵尸屏：有 DisplayInfo 但没对应进程。**
   *
   * 2026-11-27 抓到现场：scrcpy 进程死了，但它建的 VirtualDisplay
   * 还挂在系统里（state OFF），dsh-frames 一直镜像它 → 用户看到黑屏。
   * 特征：ps 查不到 app_process，但 get-displays 还报着那块屏。
   *
   * 处理：杀干净重来。这是唯一能自愈的办法 ——
   * 因为进程已经没了，没有别的途径能 release 那个 VirtualDisplay。
   */
  try {
    const _gd = await shell('cmd display get-displays 2>/dev/null | grep -oE "displayId [0-9]+" | wc -l');
    const _nDisp = Number(String(_gd || "0").trim());
    if (_nDisp > 1) {   // 除主屏外还有别的屏
      const _ps = await shell("ps -A -o NAME 2>/dev/null | grep -c app_process");
      const _nProc = Number(String(_ps || "0").trim());
      if (_nProc === 0) {
        /* 有屏但没进程 = 全是僵尸屏 */
        console.error("[vd] 发现 " + (_nDisp - 1) + " 块僵尸屏（无进程持有），清掉");
        await shell("pkill -9 -f 'framesrv.Main' 2>/dev/null; "
          + "pkill -9 -f 'com.genymobile.scrcpy.Server' 2>/dev/null; true");
        await sleep(1500);
      }
    }
  } catch { /* 检测失败就按原样继续 */ }

  /* **只要屏还活着就复用，配置不同只提示不重建。**
     *
     * 以前的逻辑只比较 systemDecorations，尺寸/DPI/方向全不比 —— 于是：
     *   · 有人显式建了带装饰的屏，别处一句 start()（默认 false）就把它拆了，
     *     屏上的 App 一起没了，工具还报"就绪"
     *   · 更糟的是 forget() 不清 hwcPrev，重建时 getprop 已经是 1，
     *     于是 hwcPrev 被记成 '1'，stop 时又恢复成 1，全局 HWC 残留到重启
     *
     * 现在的取舍：**拆掉一个正在用的屏，代价远大于配置和请求不一致**。
     * 所以活着就复用，把差异如实说出来，让调用方自己决定要不要 stop 再建。
     */
    // **复用检查带 1.5 秒 TTL**：连着截图时省掉 3 次 dumpsys（实测省 ~250ms/次）。
    const nowReuse = Date.now();
    const reuseFresh = lastReuseResult && (nowReuse - lastReuseCheckAt) < REUSE_TTL_MS;
    const isAlive = reuseFresh ? lastReuseResult.alive : await alive();
    if (!reuseFresh) { lastReuseCheckAt = nowReuse; lastReuseResult = { alive: isAlive }; }
    /* **归属校验：屏号存在不等于这块屏是我们的**（2026-12-07 对抗审查指出）。
     *
     * 实测过的现场：DisplayHost 持 551、状态文件却指向已死的 553，
     * 而 alive() 只查「553 在不在」，查不到就放行到别处去。
     * 更危险的是反过来：槽位里存着别的会话的屏号时，alive() 一样返回 true，
     * 之后 input/launch/shot 全打在别人的屏上。
     *
     * 这里只做**非破坏性**核对：DisplayHost 自己报了它持有的屏号，
     * 与槽位不一致时就认领（用宿主的号，它才是真的），
     * **绝不销毁任何屏** —— 多会话下销毁会杀掉别人的屏。
     */
    if (isAlive && state.byHost) {
      try {
        const dh = await import('./disphost.js');
        const hs = await dh.status();
        if (hs && hs.ok && hs.ready && Number(hs.displayId) > 0
            && Number(hs.displayId) !== Number(state.displayId)) {
          const was = state.displayId;
          state.displayId = Number(hs.displayId);
          try { savePersistedState(); } catch { /* 落盘失败不影响本次复用 */ }
          diag('state', 'adopt-host-display', { from: was, to: state.displayId });
        }
      } catch { /* 查不到宿主就按原样走，不因此拆屏 */ }
    }
    if (isAlive) {
      const fl = reuseFresh && lastReuseResult.fl
        ? lastReuseResult.fl
        : await shell('dumpsys display 2>/dev/null | grep -E "DisplayDeviceInfo.*(scrcpy|dsh-host)" | head -1');
      if (!reuseFresh) lastReuseResult.fl = fl;
      /* **要用旋转后的尺寸比，不是请求的原始尺寸。**
       *
       * 2026-11-23 审查抓到：state.width/height 存的是 finalWidth/finalHeight
       * （已经按 orientation 换过），但这里拿 width/height（旋转前）去比 ——
       * 于是横屏屏每次 start() 都误报「请求 720x1592，实际 1592x720」，
       * 用户看到一个不存在的配置不一致警告，以为屏坏了。
       */
      const wantW = finalWidth || width; const wantH = finalHeight || height;
      const diff = [];
      if (wantW && wantH && (wantW !== state.width || wantH !== state.height)) {
        diff.push(`请求 ${wantW}x${wantH}，实际 ${state.width}x${state.height}`);
      }
      if (state.systemDecorations !== systemDecorations) {
        diff.push(`请求 decorations=${systemDecorations}，实际 ${state.systemDecorations}`);
      }
      if (state.hwc !== hwc && hwc !== 'auto') {
        diff.push(`请求 hwc=${hwc}，实际 ${state.hwc}`);
      }
      /* **复用成功就说明屏是好的，意外丢屏的标记该清了**（2026-12-04 对抗审查 H1）。
       * 不清的话：重建过程中进程死掉 → 重启后同时读到 displayId 和 needsRecovery
       * → 看门狗请求 start → 走复用分支 → 又原样写回 true → 每 5 分钟循环一次，
       * 每次还会重新自检并可能换掉屏上的前台 App。 */
      state.needsRecovery = false; state.needsRecoveryAt = Date.now();
      savePersistedState();   // 复用也刷新一下，保证文件里的值是最新的
      /* **复用路径必须补连控制通道。**
       * 新进程（引擎重启/插件热重载）第一次调工具会走到这里，
       * 而 sockets 是进程内状态 —— 不重连的话 hold/multitouch/中文 paste 全废。 */
      let ctrlOk = false;
      /* **DisplayHost 屏活着，但编码器（scrcpy）可能已经死了**
       *（2026-12-02 架构改造后必须加）。
       *
       * DisplayHost 把屏的命和 scrcpy 的命解耦了 —— 这是好事，
       * 但也带来一个新情况：屏还在，编码器没了。
       *
       * 原来复用分支只看「屏活不活」，屏活就直接返回成功。
       * 现在屏由 DisplayHost 持有，它几乎永远活着，
       * 于是 scrcpy 死了也照样报「✅ 虚拟屏就绪」，
       * 而视频流、burst、OCR 全都拿不到新帧（读的是旧缓冲残帧）。
       *
       * 修法：复用前检查 scrcpy 进程在不在。不在就重启一个编码器连回同一块屏。
       */
      if (state.byHost && state.displayId) {
        let _encAlive = false;
        try {
          const _psOut = await shell(
            /* **引号要拼对**：原来写成了 `grep 'scid=' + state.scid + '`，
             * 字符串拼接跑进模板字符串里面了，实际 grep 的是字面量，
             * 永远匹配不到 → 每次 start 都误判「编码器没了」并重启。
             */
            `ps -A -o ARGS 2>/dev/null | grep 'scid=${state.scid}' | grep -v grep`,
          );
          _encAlive = String(_psOut || '').includes('scrcpy');
        } catch { _encAlive = false; }
      
        if (!_encAlive) {
          console.error('[vd] 屏在但编码器没了，重启 scrcpy 连回 displayId=' + state.displayId);
          try {
            await restartEncoder();
            console.error('[vd] 编码器已重启');
          } catch (e) {
            console.error('[vd] 编码器重启失败: ' + (e?.message || e));
          }
        }
      }
      try { ctrlOk = await reconnectControl(); } catch { /* ignore */ }
      /* **displayId 为空就别假装成功**（2026-12-02 修）。
       *
       * 用户实测踩到：输出 `✅ 虚拟屏就绪，displayId=null`，
       * 后面所有截图/OCR/点击都基于 null，一路歪到底。
       *
       * 触发条件：状态文件被删（清理脚本），进程内 state 也没恢复，
       * 但 alive() 判活误以为「有屏」→ 走了复用分支。
       */
      if (state.displayId == null || state.displayId === '') {
        return {
          ok: false,
          hint: '复用屏时发现 displayId 丢了（状态文件可能被删）。'
            + ' 先 vdisplay_stop 清理，再 vdisplay_start 重建。',
          needsRestart: true,
        };
      }

    const _flagsStr = (fl.match(/FLAG_[A-Z_]+/g) || []).join(' ');
    const _canHostR = (/FLAG_OWN_CONTENT_ONLY/.test(fl) && /FLAG_OWN_FOCUS/.test(fl))
      || Boolean(state.launchedPkgs && state.launchedPkgs.length);
    const _hwcR = (await shell('getprop debug.sf.enable_hwc_vds').catch(() => '')).trim() === '1';
    _rememberFastReuse({ ok: true, displayId: state.displayId, controlChannel: ctrlOk,
      canHost: _canHostR, flags: _flagsStr, hwc: _hwcR });
    return {
        controlChannel: ctrlOk,
        ok: true, displayId: state.displayId, sfId: state.sfId, reused: true,
        width: state.width, height: state.height,
        /* **canHost 不能只看 flag**（2026-12-02 修）。
         *
         * 实测踩到：复用一个明明能跑计算器的屏，却报
         * 「⚠️ 这块屏不能托管 App（缺 OWN_CONTENT_ONLY 或 OWN_FOCUS）」。
         *
         * 查下来：这块屏的 flags 里**根本没有**这两个（只有
         * PRESENTATION/TRUSTED/OWN_DISPLAY_GROUP/ALWAYS_UNLOCKED/TOUCH_FEEDBACK_DISABLED），
         * 但计算器在上面跑得好好的 —— 说明这个判据是错的。
         *
         * 现在改成：**有 OWN_CONTENT_ONLY/OWN_FOCUS 就说能；
         * 没有的话不武断说"不能"，而是看屏上有没有正在跑的任务。**
         * 有任务 = 能托管（这是最直接的证据）。
         */
        canHost: _canHostR,
        flags: _flagsStr,
        hwc: _hwcR,
        // 配置和请求不一致时明确告诉调用方，不要假装按请求建了
        configMismatch: diff.length ? diff.join('；') : null,
      };
    }
    // 走到这里说明记着有屏但实际已经没了（server 被回收 / adb 断开 / 被 pkill），
    // 或者是调用方明确要换配置。清干净重来，别继续报"已就绪"骗调用方。
    forget('旧屏已失效，重建');
  }

  /* 新屏（或失效后重建）不继承旧 App 的焦点缓存；复用分支保留现有缓存，
   * 避免 shot() 复用屏时把刚拿到的包名清成 unknown。stop() 也会清一次。 */
  state.lastPkg = '';
  state.lastActivity = '';
  state.lastFocus = '';

  const jar = await ensureJar();
  if (!jar.ok) return { ok: false, hint: jar.hint };

  // 权限前提：shell 必须有 ADD_TRUSTED_DISPLAY（本机有，Pixel 没有）
  const perm = await shell(`dumpsys package com.android.shell 2>/dev/null | grep -c "ADD_TRUSTED_DISPLAY: granted=true"`);
  if (Number(perm.trim()) === 0) {
    return { ok: false, hint: '这台机器的 com.android.shell 没有 ADD_TRUSTED_DISPLAY 权限，私有虚拟屏起不来（scrcpy 官方 issue #5523）。这条路只在一部分机型上可用。' };
  }

  // displayIds/sfIds 查询失败会返回 null，这里兜底成空集合（start 时还没有旧屏可比）
  const before = (await displayIds()) || new Set();
  const beforeSf = (await sfIds()) || new Set();

  // scid 会被 scrcpy 用 Integer.parseInt(radix 16) 解析，必须是**有符号 32 位**内的正整数。
  // 用 0xffffffff 随机会得到 cd7bccd6 这种超范围值，server 直接 NumberFormatException 退出（踩过）。
  // ---- HWC 虚拟屏（让 3D 游戏不再黑屏）----
  // 背景：虚拟屏默认走 GPU 软件合成，SurfaceView 拿不到硬件叠加层 → 3D 游戏全黑。
  // 实测 REDMAGIC NX809J（Adreno 8 Gen 3）：vendor.display.vds_allow_hwc=1 但
  // debug.sf.enable_hwc_vds=0，把它置 1 后王者荣耀在虚拟屏正常渲染。
  //
  // 这是**全局** SurfaceFlinger 属性，会影响整台设备，所以：
  //   1. 只在硬件声明支持（vds_allow_hwc=1）时才开，不盲开；
  //   2. 记下原值，stop() 时只恢复我们自己改过的那种；
  //   3. 任何一步失败都静默降级，不能因为开不了 HWC 就建不了屏。
  // 它是 debug.* 属性，重启设备自动复原，不会留下永久改动。
    /* **不设 debug.sf.enable_hwc_vds。**（2026-11-24 彻底删除）
     *
     * 这里原来会在 vendor.display.vds_allow_hwc=1 的设备上 setprop
     * debug.sf.enable_hwc_vds 1，号称能让 3D 游戏在虚拟屏正常渲染。
     *
     * 2026-11-24 实测证明**它根本没用，而且是最危险的暴露面**：
     *
     *   ① 没用：SurfaceFlinger 已连续运行 17 天 12 小时（从未重启），
     *      而这个属性在 AOSP 里是 SF **构造函数里读一次**。
     *      实测把它置 1 后，dumpsys SurfaceFlinger 里相关状态变化 = 0 处。
     *      （早期那句「置 1 后王者荣耀正常」的记录，中间大概率还变了别的变量。）
     *
     *   ② 危险：**普通 App 零权限就能读它**。实测用 com.dsh.overlay
     *      （普通 App uid 10895）反射 SystemProperties.get 直接读到 0→1 的变化。
     *      这个属性名里直接写着 vds（virtual displays）——
     *      QQ 这类反作弊读一眼就知道「这台机器在开虚拟屏」。
     *
     * 一个没用的属性，换来 App 可读的铁证，不值得。
     * 真要开 HWC（且确认 SF 支持运行期切换），再作为显式选项加回来，
     * 并且必须先证明它对渲染真的有作用。
     */
    if (hwc === 'off') {
      // 只保留「用户明确要求关闭」的语义，不做任何 setprop
    }

  /* ═══ **先让 DisplayHost 建屏，scrcpy 只当编码器** ═══
   *（2026-12-02 架构改造）
   *
   * **为什么改**：原来屏是 scrcpy 用 `new_display` 建的，
   * 生命周期绑死在 scrcpy 进程上。scrcpy 一退出（daemon 重启、
   * 网络抖动、EPIPE 写失败），VirtualDisplay.release() 就被调用，
   * 屏直接消失。AI 那边表现是「屏还在但看不到画面」。
   *
   * **现在**：DisplayHost（独立 Java 进程）持有屏，
   * scrcpy 用 display_id= 连它，只负责编码推流。
   * scrcpy 崩了 → 重启重连即可，屏和 App 全都还在。
   *
   * **降级**：DisplayHost 起不来就退回 new_display 老路。
   */
  /* ═══ **先让 DisplayHost 建屏，scrcpy 只当编码器** ═══
   *（2026-12-02 架构改造）
   *
   * **为什么改**：原来屏是 scrcpy 用 `new_display` 建的，
   * 生命周期绑死在 scrcpy 进程上。scrcpy 一退出，`VirtualDisplay.release()`
   * 就被调用，屏直接消失。
   *
   * **现在**：DisplayHost（独立 Java 进程）持有屏，
   * scrcpy 用 display_id= 连它，只负责编码推流。
   * scrcpy 崩了 → 重启重连即可，屏和 App 全都还在。
   *
   * **顺序很重要**（2026-12-02 对抗审查抓到）：
   * 原来 `before` 集合在建屏**之前**取，DisplayHost 复用时那块屏
   * 已经在 before 里 → 差集为空 → 白等 20×400ms = 8 秒，
   * 然后报「没等到新屏」并**把刚起的 scrcpy 杀掉**。
   *
   * 现在：DisplayHost 成功后**直接赋值**，跳过差集轮询。
   */
  /* **建屏前必查宿主：宿主只要持有任何屏，就不许再建 scrcpy 屏**
   *（2026-12-07 对抗审查给出的根因）。
   *
   * 现场：宿主持 551，某次 start 因尺寸/异常降级，scrcpy 另建 553，
   * 槽位记成 553；进程没走 stop 就退出（空闲保留或崩溃）后 553 死掉，
   * 551 变成无人认领的孤儿，悬浮窗也就取不到画面。
   *
   * 所以这里不是「顺手收养」而是**硬门禁**：
   *   · 宿主有屏且尺寸一致、且不被其它槽位占用 → 认领
   *   · 宿主有屏但尺寸不一致 → 明确报错，让调用方先停屏
   *   · 宿主没屏 → 正常往下建
   * 只认领，绝不销毁（销毁会杀掉别的会话正在用的屏）。
   */
  let _hostDisplayId = 0;
  let _hostGate = null;      // 非空 = 必须中止建屏
  try {
    const dh0 = await import('./disphost.js');
    const hs0 = await dh0.status();
    const hostId = Number(hs0?.displayId) > 0 ? Number(hs0.displayId) : 0;
    const hostReady = Boolean(hs0?.ok && hs0?.ready && hostId > 0);
    console.error('[vd-TRACE] 宿主门禁: host=' + JSON.stringify(
      hs0 ? { ok: hs0.ok, ready: hs0.ready, id: hs0.displayId, w: hs0.width, h: hs0.height } : null
    ) + ' 请求=' + finalWidth + 'x' + finalHeight + ' 槽位=' + state.displayId);
    if (hostReady) {
      /* 归属检查：这块屏是不是已经被别的槽位认领了。 */
      let claimedElsewhere = null;
      try {
        const { readFileSync } = await import('node:fs');
        const doc = JSON.parse(readFileSync(VD_STATE_FILE, 'utf8'));
        for (const [k, v] of Object.entries(doc?.screens || {})) {
          if (k === screenKey()) continue;
          if (Number(v?.displayId) === hostId) claimedElsewhere = k;
        }
      } catch { /* 读不到就当没冲突 */ }
      const sizeOk = Number(hs0.width) === Number(finalWidth) && Number(hs0.height) === Number(finalHeight);
      if (claimedElsewhere) {
        _hostGate = `DisplayHost 手上的屏 ${hostId} 已被槽位「${claimedElsewhere}」占用`;
      } else if (sizeOk) {
        _hostDisplayId = hostId;
        diag('screen', 'adopt-host', { displayId: hostId, was: state.displayId || null });
        console.error('[vd] 认领宿主已有的屏 displayId=' + hostId);
      } else {
        _hostGate = `DisplayHost 已持有 ${hs0.width}x${hs0.height} 的屏（id=${hostId}），`
          + `本次请求 ${finalWidth}x${finalHeight}。`
          + 'DisplayHost 单实例，不能为一个请求再建一块 scrcpy 屏 —— 否则宿主屏会变孤儿。'
          + '需要换尺寸请先 vdisplay_stop。';
        diag('error', 'host-size-gate', {
          hostId, hostSize: hs0.width + 'x' + hs0.height, want: finalWidth + 'x' + finalHeight,
        });
      }
    }
  } catch { /* 查不到宿主就当没有，走正常建屏 */ }

  if (_hostGate) {
    /* **hint 必须一起给**：调用方（tools.js:113、2604）读的是 `.hint`，
     * 只给 why 会显示成「建屏失败：undefined」（2026-12-09 对抗审查指出）。 */
    return { ok: false, why: _hostGate, hint: _hostGate, hostGate: true };
  }

  try {
    const dh = await import('./disphost.js');
    const hr = await dh.ensure({ width: finalWidth, height: finalHeight });
    if (hr.ok && hr.displayId > 0) {
      _hostDisplayId = Number(hr.displayId);
      diag('screen', 'create-by-host', {
        displayId: _hostDisplayId, reused: Boolean(hr.reused),
        size: finalWidth + 'x' + finalHeight,
      });
      console.error('[vd] DisplayHost 建的屏: displayId=' + _hostDisplayId
        + (hr.reused ? '（复用）' : '（新建）'));
    } else {
      diag('screen', 'fallback-scrcpy', {
        why: String(hr.why || '未知').slice(0, 120), sizeMismatch: Boolean(hr.sizeMismatch),
        hostId: _hostDisplayId || null, slotDisplayId: state.displayId || null,
        byHostBefore: Boolean(state.byHost),
      });
      console.error('[vd] DisplayHost 不可用，退回 new_display: ' + (hr.why || '未知'));
    }
  } catch (e) {
    diag('screen', 'fallback-scrcpy', { why: 'exception: ' + String(e?.message || e).slice(0, 100) });
    console.error('[vd] DisplayHost 异常，退回 new_display: ' + (e?.message || e));
  }

  /* **DisplayHost 成功就立刻落定 displayId**，不让后面的差集轮询白等 */
  if (_hostDisplayId > 0) {
    console.error('[vd-TRACE] 设 displayId = ' + _hostDisplayId + ' (来自 DisplayHost)');
    state.displayId = _hostDisplayId;
    state.width = finalWidth; state.height = finalHeight;
    state.dpi = dpi;
    state.hwc = hwc;
    state.systemDecorations = systemDecorations;
    state.maxFps = maxFps;
    state.imePolicy = imePolicy;
    state.byHost = true;
    diag('state', 'byhost-set', { displayId: state.displayId, how: 'host-create' });
  }

/* 有 DisplayHost 屏就用 display_id，否则老路 new_display */
  const _useHost = _hostDisplayId > 0;
  const scid = (1 + Math.floor(Math.random() * 0x7ffffffe)).toString(16).padStart(8, '0');
  const port = 28000 + Math.floor(Math.random() * 900);
  state.scid = scid;
  state.port = port;

  const target = await adbTarget();
  await adb(['forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`]);

  const cmd = `CLASSPATH=${REMOTE_JAR} app_process / com.genymobile.scrcpy.Server ${SERVER_VER} `
    // display_ime_policy 三个取值（从 scrcpy-server dex 挖出来的）：
    //   hide             默认，虚拟屏上没有输入法，打字打不进去
    //   local            输入法渲染到这块虚拟屏上，打字能用
    //   fallback_display 回退到默认屏
    //
    // 默认 hide 是必须的：不加这个，虚拟屏上的输入框会把系统输入法焦点
    // 抢过去（实测 mDisplayIdToShowIme 会变成虚拟屏的 id），用户在主屏打字时键盘就没了。
    // 代价：虚拟屏上也打不了字（没有输入法连接），所以文字要么用深链带参数进去，要么用坐标点选。
    // vd_system_decorations=false（scrcpy ≥3.1）：不加这个，虚拟屏上会自带
    // 二级桌面 launcher、导航栏和权限弹窗——AI 截图会把这些系统 UI 一起截进去，
    // 以为是自己要操作的界面。实测关掉后屏上窗口数=0，画面干净。
    + `log_level=info tunnel_forward=true display_ime_policy=${imePolicy} vd_system_decorations=${systemDecorations ? 'true' : 'false'} `
    /* **绝不能传 vd_destroy_content=false**（2026-12-02 用户实测后撤回）。
     *
     * 我原来以为「屏消失时保留 Task 进 recents」是好事，实测发现副作用不可接受：
     *   · removeMode 变成 0（REMOVE_MODE_MOVE_TO_PRIMARY）
     *   · 屏一消失，App 的 Task 被 **reparent 到主屏 Display #0**
     *   · 用户能看到虚拟屏上的 App 突然出现在主屏任务栈里
     *
     * 用户原话：「不是你……总是把虚拟屏的app换到我主屏干嘛？」
     *
     * 保持默认（不传 = true = REMOVE_MODE_DESTROY_CONTENT）：
     * Task 随屏一起销毁，主屏干干净净。
     * 代价是重建后 Activity 状态会丢 —— 但这比骚扰用户好得多。
     */
    /* **有 DisplayHost 屏就连它，没有才自己建**（2026-12-02 架构改造）。
     *
     * display_id= 和 new_display= 互斥：
     *   · display_id=   → ScreenCapture，连已有屏，**不持有**
     *   · new_display=  → NewDisplayCapture，自己建自己销毁
     *
     * 用 display_id 时 scrcpy 崩溃/重启不影响屏，
     * 这是「热重启」的关键。
     */
    + (_useHost ? `display_id=${_hostDisplayId} ` : `new_display=${finalWidth}x${finalHeight}/${dpi} `)
    + `control=true audio=false scid=${scid}`
    // **max_fps 以前从来没传过 —— 等于无限帧率。**
    // 实测 MC 跑起来视频流 145fps（远超 60），CPU 和带宽都白烧。
    // 默认限到 60：够流畅，又不浪费。
    + (maxFps > 0 ? ` max_fps=${maxFps}` : '');
  // 把 server 的输出落到日志文件：出问题时没有日志只能瞎猜（刚踩过：服务秒退却不知道为什么）
  const logPath = '/tmp/dsh-vd-server.log';
  const { openSync } = await import('node:fs');
  let fd = 'ignore';
  try { fd = openSync(logPath, 'w'); } catch { /* 写不了就用 ignore */ }
  state.logPath = logPath;

  const cleanupForward = async () => {
    try { await adb(['forward', '--remove', `tcp:${port}`]); } catch { /* 清不掉不影响返回 */ }
  };

  // ---- 这里是整个插件唯一能把引擎进程带崩的调用 ----
  // Node 行为：spawn 找不到可执行文件（ENOENT）时 emit 'error'；没有 'error' 监听
  // 就是 Unhandled 'error' event → uncaughtException → 进程直接退出
  // （本机 node 24.22.1 实测 exit 1）。环境升级清空过 apt 装的 adb，这场景真实发生过。
  // 所以做两层：① 同步 try/catch 兜 spawn 自身的参数/stdio 错误；
  //            ② 等 spawn/error 落定，失败就返回可读 hint，绝不把异常抛出去。
  let child;
  try {
    child = spawn(ADB, ['-s', target, 'shell', cmd], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    await cleanupForward();
    return { ok: false, hint: `无法启动 adb（${ADB}）：${e?.message || e}。先装 android-tools-adb（apt-get install -y android-tools-adb）` };
  }
    let spawnedDisplayId = 0;
    try {
      const onData = (buf) => {
        const txt = String(buf);
        if (!spawnedDisplayId) {
          const m = txt.match(/New display: \d+x\d+\/\d+ \(id=(\d+)\)/);
          if (m) spawnedDisplayId = Number(m[1]);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
    } catch { /* 忽略 */ }

  let spawnError = null;
  child.on('error', (e) => { if (!spawnError) spawnError = e; state.child = null; });
  await new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    child.once('spawn', done);
    child.once('error', done);
    setTimeout(done, 3000).unref?.();
  });
    /* **等 scrcpy server 真的 listen，不盲等。**
     *
     * 2026-11-27 子代理用真机数据推翻了我之前的判断：
     * 原来这里是固定 sleep(1200)，理由写的是「等 scrcpy 初始化」。
     * 实测发现 socket 分两阶段出现：
     *   +400ms  socket=0   server 还没起
     *   +800ms  socket=1   server listen 了（@scrcpy_<scid> 出现）
     *   +1600ms socket=2   两条连接都接上
     * 所以真正该等的是「listen 那一刻」，不是固定时长。
     *
     * 更重要的发现：DesktopConnection 是串行 accept ——
     * video 接上后 server 还在 accept control，两条都接完才 createVirtualDisplay。
     * 所以「只连一条就往下走」会让 server 永远卡在第二个 accept，
     * 屏根本不会被创建（表现出来像「屏 OFF」或「找不到 activity」）。
     */
    globalThis.__vdMark && globalThis.__vdMark('pre-wait-listen');
    {
      const _t0 = Date.now();
      for (;;) {
        try {
          /* **必须按 scid 匹配，不能全设备计数**（2026-11-30 修）。
           *
           * 原来 `grep -c scrcpy` 是全设备计数。建第一块屏时没问题，
           * 但建第二块时，第一块的 socket 早就在 /proc/net/unix 里，
           * 于是这个门控**立刻通过** —— 根本没等第二块 server listen。
           *
           * 后果：连太早，scrcpy 还没准备好 new_display，
           * 建屏静默失败（socket 数会从 2 涨到 4，但 SF 里没新屏）。
           *
           * 这就是「第二块屏建不出来」的真正原因。
           */
          const _u = await shell(`cat /proc/net/unix 2>/dev/null | grep -c 'scrcpy_${scid}'`);
          if (Number(String(_u || '0').trim()) > 0) break;
        } catch { /* 查不到继续等 */ }
        if (Date.now() - _t0 > 3000) {
          /* 3 秒还没 listen：退回固定等待，至少不退化 */
          await sleep(600);
          break;
        }
        await sleep(50);
      }
    }
    globalThis.__vdMark && globalThis.__vdMark('listen-ready');
  if (spawnError) {
    try { child.kill('SIGKILL'); } catch { /* 没起来就没什么可杀 */ }
    await cleanupForward();
    return {
      ok: false,
      hint: `启动 adb 失败（${ADB}）：${spawnError?.message || spawnError}\n`
        + '先装 android-tools-adb（apt-get install -y android-tools-adb）再重试。',
    };
  }
  state.child = child;
  child.unref?.();

  // 这个固定等待**不能省**：试过改成"能连上就往下走"，结果连太早 server 还没准备完，
  // 屏建不出来（实测 10.6 秒后失败）。1800ms 是 server 初始化 + new_display 的时序。
  //
  // 2026-11-26 又试了一次「轮询 server 日志里的 New display 行」：6 秒内那行没出现，
  // 建屏失败（21 秒）。说明这个 ROM 上 scrcpy 从 spawn 到 new_display 就是要这么久。
  // 所以保留固定等待。详细的时序证据在 /tmp/vd-start-profiling-report.md。

  // 两个客户端：video（第 0 个）+ control（第 1 个）。断开即销毁整个屏。
  //
  // **第 0 个不是「哑客户端」** —— 它传的是实时 H.264。以前这里写
  // `s.on('data', () => {})` 把数据丢了，于是所有截图只能走 screencap（7fps）。
  // 现在喂给 video.js 解析，能用的时候就有 25fps 的实时帧。
  const videoMod = await import('./video.js');
  state.videoReader = videoMod.createReader();

    /* **connect 带重试**：失败（ECONNREFUSED）就 40ms 后再试，最多 4.5 秒。
     * 原来是「连一次，失败返回 null」，带着 null socket 继续跑 —— 
     * 失败时表现是「屏建不出来」而不是「连不上」，很难排查。
     * **注意：这不省时间**。sleep(1800) 仍然保留，因为它等的是
     * scrcpy server 的 new_display 准备时序（socket 通不代表屏好了，2026-11-26 A/B 实测证实）。 */
    const connectOnce = (isVideo) => new Promise((res) => {
      const s = net.connect(port, '127.0.0.1', () => res(s));
      s.on('error', () => { try { s.destroy(); } catch { /* ignore */ } res(null); });
      if (isVideo) {
        /* **闭包捕获 reader，不读动态 state**（2026-11-30 修）。
         *
         * `state` 是模块级 let，pool 切换活动屏时会被替换。
         * 原来的 `state.videoReader` 在回调执行时才求值 ——
         * 第一块屏的 socket 数据会 push 进第二块的 reader，
         * 两个 H.264 流混进一个解析器，帧全乱（静默污染）。
         */
        const _myReader = state.videoReader;   // 建屏那一刻的，不随后续切换变化
        s.on('data', (d) => { try { videoMod.push(_myReader, d); } catch { /* ignore */ } });
      } else {
        s.on('data', () => {});
      }
    });
    const connect = async (isVideo, deadlineMs = 4500) => {
      const t0 = Date.now();
      for (;;) {
        const s = await connectOnce(isVideo);
        if (s) return s;
        if (Date.now() - t0 > deadlineMs) return null;
        await sleep(40);
      }
    };
    console.error('[DBG-CONN] port=' + port + ' scid=' + scid + ' displayId=' + state.displayId);
    const s1 = await connect(true);
    globalThis.__vdMark && globalThis.__vdMark('connect1');
    /* **两条 socket 之间要留 400ms。**
     *
     * 2026-11-27 子代理用真机数据纠正了我之前删掉 sleep(500) 的判断：
     * 我当时的理由是「video 连上就说明 server 在 accept control 了」—— **这是错的**。
     * 视频帧数据会先到，但「帧到了」和「新连接被 accept」是两件事。
     * server 还在 LocalServerSocket.accept() 里等着，抢跑会让 control 连接被拒。
     *
     * 实测时序：+800ms socket=1（listen），+1600ms socket=2（两条都接上）。
     */
    await sleep(400);
    const s2 = s1 ? await connect(false) : null;
  state.sockets = [s1, s2].filter(Boolean);
  state.startedAt = Date.now();

  /* **日志给了 displayId 就直接用，跳过整个差集轮询。**
   * 轮询原本最坏 20 轮 × 400ms = 8 秒；日志信号通常 300-900ms 就到。
   * 拿不到（earlyDisplayId=0）才退回轮询。
   */
  if (false && earlyDisplayId) {   // 保留结构，日志信号实测不可靠（见上）
    state.displayId = earlyDisplayId;
    state.width = finalWidth; state.height = finalHeight;
    state.dpi = dpi;
    state.hwc = hwc;
    state.systemDecorations = systemDecorations;
    state.maxFps = maxFps;
    state.imePolicy = imePolicy;
    globalThis.__vdMark && globalThis.__vdMark('display-from-log');
  }
  // 等屏出现（差集）—— 日志没拿到时的兜底
  for (let i = 0; i < 20 && !state.displayId; i += 1) {
    globalThis.__vdMark && globalThis.__vdMark('poll-disp-400');
    await sleep(400);
    const now = await displayIds();
    if (!now) { await sleep(300); continue; }   // 查询失败这一轮跳过，别误判成屏没出
    const added = [...now].filter((d) => !before.has(d));
    if (added.length) {
        /* **绝不能把主屏（0）当成新屏**（2026-12-02 修，子代理实测踩到）。
         *
         * 事故现场：两个隔离 daemon 同时建屏，其中一个 before 集合取空了，
         * 于是 added = 所有屏，而 `dumpsys | sort -u` 把 0 排第一 →
         * state.displayId = "0" → 后面的 framesrv 拿 --display=0 去镜像，
         * **把用户桌面推到了 AI 的画面浮窗里**。
         *
         * 不只排除 0，还要排除任何「建屏前就存在」的固定屏。
         * 这里用两层过滤：
         *   ① 排除 "0"（主屏，永远不是我们的）
         *   ② 只要有别的，优先选最大的 id（新屏的 id 总是更大）
         */
        const _cand = added.filter((d) => d !== '0' && d !== 0)
          .map(Number).filter((n) => Number.isFinite(n) && n > 0)
          .sort((a, b) => b - a);   // 降序：新屏 id 最大
        if (!_cand.length) {
          /* 只新增了 0 或者解析异常 —— 这一轮跳过，别把主屏当新屏 */
          await sleep(300);
          continue;
        }
        /* **有 DisplayHost 屏就直接用它，不走差集判断**（2026-12-02）。
         *
         * 差集判断本来就不靠谱：并发建屏时 before 集合可能取空，
         * added 变成全集，sort 后 0 排第一 → 把主屏当新屏（子代理实测事故）。
         *
         * 有了 DisplayHost，屏的 id 是确定的，直接用，不猜。
         */
        if (_useHost) {
          state.displayId = _hostDisplayId;
          state.width = finalWidth; state.height = finalHeight;
          state.dpi = dpi;
          state.hwc = hwc;
          state.systemDecorations = systemDecorations;
          state.maxFps = maxFps;
          state.imePolicy = imePolicy;
          state.byHost = true;    // 标记：这块屏是 DisplayHost 持有的
          break;
        }
        /* **降级就必须把 byHost 归零**（2026-12-07 对抗审查指出根因）。
         *
         * byHost 只在「宿主建屏成功」时置 true，但降级到 scrcpy 时从来不清，
         * 于是它跨进程存活：stop() 看到 byHost=true 就去销毁宿主屏，
         * 而当前这块屏其实是 scrcpy 的 —— 两边对不上，
         * 宿主屏既没被销毁也没人认领，成了孤儿。
         */
        if (state.byHost) {
          diag('state', 'byhost-clear', { displayId: state.displayId, how: 'fallback-scrcpy' });
          state.byHost = false;
        }
        state.displayId = _cand[0];
      state.width = finalWidth; state.height = finalHeight;
      state.dpi = dpi;                          // 记录给池认身份用
      state.hwc = hwc;                          // 记下请求值，复用分支的差异对比要用
      state.systemDecorations = systemDecorations;
      state.maxFps = maxFps;
      state.imePolicy = imePolicy;
      break;
    }
  }
  console.error('[vd-TRACE] 最终 displayId = ' + state.displayId + ' byHost=' + state.byHost);
  if (!state.displayId) {
    await stop({ ownPortOnly: true });
    return { ok: false, hint: 'server 起来了但没等到新屏出现。常见原因：socket 名没带下划线、客户端没连上、或者权限不足。' };
  }

  /* **先查后睡，间隔 50ms。**
   * 原来是 sleep(300) 在前、查在后 —— 屏出现后至少再白等 300ms。
   * 2026-11-26 实测：sfId 的下游消费者很少（framesrv 走 displayId 不是 sfId），
   * 所以这 300-500ms 基本白花。 */
  for (let i = 0; i < 60; i += 1) {
    globalThis.__vdMark && globalThis.__vdMark('poll-sf');
    const nowSf = await sfIds();
    if (nowSf) {
      const added = [...nowSf].filter((d) => !beforeSf.has(d));
      if (added.length) { state.sfId = added[0]; break; }
    }
    await sleep(50);
  }

  // 校验能力标志
  /* **锚到 dsh-host**（2026-12-02 修）：两块屏同时在时，原来的正则
   * 取到哪块不确定 —— 镜像层（scrcpy）没有 OWN_CONTENT_ONLY，
   * 会误报「这块屏不能托管 App」。
   * 优先取 dsh-host（真正托管 App 的那块），没有才退回 scrcpy。
   */
  let flags = await shell(`dumpsys display 2>/dev/null | grep -E "DisplayDeviceInfo.*dsh-host"`);
  if (!String(flags || '').trim()) {
    flags = await shell(`dumpsys display 2>/dev/null | grep -E "DisplayDeviceInfo.*scrcpy"`);
  }
  /* 同复用分支：flag 不全时不能武断说不支持，看实际有没有托管成功 */
  const canHost = (/FLAG_OWN_CONTENT_ONLY/.test(flags) && /FLAG_OWN_FOCUS/.test(flags))
    || Boolean(state.launchedPkgs && state.launchedPkgs.length);

  /* **检查屏有没有真的上电（2026-11-27 实测）。**
   *
   * 屏建出来但 state=OFF 时，App 渲不出来、画面全黑，
   * 而且等 30 秒 / 注入触摸 / screencap / keyevent 都救不回来 —— 必须重建。
   *
   * 这是「静默黑屏」唯一的检测点：
   * 「能托管 App」那个 FLAG 判断看不出来，DisplayDeviceInfo 里也没有 state 字段。
   */
  let displayState = "";
  try {
    const _cmd = `cmd display get-displays 2>/dev/null | grep "displayId ${state.displayId}"`;
    const gd = await shell(_cmd);
    const sm = String(gd || "").match(/state ([A-Z]+)/);
    displayState = sm ? sm[1] : "";
    /* **诊断日志**（2026-12-02）：查不到时把原始输出打出来，
     * 否则「state OFF 但没检测到」这种问题只能靠猜。 */
    if (!displayState) {
      console.error('[vd-TRACE] state 检测失败: displayId=' + state.displayId
        + ' 输出长度=' + String(gd || '').length
        + ' 片段=' + String(gd || '').slice(0, 120).replace(/\n/g, ' '));
    } else {
      console.error('[vd-TRACE] state = ' + displayState + ' (displayId=' + state.displayId + ')');
    }
  } catch (e) {
    console.error('[vd-TRACE] state 检测异常: ' + (e?.message || e));
  }

  if (displayState === "OFF") {
    console.error("[vd] 屏 " + state.displayId + " 是 state OFF —— 系统没给它上电");
    return {
      ok: false,
      displayId: state.displayId,
      displayState: "OFF",
      hint: "虚拟屏创建成功但系统没给它上电（state OFF），App 渲染不出来、画面全黑。\n"
        + "这不是你的操作问题，也不是插件坏了：实测等 30 秒、注入触摸、screencap、keyevent 都救不回来。\n"
        + "怎么办：① 再调一次 vdisplay_start（多数情况第二次就好）；\n"
        + "② 反复出现就重启手机 —— SurfaceFlinger 跑太久（实测 20 天）会出这个状态。",
    };
  }

  // **建屏成功就落盘**：之后任何进程都能复用这块屏，不会重复建。
  /* 屏已经回来了，needsRecovery 的使命结束（2026-12-04 对抗审查 H1）：
   * 留着它会在异常时变成永久重建循环。 */
  state.needsRecovery = false; state.needsRecoveryAt = Date.now();
  savePersistedState();

  /* **不再自动恢复上次的 App**（2026-12-20 主人反馈）：
   * 旧逻辑会把 lastScreenPkgs / launchedPkgs 里记住的所有 App 全部重新拉起，
   * 用户手动关掉的 X / 京东 / 小红书也会在下次建屏时被重新打开、占后台；
   * 而且它们被投到 1280×720 等与手机不同的虚拟屏上，界面会畸形。
   * 现在不自动恢复任何 App：不指定 pkg 时屏保持空屏，由调用方显式 launch。
   * restoredApps 固定返回 null，调用方无需再判断“刚恢复了所以跳过自动投”。
   */
  const _restoredApps = null;

  /* **屏已经重建成功，意外丢屏的标记必须清掉**（2026-12-04）。
   * 不清的话看门狗每隔一个冷却期就会再重建一次，无限循环。
   * 注意要在这里再落一次盘：上面建屏时的落盘发生在恢复之前。 */
  if (state.needsRecovery) {
    state.needsRecovery = false; state.needsRecoveryAt = Date.now();
    savePersistedState();
  }

  const _flagsNew = (flags.match(/FLAG_[A-Z_]+/g) || []).join(' ');
  const _hwcNew = state.hwcChanged || state.hwcPrev === '1';
  _rememberFastReuse({ ok: true, displayId: state.displayId,
    controlChannel: Boolean(state.sockets && state.sockets.length >= 2),
    canHost, flags: _flagsNew, hwc: _hwcNew });
  return {
    ok: true,
      /* **把恢复结果带出去**（2026-12-04 加）：tools.start() 要用它决定
       * 要不要再自动投一个 App —— 已经恢复了就别再投，否则会把恢复的盖住。
       */
      restoredApps: _restoredApps,
    displayId: state.displayId,
    sfId: state.sfId,
    canHost,
    width: state.width, height: state.height,
    flags: _flagsNew,
    // HWC 是否生效：true 表示这次的屏有硬件合成，3D 游戏能正常渲染
    hwc: _hwcNew,
  };
}

/**
 * **同步**把 HWC 属性恢复原值。只给进程退出钩子用 —— 那里不能 await。
 *
 * 为什么必须有：debug.sf.enable_hwc_vds 是全局 SurfaceFlinger 属性，
 * 开着的时候整台设备的合成策略都变了。正常路径 stop() 会恢复它，
 * 但守护进程被 SIGKILL / OOM 杀掉时 stop() 根本不会执行 ——
 * 属性就永远停在 1，直到手机重启。
 *
 * SIGKILL 抓不到，所以这个函数也只能覆盖 SIGTERM/正常退出。
 * 但对 OOM 和时间超时这两种最常见的情况是有效的。
 */
export function restoreHwcSync() {
  if (!state.hwcChanged) return false;
  let target = String(process.env.DSH_ADB_TARGET || '').trim()
    || String(process.env.ADB_TARGET || '').trim() || '127.0.0.1:5555';
  try {
    const dir = process.env.DSH_ADB_STATE_DIR
      || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-adb');
    const st = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    const port = Number(st?.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) target = `127.0.0.1:${port}`;
  } catch { /* 读不到就用默认回环地址 */ }

  const ADBBIN = process.env.ADB_BIN || 'adb';
  try {
    /* **不再 setprop。** 我们从来没设过 HWC 属性（见 start() 里的说明），
       所以这里也没有需要恢复的东西。保留函数是因为调用方还在等一个结果。 */
    state.hwcChanged = false;
    return true;
  } catch {
    return false;
  }
}

/** 销毁虚拟屏。 */
export async function stop({ forceStopApps = false, ownPortOnly = false } = {}) {
  invalidateFastReuse('stop');
  state.lastSizeCheckAt = 0; state.lastSizeDisplayId = null;
  const pkgList = [...(state.launchedPkgs || [])];
  const killed = [];
  /* **先立墓碑，再拆屏**（2026-12-04 对抗审查 H3）。
   * daemon 在另一个进程里持有一份旧内存，它可能在屏销毁之后、本次落盘之前
   * 抢先把屏判成「意外丢失」并打上 needsRecovery —— 看门狗就会把用户刚关掉的
   * 屏重建回来。墓碑带时间戳，只在一段时间内有效，进程崩了也不会永久挡住恢复。 */
  try {
    const _ts = VD_STOPPING_FILE + '.tmp-' + process.pid;
    writeFileSync(_ts, JSON.stringify({ pid: process.pid, at: Date.now(), displayId: state.displayId }));
    renameSync(_ts, VD_STOPPING_FILE);   // 原子写：读者不会读到半截 JSON
  } catch { /* ignore */ }
  // 默认**不杀**投过的 App：里面有可能是 DSH、Shizuku、微信这类不能随便杀的。
  // 需要清后台时调用方显式传 forceStopApps:true，并且自己判断这个包该不该杀。
  if (forceStopApps) {
    for (const pkg of pkgList) {
      // 硬保护：这些包杀了会直接影响用户（DSH 就是当前 App 本身）
      if (/^(io\.github\.ccch1mneyyy\.dsh_app|moe\.shizuku\.)/.test(pkg)) continue;
      /* **用户正在主屏用的 App 不杀。**
       *
       * `am force-stop <pkg>` 是整包级的：主屏和虚拟屏共享进程，
       * 用户在主屏看视频/剪视频时杀掉会把他的界面一起打没。
       * 先查主屏当前前台，同一个包就跳过；否则这里已经是在销毁虚拟屏，
       * 必须真杀，不能再因为 App 正跑在这块虚拟屏上而跳过（2026-12-25 修，
       * 盲测里 forceStopApps:true 仍留下计算器）。 */
      let _mainPkgNow = '';
      try { _mainPkgNow = String(await mainFocus() || '').split('/')[0].trim(); } catch { /* ignore */ }
      if (_mainPkgNow && _mainPkgNow === pkg) {
        console.error(`[vd] 跳过 force-stop ${pkg} —— 用户正在主屏用它`);
        continue;
      }
      await shell(`am force-stop ${pkg}`);
      await sleep(600);
      /* force-stop 后进程可能还要一小会儿才退；短暂轮询，避免把残留误报成没杀。 */
      for (let i = 0; i < 4; i++) {
        const pid = await shell(`pidof ${pkg} 2>/dev/null || true`);
        if (!String(pid || '').trim()) break;
        await sleep(200);
      }
      killed.push(pkg);
    }
  }
  // 逐个包判断：以前只要有一个命中就把整个列表都报成"还在跑"（复核实测）。
  const still = [];
  for (const pkg of pkgList) {
    // 用 pidof 精确匹配进程名：grep 子串会命中同类包
    // （实测 com.android.settings 已 force-stop，却因为命中
    //   com.android.settings.intelligence 而误报"仍在后台"）。
    const pid = await shell(`pidof ${pkg} 2>/dev/null || true`);
    if (String(pid || '').trim()) still.push(pkg);
  }
  const scid = state.scid;
  if (scid) await shell(`pkill -f '${scid}' 2>/dev/null`);
  // 清掉本次用的 adb forward：以前从不清，复核实测攒了 9 条残留。
  /* **不只清自己的端口，清掉所有指向 scrcpy 的 forward。**
   *
   * 2026-11-29 实测抓到：设备上残留了 5 条 scrcpy forward，
   * 全是 daemon 重启后 state.port 丢失导致的孤儿。
   * 后果极严重：新 daemon 连到旧端口 → socket 已死 → 建屏失败，
   * 报「server 起来了但没等到新屏出现」，而且清理不掉（因为不认识）。
   * 隔壁「逆向 app」对话的 AI 就撞在这个上，误判成「僵尸屏」。
   *
   * 这里按 `localabstract:scrcpy_` 前缀匹配 —— 只清 scrcpy 的，
   * 不碰 web_* 的 CDP forward（那是别的插件的）。
   */
  /* **清理孤儿 scrcpy forward。**
   *
   * 背景（2026-11-29 实测）：设备上残留 5 条 forward，
   * 都是 daemon 重启后 state.port 丢失留下的孤儿。
   * 新 daemon 连到旧端口 → socket 已死 → 建屏报
   * 「server 起来了但没等到新屏出现」，而且清不掉。
   *
   * **只在自己有端口时清，且跳过自己的端口**（2026-11-30 修）：
   * `pool.create` 用 `vd.newContext()` 建新上下文，里面 port 是 null。
   * 那种情况一条都不能清 —— 否则会把别的屏正在用的 forward 清掉。
   *
   * 按 `localabstract:scrcpy_` 前缀匹配，不碰 web_* 的 CDP forward。
   */
  /* **ownPortOnly**: start() 失败时调 stop 用它。
   *
   * 那种情况下 state.port 是**刚建的这块屏**的，
   * 但设备上还有其他屏的 forward 在正常用。
   * 做「孤儿扫描」会把它们全清掉 → 别的屏断连。
   *
   * 所以：失败清理只清自己那条。
   */
  /* **清自己的 forward，和孤儿扫描分开做**（2026-11-30 修）。
   *
   * 上一版把「清自己」写在孤儿扫描的 block 里，而那个 block 的条件是
   * `!ownPortOnly` —— 于是 `stop({ownPortOnly:true})`（建屏失败时调）
   * 进来什么都不清，自己那条 forward 就漏了。语义和实现正好相反。
   *
   * 现在的结构：
   *   1. 自己那条：**无论如何都清**（它是我建的，我负责）
   *   2. 孤儿扫描：只在 `!ownPortOnly` 时做（那可能是别的屏正在用的）
   */
  if (state.port) {
    const mine = `tcp:${state.port}`;

    /* ① 清自己那条。失败了不影响主流程。 */
    await adb(['forward', '--remove', mine], 8000).catch(() => {});

    /* ② 孤儿扫描：`pool.create` 那种新上下文（port 为 null）不会进这里；
     *    `ownPortOnly` 时也跳过 —— 那说明是建屏失败清理，别动别人的。 */
    if (!ownPortOnly) {
      try {
        const out = await adb(['forward', '--list'], 8000);
        const txt = String((out && (out.out || out.stdout)) || '');
        const stale = [];
        /* **别把「别人正在用的 forward」当孤儿清掉**（2026-12-02 修）。
         *
         * 用户实测：三个会话各自建屏，其中一个 stop 时把另外两个的
         * forward 全清了，那两块屏瞬间失去推流 ——「屏还在但看不到」。
         *
         * 原判断只跳过自己那条端口，其余全当孤儿。
         * 现改为：forward 对应的 scrcpy 进程还活着就不算孤儿。
         */
        let _aliveScids = new Set();
        try {
          const _ps = await shell('ps -A -o ARGS 2>/dev/null | grep scrcpy.Server');
          for (const _s of String(_ps || '').split('\n')) {
            const _mm = _s.match(/scid=([a-f0-9]+)/);
            if (_mm) _aliveScids.add(_mm[1]);
          }
        } catch { _aliveScids = null; }   // null = 查不到，保守不清任何一条
        for (const line of txt.split('\n')) {
          if (!line.includes('localabstract:scrcpy_')) continue;
          if (line.includes(mine)) continue;
          if (_aliveScids) {
            const _sm = line.match(/scrcpy_([a-f0-9]+)/);
            if (_sm && _aliveScids.has(_sm[1])) continue;   // 进程活着 = 有人在用
          }
          const m = line.match(/tcp:(\d+)/);
          if (m) stale.push(m[1]);
        }
        for (const pt of stale) {
          await adb(['forward', '--remove', `tcp:${pt}`], 8000).catch(() => {});
        }
        if (stale.length) console.error('[vd] 清了 ' + stale.length + ' 条孤儿 scrcpy forward');
      } catch { /* 清不掉不影响主流程 */ }
    }
  }

  // 不能用 --remove-all：那会删掉别的插件（比如 web_* 的 CDP）的 forward。只删自己那条。
  for (const sk of state.sockets || []) { try { sk?.destroy(); } catch { /* ignore */ } }
  /* **DisplayHost 建的屏要单独处理**（2026-12-02 架构改造）。
   *
   * 这块屏不是 scrcpy 建的，杀 scrcpy 不会销毁它 —— 这正是它的价值。
   * 但 stop() 语义是「销毁虚拟屏」，所以这里要显式让 DisplayHost 也销毁。
   *
   * 两种情况：
   *   · 用户/调用方要停屏 → 销毁 DisplayHost 的屏（本分支）
   *   · daemon 重启想接管 → 不走 stop，走 start 的复用分支
   */
  if (state.byHost) {
    try {
      const dh = await import('./disphost.js');
      await dh.destroy();
      diag('state', 'byhost-clear', { displayId: state.displayId, how: 'stop-destroy' });
      console.error('[vd] 已让 DisplayHost 销毁屏');
    } catch (e) {
      /* 销毁失败最危险：屏留着但状态已清，下次就会「宿主有屏、文件没记」。 */
      diag('error', 'host-destroy-failed', { why: String(e?.message || e).slice(0, 120) });
      console.error('[vd] DisplayHost 销毁失败: ' + (e?.message || e));
    }
    state.byHost = false;
  }
  if (state.child) { try { state.child.kill('SIGKILL'); } catch { /* ignore */ } }
  // 恢复 HWC 属性。只恢复这次由我们改成的那个值——
  // 如果开机时它本来就是 1，说明用户或别的工具故意开着，我们不去动它。
  if (state.hwcChanged) {
    // 不再 setprop：我们从没设过（见 start() 里的说明）
    state.hwcChanged = false;
  }
  state.hwcPrev = null;
  state.sockets = [];
  state.videoReader = null;
  state.child = null;
  const closedDisplayId = state.displayId;   // 返回给调用方，别让它只能从文本里解析
  diag('screen', 'stop', { displayId: closedDisplayId });
  /* 这块屏关掉了：删掉它的窗口意图记录。放在这里而不是 tools.stop()，
   * 因为 daemon/CLI 的 stop 走的是自己的路径，不经过 tools.stop()
   *（2026-12-05 实测：daemon 停屏后 screens.json 里的旧条目还在）。 */
  if (closedDisplayId != null) { deleteMode(Number(closedDisplayId)).catch(() => {}); }
  state.displayId = null; state.sfId = null; state.scid = null; state.port = null;
  state.lastPkg = ''; state.lastActivity = ''; state.lastFocus = '';
  resetShotBasis();             // **8 个字段一次清全**（原来只清 3 个，region 会漏）
  /* **关屏后不记住任何 App**（2026-12-20 主人反馈）：
   * 旧逻辑会把 launchedPkgs 存进 lastScreenPkgs，下次建屏时全部自动恢复；
   * 用户关掉的多余 App 会被重新打开、占后台，还会因虚拟屏尺寸不同而界面畸形。
   * 现在 stop 直接清空，不保留任何自动恢复清单。 */
  state.lastScreenPkgs = [];
  state.lastScreenPkgsAt = Date.now();
  state.launchedPkgs = [];
  /* **立刻落盘**（2026-12-04）：上面刚清掉 displayId、把恢复清单挪到
   * `state.lastScreenPkgs`，而磁盘上的旧文件还留着旧 displayId 和旧 App 列表。
   * 不写盘会有两个后果：看门狗误判「屏还应该在」并自动重建；
   * 进程重启后读到过期状态。 */
  state.needsRecovery = false; state.needsRecoveryAt = Date.now();   // 用户主动关屏：看门狗不该再重建
  state.stoppingAt = 0;
  savePersistedState();
  /* **不删墓碑，改成留一条「已关闭」记录**（2026-12-04 复核 #6）。
   * 删掉的话，另一个进程的 markLost 之后读不到任何证据，
   * 只看「自己内存里还有 App」就会把用户刚关的屏判成丢屏并重建。
   * 记录带 displayId，markLost 只在 id 对得上时跳过；5 分钟后按时间自然过期。
   * 只改自己写的那个：并发 stop 时不能抹掉别人的墓碑（复核 A4）。 */
  try {
    const _t = JSON.parse(readFileSync(VD_STOPPING_FILE, 'utf8'));
    if (Number(_t?.pid) === process.pid) {
      const _ts2 = VD_STOPPING_FILE + '.tmp-' + process.pid;
      writeFileSync(_ts2, JSON.stringify({ pid: 0, at: Date.now(), displayId: _t.displayId ?? null, closed: true }));
      renameSync(_ts2, VD_STOPPING_FILE);
    }
  } catch { /* 没有墓碑或已坏，没关系 */ }
  /* 屏都销毁了，下一块屏是全新的会话，L3 警告应该重新算。 */
  try { clearL3Warned(); } catch { /* 不影响销毁 */ }
  try { shots.maybePruneShots(); } catch { /* 清理失败不影响停屏 */ }
  return {
    ok: true,
    displayId: closedDisplayId,
    killed,
    stillRunning: still,
    hint: (() => {
      if (!still.length) return '虚拟屏已销毁，没有需要清理的后台 App。';
      const base = `虚拟屏已销毁。这些 App 仍在后台运行：${still.join('、')}。`;
      /* forceStopApps 已经开过了还留着，就别再劝用户开一次（2026-12-04）：
       * 实测 force-stop 之后 pidof 还能查到一小会儿，两个列表会同时出现同一个包，
       * 旧文案会让人以为开关没生效。 */
      if (forceStopApps) {
        const both = still.filter((p) => killed.includes(p));
        return base + (both.length
          ? `（${both.join('、')} 的界面任务已结束，进程还没完全退出，系统会自己回收）`
          : '（已请求 force-stop，但进程仍未退出）');
      }
      return base + '如果要清掉，下次 stop 时传 forceStopApps:true（DSH 和 Shizuku 会被跳过）。';
    })(),
  };
}

/**
 * 虚拟屏是不是**真的**还活着。
 * 只看 state.displayId 会撒谎：server 被系统回收、adb 断开、用户手动 pkill 之后，
 * state 里还留着旧的 displayId，于是 status 报"运行中"、start 报"已就绪"、
 * shot 报原始的 "Display Id is not valid"（复核实测踩到）。
 * 这里用两个客观信号交叉验证：屏还在不在 displayIds 里、SF id 还在不在 sfIds 里。
 */
/**
 * 重新解析当前 scrcpy 虚拟屏的 SurfaceFlinger display id。
 *
 * 为什么需要：屏幕一转向（游戏强制横屏就会），SurfaceFlinger 会**重建**这块虚拟屏
 * 并分配一个新的 SF display id，而逻辑 displayId 保持不变。实测证据：
 *
 *   逻辑 id 110 / 空屏   → SF …8400646736，图层 0，截图 0% 非黑
 *   逻辑 id 110 / MC 起  → SF …9638300942，图层 4，截图 95.45% 非黑
 *   逻辑 id 110 / 转屏后 → SF 换新，缓存里的旧 id 不在列表里
 *
 * 早期版本把「缓存的 sfId 不在列表里」当成「屏已死」，于是每次截图都 forget() 杀掉
 * scrcpy server 再重建一块空屏，结果永远是全黑——**根本不是 3D 渲染不出来**。
 *
 * @returns {Promise<string|null>} 唯一确定的 scrcpy SF id；0 个或多个时返回 null
 */
async function resolveScrcpySfId() {
  /* **也要认 dsh-host**（2026-12-02 架构改造）。
     * DisplayHost 建的屏在 SF 里叫 "dsh-host"，只 grep scrcpy 会漏。
     */
    const out = await shell(`dumpsys SurfaceFlinger --display-id 2>/dev/null | grep -E 'scrcpy|dsh-host'`);
  if (!String(out || '').trim()) return null;
  /* **要区分「我们的屏」和「镜像层」**（2026-12-02 修，对抗审查抓到）。
   *
   * 现在同一时刻有两块虚拟屏：
   *   · dsh-host     ← DisplayHost 建的，托管 App 的那块（要用的）
   *   · scrcpy       ← 编码器的镜像层，内容是 dsh-host 的副本
   *
   * 原来收集完 `if (ids.length !== 1) return null` —— 两块都在，
   * 永远命中这个分支，**恒返回 null**。于是 state.sfId 永远更新不了，
   * 截图/OCR 全都受影响。
   *
   * 修法：**优先取 dsh-host**；没有就看 scrcpy（老路径）；再多个才放弃。
   */
  let hostId = null;
  let legacyId = null;
  for (const line of String(out).split('\n')) {
    const m = line.match(/Display\s+(\d+).*displayName="([^"]+)"/);
    if (!m) continue;
    if (/dsh-host/.test(m[2])) { if (!hostId) hostId = m[1]; }
    else if (/scrcpy/.test(m[2])) { if (!legacyId) legacyId = m[1]; }
  }
  /* 有 dsh-host 就用它（那是真正托管 App 的屏） */
  if (hostId) return hostId;
  /* 退回老的 scrcpy 屏 */
  if (legacyId) return legacyId;
  return null;
}

/** 确保 state.sfId 是当前有效的；变了就更新，**不重建屏**。 */
/**
 * `start()` 的复用检查缓存。
 *
 * **为什么必须有**：实测 `shot()` 单张 623ms，而 screencap 本身只要 225ms。
 * 差的 400ms 里，大头是 `start()` 每次都要:
 *   alive() → displayIds() + sfIds()     = 2 次 dumpsys
 *   复用分支 → DisplayDeviceInfo          = 1 次 dumpsys
 * 同一个操作序列里连着截图/OCR/模板匹配，这些查询全是重复的。
 *
 * 缓存 1.5 秒：正常操作节奏（每步几百毫秒）内不会过期；
 * 真转屏/屏死时，screencap 失败会触发强制刷新（captureAndConvert 有兜底）。
 */
const REUSE_TTL_MS = 1500;
let lastReuseCheckAt = 0;
let lastReuseResult = null;

/**
 * 刷新 SurfaceFlinger id。
 *
 * **实测：这个函数每次调用要 ~150-400ms**（内部 dumpsys + grep），
 * 而 `vd.shot()` 每张截图都会调它 → 单张截图从 225ms 涨到 623ms。
 * 所有基于截图的工具（OCR、模板匹配、指纹）都被这个拖慢。
 *
 * 加 2 秒 TTL：同一个操作序列里连着截图不会重复查。
 * 转屏时 id 会变，但下次 TTL 过期就会重新解析；而且 screencap 失败时
 * 会强制刷新（下面 captureAndConvert 里有兜底）。
 */
const SFID_TTL_MS = 2000;
let lastSfIdCheckAt = 0;

async function refreshSfId(force = false) {
  const now = Date.now();
  if (!force && state.sfId && (now - lastSfIdCheckAt) < SFID_TTL_MS) {
    return state.sfId;                      // **缓存命中，省掉 150-400ms 的 dumpsys**
  }
  lastSfIdCheckAt = now;
  if (!state.sfId) { const r = await resolveScrcpySfId(); if (r) state.sfId = r; return state.sfId; }
  const cur = await resolveScrcpySfId();
  if (!cur) return state.sfId;              // 查不到（可能刚好在转屏瞬间）→ 先用旧的
  if (cur !== state.sfId) {
    state.sfId = cur;                       // 转屏导致 id 变了 → 更新即可，不要杀 server
  }
  return state.sfId;
}

/**
 * 刷新"当前实际渲染尺寸"。
 *
 * **为什么必须做**：`dumpsys display` 报的是虚拟屏的**初始声明**尺寸（比如 720x1592），
 * 但 App 强制横屏后实际画面会变成 1592x720。`nx/ny` 如果按 state.width/height 换算，
 * 点「设置」会落到屏幕外面 —— 实测表现是"点了没反应"，很容易误判成按钮不可点。
 *
 * `dumpsys window displays` 里的 `cur=1592x720` 才是当前真实尺寸。
 * 实测代价约 50ms，比多截一张图（133-240ms）便宜。
 */
/**
 * 刷新虚拟屏真实尺寸。
 *
 * **带 2 秒 TTL。** 原来每次 input() 都调它，等于每步多一次 `dumpsys window displays`
 * （150-300ms）。连续操作时尺寸根本不会变，重复查纯属浪费。
 *
 * 实测账：一次 input 里有 5 次 adb 往返（alive 两次 + dumpsys display + getprop +
 * refreshRealSize），150-300ms/次 → 0.75-1.5s。真正注入只要 20-50ms。
 * 加 TTL 后连续操作可以省掉绝大部分。
 */
async function refreshRealSize(force = false) {
  if (!state.displayId) return false;
  const now = Date.now();
  if (!force && state.lastSizeDisplayId === state.displayId
      && state.lastSizeCheckAt && (now - state.lastSizeCheckAt) < 10_000) {
    return false;   // 同一块屏 10 秒内查过，直接用缓存值；切屏/stop 会清
  }
  state.lastSizeDisplayId = state.displayId;
  state.lastSizeCheckAt = now;
  try {
    const out = await shell(`dumpsys window displays 2>/dev/null | grep -A2 "mDisplayId=${state.displayId} " | head -3`);
    const m = String(out || '').match(/cur=(\d+)x(\d+)/);
    if (!m) return false;
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w > 0 && h > 0 && (w !== state.width || h !== state.height)) {
      state.width = w;
      state.height = h;
      state.lastShotHash = null;      // 尺寸变了，旧的去重基准作废
      return true;
    }
  } catch { /* 查不到就用旧值 */ }
  return false;
}

async function alive() {
  if (!state.displayId) return false;
  const [ids, sf] = await Promise.all([displayIds(), sfIds()]);
  // null = 查询失败（adb 抖动），不能据此判定屏没了 → 保守认为还活着
  if (!ids || !sf) return true;
  const hasDisplay = ids.has(String(state.displayId));
  if (!hasDisplay) return false;                 // 逻辑屏真没了 → 确实死了
  if (state.sfId && sf.has(String(state.sfId))) return true;   // 缓存的 SF id 还有效
  // 逻辑屏在、但缓存的 SF id 不在列表里 → **多半是转屏换了 id**，重新解析而不是判死
  /* **逻辑屏在、但 SF id 认不出来时，绝不能判死。**
   *
   * 2026-11-23 稳定性审查抓到一个会拆屏的路径：
   * 转屏会换 SF id（本文件注释自己记过）。换完 id 后走到这里，
   * resolveScrcpySfId() 在多屏（设备上有 2 个 scrcpy display）时
   * 恒返回 null（见 :867 `if (ids.length !== 1) return null`）——
   * 于是 alive() 判 false → start() 走 forget() → state.child.kill('SIGKILL')
   * → **屏和上面的 App 当场消失**。而 start() 是 input/shot/launch 的第一步，
   * 也就是说「多屏 + 一次转屏 = 下次截图就拆屏」。
   *
   * 正确判断：前面已经确认逻辑屏还在（ids.has(displayId)），那它就没死，
   * 只是我们认不出它的 SF id。认不出不是死亡证据。
   * 所以解析不到就保守判活 —— 代价最多是 screencap 用过期 sfId 失败一次，
   * 比把用户正在用的屏 SIGKILL 掉好得多。
   */
  const fresh = await resolveScrcpySfId();
  if (fresh) { state.sfId = fresh; return true; }
  return true;   // 逻辑屏在，认不出 SF id 不代表死了
}

/** 状态不一致时，把内存状态清干净，免得后面每个工具都报假消息。 */
function forget(reason) {
  invalidateFastReuse('forget');
  state.lastSizeCheckAt = 0; state.lastSizeDisplayId = null;
  // **清 hwcPrev 之前必须先恢复 HWC。** 上一版只清了记录，没恢复实际属性：
  // 重建时 getprop 还是 '1'，于是 hwcPrev 又被记成 '1'，stop 再写回 1，
  // 全局 debug.sf.enable_hwc_vds 就残到重启，原始值 '0' 永远丢了。
  try { restoreHwcSync(); } catch { /* 恢复失败也不能挡住重建 */ }
  const dead = { displayId: state.displayId, sfId: state.sfId, port: state.port };
  try { state.child?.kill('SIGKILL'); } catch { /* ignore */ }
  for (const sk of state.sockets || []) { try { sk?.destroy(); } catch { /* ignore */ } }
  state.child = null; state.sockets = [];
  state.displayId = null; state.sfId = null; state.scid = null; state.port = null;
  // **8 个字段一次清全**（原来只清 4 个：ImgHeight/W/H/cacheKey 会漏，和 stop() 不一致）
  resetShotBasis();
  state.lastInputAt = null;      // pickRoi 的兜底 ROI 用它，不清会拿上一块屏的坐标当中心
  lastReuseResult = null;        // **复用检查缓存也作废**，否则新建屏后还在用旧的判定
  lastReuseCheckAt = 0;
  clearPersistedState();         // **盘上的记录也清掉**，否则下个进程会去复用死屏
  // **hwcPrev 必须清掉**：不清的话，重建时 getprop 已经是 1，于是 hwcPrev 被记成 '1'，
  // stop 时又恢复成 1，全局 debug.sf.enable_hwc_vds 残到重启（对抗审查 S1）。
  state.hwcPrev = null;
  state.hwc = null;
  state.systemDecorations = false;
  return { ...dead, reason };
}

/** 取虚拟屏上当前前台 App 的窗口串（胶囊用来显示"AI 在操作 XX"）。 */
/**
 * **判断虚拟屏上还有没有 App 在跑。**
 *
 * 用户 2026-11-25 报：「我从后台把 App 划掉、或者它自己崩了，AI 应该知道」。
 *
 * 以前 AI 完全不知道 —— 而且更糟的是**所有信号都在往错的方向引导**：
 *   · 截图 → 纯黑 PNG，但 ok:true
 *   · OCR → 「识别到 0 行文字」
 *   · vdisplay_ui → 「可能是游戏/自绘 UI，或 App 还没渲染完」
 *   · status → focusedApp 是原始 dumpsys 文本，AI 读不出「没 App 了」
 *
 * 所以加这个函数，把「屏上有没有 App」变成一个**明确的枚举**。
 *
 * 判据用两层（都是已有能力，不引入新依赖）：
 *   ① dumpsys activity activities 里这块屏还有没有 task（occupancy.js 已经在解析）
 *   ② mCurrentFocus 是不是 null
 *
 * @returns {Promise<{state:'app'|'empty'|'unknown', pkg:string, taskCount:number, focus:string, adbOk:boolean}>}
 */
export async function screenState() {
  const out = { state: 'unknown', pkg: '', taskCount: 0, focus: '', adbOk: false };
  const disp = state.displayId;
  if (!disp) return out;
  try {
    /* ① 这块屏上还有没有 task —— 这是最可靠的判据 */
    const raw = await shell('dumpsys activity activities 2>/dev/null');
    if (raw && String(raw).trim()) {
      out.adbOk = true;
      const { parseDisplays } = await import('./occupancy.js');
      const map = parseDisplays(raw);
      const list = map.get(Number(disp)) || [];
      out.taskCount = list.length;
      if (list.length > 0) {
        out.state = 'app';
        out.pkg = list[0].pkg || '';
      } else {
        out.state = 'empty';
      }
    }
    /* ② 焦点作为佐证（也可能因为转场短暂为 null，所以不单独用它判 empty） */
    const f = await shell(
      `dumpsys window displays 2>/dev/null | sed -n "/mDisplayId=${disp}/,/mDisplayId=/p" | grep -E "mCurrentFocus|mFocusedApp"`
    );
    out.focus = String(f || '').trim();
    const focusNull = /mCurrentFocus=null/.test(out.focus);
    if (out.state === 'unknown' && out.focus) {
      out.state = focusNull ? 'empty' : 'app';
      const m = out.focus.match(/u\d+ ([\w.]+)\//);
      if (m) out.pkg = m[1];
    }
    /* **不凭 mCurrentFocus=null 判僵尸态**（2026-12-17 复核）：mHasContent
     * 对虚拟屏恒为 false，而前台转场或 DisplayHost 的 PRIVATE 屏正常时也可能
     * 短暂拿不到 mCurrentFocus。据此自动拆屏/报错曾在真实设备上缺乏对照实验
     *（见 docs/产品意图.md 第六节：自动修复的判据必须能验证）。这里只按任务数
     * 报 app / empty；是否真的渲染纯黑由调用方看图判断。 */
  } catch { /* 保持 unknown */ }
  return out;
}

/** 把 screenState 的结果转成一句人能看懂的话。没有 App 时明确说「截图会黑」。 */
export function describeScreenState(st) {
  if (!st || st.state === 'unknown') return '';
  if (st.state === 'empty') {
    return '⚠️ 这块屏上**已经没有 App 了**（可能被你从后台划掉、或者它自己崩了）。\n'
      + '   截图会是纯黑、OCR 读到 0 行 —— 这不是「加载中」，是真的没东西。\n'
      + '   要恢复的话重新 vdisplay_launch 一个 App。';
  }
  return '';
}


export async function focusedApp() {
  if (!state.displayId) return '';
  const r = await shell(`dumpsys window displays 2>/dev/null | sed -n "/mDisplayId=${state.displayId}/,/mDisplayId=/p" | grep -E "mCurrentFocus|mFocusedApp"`);
  return String(r || '').trim();
}

export async function status() {
  const ids = await displayIds();
  const sf = await sfIds();
  const rawApp = state.displayId ? await shell(`dumpsys window displays 2>/dev/null | sed -n "/mDisplayId=${state.displayId}/,/mDisplayId=/p" | grep -E "mCurrentFocus|mFocusedApp" 2>/dev/null`) : "";
  /* **shell 失败时返回的是错误字符串，不能当成数据用。**
   *
   * 2026-11-30 实测抓到：focusedApp 拿到了
   * `"Command failed: adb -s 127.0.0.1:5555 shell dumpsys window ..."`，
   * 然后 syncRiskLevel 的正则从里面抓出 "dev" 当包名 ——
   * 于是「计算器」永远对不上，风控等级一直是未评估。
   */
  const _rawErr = /^Command failed|^error:|^adb: error/i.test(String(rawApp || '').trim());
  const app = _rawErr ? '' : String(rawApp || '');
  if (app) {
    const _fi = parseFocusInfo(app);
    if (_fi.pkg) { state.lastPkg = _fi.pkg; state.lastActivity = _fi.activity; state.lastFocus = app.trim(); }
  }
  return {
    running: await alive(),
    displayId: state.displayId,
    sfId: state.sfId,
    uptimeSec: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
    dpi: state.dpi,                              // 池的金丝雀身份（U8 实测 320/321 可区分）
    width: state.width, height: state.height,   // 转屏后这两个值会变，坐标空间跟着变
    allDisplays: ids ? [...ids].sort((a, b) => a - b) : null,   // null 表示查询失败，不是没有屏
    scrcpyScreens: sf ? [...sf] : null,
    focusedApp: app.trim(),
  };
}

/**
 * 这块 displayId 现在在系统里还存不存在（真值，不是内部状态）。
 *
 * 为什么需要：`status()` 的 running 来自 `alive()`，而 `alive()` 看的是内部 state
 * 和持久化文件，**不是系统真值**。daemon 被 OOM 杀掉、scrcpy server 自己退出、
 * 或者 SurfaceFlinger 把屏收掉，state 都还写着「在跑」。
 * 2026-11-22 实机抓到的就是这种：/status 报 displayId=763 uptime=309，
 * 系统里那块屏早就没了，后续所有操作都对着空气发。
 */
export async function displayExists(displayId) {
  const id = String(displayId || '').trim();
  if (!id) return false;
  const ids = await displayIds();
  if (!ids) return true;        // 查询失败时不敢断言「没了」
  return ids.has(id) || ids.has(Number(id));
}

/**
 * 这块屏**当前有没有内容**（系统真值，`dumpsys display` 里的 mHasContent）。
 *
 * 2026-11-22 实机踩到：虚拟屏跑久了会变成「屏还在、但 mHasContent=false」——
 * 也就是 display 对象还在，SurfaceFlinger 已经不给它合成内容了。
 * 表现就是用户看到的黑屏，而 status() 还报 running:true、帧也能取到（全黑的图）。
 *
 * 判据用系统真值，不看内部状态。
 *
 * @returns {Promise<boolean|null>} true=有内容 / false=空的 / null=查询失败（不敢断言）
 */
export async function displayHasContent(displayId) {
  const id = String(displayId || '').trim();
  if (!id) return null;
  try {
    /* **必须 -A20 + 行尾锚定，不能 -A6 无锚定。**
     *
     * 2026-11-23 实测：`mDisplayId=877` 这种字符串在 dumpsys 里出现很多次，
     * 不加 `$` 锚定就会匹配到别的段落；`-A6` 在某些屏上也覆盖不到 mHasContent
     * （手工对比：878 用 -A6 返回空，用 -A20+锚定才拿到 false）。
     * 读错的后果很严重 —— tick 会以为「屏空了」去拆一块好好的屏，
     * 正是用户报的「浮窗突然没了但说已创建」那条 bug。
     */
    const out = await shell(
      `dumpsys display 2>/dev/null | grep -A20 'mDisplayId=${id}$' | grep -m1 "mHasContent="`
    );
    const t = String(out || '');
    if (t.includes('mHasContent=true')) return true;
    if (t.includes('mHasContent=false')) return false;
    return null;   // 没匹配到，可能是查询抖动
  } catch {
    return null;
  }
}

/**
 * 把内部状态标记为「屏已经没了」。
 *
 * 只改状态、不动进程：真要说停，走 stop()。
 * 这里用于对账发现系统真值和内部状态不一致时，让上层知道需要重建，
 * 而不是继续对着一个不存在的 displayId 操作。
 */
export async function markLost() {
  invalidateFastReuse('markLost');
  const lost = state.displayId;
  /* 别的进程正在主动关屏 → 这不是意外丢失（2026-12-04 对抗审查 H3）。
   * 墓碑 5 分钟内有效：进程中途崩掉也不会永久挡住真正的恢复。 */
  try {
    const j = JSON.parse(readFileSync(VD_STOPPING_FILE, 'utf8'));
    let ownerAlive = false;
    const _ownerPid = Number(j?.pid);
    /* pid 0 是「当前进程组」，kill(0,0) 永远成功 → 缺 pid 的畸形墓碑会被误判成活着 */
    if (_ownerPid > 0) {
      try {
        process.kill(_ownerPid, 0);
        ownerAlive = true;
        /* pid 会被复用（2026-12-04 复核）：核对命令行确实是我们的 node 进程。
         * 读不到 /proc 就保守认为活着（最多多等 5 分钟，不会永久卡死）。 */
        try {
          const cmd = readFileSync('/proc/' + _ownerPid + '/cmdline', 'utf8').replace(/\0/g, ' ');
          if (!/node|dsh/.test(cmd)) ownerAlive = false;
        } catch { /* 保守：保持 true */ }
      } catch { ownerAlive = false; }
    }
    const _age = Date.now() - Number(j?.at || 0);
    /* **同一个 displayId 被主动关掉过**：这是最精确的证据，不看主人死活
     *（2026-12-04 复核 #6）。displayId 递增分配、不会很快复用，所以不会误挡别的屏。 */
    if (_age < 5 * 60 * 1000 && j?.displayId != null && Number(j.displayId) === Number(lost)) {
      console.error('[vd] 这块屏是主动关掉的（墓碑 displayId 匹配），不标记为意外丢失');
      diag('state', 'skip-tombstone', { displayId: lost });
      return { ok: true, lost, skipped: 'stopping' };
    }
    /* 正在关屏中（还没记下 displayId）时才看主人是否活着。 */
    if (ownerAlive && !j?.displayId && _age < 5 * 60 * 1000) {
      console.error('[vd] 另一个进程正在主动关屏，不标记为意外丢失');
      return { ok: true, lost, skipped: 'stopping' };
    }
  } catch { /* 没有墓碑就按正常流程走 */ }
  /* **先看盘上的事实，别拿内存里的旧值下判断**（2026-12-04 P0）。
   *
   * 每个进程各持一份内存 state、只在启动时读一次盘，所以别的进程关屏之后
   * 这里的内存还留着旧 displayId。原来据此就判「意外丢失」并打标记，
   * 看门狗随后把用户刚关掉的屏重建回来。
   * 盘上 displayId 为空 = 已经有人主动关了，这不是丢失。 */
  try {
    /* **必须读自己槽位**（2026-12-04 复核 N1）：v2 文档顶层没有 displayId，
     * 直接读整个文件会让 `!j.displayId` 恒为真，空屏丢失时永远不恢复。 */
    const j = readStateDoc().screens[screenKey()] || null;
    if (j && !j.displayId && !(state.launchedPkgs && state.launchedPkgs.length)) {
      console.error('[vd] 盘上显示屏已关闭（别的进程关的），不标记为意外丢失');
      /* 收尾要跟正常丢失路径一致：只清 displayId 会留下 sfId/scid 和内存里的
       * App 清单，进程一重启清单就没了（复核 L2）。 */
      state.displayId = null;
      state.sfId = null;
      state.scid = null;
      state.startedAt = 0;
      state.lastScreenPkgs = [];
      state.lastScreenPkgsAt = Date.now();
      state.launchedPkgs = [];
      try { savePersistedState(); } catch { /* ignore */ }
      return { ok: true, lost, skipped: 'already-stopped' };
    }
    /* 盘上为空但内存里还有 App：可能是池里另一块屏留下的过期快照
     *（destroy A 落盘 null，切到 B 却不落盘）。这时跳过会让 B 永远不恢复，
     * 所以按丢屏处理（2026-12-04 复核 L1）。 */
    if (j && !j.displayId) {
      console.error('[vd] 盘上无屏但内存里还有 App，按意外丢失处理');
    }
  } catch { /* 读不到就按正常流程走 */ }
  state.displayId = null;
  state.sfId = null;
  state.scid = null;
  state.startedAt = 0;
  /* **屏意外消失 ≠ 用户不要它了**（2026-12-04）。
   *
   * 原来这里直接 clearPersistedState()，把「屏上有哪些 App」一起删掉，
   * 重建时根本不知道该恢复什么，看门狗也没有任何信号可以依据。
   *
   * 现在只打 needsRecovery 标记，让看门狗重建空屏；不保存任何自动恢复清单，
   * 用户主动 stop() 会清掉这个标记，所以看门狗不会把用户关掉的屏又拉起来。
   */
  state.lastScreenPkgs = [];
  state.lastScreenPkgsAt = Date.now();
  state.launchedPkgs = [];
  state.needsRecovery = true;
  diag('state', 'mark-lost', { displayId: lost }); state.needsRecoveryAt = Date.now();
  try { savePersistedState(); } catch { /* 落盘失败不影响内存状态修正 */ }
  return { ok: true, lost };
}

/**
 * 把 App 投到虚拟屏。
 *
 * 必须先 force-stop：如果这个 App 已经跑在主屏后台，`am start --display N` 只会把
 * 那个已有任务拉到前台（实测踩过：计算器就是这么跑到主屏、把用户的视频顶掉的）。
 * 投完还要**校验主屏焦点没变**，变了立刻切回去——「不影响主屏」是硬要求。
 */
/**
 * **取走「停止请求」—— 浮窗的红色按钮写下的。**
 *
 * 2026-11-23：浮窗是完全独立的 APK，它不知道 screenId，也没法直接调 adb。
 * 所以它只能把「用户要求停这块屏（按帧服务端口标识）」写进一个文件，
 * 由插件/daemon 侧读到后执行真正的停屏。
 *
 * @returns {Promise<number|null>} framesrv 端口；没有请求返回 null
 */
export async function takeStopRequest() {
  try {
    const r = await adb(['shell', 'cat /data/local/tmp/dshframe/stop-request 2>/dev/null']);
    const txt = String(r.out || '').trim();
    if (!txt) return null;
    const p = Number(txt);
    await adb(['shell', 'rm -f /data/local/tmp/dshframe/stop-request']).catch(() => {});
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch { return null; }
}

/**
 * **给一块已经存在的屏重连控制通道。**
 *
 * 2026-11-23 审查抓到：复用分支直接 return，从不重连 socket ——
 * 而 socket 只在 start() 的新建路径里建立（`state.sockets[1]` 是控制通道）。
 * 持久化只存 displayId/sfId/scid/宽高，不存 socket。
 *
 * 后果：DSH 引擎重启、插件热重载之后，屏还在、start() 报 reused:true 一切正常，
 * 但 hold / multitouch / 中文 paste 全部静默失效 —— 再点普通 tap 会回落 adb input，
 * 看着「还能用」，进一步掩盖问题。用户感受是「昨天还能用今天坏了」。
 *
 * @returns {Promise<boolean>} 重连成功了吗
 */
export async function reconnectControl() {
  try {
  /* **port 丢了就从 adb forward 反查**（2026-12-02 修）。
   *
   * 用户实测踩到：复用旧屏时报「视频流没接上（屏可能没起）」，
   * 但屏明明在跑。根因：`state.port` 是 `28000 + 随机数`，
   * 进程重启后就丢了，持久化文件里也是 null。
   *
   * 而 adb forward 隧道**仍然存在**（tcp:28xxx → localabstract:scrcpy_<scid>），
   * 所以可以反查：列出所有 forward，找 localabstract 匹配当前 scid 的那条，
   * 从里面取出 tcp 端口。
   */
  if (state.displayId && state.scid && !state.port) {
    try {
      /* **用 adb() 不是 shell()**（2026-12-02 修，第一次写错）。
     * `shell(cmd)` 内部会拼成 `adb shell <cmd>` —— 等于在手机上再跑一次 adb，
     * 那当然看不到宿主机的 forward 列表。
     * 直接调 adb(['forward','--list']) 才对。
     */
    const _fr = await adb(['forward', '--list'], 8000).catch(() => ({ out: '', err: '' }));
    const _fl = `${_fr.out || ''}${_fr.err || ''}`;
      /* 格式：127.0.0.1:5555 tcp:28429 localabstract:scrcpy_xxx */
      for (const _line of String(_fl || '').split('\n')) {
        if (!_line.includes('scrcpy_' + state.scid)) continue;
        const _m = _line.match(/tcp:(\d+)/);
        if (_m) { state.port = Number(_m[1]); break; }
      }
    } catch { /* 查不到就按失败处理 */ }
  }
    if (!state.displayId || !state.scid || !state.port) return false;
    if ((state.sockets?.length || 0) >= 2) return true;   // 已经连着
    const target = await adbTarget();
    /* **forward 已经存在就别重复建**（2026-12-02 踩到）。
     *
     * `adb forward` 对已存在的 tcp 端口会**先移除再重建**，
     * 而重建的瞬间，scrcpy 那一侧的连接就断了 ——
     * 表现为「socket 能连上但收不到数据」，因为我们把刚建好的隧道又拆了一次。
     *
     * restartEncoder 里已经建过 forward，这里要跳过。
     */
    let _fwdExists = false;
    try {
      const _fr2 = await adb(['forward', '--list'], 6000);
      const _txt2 = `${_fr2.out || ''}${_fr2.err || ''}`;
      _fwdExists = String(_txt2).includes(`tcp:${state.port}`)
        && String(_txt2).includes(`scrcpy_${state.scid}`);
    } catch { /* 查不到就当不存在，重建也无害 */ }
    if (!_fwdExists) {
      await adb(['forward', `tcp:${state.port}`, `localabstract:scrcpy_${state.scid}`]);
    }
    const net = await import('node:net');
    const videoMod = await import('./video.js');
    if (!state.videoReader) state.videoReader = videoMod.createReader();
    const connectOne = (isVideo) => new Promise((res) => {
      const s = net.connect(state.port, '127.0.0.1', () => res(s));
      s.on('error', () => res(null));
      if (isVideo) {
        /* **闭包捕获 reader，不读动态 state**（2026-11-30 修）。
         *
         * `state` 是模块级 let，pool 切换活动屏时会被替换。
         * 原来的 `state.videoReader` 在回调执行时才求值 ——
         * 第一块屏的 socket 数据会 push 进第二块的 reader，
         * 两个 H.264 流混进一个解析器，帧全乱（静默污染）。
         */
        const _myReader = state.videoReader;   // 建屏那一刻的，不随后续切换变化
        s.on('data', (d) => { try { videoMod.push(_myReader, d); } catch { /* ignore */ } });
      } else {
        s.on('data', () => {});
      }
    });
    const a1 = await connectOne(true);
    await new Promise((r) => setTimeout(r, 500));
    const a2 = await connectOne(false);
    const socks = [a1, a2].filter(Boolean);
    if (socks.length < 2) {
      for (const sk of socks) { try { sk.destroy(); } catch { /* ignore */ } }
      return false;
    }
    state.sockets = socks;
    return true;
  } catch { return false; }
}

/**
 * @param {string} pkg 包名
 * @param {string} [activity] activity 名
 * @param {'move'|'fresh'} [mode='move'] 投屏方式
 *   · move （默认）—— **接管已有实例**：不 force-stop，直接 am start --display。
 *     AOSP 的 findTask 会遍历所有显示器找已有任务，找到就 reparent 过来。
 *     实测（2026-11-24）：Edge 的 Task #26132 从 display 0 搬到虚拟屏，
 *     **同一个 task ID、同一个进程、86 个标签一个没丢**，CDP 照样能操作。
 *   · fresh —— 强制重开：先 force-stop 再启动。旧行为，会杀掉主屏实例。
 *     只有确实需要"干净启动"时才用（比如 App 状态坏了）。
 */
/* **home/launcher 类包的黑名单查询**（2026-12-11 事故后加）。
 *
 * 系统桌面是 type=home 的全局单例：`am start --display N` 会把主屏那个
 * task 直接 reparent 到虚拟屏，连带把 Quickstep 的手势服务搬走 ——
 * 主屏上滑/多任务当场失灵，用户以为手机坏了。
 *
 * 这条护栏是硬拒绝，不做「尽力而为」。缓存 60 秒，避免每次 launch 都查。
 */
let _homePkgsCache = null;
let _homePkgsAt = 0;
async function homePackages() {
  if (_homePkgsCache && Date.now() - _homePkgsAt < 60000) return _homePkgsCache;
  const set = new Set();
  try {
    const out = await shell('cmd package query-activities -a android.intent.action.MAIN '
      + '-c android.intent.category.HOME 2>/dev/null');
    for (const line of String(out || '').split('\n')) {
      const m = line.match(/packageName=([a-zA-Z0-9._]+)/);
      if (m) set.add(m[1]);
    }
  } catch { /* 查不到就返回空集合，不让查询本身阻塞启动 */ }
  _homePkgsCache = set;
  _homePkgsAt = Date.now();
  return set;
}

const LAUNCH_EXTRA_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const LAUNCH_EXTRA_BAD_STR_RE = /[\x00-\x1f\x7f;&|`$()<>\\'"*?[\]{}!]/;

/**
 * 把 vdisplay_launch extras 规整成 am start 的 --es/--ei/--ez 参数。
 * 键名严格白名单；值只允许 string / 32 位整数 / boolean；字符串拒绝 shell 元字符/控制字符，
 * 并且最终仍用单引号转义，绝不直接拼接未转义内容。
 */
export function buildLaunchExtraArgs(extras) {
  if (extras === undefined || extras === null) return { ok: true, args: '' };
  if (typeof extras !== 'object' || Array.isArray(extras)) {
    return { ok: false, hint: 'extras 必须是普通对象（如 {"display":909,"flag":true,"name":"x"}）。' };
  }
  const entries = Object.entries(extras);
  if (entries.length > 32) return { ok: false, hint: 'extras 最多 32 项。' };
  const shq = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
  const parts = [];
  for (const [k, v] of entries) {
    if (!LAUNCH_EXTRA_KEY_RE.test(k)) {
      return { ok: false, hint: `extras 键名不合法：${String(k).slice(0, 40)}（只允许字母数字下划线点和短横，1~64 字符）。` };
    }
    if (typeof v === 'boolean') {
      parts.push(`--ez ${k} ${v ? 'true' : 'false'}`);
    } else if (typeof v === 'number') {
      if (!Number.isInteger(v) || v < -2147483648 || v > 2147483647) {
        return { ok: false, hint: `extras[${k}] 必须是 32 位整数。` };
      }
      parts.push(`--ei ${k} ${v}`);
    } else if (typeof v === 'string') {
      if (v.length > 2048) return { ok: false, hint: `extras[${k}] 字符串超过 2048 字符。` };
      if (LAUNCH_EXTRA_BAD_STR_RE.test(v)) {
        return { ok: false, hint: `extras[${k}] 含 shell 元字符或控制字符，已拒绝。` };
      }
      parts.push(`--es ${k} ${shq(v)}`);
    } else {
      return { ok: false, hint: `extras[${k}] 只允许 string / 32 位整数 / boolean。` };
    }
  }
  return { ok: true, args: parts.join(' ') };
}

export async function launch(pkg, activity, mode = 'move', uri = '', extras = null) {
  /* **所有入口都必须在这里校验参数**（2026-12-17 审查）：
   * 插件的 tools.launch 有白名单，但 daemon/MCP/CLI 曾把 activity 原样拼进
   * `am start -n pkg/activity`，`;` 能注入任意 shell 命令。vd.launch 是
   * 所有入口的必经之路，白名单放在这里才堵得住。 */
  pkg = String(pkg || '').trim();
  if (!/^[a-z][\w.]*$/i.test(pkg)) {
    return { ok: false, hint: 'pkg 不合法：只允许字母、数字、下划线和点。' };
  }
  activity = String(activity || '').trim();
  if (activity && !/^[A-Za-z_$][\w.$]*$/.test(activity)) {
    return { ok: false, hint: 'activity 不合法：只允许字母、数字、下划线、$ 和点，不能有分号空格等。' };
  }
  const _extraRes = buildLaunchExtraArgs(extras);
  if (!_extraRes.ok) return { ok: false, hint: _extraRes.hint };
  /* **硬拒绝把 home/launcher 投到虚拟屏**（2026-12-11 真实事故）。
   * 这不是性能或体验问题，是会把用户主屏搞坏的操作。 */
  try {
    const homes = await homePackages();
    if (homes.has(String(pkg || ''))) {
      return {
        ok: false, blocked: true, reason: 'home-package',
        hint: `⛔ 拒绝：${pkg} 是系统桌面（type=home 的全局单例）。`
          + '\n   把它投到虚拟屏会把**主屏那个任务搬走**，主屏的上滑手势和'
          + '多任务随之失灵（2026-12-11 已发生过一次）。'
          + '\n   要「回到桌面」请用 vdisplay_input { kind:"key", key:"KEYCODE_HOME" }，'
          + '那会打开虚拟屏专属的桌面替身，不动主屏。'
          + '\n   要离开当前 App，也可以直接 launch 另一个普通 App。',
      };
    }
  } catch { /* 查询失败不阻塞正常启动 */ }

  // 投完 App 立刻把它的风控等级同步给浮窗（不等下一次 input）
  setTimeout(() => { try { syncRiskLevel(); } catch { /* ignore */ } }, 2500);
  const s = await start();
  if (!s.ok) return { ok: false, hint: s.hint };

  const mainBefore = await mainFocus();

  /* **App 已经跑在这块虚拟屏上时不要 force-stop。**
   *
   * 2026-11-21 「热成像助手」对话反馈「调用一会摄像头就没了」：
   * logcat 显示 com.jminno.thermal 每约 2 分钟被 Force stopping 一次，
   * 因为它每轮迭代都调 launch 想刷新屏，而这里无条件 force-stop，
   * 把正在开相机的进程杀了，相机客户端跟着断。
   *
   * 原注释担心的坑是「App 已在主屏后台 → am start --display 只拉主屏任务」，
   * 但它如果已经在那块屏上跑着，这个担心不成立；reuse 反而保住了
   * 它的相机、连接和进度。
   */
  const _onVdL = await shell(`dumpsys window displays 2>/dev/null | grep -A30 "mDisplayId=${state.displayId}" | grep -c "${pkg}"`);
  const _alreadyOnDisplay = Number(String(_onVdL).trim()) > 0;
  /* **绝对不能 force-stop 用户正在主屏用的那个 App。**
   *
   * 2026-11-23 产品审查抓到：`mainBefore` 算出来只用于事后播报，**不拦**。
   * 而这里的 force-stop 是无条件的（只排除了「已经在这块虚拟屏上」）——
   * 于是用户在剪映里剪视频，AI 投剪映到虚拟屏 → **进程被杀、草稿丢失**。
   *
   * 正确做法：发现目标就是主屏前台 → 直接拒绝，如实告诉调用方。
   * 不杀、也不投（投了也会把主屏任务搬走）。
   */
  /* **fail-closed：测不到主屏焦点就拒绝 move，不许赌运气。**
   *
   * 第一性原理审查（2026-11-24）抓到：这里原来是 fail-open ——
   * `mainFocus()` 返回空串时（建屏/销毁瞬间、adb 抖动、dumpsys 超时），
   * 上面那个 `if (_mainPkg && ...)` 直接跳过守卫，
   * 而 move 模式会把主屏上该 App 的任务 reparent 走 ——
   * **用户正看着的 App 会当场消失**。
   *
   * 「不打扰用户」这种硬约束不能靠"恰好测到了"来保证。
   * 测不到就拒绝，让 AI 重试一次或者改用 fresh 模式（fresh 会 force-stop，
   * 反而更明确：用户能看到 App 被重启，而不是凭空被搬走）。
   */
  const _mainPkg = String(mainBefore || '').split('/')[0].trim();
  if (!_mainPkg && mode === 'move') {
    return {
      ok: false,
      /* **不要推荐 mode:"fresh"。**
       * 2026-11-26 对抗审查抓到：fresh 分支会**无条件 force-stop**
       * （`if (!_alreadyOnDisplay && mode !== 'move') am force-stop`），
       * 而主屏检查恰恰需要 mainFocus 成功 —— 测不到焦点时推荐 fresh，
       * 等于把 AI 引向「杀掉用户正在用的 App」这条更危险的路。
       * 正确做法：确认不了就不动，等用户切走或者直接问用户。
       */
      hint: '测不到主屏当前焦点，为了不误把你主屏上正在用的 App 搬走，这次不动。'
        + ' 建议：① 稍等 1-2 秒重试（多半是转场中）；'
        + '② 调 vdisplay_status 看看现在什么状态；'
        + '③ 还是不行就直接问用户「现在能用你的手机吗」。'
        + '**不要用 mode:"fresh" 绕过 —— 它会 force-stop 主屏上那个 App。**',
    };
  }
  if (_mainPkg && _mainPkg === pkg) {
    return { ok: false, hint: `「${pkg}」现在正在用户主屏前台使用，投到虚拟屏会杀掉它`
      + `（用户可能正在里面编辑东西，比如剪视频）。先让用户切到别的 App，`
      + `或者换一个不冲突的目标。` };
  }
  /* **mode='move' 时不 force-stop，让系统搬任务。**
   *
   * 这是用户 2026-11-24 明确要的：「后台开过的 app 就不需要重开了吧」。
   * 实测证明可行：不 force-stop 时 am start --display 会 reparent 已有任务，
   * 进程和状态全保住。force-stop 反而是"重进"的来源。
   */
  if (!_alreadyOnDisplay && mode !== 'move') {
    await shell(`am force-stop ${pkg}`);
    await sleep(600);
  }
  if (!state.launchedPkgs.includes(pkg)) state.launchedPkgs.push(pkg);
  /* **投一个就写一次盘**（2026-12-04）：原来只有 start/restartEncoder 才落盘，
   * daemon 被 OOM 杀掉时内存里的列表跟着没，重建屏不知道该拉回哪些 App。
   * 一次原子写只有几毫秒，换的是崩溃后还能恢复。 */
  savePersistedState();

  // 省略 activity 时不能只写 `-n <pkg>`——实测报 Bad component name。
  // 先用 resolve-activity 查出默认入口，查不到再退回 monkey 的 launcher intent。
  let comp;
  if (uri) {
    /* **深链用 VIEW Intent**：不能走 `-n pkg/launcherActivity`，那会忽略 data URI。
     * URI 用单引号包起来并转义单引号，防止 `&`/`?` 和控制字符破坏 shell。 */
    const _q = "'" + String(uri).replace(/'/g, "'\\''") + "'";
    comp = `-a android.intent.action.VIEW -d ${_q} -p ${pkg}`;
  } else if (activity) {
    comp = `-n ${pkg}/${activity}`;
  } else {
    const res = await shell(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg} 2>/dev/null | tail -1`);
    const m = String(res).trim().match(/^([\w.]+)\/([\w.$]+)$/);
    comp = m ? `-n ${m[1]}/${m[2]}` : `-a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg}`;
  }
  const out = await shell(`am start --display ${state.displayId} ${comp}${_extraRes.args ? ' ' + _extraRes.args : ''}`);
  globalThis.__vdMark && globalThis.__vdMark('pre-launch-2000');
  /* **轮询焦点代替盲等 2 秒。**
   * 原来 `am start` 后固定 sleep(2000) 再查一次焦点 —— 焦点通常 300-600ms 就到，
   * 后面 1.4 秒全是白等；而 App 起得慢时 2 秒又不够，照样误判。
   * 现在每 120ms 查一次，出现目标包立刻往下走，最多 3 秒。 */
  let onVd = '';
  {
    const _t0 = Date.now();
    for (;;) {
      onVd = await shell(`dumpsys window displays 2>/dev/null | sed -n "/mDisplayId=${state.displayId}/,/mDisplayId=/p" | grep -E "mCurrentFocus|mFocusedApp"`);
      if (String(onVd || '').includes(pkg)) break;
      if (Date.now() - _t0 > 3000) break;
      await sleep(120);
    }
  }
  globalThis.__vdMark && globalThis.__vdMark('launch:focus-polled');
  /* **必须定义**：替换 sleep(2000) 时这行被误删了，导致 launch 抛 ReferenceError。 */
  const landedOnVd = String(onVd || '').includes(pkg);
  {
    const _fi = parseFocusInfo(onVd);
    if (_fi.pkg) { state.lastPkg = _fi.pkg; state.lastActivity = _fi.activity; state.lastFocus = String(onVd || '').trim(); }
  }

  // 校验主屏
  const mainAfter = await mainFocus();
  // 只有**两边都测到**且真的不同，才算"主屏被抢"。空值代表"没测到"，不能当变化——
  // 之前用空值比较，导致前后都是 B 站却报"主屏被抢、已切回"（假报警，踩过）。
  const bothKnown = Boolean(mainBefore) && Boolean(mainAfter);
  // **绝对不对主屏做任何操作。**
  // 以前这里会在"判定主屏被抢"时跑 monkey 把原来的 App 拉回来，
  // 但那个判定在"用户自己在这 2 秒里切了 App"时会误判——于是插件反过来
  // 用 monkey 改了用户的主屏，比它要防的问题更打扰人（复核实测踩到）。
  // 现在只观察、只报告，让调用方决定。
  const mainChanged = bothKnown && mainAfter !== mainBefore;
  const restored = false;

  return {
    ok: landedOnVd && !restored,
    displayId: state.displayId,
    landedOnVd,
    mainFocusBefore: mainBefore,
    mainFocusAfter: mainAfter,
    mainChanged,
    restoredMain: false,
    out: out.trim() || (landedOnVd ? '已在虚拟屏上启动' : '没落在虚拟屏上'),
  };
}

/**
 * **把某个 App 的任务搬到指定屏，不重启进程**（2026-12-01 加）。
 *
 * ## 为什么要这个
 *
 * 用户实测：用 `am start --display N` 把 App 从主屏搬到虚拟屏（或反过来），
 * App 会重启 —— 游戏/长任务应用的状态全丢。
 *
 * ## 原理
 *
 * Android 有个系统级命令：
 *   `cmd activity display move-stack <rootTaskId> <displayId>`
 *
 * 它只搬 task，不碰进程。实测：
 *   · 迁移前 B站 PID=28439，在主屏 Display #0
 *   · `move-stack 28031 1674`
 *   · 迁移后 PID 还是 28439，视频还在播，只是跑到虚拟屏上
 *
 * 对比 `am start --display`：那是「拉起一个 activity」，
 * 对 launchMode 特殊的 App（如游戏）会走重建路径。
 *
 * ## 限制
 *
 * 1. 要 rootTaskId —— 从 `dumpsys activity activities` 的
 *    `* Task{hash #ID type=... A=uid:pkg}` 里抓
 * 2. 只能移 root task（`* ` 开头的，不是 `  * ` 的子任务）
 *
 * @param {string} pkg        要搬的 App
 * @param {number} displayId  目标屏
 */
export async function moveTaskToDisplay(pkg, displayId) {
  /* **displayId=0 是主屏，合法**，不能当 falsy 拒绝 */
  if (!pkg) return { ok: false, hint: '要给 pkg' };
  if (displayId === undefined || displayId === null || !Number.isFinite(Number(displayId))) {
    return { ok: false, hint: '要给 displayId（0 = 主屏）' };
  }
  const targetDisplay = Number(displayId);

  let raw = '';
  try {
    raw = await shell('dumpsys activity activities 2>/dev/null');
  } catch (e) {
    return { ok: false, hint: '读 tasks 失败：' + String(e?.message || e) };
  }
  const text = String(raw || '');

  /* 逐行找 root task：`* Task{hash #ID type=... A=uid:pkg U=...}`
   * 注意：子任务的行是 `  * Task{`，前面有额外缩进，
   * 但正则用 `^\s*\*\s+Task` 会都匹配到 —— 需要区分。
   * 判据：root task 行的 `*` 前面只有空白，且该行不含 `rootOfTask=false`。
   */
  const found = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*\*\s+Task\{([0-9a-f]+)\s+#(\d+)\s+[^}]*?:([a-zA-Z][\w.]*)\s/);
    if (!m) continue;
    if (m[3] !== pkg) continue;
    found.push({ hash: m[1], taskId: Number(m[2]), line });
  }
  if (!found.length) {
    return { ok: false, hint: `没找到 ${pkg} 的任务。它可能没在运行，或者只有子任务。` };
  }
  const t = found[0];

  /* 记录它在哪个屏 */
  let fromDisplay = null;
  try {
    const idx = text.indexOf(t.line);
    if (idx > 0) {
      const ds = [...text.slice(0, idx).matchAll(/Display #(\d+)/g)];
      if (ds.length) fromDisplay = Number(ds[ds.length - 1][1]);
    }
  } catch { /* 拿不到就算了 */ }

  if (fromDisplay === targetDisplay) {
    return { ok: true, taskId: t.taskId, fromDisplay, hint: `${pkg} 已经在这块屏上了` };
  }

  try {
    const out = await shell(`cmd activity display move-stack ${t.taskId} ${targetDisplay} 2>&1`);
    const err = String(out || '');
    if (/Exception|Unknown rootTaskId|Error:/i.test(err)) {
      return { ok: false, taskId: t.taskId, fromDisplay, hint: 'move-stack 失败：' + err.slice(0, 200) };
    }
  } catch (e) {
    return { ok: false, taskId: t.taskId, hint: '执行失败：' + String(e?.message || e) };
  }

  await sleep(400);   // 等 WindowManager 完成 reparent
  return {
    ok: true, taskId: t.taskId, fromDisplay,
    hint: `已把 ${pkg} 从屏 ${fromDisplay ?? '?'} 搬到 ${targetDisplay}（**进程没重启**）`,
  };
}



/**
 * 取当前虚拟屏的一帧，只算哈希，不落盘。
 *
 * 为什么要这个：之前的 input() 只要 adb 不报错就返回 ok:true，**点空了也算成功**。
 * 实测（隔壁对线会话 15 张截图里有 5 张与上一张逐像素相同）意味着 一定比例 的操作是白点的，
 * 而调用方完全看不出来，只能靠额外交一张截图 + 模型看图才可能发现。
 * 所以每个输入动作前后各取一次哈希，变了才算真生效。
 */
/**
 * 往 scrcpy 的控制 socket 发一条控制消息。
 *
 * 为什么值得做：现在所有输入都走 `adb shell input`，那条路对中文必抛 NPE
 * （实测 `input text 中文` → java NPE），而且每次起一个子进程要 30–50ms。
 * scrcpy 的控制通道支持 SET_CLIPBOARD，实测设置页能粘进 `abc中文测试abc`，
 * 所以中文输入的正解是「写剪贴板 → KEYCODE_PASTE」。
 *
 * SET_CLIPBOARD 报文（scrcpy 5.x）：
 *   type=9 (1B) | sequence (8B i64) | paste (1B bool) | length (4B i32) | text (utf8)
 */
/**
 * 控制通道当前是否可用。返回 socket 或 null。
 *
 * tap/swipe 用它决定走 scrcpy 控制通道还是退回 adb input。
 * 注意：**必须检查 destroyed**，socket 断了但对象还在的情况实测会出现。
 */
function sendControlRaw() {
  const ctl = state.sockets?.[1];
  if (!ctl || ctl.destroyed) return null;
  return ctl;
}

function sendControl(buf) {
  const ctl = state.sockets?.[1];
  if (!ctl || ctl.destroyed) { invalidateFastReuse('control-socket'); return false; }
  try { ctl.write(buf); return true; } catch { invalidateFastReuse('control-write'); return false; }
}

let clipSequence = 0;

/** 把文字写进设备剪贴板。返回是否发成功。 */
export function setClipboard(text) {
  const body = Buffer.from(String(text ?? ''), 'utf8');
  const buf = Buffer.alloc(1 + 8 + 1 + 4 + body.length);
  let off = 0;
  buf.writeUInt8(9, off); off += 1;              // TYPE_SET_CLIPBOARD
  clipSequence += 1;
  buf.writeBigInt64BE(BigInt(clipSequence), off); off += 8;
  buf.writeUInt8(1, off); off += 1;              // paste = true（让设备侧标记为可粘贴）
  buf.writeInt32BE(body.length, off); off += 4;
  body.copy(buf, off);
  return sendControl(buf);
}

/**
 * 从视频流里拿一张实时画面。
 *
 * ## 和 `shot()` 的区别（实测数据）
 *
 * ```
 * shot()        screencap   143 ms/帧   7 fps   每次一次 adb 往返
 * liveShot()    视频流解码    4 ms/帧  25 fps   不占 adb 通道
 * ```
 *
 * 但 liveShot 有个**严格前提**：画面必须在他妈的动，scrcpy 才会发帧。
 * 静止的屏（空虚拟屏、纯黑）一个包都收不到，这时会返回 `ok:false`，
 * 调用方应该回退到 `shot()`。
 *
 * ## 为什么不是「更快就无脑用它」
 *
 * 它是**编解码后的画面**，可能比 screencap 少几个像素的精度（H.264 有损），
 * 而且要求画面有变化。所以策略应该是：
 *   · 要快的连续观察 → liveShot
 *   · 要一张确定准确的定帧 → shot
 *
 * @param {object} [o]
 * @param {string} [o.dir]  输出目录（默认 shots/frames）
 * @param {number} [o.width=0]     缩放宽度，0=原生
 * @returns {Promise<{ok:boolean, path?:string, width?:number, height?:number, ms?:number, fps?:number, hint?:string}>}
 */
export async function liveShot(o = {}) {
  const mod = await import('./video.js');
  const rd = state.videoReader;
  if (!rd) return { ok: false, hint: '视频流没接上（屏可能没起，或者用了不支持的 server 配置）' };

  const st = mod.stats(rd);
  if (!st.headerDone) return { ok: false, hint: `视频流头部还没到（已收 ${st.bytes} 字节）` };
  if (st.headerError) return { ok: false, hint: st.headerError };
  if (!st.hasKeyframe) {
    return {
      ok: false,
      hint: `视频流有 ${st.frames} 帧但缓冲里还没有关键帧（SPS/PPS），解不出来。`
        + '等画面变化出下一个关键帧，或者用 vdisplay_shot。',
      fps: st.fps,
    };
  }
  if (!st.frames) {
    return {
      ok: false,
      hint: `视频流已连上（${st.width}x${st.height}）但还没收到画面 —— `
        + 'scrcpy 只在画面变化时发帧，静止的屏收不到。这种情况用 vdisplay_shot。',
      fps: 0,
    };
  }

  const stamp = Date.now();
  const out = shots.makeFramePath({
    dir: o.dir ? String(o.dir) : undefined,
    now: stamp, kind: 'live', ext: 'jpg',
    displayId: state.displayId, pkg: state.lastPkg,
  });

  // **有常驻解码器就直接读内存**，实测远低于 1ms；没有才回退到按需解 GOP（约 240ms）
  const cached = mod.latestJpeg(rd);
  if (cached && cached.length) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(out, cached);
    const dec = mod.decoderStats(rd);
    return {
      ok: true,
      path: out,
      width: Number(o.width) || st.width,
      height: st.height,
      ms: 0,
      fps: st.fps,
      decoderFrames: dec.frames,
      frameAgeMs: dec.ageMs,
      displayId: state.displayId,
      source: 'persistent-decoder',
    };
  }

  const r = await mod.grabJpeg(rd, { out, width: Number(o.width) || 0, displayId: state.displayId, pkg: state.lastPkg });
  if (!r.ok) return { ok: false, hint: r.hint };
  return {
    ok: true,
    path: r.path,
    width: Number(o.width) || st.width,
    height: st.height,
    ms: r.ms,
    fps: st.fps,
    displayId: state.displayId,
    source: 'on-demand',
  };
}

/** 拿到当前这块屏的视频流解析器（给 video.js 的常驻解码器用） */
export function videoReader() {
  return state.videoReader;
}

/**
 * P0-2：**等画面稳了再截图。**
 *
 * ## 为什么比固定 sleep 强
 *
 * 原来点完之后 `sleep(500)` 再截图。撞上转场/动画中间态就会截到：
 * 半截页面、半透明叠层、运动模糊的字 —— 贵（一张 230-684 token）而且读不准，
 * 模型会判断"页面坏了"，然后做错决策。
 *
 * 现在用 32×32 灰度信号盯：**连续 stableMs 内 tailMad 都低于阈值**才截图。
 * 这个信号免费（本来就在收），粒度 25Hz，比 sleep 准得多。
 *
 * ## 和固定 sleep 的实测差别
 *
 * 固定 500ms：可能还在动（滑动惯性 800ms+），也可能早就稳了（白等）。
 * 这里：稳了立刻截，没稳就等，上限兜底。
 *
 * @param {object} [o]
 * @param {number} [o.stableMs=120]   要连续稳多久才算稳
 * @param {number} [o.maxWaitMs=2500] 最多等多久，超了就用当前帧
 * @param {number} [o.threshold=0.5]  tailMad 低于它算稳（实测滑动时 8-9，静止 0）
 * @returns {Promise<{waitedMs:number, stable:boolean}>}
 */
export async function waitStable(o = {}) {
  const mod = await import('./video.js');
  const st = state.videoReader;
  const stableMs = Number(o.stableMs) || 120;
  const maxWait = Number(o.maxWaitMs) || 2500;
  const th = Number(o.threshold) || 0.5;
  const t0 = Date.now();

  // 没有视频流就别等了，直接返回（调用方按老路走）
  if (!st || !st.sensor || !st.sensor.length) {
    return { waitedMs: 0, stable: null, hint: '没有灰度信号，无法判断稳定性' };
  }

  let quietSince = null;
  for (;;) {
    const m = mod.motion(st, { recent: 8 });
    const now = Date.now();
    if (m.tailMad !== null && m.tailMad < th) {
      if (quietSince === null) quietSince = now;
      if (now - quietSince >= stableMs) {
        return { waitedMs: now - t0, stable: true, tailMad: m.tailMad };
      }
    } else {
      quietSince = null;   // 又动了，重新计时
    }
    if (now - t0 >= maxWait) {
      return {
        waitedMs: now - t0,
        stable: false,
        tailMad: m.tailMad,
        hint: `等了 ${maxWait}ms 还没稳（tailMad=${m.tailMad}），直接截当前帧`,
      };
    }
    await sleep(60);
  }
}

/**
 * P0-3：**自动挑 ROI（局部放大）。**
 *
 * ## 为什么值得
 *
 * token 计价是 `⌈宽/42⌉ × ⌈高/42⌉`，低于 544×544 按地板价 169-180 收。
 * 所以同样 171 token：
 *   · 全屏 720 缩到 360 宽 → 只有 0.5x 像素（字糊）
 *   · 裁一块 360 宽原生 → **1:1 像素**（字清楚）
 *
 * 一倍清晰度的差价，就在这里。
 *
 * ## 怎么挑
 *
 * 优先级：
 *   ① 灰度 bbox（哪里在动）—— 0 成本
 *   ② 最近一次交互坐标 ±120px
 *   ③ 都不可用 → 返回 null，调用方走全屏
 *
 * 然后把区域扩 15% 边距，并保证**不超出屏幕**、**面积不超过整屏 35%**
 * （太大就没有裁剪的意义了）。
 *
 * @param {object} [o]
 * @param {number} [o.minArea=0.04]  区域至少占整屏多少（太小没信息）
 * @param {number} [o.maxArea=0.35]  超过这个比例就不裁了，直接全屏
 * @returns {{x:number,y:number,w:number,h:number,src:string}|null}
 */
export async function pickRoi(o = {}) {
  const mod = await import('./video.js');
  const st = state.videoReader;
  const W = state.width;
  const H = state.height;
  if (!(W > 0 && H > 0)) return null;

  const minArea = Number(o.minArea) || 0.04;
  // 输出宽度：裁剪区超过它就得不到放大收益，就是该往细里挑的信号
  /*
   * **默认输出宽度 544，不是 420。**
   *
   * token 计价是 ceil(w/42)*ceil(h/42)，544 以下全部按地板价 169 收。
   * 所以 420 见方和 544 见方**同一个价钱**，但 544 多了 29.5% 边长、68% 面积。
   *
   * 之前默认 420 是白扔分辨率 —— 纯粹是浪费，没有任何好处。
   * 544 = ceil(544/42)=13 → 13*13=169，正好卡在地板价线上。
   */
  const outW = Number(o.outputWidth) || 544;

  let box = null;
  let src = '';

  // ① 灰度 bbox：32×32 分辨率下 1 格 = 屏宽/32 ≈ 22px
  if (st && st.sensor && st.sensor.length) {
    const m = mod.motion(st, { recent: 10 });
    if (m.lastBbox) {
      const gx = W / 32;
      const gy = H / 32;
      box = {
        x: m.lastBbox.minX * gx,
        y: m.lastBbox.minY * gy,
        w: (m.lastBbox.maxX - m.lastBbox.minX + 1) * gx,
        h: (m.lastBbox.maxY - m.lastBbox.minY + 1) * gy,
      };
      src = 'sensor-bbox';
    }
  }

  // ② 回退：最近一次交互坐标
  if (!box && state.lastInputAt) {
    const { x, y } = state.lastInputAt;
    const r = 120;
    box = { x: x - r, y: y - r, w: r * 2, h: r * 2 };
    src = 'last-input';
  }

  if (!box) return null;

  // 扩 15% 边距（别把控件边缘切掉）
  const mx = box.w * 0.15;
  const my = box.h * 0.15;
  let x = Math.max(0, Math.round(box.x - mx));
  let y = Math.max(0, Math.round(box.y - my));
  let w = Math.round(box.w + mx * 2);
  let h = Math.round(box.h + my * 2);

  // 贴边修正
  if (x + w > W) w = W - x;
  if (y + h > H) h = H - y;
  if (w < 40 || h < 40) return null;

  const area = (w * h) / (W * H);
  if (area < minArea) {
    // 太小了，扩到最小面积（以中心扩）
    const need = Math.sqrt(minArea * W * H);
    const cx = x + w / 2;
    const cy = y + h / 2;
    w = Math.min(W, Math.round(need));
    h = Math.min(H, Math.round(need));
    x = Math.max(0, Math.min(W - w, Math.round(cx - w / 2)));
    y = Math.max(0, Math.min(H - h, Math.round(cy - h / 2)));
  } else if (w > outW) {
    /*
     * **判据是「裁剪后能不能 1:1」，不是「面积有没有超过某个比例」。**
     *
     * 第一版用 `area > 0.35` 判断该不该裁 —— 实测横屏 B站首页拿到 720×517、
     * 面积 0.32，刚好没超阈值于是原样返回，输出 420 宽时放大率只有 0.58x，
     * 白丢裁剪红利。
     *
     * 正确的判据：输出宽度是 outW 时，裁剪区宽度**超过 outW 就没有放大收益了**。
     * 这时候应该在包围盒里挑一块 outW 见方（且不超过 544 地板价上限）的子区，
     * 挑变化最密集的位置。这样无论画面动得多散，都能拿到 1:1 像素。
     */
    // 544 是地板价上限；再大就开始按面积收费了（560² = 196 token）
    const side = Math.min(Math.max(outW, 64), 544, W, H);
    const winCells = Math.max(1, Math.round((side / W) * 32));
    const hot = mod.densestCellWindow(st, winCells);
    if (!hot) return null;                      // 没有热力图数据，只能放弃
    const gx = W / 32;
    const gy = H / 32;
    w = side;
    h = side;
    x = Math.max(0, Math.min(W - w, Math.round(hot.cx * gx - w / 2)));
    y = Math.max(0, Math.min(H - h, Math.round(hot.cy * gy - h / 2)));
    src = `${src}+hotspot`;
  }

  return { x, y, w, h, src, area: Math.round(((w * h) / (W * H)) * 100) / 100 };
}

/**
 * 黑屏探针：判断这块屏上「视频/受保护内容」是不是抓不到。
 *
 * ## 为什么这条最要紧
 *
 * Android 对受保护内容（DRM 视频、银行界面）会给窗口设 `FLAG_SECURE`，
 * 任何截屏 API 拿到的都是**纯黑**。这不分 screencap / scrcpy 流 / MediaProjection
 * —— 全是黑的，是无 root 的硬边界。
 *
 * 所以它决定三条产品线的生死：
 *   · 会员长视频（腾讯/爱奇艺 VIP）
 *   · 微信视频号
 *   · 游戏过场动画
 *
 * ## 三态判定（必须分开记，不能混成「通过/失败」）
 *
 *   A 正常出画     → 视频区有内容，可以做
 *   B 视频区黑但 UI 可读 → FLAG_SECURE，结构性不可做
 *   C 整屏黑/App 拒启动  → 虚拟屏不支持这个 App
 *
 * B 和 C 的区别很重要：B 是「内容受保护」，C 是「这个 App 不认虚拟屏」。
 *
 * ## 判据
 *
 * 用灰度统计，不看像素内容：
 *   · 整屏 max == 0            → C（全黑）
 *   · 下半屏 max 很小、上半屏正常 → B（视频区黑，UI 可读）
 *   · 两半都有内容             → A
 *
 * @returns {Promise<{verdict:'A'|'B'|'C'|'?', ...}>}
 */
export async function probeSecure(o = {}) {
  const mod = await import('./video.js');
  const st = state.videoReader;

  // 先拿一张全尺寸帧做像素级统计（不走 OCR，快）
  const shotR = await shot(o.dir, { width: 360 });
  if (!shotR.ok) return { ok: false, verdict: '?', hint: `截图失败：${shotR.hint}` };

  const { execFile } = await import('node:child_process');
  // 用 ffmpeg 把图缩成 16x16 灰度，读原始像素 —— 比装图像库轻
  const raw = await new Promise((resolve) => {
    const p2 = execFile('ffmpeg', [
      '-v', 'error', '-i', shotR.path,
      '-vf', 'scale=16:16:flags=area,format=gray',
      '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
    ], { encoding: 'buffer', maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? null : stdout));
    if (!p2) resolve(null);
  });
  if (!raw || raw.length < 256) {
    return { ok: false, verdict: '?', hint: '读不出像素（ffmpeg 失败）' };
  }

  // 分上下两半统计（视频一般在上，UI 在下；这里只做粗判）
  const half = 128;   // 16x16 的上半 8 行 = 128 像素
  let upMax = 0, downMax = 0, upSum = 0, downSum = 0;
  for (let i = 0; i < 256; i += 1) {
    const v = raw[i];
    if (i < half) { upSum += v; if (v > upMax) upMax = v; }
    else { downSum += v; if (v > downMax) downMax = v; }
  }
  const upMean = upSum / half;
  const downMean = downSum / half;
  const wholeMax = Math.max(upMax, downMax);

  /*
   * 三态判定。
   *
   * **这里踩过一个假阳性，值得写下来。**
   *
   * 第一版规则是「上黑下亮 = FLAG_SECURE」。实测遇到一个「打开方式」选择器弹窗
   * （底部 bottom sheet + 黑色背景），上 max=0 下 max=189，被误判成 B。
   * 截图一看根本不是受保护内容，就是个选择器。
   *
   * 所以现在 B 判得更严：**必须同时**
   *   ① 上黑下亮，且
   *   ② 黑色区域占比很大（不是薄薄一条），且
   *   ③ 下半部有明显内容（说明 App 确实在渲染，只是上半部被屏蔽）
   *
   * 而且 B 只作为**怀疑**，最终确认要靠窗口标志（`secureWindows()`）。
   */
  let verdict = '?';
  let why = '';
  let confidence = 'low';
  if (wholeMax === 0) {
    verdict = 'C';
    why = '整屏纯黑 —— App 可能拒绝在虚拟屏渲染，或者根本没起来';
    confidence = 'high';
  } else if (upMax <= 6 && downMax > 40) {
    // 上黑下亮：可能是 FLAG_SECURE，也可能是底部弹窗，需要进一步确认
    verdict = 'B?';
    why = '上半屏纯黑、下半屏有明显内容 —— 疑似 FLAG_SECURE，但底部弹窗也会这样，需核对窗口标志';
    confidence = 'low';
  } else if (upMax > 20 && downMax > 20) {
    verdict = 'A';
    why = '上下都有内容，出画正常';
    confidence = 'high';
  } else {
    verdict = '?';
    why = `分不清（上 max=${upMax} 下 max=${downMax}）`;
    confidence = 'low';
  }
  // 顺便查一下窗口标志 —— 这才是 FLAG_SECURE 的权威证据
  let secureWins = null;
  try {
    const w = await shell('dumpsys window windows 2>/dev/null | grep -c "FLAG_SECURE"');
    secureWins = Number(String(w).trim()) || 0;
  } catch { /* 查不到就算了 */ }

  // 有窗口标志这个权威证据时，用它纠正 B?
  if (verdict === 'B?' && secureWins !== null) {
    if (secureWins === 0) {
      verdict = 'A?';
      why += '（但 dumpsys 里没有任何 FLAG_SECURE 窗口，所以大概率不是受保护内容，而是弹窗）';
    } else {
      confidence = 'high';
      why += `（dumpsys 里有 ${secureWins} 个 FLAG_SECURE 窗口，支持这个判断）`;
    }
  }

  return {
    ok: true,
    verdict,
    confidence,
    secureWins,
    why,
    upMax, downMax, upMean: Math.round(upMean), downMean: Math.round(downMean),
    path: shotR.path,
    displayId: state.displayId,
    hint: verdict === 'B'
      ? '这块屏上的受保护内容抓不到（FLAG_SECURE）。换非 DRM 内容，或者接受这条线做不了。'
      : undefined,
  };
}

/** 视频流的现状（给诊断用） */
export async function videoStats() {
  const mod = await import('./video.js');
  const st = state.videoReader;
  const base = mod.stats(st);
  return { ...base, decoder: mod.decoderStats(st) };
}

/**
 * 起常驻解码器。之后 liveShot 直接读内存，不再等解码。
 *
 * 冷启动要等一个关键帧（实测约 10 秒），期间 `liveShot` 会返回「还没关键帧」。
 * 想立刻有画面就先调一次 `shot()`。
 */
export async function startLive(o = {}) {
  const mod = await import('./video.js');
  if (!state.videoReader) return { ok: false, hint: '视频流没接上（屏可能没起）' };
  return mod.startDecoder(state.videoReader, o);
}

/** 停常驻解码器 */
export async function stopLive() {
  const mod = await import('./video.js');
  if (!state.videoReader) return { ok: true, stopped: false };
  return mod.stopDecoder(state.videoReader);
}

/**
 * 一次「画面现在变了多少」的廉价探测。
 *
 * ## 为什么不能用 frameHash 做输入校验
 *
 * 原来 input() 用 `frameHash()` 前后各截一张图比哈希：**两次 screencap = 286ms**，
 * 而且实测会误判 —— 明明视频流涨了 8 帧（画面确实变了），哈希却判"没变"，
 * 于是 `ok:false`，调用方以为没生效就重试，造成重复操作。
 *
 * ## 用视频流包数当信号
 *
 * scrcpy 的编码器**只在画面变化时出帧**。所以「包数涨没涨」就是最直接的
 * 「画面变了没」的证据，而且：
 *   · 免费（包本来就在收）
 *   · 即时（一次内存读取，0ms）
 *   · 更灵敏（25fps 粒度 vs screencap 的 143ms 粒度）
 *
 * 视频流不可用时才回退到 screencap 哈希。
 */
function frameTick() {
  const st = state.videoReader;
  // **必须用单调递增的 frames，不能用 packets.length。**
  // packets 缓冲上限 400，16 秒后饱和不再增长 → 每次 input 都以为"画面没变"，
  // 退化成两次 screencap，单次输入从 243ms 涨到 2 秒以上。
  // 审计发现：watchFrames 的注释写过这个坑，但 frameTick 没改。
  if (st && typeof st.frames === 'number') return { kind: 'frames', v: st.frames };
  if (st && st.packets) return { kind: 'packets', v: st.packets.length };
  /* **新架构下 videoReader 可能是空的**（2026-12-02 修）。
   *
   * DisplayHost 模式下画面走它自己的 HEVC 编码器，
   * `state.videoReader` 没有数据 → 上面两个分支都不命中 → 返回 none
   * → `if (tick && tick.kind !== 'none')` 为 false → 走 screencap 兜底（慢但准）
   *
   * 实测问题：子代理每次点击都报「画面没变」，但实际都生效了。
   * 追下去就是因为 tick 恒为 none，而 screencap 兜底的哈希在
   * 「只有输入框一条变化」时也可能撞上同样哈希。
   *
   * 现在：用 DisplayHost 的编码帧数当 tick（单调递增，最可靠）。
   * 它是同步查询（缓存值），不额外发请求。
   */
  if (state.byHost) {
    try {
      const _enc = globalThis.__dhEncFrames;
      if (typeof _enc === 'number' && _enc > 0) return { kind: 'dh-enc', v: _enc };
    } catch { /* ignore */ }
  }
  return { kind: 'none', v: 0 };
}

/** 等画面变化：返回 true 表示在 waitMs 内观察到了变化。 */
async function waitChanged(tick, waitMs = 900) {
  const t0 = Date.now();
  for (;;) {
    const cur = frameTick();
    if (cur.kind === tick.kind && cur.v !== tick.v) return true;
    if (Date.now() - t0 >= waitMs) return false;
    await sleep(60);
  }
}

async function frameHash() {
  // 必须刷新 SF id：转屏后旧 id 失效，两次 screencap 都失败会让 before/after 都为 null，
  // 于是 changed 变 null、调用方看到 ok=true —— **校验被静默关闭**（监督复核指出的高危项）。
  await refreshSfId();
  if (!state.sfId) return null;
  const capOnce = async () => {
    const r = await adb(['exec-out', 'screencap', '-p', '-d', String(state.sfId)], 20000);
    return r.ok && r.out ? r.out : null;
  };
  let buf = await capOnce();
  // **必须传 true 强制刷新。**
  // refreshSfId() 加了 2 秒 TTL，这里刚刷过就会命中缓存拿到同一个失效 id，
  // 于是两次 capOnce 都失败 → 返回 null → changed=null → ok:true，
  // 注释里说的「校验被静默关闭」又被 TTL 关回去了（对抗审查指出）。
  if (!buf) { await refreshSfId(true); buf = await capOnce(); }
  if (!buf) return null;
  const { createHash } = await import('node:crypto');
  return createHash('sha1').update(buf, 'utf8').digest('hex');
}

/**
 * 定向输入。kind: tap | swipe | text | key | paste
 *
 * 默认会在动作前后各取一次画面哈希：**画面没变就返回 changed:false**，
 * 让调用方知道"这一下没生效"，而不是像以前那样一律 ok:true（实测 一定比例 白点）。
 * 传 verify:false 可跳过校验（省 2 次截图，约 0.3 秒），适合连续点同一个界面时。
 */
/** 把「当前操作方式 + 风控等级」写到浮窗能读到的地方。
 *
 *  浮窗（Java 进程）和插件（Node 进程）是两个进程，
 *  共同能写的地方只有 /data/local/tmp。落一行文本最省事，不用开 socket。
 *
 *  为什么要给用户看：风控等级越高，能用的操作就越朴素（越要拟人化）。
 *  用户看得见当前在哪一档，才知道为什么这一步慢了、为什么不直接点。
 */
let _riskCache = { at: 0, pkg: '', lv: '', op: '待机' };

/** 读 docs/risk.json，返回某包的风控等级（0-5）。读不到返回 -1。 */
async function riskLevelOf(pkg) {
  try {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../assets/risk.json', '../docs/risk.json', '../../docs/risk.json']) {
      try {
        const d = JSON.parse(await readFile(join(here, rel), 'utf8'));
        const apps = d.apps || d;
        const info = apps[pkg];
        if (info && typeof info.level === 'number') return info.level;
        /* **unknown_level 在 rules 下面，不在顶层。**
         * 2026-11-21 对抗审查抓到：原来读 d.unknown_level 永远是 undefined，
         * 于是未收录的 App 返回 -1 → 不写文件 → 浮窗继续显示上一个 App 的等级。
         * 更糟：如果上一个是 L0（设置），切到银行类未收录 App 仍显示「L0 自由」。
         */
        const unk = (d.rules && d.rules.unknown_level);
        return typeof unk === 'number' ? unk : 3;
      } catch { /* 试下一个路径 */ }
    }
  } catch { /* ignore */ }
  return -1;
}

/**
 * 读 `docs/risk.json`，返回某包的 **forbid 列表**（该 App 禁止的操作类型）。
 *
 * 2026-11-28 对抗审查指出：按等级拦会拦错对象 ——
 * `risk.json` 里 L4 是游戏/抢购，真正花钱的银行反而在 L3。
 * 该拦的是 forbid 里的 `pay`/`write`/`login`/`face`。
 *
 * 返回 `{ forbid: string[], readOnly: boolean }`，读不到返回空。
 */
async function riskForbidOf(pkg) {
  const EMPTY = { forbid: [], readOnly: false };
  try {
    if (!pkg) return EMPTY;
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../assets/risk.json', '../docs/risk.json', '../../docs/risk.json']) {
      try {
        const d = JSON.parse(await readFile(join(here, rel), 'utf8'));
        const apps = (d && d.apps) || {};
        const info = apps[pkg];
        if (info && typeof info === 'object') {
          return {
            forbid: Array.isArray(info.forbid) ? info.forbid.map(String) : [],
            readOnly: info.readOnly === true || info.level === 3,
          };
        }
        return EMPTY;   // 表里没有这个包
      } catch { /* 换下一个路径 */ }
    }
    return EMPTY;
  } catch { return EMPTY; }
}

/** 把 forbid 映射成「这次 intent 是否被禁止」。 */
export function isForbidden(forbid, readOnly, intent) {
  const list = Array.isArray(forbid) ? forbid : [];
  if (list.includes('all')) return 'all';
  const want = String(intent || '').toLowerCase();
  /* **只读明确放行**：翻页、滚动、看内容都不改数据，任何包都允许。 */
  if (want === 'read') return null;
  /* **声明了具体意图：精确匹配 forbid。** */
  if (want && list.includes(want)) return want;
  /* **没声明意图（或声明了 read 之外的未知值）：按最严处理。**
   *
   * 2026-11-28 踩到的坑：原来默认 intent='write'，而淘宝的 forbid 是
   * ["batch","pay"] —— write 不在里面，于是「不知道这次是不是支付」的
   * 情况下直接放行了。这是自动绕过：AI 只要不声明 intent 就永远不被拦。
   *
   * 现在：**有 forbid 的包，不声明意图就拦**，逼 AI 说清楚。
   * 表里没有 forbid 的包（大多数 L0/L1）不受影响。
   */
  if (!want && list.length > 0) return '未声明意图（该包 forbid=' + list.join('/') + '，请传 intent）';
  /* readOnly 的包：任何非 read 都拦（L3 的 9 个都是 readOnly） */
  if (readOnly) return 'readOnly';
  return null;
}


/**
 * **AI 给出的风控评估（用户 2026-11-24 定的新信息流）。**
 *
 * 旧做法是插件读 `docs/risk.json` 自己算等级 —— 但那是查表，查不到就瞎填 L3。
 * 后果：一个计算器显示「风控 高」，用户被误导。
 *
 * 用户的原话：「风控等级和操作方式应该由这个插件**提醒 AI** 给出这些信息然后才开始操作，
 * 信息获取可以上网搜索也可以按可能性推理或者测试，但测试可能有风险，
 * 而不是插件自己替 AI 选择操作方式和风控显示」。
 *
 * 所以现在的分工：
 *   · 插件负责「提醒」和「显示」；
 *   · 判断由 AI 做（搜 / 推理 / 小规模测试），做完调 `vdisplay_risk` 告诉插件；
 *   · 没评估过的 App 显示「未评估」，**不再默认 L3**。
 *
 * @type {{pkg:string, level:string, mode:string, reason:string, at:number}|null}
 */
let _riskAssessment = null;

/**
 * 从 dumpsys 的前台 Activity 串里取包名。
 *
 * **必须只有一份实现**（2026-12-05）：tools.js 和这里原来各写一个正则，
 * 一个要求 `u0 `（无多余空格），另一个认 `u\d+\s+`，
 * 同一条 dumpsys 在两个函数里解析出不同结果 ——
 * 一个说「风控没评估」，另一个照常按等级执行。
 */
export function parseFocusPkg(s) {
  const m = String(s || '').match(/u\d+\s+([\w.]+)\//);
  return m ? m[1] : '';
}

/** 从 mCurrentFocus/mFocusedApp 文本解析当前 pkg + activity（只读缓存，不额外 adb）。 */
export function parseFocusInfo(s) {
  const m = String(s || '').match(/u\d+\s+([\w.]+)\/([\w.$]+)/);
  return m ? { pkg: m[1] || '', activity: m[2] || '' } : { pkg: '', activity: '' };
}

export function getFocusInfo() {
  return { pkg: state.lastPkg || '', activity: state.lastActivity || '' };
}

/** 风控评估落盘：进程重启后等级不该归零（2026-12-05）。 */
const RISK_STATE_FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen', 'risk-state.json');
/* 定级只活 30 分钟：它本来是为了「daemon 重启后别归零」，
 * 不是让几天前的判断继续冒充「AI 刚判断过」（2026-12-05 审查指出）。 */
const RISK_STATE_TTL_MS = 30 * 60 * 1000;

function loadRiskState() {
  try {
    const j = JSON.parse(readFileSync(RISK_STATE_FILE, 'utf8'));
    if (!j || !j.pkg || !j.level) return;
    if (!j.at || Date.now() - Number(j.at) > RISK_STATE_TTL_MS) return;   // 过期就丢掉
    _riskAssessment = j;
  } catch { /* 没有就是没评估过 */ }
}
function saveRiskState() {
  try {
    mkdirSync(dirname(RISK_STATE_FILE), { recursive: true });
    /* 原子写：和同目录的 vdisplay.json 保持一致。
     * 裸 writeFileSync 在进程被杀时可能留下半截 JSON（2026-12-05 审查指出）。 */
    atomicWriteSync(RISK_STATE_FILE, JSON.stringify(_riskAssessment || null));
  } catch { /* 写不进去不影响本次评估 */ }
}
loadRiskState();

/**
 * 哪些包已经报过 L3 警告（第二阶段 B）。
 *
 * **必须是模块级**：项目里「跨调用要保持的状态放进了函数作用域」这类问题
 * 已经出现 3 次以上（见 AGENTS.md），表现都是「代码看着对，但每次都报第一次」。
 *
 * 用 Set 而不是单值：多块后台屏可能同时开着两个 L3 App，
 * 单值会让两个 App 互相把对方的「第一次」冲掉。
 *
 * 什么时候清：
 *   · `stop()`（销毁虚拟屏）→ 整个清空；
 *   · `setRiskAssessment()` 改了这个包的等级 → 只删这个包。
 *     第二次评估可能把 L3 改成 L2 再改回来，那算「新的一次」，
 *     应该重新提醒，不能因为历史上报过就永远不再提醒。
 */
const _l3Warned = new Set();

/** 给 tools.js / 诊断用：看某个包报没过 L3 警告。 */
export function hasL3Warned(pkg) {
  return _l3Warned.has(String(pkg || ''));
}

/** 清空 L3 警告记录（`stop()` 和等级变更时调用）。传 pkg 只清这个包。 */
export function clearL3Warned(pkg) {
  if (pkg === undefined || pkg === null || pkg === '') _l3Warned.clear();
  else _l3Warned.delete(String(pkg));
  return _l3Warned.size;
}

/**
 * AI 主动设置某个包的风控评估。由 `vdisplay_risk` 工具调用。
 *
 * @param {{pkg?:string, level?:string, mode?:string, reason?:string}} a
 * @returns {{ok:boolean, level:string, hint?:string}}
 */
export function setRiskAssessment(a = {}) {
  const pkg = String(a.pkg || '').trim();
  let level = String(a.level || '').trim().toUpperCase();
  /* 允许 AI 传 L0..L5 或者 0..5；也允许传 `?` / `unknown` 表示确实判断不了。 */
  if (/^[0-5]$/.test(level)) level = 'L' + level;
  if (/^(UNKNOWN|\?|未评估|不知道)$/i.test(level)) level = '?';
  if (level && !/^L[0-5]$/.test(level) && level !== '?') {
    return { ok: false, level: '', hint: 'level 只能是 L0..L5、0..5、或 ?（判断不了）' };
  }
  if (!pkg) return { ok: false, level: '', hint: '要给 pkg，比如 com.tencent.mm' };
  /* **等级一改，「第一次」就重新算。** 见 _l3Warned 的注释。 */
  try { clearL3Warned(pkg); } catch { /* 不影响记录 */ }
  _riskAssessment = {
    pkg,
    level: level || '?',
    mode: String(a.mode || '').trim().slice(0, 20),
    reason: String(a.reason || '').trim().slice(0, 80),
    at: Date.now(),
  };
  /* **AI 给的操作方式要显示出来**：原来 op 只在 input() 里写成「注入·tap」，
   * AI 通过 vdisplay_risk 给的「只读观察」「先问用户」永远显示不出来。 */
  /* **op 要一起带上**：AI 给的操作方式（只读观察/先问用户）必须显示出来，
   * 不能被这次重置冲掉 —— 否则浮窗永远显示「待机」。 */
  saveRiskState();
  _riskCache = { at: 0, pkg: '', lv: '', op: String(a.mode || '').trim().slice(0, 20) || '待机' };
  /* **立刻同步到浮窗，不要等 5 秒那次定时。**
   *
   * 2026-11-30 用户实测抓到：launch 传了 L0，
   * 但浮窗显示的仍是上一次的「未评估」。
   * 原因是 `syncRiskLevel` 有 5 秒缓存，
   * 而 launch 到下一次定时之间用户已经看到了错误值。
   */
  try { void syncRiskLevel(); } catch { /* 同步失败不影响记录 */ }
  return { ok: true, level: _riskAssessment.level, hint: `已记录 ${pkg} → ${level || '?'}` };
}

/** 读 AI 当前的评估（给工具/诊断用）。 */
export function getRiskAssessment() {
  return _riskAssessment ? { ..._riskAssessment } : null;
}

/** 供浮窗状态条用的短 App 名：优先 risk.json 的中文 name，否则包名末段。 */
let _riskAppNames = null;
async function shortAppName(pkg) {
  const p = String(pkg || '').trim();
  if (!p) return '未知';
  try {
    if (!_riskAppNames) {
      const { readFile } = await import('node:fs/promises');
      const { fileURLToPath } = await import('node:url');
      const { dirname, join } = await import('node:path');
      const here = dirname(fileURLToPath(import.meta.url));
      const map = new Map();
      for (const rel of ['../assets/risk.json', '../docs/risk.json', '../../docs/risk.json']) {
        try {
          const d = JSON.parse(await readFile(join(here, rel), 'utf8'));
          for (const [k, v] of Object.entries((d && d.apps) || {})) {
            if (v && v.name) map.set(k, String(v.name).replace(/\s+/g, '').slice(0, 8));
          }
          if (map.size) break;
        } catch { /* 试下一个 */ }
      }
      _riskAppNames = map;
    }
    const nm = _riskAppNames.get(p);
    if (nm) return nm;
  } catch { /* fallback */ }
  return String(p.split('.').filter(Boolean).pop() || '未知').slice(0, 10);
}

/** 操作方式 → 浮窗状态条中文状态词；done/异常由浮窗自己按边缘状态覆盖。 */
function opStateWord(op) {
  const s = String(op || '');
  if (/^等待/.test(s)) return '等待';
  if (/^注入|^操作/.test(s)) return '操作中';
  if (/推流中断|重连/.test(s)) return '重连';
  return '待机';
}

/** 算出后台屏上当前 App 的风控等级，并写进浮窗读的那个文件。
 *
 *  为什么只写 `L2` 两个字符：用户 2026-11-21 说浮窗底部那行
 *  「屏 38820 · 注入·tap」一堆看不懂的，唯一有意义的是风控等级。
 *  所以这里只输出等级，格式化交给浮窗自己做（它还要按等级上色）。
 *
 *  5 秒缓存：一次 dumpsys 约 250ms，每次点击都查会把操作拖慢一倍。
 *  用户要看的是「当前处在哪一档」，5 秒的滞后完全够。
 */
export async function syncRiskLevel() {
  try {
    /* **缓存有效的判据要更严**（2026-11-30 修）。
     *
     * 原来只检查 `at < 5000 && lv` 非空。
     * 问题：`setRiskAssessment` 把 at 设成 0 之后，
     * 如果 5 秒内又跑了一次 syncRiskLevel，
     * at 会被刷新成当前时间，而 lv 还是旧值 ——
     * 于是新设的等级要再等 5 秒才生效，用户看到的是旧值。
     *
     * 现在：缓存里的 pkg 必须和当前评估的 pkg 一致才算命中。
     */
    const _cachePkgOk = _riskCache.pkg && _riskAssessment && _riskCache.pkg === _riskAssessment.pkg;
    /* 还要比对等级：只比 pkg 时，5 秒内改过等级会继续显示旧档（2026-12-05 查到的） */
    if (Date.now() - _riskCache.at < 5000 && _riskCache.lv && _cachePkgOk
        && _riskCache.lv === _riskAssessment.level) {
      /* **缓存命中也要写完整三段。**
       * 2026-11-22 实机踩到：原来这里只写 `L2` 一段，而重算路径写 `L2|注入·tap|699` 三段，
       * 浮窗就在「风控 中」和「风控 中 · 注入·tap · 屏699」之间来回切，
       * 宽度差四倍 → 每次重新居中 → 用户看到的就是「字自己跳来跳去」。
       * 状态字符串长度必须稳定，否则再怎么调字号都没用。 */
      const _opAgeC = Date.now() - (_riskCache.opAt || 0);
      const _cope = (_opAgeC < 3000 && _riskCache.op) ? _riskCache.op : '待机';
      const _cdn = state.displayId ? String(state.displayId) : '-';
      const _app = await shortAppName(_riskCache.pkg || '');
      markOpMode(_riskCache.lv + '|' + _cope + '|' + _cdn + '|' + _app + '|' + opStateWord(_cope));
      return _riskCache.lv;
    }
    const st = await status();
    /* **只从合法格式里取包名**（2026-11-30 修）。
     *
     * 原来用 `/([a-zA-Z][\w.]*)\//`，太宽松：
     * 错误字符串 "Command failed: adb ..." 里也能抓出 "dev"。
     *
     * 现在要求前面有 `u0 ` / `u999 ` 这种用户前缀，
     * 那是 dumpsys 输出里 ActivityRecord 的固定格式。
     */
    const pkg = parseFocusPkg(st.focusedApp);
    let lv = '';
    /* **优先用 AI 的评估；没评估过就显示「未评估」，不再默认 L3。**
     *
     * 用户 2026-11-24：判断该由 AI 做（搜索/推理/测试），插件只负责提醒和显示。
     * 旧逻辑 `if (!lv) lv = 'L3'` 导致「计算器显示高风险」，已删除。
     *
     * `risk.json` 降级成**参考资料**：AI 没评估时，如果表里有这个包，
     * 就把表的建议显示出来（带「参考」字样），让用户知道这是查表不是判断。
     */
    /* **只显示 AI 给的；没给就显示「未评估」。**
     *
     * 用户原话：「风控等级和操作方式应该由这个插件提醒 AI 给出这些信息然后才开始操作，
     * ……而不是插件自己替 AI 选择操作方式和风控显示」。
     *
     * 所以这里**不查 risk.json**。查表是「插件替 AI 做判断」，用户明确不要。
     * risk.json 仍然有用 —— 但它的用途是 AI 调 `vdisplay_risk_check` 时给的参考资料，
     * 不是浮窗的显示来源。
     *
     * 代价：AI 没评估之前浮窗一直显示「未评估」。这是对的行为 ——
     * 让 AI 知道「该我判断了」，而不是让用户看到一个插件猜的值。
     */
    if (pkg && _riskAssessment && _riskAssessment.pkg === pkg) {
      /* **AI 传 '?' 时，实际执行层用的是 L3 保守档**（tactics.js: normLevel(level) || 'L3'）。
       * 显示也要一致，否则用户看到「未评估」以为没保护，实际在保护。 */
      /* **显示成 L3，因为执行层就是 L3**（tactics.js: normLevel(level) || 'L3'）。
       * 不写 '?' 也不写 '?·L3' —— 浮窗只认 L0..L5 和 '?'，
       * 其它值会落到默认分支显示不对。
       * 用户看到 L3 就是真的在按 L3 跑，一致。 */
      /* **显示真实的未评估状态，不要伪装成 L3。**
       *
       * 2026-11-30 用户实测抓到：浮窗在计算器上显示「L3 严格」，
       * 用户以为计算器是高危 App —— 实际只是 AI 没定级。
       * 上一版为了让「显示和执行一致」把 `?` 显示成 L3，
       * 结果把「未知」说成了「高风险」，比原来更误导。
       *
       * 现在显示 `?`：用户看到「未评估」会催 AI 定级，
       * 看到「L3」只会以为插件判错了。
       * 执行层仍按 L3 保守档跑（tactics.js 兜底），那是行为，不用显示。
       */
      lv = _riskAssessment.level || '?';   // 用 AI 定的等级；它传 '?' 就显示 ?
    } else {
      /* **显示实际执行的档位，不要显示和实际不一致的东西。**
       *
       * 2026-11-28 监督测试抓到：浮窗写 `?`（未评估），
       * 但 `tactics.js:planFor` 里 `normLevel(level) || 'L3'` ——
       * 执行层实际一直按 L3 保守档跑（等 1.3-1.6 秒/次）。
       *
       * 后果：用户看到「未评估」以为没保护，实际在保护；
       * 或者反过来以为有精细判断，实际是保守兜底。两种都误导。
       *
       * 现在写 `?·L3` 表示「未评估，按 L3 执行」。
       * 浮窗侧只认 L0..L5 和 `?`（OverlayService.java:2618），
       * 所以 `?·L3` 会走「未评估」的灰色，但文字能看出兜底档位。
       */
      /* **显示成 L3，因为执行层就是 L3**（tactics.js: normLevel(level) || 'L3'）。
       * 不写 '?' 也不写 '?·L3' —— 浮窗只认 L0..L5 和 '?'，
       * 其它值会落到默认分支显示不对。
       * 用户看到 L3 就是真的在按 L3 跑，一致。 */
      /* **显示真实的未评估状态，不要伪装成 L3。**
       *
       * 2026-11-30 用户实测抓到：浮窗在计算器上显示「L3 严格」，
       * 用户以为计算器是高危 App —— 实际只是 AI 没定级。
       * 上一版为了让「显示和执行一致」把 `?` 显示成 L3，
       * 结果把「未知」说成了「高风险」，比原来更误导。
       *
       * 现在显示 `?`：用户看到「未评估」会催 AI 定级，
       * 看到「L3」只会以为插件判错了。
       * 执行层仍按 L3 保守档跑（tactics.js 兜底），那是行为，不用显示。
       */
      lv = '?';
    }
    /* 写 `等级|操作方式|屏号` 三段。浮窗那边三个都要显示：
     * 用户 2026-11-21 明确要求「风控等级、操作方式、和后台屏编号」都要有。
     * 用竖线分隔，浮窗 split 后逐段解析，缺哪段就跳过哪段。 */
    /* **操作方式有时效**（2026-11-30 用户实测抓到）。
     *
     * 用户抱怨：「操作时显示待机」。
     *
     * 根因：`_riskCache.op` 是上一次 input 留下的值，
     * 而 `syncRiskLevel` 每 5 秒把那个值重写一遍 ——
     * 于是 AI 用 `adb shell input` 绕过插件时，
     * op 一直是初始值「待机」，明明在操作却显示待机。
     *
     * 现在：op 超过 3 秒就显示「待机」。
     * 语义变成「最近 3 秒内有没有通过插件操作」，不说谎。
     */
    const _opAge = Date.now() - (_riskCache.opAt || 0);
    const _op = (_opAge < 3000 && _riskCache.op) ? _riskCache.op : '待机';
    const _dn = state.displayId ? String(state.displayId) : '-';
    const _app = await shortAppName(pkg);
    markOpMode(lv + '|' + _op + '|' + _dn + '|' + _app + '|' + opStateWord(_op));
    /* **必须保留 op**：原来这里只存 {at,pkg,lv}，把声明里的 op 丢了（见文件上方
     * `let _riskCache = { at: 0, pkg: '', lv: '', op: '待机' }`），
     * 于是 `_riskCache.op || '待机'` 永远是「待机」，浮窗从来不显示真正的操作方式。 */
    _riskCache = { at: Date.now(), pkg, lv, op: _op, opAt: _opAge < 3000 ? (_riskCache.opAt || Date.now()) : 0 };
    return lv;
  } catch { return ''; }
}

/**
 * **记下这块屏的 framesrv 端口。**
 *
 * 边缘状态文件里要写这个端口，浮窗才能判断「这条状态是不是我这块屏的」。
 * 不能写 `state.port` —— 那是 scrcpy 的 forward 隧道端口，和浮窗的端口不是一个东西。
 *
 * @param {number} p framesrv 监听的端口
 */
export function setFramesrvPort(p) {
  const n = Number(p) || 0;
  if (n > 0) state.framesrvPort = n;
  return n;
}

/**
 * **自动边缘状态：AI 不用管 working / done。**
 *
 * 用户 2026-11-22 明确说：「工作结束和工作中就**不需要** ai 操作和控制边的颜色，
 * 只有工作时出错或者其他情况时才有 ai 自己让这个边出现什么颜色」。
 *
 * 所以这里由插件**自己挂钩子**：
 *   · 任何一次操作（点击/滑动/投屏/截图/找图）→ 自动 working
 *   · 操作停下来 N 秒没有新的 → 自动回 idle
 *   · 建屏/任务完成 → 自动 done
 *
 * AI 只需要在「出错」「可能触发风控」时调 vdisplay_edge 覆盖。
 * **AI 设的严重状态优先级更高，自动状态不能把它盖掉** —— 否则 AI 刚报的
 * critical 会被下一次自动 working 冲掉，用户就看不到那个警告了。
 */
/**
 * @deprecated 已不用于判断「AI 还在操作吗」—— settleIfIdle 现在读文件时间戳
 * （跨进程唯一可靠的真相来源）。touchWorking 仍然写它，但没有地方读。
 * 留着是为了兼容，别再基于它做判断。2026-11-22 独立复核指出它是死变量。
 */
let _autoLastAt = 0;
/** AI 手动设的严重状态还没过期时，记在这里，自动状态要避让。 */
let _manualUntil = 0;
let _manualMode = '';

/**
 * 记一次「AI 正在操作」。任何工具入口都可以调，很便宜（只是记录时间）。
 * 真正写文件由 flushAutoEdge 做，避免每次操作都跑一次 adb。
 */
export function touchWorking() {
  _autoLastAt = Date.now();
  // 不立刻写文件：下一次真操作会调 flushAutoEdge
}

/** 记 AI 手动设的严重状态（warning/error/critical），要保护它不被自动状态冲掉。 */
export function noteManualEdge(mode, ttlMs) {
  if (mode === 'warning' || mode === 'error' || mode === 'critical') {
    _manualMode = mode;
    const ttl = Number(ttlMs) || 0;
    /* **critical 的闩锁必须足够长。**
     *
     * 2026-11-22 复核抓到：critical 的默认 TTL 是 0（表示「不自动过期」），
     * 而这里写 `Math.max(5000, ttl || 20000)` → max(5000, 20000) = 20000……
     * 等等，ttl=0 是 falsy 所以走 || 20000。但原代码是 `Math.max(5000, ttlMs || 20000)`，
     * ttlMs=0 → 20000。看起来是对的。
     *
     * 但如果 AI 显式传了 ttlSec 就会用传的值。为了让「critical 不自动消」
     * 这个承诺真的成立，这里给 critical 一个很长的兜底（60 秒），
     * 并且绝不小于 30 秒 —— 用户需要时间看到并反应。
     */
    /* **保护和视觉必须一样长。**
     *
     * 2026-11-23 审查抓到一处不一致：浮窗那边 critical 写 ttl=0（永不自动消），
     * 但这里的保护闩锁只给了 60 秒 —— 60 秒后一次普通点击就能把红边
     * 覆盖成青色 working，用户刚看到的「可能出事了」就没了。
     *
     * 所以 critical 的保护改成「除非显式 idle，否则一直有效」。
     * 用 24 小时而不是 Infinity，避免任何序列化/比较上的意外。
     */
    let ms;
    if (mode === 'critical') ms = ttl > 0 ? ttl : 24 * 3600 * 1000;
    else ms = Math.max(5_000, ttl > 0 ? ttl : 20_000);
    _manualUntil = Date.now() + ms;
  } else if (mode === 'idle') {
    /* 只有明确 idle 才清除保护。 */
    _manualMode = '';
    _manualUntil = 0;
  }
  /* **收到 working/done 时既不清除、也不建立保护。**
   *
   * 2026-11-22 对抗审查抓到：原来这里是 `else { _manualMode='' }`，
   * 于是 AI 只要调一次 `vdisplay_edge working`（tool-spec 里还写着该这么调），
   * 就会立刻把 critical 的保护解除 —— 然后下一次自动 working 覆盖掉那条红边。
   * 用户刚看到的「可能出事了」一闪就没。
   */
}

/** AI 手动设的严重状态现在还在生效吗？ */
export function manualEdgeActive() {
  return _manualMode !== '' && Date.now() < _manualUntil;
}

/**
 * 把「AI 在操作」这个事实刷到边缘状态文件。
 * @param {string} phase 'working' 或 'done'
 */
export async function flushAutoEdge(phase) {
  // AI 手动设的严重状态期间不覆盖 —— 让用户先看到那个警告
  if (manualEdgeActive()) return { skipped: 'manual-edge-active' };
  /* **还要看文件里现在的 mode。**
   *
   * 2026-11-22 独立复核抓到：`_manualMode` 是**进程内**变量。
   * 插件进程设了 critical，daemon 进程里的 `_manualMode` 还是空 ——
   * 于是 daemon 走一次 launch 或 start 自检，就无条件把 edge 文件
   * 覆盖成 working/done，用户刚看到的红边一闪就没了。
   *
   * 文件是唯一跨进程共享的真相来源，必须以它为准。
   */
  try {
    const cur = String(await adb(['shell', 'cat /data/local/tmp/dshframe/edge 2>/dev/null'])
      .then((r) => (r.ok ? r.out : ''))).trim();
    if (cur) {
      const m0 = cur.split('|')[0];
      if (m0 === 'warning' || m0 === 'error' || m0 === 'critical') {
        // 文件里还有一个严重状态没清，别覆盖
        const ts = Number(cur.split('|')[3]) || 0;
        const ttl = Number(cur.split('|')[4]) || 0;
        // 没 TTL（critical 常见）或还没过期 → 让路
        if (ttl <= 0 || (ts > 0 && Date.now() - ts < ttl)) {
          return { skipped: 'file-has-serious-state:' + m0 };
        }
      }
    }
  } catch { /* 读不到就当没有，往下走 */ }
  const now = Date.now();
  const color = phase === 'done' ? '#34D399' : '#7FD9FF';
  /* **working 也要给 TTL，不能是 0（永不过期）。**
   *
   * 第一性原理审查（2026-11-24）抓到：原来 working 的 ttl=0，
   * 而 EdgeView 里 `endsAt == 0` 表示永不结束 ——
   * 于是**插件进程一死，青环就一直亮到引擎重启**。
   * 用户看到的是「AI 还在干活」，实际上什么都没在干。
   *
   * 15 秒的依据：插件每个操作都会重新 flush 一次 working
   * （5 条工具路径都调），真实操作间隔远小于 15 秒；
   * 只有「真的停了」才会自然灭掉。
   */
  const ttl = phase === 'done' ? 4000 : 15000;
  let edgePort2 = 0;
  try {
    const fsP2 = Number(state.framesrvPort) || 0;
    if (fsP2) edgePort2 = fsP2;
    else if (state.displayId != null) {
      const n1 = Number(state.displayId) || 0;
      edgePort2 = 38820 + (((n1 % 20) + 20) % 20);
    } else if (state.port) {
      edgePort2 = Number(state.port) || 0;
    }
  } catch { /* ignore */ }
  const line = phase + '|' + color + '|1|' + now + '|' + ttl + '|' + edgePort2;
  adb(['shell', 'mkdir -p /data/local/tmp/dshframe; chmod 777 /data/local/tmp/dshframe 2>/dev/null; '
    + 'printf "%s" "' + line + '" > /data/local/tmp/dshframe/edge.tmp && '
    + 'mv -f /data/local/tmp/dshframe/edge.tmp /data/local/tmp/dshframe/edge'])
    .catch(() => {});
  return { ok: true, phase };
}

/**
 * 操作停下来之后回 idle。
 * 由 daemon 的 tick 调用：超过 N 秒没操作就清掉 working，别让边一直亮着。
 */
export async function settleIfIdle(idleMs = 8000) {
  if (manualEdgeActive()) return { skipped: 'manual-edge-active' };
  /* **跨进程问题：不能用进程内变量判断「AI 还在操作吗」。**
   *
   * 2026-11-22 复核抓到：touchWorking 只在插件进程调，而 settleIfIdle 只在
   * daemon 进程调 —— 两个进程各有一份 vd.js 模块状态，daemon 的 _autoLastAt
   * 永远是 0，所以这条永远返回 never-worked，青色 working 会一直亮着不收。
   * 反方向也糟：daemon 走 poolCreate→launch 会置上它自己的 _autoLastAt，
   * 8 秒后 rm 掉 edge 文件 —— 能抹掉插件刚设的 critical。
   *
   * 正确做法：**不看进程内状态，看边缘文件本身的时间戳**。
   * 文件是跨进程共享的真相来源。读它的第 4 段（写入时刻），
   * 超过 idleMs 就清。这样不管谁写的、谁清的，判断一致。
   */
  return await settleIfIdleByFile(idleMs);
}

/**
 * 真正的实现：读 edge 文件的写入时间戳判断是否该清。
 *
 * **必须走 adb，不能直接 readFileSync。**
 *
 * 2026-11-22 独立复核抓到并实测确认：这个包跑在 proot 的 Ubuntu 里，
 * 根本看不到设备的 `/data/local/tmp` —— 直接读会 ENOENT，
 * 被 catch 吞掉，于是整个函数永远返回 no-edge-file，一次都没生效过。
 * 这和「emptyStreak 未声明被吞掉」是完全同一种失效方式：
 * 代码看着对、改了但没效果、而且没有任何日志。
 *
 * 本文件里所有访问设备文件的地方（opmode、state）都走 adb，只有这里写错成了本地读。
 */
async function settleIfIdleByFile(idleMs) {
  let line = '';
  try {
    line = String(await adb(['shell', 'cat /data/local/tmp/dshframe/edge 2>/dev/null']).then((r) => r.ok ? r.out : '')).trim();
  } catch { return { skipped: 'no-edge-file' }; }
  if (!line) return { skipped: 'no-edge-file' };
  const parts = line.split('|');
  if (parts.length < 4) return { skipped: 'bad-format' };
  const mode = parts[0];
  // 只清自动状态，不动 AI 手动设的严重状态（由 manualEdgeActive 和 TTL 管）
  if (mode !== 'working') return { skipped: 'not-working' };
  const at = Number(parts[3]) || 0;
  if (!at) return { skipped: 'no-timestamp' };
  if (Date.now() - at < idleMs) return { skipped: 'still-active' };
  /* **收尾时先亮一下绿色「完成了」再回 idle。**
   *
   * 2026-11-22 对抗审查指出：用户要的「任务完成来个提示完成了」，
   * 而自动 done 原来只挂在「建屏成功」一处 —— 让 AI 发完一条消息、
   * 点完一串按钮，结束之后没有任何绿色提示。
   *
   * 这里补上：一次连续操作停下来（8 秒无新操作）= 这一轮干完了 → 亮绿。
   * TTL 给 4 秒，浮窗已经改成 500ms 轮询，够看清。
   */
  const now2 = Date.now();
  const green = 'done|#34D399|1|' + now2 + '|4000|' + (line.split('|')[5] || '0');
  adb(['shell', 'mkdir -p /data/local/tmp/dshframe; chmod 777 /data/local/tmp/dshframe 2>/dev/null; '
    + 'printf "%s" "' + green + '" > /data/local/tmp/dshframe/edge.tmp && '
    + 'mv -f /data/local/tmp/dshframe/edge.tmp /data/local/tmp/dshframe/edge'])
    .catch(() => {});
  return { ok: true, phase: 'done-then-idle' };
}

/**
 * **设置悬浮窗边缘光效状态。**
 *
 * 这是给 AI 用的视觉反馈通道：正常工作（working）和任务完成（done）由系统
 * 自己管，AI 只需要在「出错」「需要人看一眼」「发现严重问题」时调它。
 *
 * @param {string} mode  idle / working / done / warning / error / critical
 * @param {object} o     { color, intensity, ttlSec, reason }
 *
 * 颜色默认值按状态给，AI 不传就用默认 —— 让调用尽量简单：
 *   working  → 青 #00C8FF（AI 在干活，冷静）
 *   done     → 绿 #34C759（Apple 系统绿，成功）
 *   warning  → 黄 #FFCC00（注意）
 *   error    → 红 #FF3B30（Apple 系统红，失败）
 *   critical → 深红 #D70015（可能已出事）
 *
 * 为什么用颜色 + 运动双重编码：红绿色盲占男性 8%，
 * 只靠颜色区分「完成」和「出错」对这部分人完全失效。
 */
export function setEdge(mode, o = {}) {
  const M = String(mode || '').trim().toLowerCase();
  /* **颜色按语义固定，不由 AI 随便传。**
   *
   * 2026-11-22 动效复核的两条修正：
   *   · working 从 #00C8FF 降到 #7FD9FF —— 原来的蓝通道顶格，
   *     叠上辉光后会变成白条，L* 83 在深色背景上比标签还抢注意力，
   *     「AI 在干活」这种常态提示不该比内容更显眼。
   *   · done 从 #34C759 改 #34D399 —— 和状态标签里风控 L0 的绿统一，
   *     一个产品只能有一个「成功的绿」，否则用户会以为是两种不同的好事。
   */
  const DEFAULT_COLOR = {
    working: '#7FD9FF',
    done: '#34D399',
    warning: '#FFCC00',
    error: '#FF3B30',
    critical: '#D70015',
  };
  const DEFAULT_TTL = {
    working: 0,        // 不自动结束，由调用方切走
    done: 4000,        // 完成动画 4 秒后自己收
    warning: 15000,
    error: 20000,
    critical: 0,       // 严重问题不自动消，等人工或 AI 明确清掉
  };
  if (M !== 'idle' && !(M in DEFAULT_COLOR)) {
    return { ok: false, hint: `不认识的边缘状态「${M}」。可选：idle / working / done / warning / error / critical` };
  }
  const color = String(o.color || DEFAULT_COLOR[M] || '#00000000');
  const inten = (o.intensity === undefined || o.intensity === null) ? 1 : Number(o.intensity);
  const ttl = (o.ttlSec === undefined || o.ttlSec === null)
    ? (DEFAULT_TTL[M] || 0)
    : Math.max(0, Number(o.ttlSec) * 1000);
  /* 记一笔「这是 AI 手动设的严重状态」—— 自动的 working/done 要避让，
   * 否则 AI 刚报的 critical 会被下一次自动 working 冲掉，用户看不到警告。 */
  try { noteManualEdge(M, ttl); } catch { /* ignore */ }
  const at = Date.now();
  /* **带上 displayId，多屏时才不会一起亮。**
   * 2026-11-22 复核指出：原来的 edge 文件没有屏标识，4 个窗口会同时变成同一个颜色，
   * 用户根本分不清是哪块屏出事了。 */
  /* **写端口而不是 displayId** —— 浮窗知道自己连的是哪个端口，
   * 但不知道 displayId。按端口路由最直接。0 = 不限屏（所有屏都亮）。 */
  /* **必须写 framesrv 端口，不是 scrcpy 的 forward 端口。**
   *
   * 2026-11-23 对抗审查抓到的致命 bug（整个边缘光效因此全灭）：
   * `state.port` 是 scrcpy 的 adb forward 隧道端口（28000 + random(900)），
   * 而浮窗用来比较的是 framesrv 端口（38820 + displayId%20）。
   * 两者永远不相等 → OverlayService 每轮都判「不是这块屏的状态」→ MODE_IDLE
   * → 六档光效、双编码、WCAG 频率、线宽缩放全都到不了屏幕。
   *
   * 所以这里优先用 framesrvPort（streamStart 时记下的），
   * 没有才用公式兜底，最后才用 scrcpy 端口（基本用不到）。
   */
  let edgePort = 0;
  try {
    const fsP = Number(state.framesrvPort) || 0;
    if (fsP) edgePort = fsP;
    else if (state.displayId != null) {
      const n0 = Number(state.displayId) || 0;
      edgePort = 38820 + (((n0 % 20) + 20) % 20);
    } else if (state.port) {
      edgePort = Number(state.port) || 0;
    }
  } catch { /* ignore */ }
  const line = M + '|' + color + '|' + Math.max(0, Math.min(1, inten)) + '|' + at + '|'
    + Math.round(ttl) + '|' + edgePort;
  const safe = line.replace(/["'`$\\]/g, '');
  adb(['shell', 'mkdir -p /data/local/tmp/dshframe; chmod 777 /data/local/tmp/dshframe 2>/dev/null; '
    + 'printf "%s" "' + safe + '" > /data/local/tmp/dshframe/edge.tmp && '
    + 'mv -f /data/local/tmp/dshframe/edge.tmp /data/local/tmp/dshframe/edge'])
    .catch(() => {});
  return { ok: true, mode: M, color, intensity: inten, ttlMs: Math.round(ttl) };
}

export function markOpMode(text) {
  /* 插件跑在 proot 里，没有设备的 /data/local/tmp，只能通过 adb 写。
   * 用 fire-and-forget：这一步只是为了给用户看状态，不能拖慢真正的操作，
   * 所以不 await、失败也不管。 */
  try {
    const t = String(text || '').replace(/["'`$\\]/g, '').slice(0, 60);
    /* **多屏时按端口分开写。**
     *
     * 2026-11-23 审查抓到：opmode 是单文件单槽，所有浮窗都读同一份 ——
     * 开 3 块屏时，每个窗口显示的都是「最后一次操作的那块屏」的屏号，
     * 用户根本分不清哪个窗是哪块屏。
     *
     * 现在同时写两份：opmode.<framesrv 端口>（精确）和 opmode（兼容旧代码）。
     * 浮窗先读自己端口那份，读不到再退回全局。
     */
    const _fsPort = Number(state.framesrvPort) || 0;
    /* **原子写**：`echo >` 是「先截断再写」，浮窗正好在截断那一瞬间读就会读到空行，
     * readStatus() 返回 null，标签退回「屏 38820」—— 又是一次可见的跳变。
     * 改成写临时文件再 mv，同目录 rename 是原子的，读到的永远是完整的一行。 */
    let opCmd = 'mkdir -p /data/local/tmp/dshframe; chmod 777 /data/local/tmp/dshframe 2>/dev/null; '
      + 'printf "%s" "' + t + '" > /data/local/tmp/dshframe/opmode.tmp && '
      + 'mv -f /data/local/tmp/dshframe/opmode.tmp /data/local/tmp/dshframe/opmode';
    if (_fsPort > 0) {
      opCmd += '; printf "%s" "' + t + '" > /data/local/tmp/dshframe/opmode.' + _fsPort + '.tmp'
        + ' && mv -f /data/local/tmp/dshframe/opmode.' + _fsPort + '.tmp'
        + ' /data/local/tmp/dshframe/opmode.' + _fsPort;
    }
    adb(['shell', opCmd]).catch(() => {});
  } catch { /* ignore */ }
}

/** 把「操作方式」那一段换成新的说法，并立刻写进浮窗读的那个文件。
 *
 *  为什么不直接改 `_riskCache.op` 就算：`syncRiskLevel()` 有 5 秒缓存，
 *  缓存命中那条路只写文件、不重算，很快；但缓存未命中时会先跑一次 `status()`
 *  （约 250ms）。所以**调用方必须先确认「这一档确实要等」**再进来
 *  （见 `_willWait`），否则 L0 的每一次点击都会白多一次 dumpsys。
 *
 *  **不 await**：markOpMode 本来就是 fire-and-forget，这一次 adb 往返
 *  和紧接着的 `waitFor()` 并行，不会让等待变长。
 *
 *  等级沿用 `_riskCache` 里记的那一个（syncRiskLevel 自己的 5 秒语义）。
 *  第一次调用时会现算，算不出来写 `?`，浮窗显示「风控 未评估」——
 *  和它在这之前的行为一致。
 */
function _setOpNow(op) {
  try {
    _riskCache.op = op;
    _riskCache.opAt = Date.now();   // 记录时间，syncRiskLevel 据此判断是否过时
    _riskCache.at = 0;
    const p = syncRiskLevel();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* 不影响操作 */ }
}

/** 这一档等级在注入前会不会真的等一段时间。
 *
 *  和 tactics.js 的 waitFor() 用同一份规则，这里只用来判断
 *  「要不要为显示多做 adb 往返」：返回 false 时 input() 走原来的路，
 *  一次额外 I/O 都不加（L0、L5 是 [0,0]，永远 false）。
 */
function _willWait(ta, level, humanMode) {
  try {
    const p = ta.planFor(level, humanMode);
    return !!(p.human && (p.useThink || (Array.isArray(p.intervalMs) && p.intervalMs[1] > 0)));
  } catch { return false; }
}

  /* **告诉外界「这块屏刚被操作过」**（2026-11-30）。
   *
   * pool 用 lastOpAt 判断「多久没动」，
   * 别的 AI 靠它区分「活跃的屏」和「僵尸屏」。
   *
   * 用全局钩子而不是直接 import pool —— vd.js 是底层，
   * import pool 会形成循环依赖（pool 已经 import vd）。
   */
  try {
    if (typeof globalThis.__vdOnOp === 'function') {
      globalThis.__vdOnOp({ displayId: state.displayId, kind, at: Date.now() });
    }
  } catch { /* 钩子出错不影响注入 */ }
  
export async function input(kind, a = {}) {
  /* 先按「注入」写；tap / swipe 真正要等的时候，下面会先切成「等待·」再切回「注入·」。 */
  try { _riskCache.op = '注入·' + kind; _riskCache.at = 0; syncRiskLevel(); } catch { /* 不影响操作 */ }
  const s = await start();
  if (!s.ok) return { ok: false, hint: s.hint };

  /*
   * ── 风控等级 → 操作手段（tactics.js）─────────────────────────────
   *
   * 只做第一阶段：把等级翻成注入参数，**不在这里拦截** L3/L4。
   *
   * 等级来源是 AI 用 `vdisplay_risk` 给出的评估；AI 没评估过（null 或 '?'）
   * 就按未知处理 → planFor 退回 L3 那一档的参数。
   *
   * `waitFor` 放在**注入之前**、并且没有开关能跳过：
   * 这是整个机制的核心 —— 否则 AI 只要把参数传成「不等」就能拿到快路径，
   * 等级就白评了。代价是 L2..L4 每次操作多等 0.5~9 秒，这是有意的。
   */
  let tactic = null;
  let humanMode = 'auto';
  let fastSettle = false;
  let mechanicalFallback = false;
  /* 「这一下是不是 L3 上的第一次」—— 置位后由 withL3() 挂进返回值。
   * **必须在 try 之前、函数顶层声明**：放进 try 里面的话，
   * 后面那些不在 try 里的 withL3() 会拿不到它（TDZ / ReferenceError）——
   * 实测踩到一次：无设备时调 input() 直接抛 `l3First is not defined`。
   * 而这个错误被外层 catch 吞掉的话就是「功能看着有、从来没生效」。 */
  let l3First = false;
  const withL3 = (r) => (l3First && r && typeof r === 'object'
    ? {
      ...r,
      l3Warning: true,
      hint: r.hint
        ? r.hint + '\n\n⚠️ L3（严格）App 上的写操作。规范要求先问用户再做。这是第一次，已执行；如果用户没同意，请立即停止。'
        : '⚠️ L3（严格）App 上的写操作。规范要求先问用户再做。这是第一次，已执行；如果用户没同意，请立即停止。',
    }
    : r);
  try {
    const ta = await import('./tactics.js');
    humanMode = ta.normHumanMode(a && a.human);
    /* **等级必须和当前屏上的 App 对上，否则会「用 A 的等级操作 B」。**
     *
     * 2026-11-28 审查抓到：_riskAssessment 是全局单值，只存最后一个包。
     * 给「系统设置」定 L0 后切到银行 App，等级还是 L0 →
     * 银行 App 用最快、零等待、零散布的参数。这是最危险的错误。
     *
     * 校验方式：从 status() 拿当前屏焦点包，只有 pkg 一致才采信。
     * 不一致或取不到 → 按「未评估」处理（走 L2 保守档，见下）。
     */
    const riskRaw = getRiskAssessment();
    let riskLevel = '?';
    /* **当前屏上的包名要独立取，不能依赖「有没有定级」。**
     *
     * 2026-11-28 实测抓到：原来 onPkg 只在 `riskRaw.pkg === onPkg` 时才保留，
     * 而 riskRaw 是 null 时（AI 没定级，最常见的情况）onPkg 永远是空。
     * 于是按 forbid 拦的逻辑（需要 onPkg 才能查表）一条都没生效。
     *
     * 现在：先独立取包名，再用它两件事：
     *   ① 查 forbid（不依赖定级）
     *   ② 校验定级是否属于这个包
     */
    let onPkg = '';
    try {
      /* 同一轮调用里 tools.input 已验证过当前屏/焦点，5ms 内复用；displayId 不符或缺失仍重新取。 */
      const _preSt = a && a.__preStatus;
      let st0 = null;
      if (_preSt && Number(_preSt.displayId) === Number(state.displayId)
          && String(_preSt.focusedApp || '').trim()) {
        st0 = _preSt;
      } else {
        st0 = await status();
      }
      onPkg = parseFocusPkg(st0 && st0.focusedApp);
    } catch { onPkg = ''; }
    if (riskRaw && riskRaw.level && riskRaw.pkg && riskRaw.pkg === onPkg) {
      riskLevel = riskRaw.level;
    }
    /* 包对不上就保持 ? —— 按未评估处理，宁慢不错 */
    /* ═══ 按 forbid 拦，不按等级拦（2026-11-28 改）══════════
     *
     * **原来这里写的是「L4 硬阻断」，理由是「L4 = 银行/支付」。那是错的。**
     * 查 `docs/risk.json` 实际是：
     *   L4 的 5 个全是游戏和抢购（王者荣耀/和平精英/原神/i茅台/大麦）
     *   真正花钱的银行/支付全在 L3（微信/支付宝/工行/招行/银联）
     * 照等级拦 = 拦游戏放行转账，风险倒挂。
     *
     * 现在改成：读 `risk.json` 的 `forbid` 字段，按**动作类型**拦。
     *   支付宝: L3 forbid=[login,pay,face,write]
     *   淘宝:   L2 forbid=[batch,pay]
     * 这样「翻页看余额」照常，「点支付」才被拦 —— 误伤最小、拦截面最大。
     *
     * **intent 不声明时按 write 处理**：AI 有动机不声明，
     * 不声明就放行等于自动绕过。
     *
     * 位置必须在 waitFor 之前：不许执行的动作等 0.5~9 秒毫无意义，
     * 而且这里是「一次点击都没发出去」的唯一保证点。
     */
    let _fb = { forbid: [], readOnly: false };
    try {
      if (onPkg) _fb = await riskForbidOf(onPkg);
    } catch { /* 读不到就不拦，下面还有 L4 兜底 */ }
    const _hit = isForbidden(_fb.forbid, _fb.readOnly, a && a.intent);
    if (_hit) {
      return withL3({
        ok: false,
        blocked: true,
        reason: 'forbid:' + _hit,
        displayId: state.displayId,
        hint: '⛔ 已拦截：' + _hit + ' @ ' + onPkg + '（该 App 的 forbid 含 "' + _hit + '"）。'
          + '\n   这个动作没有发生，一次点击都没发出去。'
          + '\n   - 只看内容：传 intent:"read"（翻页/滚动/读文字都算 read）'
          + '\n   - 付钱/登录/改数据：停下来问用户，不要自己试'
          + '\n   ⚠️ 不要重试，不要换工具绕过 —— 这是设计上的硬边界。',
      });
    }

    /* **L4 兜底**：只处理「AI 手动定 L4 但表里没有 forbid」的包。
     * 实测 L4 的 5 个 App 都是 forbid=[all]，上面已经拦住了。
     */
    if (riskLevel === 'L4' && !_hit) {
      return withL3({
        ok: false,
        blocked: true,
        reason: 'L4',
        displayId: state.displayId,
        hint: '这个 App 被定成了 L4（禁止），所以不注入。'
          + '\n   如果它其实可以操作，先用 vdisplay_risk 改成合适的等级。',
      });
    }

    tactic = ta.planFor(riskLevel, humanMode);
    try { fastSettle = typeof ta.canFrameSettle === 'function' && ta.canFrameSettle(riskLevel, humanMode, a); } catch { fastSettle = false; }
    if (tactic) {
      /* 等待期间显示「等待·」，结束后切回「注入·」。L0/L1 auto 与 human:off 的
       * tactic 没有等待；L2+（或 human:on）的所有输入类型都按同一份计划等待。 */
      if (_willWait(ta, tactic.level, humanMode)) {
        _setOpNow('等待·' + kind);
        try {
          tactic.waitedMs = await ta.waitFor(tactic.level, humanMode);
        } finally {
          _setOpNow('注入·' + kind);
        }
      } else {
        _setOpNow('注入·' + kind);
        tactic.waitedMs = 0;
      }
    }

    /* ═══ 第二阶段 B：L3 写操作确认 ══════════════════════════════════
     *
     * L3 = 严格，只读，写操作先问用户。但**代码无法从坐标判断一次 tap
     * 是「读」（翻列表、滚动）还是「写」（提交、发送、下单）** ——
     * 同一个坐标，屏幕状态不同含义就不同。所以不做判断，改成：
     * 每个包在 L3 上的**第一次**注入，照常执行，但返回值带上 `l3Warning`，
     * 明确告诉 AI「这是 L3 上的写操作，规范要求先问用户」。
     *
     * **为什么第一次仍然执行、不拒绝**：拒绝会让 AI 重试，而重试本身就是
     * 风控特征（同一坐标短时间内反复点）；也可能把「翻一页」这种纯读操作
     * 卡死。所以选择「执行 + 警告」，让 AI 自己停下来问。
     *
     * **为什么按 pkg 记、只在第一次报**：如果每下都报，AI 会把它当成噪音
     * 忽略掉；只在切换到这个 App 的第一下报，它才看得见。
     *
     * 状态放在模块级 Set（`_l3Warned`），理由见那边的注释：
     * 诡异的作用域问题在这个项目里已经出现 3 次以上。
     */
    if (riskLevel === 'L3' && onPkg && !_l3Warned.has(onPkg)) {
      _l3Warned.add(onPkg);
      l3First = true;
    }
  } catch {
    // tactics 模块自己坏了不能让所有输入都失败：退化成「按 L3 参数、不额外等待」，
    // 但返回值里标出来，不假装用过手段。
    try {
      const ta2 = await import('./tactics.js');
      tactic = ta2.planFor('?');
      tactic.degraded = true;
    } catch { tactic = null; }
  }
  /** 把「用了什么手段」挂进返回值；只挂 tap / swipe。 */
  const withTactic = (r) => (tactic ? { ...r, tactic } : r);
  /*
   * **L3 警告要挂在每一个出口上。**
   *
   * input() 里有七八个 return（注入后、hold / text / key 各自的分支、
   * 失败回退……），只改主出口的话，L3 警告会因为「这次恰好走了另一个分支」
   * 而消失 —— 而消失的正是最该提醒的那一次。
   * 所以统一包一层：只加字段，**不改变任何既有字段**，
   * 没人检查 `l3Warning` 的调用方行为和改动前完全一样。
   */

  const d = state.displayId;
  let cmd;
  let outOverride = null;
  async function humanClearInput() {
    await shell(`cmd input -d ${d} keycombination 113 29`);
    await sleep(Math.max(40, Math.round(human.keyDwellDelay() * 0.6)));
    await shell(`input -d ${d} keyevent 67`);
    await sleep(human.keyFlightDelay());
  }
  // 归一化坐标：给 nx/ny（0..1）就按当前屏尺寸换算，省得调用方猜坐标系。
  // 实测白点率 一定比例 的主因不是点不准，是模型不知道屏多大、坐标系对不上。
  // 三种坐标写法，优先级从高到低：
  //   nx/ny（0..1）  —— 最稳，永远对
  //   x/y            —— **设备像素**（不是截图里的像素，代码不做任何缩放）
  //   都没给         —— (0,0)
  //
  // **注意：x/y 不会被换算**（2026-12-04 审查更正）。
  // 交付图默认 540 宽而设备是 720 宽，把图里的像素当 x/y 传会系统性偏 33%。
  // 要从图上量，就除以图宽/图高换成 nx/ny 再传。
  // 先刷新真实尺寸：转屏后 state.width/height 是初始声明值，直接用来算 nx/ny 会点到屏外。
  await refreshRealSize();
  // **交付图可能只是屏幕的一块（region），也可能被裁过（cropPx）。**
  // 之前的实现只按「图宽 / 屏宽」比例换算，完全没算 region 的偏移 ——
  // 于是看过 region 图之后，模型按那张图的像素给 x/y，会点到屏幕左上角那片去。
  // 对抗审查给的算例：720 屏 + region{x:180,y:300,w:360,h:600} + 交付 420 宽，
  // 图内 (100,50) 应该是屏幕 (265.7,342.9)，旧算法给出 (171.4,85.7)，差了一个 region 偏移。
  const regionUsed = state.lastShotRegion;
  const imgW = state.lastShotImgWidth || state.width;

  /*
   * 坐标换算，**四个坐标全部走同一套逻辑**。
   *
   * 上一版在这里连着翻过两次车，都记在下面，免得第三次重犯：
   *
   * ① 有 region 时漏了偏移 → 看过局部图后点按全错。
   * ② 修 ① 的时候把无 region 的基准写成「图宽」而不是「屏宽」：
   *      scale = (region ? region.w : imgW) / imgW
   *    无 region 时恒等于 1，而正确值是 720/540=1.333，
   *    于是默认截图（540 宽）之后按图内像素点按，**系统偏 33%**。
   *    这条比 ① 更险，因为它坏的是最常用的路径，而端到端测试当时只覆盖了 region 算例。
   * ③ swipe 只修了起点 x，起点还读错了字段（读 a.x 而用户给的是 a.x1），
   *    于是 swipe 起点恒为 0，实测会变成从屏幕最左边斜着划，可能触发返回手势把 App 划走。
   *
   * 所以现在：**屏幕像素 = region 偏移 + 图内像素 × (region尺寸 / 图尺寸)**，
   * region 不存在时退化成「屏尺寸 / 图尺寸」。nx/ny 是归一化，按同一基准换算。
   */
  const baseW = regionUsed ? regionUsed.w : state.width;
  const baseH = regionUsed ? regionUsed.h : Math.max(1, state.height - Math.round(Number(a.cropBottom) || 0));
  const offX = regionUsed ? regionUsed.x : 0;
  const offY = regionUsed ? regionUsed.y : 0;
  const scaleX = imgW > 0 ? baseW / imgW : 1;
  // 图高按宽等比推（出图是等比缩放的）；拿不到图高就沿用 x 的比例
  const imgH = (state.lastShotImgHeight && state.lastShotImgHeight > 0)
    ? state.lastShotImgHeight
    : imgW * (state.height / Math.max(1, state.width));
  const scaleY = imgH > 0 ? baseH / imgH : scaleX;

  /** 取某个坐标字段的映射结果；nx 优先，其次像素 */
  const mapX = (nxKey, xKey) => {
    /* **nx/ny 永远按整屏算**（2026-11-30 修 region 污染）。
     *
     * 审查抓到：`baseW` 在用过 `vdisplay_shot({region})` 之后
     * 会变成 region.w，于是后续所有 nx/ny 都按那块局部区域换算 ——
     * 实测偏 485px，比原始 bug 还严重，而且是**静默的**。
     *
     * nx 是「占整个屏幕的比例」，跟上次截了什么图无关。
     * 只有 x/y（图内像素）才该用 region 基准。
     */
    if (a[nxKey] !== undefined && a[nxKey] !== null) return Math.round(Number(a[nxKey]) * state.width);
    if (a[xKey] === undefined || a[xKey] === null) return null;
    /* **x 当屏幕像素用，不乘任何比例**（2026-11-30 修）。
     *
     * 审查抓到：原来 x 被当成「上次截图里的像素」，
     * 乘了 baseW/imgW（720/540 = 1.333）。
     * 纵向误差 356px ≈ 2 行按钮 —— 正好是「点 4 出 +」。
     *
     * 现在 x/y 就是屏幕坐标，和 vdisplay_ui 给的完全一致，
     * 不用任何人做换算。截图尺寸不再影响注入。
     */
    return Math.round(Number(a[xKey]));
  };
  const mapY = (nyKey, yKey) => {
    /* ny 同理：占整屏高度的比例，不受 region 影响。 */
    if (a[nyKey] !== undefined && a[nyKey] !== null) return Math.round(Number(a[nyKey]) * state.height);
    if (a[yKey] === undefined || a[yKey] === null) return null;
    /* y 同理：屏幕像素，不缩放。 */
    return Math.round(Number(a[yKey]));
  };

  /* **点击位置抖动**（2026-12-03 加，用户要求）。
   *
   * ## 为什么
   *
   * 每次点同一个像素坐标是明显的机器特征 —— 真人点击永远有偏差。
   * 有风控的 App 读到「100 次点击落在同一像素」就知道是脚本。
   *
   * ## 怎么控制幅度
   *
   * `jitter` 参数（0-3 档，都在小范围内）：
   *   · 0 / 'none'  → 不抖动（默认关闭，保持精确性）
   *   · 1 / 'small' → ±1.5% 目标尺寸（720 宽的屏约 ±11px）
   *   · 2 / 'medium'→ ±3%（约 ±22px）—— 默认值，肉眼无感、机器有差
   *   · 3 / 'large' → ±5%（约 ±36px，仍然小于一个按钮）
   *
   * 也可以传数字（如 0.02 = ±2%）精确控制。
   *
   * **不影响精确性**：所有档位的最大偏移都小于典型按钮的 1/4，
   * 落点仍在目标控件内。想完全精确就传 jitter:0。
   */
  const _hasExplicitJitter = a.jitter !== undefined && a.jitter !== null && a.jitter !== false;
  const _jitterRatio = (() => {
    if (!_hasExplicitJitter) {
      /* auto 快路径不乱抖；L2+ human 用 size 散布 + tactic.jitter 微抖，不能再叠加
       * ±3% 屏宽抖动（否则容易冲出控件）。调用方显式传 jitter 时才按百分比叠加。 */
      return 0;
    }
    const j = a.jitter;
    if (j === 0 || j === 'none' || j === false) return 0;
    if (typeof j === 'number') return Math.max(0, Math.min(0.05, j));
    const named = { small: 0.015, medium: 0.03, large: 0.05 };
    if (typeof j === 'string' && named[j] !== undefined) return named[j];
    return 0.03;
  })();

  /* 每个点的抖动偏移在本次 input 内固定（同一次点击只抖一次，
   * 不是每个 MOVE 事件都抖），避免路径抖动看起来不自然。 */
  let _jdx = 0, _jdy = 0;
  if (_jitterRatio > 0) {
    const _sw = Number(state.width) || 720;
    const _sh = Number(state.height) || 1592;
    const _rangeX = Math.max(2, Math.round(_sw * _jitterRatio));
    const _rangeY = Math.max(2, Math.round(_sh * _jitterRatio));
    _jdx = Math.round((Math.random() * 2 - 1) * _rangeX);
    _jdy = Math.round((Math.random() * 2 - 1) * _rangeY);
  }

  const toX = () => {
    const v = mapX('nx', 'x') ?? 0;
    const _sw2 = Number(state.width) || 720;
    return _jitterRatio > 0 ? Math.max(0, Math.min(_sw2 - 1, v + _jdx)) : v;
  };
  const toY = () => {
    const v = mapY('ny', 'y') ?? 0;
    const _sh2 = Number(state.height) || 1592;
    return _jitterRatio > 0 ? Math.max(0, Math.min(_sh2 - 1, v + _jdy)) : v;
  };


  /*
   * **基准必须在这里采，不能在后面。**
   *
   * 走 scrcpy 控制通道时，事件在「构造命令」阶段就发出去了（下面 tap 分支里
   * sent === bufs.length 就把 cmd 置 null），而原代码把 tick 采样放在 1829 行
   * —— **先注入、后采基准**。
   *
   * 后果：对「只重绘一帧就静止」的控件（复选框、开关、单帧跳转），
   * 基准里已经包含了这次变化 → waitChanged 永远看不到增量 → changed=false
   * → 3 次补轮询也看不到 → ok:false +「这一下可能真的没生效」
   * → 调用方重试 → **重复点击**（购买/发送类操作会出事）。
   *
   * 独立复核指出这是三个最危险的问题之一，修法就是把采样点提前。
   */
  // **verify 必须在这里就声明**：它原来在 1836 行（分派之后），
  // 而 tick 采样要在分派之前，直接用会踩 const 的暂时性死区
  // （ReferenceError: Cannot access 'verify' before initialization，实测踩到）。
  const verify = a.verify !== false;
  const tick = verify ? frameTick() : null;
  const _settleBaseTick = fastSettle ? frameTick() : null;

  if (kind === 'tap') {
    // **优先走 scrcpy 控制通道**：能给真实压力、能插 MOVE、延迟也低。
    // 只有控制通道不可用（老 server / socket 断了）才退回 adb input。
    const inj = await import('./inject.js');
    const useCtl = sendControlRaw() !== null;
    const tapHuman = !!(tactic && tactic.human);
    if (useCtl) {
      const sw = state.width; const sh = state.height;
      const holdMs = Number(a.holdMs) || (tapHuman ? (60 + Math.random() * 90) : (35 + Math.random() * 25));
      const moves = tapHuman ? (2 + Math.floor(Math.random() * 3)) : 1;
      const built = inj.buildTap({
        x: toX(), y: toY(), screenW: sw, screenH: sh,
        holdMs, moves,
        // 风控手段：size=0 时 buildTap 走原路径（精确中心）
        size: tactic ? tactic.size : 0,
        overshoot: tactic ? tactic.overshoot : 0,
        ...(tactic && tactic.jitter != null ? { jitter: tactic.jitter } : {}),
      });
      const bufs = built.bufs;
      const totalMs = Math.max(20, Number(built.totalMs) || holdMs);
      let sent = 0;
      const t0 = Date.now();
      for (let k = 0; k < bufs.length; k += 1) {
        if (!sendControl(bufs[k])) break;
        sent += 1;
        if (k < bufs.length - 1) {
          const slots = Math.max(1, bufs.length - 1);
          let targetElapsed;
          if (tapHuman) {
            const base = totalMs * (k + 1) / slots;
            const jitter = (Math.random() - 0.5) * (totalMs * 0.12 / slots);
            targetElapsed = (k === slots - 1)
              ? totalMs
              : Math.min(totalMs, Math.max((k + 1) * 4, base + jitter));
          } else {
            targetElapsed = totalMs * (k + 1) / slots;
          }
          const wait = targetElapsed - (Date.now() - t0);
          if (wait > 0) await sleep(wait);
        }
      }
      if (sent === bufs.length) {
        state.lastInjectVia = 'scrcpy-control';
        cmd = null;   // 已经注入完，不再走 adb
      } else {
        mechanicalFallback = true;
        cmd = `input -d ${d} tap ${toX()} ${toY()}`;
          /* **部分失败必须补一帧 UP，否则设备侧手指停在按下状态。** */
          if (sent > 0) {
            try {
              sendControl(inj.buildTouch({ action: inj.ACTION.UP, pointerId: -1,
                x: toX(), y: toY(), screenW: state.width, screenH: state.height,
                pressure: 1, actionButton: 0, buttons: 0 }));
            } catch { /* 补不了也只能继续 */ }
          }
        state.lastInjectVia = 'adb-input-fallback';
      }
    } else {
      mechanicalFallback = true;
      cmd = `input -d ${d} tap ${toX()} ${toY()}`;
      state.lastInjectVia = 'adb-input';
    }
  } else if (kind === 'hold') {
    /*
     * 按住不动（游戏摇杆 / 长按菜单 / 挖方块）。
     *
     * 和 swipe 的区别：起点终点基本相同，重点是**持续**送 60Hz 的 MOVE。
     * 实测固定 14 步在 5 秒长按时会退化成 3Hz，游戏直接当手指没动。
     */
    const hx = a.nx != null ? Number(a.nx) * state.width : Number(a.x);
    const hy = a.ny != null ? Number(a.ny) * state.height : Number(a.y);
    if (!Number.isFinite(hx) || !Number.isFinite(hy)) return withL3({ ok: false, hint: 'hold 需要坐标（x/y 或 nx/ny）' });
    const inj = await import('./inject.js');
    if (sendControlRaw() === null) {
      // 控制通道不可用时 hold 没法做（adb input 没有等价的「按住不放」）
      return withL3({ ok: false, hint: 'hold 需要 scrcpy 控制通道，当前不可用' });
    }
    const h = inj.buildHold({
      x: hx, y: hy, screenW: state.width, screenH: state.height,
      ms: Number(a.ms) || 1000,
      jitter: a.jitter != null ? Number(a.jitter) : 2,
      driftX: Number(a.driftX) || 0,
      driftY: Number(a.driftY) || 0,
      human: !!(tactic && tactic.human),
    });
    // 按 buildHold 算出的间隔逐帧送出去
    let sentH = 0;
    for (let k = 0; k < h.bufs.length; k += 1) {
      if (!sendControl(h.bufs[k])) break;
      sentH += 1;
      if (k < h.delays.length) await sleep(h.delays[k]);
    }
    // 和 tap/swipe 一致：直接 return，不设外层变量
      /* **hold 中途失败也必须补一帧 UP。**
       * 2026-11-23 审查抓到：和 tap 同一个问题但更严重 ——
       * hold 本来就是长按，不补 UP 设备侧会一直按着，用户看到「卡住了」。 */
      if (sentH > 0 && sentH < h.bufs.length) {
        try {
          sendControl(inj.buildTouch({ action: inj.ACTION.UP, pointerId: -1,
            x: 0, y: 0, screenW: state.width, screenH: state.height,
            pressure: 1, actionButton: 0, buttons: 0 }));
        } catch { /* ignore */ }
      }
    if (sentH > 0 && sentH < h.bufs.length) mechanicalFallback = true;
    return withL3({ ok: sentH > 0, displayId: d, out: `hold ${sentH} 帧（${h.bufs.length - 2} 个 MOVE @60Hz, ${h.totalMs}ms）`, changed: null });
  } else if (kind === 'pinch') {
    /* ═══ 双指缩放（2026-12-03 加，用户要求）═══
     *
     * 用户原话：「你直接双指操作把浏览器缩小不就行了」
     *
     * 为什么单独做一个 kind：手工拼 p1/p2/p2To 要算四个坐标，
     * 双指还必须**对称地反向移动**才有缩放效果 —— AI 很容易算错。
     * 这里只收「方向 + 倍数 + 中心点」，内部算好两指的起止位置。
     *
     * 方向：
     *   in  = 两指靠拢 = 缩小（网页/图片变小，一屏看到更多内容）
     *   out = 两指分开 = 放大
     *
     * 与 multitouch 共用一个底层 builder：p1 用 driftX 平移，
     * p2 用 p2To 平移到终点，两指同时 MOVE。
     */
    const ctl0 = sendControlRaw();
    if (ctl0 === null) {
      return withL3({
        ok: false,
        hint: 'pinch 需要 scrcpy 控制通道（adb input 不支持多点触控）。'
          + '先 vdisplay_start 让编码器起来再试。',
      });
    }

    const dir = String(a.direction || a.pinch || 'in').toLowerCase() === 'out' ? 'out' : 'in';
    const scale = Math.max(1.1, Math.min(4, Number(a.scale) || 1.6));
    const cx = (a.nx != null ? Number(a.nx) : 0.5) * (Number(state.width) || 720);
    const cy = (a.ny != null ? Number(a.ny) : 0.5) * (Number(state.height) || 1592);
    /* 起始半间距取短边的 18%：太小系统不认，太大会碰到屏边 */
    const half0 = Math.min(Number(state.width) || 720, Number(state.height) || 1592) * 0.18;
    const halfFar = half0 * scale;
    /* in：从 halfFar 收到 half0；out：从 half0 撑到 halfFar */
    const startHalf = dir === 'out' ? half0 : halfFar;
    const endHalf = dir === 'out' ? halfFar : half0;

    const p1Start = { x: cx - startHalf, y: cy };
    const p1End = { x: cx - endHalf, y: cy };
    const p2Start = { x: cx + startHalf, y: cy };
    const p2End = { x: cx + endHalf, y: cy };

    const injP = await import('./inject.js');
    const mtP = injP.buildMultiTouch({
      p1: p1Start,
      p2: p2Start,
      p2To: p2End,
      /* p1 没有「终点」参数，用 drift 表达位移 */
      p1DriftX: p1End.x - p1Start.x,
      p1DriftY: p1End.y - p1Start.y,
      screenW: Number(state.width) || 720,
      screenH: Number(state.height) || 1592,
      ms: Number(a.ms) || ((tactic && tactic.human) ? Math.round(360 + Math.random() * 180) : 420),
      releaseP1: true,
      human: !!(tactic && tactic.human),
    });

    let sentP = 0;
    for (let k = 0; k < mtP.bufs.length; k += 1) {
      if (!sendControl(mtP.bufs[k])) break;
      sentP += 1;
      if (k < mtP.delays.length) await sleep(mtP.delays[k]);
    }
    if (sentP > 0 && sentP < mtP.bufs.length) mechanicalFallback = true;
    return withL3({
      ok: sentP > 0,
      displayId: d,
      out: `pinch ${dir}（${scale}x）${sentP} 帧，中心 (${Math.round(cx)},${Math.round(cy)})`,
    });
  } else if (kind === 'multitouch') {
    /*
     * 双指手势：一根手指按住不动（摇杆），另一根滑动（转视角）。
     *
     * 游戏双手操作的基础 —— 现在只有单指，走位和转视角不能同时做。
     */
    const p1 = a.p1 || { nx: a.nx1, ny: a.ny1 };
    const p2 = a.p2 || { nx: a.nx2, ny: a.ny2 };
    const f = (q, kx, ky) => ({
      x: q[kx] != null ? Number(q[kx]) * state.width : Number(q.x || 0),
      y: q[ky] != null ? Number(q[ky]) * state.height : Number(q.y || 0),
    });
    const P1 = f(p1, 'nx', 'ny');
    const P2 = f(p2, 'nx', 'ny');
    const P2T = a.p2To ? f(a.p2To, 'nx', 'ny') : P2;
    if (!Number.isFinite(P1.x) || !Number.isFinite(P2.x)) {
      return withL3({ ok: false, hint: 'multitouch 需要 p1 和 p2 的坐标（nx/ny 或 x/y）' });
    }
    const inj = await import('./inject.js');
    if (sendControlRaw() === null) {
      return withL3({ ok: false, hint: 'multitouch 需要 scrcpy 控制通道（adb input 不支持多指）' });
    }
    const mt = inj.buildMultiTouch({
      p1: P1, p2: P2, p2To: P2T,
      screenW: state.width, screenH: state.height,
      ms: Number(a.ms) || 600,
      p1DriftX: Number(a.driftX) || 0,
      p1DriftY: Number(a.driftY) || 0,
      releaseP1: a.releaseP1 !== false,
      human: !!(tactic && tactic.human),
    });
    let sent = 0;
    for (let k = 0; k < mt.bufs.length; k += 1) {
      if (!sendControl(mt.bufs[k])) break;
      sent += 1;
      if (k < mt.delays.length) await sleep(mt.delays[k]);
    }
    if (sent > 0 && sent < mt.bufs.length) mechanicalFallback = true;
    return withL3({ ok: sent > 0, displayId: d, out: `multitouch ${sent} 帧（双指 ${mt.totalMs}ms）`, changed: null });
  } else if (kind === 'swipe') {
    // **四个坐标都要映射，起点也不能漏。**
    const sx = mapX('nx1', 'x1'); const sy = mapY('ny1', 'y1');
    const ex = mapX('nx2', 'x2'); const ey = mapY('ny2', 'y2');
    if (sx === null || sy === null || ex === null || ey === null) {
      return withL3({ ok: false, hint: 'swipe 需要完整坐标：x1/y1/x2/y2（或 nx1/ny1/nx2/ny2）。' +
        ' 拒绝用 0 当默认值 —— 那会从屏幕最左边划出去，在开了手势导航的屏上可能把 App 划走。' });
    }
    const swipeHuman = !!(tactic && tactic.human);
    const inj2 = await import('./inject.js');
    const swipeMs = Number(a.ms) || (swipeHuman ? Math.round(260 + Math.random() * 220) : 300);
    if (sendControlRaw() !== null) {
      const swp = inj2.buildSwipe({
        x1: sx, y1: sy, x2: ex, y2: ey,
        screenW: state.width, screenH: state.height,
        ms: swipeMs,
        ...(a.steps != null ? { steps: Number(a.steps) } : {}),
        // 弯曲保持按路径长度算；human 模式下 buildSwipe 另加安全微偏与 overshoot。
        bend: (() => {
          const len = Math.hypot(ex - sx, ey - sy);
          return Math.max(6, Math.min(30, Math.round(len * 0.12)));
        })(),
        human: swipeHuman,
      });
      let sentAll = true;
      for (let k = 0; k < swp.bufs.length; k += 1) {
        if (!sendControl(swp.bufs[k])) { sentAll = false; break; }
        const wait = k < swp.delays.length ? swp.delays[k] : 8;
        await sleep(wait);
      }
      if (sentAll) {
        state.lastInjectVia = 'scrcpy-control';
        cmd = null;
      } else {
        mechanicalFallback = true;
      }
    } else {
      mechanicalFallback = true;
    }
    // **只有控制通道没发成功才回退到 adb。**
    if (cmd === undefined) {
      cmd = `input -d ${d} swipe ${sx} ${sy} ${ex} ${ey} ${swipeMs}`;
      state.lastInjectVia = 'adb-input';
    }
  }
  else if (kind === 'text') {
    const txt = String(a.text ?? '');
    // 实测：非 ASCII（中文）走 input text 会让设备侧抛 NPE，而且异常文本会被当输出回填。
    // 别假装支持——直接告诉调用方改用 paste。
    if (/[^\x00-\x7F]/.test(txt)) {
      return withL3({ ok: false, hint: 'input text 只支持 ASCII。中文等非 ASCII 字符请改用 kind:"paste"（需先让剪贴板里有内容）。' });
    }
    if (!/^[\w\s.,:/@#%&*()\-+=?!']{0,400}$/.test(txt)) return withL3({ ok: false, hint: 'text 含不支持的字符' });
    const textHuman = !!(tactic && tactic.human);
    if (textHuman) {
      if (a.clearBefore === true) await humanClearInput();
      for (const ch of txt) {
        const safeCh = String(ch).replace(/["\\$`]/g, '');
        if (safeCh) await shell(`input -d ${d} text "${safeCh}"`);
        await sleep(human.keyDwellDelay());
        await sleep(human.keyFlightDelay());
      }
      cmd = null;
      outOverride = '已按 human 逐字输入（含按键时延）';
    } else {
      // Ctrl+A + DEL：仅对支持全选的标准输入框有效（如搜索框），实测比连发 DEL 更稳更快。
      const clearPrefix = a.clearBefore === true
        ? `cmd input -d ${d} keycombination 113 29 && sleep 0.08 && input -d ${d} keyevent 67 && sleep 0.08 && `
        : '';
      cmd = `${clearPrefix}input -d ${d} text "${txt.replace(/["\\$`]/g, '')}"`;
    }
  } else if (kind === 'key') {
    const rawKey = String(a.key || '').replace(/[^A-Z0-9_]/g, '').toUpperCase();
    /* **虚拟屏上的 HOME 要特殊处理**（2026-12-11 真机验证 + 事故复盘）。
     *
     * `input -d N keyevent KEYCODE_HOME` 对虚拟屏无效：HOME 由
     * PhoneWindowManager 全局处理，只会作用于默认屏；虚拟屏没有绑定 home 活动。
     *
     * 而**不能**用系统 launcher 顶替：它是 type=home 的全局单例，
     * `am start --display N` 会把主屏那个 task 直接搬走，连带把 Quickstep 的
     * 手势服务一起搬走 —— 主屏上滑就此失灵（2026-12-11 真实事故）。
     *
     * 所以改用 overlay 包里那个普通 Activity（DesktopActivity）：
     * 不声明 HOME、launchMode standard、主屏没有它的 task，投过去只会新建 task。
     */
    if ((rawKey === 'KEYCODE_HOME' || rawKey === 'KEYCODE_HOMEPAGE') && Number(d) !== 0) {
      const r = await shell(`am start --display ${d} -n com.dsh.overlay/.DesktopActivity 2>&1`);
      const out = String(r || '').trim();
      if (/Starting:|Warning: Activity not started/.test(out)) {
        return withL3({
          ok: true, displayId: d,
          text: `已在 display=${d} 回到桌面替身（不是系统桌面，系统桌面会搬走主屏任务）`
            + `\n  ${out.split('\n')[0]}`,
        });
      }
      /* 兜底：桌面替身没装（旧版 overlay APK）→ 如实说，别假装成功 */
      return withL3({
        ok: false, displayId: d,
        hint: '虚拟屏上没有 HOME 可回：桌面替身启动失败（' + out.slice(0, 80) + '）。'
          + '可以用 vdisplay_launch 投另一个 App 把当前 App 顶到后台。',
      });
    }
    cmd = `input -d ${d} keyevent ${rawKey}`;
  } else if (kind === 'paste') {
    // 两种用法，行为不同：
    //  带 text  → 发 SET_CLIPBOARD(paste=1)，**server 自己会粘一次**，不能再补 keyevent，
    //             否则内容会粘两遍（复核实测：ZQ中文 → ZQ中文ZQ中文）。
    //  不带 text → 发 KEYCODE_PASTE，粘设备剪贴板里现有的内容。
    //
    // 注意：剪贴板是系统全局的，写它就是覆盖用户自己的剪贴板内容。
    const pasteHuman = !!(tactic && tactic.human);
    if (a.clearBefore === true) {
      if (pasteHuman) {
        await humanClearInput();
      } else {
        await shell(`cmd input -d ${d} keycombination 113 29 && sleep 0.08 && input -d ${d} keyevent 67`);
        await sleep(120);
      }
    }
    if (a.text !== undefined && a.text !== null && String(a.text) !== '') {
      if (!setClipboard(String(a.text))) {
        return withL3({ ok: false, hint: '写剪贴板失败（控制通道没连上）。可以改用 kind:"text"（仅 ASCII）。' });
      }
      await sleep(pasteHuman ? Math.round(260 + Math.random() * 240) : 300);   // SET_CLIPBOARD 连带粘贴，human 模式随机等待
      cmd = null;         // 不再补 keyevent
    } else {
      cmd = `input -d ${d} keyevent 279`;   // KEYCODE_PASTE：粘现有剪贴板
    }
  }
  else return withL3({ ok: false, hint: `不认识的输入类型：${kind}` });

  // 记下这次点/滑的位置，pickRoi 在没有 bbox 时用它兜底
  state.lastInputAt = {
    x: a.nx != null ? Number(a.nx) * state.width : (Number(a.x) || 0),
    y: a.ny != null ? Number(a.ny) * state.height : (Number(a.y) || 0),
  };

  // verify 已在前面声明（tick 采样需要它）
  /*
   * **优先用视频流包数做校验，不用 screencap 哈希。**
   *
   * 实测：一次滑动让视频流从 102 个包涨到 110 个（画面确实变了），
   * 但 frameHash 前后哈希一样，于是返回 ok:false，调用方以为失败会重试。
   * 而且每次双截图要 286ms。
   *
   * 包数探测是 0ms、免费、而且 25fps 粒度比 screencap 的 143ms 灵敏。
   */
  // tick 已经在分派之前采好了（见上面的注释）
  // SET_CLIPBOARD 那条路 cmd 是 null（server 已经自己粘过，不能再发 keyevent）
  /* **注入前拍一次主屏焦点**（2026-11-30）。
   * 和注入后那次对比，才知道这次操作有没有把用户主屏顶掉。
   * 只拍一次的话，用户本来在看 B 站也会被误报成「外部 Intent 顶掉的」。
   */
  /* **刷新 DisplayHost 的编码帧数**（2026-12-02 加）。
   * frameTick() 用它判断画面有没有变化。
   * 只在这一处发一次 HTTP，比每次 screencap 便宜得多。
   */
  /* 只有 tick 需要 dh-enc / 无 tick 兜底时才刷新 DisplayHost 帧数；
   * videoReader.frames/packets 已实时更新，跳过这次 HTTP+curl 往返。 */
  if (verify && state.byHost && (!tick || tick.kind === 'dh-enc' || tick.kind === 'none')) {
    try {
      const _dh = await import('./disphost.js');
      const _st = await _dh.status();
      if (_st && typeof _st.encFrames === 'number') {
        globalThis.__dhEncFrames = _st.encFrames;
      }
    } catch { /* 拿不到就退回老逻辑 */ }
  }

  const _mainBefore = await mainFocus().catch(() => null);
  /* **文案要说清楚「动了剪贴板」这件事**（2026-12-01 改）。
   * 子代理看到这句话后担心插件偷偷改动剪贴板 —— 确实改了，
   * 但只在 kind:"paste" 且传了 text 时才会，而且写的就是对方给的文字。
   * 不说明白，AI 会以为是背景副作用。
   */
  /* **只有真走了 paste 且没 shell 命令时，才说剪贴板的事**（2026-12-02 修）。
   *
   * 原来：`cmd ? shell(cmd) : "已写入剪贴板并粘贴"`
   * → tap / swipe / key 全走 socket 注入、cmd 是 null，
   *   于是**每次点击都误报「写了剪贴板」**，把 AI 吓一跳。
   *
   * 现在：只有 kind === "paste" 且确实写了，才提这句话。
   */
  const keyHuman = !!(tactic && tactic.human) && kind === 'key';
  if (keyHuman) await sleep(Math.min(360, Math.round(human.keyFlightDelay())));
  let out;
  if (cmd) {
    out = await shell(cmd);
  } else if (outOverride) {
    out = outOverride;
  } else if (kind === 'paste' && a.text) {
    out = '已写入剪贴板并粘贴。注意：这会覆盖设备上原有的剪贴板内容';
  } else {
    out = '已注入';
  }
  if (keyHuman) await sleep(human.keyDwellDelay());

  let _frameSettled = false;
  if (fastSettle) {
    /* L0/L1 + human auto/off + 调用方未显式 settleMs：改为帧驱动短等。
     * 最短 80ms；有帧变化后稳定约 120ms 即返回；上限 500ms，避免慢 UI 漏检。
     * L2+、human:on 或显式 settleMs 仍走原来的固定等待，绝不压缩拟人节奏。 */
    const _pre = _settleBaseTick;
    if (_pre && _pre.kind && _pre.kind !== 'none') {
      const _t0 = Date.now();
      const _minMs = 80, _stableMs = 120, _stepMs = 40, _capMs = 500;
      await sleep(_minMs);
      let _changedAt = 0;
      while (Date.now() - _t0 < _capMs) {
        const _cur = frameTick();
        if (!_changedAt && _cur.kind === _pre.kind && _cur.v !== _pre.v) _changedAt = Date.now();
        if (_changedAt && Date.now() - _changedAt >= _stableMs) { _frameSettled = true; break; }
        const _left = _capMs - (Date.now() - _t0);
        if (_left <= 0) break;
        await sleep(Math.min(_stepMs, _left));
      }
    } else {
      await sleep(Number(a.settleMs) || 500);
    }
  } else {
    await sleep(Number(a.settleMs) || 500);
  }
  let changed = null;
  let probe = 'none';
  // **不能只认 'packets'。**
  // frameTick() 现在优先返回 { kind:'frames' }（videoReader 有 frames 字段时），
  // 只认 'packets' 会永远落进下面的 else 分支 → 两次 frameHash 之间没有 sleep
  // → 同帧 → changed 恒为 false → **每一次点击都报「画面没变」**（对抗审查发现的新回归）。
  if (tick && tick.kind !== 'none') {
    changed = await waitChanged(tick, Number(a.settleMs) || 900);
    probe = 'frame-' + tick.kind;
    if (!changed) {
      // 包数没动可能是编码器暂时没吐，再用 screencap 确认一次（贵但准）
      const bh = await frameHash();
      if (bh) {
        const ah = await sleep(300).then(() => frameHash());
        if (bh && ah && bh !== ah) { changed = true; probe = 'screencap-fallback'; }
      }
    }
  } else {
    // 没有视频流：回退到 screencap 哈希
    // **两次之间必须 sleep**，否则截的是同一帧，永远判「没变」。
    const before = await frameHash();
    await sleep(400);
    const after = await frameHash();
    changed = before && after ? before !== after : null;
    probe = 'screencap';
  }

  // 只查一次会误报。实测：给虚拟屏发 KEYCODE_BACK 退掉设置页，
  // 画面确实变了（随后截是纯黑），但 500ms 那个时间点还没变完，
  // 于是返回 changed:false —— AI 会以为没生效、重复操作，造成双击这类事故。
  // 所以没变的时候再轮询几次，任一次变了就算生效。
  if (changed === false) {
    // 再给一点时间：有些操作（BACK 退动画）在 500ms 那个点还没变完
    for (let i = 0; i < 3 && changed === false; i += 1) {
      await sleep(400);
      if (tick && tick.kind !== 'none') {
        const cur = frameTick();
        if (cur.kind === tick.kind && cur.v !== tick.v) changed = true;
      }
    }
  }

  /* **这次注入有没有把用户主屏顶掉**（2026-11-29 实测确认）。
   *
   * 场景：虚拟屏上点日历里的「天气」卡片，
   * 日历用 startActivity 打开天气 App，那个 Intent **不带 display flag**，
   * 系统默认把它送到主屏 display 0 —— 用户正在看的视频被顶掉。
   *
   * 这是 Android 固有行为，插件拦不住。但**必须告诉调用方**，
   * 否则用户只会觉得「这插件把我屏幕搞乱了」。
   *
   * 只在画面确实变了时查（变了才可能跳 Activity），省一次 dumpsys。
   * mainFocus() 实测约 44ms，可接受。
   */
  /* **总是查，不只在画面变化时查。**
   *
   * 2026-11-29 实测抓到一个漏判：在虚拟屏上启动外部 Intent，
   * 主屏被顶掉了，但虚拟屏本身一点没变（changed=false），
   * 于是这个检测根本没触发。
   *
   * 代价：每次 input 多一次 mainFocus()（实测 44ms）。
   * 换来的是「主屏被顶」这件事一定能被发现。
   */
/* **拍前后两次，比对之后才知道主屏有没有被"顶掉"**（2026-11-29 修订）。
*
* 第一版只拍一次，看到主屏焦点是某个 App 就提示 —— 误报率太高：
* 用户本来就在看 B 站，每次点击都会被告知「可能是外部 Intent 顶掉的」。
*
* 正确判据是「**变了**」：注入前拍一次，注入后拍一次，
* 两者不同才说明这次操作把主屏顶掉了。
*
* 代价：两次 mainFocus()，各约 44ms，共 88ms。
*/
  /* **注入后**拍一次。注入前那次在下面第 3338 行之前。 */
  const _mainNow = await mainFocus().catch(() => null);


  /* **记录这次注入的动作，给 burst 当标注锚点**（2026-12-03 加，用户要求）。
   *
   * 用户原话：「没有点击默认反馈全流程，比如拼图没看到」
   *
   * 根因：`vdisplay_burst` 需要知道「点击发生在哪一帧、什么位置」才能
   * 在拼图上画标记（水滴圆环）、分段（BEFORE/NOW/AFTER）。
   * 但 `burstCapture` 从来没拿到这个信息 —— `o.action` 是 undefined，
   * 于是完全不画标记，所有格子都标 AFTER。
   *
   * 现在：每次注入都把动作记到 state.lastAction，
   * burst 自己来取。这样 AI 不用手动传参，点完直接 burst 就有标注。
   */
  try {
    const _anchorTick = frameTick();
    state.lastAction = {
      kind,
      // tap/hold 记点击点；swipe 记起终点
      nx: a.nx !== undefined ? Number(a.nx) : (a.nx1 !== undefined ? Number(a.nx1) : undefined),
      ny: a.ny !== undefined ? Number(a.ny) : (a.ny1 !== undefined ? Number(a.ny1) : undefined),
      nx1: a.nx1 !== undefined ? Number(a.nx1) : undefined,
      ny1: a.ny1 !== undefined ? Number(a.ny1) : undefined,
      nx2: a.nx2 !== undefined ? Number(a.nx2) : undefined,
      ny2: a.ny2 !== undefined ? Number(a.ny2) : undefined,
      atFrame: _anchorTick && _anchorTick.kind !== 'none' ? _anchorTick.v : 0,
      atMs: Date.now(),
      label: a.label || null,
    };
  } catch { /* 记录失败不影响注入本身 */ }

  const _degradeWarn = (mechanicalFallback && tactic
    && (tactic.human || /^L[234]$/.test(String(tactic.level || ''))))
    ? '⚠️ 控制通道不可用，已降级为机械 adb input：轨迹/压力/弯曲/overshoot 拟人能力未生效'
    : '';
  return withL3(withTactic({
    /* **把实际用的手段带给上层**：tools.js 会转成可读文本给 AI。
     * 没有它，AI 不知道这次用的是什么参数，也没法向用户解释为什么慢。 */
    tactic,
    ...(fastSettle ? { frameSettled: _frameSettled, settleMode: 'frame' } : {}),
    ...(mechanicalFallback ? { degradedMechanical: true } : {}),
    ...(_degradeWarn ? { degradeWarning: _degradeWarn } : {}),
    ok: changed !== false,          // 轮询完还是没变，才算这次操作大概率没生效
    displayId: d,
    mainFocusAfter: _mainNow,
    mainFocusBefore: _mainBefore,   // 注入前的，用于对比
    mainChanged: _pkgChanged(_mainBefore, _mainNow),
    changed,
    probe,                          // 用哪条路判断的：video-packets / screencap / screencap-fallback
    /* **注入那一刻的帧号**（2026-12-01 加，子代理指出缺失）。
     * 这是「点击瞬间」在视频缓冲里的精确位置。
     * vdisplay_burst 拿它当锚点，切出「点击前/中/后」的帧序列。
     * 没有它，burst 只能猜位置，切出来的图对不上动作。
     */
    /* **tick 可能是三种 kind，都要认**（2026-12-03 修）。
     *
     * 原来只认 'frames'（scrcpy 的 videoReader 帧数）。
     * 但新架构走 DisplayHost 时 frameTick() 返回 'dh-enc'，
     * 于是 frameAt 恒为 null → burst 的 atFrame 恒为 0 →
     * 标记画不出来、所有格子标 AFTER（用户反馈的「拼图没看到点击反馈」）。
     *
     * 现在：只要有 tick 且不是 none，就带上它的值。
     */
    frameAt: tick && tick.kind !== 'none' ? tick.v : null,
    /* **文案要区分「确实没变」和「测不到」**（2026-12-02 修）。
     * 子代理实测：几乎每次点击都收到这条警告，但实际全部生效了。
     * 原因是整屏哈希对「只有输入框一条变化」不敏感。
     *
     * 现在：措辞改成「没测到变化」，并明确说这不等于没生效 ——
     * 避免 AI 因为这条提示反复点击同一位置（双击、连点）。
     */
    hint: changed === false
      ? '⚠️ 没测到画面变化（这不等于没生效：只有一小块区域变的时候可能测不出来）。'
        + '建议用 vdisplay_shot 看一眼确认，**不要盲目重复点同一坐标**。'
      : undefined,
    out: out.trim(),
  }));
}

/**
 * 截虚拟屏。返回本地路径。
 *
 * 带**画面去重**：如果这一帧和上次截的完全一样，直接返回上次那个路径并标 `unchanged:true`，
 * 调用方就不用再 read_image 了。为什么值得做：一张 720x1280 截图约 1.1k tokens
 * 且永久留在上下文里，长任务翻几屏就把上下文吃满了（实测 15 屏 → 上下文 203k→243k）。
 */

/** 从 JPEG 字节里读尺寸（SOF0/SOF2 等）；读不到返回 null。 */
export function parseJpegSize(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i += 1; continue; }
      if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buf.length) break;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const h = buf.readUInt16BE(i + 5);
        const w = buf.readUInt16BE(i + 7);
        return w > 0 && h > 0 ? { w, h } : null;
      }
      i += 2 + len;
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 从 framesrv 取一帧 JPEG（只做本机 HTTP）。
 * 铁律：/status.displayId 必须严格等于 expectedDisplayId，否则返回失败交给上层回退。
 * `width` 与当前编码宽不同时调 /width?w= 并尽量恢复原宽度。
 */
export async function fetchFramesrvFrame(port, expectedDisplayId, { width = 0, timeoutMs = 1200 } = {}) {
  const p = Number(port) || 0;
  const exp = Number(expectedDisplayId) || 0;
  if (!p || p < 1 || p > 65535 || !exp) return { ok: false, why: 'no-port-or-display' };
  const base = `http://127.0.0.1:${p}`;
  const to = (ms) => AbortSignal.timeout(Math.max(150, ms));
  let st;
  try {
    const r = await fetch(base + '/status', { signal: to(timeoutMs) });
    if (!r.ok) return { ok: false, why: 'status-http-' + r.status };
    st = await r.json();
  } catch { return { ok: false, why: 'status-error' }; }
  if (!st || st.running !== true) return { ok: false, why: 'not-running' };
  if (Number(st.displayId) !== exp) return { ok: false, why: 'displayId-mismatch' };
  const origW = Number(st.width) || 0;
  const wantW = Number(width) || origW || 540;
  if (wantW < 240 || wantW > 1440) return { ok: false, why: 'width-out-of-range' };
  let changed = false;
  try {
    if (wantW !== origW) {
      const rw = await fetch(base + `/width?w=${wantW}`, { signal: to(timeoutMs) });
      const txt = await rw.text().catch(() => '');
      if (!rw.ok || !/w=\d+/.test(txt)) return { ok: false, why: 'width-http-' + rw.status };
      changed = true;
      await sleep(35);
    }
    for (let i = 0; i < 3; i += 1) {
      let r, buf;
      try {
        r = await fetch(base + '/frame.jpg', { signal: to(timeoutMs) });
        if (!r.ok) return { ok: false, why: 'frame-http-' + r.status };
        buf = Buffer.from(await r.arrayBuffer());
      } catch { return { ok: false, why: 'frame-error' }; }
      if (buf.length < 1000 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
        await sleep(30);
        continue;
      }
      const dim = parseJpegSize(buf);
      if (!dim) { await sleep(30); continue; }
      if (wantW && dim.w !== wantW) { await sleep(35); continue; }
      return { ok: true, buf, width: dim.w, height: dim.h, displayId: exp, origWidth: origW };
    }
    return { ok: false, why: 'frame-invalid' };
  } finally {
    if (changed) {
      try { await fetch(base + `/width?w=${origW}`, { signal: to(600) }); } catch { /* 恢复宽度失败不影响这次已取到的帧 */ }
    }
  }
}

export async function shot(dir, { width = 540, format = 'jpeg', cropPx = 0, region = null } = {}) {
  const s = await start();
  if (!s.ok) return { ok: false, hint: s.hint };

  // ═══ framesrv 快路径（只读内存 JPEG）══════════════════════════════════
  // 仅当无裁剪/无 region、要 JPEG，且 framesrv /status 的 displayId 严格匹配当前屏时才用。
  // 任何失败（端口没登记、ID 不一致、超时、非 JPEG、写盘失败）都返回 null，无缝回退 adb screencap。
  const _tryFramesrvShot = async () => {
    if (format !== 'jpeg' || region || (Number(cropPx) || 0) > 0) return null;
    const fp = Number(state.framesrvPort) || 0;
    if (!fp) return null;
    const wantW = Number(width) || 540;
    const fr = await fetchFramesrvFrame(fp, state.displayId, { width: wantW, timeoutMs: 1000 });
    if (!fr.ok || !fr.buf) return null;
    const { createHash } = await import('node:crypto');
    const { writeFile, unlink } = await import('node:fs/promises');
    const hash = createHash('sha1').update(fr.buf).digest('hex');
    const cacheKey = `${hash}|${width}|${format}|0|-`;
    if (cacheKey === state.lastShotCacheKey && state.lastShotPath
        && state.lastShotPath !== '' && existsSync(state.lastShotPath)) {
      state.lastShotW = state.width; state.lastShotH = state.height;
      state.lastShotImgWidth = fr.width || wantW;
      state.lastShotImgHeight = fr.height || Math.round((fr.width || wantW) * state.height / Math.max(1, state.width));
      state.lastShotRegion = null;
      return {
        ok: true, path: state.lastShotPath, displayId: state.displayId, unchanged: true,
        hash: state.lastShotHash, width: state.width, height: state.height,
        imageWidth: state.lastShotImgWidth, imageHeight: state.lastShotImgHeight,
        croppedBottom: 0, regionUsed: null,
        hint: '画面和上次截图完全一样，复用上次那张',
      };
    }
    const stamp = Date.now();
    const local = shots.makeFramePath({
      dir: dir ? String(dir) : undefined, now: stamp, kind: 'shot', ext: 'jpg',
      displayId: state.displayId, pkg: state.lastPkg,
    });
    try { await writeFile(local, fr.buf); } catch { return null; }
    const imgW = Number(fr.width) || wantW;
    const imgH = Number(fr.height) || Math.round(imgW * state.height / Math.max(1, state.width));
    state.lastShotHash = hash;
    state.lastShotCacheKey = cacheKey;
    state.lastShotRegion = null;
    state.lastShotPath = local;
    state.lastShotImgWidth = imgW;
    state.lastShotImgHeight = imgH;
    state.lastShotW = state.width;
    state.lastShotH = state.height;
    return {
      ok: true, path: local, displayId: state.displayId, unchanged: false, hash,
      width: state.width, height: state.height, imageWidth: imgW, imageHeight: imgH,
      croppedBottom: 0, regionUsed: null,
      hint: `这张图是 ${imgW} 宽，显示逻辑尺寸 ${state.width}x${state.height}。`
        + 'x/y 是设备像素，不是这张图里的像素（图被缩放过）；从图上量的坐标请先除以图宽/图高换成 nx/ny。',
    };
  };
  /* Android 13/MIUI 的 screencap 不接受虚拟屏的 SF id（会返回 0 字节），
   * DisplayManager 隐藏的 mirror createVirtualDisplay 也不存在，导致 ImageReader
   * 取帧不可用。但 scrcpy 的 H.264 视频流是正常的，所以回退到视频流取一帧。 */
  const _tryVideoShot = async () => {
    if (region || (Number(cropPx) || 0) > 0) return null;
    if (!state.videoReader) return null;
    try {
      const fr = await liveShot({ dir: dir ? String(dir) : undefined, width: 0 });
      if (!fr.ok || !fr.path) return null;
      const { readFile } = await import('node:fs/promises');
      const { createHash } = await import('node:crypto');
      const bytes = await readFile(fr.path);
      const hash = createHash('sha1').update(bytes).digest('hex');
      const imgW = Number(fr.width) || state.width || 720;
      const imgH = Number(fr.height) || state.height || 1600;
      state.lastShotHash = hash;
      state.lastShotPath = fr.path;
      state.lastShotCacheKey = `${hash}|video|-|-`;
      state.lastShotRegion = null;
      state.lastShotImgWidth = imgW;
      state.lastShotImgHeight = imgH;
      state.lastShotW = state.width;
      state.lastShotH = state.height;
      return {
        ok: true, path: fr.path, displayId: state.displayId, unchanged: false, hash,
        width: state.width, height: state.height, imageWidth: imgW, imageHeight: imgH,
        croppedBottom: 0, regionUsed: null,
        hint: `本图取自 scrcpy 视频流（${imgW}x${imgH}；显示逻辑尺寸 ${state.width}x${state.height}）。`
          + 'x/y 是设备像素；从图上量的坐标请先除以图宽/图高换成 nx/ny。',
      };
    } catch {
      return null;
    }
  };
  try {
    const fastShot = await _tryFramesrvShot();
    if (fastShot) return fastShot;
  } catch { /* 快路径失败走原 screencap */ }

  // **截图前先刷新 SF id**：转屏会让 SurfaceFlinger 重建虚拟屏并换新 id，
  // 拿旧 id 去 screencap 会报 "Display Id is not valid"（或静默截到别的屏）。
  await refreshSfId();
  if (!state.sfId) {
    const videoShot = await _tryVideoShot();
    if (videoShot) return videoShot;
    return { ok: false, hint: '没拿到这块屏的 SurfaceFlinger id，无法截图。' };
  }

  // 只截一次：以前先用 exec-out 算哈希、再 screencap 存文件，同一帧截了两次，
  // 复杂画面每张多花约 0.5 秒。现在截一次、哈希从本地文件算。
  // 手机端临时图放 /data/local/tmp/dsh-shots（MediaStore 不扫），pull 完 finally 精确删除。
  const stamp = Date.now();
  const local = shots.makeFramePath({
    dir: dir ? String(dir) : undefined, now: stamp, kind: 'shot', ext: 'png',
    displayId: state.displayId, pkg: state.lastPkg,
  });
  let remotePng = '';
  let pull = null;
  try {
    await shell(shots.remoteMkdirCmd());
    remotePng = shots.remotePath(shots.remoteName('vd', 'png'));
    const cap = await shell(`screencap -p -d ${state.sfId} ${remotePng}`);
    if (/Failed|invalid/i.test(cap)) {
      // 可能刚好卡在转屏瞬间：强制重新解析（不沿用旧值）再试一次
      const fresh = await resolveScrcpySfId();
      if (fresh) state.sfId = fresh;
      const cap2 = await shell(`screencap -p -d ${state.sfId} ${remotePng}`);
      if (/Failed|invalid/i.test(cap2)) {
        const videoShot = await _tryVideoShot();
        if (videoShot) return videoShot;
        return {
          ok: false,
          hint: `截图失败：${cap2}\n当前缓存的 SF id=${state.sfId}，重新解析${fresh ? '得到 ' + fresh : '失败（没有 scrcpy 屏，或同时存在多块分不清）'}。`
            + '\n可能虚拟屏已被销毁。可以先 vdisplay_status 确认，再 vdisplay_start 重建。',
        };
      }
    }
    pull = await adb(['pull', remotePng, local], 60000);
  } finally {
    if (remotePng) { try { await shell(`rm -f ${remotePng}`); } catch { /* 尽量清理临时图 */ } }
  }
  if (!pull?.ok) return { ok: false, hint: `拉取失败：${pull?.err || 'adb pull 无结果'}` };

  const { readFile: readBin } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const pngBytes = await readBin(local);
  const hash = createHash('sha1').update(pngBytes).digest('hex');

  // 从 PNG 的 IHDR 读真实像素尺寸（宽高在字节 16..24，大端 32 位）。
  // 为什么必须做：游戏强制横屏后这块屏会变成 1280x720，
  // 如果坐标换算还按 720x1280 算，nx/ny 和 x/y 全都会错。
  try {
    if (pngBytes.length > 24 && pngBytes.readUInt32BE(12) === 0x49484452 /* 'IHDR' */) {
      const w = pngBytes.readUInt32BE(16);
      const h = pngBytes.readUInt32BE(20);
      if (w > 0 && h > 0 && (w !== state.width || h !== state.height)) {
        state.width = w;
        state.height = h;
        state.lastSizeCheckAt = 0; state.lastSizeDisplayId = null;
        state.lastShotHash = null;    // 尺寸变了，旧的去重基准作废
        state.lastShotPath = null;
        state.lastShotImgWidth = 0;   // 旧的图片宽度也作废，否则坐标换算倍率会错
      }
    }
  } catch { /* 读不出来就沿用旧值 */ }
    // **去重必须带上出图参数**：以前只比 hash，导致「画面没变时改了 width 或 crop，
    // 拿回来还是上一张旧图」—— 实测把 540 改成 720、开了 crop 都没反应，极易误判成
    // 裁剪功能坏了。现在 hash + 参数全一致才复用。
    const regionKey = region ? `${region.x},${region.y},${region.w},${region.h}` : "-";
    const cacheKey = `${hash}|${width}|${format}|${Math.round(cropPx)}|${regionKey}`;
    if (cacheKey === state.lastShotCacheKey && state.lastShotPath && state.lastShotPath !== local && existsSync(state.lastShotPath)) {
      try {
        const { unlink } = await import('node:fs/promises');
        await unlink(local);
        // **命中缓存也要返回完整字段。** 之前只回 path/displayId/unchanged，
        // 缺 width/height/imageWidth/imageHeight/regionUsed —— 调用方（比如 vdisplay_text）
        // 拿不到尺寸就退回 720x1280 的默认值，算出来的坐标全偏。
        return {
          ok: true, path: state.lastShotPath, displayId: state.displayId, unchanged: true,
          // **必须带 hash。**
          // 这条是「画面没变，复用上次截图」的快路 —— 而它恰恰是最该命中 OCR 缓存的时候。
          // 原来这里不返回 hash，调用方拿到 undefined → cacheKey=null → 缓存永远不命中
          // → 每次仍然白跑 1.6 秒 OCR（对抗审查 + OCR 专项审查都指出了这个洞）。
          hash: state.lastShotHash,
          width: state.lastShotW || state.width, height: state.lastShotH || state.height,
          imageWidth: state.lastShotImgWidth || state.width,
          imageHeight: state.lastShotImgHeight || state.height,
          croppedBottom: 0,
          regionUsed: state.lastShotRegion || null,
          hint: '画面和上次截图完全一样，复用上次那张',
        };
      } catch { /* 删不掉就继续用新的 */ }
    }

  // 转成 540 宽 JPEG。**必须用本地 proot 的 ffmpeg**：设备上没有 ffmpeg
  // （实测 `adb shell ffmpeg` → inaccessible or not found）。
  let finalPath = local;
  // 记录**实际**产出的图片宽度：转码失败会退回原始 PNG（720 宽），
  // 这时如果还按 540 报，坐标换算的倍率就错了，33% 偏移会重新出现
  // （复核实测：PATH 去掉 ffmpeg 后返回 720 宽 PNG 却声明 imageWidth 540）。
  let finalImgWidth = state.width;
  // region：只看屏幕的某一块，把那一块按 width 交付。
  // **为什么这样比全屏缩放强**：全屏 720 宽交付到 420 是 0.583x（缩了）；
  // 取 360 宽的局部交付到 420，是 1.167x —— 相对全屏有 2 倍线性分辨率，
  // 而 360x796 面积 286K 刚好卡在地板价上，只要 180 token（全屏要 684）。
  // 也就是说：更少的 token，两倍的细节。这就是"看不清就放大"的正确做法。
  const regionFilter = (() => {
    if (!region || !Number.isFinite(region.w) || region.w <= 0) return '';
    const rx = Math.max(0, Math.round(region.x || 0));
    const ry = Math.max(0, Math.round(region.y || 0));
    const rw = Math.round(region.w);
    const rh = Math.round(region.h || 0);
    if (rw < 8 || rh < 8) return '';
    // 越界必须拦下来：ffmpeg 的 crop 默认 exact=0，会给一个超界的框自动平移进图内
    // （比如 720 宽屏上要 x=700,w=360，实际裁 360..720），结果是看着成功、位置全错。
    // 宁可报错让调用方改，也不静默平移。
    if (state.width && state.height) {
      if (rx + rw > state.width || ry + rh > state.height) {
        region.__oob = `region 超出屏幕范围（屏 ${state.width}x${state.height}，要 ${rx},${ry} ${rw}x${rh}）`;
        return '';
      }
    }
    return `crop=${rw}:${rh}:${rx}:${ry},`;
  })();
  // region 和 crop **互斥**：先 region 再切底部会把 region 里靠下的部分切掉，
  // region 高度 ≤ 裁剪量时 ffmpeg 还会直接报错、退回未裁剪整屏（连 region 都白给）。
  // 有 region 时以 region 为准，忽略 crop。
  // region 越界直接拒绝，不要拿一张位置错的图给模型
  if (region && region.__oob) {
    return { ok: false, hint: region.__oob + '。请改成屏内的坐标，或用 nx/ny 归一化。' };
  }

  const pre = region ? regionFilter : (cropPx > 0 ? `crop=iw:ih-${Math.round(cropPx)}:0:0,` : '');
  if (format === 'jpeg') {
    const jpg = local.replace(/\.png$/, '.jpg');
    // 限制宽高比：region 可能是 100x1000 这种极端形状，按宽缩到 540 会变成 540x5400，
    // 既贵到爆又没法看。按长边限制，同时保证短边不小于 240。
    let targetW = Math.max(240, Math.min(1080, Number(width) || 540));
    if (region && Number(region.w) > 0 && Number(region.h) > 0) {
      const aspect = Number(region.h) / Number(region.w);
      const MAX_H = 2400;
      if (targetW * aspect > MAX_H) targetW = Math.max(240, Math.round(MAX_H / aspect));
    }
      // cropPx > 0 时先裁掉底部（浏览器壳），再缩放。实测 720x1592 → 720x1372，
      // 内容一像素不变，token 从 684 降到 594。裁不动就自动忽略。
      const conv = await new Promise((res) => {
        execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', local, '-vf', `${pre}scale=${targetW}:-1:flags=lanczos`, '-q:v', '3', jpg],
          (e) => res(!e));
      });
    if (conv) {
      try {
        const { access } = await import('node:fs/promises');
        await access(jpg);
        finalPath = jpg;
        finalImgWidth = targetW;
      } catch { finalPath = local; finalImgWidth = state.width; }
    } else {
      finalPath = local;
      finalImgWidth = state.width;   // 退回 PNG，宽度就是显示宽度
    }
  }
    // PNG 路径也要支持裁剪，否则行为不一致：OCR 走的就是 png，
    // 不带裁剪会多读地址栏里的网址和按钮文字（实测会混进结果里）。
    // PNG 也要支持 region 和 crop，否则行为不一致（OCR 走的就是 png）。
    if (format !== 'jpeg' && (pre || region)) {
      const png2 = local.replace(/\.png$/, '-view.png');
      // 跟 jpeg 分支保持一致：region 和 crop 互斥（region 优先），不要各写一套
      const filt2 = region
        ? `crop=${Math.round(region.w)}:${Math.round(region.h)}:${Math.max(0, Math.round(region.x || 0))}:${Math.max(0, Math.round(region.y || 0))}`
        : (cropPx > 0 ? `crop=iw:ih-${Math.round(cropPx)}:0:0` : '');
      if (filt2) {
        const ok2 = await new Promise((res) => {
          execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', local, '-vf', filt2, png2],
            (e) => res(!e));
        });
        if (ok2) {
          try {
            const { access } = await import('node:fs/promises');
            await access(png2);
            finalPath = png2;
            // PNG 分支只裁不缩，出图宽就是 region 宽（不是屏宽）。写错会让 input 的 scale 错 2 倍。
            finalImgWidth = (region && Number(region.w) > 0) ? Math.round(region.w) : state.width;
          } catch { /* 用原图 */ }
        }
      }
    }
    state.lastShotHash = hash;
    state.lastShotCacheKey = `${hash}|${width}|${format}|${Math.round(cropPx)}|${regionKey}`;
    // 记下这张图是屏幕的哪一块，input 换算坐标时要用（region 没记会导致点歪）
    state.lastShotRegion = region ? { x: Math.max(0, Math.round(region.x||0)), y: Math.max(0, Math.round(region.y||0)), w: Math.round(region.w), h: Math.round(region.h||0) } : null;
  state.lastShotPath = finalPath;
  state.lastShotImgWidth = finalImgWidth;
  state.lastShotW = state.width;
  state.lastShotH = state.height;
  try {
    // 记录实际出图高度，缓存命中时要原样返回
    const { execFileSync } = await import('node:child_process');
    const out2 = execFileSync('ffprobe', ['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','csv=p=0', finalPath], { timeout: 8000 }).toString().trim();
    const parts = out2.split(',').map(Number);
    if (parts.length === 2 && parts[1] > 0) state.lastShotImgHeight = parts[1];
  } catch { state.lastShotImgHeight = state.height; }
  /* 转换成功产出 jpg/裁剪 png 后，本次的原始 PNG 只是中间产物，删掉避免双份占空间。
   * 缓存命中路径已在上面自己 unlink(local)；finalPath === local 时（转换失败）保留。 */
  if (finalPath !== local) {
    try { const { unlink } = await import('node:fs/promises'); await unlink(local); } catch { /* ignore */ }
  }
  return {
    ok: true, path: finalPath, displayId: state.displayId, unchanged: false,
    hash,   // 必须返回：vdisplay_text 拿它做 OCR 缓存键，不然缓存永远不命中，每次白等 1.6 秒
    // **一定要带尺寸**：之前完全不返回，调用方只能猜坐标系。
    // 注意分清两个尺寸：imageWidth/imageHeight 是**你正在看的这张图**的像素，
    // width/height 是显示的逻辑像素。x/y 是设备像素，不做换算；从图上量的话先换成 nx/ny。
    width: state.width, height: state.height,
    imageWidth: state.lastShotImgWidth || state.width,
    // imageHeight 必须按**实际出图**算：裁剪和 region 都改变了内容区域，
    // 以前直接按整屏比例算，裁剪后返回 1592 而实际只有 1372，谁拿它算坐标就会偏。
    // **分母必须跟 region 一致**：出图高度 = region 高度 × (出图宽 / region 宽)。
    // 之前用 state.width 当分母，region 时算出 464 而实际 929（差 2 倍），
    // 谁拿它算坐标就偏一倍 —— 对抗审查第 S6 条。
    imageHeight: Math.round((() => {
      const outW = state.lastShotImgWidth || state.width;
      const srcW = region && Number(region.w) > 0 ? Number(region.w) : state.width;
      const ratio = srcW > 0 ? outW / srcW : 1;
      let contentH = state.height;
      if (cropPx > 0 && cropPx < state.height) contentH -= cropPx;
      if (region && Number(region.h) > 0) contentH = Number(region.h);
      return contentH * ratio;
    })()),
    // 调用方要拿这两个才能把 nx/ny 算对
    croppedBottom: cropPx > 0 && cropPx < state.height ? cropPx : 0,
    regionUsed: region ? { x: region.x || 0, y: region.y || 0, w: region.w, h: region.h } : null,
    hint: `这张图是 ${state.lastShotImgWidth || state.width} 宽，显示逻辑尺寸 ${state.width}x${state.height}。`
      + 'x/y 是设备像素，不是这张图里的像素（图被缩放过）；从图上量的坐标请先除以图宽/图高换成 nx/ny。',
  };
}

/** 主屏截图（只读，不打扰）。 */
export async function mainShot(dir, { width = 540, format = 'jpeg' } = {}) {
  const stamp = Date.now();
  const local = shots.makeFramePath({
    dir: dir ? String(dir) : undefined, now: stamp, kind: 'main', ext: 'png',
    displayId: 0, pkg: 'main',
  });
  await mkdir(dirname(local), { recursive: true });
  let remote = '';
  let pull = null;
  try {
    await shell(shots.remoteMkdirCmd());
    remote = shots.remotePath(shots.remoteName('main', 'png'));
    await shell(`screencap -p ${remote}`);
    pull = await adb(['pull', remote, local], 60000);
  } finally {
    if (remote) { try { await shell(`rm -f ${remote}`); } catch { /* 尽量清理临时图 */ } }
  }
  if (!pull?.ok) return { ok: false, hint: pull?.err || 'adb pull 无结果' };

  // **参数必须真的生效。** tool-spec 承诺"width 默认 540，省约 44% token""format jpeg 默认"，
  // 但实现一直只回原生 PNG（1.1MP+，token 是承诺的 3-5 倍），长任务里很吃上下文。
  // 这里按跟 vd.shot 一样的规则走一次 ffmpeg。
  let finalPath = local;
  let finalW = 0;
  try {
    const { execFileSync } = await import('node:child_process');
    const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'csv=p=0', local], { timeout: 8000 }).toString().trim();
    const parts = probe.split(',').map(Number);
    const srcW = parts[0] || 0;
    finalW = srcW;
    const targetW = Math.max(240, Math.min(1080, Number(width) || 540));
    const ext = format === 'png' ? 'png' : 'jpg';
    const out = local.replace(/\.png$/, `.${ext}`);
    const vf = `scale=${targetW}:-1:flags=lanczos`;
    const args = ['-y', '-loglevel', 'error', '-i', local, '-vf', vf];
    if (format !== 'png') args.push('-q:v', '4');
    args.push(out);
    execFileSync('ffmpeg', args, { timeout: 20000 });
    finalPath = out;
    finalW = targetW;
  } catch { /* ffmpeg 不可用就回原生 PNG，把真实宽度报出去 */ }
  if (finalPath !== local) {
    try { const { unlink } = await import('node:fs/promises'); await unlink(local); } catch { /* ignore */ }
  }
  return { ok: true, path: finalPath, imageWidth: finalW };
}

/**
 * 主屏（display 0）当前前台是谁。
 *
 * 不能用 `dumpsys activity activities | grep topResumedActivity` —— 那是**全局**的，
 * 虚拟屏上的 Activity 也会算进来，会误判「主屏被抢」。
 * 也不能用固定行数的 `grep -A40`：有虚拟屏时 display 0 那一段会变长，40 行不够（踩过）。
 * 所以整段解析：找到 "Display: mDisplayId=0" 之后，一直读到下一个 "Display:" 为止。
 *
 * 建屏/销毁的瞬间焦点可能是 null，读一次会拿到空。重试四次，仍空就返回 '' 表示"没测到"，
 * 让调用方区分「没变化」和「没测到」，而不是拿空值当变化（踩过：误判后去 monkey 桌面，把用户屏幕切了）。
 */
export async function mainFocus() {
  /* **从 `dumpsys window displays` 里按 display 段找主屏焦点。**
   *
   * 2026-11-26 实测确认的输出格式（三个段依次出现）：
   *   Display: mDisplayId=1038                  ← 新虚拟屏
   *   Display: mDisplayId=1037 (organized)      ← 旧虚拟屏
   *   Display: mDisplayId=0 (organized)         ← 主屏
   *     mCurrentFocus=Window{aabd9d0 u0 tv.danmaku.bili/...StoryVideoActivity}
   *     mFocusedApp=ActivityRecord{...}
   *
   * 两个坑：
   *   ① 段标题带 `(organized)` 后缀，正则要允许它；
   *   ② Android 16 上 mCurrentFocus 可能是 null（转场中），要靠 mFocusedApp 兜底。
   *      只认 mCurrentFocus 会让本函数返回空 → launch() fail-closed → 「投不了 App」。
   */
  for (let i = 0; i < 3; i += 1) {
    const out = await shell('dumpsys window displays 2>/dev/null');
    const lines = String(out || '').split('\n');
    let inside = false;
    let focus = '';
    let app = '';
    for (const line of lines) {
      if (/Display:\s*mDisplayId=/.test(line)) {
        /* 遇到下一个 display 段就收尾 */
        if (inside) break;
        inside = /Display:\s*mDisplayId=0\b/.test(line);
        continue;
      }
      if (!inside) continue;
      if (!focus) {
        const m = line.match(/mCurrentFocus=Window\{[0-9a-f]+ u\d+\s+([\w.]+)\/([\w.$]+)/);
        if (m) focus = `${m[1]}/${m[2]}`;
      }
      if (!app) {
        const fa = line.match(/mFocusedApp=ActivityRecord\{[0-9a-f]+ u\d+\s+([\w.]+)\/([\w.$]+)/);
        if (fa) app = `${fa[1]}/${fa[2]}`;
      }
    }
    if (focus) return focus;
    if (app) return app;
    await sleep(150);
  }
  return '';
}

// **模块加载时恢复上次的屏**，这样新进程不会重复建屏。
try { loadPersistedState(); } catch { /* ignore */ }


/** 从 `pkg/Activity` 里取包名。取不到返回空串。
 *
 * 为什么需要：`mainChanged` 不能比较完整字符串。
 * 用户在刷 B 站，视频播完自动切下一个 Activity，
 * 同包不同 Activity，字符串就变了 —— 但主屏并没有被顶掉。
 * 只有**跨 App** 才是外部 Intent 的迹象。
 */
function _pkgOf(s) {
  const m = String(s || "").match(/^([\w.]+)\//);
  return m ? m[1] : "";
}

/** 主屏包名有没有变（换 App 才算变）。 */
function _pkgChanged(before, after) {
  const a = _pkgOf(before);
  const b = _pkgOf(after);
  return Boolean(a) && Boolean(b) && a !== b;
}
