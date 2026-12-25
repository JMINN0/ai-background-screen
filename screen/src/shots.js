/**
 * shots.js — 虚拟屏截图/拼图的宿主机落盘、元数据与保留策略。
 *
 * 设计约束：
 *   1. 不能写 /sdcard 或 /storage/emulated，避免 Android MediaStore 把截图扫进相册；
 *      宿主机只写 ~/.dsh/plugin-screen/shots/（可用 VD_SHOTS_DIR 覆盖）。
 *   2. 文件名只含安全字符和短包名，不把用户输入正文写进路径。
 *   3. 每次 burst 写同名 .json sidecar + bursts/index.jsonl，之后能按时间/屏/包/动作回查。
 *   4. 清理只按严格文件名正则删除 shots/ 内普通文件，绝不跟随符号链接或用宽泛 rm。
 */
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

export const REMOTE_SHOT_DIR = '/data/local/tmp/dsh-shots';

const FRAME_TTL_MS = 24 * 3600 * 1000;
const FRAME_MAX_COUNT = 200;
const FRAME_MAX_BYTES = 80 * 1024 * 1024;
const BURST_TTL_MS = 7 * 24 * 3600 * 1000;
const BURST_MAX_COUNT = 300;
const BURST_MAX_BYTES = 200 * 1024 * 1024;
const PRUNE_THROTTLE_MS = 5 * 60 * 1000;

const FRAME_NAME_RE = /^\d{8}-\d{6}_d\d+_[A-Za-z0-9._-]+_(?:shot|main|live|timeline|probe)(?:-(?:view|\d+))?\.(?:jpg|png)$/;
const TEMP_NAME_RE = /^tmp-\d+-\d+-\d+\.(?:h264|h265|vf)$/;
const BURST_JPG_RE = /^\d{8}-\d{6}_d\d+_[A-Za-z0-9._-]+_burst(?:-\d+)?\.jpg$/;
const BURST_JSON_RE = /^\d{8}-\d{6}_d\d+_[A-Za-z0-9._-]+_burst(?:-\d+)?\.json$/;

const _lastPruneAt = new Map();
let _tempSeq = 0;

function pad2(n) { return String(n).padStart(2, '0'); }

function stampOf(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`
    + `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function safeToken(v, max = 32, fallback = 'unknown') {
  const s = String(v == null ? '' : v)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, Math.max(1, max));
  return s || fallback;
}

function shortPkg(pkg) {
  const full = safeToken(pkg, 96, '');
  if (!full) return 'unknown';
  const segs = full.split('.').filter(Boolean);
  return safeToken(segs[segs.length - 1] || 'unknown', 24, 'unknown');
}

function safeKind(kind) {
  const k = safeToken(kind, 16, 'shot').toLowerCase();
  return /^(shot|main|live|timeline|probe)$/.test(k) ? k : 'shot';
}

