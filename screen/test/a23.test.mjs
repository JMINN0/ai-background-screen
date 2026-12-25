import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildLaunchExtraArgs } from '../src/vd.js';

test('vdisplayd ACTIONS.launch 校验并透传 extras/mode（含恶意值拒绝）', () => {
  const src = readFileSync(new URL('../bin/vdisplayd.mjs', import.meta.url), 'utf8');
  const start = src.indexOf('  async launch(args) {');
  const end = src.indexOf('  async shot(args) {', start);
  assert.ok(start >= 0 && end > start, '找不到 vdisplayd ACTIONS.launch 分支');
  const block = src.slice(start, end);
  assert.match(block, /vd\.buildLaunchExtraArgs\(args\?\.extras\)/);
  assert.match(block, /if \(!_extraRes\.ok\) return \{ ok: false, hint: 'extras 不合法：' \+ _extraRes\.hint \}/);
  assert.ok(block.indexOf('buildLaunchExtraArgs') < block.indexOf('vd.launch('), '必须先校验 extras 再 launch');
  assert.match(block, /const mode = args\?\.mode === 'fresh' \? 'fresh' : 'move'/);
  assert.match(block, /vd\.launch\(pkg, args\?\.activity \? String\(args\.activity\)\.trim\(\) : "", mode, '', args\?\.extras\)/);
  assert.doesNotMatch(block, /vd\.launch\(pkg, args\?\.activity \? String\(args\.activity\)\.trim\(\) : ""\);/);
  for (const bad of [{ note: '"; id' }, { 'bad key': 1 }, { q: 'a;b' }]) {
    assert.equal(buildLaunchExtraArgs(bad).ok, false, JSON.stringify(bad));
  }
  assert.equal(buildLaunchExtraArgs({ display: 909 }).ok, true);
  assert.equal(buildLaunchExtraArgs({ display: 909 }).args, '--ei display 909');
});
