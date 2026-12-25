import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import * as SPEC from '../src/tool-spec.js';

const MCP_SERVER = fileURLToPath(new URL('../bin/mcp-server.mjs', import.meta.url));
const HIDDEN = new Set(['vdisplay_stream', 'vdisplay_stream_stop']);

function specNames() {
  const names = [];
  for (const [key, fn] of Object.entries(SPEC)) {
    if (!key.endsWith('Spec') || typeof fn !== 'function') continue;
    const name = fn()?.name;
    if (name) names.push(name);
  }
  return names.sort();
}

function rpcSession(messages, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER], {
      env: { ...process.env, ...extraEnv, VD_TEST_NO_WATCHDOG: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('MCP server timeout; stderr=' + err));
    }, 10000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', () => {
      clearTimeout(timer);
      try {
        const responses = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
        resolve({ responses, stderr: err });
      } catch (e) {
        reject(new Error(`MCP 输出不是 JSON 行：${e.message}\n${out}\n${err}`));
      }
    });
    for (const msg of messages) child.stdin.write(JSON.stringify(msg) + '\n');
    child.stdin.end();
  });
}

test('MCP 默认暴露 47 个工具，spec 49 个，仅隐藏 stream 两个', async () => {
  const names = specNames();
  assert.equal(names.length, 49);
  const { responses, stderr } = await rpcSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  const list = responses.find((r) => r.id === 2)?.result?.tools;
  assert.ok(Array.isArray(list), 'tools/list 没返回工具数组；stderr=' + stderr);
  assert.equal(list.length, 47);
  const listed = list.map((t) => t.name).sort();
  assert.deepEqual(listed, names.filter((n) => !HIDDEN.has(n)));
  for (const name of HIDDEN) assert.ok(!listed.includes(name), `${name} 不应暴露`);
});

test('VD_TOOL_PROFILE=core 仅暴露 13 个核心工具且显著减少 schema 体积', async () => {
  const { responses: fullRes } = await rpcSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  const { responses: coreRes, stderr } = await rpcSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ], { VD_TOOL_PROFILE: 'core' });
  const fullTools = fullRes.find((r) => r.id === 2)?.result?.tools || [];
  const coreTools = coreRes.find((r) => r.id === 2)?.result?.tools;
  assert.ok(Array.isArray(coreTools), 'core tools/list 失败；stderr=' + stderr);
  assert.equal(coreTools.length, 13);
  assert.ok(JSON.stringify(coreTools).length < JSON.stringify(fullTools).length * 0.5);
});

test('runTool 返回 path 时，MCP 同时回传 image 和原有 text', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'mcp-runTool-'));
  const imagePath = join(tmp, 'burst.jpg');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  await writeFile(imagePath, jpeg);

  let seenBody = null;
  const daemon = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/cmd') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seenBody = JSON.parse(body || '{}');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          result: {
            ok: true,
            text: `帧序列：${imagePath}\n9 格，带操作说明`,
            path: imagePath,
            cells: 9,
            canvasW: 600,
            canvasH: 1400,
            spanMs: 2000,
            fps: 30,
            uniqueFrames: 7,
          },
        }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => daemon.listen(0, '127.0.0.1', r));
  const daemonFile = join(tmp, 'daemon.json');
  await writeFile(daemonFile, JSON.stringify({ port: daemon.address().port }));

  try {
    const { responses, stderr } = await rpcSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'vdisplay_burst', arguments: { cols: 3, rows: 3 } } },
    ], { DSH_HOME: tmp, VD_DAEMON_FILE: daemonFile });

    const resp = responses.find((r) => r.id === 2);
    assert.ok(resp, '缺少 tools/call 响应；stderr=' + stderr);
    assert.notEqual(resp.result?.isError, true);
    const content = resp.result?.content || [];
    const image = content.find((c) => c.type === 'image');
    const text = content.find((c) => c.type === 'text');
    assert.ok(image, '应回传 image content');
    assert.equal(image.mimeType, 'image/jpeg');
    assert.deepEqual(Buffer.from(image.data, 'base64'), jpeg);
    assert.ok(text?.text?.includes('帧序列'), '应保留原有 text');
    assert.ok(text?.text?.includes('操作说明'), '操作说明不应丢失');
    assert.equal(seenBody?.action, 'runTool');
    assert.equal(seenBody?.args?.tool, 'vdisplay_burst');
  } finally {
    daemon.closeAllConnections?.();
    await new Promise((r) => daemon.close(r));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('MCP initialize 的 serverInfo.version 等于 package.json.version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { responses } = await rpcSession([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }]);
  assert.equal(responses[0]?.result?.serverInfo?.version, pkg.version);
});
