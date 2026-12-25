#!/usr/bin/env node
/**
 * vdisplay —— 虚拟屏的 CLI 客户端。
 *
 * 它自己不建屏（那会被进程退出带走），只把命令发给常驻的 vdisplayd。
 * 守护进程没在跑就自动拉起来一个。
 *
 * 这样任何 agent 都能用：Claude Code、opencode、Codex、Cursor，只要能跑 bash：
 *
 *   vdisplay start
 *   vdisplay launch com.tencent.mm
 *   vdisplay shot --out /tmp/wx.jpg
 *   vdisplay input tap --nx 0.5 --ny 0.9
 *   vdisplay stop
 *
 * 加 --json 输出机器可读的完整结果。
 */

import { readFile, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isReadOnlyTool, resolveToolImpl } from '../src/tool-meta.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const STATE_DIR = join(DSH_HOME, 'plugin-screen');
const STATE_FILE = join(STATE_DIR, 'cli-daemon.json');
const DAEMON_LOCK = join(STATE_DIR, 'vdisplayd.lock');
const WATCHDOG_LOCK = join(STATE_DIR, 'watchdog.lock');
const DAEMON = join(HERE, 'vdisplayd.mjs');
const LOCAL_READONLY_TOOLS = new Set(['screen_modes']);
const BOOLEAN_FLAGS = new Set(['json', 'fresh', 'forceStopApps', 'no-overlay', 'systemDecorations', 'help']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 把 --key value / --flag / 位置参数解析开。 */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (BOOLEAN_FLAGS.has(key)) { flags[key] = true; continue; }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function readDaemon() {
  try {
    const j = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    return Number(j?.port) > 0 ? j : null;
  } catch { return null; }
}

async function ping(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

async function readPidFile(path) {
  try {
    const n = Number(String(await readFile(path, 'utf8')).trim());
    return Number.isInteger(n) && n > 1 ? n : 0;
  } catch { return 0; }
}

async function procCmdline(pid) {
  try {
    const buf = await readFile(`/proc/${pid}/cmdline`);
    return buf.toString('utf8').replace(/\0/g, ' ');
  } catch { return ''; }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForExit(pid, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await sleep(50);
  }
  return !isAlive(pid);
}

async function stopProcess(pid, marker, label) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return { ok: false, reason: `状态文件里的 pid 不合法（${pid}），拒绝执行 kill。` };
  const cmd = await procCmdline(n);
  if (!cmd.includes(marker)) return { ok: false, reason: `pid ${n} 不是 ${label}（命令行不匹配），不发信号。` };
  try { process.kill(n, 'SIGTERM'); } catch { return { ok: false, reason: `${label}（pid ${n}）已经退出。` }; }
  return { ok: true, pid: n };
}

async function ensureDaemon() {
  const st = await readDaemon();
  if (st && await ping(st.port)) return st;

  /* **daemon 的输出必须落到文件，不能 stdio:'ignore'。**
   *
   * 2026-11-23 稳定性审查抓到：这里原来是 stdio:'ignore'，
   * 而 vdisplayd.mjs 里有 13 处 console.error —— 全部写进 /dev/null。
   * 结果：用户报「画面乱跳」时一条日志都查不到，只能靠猜。
   * 2026-11-22 那条「catch 不许空吞、必须打日志」的修复，在 daemon 形态下等于没做。
   */
  let daemonLogPath = null;
  let stdioOut = 'ignore';
  try {
    const { mkdirSync, openSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { homedir } = await import('node:os');
    const dir = join(DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen');
    mkdirSync(dir, { recursive: true });
    daemonLogPath = join(dir, 'vdisplayd.log');
    stdioOut = openSync(daemonLogPath, 'a');
  } catch { /* 建不了就退回 ignore */ }
  const child = spawn(process.execPath, [DAEMON], {
    detached: true,
    stdio: ['ignore', stdioOut, stdioOut],
    env: { ...process.env, DSH_HOME },
  });
  if (daemonLogPath) {
    try { console.error('[vdisplay] daemon 日志: ' + daemonLogPath); } catch { /* ignore */ }
  }
  child.unref();

  /* **同时拉起看门狗**（2026-12-02 加）。
   *
   * daemon 有三条会死的路（空闲退出 / OOM / 崩溃），
   * 而 proot 里没有 systemd、没有开机自启 —— 死了就没人管。
   *
   * 看门狗每 45 秒 ping 一次 /health，连续 3 次不通才重启，
   * 并且会先确认原进程真的死了（`kill -0`）才动手，
   * 避免「daemon 忙的时候被误判成死」而拉起双实例。
   *
   * 用 `--detach` 让它自己脱离，不占调用方的生命周期。
   */
  try {
    const WATCHDOG = new URL('./watchdog.mjs', import.meta.url).pathname;
    const wd = spawn(process.execPath, [WATCHDOG], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, DSH_HOME },
    });
    wd.unref();
    console.error('[vdisplay] 看门狗已启动（pid ' + wd.pid + '）');
  } catch (e) {
    console.error('[vdisplay] 看门狗启动失败（不影响 daemon）: ' + (e?.message || e));
  }

  for (let i = 0; i < 40; i += 1) {
    await sleep(250);
    const s = await readDaemon();
    if (s && await ping(s.port)) return s;
  }
  throw new Error('守护进程拉不起来。手动跑一下 vdisplayd.mjs 看报什么错。');
}

/**
 * **只读命令不拉 daemon。**
 *
 * 2026-11-23 审查抓到：`call()` 一进来就 `ensureDaemon()`，**包括 status**。
 * 而 daemon 启动时会 `loadPersistedState()` **接管插件那块屏** ——
 * 于是用户/AI 随手跑一句 `vdisplay status` 查状态，
 * 就会凭空多一个 daemon 进程跟插件抢同一块屏：
 * 它自己的 tick 会判内容/判推流/自动重建，和插件进程互不设防。
 *
 * 现在：只读命令先看有没有活着的 daemon，有就用；没有就直接本地查，不起进程。
 */
/* **这里只决定「没有 daemon 时要不要自动拉起」**，不是操作权租约的分类
 *（租约由 daemon 的 tool-meta.READ_ONLY_TOOLS 判定）。
 * status 可以本地查；shot/text 以及刚移出纯读集合的 OCR/CV 工具仍然需要已有 daemon，
 * 没有就报错，避免为了读一眼现场去起一个可能抢屏的 daemon。 */
const READONLY_ACTIONS = new Set(['status', 'mainShot']);
const NO_AUTOSTART_ACTIONS = new Set(['status', 'shot', 'mainShot', 'text']);
const NO_AUTOSTART_TOOLS = new Set([
  'vdisplay_text',
  'vdisplay_find',
  'vdisplay_find_image',
  'vdisplay_find_color',
  'vdisplay_fingerprint',
  'vdisplay_diff',
  'vdisplay_probe',
  'vdisplay_probe_secure',
  'vdisplay_choose_method',
  'vdisplay_wait_for',
]);

async function callToolLocal(toolName, toolArgs, clientId) {
  const fnName = resolveToolImpl(toolName);
  if (!fnName) return { ok: false, hint: `不认识的工具「${toolName}」` };
  try {
    const T = await import('../src/tools.js');
    const fn = T[fnName];
    if (typeof fn !== 'function') return { ok: false, hint: `工具「${toolName}」没有可执行实现（找不到 ${fnName}）` };
    return await fn({ ...(toolArgs && typeof toolArgs === 'object' ? toolArgs : {}), __clientId: clientId });
  } catch (e) {
    return { ok: false, hint: '执行失败：' + String(e?.message || e).slice(0, 200) };
  }
}

async function call(action, args = {}, clientId = 'cli') {
  const isToolCall = action === 'runTool';
  const toolName = String(args?.tool || '');
  const isReadonly = isToolCall ? isReadOnlyTool(toolName) : READONLY_ACTIONS.has(action);
  const noAutoStart = isReadonly || (isToolCall ? NO_AUTOSTART_TOOLS.has(toolName) : NO_AUTOSTART_ACTIONS.has(action));
  let st = null;
  if (noAutoStart) {
    try {
      const saved = await readDaemon();
      if (saved) {
        if (await ping(saved.port)) st = saved;
        else {
          const pid = Number(saved.pid) || 0;
          let aliveDaemon = false;
          if (pid > 1) {
            const cmd = await procCmdline(pid);
            aliveDaemon = isAlive(pid) && cmd.includes('vdisplayd.mjs');
          }
          if (aliveDaemon) {
            return { ok: false, hint: `守护进程（pid ${saved.pid}）存在但 1.5 秒内无响应；稍后重试，或先 vdisplay daemon stop。` };
          }
        }
      }
    } catch { /* ignore */ }
    if (!st) {
      if (isToolCall && !LOCAL_READONLY_TOOLS.has(toolName)) {
        return { ok: false, hint: `工具「${toolName}」需要运行中的 daemon；当前没有 daemon。为避免抢占其它宿主的屏，这类工具不会自动拉起 daemon。` };
      }
      try {
        if (isToolCall) return await callToolLocal(args?.tool, args?.args || {}, clientId);
        if (action === 'status') {
          const vd = await import('../src/vd.js');
          return await vd.status();
        }
        if (action === 'mainShot') {
          const vd = await import('../src/vd.js');
          return await vd.mainShot(args?.dir);
        }
        if (action === 'shot' || action === 'text') {
          return { ok: false, hint: `命令「${action}」需要运行中的 daemon；当前没有 daemon。为避免抢占其它宿主的屏，不会自动拉起 daemon。` };
        }
      } catch (e) {
        return { ok: false, hint: '本地查询失败：' + String(e?.message || e).slice(0, 120) };
      }
      return { ok: false, hint: '本地查询没有实现。' };
    }
  } else {
    st = await ensureDaemon();
  }
  if (!st) return { ok: false, hint: '没有活着的 daemon，且这条命令需要它。先跑一次会写状态的命令。' };

  const r = await fetch(`http://127.0.0.1:${st.port}/cmd`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-client-id': String(clientId || 'cli').slice(0, 24),
    },
    body: JSON.stringify({ action, args }),
    signal: AbortSignal.timeout(180_000),
  }).catch((e) => { throw new Error(`连不上守护进程：${e.message}`); });

  const j = await r.json().catch(() => ({ ok: false, error: '守护进程返回的不是 JSON' }));
  if (!j.ok) throw new Error(j.error || '命令失败');
  const out = j.result;
  if (isToolCall) {
    if (out && out.ok === true && Object.prototype.hasOwnProperty.call(out, 'result')) return out.result;
    if (out && typeof out.hint === 'string' && !Object.prototype.hasOwnProperty.call(out, 'text')) {
      return { ok: false, hint: out.hint };
    }
  }
  return out;
}