function safeDisplayId(id) {
  const n = Number(id);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/** 截图根目录；默认 ~/.dsh/plugin-screen/shots/，可用 VD_SHOTS_DIR 覆盖。 */
export function shotsRoot() {
  const raw = process.env.VD_SHOTS_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen', 'shots');
  const root = resolve(String(raw));
  if (!String(raw).trim() || root === '/' || /^\/(?:sdcard|storage\/emulated)(?:\/|$)/.test(root)) {
    throw new Error('VD_SHOTS_DIR 不能为空或指向 /、/sdcard、/storage/emulated：' + root);
  }
  return root;
}

export function framesDir() { return join(shotsRoot(), 'frames'); }
export function burstsDir() { return join(shotsRoot(), 'bursts'); }

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

function uniquePath(dir, base, ext) {
  ensureDir(dir);
  let candidate = join(dir, `${base}.${ext}`);
  let n = 1;
  while (existsSync(candidate)) {
    n += 1;
    candidate = join(dir, `${base}-${n}.${ext}`);
  }
  return candidate;
}

/** 可读帧名：YYYYMMDD-HHMMSS_d<id>_<短包名>_<kind>.jpg|png */
export function makeFramePath({ dir, now = Date.now(), kind = 'shot', ext = 'jpg', displayId = 0, pkg = '' } = {}) {
  const d = dir ? resolve(String(dir)) : framesDir();
  const e = String(ext || 'jpg').toLowerCase() === 'png' ? 'png' : 'jpg';
  const k = safeKind(kind);
  const base = `${stampOf(now)}_d${safeDisplayId(displayId)}_${shortPkg(pkg)}_${k}`;
  return uniquePath(d, base, e);
}

/** 可读拼图名：YYYYMMDD-HHMMSS_d<id>_<短包名>_burst.jpg */
export function makeBurstPath({ dir, now = Date.now(), displayId = 0, pkg = '' } = {}) {
  const d = dir ? resolve(String(dir)) : burstsDir();
  const base = `${stampOf(now)}_d${safeDisplayId(displayId)}_${shortPkg(pkg)}_burst`;
  return uniquePath(d, base, 'jpg');
}

/** frames/ 下的临时流/滤镜文件；调用方必须在 finally 里清掉。 */
export function makeTempPath(ext = 'h264') {
  const e = String(ext || '').toLowerCase();
  if (!['h264', 'h265', 'vf'].includes(e)) throw new Error('不支持的临时截图后缀：' + ext);
  const dir = ensureDir(framesDir());
  const now = Date.now();
  let p;
  do {
    _tempSeq += 1;
    p = join(dir, `tmp-${now}-${process.pid}-${_tempSeq}.${e}`);
  } while (existsSync(p));
  return p;
}

/** 手机端临时截图名 → 严格安全路径（无通配符、无路径穿越）。 */
export function remotePath(name) {
  const n = String(name || '');
  if (!n || n === '.' || n === '..' || n.includes('..') || !/^[A-Za-z0-9._-]+$/.test(n)) {
    throw new Error('非法远端截图文件名：' + n);
  }
  return `${REMOTE_SHOT_DIR}/${n}`;
}

export function remoteName(prefix = 'shot', ext = 'png') {
  const e = String(ext || 'png').toLowerCase();
  if (!['png', 'jpg'].includes(e)) throw new Error('非法远端截图后缀：' + ext);
  return `${safeToken(prefix, 16, 'shot')}-${Date.now()}-${process.pid}.${e}`;
}

export function remoteMkdirCmd() { return `mkdir -p ${REMOTE_SHOT_DIR}`; }

function cleanLabel(v) {
  const s = String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);
  return s || null;
}

function cleanAction(action) {
  if (!action) return null;
  if (typeof action === 'string') return cleanLabel(action);
  if (typeof action !== 'object') return null;
  const out = {};
  for (const k of ['kind', 'nx', 'ny', 'nx1', 'ny1', 'nx2', 'ny2']) {
    if (action[k] !== undefined && action[k] !== null) out[k] = action[k];
  }
  return Object.keys(out).length ? out : null;
}

function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
}

function indexFile() { return join(burstsDir(), 'index.jsonl'); }

/** 写拼图 sidecar(.json) + 追加 bursts/index.jsonl；返回落盘信息。 */
export function recordBurstMeta(meta = {}) {
  const givenPath = String(meta.path || '').trim();
  if (!givenPath) return { ok: false, hint: 'recordBurstMeta 缺 path' };
  const path = resolve(givenPath);
  const rawMeta = meta.metaPath ? resolve(String(meta.metaPath)) : path.replace(/\.(?:jpe?g)$/i, '.json');
  const metaPath = rawMeta === path ? `${path}.json` : rawMeta;
  const createdAtMs = (() => {
    if (typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt)) return meta.createdAt;
    const parsed = Date.parse(String(meta.createdAt || ''));
    return Number.isFinite(parsed) ? parsed : Date.now();
  })();
  let bytes = Number(meta.bytes);
  if (!Number.isFinite(bytes) || bytes < 0) {
    try { bytes = statSync(path).size; } catch { bytes = 0; }
  }
  const id = String(meta.id || basename(path).replace(/\.[^.]+$/, '')).trim() || basename(path);
  const rawAction = meta.action && typeof meta.action === 'object' ? meta.action : null;
  const action = cleanAction(meta.action);
  const entry = {
    schema: 1,
    id,
    createdAt: new Date(createdAtMs).toISOString(),
    createdAtMs,
    path,
    metaPath,
    bytes: Math.round(bytes),
    displayId: Number.isFinite(Number(meta.displayId)) ? Number(meta.displayId) : null,
    pkg: meta.pkg ? String(meta.pkg).slice(0, 200) : null,
    activity: meta.activity ? String(meta.activity).slice(0, 300) : null,
    action,
    label: cleanLabel(meta.label != null ? meta.label : (rawAction && rawAction.label)),
    cells: Math.max(0, Math.round(Number(meta.cells) || 0)),
    cols: Math.max(0, Math.round(Number(meta.cols) || 0)),
    rows: Math.max(0, Math.round(Number(meta.rows) || 0)),
    fps: Number.isFinite(Number(meta.fps)) ? Number(meta.fps) : 0,
    durationMs: Math.max(0, Math.round(Number(meta.durationMs ?? meta.spanMs) || 0)),
    sourceKind: String(meta.sourceKind || 'unknown').slice(0, 32),
    cellOffsetsMs: Array.isArray(meta.cellOffsetsMs)
      ? meta.cellOffsetsMs.map(Number).filter(Number.isFinite) : [],
    pinned: meta.pinned === true,
  };
  try {
    atomicWrite(metaPath, JSON.stringify(entry, null, 2) + '\n');
  } catch (e) {
    return { ok: false, hint: `写拼图 sidecar 失败：${e?.message || e}` };
  }
  let indexError = null;
  try {
    mkdirSync(dirname(indexFile()), { recursive: true });
    appendFileSync(indexFile(), JSON.stringify(entry) + '\n', 'utf8');
  } catch (e) {
    indexError = String(e?.message || e);
  }
  return { ok: true, metaPath, indexFile: indexFile(), entry, ...(indexError ? { indexError } : {}) };
}

