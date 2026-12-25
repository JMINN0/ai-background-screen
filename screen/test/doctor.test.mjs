import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runDoctor, renderDoctor } from '../src/doctor.js';
import { resolveAdbTarget } from '../src/target.js';

const run = promisify(execFile);

async function makeFixture({ sdk = 35, trusted = 1, overlay = true, sdcard = true, failDeps = false, ocrMissing = false } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'doctor-test-'));
  const bin = join(tmp, 'bin');
  await mkdir(bin, { recursive: true });
  const assets = join(tmp, 'assets');
  await mkdir(join(assets, 'overlay'), { recursive: true });
  for (const [rel, size] of [['displayhost.dex', 11000], ['framesrv.dex', 22000], ['scrcpy-server.jar', 33000], ['overlay/ai-overlay.apk', 44000], ['risk.json', 5500]]) {
    await writeFile(join(assets, rel), Buffer.alloc(size, 1));
  }
  const log = join(tmp, 'adb.log');
  const fake = async (name, body) => { const p = join(bin, name); await writeFile(p, `#!/bin/sh\n${body}\n`); await chmod(p, 0o755); };
  await fake('adb', `echo "$*" >> "$FAKE_ADB_LOG"
if [ "$1" = "version" ]; then echo "Android Debug Bridge version 1.0.41"; exit 0; fi
if [ "$1" = "-s" ]; then shift 2; fi
if [ "$1" = "get-state" ]; then echo device; exit 0; fi
if [ "$1" = "shell" ]; then shift; cmd="$*"; else cmd="$*"; fi
case "$cmd" in
  *"ro.build.version.sdk"*) echo ${sdk};;
  *"ADD_TRUSTED_DISPLAY"*) echo ${trusted};;
  *"dumpsys package com.dsh.overlay"*) ${overlay ? 'printf "    versionName=1.1\\n    versionCode=2\\n    lastUpdateTime=2026-12-25 11:40:14\\n"' : 'true'};;
  *"ls -1 /sdcard"*) ${sdcard ? 'printf "dsh-old.png\\nvd-timeline-1.png\\nnot-a-shot.txt\\n"' : 'printf "Download\\nDCIM\\n"'};;
  *) true;;
esac`);
  await fake('ffmpeg', failDeps ? 'echo boom >&2; exit 1' : 'echo "ffmpeg version 6.1"');
  await fake('ffprobe', failDeps ? 'echo boom >&2; exit 1' : 'echo "ffprobe version 6.1"');
  await fake('convert', failDeps ? 'echo boom >&2; exit 1' : 'echo "Version: ImageMagick 6.9.11"');
  await fake('python3', `if [ "$1" = "--version" ]; then echo "Python 3.11.2"; exit 0; fi
case "$*" in
  *"importlib.util"*) echo ${ocrMissing ? 'no' : 'yes'}; exit 0;;
  *) exit 0;;
esac`);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    DSH_HOME: join(tmp, 'dsh'),
    DSH_ADB_TARGET: '127.0.0.1:5555',
    ADB_TARGET: '127.0.0.1:9999',
    VD_TOOL_PROFILE: 'full',
    FAKE_ADB_LOG: log,
  };
  return { tmp, bin, assets, env, log };
}

test('ADB 目标优先级：DSH_ADB_TARGET > ADB_TARGET', async () => {
  const a = await resolveAdbTarget({ DSH_ADB_TARGET: '127.0.0.1:6001', ADB_TARGET: '127.0.0.1:6002' });
  assert.equal(a.target, '127.0.0.1:6001');
  assert.equal(a.source, 'DSH_ADB_TARGET');
  const b = await resolveAdbTarget({ ADB_TARGET: '127.0.0.1:6002' });
  assert.equal(b.target, '127.0.0.1:6002');
  assert.equal(b.source, 'ADB_TARGET');
});