const USAGE = `vdisplay —— 操作一块用户看不见的虚拟屏

用法：
  vdisplay start [--width 720] [--height 1280] [--dpi 320]
                 [--orientation landscape|portrait] [--hwc auto|on|off]
                 [--no-overlay] 不创建悬浮窗（只建屏）
  vdisplay stop [--forceStopApps]
  vdisplay status
  vdisplay launch <包名> [Activity]
  vdisplay shot [--out 路径] [--width 540] [--format jpeg|png]
                 [--rx 0 --ry 1200 --rw 720 --rh 392] 只看一块并放大
  vdisplay doctor [--json]      上手体检（只读，不启动 daemon，不修改设备）
  vdisplay text [--minconf 0.45] [--maxlines 80] [--fresh]
                读屏文字（OCR），带 nx/ny 坐标，0 图片 token
  vdisplay main-shot [--out 路径]
  vdisplay input tap   --x 100 --y 200     （或 --nx 0.5 --ny 0.5 归一化）
  vdisplay input swipe --x1 100 --y1 200 --x2 300 --y2 400 [--ms 400]
  vdisplay input text  --text "要输入的字"
  vdisplay input key   --key KEYCODE_BACK
  vdisplay input paste [--text "要粘的内容"]
  vdisplay input ...   [--intent read|write|pay|login|face]   操作意图（默认 write；只读操作传 read）
  vdisplay tool <工具名> ['<参数 JSON>']   调用完整工具集（--args '<json>' 亦可）
  vdisplay daemon stop

通用参数：
  --json    输出完整 JSON，而不是给人看的文本
  --client-id ID  操作权身份（也可用环境变量 VDISPLAY_CLIENT_ID，默认 cli）

第一次写操作会自动拉起守护进程；无 daemon 时 status 本地查状态，shot/text/vdisplay_ui 等需要屏状态的操作会明确报错，不会自动拉起 daemon。
daemon 在 60 分钟无命令且没有虚拟屏时自己退出；daemon stop 会同时停掉 watchdog。
`;