function isInside(root, file) {
  const rel = relative(resolve(root), resolve(file));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function safeUnlink(root, file, nameRe) {
  if (!isInside(root, file)) return false;
  if (!nameRe.test(basename(file))) return false;
  try {
    if (!lstatSync(file).isFile()) return false;   // 不删目录，也不跟随符号链接删目标
    unlinkSync(file);
    return true;
  } catch { return false; }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function pruneFrames({ now, dryRun, result }) {
  const dir = framesDir();
  const stat = { scanned: 0, deleted: 0, kept: 0, bytes: 0, freedBytes: 0, wouldDelete: [] };
  try { ensureDir(dir); } catch { result.errors.push('frames: mkdir 失败'); return stat; }
  let entries = [];
  try {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile()) continue;
      const isFrame = FRAME_NAME_RE.test(d.name);
      const isTemp = TEMP_NAME_RE.test(d.name);
      if (!isFrame && !isTemp) continue;
      const p = join(dir, d.name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      entries.push({ name: d.name, path: p, mtimeMs: st.mtimeMs, size: st.size, isFrame, isTemp });
    }
  } catch { result.errors.push('frames: 读目录失败'); return stat; }
  entries.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
  const mark = (e, why) => {
    stat.wouldDelete.push({ path: e.path, bytes: e.size, reason: why });
    if (!dryRun) {
      if (safeUnlink(dir, e.path, e.isFrame ? FRAME_NAME_RE : TEMP_NAME_RE)) {
        stat.deleted += 1;
        stat.freedBytes += e.size;
      }
    } else {
      stat.deleted += 1;
    }
  };
  const remainingFrames = [];
  for (const e of entries) {
    if (now - e.mtimeMs > FRAME_TTL_MS) {
      mark(e, e.isTemp ? 'temp-ttl' : 'ttl');
    } else if (e.isFrame) {
      remainingFrames.push(e);
    }
  }
  stat.scanned = entries.length;
  let count = remainingFrames.length;
  let bytes = remainingFrames.reduce((a, e) => a + e.size, 0);
  for (const e of remainingFrames) {
    if (count <= FRAME_MAX_COUNT && bytes <= FRAME_MAX_BYTES) break;
    mark(e, count > FRAME_MAX_COUNT ? 'count' : 'bytes');
    count -= 1;
    bytes -= e.size;
  }
  stat.kept = Math.max(0, count);
  stat.bytes = Math.max(0, bytes);
  return stat;
}

function pruneBursts({ now, dryRun, result }) {
  const dir = burstsDir();
  const stat = { scanned: 0, deleted: 0, kept: 0, bytes: 0, freedBytes: 0, wouldDelete: [], indexCompacted: false };
  try { ensureDir(dir); } catch { result.errors.push('bursts: mkdir 失败'); return stat; }
  const groups = [];
  try {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile() || !BURST_JPG_RE.test(d.name)) continue;
      const p = join(dir, d.name);
      const jsonName = d.name.replace(/\.jpg$/, '.json');
      const jsonPath = join(dir, jsonName);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      let meta = null;
      let jsonSize = 0;
      if (BURST_JSON_RE.test(jsonName) && existsSync(jsonPath)) {
        try {
          const jst = lstatSync(jsonPath);
          if (jst.isFile()) { meta = readJson(jsonPath); jsonSize = jst.size; }
        } catch { /* sidecar 不可读就当没有 */ }
      }
      const created = Number(meta?.createdAtMs) || Date.parse(String(meta?.createdAt || '')) || st.mtimeMs;
      groups.push({
        path: p, jsonPath, name: d.name, jsonName,
        createdAtMs: Number.isFinite(created) ? created : st.mtimeMs,
        bytes: st.size + jsonSize,
        pinned: meta?.pinned === true,
      });
    }
  } catch { result.errors.push('bursts: 读目录失败'); return stat; }
  groups.sort((a, b) => (a.createdAtMs - b.createdAtMs) || a.name.localeCompare(b.name));
  stat.scanned = groups.length;
  const deletedSet = new Set();
  const actuallyDeleted = new Set();
  const mark = (g, why) => {
    if (deletedSet.has(g.path)) return;
    deletedSet.add(g.path);
    stat.wouldDelete.push({ path: g.path, metaPath: g.jsonPath, bytes: g.bytes, reason: why });
    if (!dryRun) {
      let ok = false;
      if (safeUnlink(dir, g.path, BURST_JPG_RE)) {
        ok = true;
        actuallyDeleted.add(resolve(g.path));
        stat.freedBytes += g.bytes;
      }
      // 成对删 sidecar；即使 jpg 已经不在，也尝试清掉配对 json
      if (safeUnlink(dir, g.jsonPath, BURST_JSON_RE)) {
        actuallyDeleted.add(resolve(g.jsonPath));
        if (!ok) ok = true;
      }
      if (ok) stat.deleted += 1;
    } else {
      stat.deleted += 1;
    }
  };
  const remaining = [];
  for (const g of groups) {
    if (!g.pinned && now - g.createdAtMs > BURST_TTL_MS) mark(g, 'ttl');
    else remaining.push(g);
  }
  let count = remaining.length;
  let bytes = remaining.reduce((a, g) => a + g.bytes, 0);
  for (const g of remaining) {
    if (count <= BURST_MAX_COUNT && bytes <= BURST_MAX_BYTES) break;
    if (g.pinned) continue;
    mark(g, count > BURST_MAX_COUNT ? 'count' : 'bytes');
    count -= 1;
    bytes -= g.bytes;
  }
  stat.kept = remaining.filter((g) => !deletedSet.has(g.path)).length;
  stat.bytes = remaining.filter((g) => !deletedSet.has(g.path)).reduce((a, g) => a + g.bytes, 0);
  if (!dryRun && actuallyDeleted.size) {
    try {
      const idx = indexFile();
      if (existsSync(idx)) {
        const lines = readFileSync(idx, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
        const kept = [];
        for (const line of lines) {
          try {
            const e = JSON.parse(line);
            if (e && e.path && actuallyDeleted.has(resolve(String(e.path)))) continue;
            if (e && e.metaPath && actuallyDeleted.has(resolve(String(e.metaPath)))) continue;
            kept.push(line);
          } catch { /* 丢弃坏行 */ }
        }
        atomicWrite(idx, kept.length ? kept.join('\n') + '\n' : '');
        stat.indexCompacted = true;
      }
    } catch { result.errors.push('bursts: index 压缩失败'); }
  }
  return stat;
}

