import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adbTarget, status } from '../src/disphost.js';

test('disphost adb target 30s TTL，且仅传输/设备失败时清缓存', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'disphost-target-'));
  const binDir = join(tmp, 'bin');
  const devicesFile = join(tmp, 'devices.txt');
  await mkdir(binDir);
  await writeFile(devicesFile, '127.0.0.1:5555\tdevice\n');
  const fakeAdb = join(binDir, 'adb');
  await writeFile(fakeAdb, `#!/bin/sh
if [ "$1" = "devices" ]; then
  cat "$FAKE_ADB_DEVICES"
  exit 0
fi
if [ "$FAKE_ADB_FAIL" = "offline" ]; then
  echo "error: device offline" >&2
  exit 1
fi
if [ "$FAKE_ADB_FAIL" = "curl" ]; then
  echo "curl: (7) Failed to connect to 127.0.0.1 port 38890 after 0 ms: Couldn't connect to server" >&2
  exit 7
fi
exit 0
`);
  await chmod(fakeAdb, 0o755);

  const oldPath = process.env.PATH;
  const oldDevices = process.env.FAKE_ADB_DEVICES;
  const oldFail = process.env.FAKE_ADB_FAIL;
  const oldTarget = process.env.DSH_ADB_TARGET;
  const realNow = Date.now;
  let now = realNow();

  try {
    process.env.PATH = `${binDir}:${oldPath}`;
    process.env.FAKE_ADB_DEVICES = devicesFile;
    delete process.env.FAKE_ADB_FAIL;
    delete process.env.DSH_ADB_TARGET;
    Date.now = () => now;

    assert.equal(await adbTarget(), '127.0.0.1:5555');

    await writeFile(devicesFile, '127.0.0.1:5556\tdevice\n');
    assert.equal(await adbTarget(), '127.0.0.1:5555', 'TTL 内应命中缓存');

    now += 30_001;
    assert.equal(await adbTarget(), '127.0.0.1:5556', 'TTL 过期应重新解析');

    await writeFile(devicesFile, '127.0.0.1:5557\tdevice\n');
    process.env.FAKE_ADB_FAIL = 'curl';
    assert.equal(await status(), null);
    assert.equal(await adbTarget(), '127.0.0.1:5556', 'curl/DisplayHost 失败不应清目标缓存');

    process.env.FAKE_ADB_FAIL = 'offline';
    assert.equal(await status(), null);
    assert.equal(await adbTarget(), '127.0.0.1:5557', '设备掉线应清缓存并立刻重解析');
  } finally {
    Date.now = realNow;
    process.env.PATH = oldPath;
    if (oldDevices === undefined) delete process.env.FAKE_ADB_DEVICES;
    else process.env.FAKE_ADB_DEVICES = oldDevices;
    if (oldFail === undefined) delete process.env.FAKE_ADB_FAIL;
    else process.env.FAKE_ADB_FAIL = oldFail;
    if (oldTarget === undefined) delete process.env.DSH_ADB_TARGET;
    else process.env.DSH_ADB_TARGET = oldTarget;
    await rm(tmp, { recursive: true, force: true });
  }
});
