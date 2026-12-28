import test from 'node:test';
import assert from 'node:assert/strict';
import { selectVirtualActivityDump } from '../src/tools.js';
import { parseTopDump } from '../src/ui-tree.js';

const LAUNCHER = [
  'ACTIVITY com.android.launcher3/.uioverrides.QuickstepLauncher 1 pid=100',
  '    mResumed=true mStopped=false',
  '    mBounds=Rect(0, 0 - 1080, 2400)',
].join('\n');

const CALCULATOR = [
  'ACTIVITY com.android.calculator2/.Calculator 2 pid=200',
  '    mResumed=true mStopped=false',
  '    mBounds=Rect(0, 0 - 720, 1600)',
  '    View Hierarchy:',
  '      android.widget.FrameLayout{aaa V.ED..... ........ 0,0-720,1600 #7f0b0001 app:id/root}',
  '        android.widget.Button{bbb VFED..C.. ........ 10,20-110,120 #7f0b0002 app:id/digit_7}',
].join('\n');

const VIRTUAL = { width: 720, height: 1600 };

test('Android 13 fallback selects the display-sized ACTIVITY and adds displayId', () => {
  const raw = [LAUNCHER, CALCULATOR, ''].join('\n');
  const st = {
    ...VIRTUAL,
    focusedApp: 'mCurrentFocus=Window{abc u0 com.android.calculator2/com.android.calculator2.Calculator}',
  };

  const selected = selectVirtualActivityDump(raw, 2, st);
  assert.match(selected, /^ACTIVITY com\.android\.calculator2\/\.Calculator .* displayId=2$/m);
  assert.doesNotMatch(selected, /launcher3/);

  const parsed = parseTopDump(selected, 2);
  assert.equal(parsed.activity, 'com.android.calculator2/.Calculator');
  assert.ok(parsed.elements.some((e) => e.id === 'digit_7'));
});

test('Android 13 fallback prefers the focused package when bounds and resumed state tie', () => {
  const settings = [
    'ACTIVITY com.android.settings/.Settings 1 pid=300',
    '    mResumed=true mStopped=false',
    '    mBounds=Rect(0, 0 - 720, 1600)',
  ].join('\n');
  const raw = [settings, CALCULATOR, ''].join('\n');
  const st = {
    ...VIRTUAL,
    /* Real dumps can omit mCurrentFocus during a transition. */
    focusedApp: 'mCurrentFocus=null\n  mFocusedApp=ActivityRecord{abc u0 com.android.calculator2/.Calculator t2}',
  };

  const selected = selectVirtualActivityDump(raw, 2, st);
  assert.match(selected, /^ACTIVITY com\.android\.calculator2\/\.Calculator /m);
  assert.doesNotMatch(selected, /com\.android\.settings/);
});

test('Android 13 fallback refuses activities whose bounds do not match the virtual display', () => {
  assert.equal(selectVirtualActivityDump(LAUNCHER, 2, VIRTUAL), '');
  assert.equal(selectVirtualActivityDump('', 2, VIRTUAL), '');
});
