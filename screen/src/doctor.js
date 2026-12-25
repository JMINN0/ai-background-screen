/**
 * doctor.js — 只读上手体检。
 *
 * 只读文件和执行只读命令：不启动 daemon/DisplayHost/framesrv，不安装/删除任何东西，
 * 不写 /sdcard，不修改设置。任何失败都转成清单（✅/⚠️/❌）+ 修复命令，不抛异常崩溃。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAdbTarget } from './target.js';

const run = promisify(execFile);
const DEFAULT_ASSETS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const ASSET_FILES = [
  ['displayhost.dex', 'DisplayHost 编码器（displayhost.dex）'],
  ['framesrv.dex', '取帧服务（framesrv.dex）'],
  ['scrcpy-server.jar', 'scrcpy 控制通道（scrcpy-server.jar）'],
  ['overlay/ai-overlay.apk', '悬浮窗 APK（overlay/ai-overlay.apk）'],
  ['risk.json', '风控参考表（risk.json）'],
];

async function exec(bin, args, { env, timeout = 6000 } = {}) {
  try {
    const r = await run(bin, args, { env, timeout, maxBuffer: 2 * 1024 * 1024 });
    return { ok: true, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), code: 0 };
  } catch (e) {
    return {
      ok: false,
      enoent: e?.code === 'ENOENT',
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' && e.stderr ? e.stderr : String(e?.message || e),
      code: typeof e?.code === 'number' ? e.code : -1,
    };
  }
}

function nodeOk(version) {
  const m = String(version || '').match(/(\d+)\.(\d+)/);
  if (!m) return false;
  const maj = Number(m[1]), min = Number(m[2]);
  return maj >= 24 || (maj === 22 && min >= 19);
}

/**
 * 执行完整只读体检。
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.assetsDir]
 * @param {string} [opts.nodeVersion]
 */