/**
 * 立即执行一次截图清理（显式调用不等节流；start/stop 用 maybePruneShots）。
 * dryRun=true 只统计不删除。
 */
export function pruneShots({ now = Date.now(), dryRun = false } = {}) {
  const root = shotsRoot();
  const result = {
    ok: true, dryRun, now, root,
    frames: null, bursts: null,
    errors: [],
  };
  try {
    result.frames = pruneFrames({ now, dryRun, result });
    result.bursts = pruneBursts({ now, dryRun, result });
    if (!dryRun) _lastPruneAt.set(root, now);
    result.freedBytes = (result.frames.freedBytes || 0) + (result.bursts.freedBytes || 0);
    result.deleted = (result.frames.deleted || 0) + (result.bursts.deleted || 0);
  } catch (e) {
    result.ok = false;
    result.errors.push(String(e?.message || e));
  }
  return result;
}

/** 看门狗/start/stop 用：同一 root 最多每 5 分钟清一次，避免频繁扫盘。 */
export function maybePruneShots({ now = Date.now(), throttleMs = PRUNE_THROTTLE_MS } = {}) {
  let root;
  try { root = shotsRoot(); } catch (e) { return { ok: false, skipped: true, reason: String(e?.message || e) }; }
  const last = _lastPruneAt.get(root) || 0;
  if (last && now - last < throttleMs) {
    return { ok: true, skipped: true, reason: 'throttled', root, lastPruneAt: last };
  }
  return pruneShots({ now });
}
