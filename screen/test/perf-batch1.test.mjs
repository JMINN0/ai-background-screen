import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { canFrameSettle, planFor } from '../src/tactics.js';

const run = promisify(execFile);
const SRC = resolve('src');

test('帧驱动 settle 仅 L0/L1 + human auto/off，L2+ 与 human:on、显式 settleMs 不动', () => {
  assert.equal(canFrameSettle('L0', 'auto', {}), true);
  assert.equal(canFrameSettle('L1', 'auto', {}), true);
  assert.equal(canFrameSettle('L0', 'off', {}), true);
  assert.equal(canFrameSettle('L1', 'off', {}), true);
  for (const lv of ['L2', 'L3', 'L4', 'L5', '?', '']) {
    assert.equal(canFrameSettle(lv, 'auto', {}), false, lv);
  }
  assert.equal(canFrameSettle('L0', 'on', {}), false);
  assert.equal(canFrameSettle('L0', 'auto', { settleMs: 500 }), false);
  assert.equal(canFrameSettle('L0', 'auto', { settleMs: 0 }), false);
  // 拟人节奏参数本身未被改变
  assert.equal(planFor('L2', 'auto').human, true);
  assert.equal(planFor('L3', 'auto').human, true);
  assert.equal(planFor('L0', 'auto').human, false);
  assert.equal(planFor('L0', 'on').human, true);
});

async function fakeEnv() {
  const tmp = await mkdtemp(join(tmpdir(), 'perf1-'));
  const dsh = join(tmp, 'dsh');
  await mkdir(join(dsh, 'plugin-screen'), { recursive: true });
  await writeFile(join(dsh, 'plugin-screen', 'screens.json'), '{"version":1,"screens":{}}\n');
  const log = join(tmp, 'adb.log');
  const fakeAdb = join(tmp, 'adb');
  await writeFile(fakeAdb, `#!/bin/sh
if [ "$1" = "-s" ]; then shift 2; fi
if [ "$1" = "pull" ]; then
  last=""
  for a in "$@"; do last="$a"; done
  if [ -n "$FAKE_ADB_PNG" ]; then cp "$FAKE_ADB_PNG" "$last" 2>/dev/null; fi
  exit 0
fi
if [ "$1" = "shell" ]; then shift; cmd="$*"; else cmd="$*"; fi
printf '%s\\n' "$cmd" >> "$FAKE_ADB_LOG"
if [ -n "$FAKE_ADB_FAIL_CMD" ] && echo "$cmd" | grep -q "$FAKE_ADB_FAIL_CMD"; then
  echo "error: device offline" >&2
  exit 1
fi
case "$cmd" in
  *"wm size"*) echo "Physical size: 720x1592";;
  *"dumpsys SurfaceFlinger --display-id"*) echo 'Display 1 displayName="dsh-host"';;
  *"dumpsys display"*) echo 'mDisplayId=777'; echo 'DisplayDeviceInfo{name=dsh-host FLAG_OWN_CONTENT_ONLY FLAG_OWN_FOCUS}';;
  *"dumpsys window displays"*) echo 'mCurrentFocus=Window{abc u0 com.android.calculator2/.Calculator}';;
  *"getprop debug.sf.enable_hwc_vds"*) echo 0;;
  *) true;;
esac
`);
  await chmod(fakeAdb, 0o755);
  return { tmp, dsh, log, fakeAdb };
}

async function runVdChild(env, script, extra = {}) {
  try {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        HOME: env.tmp,
        DSH_HOME: env.dsh,
        ADB_BIN: env.fakeAdb,
        ADB_TARGET: '127.0.0.1:5555',
        DSH_ADB_TARGET: '127.0.0.1:5555',
        FAKE_ADB_LOG: env.log,
        VD_SHOTS_DIR: join(env.tmp, 'shots'),
        VD_MODULE_URL: pathToFileURL(join(SRC, 'vd.js')).href,
        ...extra,
      },
      timeout: 15000,
      maxBuffer: 2 << 20,
    });
    return JSON.parse(String(stdout).trim().split('\n').pop());
  } finally {
    await rm(env.tmp, { recursive: true, force: true });
  }
}

