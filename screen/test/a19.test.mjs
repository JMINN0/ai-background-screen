import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as T from '../src/tools.js';
import * as vd from '../src/vd.js';
import * as SPEC from '../src/tool-spec.js';

test('vdisplay_open 只额外放行精确 about:blank，拒绝 file/javascript/content', () => {
  for (const ok of ['about:blank', 'about:blank?x', 'http://example.com', 'https://example.com/a', 'market://details?id=x']) {
    // about:blank?x 不是精确字面量，必须拒绝
    if (ok.startsWith('about:')) assert.equal(T.isAllowedOpenUri(ok), ok === 'about:blank');
    else assert.equal(T.isAllowedOpenUri(ok), true, ok);
  }
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'content://x/y', 'about:blankx', 'about:blank#x', 'data:text/html,x', '', 'javascript:alert(1)//http://x']) {
    assert.equal(T.isAllowedOpenUri(bad), false, bad);
  }
  const desc = SPEC.openSpec().description;
  assert.match(desc, /about:blank/);
  assert.match(desc, /不放开 `file:\/\/` \/ `javascript:` \/ `content:`/);
});

test('extras 校验：仅安全 key 与 string/32位整数/boolean，并 shell 转义', async () => {
  const ok = vd.buildLaunchExtraArgs({ display: 909, flag: true, off: false, name: 'hello world', path: 'a/b.c_d-e:f' });
  assert.equal(ok.ok, true);
  assert.equal(ok.args, "--ei display 909 --ez flag true --ez off false --es name 'hello world' --es path 'a/b.c_d-e:f'");
  assert.equal(vd.buildLaunchExtraArgs(undefined).ok, true);
  assert.equal(vd.buildLaunchExtraArgs(null).ok, true);
  for (const bad of [
    [], 'x', 1,
    { 'bad key': 1 }, { 'a;b': 1 }, { '': 1 }, { ['k'.repeat(65)]: 1 },
    { x: 'a;b' }, { x: 'a$(id)' }, { x: '`id`' }, { x: 'a|b' }, { x: 'a&b' }, { x: 'a\nb' }, { x: 'a"b' },
    { x: 1.5 }, { x: NaN }, { x: Infinity }, { x: 2 ** 31 }, { x: -(2 ** 31) - 1 },
    { x: null }, { x: {} }, { x: [] }, { x: undefined },
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['k' + i, i])),
  ]) {
    assert.equal(vd.buildLaunchExtraArgs(bad).ok, false, JSON.stringify(bad));
  }
  const badLaunch = await vd.launch('com.example.app', 'Main', 'move', '', { x: '; id' });
  assert.equal(badLaunch.ok, false);
  assert.match(String(badLaunch.hint || ''), /extras/);
});

test('tool-spec hwc 不再谎称自动开启，launch 暴露 extras', () => {
  const a = SPEC.startSpec().parameters.hwc.description;
  const b = SPEC.newScreenSpec().parameters.hwc.description;
  for (const d of [a, b]) {
    assert.doesNotMatch(d, /仅当本机|强制尝试|3D 游戏要开/);
    assert.match(d, /不再|不写|不保证/);
  }
  assert.ok(SPEC.launchSpec().parameters.extras);
  assert.match(SPEC.launchSpec().parameters.extras.description, /32 位整数/);
  const src = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /com\.android\.settings \/ com\.android\.calculator2/);
  const sh = readFileSync(new URL('../../overlay/build.sh', import.meta.url), 'utf8');
  assert.doesNotMatch(sh, /uninstall com\.dsh\.overlay/);
  assert.match(sh, /不会自动卸载/);
});