test('doctor 正常环境：清单、字节数、残留提示、profile，且全程只读', async () => {
  const f = await makeFixture();
  try {
    const r = await runDoctor({ env: f.env, assetsDir: f.assets });
    assert.equal(r.ok, true);
    assert.equal(r.target, '127.0.0.1:5555');
    assert.equal(r.targetSource, 'DSH_ADB_TARGET');
    assert.equal(r.summary.fail, 0);
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    assert.equal(byId.node.status, 'ok');
    assert.equal(byId.adb.status, 'ok');
    assert.equal(byId.sdk.detail.includes('SDK 35'), true);
    assert.equal(byId.trusted_display.status, 'ok');
    assert.equal(byId.ffmpeg.status, 'ok');
    assert.equal(byId.ocr.status, 'ok');
    assert.match(byId['asset:displayhost.dex'].detail, /11000 字节/);
    assert.match(byId['asset:framesrv.dex'].detail, /22000 字节/);
    assert.match(byId['asset:overlay/ai-overlay.apk'].detail, /44000 字节/);
    assert.equal(byId.overlay_pkg.status, 'ok');
    assert.match(byId.overlay_pkg.detail, /versionName=1\.1/);
    assert.equal(byId.sdcard_residue.status, 'warn');
    assert.match(byId.sdcard_residue.detail, /发现 2 个历史残留/);
    assert.equal(byId.tool_profile.status, 'ok');
    assert.match(byId.tool_profile.detail, /full：47 个 MCP 工具/);
    const text = renderDoctor(r);
    assert.match(text, /✅ Node\.js 版本/);
    assert.match(text, /⚠️ \/sdcard 历史截图残留/);
    const log = await readFile(f.log, 'utf8');
    assert.doesNotMatch(log, /\brm\b|\binstall\b|\bam \b|force-stop|vdisplay_start/, 'doctor 不得执行写入/清理/安装/启动命令');
  } finally { await rm(f.tmp, { recursive: true, force: true }); }
});

test('doctor 缺依赖/旧 SDK/缺 assets/旧 Node：明确降级提示且不崩溃', async () => {
  const f = await makeFixture({ sdk: 30, trusted: 0, overlay: false, sdcard: false, failDeps: true, ocrMissing: true });
  try {
    const r = await runDoctor({ env: f.env, assetsDir: join(f.tmp, 'no-such-assets'), nodeVersion: '20.11.0' });
    assert.equal(r.ok, false);
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    assert.equal(byId.node.status, 'fail');
    assert.equal(byId.sdk.status, 'fail');
    assert.equal(byId.trusted_display.status, 'fail');
    assert.equal(byId.ffmpeg.status, 'warn');
    assert.match(byId.ffmpeg.detail, /降级/);
    assert.equal(byId.convert.status, 'warn');
    assert.equal(byId.ocr.status, 'warn');
    assert.match(byId.ocr.detail, /不可用/);
    assert.equal(byId['asset:displayhost.dex'].status, 'fail');
    assert.equal(byId.overlay_pkg.status, 'warn');
    assert.equal(byId.sdcard_residue.status, 'ok');
    const text = renderDoctor(r);
    assert.match(text, /修复：/);
    assert.match(text, /体检结果：.*失败/);
  } finally { await rm(f.tmp, { recursive: true, force: true }); }
});

test('vdisplay doctor --json 输出纯 JSON；core profile 提示 13 工具', async () => {
  const f = await makeFixture();
  try {
    const { stdout } = await run(process.execPath, [resolve('bin/vdisplay.mjs'), 'doctor', '--json'], {
      cwd: resolve('.'), env: { ...f.env, VD_TOOL_PROFILE: 'core' }, timeout: 15000, maxBuffer: 4 << 20,
    });
    const j = JSON.parse(stdout);
    assert.equal(j.ok, true);
    assert.equal(j.toolProfile, 'core');
    const prof = j.checks.find((c) => c.id === 'tool_profile');
    assert.match(prof.detail, /13 个 MCP 工具/);
    assert.match(prof.detail, /53%/);
  } finally { await rm(f.tmp, { recursive: true, force: true }); }
});
