import test from 'node:test';
import assert from 'node:assert/strict';
import * as SPEC from '../src/tool-spec.js';
import * as T from '../src/tools.js';
import {
  TOOL_IMPL,
  READ_ONLY_TOOLS,
  resolveToolImpl,
  isReadOnlyTool,
} from '../src/tool-meta.js';

function toolSpecNames() {
  const names = [];
  for (const [key, fn] of Object.entries(SPEC)) {
    if (!key.endsWith('Spec') || typeof fn !== 'function') continue;
    const name = fn()?.name;
    if (name) names.push(name);
  }
  return names.sort();
}

test('every tool-spec tool has an explicit tools.js implementation', () => {
  const names = toolSpecNames();
  assert.equal(names.length, 49);
  for (const name of names) {
    const impl = resolveToolImpl(name);
    assert.ok(impl, `missing TOOL_IMPL for ${name}`);
    assert.equal(typeof T[impl], 'function', `${name} -> T.${impl} is not a function`);
  }
  for (const name of Object.keys(TOOL_IMPL)) {
    assert.ok(names.includes(name), `TOOL_IMPL has extra tool ${name}`);
  }
});

test('formerly guessed or bypassed tools map to the right wrappers', () => {
  const expected = {
    vdisplay_burst: 'burstCapture',
    screen_shot_main: 'mainShot',
    vdisplay_stream: 'streamStart',
    vdisplay_stream_stop: 'streamStop',
    screen_new: 'newScreen',
    screen_use: 'useScreen',
    screen_close: 'closeScreen',
    screen_pool: 'poolInfo',
    vdisplay_find: 'findText',
    vdisplay_probe: 'probeScreen',
    vdisplay_return: 'returnToMain',
    vdisplay_risk: 'riskSet',
    screen_risk: 'riskCheck',
    vdisplay_diff: 'screenDiff',
    vdisplay_window: 'windowState',
    vdisplay_ui: 'ui',
    screen_keepalive: 'keepAlive',
  };
  for (const [name, impl] of Object.entries(expected)) {
    assert.equal(resolveToolImpl(name), impl, name);
  }
});

test('read-only tool set is known and excludes write tools', () => {
  for (const name of READ_ONLY_TOOLS) {
    assert.ok(resolveToolImpl(name), `unknown read-only tool ${name}`);
  }
  for (const name of [
    'vdisplay_ui',
    'vdisplay_wait_stable',
    'vdisplay_roi',
    'vdisplay_live_shot',
    'screen_shot_main',
    'screen_modes',
    'screen_pool',
    'screen_leases',
    'screen_check_app',
    'screen_risk',
  ]) {
    assert.equal(isReadOnlyTool(name), true, `${name} should be read-only`);
  }
  assert.equal(isReadOnlyTool('screen_user_state'), false, 'screen_user_state writes user event state');
  for (const name of [
    'vdisplay_start',
    'vdisplay_stop',
    'vdisplay_shot',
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
    'vdisplay_burst',
    'vdisplay_input',
    'vdisplay_tap_id',
    'vdisplay_tap_text',
    'vdisplay_open',
    'vdisplay_launch',
    'vdisplay_return',
    'vdisplay_risk',
    'vdisplay_edge',
    'vdisplay_stream_stop',
    'vdisplay_live',
    'screen_new',
    'screen_use',
    'screen_close',
    'screen_claim',
    'screen_release',
    'screen_claim_app',
    'screen_release_app',
  ]) {
    assert.equal(isReadOnlyTool(name), false, `${name} should be writable`);
  }
});

test('read-only list is exactly the expected set', () => {
  assert.deepEqual([...READ_ONLY_TOOLS].sort(), [
    'screen_check_app',
    'screen_leases',
    'screen_modes',
    'screen_pool',
    'screen_risk',
    'screen_shot_main',
    'vdisplay_apps',
    'vdisplay_live_shot',
    'vdisplay_roi',
    'vdisplay_status',
    'vdisplay_ui',
    'vdisplay_wait_stable',
    'vdisplay_window',
  ]);
});