const BASE_SCRIPT = `
import { readFileSync, existsSync } from 'node:fs';
const vd = await import(process.env.VD_MODULE_URL);
const st = vd.getActive();
Object.assign(st, { displayId: 777, sfId: '1', width: 720, height: 1592, dpi: 320,
  systemDecorations: false, hwc: 'auto', maxFps: 60, imePolicy: 'hide', byHost: false,
  scid: 'abc', port: 12345, sockets: [{}, {}], launchedPkgs: [], needsRecovery: false });
st.fastReuseAt = process.env.SCEN_EXPIRED === '1' ? Date.now() - 11000 : Date.now();
st.fastReuseMeta = { ok: true, displayId: 777, controlChannel: true, canHost: true,
  flags: 'FLAG_OWN_CONTENT_ONLY FLAG_OWN_FOCUS', hwc: false };
`;
const readLog = `const _log = existsSync(process.env.FAKE_ADB_LOG) ? readFileSync(process.env.FAKE_ADB_LOG, 'utf8') : '';`;

test('vd.start 10s 快路径不跑任何 adb；过期后走深检', async () => {
  const e1 = await fakeEnv();
  const r1 = await runVdChild(e1, BASE_SCRIPT + `
    const r = await vd.start({});
    ${readLog}
    console.log(JSON.stringify({ r, log: _log }));
  `);
  assert.equal(r1.r.ok, true);
  assert.equal(r1.r.fastReuse, true);
  assert.equal(r1.r.reused, true);
  assert.equal(r1.log, '', '快路径不应调用 adb');

  const e2 = await fakeEnv();
  const r2 = await runVdChild(e2, BASE_SCRIPT + `
    const r = await vd.start({});
    ${readLog}
    console.log(JSON.stringify({ r, log: _log }));
  `, { SCEN_EXPIRED: '1' });
  assert.equal(r2.r.ok, true);
  assert.notEqual(r2.r.fastReuse, true);
  assert.match(r2.log, /wm size|dumpsys display|dumpsys SurfaceFlinger/);

  const e3 = await fakeEnv();
  const r3 = await runVdChild(e3, BASE_SCRIPT + `
    const r = await vd.start({ forceCheck: true });
    ${readLog}
    console.log(JSON.stringify({ r, log: _log }));
  `);
  assert.equal(r3.r.ok, true);
  assert.notEqual(r3.r.fastReuse, true);
  assert.match(r3.log, /wm size|dumpsys display|dumpsys SurfaceFlinger/);
});

test('vd.start 快路径在 adb 失败与 stop 时立即失效', async () => {
  const e1 = await fakeEnv();
  const r1 = await runVdChild(e1, BASE_SCRIPT + `
    await vd.shell('echo __force_fail__');
    console.log(JSON.stringify({ at: vd.getActive().fastReuseAt, meta: vd.getActive().fastReuseMeta }));
  `, { FAKE_ADB_FAIL_CMD: '__force_fail__' });
  assert.equal(r1.at, 0);
  assert.equal(r1.meta, null);

  const e2 = await fakeEnv();
  const r2 = await runVdChild(e2, BASE_SCRIPT + `
    await vd.stop({ forceStopApps: false });
    console.log(JSON.stringify({ at: vd.getActive().fastReuseAt, meta: vd.getActive().fastReuseMeta }));
  `);
  assert.equal(r2.at, 0);
  assert.equal(r2.meta, null);
});

test('复用本轮 __preStatus 仍按 L4 forbid 拦截，不发出注入', async () => {
  const e = await fakeEnv();
  const script = `
    import { readFileSync, existsSync } from 'node:fs';
    const vd = await import(process.env.VD_MODULE_URL);
    const st = vd.getActive();
    Object.assign(st, { displayId: 777, sfId: '1', width: 720, height: 1592, dpi: 320,
      systemDecorations: false, hwc: 'auto', maxFps: 60, imePolicy: 'hide', byHost: false,
      scid: 'abc', port: 12345, sockets: [{}, {}], launchedPkgs: [], needsRecovery: false });
    st.fastReuseAt = Date.now();
    st.fastReuseMeta = { ok: true, displayId: 777, controlChannel: true, canHost: true,
      flags: 'FLAG_OWN_CONTENT_ONLY FLAG_OWN_FOCUS', hwc: false };
    const r = await vd.input('tap', { nx: 0.5, ny: 0.5, human: 'auto',
      __preStatus: { displayId: 777, width: 720, height: 1592,
        focusedApp: 'mCurrentFocus=Window{abc u0 com.tencent.tmgp.sgame/.MainActivity}' } });
    console.log(JSON.stringify({ r }));
  `;
  const out = await runVdChild(e, script);
  assert.equal(out.r.ok, false);
  assert.equal(out.r.blocked, true);
  assert.match(String(out.r.reason || ''), /forbid/);
});

