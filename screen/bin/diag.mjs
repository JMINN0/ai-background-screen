#!/usr/bin/env node
/**
 * 诊断日志的命令行入口。
 *
 *   node bin/diag.mjs summary          按类别统计（每类多少次、各事件几次）
 *   node bin/diag.mjs tail [N]         最近 N 条（默认 20）
 *   node bin/diag.mjs cat <类别> [N]    只看某一类
 *   node bin/diag.mjs clear            清空（含轮转文件）
 *
 * 目的：悬浮窗「用着就消失」这类问题，事后能看出到底哪条路径跑过。
 */
import { diagSummary, readDiag, diagFile, CATEGORIES } from '../src/diaglog.mjs';
import { rmSync } from 'node:fs';

const [cmd, a1, a2] = process.argv.slice(2);
const fmtTime = (t) => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '-');
const fmtEntry = (e) => {
  const d = e.d ? ' ' + JSON.stringify(e.d) : '';
  return `${fmtTime(e.t)}  ${String(e.cat).padEnd(9)} ${String(e.msg).padEnd(14)} pid=${e.pid}${d}`;
};

if (cmd === 'summary' || !cmd) {
  const s = diagSummary();
  console.log(`诊断日志：${diagFile()}`);
  console.log(`共 ${s.count} 条，时间 ${fmtTime(s.first)} → ${fmtTime(s.last)}`);
  console.log('─'.repeat(58));
  for (const cat of CATEGORIES) {
    const v = s.byCat[cat];
    if (!v || !v.total) continue;
    const ev = Object.entries(v.events).map(([k, n]) => `${k}×${n}`).join('  ');
    console.log(`${cat.padEnd(9)} ${String(v.total).padStart(4)} 条   ${ev}`);
  }
  const empty = CATEGORIES.filter((c) => !s.byCat[c]?.total);
  if (empty.length) console.log(`（没有记录：${empty.join(', ')}）`);
} else if (cmd === 'tail') {
  const n = Number(a1) || 20;
  for (const e of readDiag().slice(-n)) console.log(fmtEntry(e));
} else if (cmd === 'cat') {
  const cat = String(a1 || '');
  const n = Number(a2) || 50;
  const list = readDiag().filter((e) => e.cat === cat).slice(-n);
  if (!list.length) console.log(`没有类别「${cat}」的记录。可用：${CATEGORIES.join(', ')}`);
  for (const e of list) console.log(fmtEntry(e));
} else if (cmd === 'clear') {
  rmSync(diagFile(), { force: true });
  rmSync(diagFile() + '.1', { force: true });
  console.log('已清空');
} else {
  console.error(`未知命令：${cmd}\n可用：summary / tail [N] / cat <类别> [N] / clear`);
  process.exit(1);
}
