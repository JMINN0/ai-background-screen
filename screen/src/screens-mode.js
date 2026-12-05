/**
 * 每块屏的窗口意图 —— 「这块屏该不该有悬浮窗」。
 *
 * 为什么单独一个文件：
 * - 不能用 stream.json：它有 3 个写者，都是读-改-写，会互相覆盖。
 * - 不能用 pool.json：它只覆盖池里的屏，`vdisplay_start` 建的普通屏不在里面。
 * - vdisplay.json 是按 screenId 槽位、按字段合并的，语义复杂，不该再挂一个开关。
 *
 * 形态：{ version: 1, screens: { "<displayId>": { overlay: bool, updatedAt: number } } }
 * displayId 会变（重建就换号），所以查不到时由调用方决定默认值，
 * 这里不擅自返回 false。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

const FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen', 'screens.json');
const LOCK = FILE + '.lock';

function readDoc() {
  try {
    const j = JSON.parse(readFileSync(FILE, 'utf8'));
    if (j && j.screens && typeof j.screens === 'object') return j;
  } catch { /* 没有或坏了 */ }
  return { version: 1, screens: {} };
}

/** @returns {boolean|null} null = 没有记录（调用方按默认处理） */
export function getMode(displayId) {
  const id = Number(displayId);
  if (!id) return null;
  const e = readDoc().screens[String(id)];
  return e && typeof e.overlay === 'boolean' ? e.overlay : null;
}

/** 记录这块屏的窗口意图。失败不抛：宁可丢记录，也不能挡住建屏。 */
export function setMode(displayId, overlay) {
  const id = Number(displayId);
  if (!id) return { ok: false, hint: '缺 displayId' };
  const lockPath = LOCK;
  let locked = false;
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    try {
      const fd = writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      locked = true;
    } catch (e) {
      if (e?.code !== 'EEXIST') return { ok: false, hint: String(e?.message || e).slice(0, 60) };
      // 陈旧锁（持有者已死或太老）就接管
      let stale = false;
      try {
        const pid = Number(readFileSync(lockPath, 'utf8')) || 0;
        try { if (pid) process.kill(pid, 0); else stale = true; } catch { stale = true; }
        if (!stale && Date.now() - statSync(lockPath).mtimeMs > 10000) stale = true;
      } catch { stale = true; }
      if (!stale) return { ok: false, hint: '锁被占用' };
      try { unlinkSync(lockPath); } catch { /* ignore */ }
      writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      locked = true;
    }

    const doc = readDoc();
    doc.screens[String(id)] = { overlay: Boolean(overlay), updatedAt: Date.now() };
    const tmp = `${FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(doc));
    renameSync(tmp, FILE);
    return { ok: true, displayId: id, overlay: Boolean(overlay) };
  } catch (e) {
    return { ok: false, hint: String(e?.message || e).slice(0, 60) };
  } finally {
    if (locked) { try { unlinkSync(LOCK); } catch { /* ignore */ } }
  }
}

/** 这块屏该不该有窗口：显式记录优先，没记录就按默认 true（兼容旧行为）。 */
export function wantsOverlay(displayId) {
  const m = getMode(displayId);
  return m === null ? true : m;
}
