import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function runStop(extraEnv) {
  const tmp = await mkdtemp(join(tmpdir(), 'vd-stop-test-'));
  const dshHome = join(tmp, 'dsh');
  const stateDir = join(dshHome, 'plugin-screen');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'vdisplay.json'), JSON.stringify({
    version: 2,
    screens: {
      default: {
        displayId: 991,
        launchedPkgs: ['com.android.calculator2'],
        width: 720, height: 1592, startedAt: 1, port: null, scid: null,
      },
    },
  }));
  const log = join(tmp, 'adb.log');
  const fakeAdb = join(tmp, 'adb');
  await writeFile(fakeAdb, `#!/bin/sh
if [ "$1" = "-s" ]; then shift 2; fi
if [ "$1" = "shell" ]; then shift; cmd="$*"; else cmd="$*"; fi
printf '%s\\n' "$cmd" >> "$FAKE_ADB_LOG"
case "$cmd" in
  *"dumpsys window displays"*)
    if [ -n "$FAKE_MAIN_FOCUS" ]; then
      printf 'Display: mDisplayId=0\\n  mCurrentFocus=Window{abc u0 %s/.Main}\\n' "$FAKE_MAIN_FOCUS"
    fi
    exit 0;;
  *"am force-stop"*) exit 0;;
  *"pidof "*) exit 0;;
  *) exit 0;;
esac
`);
  await chmod(fakeAdb, 0o755);
  const script = `
    const vd = await import(process.env.VD_MODULE_URL);
    const r = await vd.stop({ forceStopApps: true });
    console.log(JSON.stringify({ killed: r.killed, stillRunning: r.stillRunning, hint: r.hint }));
  `;
  try {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        ADB_BIN: fakeAdb,
        ADB_TARGET: '127.0.0.1:5555',
        FAKE_ADB_LOG: log,
        VD_MODULE_URL: pathToFileURL(join(process.cwd(), 'src', 'vd.js')).href,
        ...(extraEnv || {}),
      },
      timeout: 15000,
    });
    const out = JSON.parse(String(stdout).trim().split('\n').pop());
    const cmds = await readFile(log, 'utf8').catch(() => '');
    return { ...out, cmds };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

test('forceStopApps 真杀虚拟屏上的 App（不再因 _onVd 跳过）', async () => {
  const r = await runStop({ FAKE_MAIN_FOCUS: '' });
  assert.deepEqual(r.killed, ['com.android.calculator2']);
  assert.deepEqual(r.stillRunning, []);
  assert.match(r.cmds, /(^|\n)am force-stop com\.android\.calculator2(\n|$)/);
});

test('forceStopApps 不杀用户主屏正在用的同一个 App', async () => {
  const r = await runStop({ FAKE_MAIN_FOCUS: 'com.android.calculator2' });
  assert.deepEqual(r.killed, []);
  assert.deepEqual(r.stillRunning, []);
  assert.doesNotMatch(r.cmds, /am force-stop com\.android\.calculator2/);
});