export async function runDoctor(opts = {}) {
  const env = opts.env || process.env;
  const assetsDir = opts.assetsDir || DEFAULT_ASSETS_DIR;
  const nodeVersion = opts.nodeVersion || process.versions.node;
  const checks = [];
  const add = (id, name, status, detail, fix = '') => {
    checks.push({ id, name, status, detail: String(detail || ''), ...(fix ? { fix: String(fix) } : {}) });
  };

  // 1. Node
  const nOk = nodeOk(nodeVersion);
  add('node', 'Node.js 版本', nOk ? 'ok' : 'fail', `当前 v${nodeVersion}（需要 ≥22.19 或 ≥24）`,
    nOk ? '' : '升级 Node.js 到 22.19+ 或 24+');

  // 2. 目标与 adb
  const { target, source } = await resolveAdbTarget(env);
  const adbBin = env.ADB_BIN || 'adb';
  const adbVer = await exec(adbBin, ['version'], { env, timeout: 4000 });
  const stateRes = await exec(adbBin, ['-s', target, 'get-state'], { env, timeout: 5000 });
  const adbState = String(stateRes.stdout || '').trim();
  const deviceOnline = adbVer.ok && stateRes.ok && adbState === 'device';
  const adbDetail = !adbVer.ok
    ? (adbVer.enoent ? `找不到 adb 命令（${adbBin}）` : `adb 执行失败：${String(adbVer.stderr || adbVer.stdout).trim().slice(0, 80)}`)
    : `target=${target}（来自 ${source}），状态=${adbState || '未知'}`;
  add('adb', 'adb 与目标设备在线', deviceOnline ? 'ok' : 'fail', adbDetail,
    deviceOnline ? '' : `确认 adb 可用并连接 ${target}（USB 调试或无线调试），再运行：DSH_ADB_TARGET=${target} node screen/bin/vdisplay.mjs doctor`);

  // 设备相关检查（离线时明确标未检查，不超时乱跑）
  const devState = { online: deviceOnline };
  const adbShell = async (cmd, timeout = 6000) => {
    if (!deviceOnline) return { ok: false, offline: true, stdout: '', stderr: 'device offline' };
    return exec(adbBin, ['-s', target, 'shell', cmd], { env, timeout });
  };

  // 3. Android SDK
  if (!devState.online) add('sdk', 'Android SDK', 'fail', '设备未在线，无法读取 ro.build.version.sdk', `先让 adb -s ${target} get-state 返回 device`);
  else {
    const r = await adbShell('getprop ro.build.version.sdk');
    const sdk = Number(String(r.stdout || '').trim());
    add('sdk', 'Android SDK', sdk >= 31 ? 'ok' : 'fail',
      sdk ? `SDK ${sdk}（需要 ≥31 / Android 12+）` : `读不到 SDK（${String(r.stderr || '').trim().slice(0, 80) || '空输出'}）`,
      sdk >= 31 ? '' : '需要 Android 12（SDK 31）及以上设备');
  }

  // 4. ADD_TRUSTED_DISPLAY
  if (!devState.online) add('trusted_display', 'ADD_TRUSTED_DISPLAY 权限', 'fail', '设备未在线，无法检查 com.android.shell 权限', `先连接 ${target}`);
  else {
    const r = await adbShell('dumpsys package com.android.shell 2>/dev/null | grep -c "ADD_TRUSTED_DISPLAY: granted=true"');
    const n = Number(String(r.stdout || '').trim());
    add('trusted_display', 'ADD_TRUSTED_DISPLAY 权限', n > 0 ? 'ok' : 'fail',
      n > 0 ? 'com.android.shell 已授予 ADD_TRUSTED_DISPLAY' : '未检测到 com.android.shell 的 ADD_TRUSTED_DISPLAY: granted=true',
      n > 0 ? '' : '该机型/系统未授予 shell 创建私有虚拟屏的权限，私有虚拟屏无法工作');
  }

  // 5. 外部依赖
  const depChecks = [
    ['ffmpeg', ['-version'], /ffmpeg/i, '连拍/拼图与截图转码降级（vdisplay_burst / vdisplay_shot JPEG 会受影响）', '安装 ffmpeg（apt-get install -y ffmpeg）'],
    ['ffprobe', ['-version'], /ffprobe/i, '连拍帧数探测降级（vdisplay_burst 变慢或失败）', '安装 ffmpeg（含 ffprobe；apt-get install -y ffmpeg）'],
    ['convert', ['-version'], /ImageMagick/i, '冷启首帧内容轮询退化为盲等；不影响 selfCheck 真实检查', '安装 ImageMagick（apt-get install -y imagemagick）'],
  ];
  for (const [id, args, re, degrade, fix] of depChecks) {
    const r = await exec(id, args, { env, timeout: 5000 });
    const text = `${r.stdout}\n${r.stderr}`;
    const ok = r.ok && re.test(text);
    const first = String(r.stdout || r.stderr || '').split('\n')[0].trim().slice(0, 100);
    add(id, `外部依赖 ${id}`, ok ? 'ok' : 'warn',
      ok ? first || '可用' : `未检测到可用的 ${id}${r.enoent ? '（命令不存在）' : ''} → ${degrade}`,
      ok ? '' : fix);
  }
  const pyVer = await exec('python3', ['--version'], { env, timeout: 5000 });
  const pyOk = pyVer.ok;
  add('python3', '外部依赖 python3', pyOk ? 'ok' : 'warn',
    pyOk ? `${String(pyVer.stdout || pyVer.stderr || '').trim().slice(0, 80) || 'python3 可用'}` : '未检测到 python3 → OCR（vdisplay_text）与部分自检降级',
    pyOk ? '' : '安装 Python 3（apt-get install -y python3）');
  let ocrOk = false; let ocrDetail = 'python3 不可用，无法检查 OCR 模块 → vdisplay_text 不可用';
  if (pyOk) {
    const mod = await exec('python3', ['-c', "import importlib.util; print('yes' if importlib.util.find_spec('rapidocr_onnxruntime') else 'no')"], { env, timeout: 8000 });
    ocrOk = mod.ok && String(mod.stdout || '').trim() === 'yes';
    ocrDetail = ocrOk ? 'rapidocr_onnxruntime 已安装' : '未安装 rapidocr_onnxruntime → OCR（vdisplay_text / tap_text）不可用';
  }
  add('ocr', 'OCR 模块 rapidocr_onnxruntime', ocrOk ? 'ok' : 'warn', ocrDetail,
    ocrOk ? '' : 'pip install rapidocr-onnxruntime'); 

  // 6. 随包资源
  for (const [rel, label] of ASSET_FILES) {
    const p = join(assetsDir, rel);
    try {
      const st = statSync(p);
      add('asset:' + rel, `随包资源 ${label}`, st.isFile() && st.size > 0 ? 'ok' : 'fail',
        st.isFile() ? `${rel}：${st.size} 字节` : `${rel} 不是文件`,
        st.isFile() && st.size > 0 ? '' : `重新安装/构建插件，确保 screen/assets/${rel} 存在且非空`);
    } catch {
      add('asset:' + rel, `随包资源 ${label}`, 'fail', `缺少 ${rel}（路径：${p}）`,
        `重新安装完整插件包，或重新构建生成 screen/assets/${rel}`);
    }
  }

  // 7. 设备端悬浮窗 App
  if (!deviceOnline) add('overlay_pkg', '设备端悬浮窗 App（com.dsh.overlay）', 'warn', '设备未在线，无法检查安装状态', `先连接 ${target} 后重试 doctor`);
  else {
    const r = await adbShell("dumpsys package com.dsh.overlay 2>/dev/null | grep -E 'versionName|versionCode|lastUpdateTime' | head -5");
    const txt = String(r.stdout || '');
    if (/versionCode|versionName/.test(txt)) {
      const vn = (txt.match(/versionName=([^\s]+)/) || [])[1] || '?';
      const vc = (txt.match(/versionCode=([^\s]+)/) || [])[1] || '?';
      const lu = (txt.match(/lastUpdateTime=([^\n]+)/) || [])[1] || '';
      add('overlay_pkg', '设备端悬浮窗 App（com.dsh.overlay）', 'ok',
        `已安装 versionName=${vn} versionCode=${vc}${lu ? '，' + lu.trim() : ''}`);
    } else {
      add('overlay_pkg', '设备端悬浮窗 App（com.dsh.overlay）', 'warn',
        '未检测到已安装的 com.dsh.overlay（首次 vdisplay_start 会自动安装内置 APK）',
        `也可手动安装：adb -s ${target} install -r screen/assets/overlay/ai-overlay.apk`);
    }
  }

  // 8. /sdcard 历史残留
  if (!deviceOnline) add('sdcard_residue', '/sdcard 历史截图残留', 'warn', '设备未在线，无法检查 /sdcard 根目录', `先连接 ${target} 后重试 doctor`);
  else {
    const r = await adbShell('ls -1 /sdcard 2>/dev/null');
    const hits = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim())
      .filter((x) => /^dsh-.*\.png$/i.test(x) || /^vd-timeline-.*\.png$/i.test(x));
    if (hits.length) {
      add('sdcard_residue', '/sdcard 历史截图残留', 'warn',
        `发现 ${hits.length} 个历史残留（dsh-*.png / vd-timeline-*.png）：${hits.slice(0, 5).join('、')}${hits.length > 5 ? ' …' : ''}；doctor 绝不自动删除`,
        `确认无用后可手动清理：adb -s ${target} shell 'rm -f /sdcard/dsh-*.png /sdcard/vd-timeline-*.png'`);
    } else {
      add('sdcard_residue', '/sdcard 历史截图残留', 'ok', '未发现 dsh-*.png / vd-timeline-*.png 残留');
    }
  }

  // 9. VD_TOOL_PROFILE
  const profileRaw = String(env.VD_TOOL_PROFILE || 'full').trim().toLowerCase() || 'full';
  if (profileRaw === 'core') {
    add('tool_profile', 'VD_TOOL_PROFILE', 'ok', 'core：13 个 MCP 工具（约省 53% schema；spec 仍 49，默认 full 为 47 个）',
      '恢复完整工具：不设置 VD_TOOL_PROFILE 或设为 full');
  } else if (profileRaw === 'full') {
    add('tool_profile', 'VD_TOOL_PROFILE', 'ok', 'full：47 个 MCP 工具（默认；spec 49，隐藏 stream 2 个）',
      '省 schema 可设 VD_TOOL_PROFILE=core（13 个工具，约省 53%）');
  } else {
    add('tool_profile', 'VD_TOOL_PROFILE', 'warn',
      `未知值「${profileRaw}」；mcp-server 按 full（47 个）处理，core 为 13 个工具`,
      '使用 VD_TOOL_PROFILE=core 或 full');
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };
  return {
    ok: summary.fail === 0,
    generatedAt: new Date().toISOString(),
    target,
    targetSource: source,
    nodeVersion,
    toolProfile: profileRaw,
    summary,
    checks,
  };
}

const ICON = { ok: '✅', warn: '⚠️', fail: '❌' };

/** 把体检结果渲染成人类可读清单。 */
export function renderDoctor(report) {
  const lines = [
    'vdisplay doctor — 上手体检（只读，不启动 daemon，不修改设备）',
    `目标：${report.target}（来自 ${report.targetSource}）；Node v${report.nodeVersion}；profile=${report.toolProfile}`,
    '',
  ];
  for (const c of report.checks) {
    lines.push(`${ICON[c.status] || '⚠️'} ${c.name}：${c.detail}`);
    if (c.status !== 'ok' && c.fix) lines.push(`   修复：${c.fix}`);
  }
  lines.push('', `${report.ok ? '✅' : '❌'} 体检结果：${report.summary.ok} 通过 / ${report.summary.warn} 警告 / ${report.summary.fail} 失败`);
  return lines.join('\n');
}
