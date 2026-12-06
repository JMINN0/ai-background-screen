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
import { mkdirSync, readFileSync, renameSync, writeFileSync, statSync, rmdirSync } from 'node:fs';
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
export async function setMode(displayId, overlay) {
  const id = Number(displayId);
  if (!id) return { ok: false, hint: '缺 displayId' };
  let locked = false;
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    /* **用 mkdir 当锁**（2026-12-05 审查后改）。
     * 文件锁存 pid 在多进程下不可靠：A 持有锁时 B 看到 pid 活着不会接管，
     * 但超过 10 秒 B 就把它当陈旧锁删掉，A、B 同时写，后写的覆盖先写的。
     * mkdir 是原子的，且「目录存在」本身就是锁，不需要判断持有者死活。 */
    const deadline = Date.now() + 3000;
    while (true) {
      try {
        mkdirSync(LOCK);
        locked = true;
        break;
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e;
        // 陈旧锁：持有者崩溃留下的目录，超过 10 秒就接管
        try {
          if (Date.now() - statSync(LOCK).mtimeMs > 10000) {
            rmdirSync(LOCK);
            continue;
          }
        } catch { /* 刚被别人删掉，直接重试 */ }
        if (Date.now() > deadline) return { ok: false, hint: '锁被占用' };
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    const doc = readDoc();
    /* 顺手清理：displayId 是递增的，旧条目只会越积越多，
     * 而 id 会被系统复用 —— 留着旧记录会让新屏静默继承旧意图（2026-12-05 审查指出）。
     * 7 天没更新的条目直接丢掉。 */
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    for (const [k, v] of Object.entries(doc.screens)) {
      if (!v || !v.updatedAt || v.updatedAt < cutoff) delete doc.screens[k];
    }
    doc.screens[String(id)] = { overlay: Boolean(overlay), updatedAt: Date.now() };
    const tmp = `${FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(doc));
    renameSync(tmp, FILE);
    return { ok: true, displayId: id, overlay: Boolean(overlay) };
  } catch (e) {
    return { ok: false, hint: String(e?.message || e).slice(0, 60) };
  } finally {
    if (locked) { try { rmdirSync(LOCK); } catch { /* ignore */ } }
  }
}

/** 这块屏该不该有窗口：显式记录优先，没记录就按默认 true（兼容旧行为）。 */
export function wantsOverlay(displayId) {
  const m = getMode(displayId);
  return m === null ? true : m;
}

/** 这块屏关掉了：删掉它的记录，避免 displayId 复用时继承旧意图。 */
export async function deleteMode(displayId) {
  const id = Number(displayId);
  if (!id) return { ok: false };
  /* 和 setMode 走同一把目录锁：不加锁的读-改-写会和并发的 setMode 互相覆盖
   *（2026-12-06 审查指出）。 */
  let locked = false;
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    const deadline = Date.now() + 3000;
    while (true) {
      try { mkdirSync(LOCK); locked = true; break; } catch (e) {
        if (e?.code !== 'EEXIST') throw e;
        try {
          if (Date.now() - statSync(LOCK).mtimeMs > 10000) { rmdirSync(LOCK); continue; }
        } catch { /* 刚被删 */ }
        if (Date.now() > deadline) return { ok: false, hint: '锁被占用' };
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const doc = readDoc();
    if (doc.screens[String(id)]) {
      delete doc.screens[String(id)];
      const tmp = `${FILE}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(doc));
      renameSync(tmp, FILE);
    }
    return { ok: true };
  } catch { return { ok: false }; }
  finally { if (locked) { try { rmdirSync(LOCK); } catch { /* ignore */ } } }
}
