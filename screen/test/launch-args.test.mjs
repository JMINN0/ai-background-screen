import test from 'node:test';
import assert from 'node:assert/strict';
import * as vd from '../src/vd.js';

test('vd.launch rejects shell metacharacters in activity before touching adb', async () => {
  for (const bad of ['.Main; id', '.Main$(id)', '.Main touch /tmp/x', ';rm -rf /', 'a\nb', 'a b']) {
    const r = await vd.launch('com.example.app', bad);
    assert.equal(r.ok, false, bad);
    assert.match(String(r.hint || ''), /activity 不合法/, bad);
  }
});

test('vd.launch rejects malformed package names before touching adb', async () => {
  for (const bad of ['com.example; id', 'com example', '1abc', 'com/example', 'com.example!', '']) {
    const r = await vd.launch(bad, '');
    assert.equal(r.ok, false, bad);
    assert.match(String(r.hint || ''), /pkg 不合法/, bad);
  }
});