function human(action, r) {
  if (!r || typeof r !== 'object') return String(r ?? '');
  const lines = [];

  switch (action) {
    case 'start':
      // daemon 的 start 现在直接转发 T.start()，返回 {text}：整段播报 + 自检都在里面。
      // 老格式（displayId/sfId/canHost 字段）保留兜底，万一哪条路还没统一。
      if (typeof r?.text === 'string' && r.text) return r.text;
      if (r.ok === false) return `建屏失败：${r.hint || '未知原因'}`;
      lines.push(`虚拟屏已就绪：displayId=${r.displayId}`);
      lines.push(`SurfaceFlinger id: ${r.sfId || '(未取到)'}`);
      lines.push(`能托管 App：${r.canHost ? '是' : '否'}`);
      lines.push(`硬件合成（HWC）：${r.hwc ? '已开启' : '未开启'}`);
      if (r.stream) {
        lines.push(r.stream.ok ? '推流：已开启 ✅ 悬浮窗已浮起' : `推流：没起来 ⚠️ ${r.stream.detail || ''}`);
      }
      return lines.join('\n');

    case 'launch':
      if (!r.displayId) return `投屏失败：${r.hint || '未知原因'}`;
      lines.push(`已投到虚拟屏 display=${r.displayId}`);
      if (r.landedOnVd !== undefined) lines.push(`落在虚拟屏上：${r.landedOnVd ? '是' : '否'}`);
      if (r.hint) lines.push(r.hint);
      return lines.join('\n');

    case 'text': {
      if (r.ok === false) return `识别失败：${r.hint || '未知原因'}`;
      const pl = [`识别到 ${r.count} 行（${r.cached ? '缓存命中 0ms' : (r.elapsedMs + 'ms')}）`];
      const W = r.imageWidth || 720; const H = r.imageHeight || 1600;
      for (const ln of (r.lines || [])) {
        const nx = ((ln.x + ln.w / 2) / W).toFixed(3);
        const ny = ((ln.y + ln.h / 2) / H).toFixed(3);
        pl.push(`  [${String(ln.conf).padEnd(4)}] ${ln.text}  nx=${nx} ny=${ny}`);
      }
      return pl.join('\n');
    }
    case 'shot':
    case 'mainShot':
      if (r.ok === false || !r.path) return `截图失败：${r.hint || r.error || '未知原因'}`;
      return `截图：${r.path}${r.width ? `（${r.width}px）` : ''}`
        + (r.copyError ? `\n⚠️ ${r.copyError}` : '');

    case 'status':
      if (!r.running) return '虚拟屏没有在运行。';
      lines.push(`虚拟屏在运行：displayId=${r.displayId}`);
      if (r.focusedApp) lines.push(`上面跑着：${r.focusedApp}`);
      if (r.mainFocus) lines.push(`主屏焦点：${r.mainFocus}`);
      if (r.overlay) {
        const o = r.overlay;
        const modeText = o.mode === 'headless' ? '无窗口模式（headless）' : '有窗口模式';
        let winText = '无推流端口';
        if (o.port) {
          if (!o.window || !o.window.exists) winText = '窗口不存在';
          else if (o.window.shown === false) winText = '窗口存在但 Surface: shown=false（被隐藏）';
          else if (o.window.shown === true) winText = '窗口存在且 Surface: shown=true';
          else winText = '窗口存在，shown 未知';
        }
        lines.push(`悬浮窗：${modeText}；${winText}${o.port ? '（port=' + o.port + '）' : ''}`);
      }
      return lines.join('\n');

    case 'stop':
      lines.push('虚拟屏已销毁。');
      if (r.stillRunning?.length) lines.push(`仍在后台运行：${r.stillRunning.join('、')}`);
      return lines.join('\n');

    case 'input':
      if (r.ok === false && !r.text) return `输入失败：${r.hint || r.reason || '未知原因'}`;
      if (typeof r.text === 'string' && r.text) return r.text;
      if (r.blocked === true) return `已拦截：${r.hint || r.reason || '风控规则'}`;
      return r.hint || '已执行';

    case 'runTool':
      if (typeof r.text === 'string' && r.text) return r.text;
      if (r.ok === false) return `工具执行失败：${r.hint || r.error || '未知原因'}`;
      if (typeof r.hint === 'string') return `工具执行失败：${r.hint}`;
      return JSON.stringify(r, null, 2);

    default:
      return JSON.stringify(r, null, 2);
  }
}

