/**
 * 分类诊断日志 —— 记录「哪条路径真的跑过、跑了几次」。
 *
 * 为什么需要：悬浮窗「用着就消失」排查了多轮，根因始终定不死，
 * 因为 logcat 会滚掉、状态文件会被覆盖，事后什么证据都不剩。
 * 这里把关键路径的每次发生都按类别追加到文件，事后能按类别数出次数。
 *
 * 设计取舍：
 * - **永不抛异常**：诊断日志绝不能影响被测功能。
 * - **同步追加**：一次写一行，简单可靠；调用点都在低频路径上。
 * - **自动轮转**：超过 MAX_BYTES 就移到 <file>.1，只留两份，不会无限涨。
 * - **可关**：DSH_DIAG=0 时全部变成空操作。
 *
 * 用法：
 *   import { diag } from './diaglog.mjs';
 *   diag('overlay', 'stop', { port: 38826 });
 *   node bin/diag.mjs summary     # 按类别计数
 *   node bin/diag.mjs tail 20     # 最近 20 条
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 固定类别集合。新增类别要加到这里，摘要才能稳定显示。 */
export const CATEGORIES = [
  'screen',    // 建屏 / 关屏 / 重启编码器
  'overlay',   // 悬浮窗的起停
  'port',      // 端口分配、漂移
  'framesrv',  // 取帧服务的起停
  'stream',    // 推流状态
  'state',     // 状态文件读写、合并、墓碑
  'daemon',    // 后台守护进程：启动、空闲退出、关闭
  'watchdog',  // 看门狗：探测、重建、熔断
  'error',     // 明确的失败
];

/* 硬上限：单文件 1MB，最多留两份（当前 + 1 份轮转）= 2MB 封顶。
 * 为什么这么小：曾经有过一个日志忘了关，半个多月涨到 200GB 的事故。
 * 所有屏共用这一份日志（按类别区分），不按屏分文件，否则开 10 块屏就是 10 倍。 */
const MAX_BYTES = 1024 * 1024;
/* 单条附带数据的上限：日志是给 AI 读线索的，不是存全文的。 */
const MAX_DATA_CHARS = 300;

export function diagDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen');
}

export function diagFile() {
  return join(diagDir(), 'diag.jsonl');
}

function enabled() {
  return String(process.env.DSH_DIAG ?? '1') !== '0';
}

/**
 * 记一条。
 * @param {string} cat 类别，见 CATEGORIES
 * @param {string} msg 事件名，短、可枚举，比如 'start' / 'stop' / 'drift'
 * @param {object} [data] 附带数据，必须小且可 JSON 化（不要放密钥、不要放大段文本）
 */
export function diag(cat, msg, data) {
  if (!enabled()) return;
  try {
    const dir = diagDir();
    mkdirSync(dir, { recursive: true });
    const file = diagFile();
    try {
      if (existsSync(file) && statSync(file).size > MAX_BYTES) {
        renameSync(file, file + '.1');
      }
    } catch { /* 轮转失败就不轮转，继续写 */ }
    const entry = { t: Date.now(), pid: process.pid, cat, msg };
    if (data && typeof data === 'object') {
      /* 截断：防止一次把整段 dumpsys / 大对象写进去撑爆上限。 */
      let d = data;
      try {
        const str = JSON.stringify(data);
        if (str && str.length > MAX_DATA_CHARS) d = { truncated: str.slice(0, MAX_DATA_CHARS) };
      } catch { d = { note: 'unserializable' }; }
      entry.d = d;
    }
    appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch { /* 诊断日志永不抛 */ }
}

/** 读回全部条目（最多读 MAX_BYTES 的两份）。 */
export function readDiag({ includeRotated = true } = {}) {
  const out = [];
  const files = includeRotated ? [diagFile() + '.1', diagFile()] : [diagFile()];
  for (const f of files) {
    try {
      if (!existsSync(f)) continue;
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { /* 半截行忽略 */ }
      }
    } catch { /* ignore */ }
  }
  return out;
}

/** 按类别（和类别内事件名）计数。 */
export function diagSummary(opts) {
  const entries = readDiag(opts);
  const byCat = {};
  for (const c of CATEGORIES) byCat[c] = { total: 0, events: {} };
  for (const e of entries) {
    if (!byCat[e.cat]) byCat[e.cat] = { total: 0, events: {} };
    byCat[e.cat].total += 1;
    byCat[e.cat].events[e.msg] = (byCat[e.cat].events[e.msg] || 0) + 1;
  }
  const first = entries[0]?.t || 0;
  const last = entries[entries.length - 1]?.t || 0;
  return { count: entries.length, first, last, byCat };
}