function fakeJpeg(w, h) {
  const b = Buffer.alloc(1200);
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xc0;
  b.writeUInt16BE(17, 4); b[6] = 8; b.writeUInt16BE(h, 7); b.writeUInt16BE(w, 9);
  return b;
}

test('framesrv 快路径严格校验 displayId：不匹配拒绝，匹配才取图', async () => {
  const e = await fakeEnv();
  const jpg = fakeJpeg(540, 1194);
  let frameRequests = 0;
  let mode = 'mismatch';
  const srv = createServer((req, res) => {
    if (req.url.startsWith('/status')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ running: true, displayId: mode === 'mismatch' ? 999 : 777,
        width: 540, fps: 10, srcWidth: 720, srcHeight: 1592 }));
      return;
    }
    if (req.url.startsWith('/frame.jpg')) {
      frameRequests += 1;
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(jpg);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const script = `
      const vd = await import(process.env.VD_MODULE_URL);
      const a = await vd.fetchFramesrvFrame(${port}, 777, { width: 540 });
      console.log(JSON.stringify({ a }));
    `;
    const out1 = await runVdChild(e, script);
    assert.equal(out1.a.ok, false);
    assert.equal(out1.a.why, 'displayId-mismatch');
    assert.equal(frameRequests, 0, 'displayId 不匹配时不应取 /frame.jpg');

    mode = 'match';
    const out2 = await runVdChild(e, script);
    assert.equal(out2.a.ok, true);
    assert.equal(out2.a.width, 540);
    assert.equal(out2.a.height, 1194);
    assert.ok(frameRequests >= 1);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('vd.shot 在 framesrv displayId 不匹配时回退到 screencap 原路径', async () => {
  const e = await fakeEnv();
  const pngPath = join(e.tmp, 'tiny.png');
  // 1x1 PNG
  await writeFile(pngPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4V8AAAAASUVORK5CYII=', 'base64'));
  let frameRequests = 0;
  const srv = createServer((req, res) => {
    if (req.url.startsWith('/status')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ running: true, displayId: 999, width: 540, fps: 10, srcWidth: 720, srcHeight: 1592 }));
      return;
    }
    if (req.url.startsWith('/frame.jpg')) { frameRequests += 1; res.writeHead(200); res.end('x'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const script = `
      import { existsSync } from 'node:fs';
      const vd = await import(process.env.VD_MODULE_URL);
      const st = vd.getActive();
      Object.assign(st, { displayId: 777, sfId: '1', width: 720, height: 1592, dpi: 320,
        systemDecorations: false, hwc: 'auto', maxFps: 60, imePolicy: 'hide', byHost: false,
        scid: 'abc', port: 12345, sockets: [{}, {}], launchedPkgs: [], needsRecovery: false,
        framesrvPort: ${port} });
      st.fastReuseAt = Date.now();
      st.fastReuseMeta = { ok: true, displayId: 777, controlChannel: true, canHost: true,
        flags: 'FLAG_OWN_CONTENT_ONLY FLAG_OWN_FOCUS', hwc: false };
      const r = await vd.shot(undefined, { width: 540, format: 'jpeg' });
      console.log(JSON.stringify({ r, exists: r.path ? existsSync(r.path) : false }));
    `;
    const out = await runVdChild(e, script, { FAKE_ADB_PNG: pngPath });
    assert.equal(out.r.ok, true, JSON.stringify(out.r));
    assert.equal(out.exists, true);
    assert.equal(frameRequests, 0, 'displayId 不匹配时不应走 /frame.jpg');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