function isFailureResult(action, r) {
  if (!r || typeof r !== 'object') return false;
  if (r.ok === false || r.blocked === true) return true;
  if (action === 'start') {
    if (r.displayId != null) return false;
    if (typeof r.hint === 'string') return true;
    return typeof r.text === 'string' && r.text.includes('建屏失败');
  }
  if (action === 'launch') return r.displayId == null;
  if (action === 'shot' || action === 'mainShot') return !r.path;
  if (action === 'runTool') return typeof r.hint === 'string' && typeof r.text !== 'string';
  return false;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const wantJson = flags.json === true;

  let cmd = positional[0];
  let sub = positional[1];

  if (!cmd || cmd === 'help' || cmd === '--help') {
    process.stdout.write(USAGE);
    return;
  }

  if (cmd === 'daemon') {
    if (sub === 'stop') {
      const wdState = await readJsonFile(WATCHDOG_LOCK);
      const wdPid = Number(wdState?.pid) || 0;
      let stoppedWd = false;
      if (wdPid > 1) {
        if (isAlive(wdPid)) {
          const r = await stopProcess(wdPid, 'watchdog.mjs', '看门狗');
          if (r.ok) {
            let exited = await waitForExit(wdPid, 1500);
            if (!exited) {
              const cmdline = await procCmdline(wdPid);
              if (cmdline.includes('watchdog.mjs')) { try { process.kill(wdPid, 'SIGKILL'); } catch { /* ignore */ } }
              exited = await waitForExit(wdPid, 500);
            }
            if (!isAlive(wdPid)) stoppedWd = true;
          } else {
            console.error(r.reason);
          }
        }
        if (!isAlive(wdPid)) {
          try { if (Number((await readJsonFile(WATCHDOG_LOCK))?.pid) === wdPid) await unlink(WATCHDOG_LOCK); } catch { /* ignore */ }
        }
      }
      const stateObj = await readJsonFile(STATE_FILE);
      const statePid = Number(stateObj?.pid) || 0;
      const lockPid = await readPidFile(DAEMON_LOCK);
      const daemonCandidates = [...new Set([statePid, lockPid].filter((p) => p > 1))];
      let daemonPid = 0;
      let signaledDaemon = false;
      let exitedDaemon = false;
      for (const pid of daemonCandidates) {
        if (!isAlive(pid)) continue;
        const cmdline = await procCmdline(pid);
        if (!cmdline.includes('vdisplayd.mjs')) continue;
        daemonPid = pid;
        const r = await stopProcess(pid, 'vdisplayd.mjs', '守护进程');
        if (!r.ok) {
          console.error(r.reason);
          continue;
        }
        signaledDaemon = true;
        exitedDaemon = await waitForExit(pid, 5000);
        if (!exitedDaemon) console.error(`守护进程（pid ${pid}）仍在退出中。`);
        break;
      }
      if (exitedDaemon && daemonPid > 1) {
        try { if (await readPidFile(DAEMON_LOCK) === daemonPid) await unlink(DAEMON_LOCK); } catch { /* ignore */ }
      }
      if (!stoppedWd && !signaledDaemon) {
        console.error('守护进程没在跑。');
        process.exit(1);
      }
      if (stoppedWd) console.log(`已让看门狗（pid ${wdPid}）退出。`);
      if (exitedDaemon) console.log(`已让守护进程（pid ${daemonPid}）退出。`);
      if (signaledDaemon && !exitedDaemon) process.exitCode = 1;
      return;
    }
    const st = await readDaemon();
    const alive = st ? await ping(st.port) : false;
    console.log(alive ? `守护进程在跑：pid ${st.pid}，端口 ${st.port}` : '守护进程没在跑。');
    return;
  }

  if (cmd === 'doctor') {
    const { runDoctor, renderDoctor } = await import('../src/doctor.js');
    const report = await runDoctor({ env: process.env });
    if (wantJson) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(`${renderDoctor(report)}\n`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  let action = cmd;
  let args = {};

  // 数字参数必须校验。以前 `Number(true)` = 1、`Number('abc')` = NaN，
  // 用户漏写一个值就会静默点错坐标或按默认尺寸建屏，没有任何提示。
  const num = (k) => {
    const v = flags[k];
    if (v === undefined) return undefined;
    if (v === true) { console.error(`参数 --${k} 缺少值。`); process.exit(1); }
    const n = Number(v);
    if (!Number.isFinite(n)) { console.error(`参数 --${k} 不是合法数字：「${v}」。`); process.exit(1); }
    return n;
  };
  const str = (k) => (flags[k] === undefined || flags[k] === true ? undefined : String(flags[k]));
  const clientId = (() => {
    const v = flags['client-id'] !== undefined ? flags['client-id'] : process.env.VDISPLAY_CLIENT_ID;
    if (v === true) { console.error('参数 --client-id 缺少值。'); process.exit(1); }
    return String(v || 'cli').trim().slice(0, 24) || 'cli';
  })();

  if (cmd === 'start') {
    args = {
      width: num('width'), height: num('height'), dpi: num('dpi'),
      orientation: str('orientation'), hwc: str('hwc'),
      systemDecorations: flags.systemDecorations === true,
      overlay: flags['no-overlay'] === true ? false : undefined,
    };
  } else if (cmd === 'stop') {
    args = { forceStopApps: flags.forceStopApps === true };
  } else if (cmd === 'launch') {
    if (!sub) { console.error('需要包名：vdisplay launch <pkg> [activity]'); process.exit(1); }
    args = { pkg: sub, activity: positional[2] };
  } else if (cmd === 'shot' || cmd === 'main-shot') {
    action = cmd === 'shot' ? 'shot' : 'mainShot';
    // region 用四个 flag 给：--rx --ry --rw --rh，四个都有才算有效局部
    const rx = num('rx'); const ry = num('ry'); const rw = num('rw'); const rh = num('rh');
    const region = (rx !== undefined && ry !== undefined && rw !== undefined && rh !== undefined)
      ? { x: rx, y: ry, w: rw, h: rh } : undefined;
    args = {
      out: str('out'), dir: str('out') ? dirname(str('out')) : undefined,
      width: num('width'), format: str('format'),
      frames: num('frames'),        // >1 走九格连拍
      intervalMs: num('interval'),  // 采样上限间隔
      region,
    };
  } else if (cmd === 'text') {
    // 读屏文字（OCR）。CLI 以前没这个命令，导致插件有、命令行没有。
    action = 'text';
    args = { minConf: num('minconf'), maxLines: num('maxlines'), fresh: flags.fresh === true };
  } else if (cmd === 'input') {
    if (!sub) { console.error('需要输入类型：tap / swipe / hold / text / key / paste'); process.exit(1); }
    action = 'input';
    args = {
      kind: sub,
      x: num('x'), y: num('y'), nx: num('nx'), ny: num('ny'),
      x1: num('x1'), y1: num('y1'), x2: num('x2'), y2: num('y2'),
      ms: num('ms'), text: str('text'), key: str('key'), intent: str('intent'),
    };
  } else if (cmd === 'tool') {
    const toolName = sub;
    if (!toolName) { console.error('需要工具名：vdisplay tool <工具名> [参数 JSON]'); process.exit(1); }
    if (!resolveToolImpl(toolName)) { console.error(`不认识的工具「${toolName}」。`); process.exit(1); }
    let rawArgs;
    if (flags.args !== undefined) {
      if (flags.args === true) { console.error('--args 缺少 JSON 值。'); process.exit(1); }
      if (positional.length > 2) { console.error('参数 JSON 只能通过位置参数或 --args 传一次。'); process.exit(1); }
      rawArgs = flags.args;
    } else if (positional.length > 2) {
      rawArgs = positional.slice(2).join(' ');
    }
    let toolArgs = {};
    if (rawArgs !== undefined) {
      try {
        toolArgs = JSON.parse(String(rawArgs));
      } catch (e) {
        console.error(`工具参数不是合法 JSON：${String(e?.message || e).slice(0, 120)}`);
        process.exit(1);
      }
      if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        console.error('工具参数必须是 JSON 对象。');
        process.exit(1);
      }
    }
    action = 'runTool';
    args = { tool: toolName, args: toolArgs };
  } else if (cmd === 'status') {
    action = 'status';
  } else {
    console.error(`不认识的命令「${cmd}」。跑 vdisplay help 看用法。`);
    process.exit(1);
  }

  // 截图输出路径：--out 指定的文件名要精确，不能只给目录
  if ((action === 'shot' || action === 'mainShot') && str('out')) {
    args.wantPath = str('out');
  }

  const result = await call(action, args, clientId);

  if (wantJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (isFailureResult(action, result)) process.exitCode = 1;
    return;
  }

  // shot 支持精确输出路径：守护进程按 dir 存，这里再搬一次
  if ((action === 'shot' || action === 'mainShot') && str('out') && result?.path) {
    const { copyFile } = await import('node:fs/promises');
    try {
      await copyFile(result.path, str('out'));
      result.path = str('out');
    } catch (e) {
      // 以前这里静默吞掉，用户会去 --out 找文件却找不到。必须说出来。
      result.copyError = `拷贝到 ${str('out')} 失败：${e.message}（截图实际在 ${result.path}）`;
    }
  }

  process.stdout.write(`${human(action, result)}\n`);
  if (isFailureResult(action, result)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`出错了：${e?.message || e}`);
  process.exit(1);
});
