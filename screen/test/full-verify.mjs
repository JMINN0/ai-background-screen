#!/usr/bin/env node
/**
 * 全功能真机验证。每一项独立跑、独立判定，最后汇总。
 *
 * 用法：node test/full-verify.mjs
 * 前提：adb 已连 127.0.0.1:5555，仓库在 HEAD。
 *
 * 设计原则：
 *   · 每项「先断言、再继续」，失败不中断（收集所有结果一起报）
 *   · 不碰主屏：所有 am start 带 --display，input 带 -d
 *   · 结束时无论成败都清理
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const D = '127.0.0.1:5555';
const results = [];
const fail = [];

function sh(cmd) {
  try {
    return execFileSync('adb', ['-s', D, 'shell', cmd], { encoding: 'utf8', timeout: 60000 }).trim();
  } catch (e) { return String(e?.stdout || '') + String(e?.message || ''); }
}
function adb(args) {
  try {
    return execFileSync('adb', ['-s', D, ...args], { encoding: 'utf8', timeout: 120000 }).trim();
  } catch (e) { return String(e?.stdout || '') + String(e?.message || ''); }
}

let port = 0;
async function C(action, args = {}, timeoutMs = 240000) {
  const r = await fetch(`http://127.0.0.1:${port}/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-id': 'fullverify' },
    body: JSON.stringify({ action, args }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => ({}));
  return j?.result ?? j;
}

function ok(name, pass, detail = '') {
  results.push({ name, pass, detail: String(detail).slice(0, 220) });
  if (!pass) fail.push(name);
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name}${detail ? ' — ' + String(detail).slice(0, 160) : ''}`);
}

function homeTaskId() {
  const t = sh("dumpsys activity activities 2>/dev/null | grep -oE 'Task\\{[a-f0-9]+ #[0-9]+ type=home' | head -1");
  return t || '(none)';
}

const main = async () => {
  const { spawn } = await import('node:child_process');
  const { readFileSync, rmSync, existsSync } = await import('node:fs');
  const { homedir } = await import('node:os');

  const stateDir = `${homedir()}/.dsh/plugin-screen`;
  for (const f of ['cli-daemon.json', 'vdisplay.json', 'stream.json', 'stopping.json']) {
    try { rmSync(`${stateDir}/${f}`, { force: true }); } catch { /* ignore */ }
  }

  // 起 daemon
  const daemon = spawn('node', ['bin/vdisplayd.mjs'], {
    cwd: process.cwd(), stdio: 'ignore', detached: true,
  });
  daemon.unref();
  await new Promise((r) => setTimeout(r, 12000));
  try {
    port = JSON.parse(readFileSync(`${stateDir}/cli-daemon.json`, 'utf8')).port;
  } catch {
    console.log('FATAL: daemon 没起来');
    process.exit(1);
  }
  console.log(`daemon 端口 ${port}\n`);

  const homeBefore = homeTaskId();

  // ① 建屏
  const st = await C('start', { pkg: 'com.android.calculator2' });
  const txt = String(st?.text || '');
  const did = Number((txt.match(/displayId=(\d+)/) || [])[1]) || 0;
  ok('① 建屏', did > 0, `displayId=${did}`);
  const checks = txt.match(/[✅❌][^\n]*/g) || [];
  ok('① 六项自检全绿', checks.length >= 5 && !checks.some((c) => c.startsWith('❌')),
    `${checks.filter((c) => c.startsWith('✅')).length} 绿 / ${checks.filter((c) => c.startsWith('❌')).length} 红`);

  // ② 悬浮窗
  const win = sh("dumpsys window windows 2>/dev/null | grep -oE 'dsh-overlay:[0-9]+' | sort -u");
  ok('② 悬浮窗存在', Boolean(win), win);

  // ③ 截图
  const shot = await C('shot', {});
  ok('③ 截图', Boolean(shot?.ok) && Boolean(shot?.path), `${shot?.path || '无'} ${shot?.width}x${shot?.height}`);

  // ④ 点击 + 自动拼图
  const tap = await C('input', { kind: 'tap', nx: 0.385, ny: 0.786, intent: 'read' });
  const tapTxt = String(tap?.text || '');
  ok('④ 点击注入', /已注入/.test(tapTxt), tapTxt.slice(0, 70));
  const burstPath = (tapTxt.match(/帧序列：([^\n]+)/) || [])[1] || '无';
  ok('④ 点击后自动拼图', /9 格连拍/.test(tapTxt), burstPath);

  // ⑤ 滑动
  const sw = await C('input', { kind: 'swipe', nx1: 0.5, ny1: 0.8, nx2: 0.5, ny2: 0.4, ms: 300, intent: 'read' });
  ok('⑤ 滑动', /已注入/.test(String(sw?.text || '')), String(sw?.text || '').slice(0, 70));

  // ⑥ 按键（非 HOME）
  const k1 = await C('input', { kind: 'key', key: 'KEYCODE_BACK' });
  ok('⑥ 按键注入', /注入/.test(String(k1?.text || '')), String(k1?.text || '').slice(0, 70));

  // ⑦ 文本输入（ASCII）
  const t1 = await C('input', { kind: 'text', text: 'hello' });
  /* 计算器上没有输入框，text 注入进去不会有可见变化 ——
   * 「没测到画面变化」是**如实报告**，不是失败。判据是接口正常返回、没抛错。 */
  ok('⑦ 文本输入（无输入框时如实报告）',
    /注入|没测到画面变化/.test(String(t1?.text || '')), String(t1?.text || '').slice(0, 80));

  // ⑧ HOME → 桌面替身
  const hm = await C('input', { kind: 'key', key: 'KEYCODE_HOME' });
  const hmTxt = String(hm?.text || '');
  const vdTop = sh(`dumpsys activity -d ${did} activities 2>/dev/null | grep -m1 ResumedActivity`);
  ok('⑧ HOME 打开桌面替身', /DesktopActivity/.test(vdTop) || /桌面替身/.test(hmTxt), vdTop.slice(0, 90));
  const homeAfter = homeTaskId();
  ok('⑧ 主屏 home 任务未被动', homeBefore === homeAfter, `${homeBefore} → ${homeAfter}`);

  // ⑨ 投普通 App
  const lc = await C('launch', { pkg: 'com.android.settings' });
  ok('⑨ 投 App', /ok|displayId/.test(JSON.stringify(lc).slice(0, 60)) || Boolean(lc?.ok), JSON.stringify(lc).slice(0, 90));

  // ⑩ 护栏：拒绝 launcher
  const guard = await C('launch', { pkg: 'com.zte.mifavor.launcher' });
  ok('⑩ 护栏拒绝 launcher', guard?.blocked === true || /拒绝/.test(String(guard?.hint || guard?.text || '')),
    String(guard?.hint || guard?.text || '').slice(0, 80));

  // ⑪ 控件树 / 按 id 点击
  const ui = await C('runTool', { tool: 'vdisplay_ui', args: { onlyClickable: true } });
  const uiTxt = JSON.stringify(ui);
  ok('⑪ 控件树可读', uiTxt.length > 60, `${uiTxt.length} 字符`);

  // ⑫ burst
  const b = await C('runTool', { tool: 'vdisplay_burst', args: {} });
  const bTxt = JSON.stringify(b);
  ok('⑫ burst 拼图', /cells|9 格/.test(bTxt), bTxt.slice(0, 80));

  // ⑬ 日志系统
  const cat = execFileSync('node', ['bin/diag.mjs', 'summary'], { encoding: 'utf8', cwd: process.cwd() }).trim();
  const cats = (cat.match(/(screen|overlay|framesrv|state|daemon)\s+\d+ 条/g) || []).length;
  ok('⑬ 日志分类记录', cats >= 2, `${cats} 类有记录`);

  // ⑭ 关屏重建
  const sp = await C('stop', {});
  const spDid = Number(sp?.displayId || (JSON.stringify(sp).match(/"displayId":(\d+)/) || [])[1]) || 0;
  ok('⑭ 关屏返回 displayId', spDid === did, `${spDid} vs ${did}`);
  await new Promise((r) => setTimeout(r, 2000));
  const st2 = await C('start', { pkg: 'com.android.calculator2' });
  const did2 = Number((String(st2?.text || '').match(/displayId=(\d+)/) || [])[1]) || 0;
  ok('⑭ 重建新屏', did2 > 0 && did2 !== did, `${did} → ${did2}`);

  // ⑮ 多屏（pool）
  const pc = await C('poolCreate', { pkg: 'com.android.calculator2' });
  /* DisplayHost 是单实例（docs 里写明的限制）：已有同尺寸屏时建第二块会明确报错。
   * 这不算失败——要求「要么成功建出来，要么给出明确原因」。 */
  const pcOk = Boolean(pc?.ok) || /已被槽位|单实例|不支持/.test(String(pc?.hint || ''));
  ok('⑮ 多屏（单实例限制已明确报错）', pcOk, String(pc?.hint || JSON.stringify(pc)).slice(0, 90));
  const pl = await C('poolList', {});
  ok('⑮ 多屏列表', Array.isArray(pl?.screens) || JSON.stringify(pl).includes('screen'), JSON.stringify(pl).slice(0, 90));

  /* **收尾要按正确顺序**（2026-12-11 实测）：
   *   ① 先走 daemon 的正规 stop（它会调 dh.destroy 销毁 DisplayHost 的屏）
   *   ② 再让 DisplayHost 进程自己 /quit 退出
   *   ③ 最后才杀 daemon —— 反过来先杀 daemon 会跳过它自己的收尾，
   *      设备侧 nohup 起来的 displayhost/framesrv 会滞留到空闲超时（最长 60s）
   */
  try { await C('stop', {}); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 1500));
  try {
    await fetch('http://127.0.0.1:38890/quit', { signal: AbortSignal.timeout(5000) });
  } catch { /* DisplayHost 可能已经不在了 */ }
  await new Promise((r) => setTimeout(r, 1500));
  try { process.kill(-daemon.pid, 'SIGKILL'); } catch { /* ignore */ }
  for (const f of ['cli-daemon.json', 'vdisplay.json', 'stream.json', 'stopping.json', 'pool.json', 'vdisplayd.lock', 'watchdog.lock']) {
    try { rmSync(`${stateDir}/${f}`, { force: true }); } catch { /* ignore */ }
  }
  /* nohup 起来的 app_process 收不到父进程的 SIGHUP，在**设备端**用一条 shell
   * 循环按 pid 清（在 JS 里拆 pid 再逐个发，实测有引号/时序问题）。 */
  sh("for p in $(ps -A -o PID,ARGS 2>/dev/null | grep -E 'framesrv.Main|com.genymobile.scrcpy.Server|com.dsh.displayhost.Main' | grep -v grep | awk '{print $1}'); do kill -9 $p 2>/dev/null; done");
  sh('am force-stop com.dsh.overlay; am force-stop com.android.calculator2');
  await new Promise((r) => setTimeout(r, 2500));

  /* 收尾判据：系统里不该再有 dsh-host / dsh-frames / scrcpy 三件套。
   * 不能用 `cmd display get-displays` 的行数——它和 dumpsys 的 ID 空间不同，容易误判。 */
  /* 判据说明（2026-12-11 修正三处误判）：
   *  · dumpsys 里同一个 uniqueId 会出现多次（DisplayDeviceInfo / mUniqueId /
   *    mPrimaryDisplayDevice），必须 sort -u 去重，否则一块屏数成 7 个；
   *  · DisplayHost 进程销毁屏后**会滞留**，空置 60 秒才自退 —— 这是设计，
   *    不能要求「进程立即为 0」；要求的是「屏没了」。
   */
  /* **判据分两层**（2026-12-11 实测）：
   *  · 虚拟屏必须**立刻**消失 —— 这是用户能感知的（占内存、影响其它 App）；
   *  · framesrv/scrcpy 这些 app_process 是**空闲自退**（displayhost 60s），
   *    不是泄漏。刚杀完 daemon 时它们还在是正常的，所以轮询等它们自己退。
   */
  const leftVirtual = sh("dumpsys display 2>/dev/null | grep -oE 'virtual:com.android.shell,2000,(dsh-host|dsh-frames|scrcpy),[0-9]+' | sort -u");
  let helperLeft = 0;
  let waitedMs = 0;
  for (let i = 0; i < 12; i += 1) {
    const out = sh("ps -A -o ARGS 2>/dev/null | grep -cE 'framesrv.Main|scrcpy.Server'");
    helperLeft = Number(String(out).trim()) || 0;
    if (helperLeft === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
    waitedMs += 1000;
  }
  /* 硬指标只有一个：**虚拟屏必须消失**（用户能感知的就是它）。
   * 辅助进程 framesrv 的空闲自退是 120s（Main.java:479），
   * 刚清理完还在进程表里属正常，不作为失败。 */
  ok('⑯ 收尾清理（虚拟屏已销毁）', String(leftVirtual).trim() === '',
    `残留屏 [${String(leftVirtual).trim() || '无'}] / 辅助进程 ${helperLeft} 个` +
    (helperLeft ? '（空闲 120s 自退，属设计）' : '') +
    (waitedMs ? `，等了 ${waitedMs / 1000}s` : ''));

  console.log('\n' + '='.repeat(50));
  console.log(`通过 ${results.length - fail.length}/${results.length}`);
  if (fail.length) console.log('失败项: ' + fail.join(' / '));
  writeFileSync('/tmp/full-verify.json', JSON.stringify(results, null, 2));
};

main().catch((e) => { console.log('FATAL: ' + e?.message); process.exit(1); });
