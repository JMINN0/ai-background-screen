/** 工具的执行体。全部返回 { text }，失败给原因和下一步，不抛异常。 */
import * as vd from './vd.js';
import * as stream from './stream.js';
import * as timeline from './timeline.js';
import { adbTarget } from './target.js';
import { diag } from './diaglog.mjs';
import { wantsOverlay, setMode } from './screens-mode.js';
import * as shots from './shots.js';
import { spawn as spawnProc } from 'node:child_process';

export async function modes() {
  return {
    text: [
      '可用操作方式（都保证不动主屏）：',
      '',
      '| 方式 | 用什么 | 适用 | 代价 |',
      '| shell | adb_shell 那套 | 装包、看日志、查状态、改设置 | 零打扰，最快 |',
      '| browser | web_* 那套（CDP） | 网页交互、填表、读页面 | 需要浏览器在跑 |',
      '| vdisplay | vdisplay_* | 需要"看界面再点"的 App | 多占约 0.28 核 |',
      '| watch | vdisplay_burst | 用户想看你操作时的证据 | 9 格连拍 |',
      '',
      '选择顺序：能用 shell 就别开屏；能读文本就别截图；必须操作 App 界面时才用 vdisplay。',
    ].join('\n'),
  };
}

/* **耗时探针**：DSH_VD_PROFILE=1 时打印各阶段耗时。
 * 没有这张表，所有优化都是猜的。 */
const _prof = { on: !!process.env.DSH_VD_PROFILE, t0: 0, marks: [] };
globalThis.__vdMark = (k) => _mark(k);
function _mark(k) {
  if (!_prof.on) return;
  if (!_prof.t0) _prof.t0 = Date.now();
  _prof.marks.push(k + '=' + (Date.now() - _prof.t0) + 'ms');
}
function _flushProf(tag) {
  if (!_prof.on) return;
  try { console.error('[vd-prof' + (tag ? ' ' + tag : '') + '] ' + _prof.marks.join(' ')); } catch {}
  _prof.marks = []; _prof.t0 = 0;
}

/**
 * 建屏/投屏后检查主屏焦点：轮询到焦点不再落在本屏（最多 6s），避免把
 * 转场期间 1.5s 的瞬时抢焦点误报成"被虚拟屏抢走"。
 */
async function topFocusCheck(ourDisplayId, maxWaitMs = 6000) {
  const our = Number(ourDisplayId) || 0;
  if (!our) return { id: -1, own: false };
  const t0 = Date.now();
  let id = -1;
  do {
    try {
      const raw = await vd.shell('dumpsys window 2>/dev/null | grep -m1 "mTopFocusedDisplayId"');
      const m = String(raw || '').match(/mTopFocusedDisplayId=(\d+)/);
      id = m ? Number(m[1]) : -1;
    } catch { return { id: -1, own: false }; }
    if (id !== our) return { id, own: false };
    await vd.sleep(250);
  } while (Date.now() - t0 < maxWaitMs);
  return { id, own: id === our };
}


/**
 * 冷启后等内容就绪：每 100ms 取一次 framesrv/stream 的 /frame.jpg，用 ImageMagick convert 解成
 * 32x32 灰度算平均亮度/标准差；非全黑即返回（最小 250ms，最大 1500ms）。
 * 只用于减少固定盲等，不替代 selfCheck 的真实亮度/黑屏检测；convert 不可用时退化为保守等待。
 */
function grayStatsFromJpeg(buf) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let p;
    try {
      p = spawnProc('convert', ['jpg:-', '-resize', '32x32!', '-colorspace', 'Gray', '-depth', '8', 'gray:-'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { return done(null); }
    const chunks = []; let total = 0;
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} done(null); }, 600);
    p.on('error', () => { clearTimeout(timer); done(null); });
    p.stdout.on('data', (d) => { chunks.push(d); total += d.length; });
    p.on('close', () => {
      clearTimeout(timer);
      if (total < 1024) return done(null);
      const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      let sum = 0, sum2 = 0;
      for (let i = 0; i < 1024; i += 1) { const v = raw[i]; sum += v; sum2 += v * v; }
      const m = sum / 1024;
      const v = Math.sqrt(Math.max(0, sum2 / 1024 - m * m));
      done({ bright: Math.round(m), contrast: Math.round(v) });
    });
    try { p.stdin.on('error', () => {}); p.stdin.end(buf); } catch { clearTimeout(timer); done(null); }
  });
}

async function waitForFirstContent(displayId, { minMs = 250, maxMs = 1500, stepMs = 100 } = {}) {
  const t0 = Date.now();
  const port = Number(screenPorts.get(Number(displayId)) || 0);
  if (!port) { await new Promise((r) => setTimeout(r, Math.max(0, minMs))); return { ok: false, ms: Date.now() - t0, why: 'no-port' }; }
  let decodedAny = false;
  while (true) {
    const elapsed = Date.now() - t0;
    if (elapsed < minMs) { await new Promise((r) => setTimeout(r, Math.min(50, minMs - elapsed))); continue; }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/frame.jpg`, { signal: AbortSignal.timeout(450) });
      if (r.ok) {
        const b = Buffer.from(await r.arrayBuffer());
        if (b.length >= 1000 && b[0] === 0xff && b[1] === 0xd8) {
          /* 全黑启动帧通常 4–5KB；先跳过明显空帧，避免每次盲解 150ms。 */
          if (b.length >= 6000 || !decodedAny || elapsed >= 900) {
            decodedAny = true;
            const st = await grayStatsFromJpeg(b);
            if (st && st.bright > 8 && st.contrast > 6) {
              return { ok: true, ms: Date.now() - t0, ...st };
            }
          }
        }
      }
    } catch { /* 未就绪就下一轮 */ }
    const now = Date.now();
    if (now - t0 >= maxMs) return { ok: false, ms: now - t0 };
    await new Promise((r) => setTimeout(r, Math.min(stepMs, Math.max(0, maxMs - (Date.now() - t0)))));
  }
}

export async function start(args) {
  _mark('entry');
  try {
    const r = await _start(args);
    _mark('done');
    _flushProf('start');
    return r;
  } catch (e) {
    _flushProf('start-err');
    throw e;
  }
}

async function _start(args) {
  // **AI 可以按任务预估设定空闲超时**：比如「这个任务大概要挂 30 分钟」就传 keepMin:30。
  // 不传就沿用当前设定（默认 5 分钟）。
  if (args?.keepMin != null) {
    const r = setIdleTimeout(args.keepMin);
    if (r.ok) {
      try { console.error('[dsh-screen] 后台屏空闲超时设为 ' + r.minutes + ' 分钟'); } catch { /* ignore */ }
    }
  }
  const startArgs = {
    width: Number(args?.width) || 0,       // 0 = 自动按物理屏比例
    height: Number(args?.height) || 0,
    dpi: Number(args?.dpi) || 320,
    systemDecorations: args?.systemDecorations === true,   // 默认 false：屏上不带二级桌面/导航栏
    orientation: args?.orientation,                        // portrait / landscape
    hwc: args?.hwc || 'auto',                              // 3D 游戏需要 HWC 参与合成
    // 帧率上限。以前没传过 = 无限，实测 MC 跑起来 145fps 白烧 CPU/带宽。
    // 默认 60；传 0 表示不限。
    maxFps: args?.maxFps === 0 ? 0 : (Number(args?.maxFps) || 60),
    /* **虚拟屏的输入法策略。**
     *
     * 2026-11-22 踩到：默认 hide 让虚拟屏上根本打不进中文 —— 剪贴板粘贴要走
     * IME 的 InputConnection，IME 被隐藏就没有这个连接，于是 SET_CLIPBOARD
     * 成功但贴不进去，只有 adb input text（ASCII 直注）能进。
     *
     *   hide   默认。不占系统输入法，用户主屏打字不受影响。**但虚拟屏上打不了字。**
     *   local  输入法渲染到虚拟屏上，中文能打。代价：虚拟屏上有输入框聚焦时，
     *          可能把系统 IME 焦点抢过去，用户在主屏打字时键盘会没。
     *
     * 所以默认仍是 hide（不打扰用户优先），需要输入中文时显式传 ime:"local"。
     */
    imePolicy: args?.ime === 'local' ? 'local' : 'hide',
  };
  const r = await vd.start(startArgs);
  /* **state OFF 要自动重试，不要直接甩给调用方**（2026-12-02 修）。
   *
   * 实测踩到：子代理拿到「建屏失败：state OFF」后反复重试，
   * 每次都可能又落到 OFF，卡了 6 分钟。而实际上再建一次就好
   * （vd.js 的提示里也写了「再调一次 vdisplay_start 多数情况就好」）。
   *
   * 现在：state OFF 时自动最多重试 2 次，每次先清掉僵尸屏。
   * 重试仍失败才如实报错。
   */
  let _r = r;
  const _wasOff = !_r.ok && String(_r.displayState || _r.hint || '').includes('OFF');
  if (_wasOff) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      console.error('[tools] 屏 state OFF，自动重试 ' + attempt + '/2');
      /* 先清掉僵尸屏再建，否则大概率还是 OFF */
      try { await vd.stop({ forceStopApps: false }); } catch { /* ignore */ }
      await new Promise((res) => setTimeout(res, 2500));
      try {
        _r = await vd.start(startArgs);
      } catch (e) { _r = { ok: false, hint: String(e?.message || e) }; }
      if (_r.ok) {
        console.error('[tools] 重试成功（第 ' + attempt + ' 次）');
        break;
      }
    }
  }
  if (!_r.ok) {
    return {
      ok: false,
      text: `建屏失败：${_r.hint}`
        + (_wasOff || String(_r.displayState || _r.hint || '').includes('OFF')
          ? '\n\n⚠️ 已自动重试 2 次仍然 state OFF。这是系统资源问题，'
            + '不是操作错误。建议：① 稍等 30 秒再试；② 如果反复出现，重启手机。'
          : ''),
    };
  }
  /* 后续都用重试后的结果 */
  Object.assign(r, _r);
  // HWC 状态以真实属性为准（复用分支以前不返回 hwc，开着 HWC 的屏会被报成「会黑屏」）。
  // 配置和请求不一致必须说出来：复用一块活着的屏时不会按新配置重建，
  // 以前悄悄返回「已就绪」，调用方以为拿到了横屏/带装饰的屏，实际还是旧的。
  /* **输出分两层**（2026-12-01 改，子代理反馈「不知道第一眼看哪行」）。
   *
   * 第一行只放结论；异常项才展开；排查用的细节压到最后。
   */
  const parts = [`✅ 虚拟屏就绪，displayId=${r.displayId}`];
  /* **第一行就说清「怎么操作这块屏」**（2026-12-03 加，两次实测踩到）。
   *
   * 两个独立的子代理都失败了，原因一模一样：建屏用了插件工具，
   * 但按键的时候跑去 `adb shell input -d <id> tap x y` 自己敲。
   * 而它们把截图里的像素坐标直接当设备坐标 —— 图 418 宽、屏 720 宽，
   * 差 1.72 倍，于是「点 8 出 7」「点 0 出 00」「点 1 出 4」，
   * 各自花十几分钟怀疑工具坏了。
   *
   * 对照组证明两条链路都正常：同样的坐标用 vdisplay_input 点，
   * 或者 adb 用**正确**的设备像素点，都能一次点中。
   * 所以问题只在「坐标体系」这一件事上：x/y 是设备像素，不会被换算。
   *
   * 放在第一行是因为：这是 agent 建完屏读到的第一句话，
   * 后面那段自检明细很长，容易只扫一眼结论。
   */
  parts.push('👉 操作这块屏**只用插件工具**。看画面按这个优先级：'
    + '① vdisplay_burst（9 格拼图，能看到过程）'
    + '② 不可用时 vdisplay_live_shot / vdisplay_shot（单帧）'
    + '③ **只有要找文字才用 vdisplay_text / vdisplay_tap_text（OCR）**。'
    + '不要用 `adb shell input -d` 自己敲：它按设备像素，和截图宽度不是一个体系。');
  if (r.canHost === false) {
    parts.push('⚠️ 这块屏不能托管 App（缺 OWN_CONTENT_ONLY/OWN_FOCUS）—— 建屏参数可能不对');
  }
  if (r.hwc === false) {
    parts.push('ℹ️ 硬件合成未开启：3D 游戏会黑屏，轻量 App 正常');
  }
  if (r.configMismatch) {
    parts.push(`⚠️ 复用了已有的屏，配置和这次请求不一致：${r.configMismatch}。`
      + '要按新配置建屏，请先 vdisplay_stop 再 vdisplay_start。');
  }
  parts.push('这块屏用户看不见，不占主屏焦点。');

    // **屏建好就自动开推流** —— 用户的要求：「如果后台屏存在就自动拉起推流屏幕」。
    // 这样用户不用手动调 vdisplay_stream，建屏就能看到画面。
    let streamOk = false, streamDetail = '';
    try {
      /* overlay:false 必须转发下去，否则「只建屏、不要窗口」根本不生效（2026-12-05）。 */
      const auto = await streamStart({ fps: 10, width: 480, ...(args?.overlay === false ? { overlay: false } : {}) });
      const t = String(auto?.text || '');
      /* **只有浮窗真的浮起来才算 streamOk。**
       *
       * 2026-11-22 独立复核抓到：原来这里有 `else if (/ImageReader/.test(t))` 分支，
       * 只要快路径（ImageReader 取帧）起来了就把 streamOk 设成 true ——
       * 哪怕 streamStart 明确报了「悬浮窗没起来（原因）」。而且它只取 t 的第一行打印，
       * 把失败原因整行丢掉。结果是打「已创建 AI 虚拟屏并开始创建悬浮窗 ✅」，
       * 而屏幕上根本没有窗口。这是最典型的假成功。
       */
      streamOk = /悬浮窗已浮起/.test(t);
      streamDetail = t.split('\n')[0] || '';
      const overlayFailed = /悬浮窗没起来|窗口没出现/.test(t);
      if (streamOk) parts.push('✅ 推流已自动开启，悬浮窗浮起（能看到这块屏的画面）');
      else if (overlayFailed) parts.push('⚠️ 推流起来了但**悬浮窗没浮起来**：' + t.split('\n').slice(0, 3).join(' '));
      else if (/ImageReader/.test(t)) parts.push('⚠️ 推流起来了，但没确认到浮窗：' + t.split('\n').slice(0, 3).join(' '));
      else parts.push('⚠️ 推流没起来：' + t.split('\n').slice(0, 3).join(' '));
    } catch (e) {
      streamDetail = String(e?.message || e).slice(0, 60);
      parts.push('⚠️ 自动推流失败：' + streamDetail);
    }

    /* **建屏 → 自动建浮窗 → 投屏 → 自检，一气呵成，每步都说出来。**
     *
     * 用户 2026-11-22 的原话：
     * 「AI虚拟屏然后自动创建悬浮窗再显示"已创建AI虚拟屏并开始创建悬浮窗"，
     *   同步把虚拟屏投上去，然后开始快速自检确定用户能看到虚拟屏
     *   且虚拟屏内的 app 画面正常，然后显示"创建完成并自检通过"」
     */
    if (streamOk) parts.push('已创建 AI 虚拟屏并开始创建悬浮窗 ✅');

    /* **同步把虚拟屏投上去。**
     *
     * 用户要求「同步把虚拟屏投上去，然后自检画面正常」。
     * 没有指定 App 时也必须投一个 —— 空屏时 ImageReader 一帧都不出，
     * `/frame.jpg` 返回 0 字节，自检必然报「画面帧可取 ❌」，
     * 而用户看到的就是一块什么都没有的浮窗。
     *
     * 投桌面（launcher）而不是别的：它是每台设备都有的、不需要登录的、
     * 一定渲染出画面的 App。用户随后用 vdisplay_launch 换掉就行。
     */
    /* **投屏候选 + 浮窗可见性检测（2026-11-24 审查建议）。**
     *
     * 背景：有些 App 的窗口带 `SYSTEM_FLAG_HIDE_NON_SYSTEM_OVERLAY_WINDOWS`
     * （实测 `com.android.documentsui` 确定有），它一出现在虚拟屏上，
     * 系统就把我们的悬浮窗强制隐藏。
     *
     * 静态候选表扛不住这件事 —— 所以改成动态：投上去 → 查浮窗还在不在 →
     * 被藏了就排除这个包、换下一个候选重试。
     *
     * 最多试 3 轮，避免无限循环。
     */
    /* **不自动恢复、不自动乱投 App**（2026-12-20 主人反馈）：
     * 旧逻辑在不指定 pkg 时会自动恢复上次记住的所有 App，或挑一个 home-like App；
     * 前者会把用户已经关掉的 App 重新拉起来占后台，后者会随机打开一个 App。
     * 现在：只有调用方显式传了 pkg 才投；不传 pkg 时屏保持空屏，由 AI 之后用
     * vdisplay_launch 打开要用的 App。 */
    let castPkg = args?.pkg || null;
    if (castPkg) {
      try {
        const lr = await launch({ pkg: castPkg, activity: args.activity });
        if (lr?.ok === false) {
          parts.push('⚠️ 投屏失败：' + String(lr?.text || '').split('\n')[0]);
        } else {
          parts.push('已把 ' + castPkg + ' 投到这块屏：' + String(lr?.text || '').split('\n')[0]);
          // 给它一点时间渲染出第一帧；改为内容就绪轮询（最小250ms/最大1500ms），
          // 不再固定盲等 1200ms；selfCheck 仍会真实检测黑屏，不掩盖故障。
          await waitForFirstContent(r.displayId, { minMs: 250, maxMs: 1500, stepMs: 100 });
        }
      } catch (e) {
        parts.push('⚠️ 投屏失败：' + String(e?.message || e).slice(0, 60));
      }
    } else {
      parts.push('未指定 App：这块屏先空着；请用 vdisplay_launch 打开需要的 App（不会自动恢复或重启上次的 App）。');
    }

    /* **快速自检 + 自动修复。**
     *
     * 用户要求「尽可能自动」。所以自检失败不是打印 ❌ 就结束，而是：
     * 只修失败的那几项 → 等一会 → 复检一次 → 还是不过才报告。
     * 全自动可用 autoRepair:false 关掉，也可以用 repairOnly 只修指定项。
     */
    parts.push('正在快速自检…');
    let sc = null;
    try {
      sc = await selfCheck({ displayId: r.displayId, expectPkg: castPkg || undefined, allowEmpty: !castPkg });
      for (const c of sc.checks) parts.push((c.skipped ? '  ⏭ ' : (c.ok ? '  ✅ ' : '  ❌ ')) + c.name + '：' + c.evidence);

      if (!sc.ok && args?.autoRepair !== false) {
        const bad = sc.checks.filter((c) => !c.ok);
        parts.push('自动修复中（' + bad.map((c) => c.name).join('、') + '）…');
        const repairCtx = {
          displayId: r.displayId, port: sc.port, castPkg,
          autoRepair: args?.autoRepair, repairOnly: args?.repairOnly,
        };
        const rep = await autoRepair(bad, repairCtx);
        for (const x of rep.repaired) parts.push('  🔧 ' + x);
        for (const x of rep.skipped) parts.push('  ⏭ 跳过 ' + x);

        /* **复检必须用修复后的 displayId。**
         * 2026-11-22 复核抓到：原来这里仍传旧的 r.displayId，
         * 而「虚拟屏存在」这项的修复会重建一块新屏、拿到新 id ——
         * 于是复检用新屏的 running 判旧 id「存在」（假通过），
         * 又按旧 id 的端口查推流（真失败），结果自相矛盾。 */
        const recheckId = repairCtx.newDisplayId || r.displayId;
        r.displayId = recheckId;   // 自动修复可能重建了屏，后续焦点检查和返回值都用新屏
        parts.push('复检（displayId=' + recheckId + '）…');
        sc = await selfCheck({ displayId: recheckId, expectPkg: castPkg || undefined, allowEmpty: !castPkg });
        for (const c of sc.checks) {
          const mark = c.skipped ? '  ⏭ ' : (c.ok ? '  ✅ ' : (c.unmeasured ? '  ⚠️ ' : '  ❌ '));
          parts.push(mark + c.name + '：' + c.evidence);
        }
      }
      /* 总评必须把「未测」说出来，不能把没量到的当成通过。 */
      /* **清掉僵尸窗口。** 用户在 2026-11-22 报过「最小化了怎么又开一个」——
       * 反复建屏会留下端口已经失效的旧窗口。按当前有效端口白名单清理。 */
      const _otherScreens = [...screenPorts.keys()].some((k) => Number(k) !== Number(r.displayId));
      if (_otherScreens) {
      try {
        const valid = [...screenPorts.values()].filter((x) => x > 0);
        if (sc.port) valid.push(sc.port);
        const co = await closeOrphanWindows([...new Set(valid)]);
        if (co.ok && co.closed && co.closed.length) {
          parts.push('清理了 ' + co.closed.length + ' 个失效的旧浮窗（端口 ' + co.closed.join(', ') + '）');
        }
        /* **清理完必须重新确认窗口还在。**
         * 用户 2026-11-22 的方法论说得很对：不能只看命令返回，要截主屏看。
         * 这一步就是「关僵尸之后，确认我没把自己关掉」。 */
        if (co.ok && co.closed && co.closed.length) {
          await new Promise((res) => setTimeout(res, 400));
          const still = await verifyOverlayVisible(sc.port);
          if (!still.ok) {
            parts.push('⚠️ 清理旧窗口之后当前窗口不见了：' + still.hint
              + '（这是 bug，不是正常现象，请重试或报告）');
            // 再拉一次，尽量自愈
            try {
              await overlayStart(sc.port, sc.displayId || 0);
              await new Promise((res) => setTimeout(res, 700));
              const again = await verifyOverlayVisible(sc.port);
              parts.push(again.ok ? '  🔧 已重新拉起，窗口回来了' : '  ❌ 重新拉起也失败');
            } catch { /* ignore */ }
          } else {
            parts.push('✅ 清理后确认窗口仍在（' + still.evidence + '）');
          }
        }
      } catch { /* 清理失败不影响建屏结果 */ }
      }

      const unm = sc.unmeasured || 0;
      const skipped = sc.checks.filter((c) => c.skipped);
      if (sc.ok) {
      /* **建屏成功 = 一次任务完成 → 自动亮绿色。**
       * 用户要求「任务完成后来个提示完成了」，而且不用 AI 管这个颜色。
       * 失败时不亮 done —— 失败该由 AI 自己报 error/warning。 */
      if (sc.ok) {
        try { void vd.flushAutoEdge('done')?.catch?.(() => {}); } catch { /* 光效失败不影响结果 */ }
      }
        if (skipped.length > 0) {
          const names = skipped.map((c) => c.name).join('、');
          const nonOverlay = skipped.filter((c) => !/悬浮窗/.test(c.name));
          const overlaySkipped = skipped.some((c) => /悬浮窗/.test(c.name));
          if (!castPkg && nonOverlay.length) {
            parts.push('创建完成（屏幕还没有 App：' + nonOverlay.map((c) => c.name).join('、')
              + ' 已跳过' + (overlaySkipped ? '；悬浮窗可见也已跳过（无窗口模式）' : '')
              + '；需要时用 vdisplay_launch 投一个 App）');
          } else if (overlaySkipped && !nonOverlay.length) {
            parts.push('创建完成（无窗口模式/headless：' + names + ' 已跳过；AI 仍可正常看屏）');
          } else {
            parts.push('创建完成（已跳过：' + names + '）');
          }
        } else {
          parts.push(unm ? ('创建完成并自检通过 ✅（但有 ' + unm + ' 项没量到，见 ⚠️）')
                         : '创建完成并自检通过 ✅');
        }
        /* **明令禁止绕开工具自己敲 adb**（2026-12-03 加，子代理实测踩到）。
         *
         * 现场：子代理建屏成功后，用 `adb shell input -d <id> tap x y` 按键，
         * 把截图里的像素坐标（图 418 宽）当成设备坐标（屏 720 宽）——
         * 差 1.72 倍，于是「点 8 出来 7」「点 0 出来 00」，
         * 它花了十几分钟排查，最后判定"工具坏了"，任务失败。
         *
         * 工具本身没问题：vdisplay_input 会自己按上次截图的宽度换算。
         * 只要它用工具，就不会错。所以这句必须出现在建屏成功的输出里，
         * 因为这是每个 agent 都会读到的第一段话。
         */
        parts.push('操作这块屏请用 vdisplay_input；看画面优先 vdisplay_burst，不可用时才 vdisplay_shot；找文字用 vdisplay_text；'
          + '**不要用 `adb shell input -d` 自己敲** —— 它按设备像素，'
          + '和截图宽度不是一个体系，坐标会偏（猜错倍率就整块点歪）。');
      } else {
        parts.push('⚠️ 自检没全过（已自动修复一次仍未通过，标 ❌ 的项需要人工看）');
      }
    } catch (e) {
      parts.push('⚠️ 自检本身出错：' + String(e?.message || e).slice(0, 60));
    }

  /* **建屏后检查主屏焦点有没有被虚拟屏抢走（2026-11-27 实测）。**
   *
   * 用户报的现象：建完虚拟屏，主屏焦点就没了，
   * 按返回键时事件落到虚拟屏的 App 上。
   *
   * 实测数据（本机）：
   *   建屏前  mTopFocusedDisplayId=0（主屏）
   *   建屏后  mTopFocusedDisplayId=1331（虚拟屏的 displayId）
   *   同时    dumpsys input 的 FocusedWindows 也是 displayId=1331 —— 两处吻合
   * 字段可靠性：只出现 1 次，值是逻辑 displayId，和 FocusedWindows 一致。
   *
   * **不要自动 am start 恢复** —— 2026-11-27 踩过：
   * 那样会把虚拟屏的 App 投到用户主屏上（用户当场发现）。
   */
  try {
    const _fw = await topFocusCheck(Number(r.displayId));
    if (_fw.own) {
      parts.push("");
      parts.push("⚠️ 主屏输入焦点被虚拟屏抢走了（顶层焦点屏 = display " + _fw.id + "）。");
      parts.push("   影响：用户按返回键/菜单键/方向键时，事件会落到虚拟屏的 App 上。");
      parts.push("   这是 Android 的焦点仲裁机制，不是插件坏了 —— 已知限制。");
      parts.push("   恢复：告诉用户「点一下主屏任意界面就好」。**不要自己 am start**（会把 App 投到主屏）。");
    }
  } catch { /* 查不到不影响建屏结果 */ }

  /* 结构化字段：调用方不该只能从文本里正则解析 displayId（2026-12-05）。 */
  return { ok: true, text: parts.join('\n'), displayId: r.displayId, port: sc?.port || 0 };
}

/**
 * **建屏后自检：确认用户真的能看到画面。**
 *
 * 用户 2026-11-22 的原话：「然后开始快速自检确定用户能看到虚拟屏
 * 且虚拟屏内的 app 画面正常，然后显示"创建完成并自检通过"」。
 *
 * 为什么必须有这一步：今天所有「看不到画面」的故障，命令都返回了成功。
 * `am start` 退出码 0 不代表窗口存在；端口在听不代表帧能解；帧能解不代表
 * 画面不是黑的。不逐项验证，就只能靠用户来告诉我们没成功。
 *
 * 五项检查，每项给证据，不做主观判断：
 */
/**
 * **自检失败时自动修复一次。**
 *
 * 用户 2026-11-22：「还是得做到尽可能的自动，除非 AI 自己觉得要手动只开启一些功能」。
 * 所以默认全自动，但留开关给调用方按需关掉。
 *
 * 每个检查项对应一个修复动作，只修失败的那些项，不盲目重来全套 ——
 * 全套重来会把已经正常的部分也拆掉，反而更慢更不稳。
 *
 * @param {object} checks   失败的检查项列表
 * @param {object} ctx      { displayId, port, castPkg, autoRepair, repairOnly }
 * @returns {Promise<{repaired: string[], skipped: string[]}>}
 */
export async function autoRepair(checks, ctx = {}) {
  const repaired = [];
  const skipped = [];
  if (ctx.autoRepair === false) return { repaired, skipped: checks.map(c => c.name) };
  const only = Array.isArray(ctx.repairOnly) && ctx.repairOnly.length ? new Set(ctx.repairOnly) : null;

  for (const c of checks) {
    if (only && !only.has(c.name)) { skipped.push(c.name); continue; }
    try {
      if (c.name === '虚拟屏存在') {
        /* **重建前先把旧屏的窗口和推流关掉。**
         *
         * 2026-11-22 对抗审查 P0-3：原来这里直接 vd.start({}) 重建，
         * 旧 displayId 的浮窗没人关 —— 它还在对着一个死端口重试，
         * 屏幕上挂着「重连中」，最多 3 分钟才自己消失。
         * 而自检只看新屏，会打印「创建完成并自检通过 ✅」。
         * 用户看到的就是「说成功了，但有个窗口一直在转圈」——
         * 正是他抱怨的「过一段时间黑屏」的形态。
         */
        try {
          const oldId = ctx.displayId;
          const oldPort = oldId != null ? (screenPorts.get(Number(oldId)) || 0) : 0;
          if (oldPort) {
            await overlayStop(oldPort, 'autoRepair-oldPort').catch(() => {});
          } else {
            /* **账本为空时也要关。**（2026-12-05 实测）
             * 账本是进程内的，别的进程建的窗口在这里查不到端口，
             * 于是旧窗口留着对死端口重试 → 「重连中」→ 两三分钟后消失。
             * 这块屏马上就要重建，设备上现存的窗口都是旧的，全部关掉。 */
            /* **只关属于这块屏的窗口**（2026-12-05 审查指出）：
             * 无条件关全部会把别的屏正在用的窗口也关掉。
             * 端口应答且 displayId 是别的屏 → 留着；
             * displayId 相同 → 关；端口根本不应答 → 是孤儿，关。 */
            for (const { port: wp, displayId: wd } of await listOverlayPortsWithDisplay()) {
              if (wd == null || oldId == null || wd === Number(oldId)) {
                await overlayStop(wp, 'autoRepair-byDisplay').catch(() => {});
              }
            }
          }
          if (oldId != null) {
            const fsrv = await import('./framesrv.js');
            await fsrv.stop(Number(oldId)).catch(() => {});
          }
        } catch { /* 旧资源清不掉不影响重建 */ }

        /* 自检发现屏异常后的重建属于异常恢复，必须走深检，不能命中短 TTL 快路径。 */
        const r = await vd.start({ forceCheck: true });
        if (r?.ok) {
          /* **重建后 displayId 变了，必须把新的带回去。**
           * 2026-11-22 复核抓到：原来自检复检仍用调用方传进来的旧 displayId，
           * 于是 ① 拿新屏的 running 判「虚拟屏存在」通过并打印旧 id（假通过），
           * ②③ 按旧 id 的端口查（必然失败），⑥ 按旧 mDisplayId 查前台（空）。
           * 修完还是错的 —— 比不修更误导。
           */
          ctx.newDisplayId = r.displayId;
          repaired.push(c.name + '（已重建屏 displayId=' + r.displayId + '，旧窗口已关）');
        }
      } else if (c.name === '推流在监听' || c.name === '画面帧可取') {
        await streamStart({ displayId: ctx.displayId, fps: 2, width: 360 });
        await new Promise((res) => setTimeout(res, 2000));
        repaired.push(c.name + '（已重起推流）');
      } else if (c.name === '画面非全黑' || c.name === '画面是预期的 App') {
        if (ctx.castPkg) {
          await launch({ pkg: ctx.castPkg });
          await new Promise((res) => setTimeout(res, 1500));
          repaired.push(c.name + '（已重投 ' + ctx.castPkg + '）');
        } else skipped.push(c.name);
      } else if (c.name === '悬浮窗可见') {
        /* **无窗口模式（模式 B）下这一项本来就不该通过，也不要修**（2026-12-05）。
         * 不判断模式的话，自检发现「没有窗口」→ 自动修复把窗口拉起来，
         * 用户要求的 headless 就被悄悄破坏了。 */
        if (ctx.displayId != null && !wantsOverlay(Number(ctx.displayId))) {
          skipped.push(c.name + '（这块屏按无窗口模式运行，不修）');
          continue;
        }
        /* 端口可能来自自检结果（ctx.port），也可能要从账本查（ctx.displayId）。
         * 都拿不到就没法定位是哪个窗口 —— 那就跳过，不要盲目 closeAll。 */
        let p = ctx.port || 0;
        if (!p && ctx.displayId != null) p = screenPorts.get(Number(ctx.displayId)) || 0;
        if (!p) { skipped.push(c.name + '（拿不到端口，不敢动窗口）'); continue; }
        /* **不要「先关再开」**（2026-12-06 审查指出）：
         * 那 500ms 里窗口是全黑的，而且关窗是有副作用的动作。
         * 同一个端口再发一次 start 是幂等的（wins 里已有就复用），
         * 所以只要确保窗口存在就行。 */
        const existing = new Set((await listOverlayPortsWithDisplay()).map((x) => x.port));
        if (!existing.has(p)) {
          await overlayStart(p, ctx.displayId || 0);
          await new Promise((res) => setTimeout(res, 800));
          repaired.push(c.name + '（已补开浮窗 port=' + p + '）');
        } else {
          skipped.push(c.name + '（窗口已存在，不重启，避免黑屏）');
        }
      } else skipped.push(c.name);
    } catch (e) {
      skipped.push(c.name + '（修复失败：' + String(e?.message || e).slice(0, 40) + '）');
    }
  }
  return { repaired, skipped };
}

/**
 * 找一个「投上去一定有画面」的 App —— 优先桌面（launcher）。
 *
 * 为什么需要：空屏时 ImageReader 不出帧，自检拿不到画面。
 * 桌面是每台设备都有、不需要登录、一定渲染的 App。
 */
/**
 * @param {{exclude?:string[]}} [opts]
 *   `exclude` —— 已经试过、会隐藏浮窗的包名，跳过它们。
 *   由 `start()` 在检测到浮窗被藏之后传进来，换下一个候选。
 */
export async function pickHomeLike(opts = {}) {
  const exclude = new Set((opts && opts.exclude) || []);
  /*
   * **挑一个「投上去一定有画面、又不会打断用户」的 App。**
   *
   * 两条硬约束：
   *
   * ① **不能投桌面。** `com.zte.mifavor.launcher` 的 launchMode=2（singleTask），
   *    `am start --display N` 只会把它在主屏的已有任务搬过去，不会在虚拟屏上新开 ——
   *    于是「投屏成功」但 mCurrentFocus=null，画面全空。
   *    （本机实测；AOSP Launcher 也普遍是 singleTask。）
   *
   * ② **不能 force-stop 用户正在用的 App。** vd.launch 内部会先 `am force-stop`
   *    （不这么做，app 已在主屏后台时 am start 只会把旧任务拉到前台）。
   *    2026-11-22 复核抓到：默认投 Settings 意味着每次无参建屏都会 force-stop 设置，
   *    用户正在主屏看设置页就会被直接踢出去。
   *
   * 所以：按顺序试候选，跳过「此刻正在主屏前台」的那个；
   * 全都正在被用就返回 null，让调用方如实说「屏是空的」，而不是硬投。
   */
  /* **`com.android.documentsui` 已从候选里删除（2026-11-24 实测）。**
   *
   * 它的窗口带 `SYSTEM_FLAG_HIDE_NON_SYSTEM_OVERLAY_WINDOWS` ——
   * 一旦它出现在虚拟屏上，**系统会把我们的悬浮窗强制隐藏**。
   *
   * 受控实验（同一台设备、同一个浮窗）：
   *   计算器在虚拟屏     → Surface: shown=true
   *   documentsui 投上去 → Surface: shown=false   ← 浮窗消失
   *   settings 投上去    → Surface: shown=true    ← 恢复
   *
   * 用户报「浮窗突然不见了」的根因就是这个。
   */
  const candidates = [
    /* com.android.settings 已移除（2026-12-18）：它可能是 type=home 的全局单例，
     * vd.launch 会硬拒绝；选它只会让启动流程误以为投上了，自检却拿不到画面。 */
    'com.android.deskclock',           // 时钟
    'com.android.calculator2',         // 计算器
    /* **下面三个是 2026-11-24 实测新增的。**
     *
     * 审查指出：删掉 documentsui 之后只剩 settings/deskclock/calculator，
     * 而这台 ZTE ROM 上 deskclock 和 zte/zui calculator **都没装**，
     * settings 又经常在跑（会被跳过）→ pickHomeLike 返回 null → 屏永远是空的。
     *
     * 实测这台机器上「已安装 + 不带 HIDE_OVERLAY_WINDOWS」的有：
     *   settings / calculator2 / gallery3d / contacts / calendar
     * 只有 documentsui 带那个会藏浮窗的权限。
     */
    'com.android.gallery3d',           // 图库
      /* contacts 2026-11-26 实测会藏浮窗（HIDE_NON_SYSTEM_OVERLAY），已移除。
       * 2026-11-24 那次「不带这个权限」的结论是错的，害我查了一整晚。 */
    'com.android.calendar',            // 日历
  ];

  /* **要查所有屏的焦点，不只主屏。**
   *
   * 2026-11-22 想到的坑：如果只看主屏焦点，多屏时会出现互相踩 ——
   * 屏 1 上已经投着 Settings，建屏 2 时 pickHomeLike 看到主屏是 DSH Go、
   * 于是又选 Settings，amd force-stop 直接把屏 1 上的设置杀掉。
   * 所以把 `dumpsys window displays` 里所有 display 的 mCurrentFocus 都收进来。
   */
  let allFocus = '';
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();
    const r = await run('adb', ['-s', target, 'shell',
      "dumpsys window displays 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp'"],
      { timeout: 8000 }).catch(() => ({ stdout: '' }));
    allFocus = String(r.stdout || '');
  } catch { /* 下面统一处理 */ }
  /* **查不到焦点时必须放弃，不能冒险。**
   *
   * 2026-11-23 稳定性审查抓到：原来是「查不到就保守当没在用，不因此阻止建屏」——
   * 保守方向反了。查不到焦点时所有候选都通过检查 → 选中 Settings →
   * vd.launch 内部 am force-stop → **把用户后台的设置状态直接杀掉**。
   *
   * 正确方向：查不到就返回 null，让调用方如实说"屏是空的"，用户自己决定投什么。
   * 宁可屏空着，不可杀掉用户的东西。
   */
  if (!allFocus.trim()) return null;

    /* **一次 adb 拿走所有候选的「装没装 / 跑没跑」。**
     *
     * 2026-11-26 实测：原来每个候选要跑 2 次 adb（pidof + pm list packages），
     * 6 个候选 = 12 次往返 ≈ 1200ms。改成一条 shell 命令后实测 275ms。
     * 输出格式：`包名|已安装的包名|pid`，空表示不存在。
     */
    const candInfo = new Map();   // pkg -> { installed: boolean, running: boolean }
    try {
      const q = await vd.shell(
        'for p in ' + candidates.join(' ') + '; do '
        + 'inst=$(pm list packages $p 2>/dev/null | head -1 | cut -d: -f2); '
        + 'pid=$(pidof $p 2>/dev/null); '
        + 'echo "$p|$inst|$pid"; done'
      );
      for (const line of String(q || '').split('\n')) {
        const parts = line.trim().split('|');
        if (parts.length < 3 || !parts[0]) continue;
        candInfo.set(parts[0], { installed: Boolean(parts[1]), running: Boolean(parts[2]) });
      }
    } catch { /* 查不到就走原来的逐候选路径 */ }
  /* **排除系统桌面包。** vd.launch 对 type=home 的包是硬拒绝（会把主屏任务搬走）。
   * 候选表最后兜底要靠这里的 homePkgs 过滤，避免以后 ROM 把某个候选改成桌面。 */
  const homePkgs = new Set();
  try {
    const homeOut = await vd.shell('cmd package query-activities -a android.intent.action.MAIN '
      + '-c android.intent.category.HOME 2>/dev/null');
    for (const line of String(homeOut || '').split('\n')) {
      const hm = line.match(/packageName=([a-zA-Z0-9._]+)/);
      if (hm) homePkgs.add(hm[1]);
    }
  } catch { /* 查询失败时至少候选表已不含已知桌面 */ }
  let fallback = '';   // 全被跳过时的兜底（2026-11-26）
  for (const pkg of candidates) {
    if (exclude.has(pkg)) continue;         // 上一轮试过会藏浮窗，跳过
    if (homePkgs.has(pkg)) continue;        // type=home 全局单例，vd.launch 会拒绝
    if (allFocus.includes(pkg)) continue;   // 任何一块屏上正在用，都别 force-stop
    /* **在后台跑着的也别碰。**
     *
     * 2026-11-23 补充：原来只看「有没有焦点」。但用户可能把设置页切到后台
     * （比如在设置里改到一半去看别的），这时没有焦点但进程还活着，
     * vd.launch 的 am force-stop 会把它连同用户改到一半的状态一起杀掉。
     * 所以再加一条：进程在跑就跳过。
     */
      /* **用批量结果判断，不再逐个跑 adb。**
       * 原来每个候选 2 次往返（pidof + pm list packages），6 个候选 12 次 ≈ 1200ms；
       * 现在开头一次 shell 全拿到，实测 275ms。 */
      const info = candInfo.get(pkg);
      if (process.env.DSH_PICK_DEBUG) console.error("[pick] " + pkg + " info=" + JSON.stringify(info || null));
      if (info) {
        if (info.running) { if (!fallback) fallback = pkg; continue; }
        if (!info.installed) continue;
        return pkg;
      }
      /* 批量查询失败（candInfo 空）时的兜底：逐候选查，逻辑同前。 */
      try {
        const pr = await vd.shell('pidof ' + pkg);
        if (String(pr || '').trim()) { if (!fallback) fallback = pkg; continue; }
        const r = await vd.shell('pm list packages ' + pkg);
        if (String(r || '').includes(pkg)) return pkg;
      } catch { /* 试下一个 */ }
    }
  /* 所有候选都在跑 / 都被排除 → 用兜底候选（另起任务，不动主屏实例）。 */
  return fallback || null;
}

export async function selfCheck(args = {}) {
  const checks = [];
  const push = (name, ok, evidence) => checks.push({ name, ok: !!ok, evidence: String(evidence || '') });
  /* 「量不了」既不是通过也不是失败，必须单独一类。
   * 混进 ok 里就是假成功，混进 fail 里就是假失败（会触发不必要的自动修复）。 */
  const pushUnmeasured = (name, why) => checks.push({ name, ok: false, unmeasured: true, evidence: String(why || '') });
  /* 空屏是合法初始状态：还没投 App 时，画面帧/画面内容是「有 App 后才检查的项」。
   * 标成 skipped（ok:true，不计未测），避免把空屏误判成故障、触发自动修复。 */
  const allowEmpty = args?.allowEmpty === true;
  const pushSkipped = (name, why) => checks.push({ name, ok: true, skipped: true, evidence: String(why || '') });
  const displayId = args.displayId != null ? String(args.displayId) : null;

  // ① 屏在不在
  let st = null;
  try { st = await vd.status(); } catch { /* 查不到当失败 */ }
  const wantId = displayId || (st?.displayId != null ? String(st.displayId) : null);
  /* **必须检查 state ON，不能只看进程在不在**（2026-12-02 修）。
   *
   * 子代理实测踩到：屏是 `state OFF`（系统没给它上电，画面全黑），
   * 但 `st.running` 仍为 true（scrcpy 进程还在），于是自检报「✅ 虚拟屏存在」，
   * 后面几项也都能过（因为 framesrv 返回的是缓存帧）。
   *
   * 结果：AI 拿到一个"自检通过"的黑屏，所有操作都无效，卡住 6 分钟。
   *
   * 现在：屏在 + 必须 state ON 才算通过。
   */
  let _dispState = '';
  try {
    const _gd = await vd.shell(
      `cmd display get-displays 2>/dev/null | grep "displayId ${wantId}"`,
    );
    const _sm = String(_gd || '').match(/state ([A-Z]+)/);
    _dispState = _sm ? _sm[1] : '';
  } catch { /* 查不到就按未知处理 */ }

  const _stateOk = _dispState === 'ON' || _dispState === '';   // 空=查不到，不误判
  push('虚拟屏存在', !!(st?.running && wantId && _stateOk),
    (wantId ? 'displayId=' + wantId : '拿不到 displayId')
      + (_dispState ? ' state=' + _dispState : '')
      + (_stateOk ? '' : ' ← 屏没上电（画面会是黑的）'));

  // ② 推流在听
  /* **端口优先问账本，问不到才用公式。**
   *
   * 2026-11-22 复核抓到：这里原来 `import { getScreenPort } from './stream.js'`，
   * 而那个函数全库不存在 —— 永远静默走公式兜底。进程里明明有 screenPorts 这个
   * 真账本（streamStart 成功时写入），自检却不读它。
   * 后果：端口被别的屏占用时实际端口 ≠ 公式端口，自检要么假失败，要么量到别人的帧。
   */
  let port = 0;
  try { port = screenPorts.get(Number(wantId)) || 0; } catch { /* 账本没有就走公式 */ }
  if (!port) {
    const n = Number(wantId) || 0;
    port = 38820 + (((n % 20) + 20) % 20);
  }
  let statusText = '';
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/status');
    statusText = await r.text();
  } catch (e) { statusText = 'connect-fail'; }
  /* **还要校验这个端口上的 server 真的属于这块屏。**
   * 2026-11-22 对抗审查 P0-2：端口公式会撞，撞了之后连到别人的 server
   * 也返回 running:true，自检会全绿，而用户看到的是另一块屏的画面。
   * /status 现在带 displayId，能核对。
   */
  let rightDisplay = true;
  try {
    const j = JSON.parse(statusText);
    if (j && j.displayId != null && wantId != null) {
      rightDisplay = String(j.displayId) === String(wantId);
    }
  } catch { /* 不是 JSON 就交给下一行走失败 */ }
  const streamOk = /"running"\s*:\s*true/.test(statusText) && rightDisplay;
    /* **别把 JSON 截一半给读者**（2026-12-01 改）。
     * 原来 `statusText.slice(0, 70)` 输出成
     * `{"running":true,...,"width":400,"src` 这种断在半截的样子，
     * 子代理反馈「后面没了，不知道是不是出错」。
     * 改成只取需要看的字段。
     */
    let streamFacts = '';
    try {
      const sj = JSON.parse(statusText);
      const bits = [];
      if (sj.frames != null) bits.push(sj.frames + ' 帧');
      if (sj.fps != null) bits.push(sj.fps + ' fps');
      if (sj.displayId != null) bits.push('displayId=' + sj.displayId);
      streamFacts = bits.length ? '（' + bits.join('，') + '）' : '';
    } catch { /* 不是 JSON 就不展开 */ }
    push('推流在监听', streamOk,
      'port=' + port + streamFacts + (rightDisplay ? '' : ' ⚠️这个端口属于别的屏！'));

  // ③ 帧能取到且是合法 JPEG
  let jpgLen = 0;
  let head = null;
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/frame.jpg');
    const buf = Buffer.from(await r.arrayBuffer());
    jpgLen = buf.length;
    head = buf.length > 3 ? [buf[0], buf[1], buf[2]] : null;
  } catch { /* 取不到即失败 */ }
  const isJpeg = head && head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF;
  const frameOk = jpgLen > 1000 && isJpeg;
  if (allowEmpty && !frameOk) pushSkipped('画面帧可取', '还没有投 App（空屏），不检查画面帧');
  else push('画面帧可取', frameOk, jpgLen + ' 字节' + (isJpeg ? ' JPEG头正确' : ' 不是JPEG'));

  // ④ 画面不是全黑（全黑说明 App 没起来、或还没渲染完）
  let bright = -1;
  let contrast = -1;   // 标准差：判断「是不是一片纯色」
  if (jpgLen > 1000) {
    let tmp = '';
    try {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const run = promisify(execFile);
      // 用 python 解码算平均亮度（已有 pillow），避免在 node 里加图像依赖
      /* **不能只看平均亮度。**
       *
       * 2026-11-22 对抗审查：亮度 > 8 对三种坏画面同样成立 ——
       *   · 全白页（亮度 255）
       *   · 崩溃页（大片白底 + 几行字，亮度很高）
       *   · 纯色错误页
       * 真实 App 界面的特征不是「亮」，而是**有对比**：既有亮区也有暗区。
       * 所以同时算均值和标准差：标准差太低 = 一片纯色，不管它多亮都不算正常画面。
       *
       * 临时文件名带 pid —— 复核提到固定文件名会让两个并发建屏互相覆盖，
       * 亮度可能量到另一块屏的帧。
       */
      const py = 'import sys\nfrom PIL import Image\nim=Image.open(sys.argv[1]).convert("L").resize((32,32))\nd=list(im.getdata())\nn=len(d)\nm=sum(d)/n\nv=(sum((x-m)**2 for x in d)/n)**0.5\nprint(int(m), int(v))\n';
      tmp = shots.makeFramePath({ kind: 'probe', ext: 'jpg', pkg: 'selfcheck' });
      await run('bash', ['-c', 'curl -s --noproxy \'*\' -m 6 -o ' + tmp + ' http://127.0.0.1:' + port + '/frame.jpg'], { timeout: 10000 });
      const out = await run('python3', ['-c', py, tmp], { timeout: 15000 });
      const parts = String(out.stdout).trim().split(/\s+/);
      bright = Number(parts[0]);
      contrast = Number(parts[1]);
    } catch { /* 算不出来就跳过这一项，不误判 */ }
    finally {
      if (tmp) {
        try {
          const { unlinkSync } = await import('node:fs');
          const { resolve, relative, isAbsolute } = await import('node:path');
          const root = resolve(String(shots.framesDir()));
          const abs = resolve(tmp);
          const rel = relative(root, abs);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
            console.error('[dsh-screen] 自检探针图不在管理目录内，拒绝删除：' + tmp);
          } else {
            unlinkSync(abs);
          }
        } catch (e) {
          if (e?.code !== 'ENOENT') {
            console.error('[dsh-screen] 清理自检探针图失败：' + String(e?.message || e).slice(0, 200));
          }
        }
      }
    }
  }
  /* **量不了就说量不了，不能算通过。**
   *
   * 2026-11-22 复核抓到：原来解码失败时 `push(..., true, '跳过')` ——
   * PIL 缺失 / curl 超时 / 文件写不进，任何一种都变成一行 ✅，
   * 和「真的量了亮度」在输出上完全无法区分。全黑的屏 + 解码失败 = 用户看到 ✅。
   * 现在单独记 skipped，总评里必须出现「有 N 项未测」。
   */
  if (bright >= 0) {
    /* 亮 + 有对比才算「有真实画面」。
     * 亮度太低 = 黑屏；标准差太低 = 一片纯色（全白/全灰/崩溃页）。 */
    const okBright = bright > 8;
    const okContrast = contrast >= 0 ? contrast > 6 : true;   // 算不出标准差就不卡这一条
    const why = !okBright ? '太暗（可能是黑屏）'
      : (!okContrast ? '几乎没有对比（全白/纯色页，可能是崩溃或错误页）' : '');
    /* **证据里要带及格线**（2026-12-01 改，子代理反馈「只给数字，我不知道算不算及格」）。
     * 之前只写「平均亮度=24 标准差=22」，读者无法判断 24 是高还是低。
     */
    if (allowEmpty && !(okBright && okContrast)) {
      pushSkipped('画面有内容', '还没有投 App（空屏），不检查画面内容');
    } else {
      push('画面有内容', okBright && okContrast,
        '平均亮度=' + bright + '(需>8) 标准差=' + (contrast >= 0 ? contrast + '(需>6)' : '未测') + (why ? ' ⚠️' + why : ''));
    }
  } else if (allowEmpty) {
    pushSkipped('画面有内容', '还没有投 App（空屏），不检查画面内容');
  } else {
    pushUnmeasured('画面有内容', '无法解码这一帧（PIL/curl 失败或超时）');
  }

  /* ⑤ 浮窗窗口在不在 —— 而且**真的在屏幕上看得见的地方**。
   *
   * 第一性原理：用户「能看到」的完整证据链是
   *   窗口存在 → 位置在屏幕可见范围内 → 屏上是预期的那个 App。
   * 只数窗口数量是假阳性：窗口存在但被拖到屏幕外、或尺寸算成 0，照样会数到。
   */
  const overlayWanted = wantId == null ? true : wantsOverlay(Number(wantId));
  let winCount = 0;
  let winVisible = false;
  let winEvidence = '';
  if (!overlayWanted) {
    pushSkipped('悬浮窗可见', '无窗口模式（headless），不检查悬浮窗');
  } else {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();
    /* **按端口精确匹配窗口。**
     * 2026-11-22 复核抓到：原来数的是全局 `u0 com.dsh.overlay` 窗口，
     * 旧窗口还在就判新屏 ok —— 用户看到的其实是上一块屏。
     * 现在 OverlayService 给每个窗口设了 title `dsh-overlay:<port>`，按它精确数。
     */
    /* 注意字符串拼接位置：`'dsh-overlay:' + port` 写成全引号形式会被当成字面量，
     * grep 收到的是 `'dsh-overlay:' + port` 这串字符，永远匹配不到。
     * 2026-11-22 踩到：窗口 title 明明存在（dsh-overlay:38827），自检却报「窗口数=0」。 */
    /* **必须拿完整 dumpsys，并按 Window # 切块。**
     * 以前是 `grep -B1 -A6 'dsh-overlay:<port>'`，既数不准窗口，
     * 也在块尾截断——`Surface: shown=` 往往在后面，根本看不到。
     * 2026-12-17 核查报告：窗口对象在、Surface 被系统藏了，自检仍报「可见」。 */
    const r = await run('adb', ['-s', target, 'shell', 'dumpsys window windows 2>/dev/null'],
      { timeout: 8000 }).catch(() => ({ stdout: '' }));
    const txt = String(r.stdout || '');
    const blocks = txt.split(/\n(?=\s*Window #\d+ )/);
    /* 标题格式：`dsh-overlay:<port>` 或 `dsh-overlay:<port>@<displayId>`（2026-12-06 起带屏号）。 */
    /* 必须匹配 Window{... u0 dsh-overlay:<port>@<displayId>} 这个标题本身。
     * 只搜字符串会误数：App 窗口块里也会在别的字段提到浮窗标题，
     * 实测会把 1 个浮窗数成 2 个（2026-12-18 真机自检）。 */
    const titleRe = new RegExp('Window\\{[^}\\n]* u0 dsh-overlay:' + port + '(?:@\\d+)?\\}');
    const mine = blocks.filter((b) => titleRe.test(b));
    winCount = mine.length;
    // 屏幕尺寸
    const sz = await run('adb', ['-s', target, 'shell', 'wm size'], { timeout: 6000 }).catch(() => ({ stdout: '' }));
    const m = String(sz.stdout || '').match(/(\d+)x(\d+)/);
    const scrW = m ? Number(m[1]) : 0;
    const scrH = m ? Number(m[2]) : 0;
    let hiddenOnly = false;
    for (const block of mine) {
      /* 窗口存在不等于用户看得见：系统/App 可以用 HIDE_NON_SYSTEM_OVERLAY 隐藏它。 */
      if (!/Surface: shown=true/.test(block)) { hiddenOnly = true; continue; }
      /* 实际格式是 `mAttrs={(x,y)(w x h) ...}` —— 位置和尺寸，不是 frame 边界。 */
      const attrs = [...block.matchAll(/mAttrs=\{\((-?\d+),(-?\d+)\)\((\d+)x(\d+)\)/g)];
      for (const f of attrs) {
        const l = Number(f[1]), t = Number(f[2]), w = Number(f[3]), h = Number(f[4]);
        if (w < 40 || h < 40) continue;                    // 尺寸不合理（收起成一条也算可见，但别把 0 当可见）
        const rr = l + w, bb = t + h;
        if (scrW && scrH) {
          // 至少要有一部分落在屏幕可见区域内
          const overlapW = Math.min(scrW, rr) - Math.max(0, l);
          const overlapH = Math.min(scrH, bb) - Math.max(0, t);
          if (overlapW < 40 || overlapH < 40) continue;
        }
        winVisible = true;
        winEvidence = '窗口数=' + winCount + '，Surface: shown=true，位置(' + l + ',' + t + ') px，尺寸' + w + 'x' + h;
        break;
      }
      if (winVisible) break;
    }
    if (!winEvidence) {
      if (winCount === 0) winEvidence = '没找到 dsh-overlay:' + port + ' 窗口';
      else if (hiddenOnly) winEvidence = '窗口数=' + winCount + '，但 Surface: shown=false（被系统或 App 隐藏）';
      else winEvidence = '窗口数=' + winCount + '，但没解析到可见的窗口位置';
    }
    if (winCount === 0) winVisible = false;
  } catch { winEvidence = '查询失败'; }
  push('悬浮窗可见', winVisible, winEvidence);
  }

  /* ⑥ **屏上的 App 是不是我们投的那个。**
   *
   * 「app 画面正常」不能只看「不是全黑」：崩溃页、错误页、别的 App 的界面
   * 亮度都 > 8，都会让上一项通过。真正的判据是那一屏的前台 App 对得上。
   */
  if (args?.expectPkg) {
      /* **PRIVATE 屏拿不到 mCurrentFocus，要用 topResumedActivity 兜底**
       *（2026-12-02 架构改造后踩到）。
       *
       * DisplayHost 建的屏是 FLAG_PRIVATE，Android 不会给它窗口焦点，
       * 所以 `dumpsys window displays | grep mCurrentFocus` 永远返回 null。
       * 但 `dumpsys activity activities` 里的 topResumedActivity 是准的。
       *
       * 先查 mCurrentFocus（普通屏快），查不到再查 topResumedActivity。
       */
      let focus = '';
      try {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const run = promisify(execFile);
        const target = await adbTarget();
        const r = await run('adb', ['-s', target, 'shell',
          'dumpsys window displays 2>/dev/null | grep -A30 "mDisplayId=' + wantId + '" | grep -m1 mCurrentFocus'],
          { timeout: 8000 }).catch(() => ({ stdout: '' }));
        focus = String(r.stdout || '').trim();
      
        /* 查不到（PRIVATE 屏）→ 用 activity 栈兜底 */
/* **判断标准不是「空」，是「有没有解析出包名」**。
         * PRIVATE 屏返回的是字面量 "mCurrentFocus=null"，非空字符串，
         * 所以 `if (!focus)` 永远不触发兜底。
         */
        if (!/\s([a-zA-Z][\w.]*)\//.test(focus)) {
          const r2 = await run('adb', ['-s', target, 'shell',
            'dumpsys activity activities 2>/dev/null | sed -n "/Display #' + wantId + '/,/Display #/p" | grep -m1 topResumedActivity'],
            { timeout: 8000 }).catch(() => ({ stdout: '' }));
          focus = String(r2.stdout || '').trim();
        }
      } catch { /* 查不到当失败 */ }
      /* **证据只给包名，不给原始 dumpsys 行**（2026-12-01 改）。
       * 原来输出 `前台=mCurrentFocus=Window{bc8ffc5 u0 com.android.settings/
       * com.android.settings.Settings` 这种截断的原始行，看不出来对不对。
       */
      const _focused = (focus.match(/\s([a-zA-Z][\w.]*)\//) || [])[1] || '(没解析出来)';
      push('画面是预期的 App', focus.includes(String(args.expectPkg)),
        '前台=' + _focused + ' 期望=' + args.expectPkg);
  }

  const unmeasured = checks.filter(c => c.unmeasured).length;
  const allOk = checks.every(c => c.ok);
  return { ok: allOk, checks, port, displayId: wantId, unmeasured };
}

/**
 * **设置悬浮窗边缘光效 —— 给用户看 AI 的状态。**
 *
 * 用户 2026-11-22 要求：「这个边是悬浮窗的边不是整个手机主屏的边」，
 * 并且「工作结束和工作中就不需要 ai 操作和控制边的颜色，只有工作时出错
 * 或者其他情况时才有 ai 自己让这个边出现什么颜色」。
 */
export async function edge(args) {
  const r = vd.setEdge(args?.state, {
    color: args?.color,
    intensity: args?.intensity,
    ttlSec: args?.ttlSec,
  });
  if (!r.ok) return { text: r.hint };
  const label = {
    idle: '清除光效',
    working: 'AI 正在操作（青色环绕）',
    done: '任务完成（绿色横扫）',
    warning: '需要留意（黄色呼吸）',
    error: '出错了（红色脉冲）',
    critical: '严重问题（粗红边高频闪）',
  }[r.mode] || r.mode;
  const ttl = r.ttlMs > 0 ? ('，' + Math.round(r.ttlMs / 1000) + ' 秒后自动恢复') : '，不自动恢复';
  const why = args?.reason ? ('\n原因：' + String(args.reason).slice(0, 200)) : '';
  return { text: `边缘光效已设为「${label}」${ttl}` + why };
}

/** activity 名合法性校验（防命令注入）。
 *
 * 2026-11-23 审查抓到：pkg 有 /^[a-z][\w.]*$/i 校验，activity 没有 ——
 * 直接拼进 `am start -n pkg/activity` 交给 adb shell。
 * AI 被网页内容诱导时可能传 `.Main; rm -rf /sdcard/Download` 这种。
 */
function safeActivity(a) {
  const t = String(a || '').trim();
  if (!t) return '';
  return /^[A-Za-z_$][\w.$]*$/.test(t) ? t : '';
}

/**
 * 投屏/打开 App 前定风控等级（写 vd 的全局 _riskAssessment）。
 *
 * 用户要求「启用 app 的同时就已经输入了风控等级」。必须在 vd.launch() 之前
 * 调用：投屏要 60-120 秒，期间 input 照样能调，而它读的是全局单值；等返回
 * 再写等级会让整个投屏过程都在用上一个 App 的等级或未评估 L3。
 * 返回 { level, source }，没定级时为空。
 */
async function assessLaunchRisk(pkg, args) {
  let level = null;
  let source = '';
  try {
    const wantRaw = args?.level;
    if (wantRaw != null && String(wantRaw).trim() !== '') {
      const norm = String(wantRaw).trim().toUpperCase();
      const lv = norm === '?' ? '?' : ('L' + norm.replace(/^L/, ''));
      if (lv === '?' || /^L[0-5]$/.test(lv)) {
        const res = vd.setRiskAssessment({ pkg, level: lv, reason: args?.reason });
        if (res && res.ok) {
          level = lv;
          source = 'AI 指定';
        }
      }
    }
    /* 没传 level：查表给建议值（不假装是 AI 判断的，标来源）。
     * 表里也没有 → 保持未评估，input 会按 L3 保守档走。 */
    if (!level) {
      let refLv = null;
      try {
        const ref = await riskCheck(pkg);
        if (ref && typeof ref.level === 'number' && Number.isFinite(ref.level)) refLv = ref.level;
      } catch { refLv = null; }
      if (refLv != null && refLv >= 0 && refLv <= 5) {
        const lv = 'L' + refLv;
        const res = vd.setRiskAssessment({ pkg, level: lv });
        if (res && res.ok) {
          level = lv;
          source = '查表建议';
        }
      }
    }
  } catch { /* 定级失败不阻塞投屏，但要如实说 */ }
  return { level, source };
}

export async function launch(args) {
  try { stream.setState('acting'); } catch { /* ignore */ }
  try { vd.touchWorking(); void vd.flushAutoEdge('working')?.catch?.(() => {}); } catch { /* ignore */ }
  const pkg = String(args?.pkg || '').trim();
  if (!/^[a-z][\w.]*$/i.test(pkg)) return { ok: false, text: 'pkg 看起来不是合法包名。' };
  const act = safeActivity(args?.activity);
  if (args?.activity && !act) {
    return { ok: false, text: 'activity 名不合法（只允许字母数字下划线和点，不能有分号空格等）。' };
  }
  const _extraCheck = vd.buildLaunchExtraArgs(args?.extras);
  if (!_extraCheck.ok) return { ok: false, text: 'extras 不合法：' + _extraCheck.hint };
  const mode = (args?.mode === 'fresh') ? 'fresh' : 'move';
  /* 投屏时就定级（2026-11-28 合并，2026-12-17 抽成 assessLaunchRisk 供 open 复用）。 */
  const _risk = await assessLaunchRisk(pkg, args);
  const _launchLevel = _risk.level;
  const _launchLevelSource = _risk.source;

  const r = await vd.launch(pkg, act, mode, '', args?.extras);
  if (!r.displayId) return { ok: false, text: `投屏失败：${r.hint}` };
  const lines = [
    `投到虚拟屏 display=${r.displayId}`,
    mode === 'move'
      ? '方式：接管已有实例（没 force-stop，进程和状态保住）'
      : '方式：强制重开（先 force-stop）',
    `落在虚拟屏上：${r.landedOnVd ? '是 ✅' : '否 ❌'}`,
  ];
  /* **把定级结果说清楚**：用户要求「投屏时就知道风控等级」。
   * 来源要标明 —— AI 自己指定的和查表建议的，可信度不一样。
   */
  if (_launchLevel) {
    lines.push(`风控等级：${_launchLevel}（${_launchLevelSource}）→ 后续注入按这一档的参数执行`);
    if (_launchLevelSource === "查表建议") {
      lines.push("   这是 risk.json 的建议值，不是你判断的。要改就传 level 参数。");
    }
  } else {
    lines.push("风控等级：未定级 → 注入会按 L3 保守档执行（慢但安全）");
    lines.push("   建议这次调用就传 level 参数，别再单独调一次。");
  }
  // 不再自动还原（见 vd.js 里的说明），所以这里**必须明确告诉调用方**：
  // 主屏被抢了，而且我们没管。以前这行只在 restoredMain 为真时打，而它永远是 false。
  if (r.mainChanged) {
    lines.push('⚠️ 主屏前台变了（这是投屏造成的）。**本插件不会自动还原主屏**，'
      + '要还原请自己 am start 原来那个。');
  }
  if (!r.ok) lines.push(`原始输出：${r.out}`);
  /* **投完检查：浮窗还在不在？**
   *
   * 有些 App 的窗口带 `SYSTEM_FLAG_HIDE_NON_SYSTEM_OVERLAY_WINDOWS`，
   * 它一旦出现在虚拟屏上，系统会把我们的悬浮窗强制隐藏。
   * 实测：`com.android.documentsui` 就是这样一个 App。
   *
   * 不检查的话，用户看到的是「浮窗凭空消失」，而且不知道为什么。
   */
  try {
    const _disp = r.displayId;
    const _port = _disp != null ? (screenPorts.get(Number(_disp)) || 0) : 0;
    if (_port) {
      /* 查这个浮窗的 Surface 是不是 shown=false */
      const _d = await vd.shell(
        `dumpsys window windows 2>/dev/null | grep -A25 'dsh-overlay:${_port}' | grep -m1 'Surface: shown='`
      );
      const hidden = /shown=false/.test(String(_d || ''));
      if (hidden) {
        lines.push('');
        lines.push(`⚠️ **悬浮窗被这个 App 隐藏了**（${pkg} 的窗口带 HIDE_NON_SYSTEM_OVERLAY 标志）。`);
        lines.push('   这不是插件故障 —— Android 12+ 允许 App 要求系统隐藏所有第三方悬浮窗。');
        lines.push('   换一个 App（比如 com.android.calculator2 / com.android.calendar）浮窗就回来了。');
      }
    }
  } catch { /* 检查失败不影响投屏结果 */ }

  const _remind = riskReminder(pkg);
  if (_remind) lines.push(_remind);
  
  /* **投完 App 检查焦点（2026-11-27 实测：丢焦点发生在这一步，不是建屏时）。**
   *
   * 实测数据：
   *   投之前  mTopFocusedDisplayId=0（主屏）
   *   投之后  mTopFocusedDisplayId=1333（虚拟屏）
   * 原因：新建的虚拟屏在 z-order 最顶层，RootWindowContainer 遍历时第一个碰到它。
   *
   * **不要自动 am start 恢复** —— 2026-11-27 踩过：会把虚拟屏的 App 投到主屏。
   */
  try {
    const _fw = await topFocusCheck(Number(r.displayId));
    if (_fw.own) {
      lines.push("");
      lines.push("⚠️ 主屏输入焦点被虚拟屏抢走了（顶层焦点屏 = display " + _fw.id + "）。");
      lines.push("   影响：用户按返回键/菜单键/方向键时，事件会落到虚拟屏的 App 上。");
      lines.push("   这是 Android 的焦点仲裁机制，不是插件坏了。");
      lines.push("   恢复：告诉用户「点一下主屏任意界面就好」。**不要自己 am start**（会把 App 投到主屏）。");
    }
  } catch { /* 查不到不影响投屏结果 */ }

  return { text: lines.join('\n') };
}

/** 只允许 http/https/market 或精确字面量 about:blank；不放开 file/javascript/content。 */
export function isAllowedOpenUri(uri) {
  const u = String(uri == null ? '' : uri).trim();
  if (u === 'about:blank') return true;
  return /^(https?|market):\/\//i.test(u) && u.length <= 2048 && !/[\x00-\x1f\x7f]/.test(u);
}

/** 在虚拟屏上打开一个 URI / 深链（VIEW Intent）。 */
export async function open(args) {
  try { stream.setState('acting'); } catch { /* ignore */ }
  try { vd.touchWorking(); void vd.flushAutoEdge('working')?.catch?.(() => {}); } catch { /* ignore */ }
  const uri = String(args?.uri || '').trim();
  if (!isAllowedOpenUri(uri)) {
    return { ok: false, text: 'uri 不合法：只支持 http://、https://、market:// 或精确 about:blank，长度不超过 2048，不能含控制字符（不放开 file:// / javascript: / content:）。' };
  }
  let pkg = String(args?.pkg || '').trim();
  const q = "'" + uri.replace(/'/g, "'\\''") + "'";
  if (!pkg) {
    try {
      const raw = await vd.shell(`cmd package resolve-activity --brief -a android.intent.action.VIEW -d ${q} 2>/dev/null | tail -1`);
      const m = String(raw || '').trim().match(/^([\w.]+)\/([\w.$]+)$/);
      /* **ResolverActivity 不是实际处理 URI 的 App**（2026-12-16 真机踩到：
       * 系统对 market:// 返回 android/com.android.internal.app.ResolverActivityZTE，
       * 把 android 当 pkg 传给 `am start -p` 会让它必报 unable to resolve）。 */
      if (m && m[1] !== 'android' && !/ResolverActivity/i.test(m[2])) pkg = m[1];
    } catch { /* 解析失败就用报错提示 pkg */ }
  }
  if (!/^[a-z][\w.]*$/i.test(pkg) || pkg === 'android') {
    return { ok: false, text: '打开失败：解析不到唯一处理这个 URI 的 App（系统返回了选择器或多个候选）。请传 pkg（例如 com.android.vending 或浏览器包名）。' };
  }
  /* 和 launch 一样，在投屏前先定级：open 也会把一个 App 带到前台，
   * 后续 input 读的是同一份全局风控等级（2026-12-17 审查 P3-4）。 */
  const _risk = await assessLaunchRisk(pkg, args);
  const r = await vd.launch(pkg, '', 'move', uri);
  const outText = String(r.out || '').trim();
  const startFailed = /(^|\n)\s*(Error|Exception|Bad component|No activities found|Activity not started)/i.test(outText);
  if (!r.displayId || startFailed) {
    return { ok: false, text: `打开失败：${r.hint || outText.slice(0, 300) || '未知'}` + (outText ? `\n原始输出：${outText.slice(0, 300)}` : ''),
      displayId: r.displayId, pkg, uri, landedOnVd: r.landedOnVd };
  }
  const lines = [
    `已在虚拟屏 display=${r.displayId} 发出打开请求：${uri}`,
    `目标包：${pkg}；${r.landedOnVd ? '已确认目标屏前台包含该 App' : '3 秒内未确认目标屏前台（可能仍在加载，请用 vdisplay_status/vdisplay_ui 复查）'}`,
  ];
  if (_risk.level) {
    lines.push(`风控等级：${_risk.level}（${_risk.source}）→ 后续注入按这一档的参数执行`);
    if (_risk.source === '查表建议') {
      lines.push('   这是 risk.json 的建议值，不是你判断的。要改就传 level 参数。');
    }
  } else {
    lines.push('风控等级：未定级 → 注入会按 L3 保守档执行（慢但安全）');
    lines.push('   建议这次调用就传 level 参数，别再单独调一次。');
  }
  if (r.mainChanged) lines.push('⚠️ 主屏前台变了，请按 vdisplay_launch 的提示处理。');
  const _remind = riskReminder(pkg);
  if (_remind) lines.push(_remind);
  return {
    text: lines.join('\n'),
    displayId: r.displayId, pkg, uri, landedOnVd: r.landedOnVd, mainChanged: r.mainChanged,
  };
}

/**
 * Android 13/MIUI 的 `dumpsys activity` 没有 -d 参数（会报 Unknown command: -d）。
 * 这时退回全局 `dumpsys activity top`，按虚拟屏尺寸/焦点包名从多段 ACTIVITY 中
 * 选出虚拟屏那一段，并在它的 ACTIVITY 行补上 displayId，交给 parseTopDump。
 *
 * @param {string} raw `dumpsys activity top` 的完整输出
 * @param {number} disp 目标虚拟屏 id
 * @param {{width?:number, height?:number, focusedApp?:string}|null} st vd.status() 结果
 * @returns {string} 选中的 ACTIVITY 段；找不到返回空串
 */
export function selectVirtualActivityDump(raw, disp, st) {
  const lines = String(raw || '').split('\n');
  const heads = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^\s*ACTIVITY\s+([\w.$]+\/[\w.$]+)/);
    if (m) heads.push({ i, pkg: m[1] });
  }
  if (!heads.length) return '';

  const W = Number(st?.width) || 0;
  const H = Number(st?.height) || 0;
  const fpkg = vd.parseFocusPkg(st?.focusedApp || '');

  let best = null;
  for (let k = 0; k < heads.length; k += 1) {
    const h = heads[k];
    const end = k + 1 < heads.length ? heads[k + 1].i : lines.length;
    const seg = lines.slice(h.i, Math.min(end, h.i + 80)).join('\n');
    if (W && H && !new RegExp(`mBounds=Rect\\(0, 0 - ${W}, ${H}\\)`).test(seg)) continue;
    const resumed = /mResumed=true/.test(seg);
    const pkgHit = fpkg && h.pkg.startsWith(fpkg + '/');
    const score = (resumed ? 2 : 0) + (pkgHit ? 4 : 0);
    if (!best || score > best.score) best = { ...h, end, score };
  }
  if (!best) return '';

  const seg = lines.slice(best.i, best.end);
  seg[0] += ` displayId=${disp}`;
  return seg.join('\n');
}

async function activityTopForDisplay(disp, st) {
  let raw = '';
  try {
    raw = await vd.shell(`dumpsys activity -d ${disp} top 2>/dev/null`);
  } catch {
    /* Android 13 的 dumpsys 会把它当未知参数；走下面的全局 dump 兜底 */
  }
  if (raw && !/Unknown command:\s*-d|Unknown argument:\s*-d|Bad activity command/i.test(raw)) return raw;
  const all = await vd.shell('dumpsys activity top 2>/dev/null');
  return selectVirtualActivityDump(all, disp, st);
}

/**
 * **读虚拟屏上 App 的控件树** —— 比截图+OCR 快一到两个数量级。
 *
 * 用户 2026-11-25 提到 CLI-Anything（港大 HKUDS），它的主张是
 * 「用结构化命令替代脆弱的 GUI 像素操控」。安卓上等价物就是控件树：
 * `dumpsys activity top` 的输出带 `displayId=`，能按虚拟屏过滤，
 * 而且**不需要无障碍权限**（`uiautomator dump` 在这台机器上静默失败）。
 *
 * 所以这是**主路径**：能读树就走树（几十毫秒、精确、有 id），
 * 读不到（游戏/Flutter/自绘 UI）再降级到 `vdisplay_text` + 截图。
 *
 * @param {{displayId?:number, onlyClickable?:boolean, limit?:number}} args
 */
export async function ui(args = {}) {
  const U = await import('./ui-tree.js');
  const st = await vd.status().catch(() => null);
  const disp = Number(args?.displayId || (st && st.displayId) || 0);
  if (!disp) return { ok: false, text: '还没有虚拟屏。先调 vdisplay_start。' };

  let raw = '';
  try {
    /* **必须带 -d <displayId>。**
     *
     * 2026-11-26 实测根因：`dumpsys activity top` 只 dump **焦点屏**（display 0），
     * 虚拟屏上的 activity 一个字节都不在里面 —— 除非焦点恰好落在那块虚拟屏上
     * （所以之前测试时偶然能看到，切回主屏就消失，表现为「不稳定」）。
     *
     * `dumpsys activity -d N top` 才是按屏 dump，实测 606 行、ACTIVITY + View Hierarchy 齐全。
     * help 里的原话：`-d: limit output to given display.`
     */
    raw = await activityTopForDisplay(disp, st);
  } catch (e) {
    return { text: '读控件树失败：' + String(e?.message || e).slice(0, 80) };
  }

  const parsed = U.parseTopDump(raw, disp);
  if (!parsed.elements.length) {
    return {
      text: (parsed.activity
        ? '找到 ' + parsed.activity + '，但没解析到可见控件。'
        : '这块屏上没找到 activity（可能是游戏/自绘 UI，或 App 还没渲染完）。')
        + '\n这种情况请退回截图路线：vdisplay_text 或 vdisplay_shot。',
    };
  }

  /* **必须传屏幕尺寸**，否则算不出 nx/ny。
   * 2026-11-30：用户实测 AI 在计算器上连续点错，
   * 因为它得自己拿像素除以屏幕宽度，算错了。
   * 现在直接给 nx/ny，AI 原样粘贴即可。
   */
  const _vw = Number(st && st.width) || 720;
  const _vh = Number(st && st.height) || 1592;
  const r = U.renderElements(parsed.elements, {
    vw: _vw, vh: _vh,
    limit: Number(args?.limit) || 60,
    onlyClickable: Boolean(args?.onlyClickable),
  });

  const head = [
    `屏 ${disp} 上的 activity：${parsed.activity}`,
    `可见控件 ${r.total} 个，列出 ${r.shown} 个（nx/ny 可直接传给 vdisplay_input；括号里是像素和尺寸）`,
    '',
  ].join('\n');
  return { text: head + r.text };
}

/* 同一位置的点击记录：key = displayId|nx|ny → 最近的时间戳。
 * 为什么需要：点偏之后模型会「换坐标重试」，而插件原来对重试毫无约束，
 * 文案还在鼓励「点错了就重试」—— 对风控 App 这才是真正加风险的动作。
 * 放模块作用域，不能放函数里（这个项目踩过 3 次）。 */
const _tapGuard = new Map();
const TAP_GUARD_MS = 10 * 1000;
const TAP_GUARD_MAX = 2;

export async function input(args) {
  /* 操作期间保持亮屏（悬浮窗读信号文件），避免 10 分钟锁屏打断。 */
  try { vd.touchKeepAwake(); } catch { /* ignore */ }
  /* **同一位置 10 秒内最多点 2 次。** 超过就拦住并提示换定位方式。 */
  try {
    if (String(args?.kind || 'tap') === 'tap') {
      const nx = Number(args?.nx), ny = Number(args?.ny);
      if (Number.isFinite(nx) && Number.isFinite(ny)) {
        const disp = vd.getActive()?.displayId ?? 0;
        const key = `${disp}|${nx.toFixed(2)}|${ny.toFixed(2)}`;
        const now = Date.now();
        const arr = (_tapGuard.get(key) || []).filter((t) => now - t < TAP_GUARD_MS);
        if (arr.length >= TAP_GUARD_MAX) {
          return {
            ok: false,
            blocked: true,
            reason: 'same-spot',
            text: `⚠️ 10 秒内已在同一位置（nx=${nx.toFixed(2)} ny=${ny.toFixed(2)}）点了 ${arr.length} 次，已拦住。\n`
              + '重复点同一坐标不会让结果变好，只会加重风控。请先截图确认为什么没生效，'
              + '或者换定位方式（vdisplay_tap_id / 模板匹配 / 重新量坐标）。',
          };
        }
        arr.push(now);
        _tapGuard.set(key, arr);
        /* 上限：key 是「屏+坐标」，二维场景几乎不重复，不清理会一直涨
         *（2026-12-07 复核指出）。超过 200 条就清一遍过期的。 */
        if (_tapGuard.size > 200) {
          for (const [k, v] of _tapGuard) {
            const fresh = v.filter((t) => now - t < TAP_GUARD_MS);
            if (fresh.length) _tapGuard.set(k, fresh); else _tapGuard.delete(k);
            if (_tapGuard.size <= 100) break;
          }
        }
      }
    }
  } catch { /* 护栏失败不能挡住正常操作 */ }

  // **告诉推流「在操作」**：胶囊显示「AI 点按」，用户才知道 AI 在干活
  try { stream.setState('acting'); stream.touch(); } catch { /* 推流没开就算了 */ }
  /* **自动边缘光效：AI 在操作 → 青色环绕。**
   * 用户明确要求「工作中不需要 AI 操作这个边」，所以由插件自己挂。 */
  try { vd.touchWorking(); void vd.flushAutoEdge('working')?.catch?.(() => {}); } catch { /* 光效失败不影响操作 */ }
  // **记下坐标**：推流帧上会画出十字，用户能直接看到 AI 点在哪
  try {
    const a0 = args || {};
    // **像素坐标要按屏幕尺寸归一化，不是除以 100000。**
    // 原来 x/100000 是拍脑袋的：720 宽的屏上 x=360 会算成 0.0036，
    // 十字画在左上角，跟实际点的地方完全不对。
      /* **收集所有触点，不能只取一个。**
       *
       * 2026-11-22 独立审计抓到的三个真缺陷：
       *   ① multitouch 的参数是 p1/p2/p2To，而这里只认 nx/ny 和 x/y
       *      → 双指操作**一个标记都不画**
       *   ② swipe 只画起点，看不见「滑到哪」
       *   ③ 只记一个点，连续点击时后一次覆盖前一次
       */
      const pts = [];
      let verStatus = null;
      if (a0.x !== undefined || a0.y !== undefined) {
        verStatus = await vd.status().catch(() => null);
      }
      const pushPt = (o) => {
        if (!o) return;
        const nx = Number(o.nx), ny = Number(o.ny);
        if (Number.isFinite(nx) && Number.isFinite(ny)) { pts.push([nx, ny]); return; }
        const px = Number(o.x), py = Number(o.y);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          const sw = (verStatus && verStatus.width) || 720;
          const sh = (verStatus && verStatus.height) || 1592;
          pts.push([px / sw, py / sh]);
        }
      };
      pushPt(a0);                                               // tap / hold
      pushPt({ nx: a0.nx1, ny: a0.ny1, x: a0.x1, y: a0.y1 });   // swipe 起点
      pushPt({ nx: a0.nx2, ny: a0.ny2, x: a0.x2, y: a0.y2 });   // swipe 终点
      pushPt(a0.p1);                                            // multitouch 第一指
      pushPt(a0.p2);                                            // multitouch 第二指
      pushPt(a0.p2To);                                          // multitouch 第二指终点
      if (pts.length) {
        // **两个后端各自独立 try。**
        // 原来整段共用一个 try/catch：stream.markTap 一抛错，后面的
        // framesrv.markTap 就被跳过，用户看不到点击位置（实机踩到）。
        try {
          for (const pt of pts) stream.markTap(pt[0], pt[1], String(a0.kind || 'tap'));
        } catch { /* 慢路径失败不影响快路径 */ }
        try {
            /* **不 await：标记丢一帧无所谓，但堵住操作很要命。**
             *
             * 2026-11-24 审查算过：fsrv.markTap 是串行 HTTP，单点超时 600ms，
             * 6 个触点最坏要等 3.6 秒 —— 而这段跑在 daemon 的全局互斥锁里
             * （input 在 MUTATING 名单里），会把后续所有写操作一起堵住。
             *
             * 标记只是给用户看的视觉反馈，晚一帧、少一个点都不影响动作本身。
             */
            /* 取一次当前屏 id，给 markTap 用（异步，拿不到就不传）。 */
            let _markDispId = (verStatus && verStatus.displayId) || null;
            import('./framesrv.js').then((fsrv) => {
              for (const pt of pts) {
                /* **必须传 displayId。**
                 * 2026-11-25 对抗审查抓到：不传就走 framesrv 的 activeDisplayId，
                 * 多屏时点 A 屏、波纹画到 B 屏上 —— 用户看到的是错的位置。
                 */
                try { fsrv.markTap(pt[0], pt[1], _markDispId).catch(() => {}); } catch (e) { /* ignore */ }
              }
            }).catch(() => {});
        } catch { /* 快路径失败不影响慢路径 */ }
      }
  } catch { /* 没坐标就算了（滑动这类） */ }
  const kind = String(args?.kind || '').trim();
  /* **风控提醒，按「当前屏上的 App」判断，不是全局单值。**
   * 2026-11-26 审查抓到两个问题：
   *   ① 只挂在最后一条 return 上 → 注入失败/画面没变/参数写错时恰好不提醒；
   *   ② 全局单值判断 → 给任意 App 定过级后，当前 App 会显示别人的等级（更危险）。
   * 现在：一次算好，所有 return 都带上；判断用 pkg 比对。
   */
  let _riskWarn = '';
  let _preStatus = null;
  try {
    const cur = vd.getRiskAssessment ? vd.getRiskAssessment() : null;
    _preStatus = await vd.status().catch(() => null);
    const st0 = _preStatus;
    /* 与 vd.js 用同一个解析：两套正则曾对同一条 dumpsys 给出不同包名，
     * 一个说「没评估」、另一个照常执行（2026-12-05 查到的多因之一）。 */
    const onScreenPkg = vd.parseFocusPkg ? vd.parseFocusPkg(st0 && st0.focusedApp) : '';
    if (cur && cur.level && cur.level !== '?' && cur.pkg === onScreenPkg) {
      _riskWarn = '\n风控等级：' + cur.level + (cur.mode ? '（' + cur.mode + '）' : '');
    } else if (onScreenPkg) {
      _riskWarn = '\n⚠️ 当前 App（' + onScreenPkg + '）的风控还没评估'
        + (cur && cur.pkg ? '（你上次评估的是 ' + cur.pkg + '）' : '')
        + ' —— 建议先调 vdisplay_risk 定级（L0..L5）。';
    }
  } catch { /* 取不到就不提醒，不阻塞操作 */ }
  // **hold 必须在这个白名单里。**
  // vd.js:1568 早就实现了 kind==='hold'（60Hz 连续 MOVE，驱动游戏摇杆），
  // 但这里漏了它 → 模型传 hold 直接被拒，README 宣传的「60Hz 摇杆走路」
  // 只有命令行能用，模型完全够不着（对抗审查发现的）。
  // **multitouch 已通过实测**（2026-11-19 晚）。关键是「不要自己编码 index」——
  // 反编译 scrcpy 的 classes.dex 发现它自己算 index 并 OR 上 5/6，
  // 我们只要发基础 action(0/1/2)。修正后 Inconsistent=0、Dropping=0。
  /* **白名单必须和 vd.input 支持的分支一致**（2026-12-03 补 pinch）。
   * 这里漏一个 kind 的后果是：模型传了也被拒，功能等于不存在 ——
   * 比"没实现"更糟，因为文档里写着能用。
   */
  const KINDS = ['tap', 'swipe', 'hold', 'multitouch', 'pinch', 'text', 'key', 'paste'];
  if (!KINDS.includes(kind)) {
    return {
      text: 'kind 只能是 ' + KINDS.join(' / ') + '。'
        + 'hold 是按住不动（游戏摇杆/长按/挖方块）；'
        + 'pinch 是双指缩放（direction:"in" 缩小 / "out" 放大 + scale）。'
        + _riskWarn,
    };
  }
  /* **坐标体系提醒**（2026-12-03 加，两次实测踩到）。
   *
   * 两个子代理都用 x/y 传了「从 418 宽截图里量的像素」，
   * 而设备是 720 宽 —— 偏 1.72 倍，点 8 出 7、点 1 出 4，
   * 花十几分钟以为是工具坏了。
   *
   * 判据：给的 x/y 落在上次截图尺寸范围内，而截图比屏幕小 —— 高度可疑。
   * 这时不拦（可能人家就是要点那个设备像素），但把正确的 nx/ny 算出来告诉它。
   */
  let _coordWarn = '';
  if ((args?.x != null || args?.y != null) && _lastShotImgW > 0) {
    try {
      const _sx = Number(args.x), _sy = Number(args.y);
      let _dw = 0;
      try { if (_preStatus && Number(_preStatus.displayId) === Number(vd.getActive?.()?.displayId)) _dw = Number(_preStatus.width) || 0; } catch {}
      if (!_dw) _dw = Number((await vd.status()).width) || 0;
      const _looksLikeImagePx = _dw > _lastShotImgW
        && (Number.isFinite(_sx) ? _sx <= _lastShotImgW : true)
        && (Number.isFinite(_sy) ? _sy <= _lastShotImgH : true);
      if (_looksLikeImagePx) {
        _coordWarn = `\n\n⚠️ **坐标体系提醒**：你给的 x=${_sx} y=${_sy} 落在刚才那张截图的范围里`
          + `（图 ${_lastShotImgW}x${_lastShotImgH}），而设备是 ${_dw}px 宽。`
          + `x/y 是**设备像素**，不缩放 —— 如果你是从图上量的，这一下会偏 ${(_dw / _lastShotImgW).toFixed(2)} 倍。`
          + `换算成 nx/ny 就是 nx=${(Number.isFinite(_sx) ? (_sx / _lastShotImgW).toFixed(3) : '?')}, `
          + `ny=${(Number.isFinite(_sy) ? (_sy / _lastShotImgH).toFixed(3) : '?')}，下次直接用这个。`;
      }
    } catch { /* 查不到就不提醒 */ }
  }

  const r = await vd.input(kind, { ...(args || {}), ...(_preStatus ? { __preStatus: _preStatus } : {}) });

  /* **记下这次动作**（2026-12-01 加；2026-12-03 移到连拍之前）。
   * vdisplay_burst / 自动连拍要用它画落点十字、写标签、定位「操作时刻」。
   * 必须在这里记 —— 放到后面的话，连拍拿到的是上一次动作的位置和时间。
   */
  _lastAction = {
    kind,
    nx: args?.nx, ny: args?.ny,
    nx1: args?.nx1, ny1: args?.ny1,
    nx2: args?.nx2, ny2: args?.ny2,
    label: kind === 'tap' ? '点击' : (kind === 'swipe' ? '滑动' : kind),
  };
  _lastActionAt = r.frameAt || 0;
  /* **同时记下时间戳**（2026-12-03 加）。
   * 新架构的 frameAt 是 DisplayHost 的全局帧计数，和 burst 窗口的帧号
   * 不是一个体系 —— 必须用时间戳换算才准。
   */
  _lastActionAtMs = Date.now();

  let shotInfo = '';
    /* **默认就截图**（2026-12-01 改）：`changed` 只说明变了，
     * 说明不了「变对了还是点错了」—— 唯一能给判断依据的是画面本身。
     * 截图 +225-623ms，换掉一轮 6-9 秒的模型往返，值。
     * 批量连续操作时传 shotAfter:false 可关。
     */
    const _wantShot = args?.shotAfter !== false;   // 默认 true
    if (_wantShot && r.blocked !== true && (r.ok !== false || r.changed === false)) {
    /* **改用 9 格连拍**（2026-12-03 改）。
     *
     * 单张截图只有「现在」，看不出「点之前 → 点之后」；burstCapture 一次给 3x3=9 格，
     * 覆盖最近几秒，每格带相对操作时刻的毫秒数、阶段标签和落点十字 —— 判断点对没点对更直接。
     *
     * 代价：它内部先等 700ms 让点击后的帧进入缓冲，再解码 9 帧（约 350ms），比单张截图慢。
     * 连拍失败（解码器起不来 / 没有视频流 / 抓帧失败）就退回单张截图 —— 这一步不能什么都不返回。
     */
    const _burstCtx = {};
    if (r.frameSettled === true) _burstCtx.__alreadySettled = true;
    if (r.displayId != null) _burstCtx.__displayId = r.displayId;
    else if (_preStatus && _preStatus.displayId != null) _burstCtx.__displayId = _preStatus.displayId;
    let _fi0 = null;
    try { if (_preStatus?.focusedApp && vd.parseFocusInfo) _fi0 = vd.parseFocusInfo(_preStatus.focusedApp); } catch { /* ignore */ }
    _burstCtx.__focusInfo = _fi0 && _fi0.pkg ? _fi0 : { pkg: '', activity: '' };
    const burst = await burstCapture(_burstCtx);
    if (burst.ok && burst.degraded && burst.path) {
      /* 降级成单帧：没有 9 格的字段，照实说，别打印 undefined。 */
      shotInfo = '\n' + String(burst.text || '');
    } else if (burst.ok && burst.path) {
      shotInfo = `\n画面（9 格连拍）：${burst.path}`
        + `\n  ${burst.cells} 格，画布 ${burst.canvasW}x${burst.canvasH}，`
        + `覆盖最近约 ${(Number(burst.spanMs || 0) / 1000).toFixed(1)} 秒（${burst.fps} fps）`
        + `\n  每格左上角 = 相对操作时刻的毫秒数（负数是操作前）；右上角 = 阶段；格边蓝=前 黄=中 绿=后。`
        + `\n  **这就是现在屏上的样子** —— 看一眼就知道点对没点对。用 read_image 打开；点错了就换坐标或换目标重试。`;
    } else {
      /* **连拍不可用时必须退回单张**（2026-12-03）。
       * 418 是 token 甜点：42px 网格下 418 宽 = 10x22 格 = 220 token；
       * 540 宽 = 13x29 格 = 377 token（多 71%）。实测 418 宽文字仍可读。
       */
      const shot = await vd.shot(undefined, { width: Number(args?.width) || 418 });
      if (shot.ok) {
        shotInfo = shot.unchanged
          ? `\n画面：${shot.path}（和上次一样，可直接复用）`
          : `\n画面：${shot.path}（${shot.width}x${shot.height}）`
            + `\n  **这就是现在屏上的样子** —— 看一眼就知道点对没点对。`
            + `\n  用 read_image 打开。点错了就换个坐标或换个目标重试。`;
        shotInfo += `\n  （连拍不可用，已退回单张：${String(burst.hint || burst.text || '未知原因').split('\n')[0].slice(0, 80)}）`;
      }
    }
  }

  /* ═══ 第二阶段：L4 硬阻断 / L3 警告的人类可读文本 ═══════════════════
   *
   * vd.input() 返回的 `blocked` / `l3Warning` 字段如果不在这里翻成文字，
   * AI 只会看到「注入失败：这个 App 是 L4…」这一句，容易以为是自己写错了参数、
   * 换个方式再试一次 —— 而这正是 L4 要防的事。所以这里明确写成「不要再试」。
   */
  /* **系统设置界面要提醒全局副作用**（2026-12-02 加，用户实测踩到）。
   *
   * 用户原话：「你总是拉我屏幕亮度干什么？我的自动亮度的，
   * 被你搞成关闭自动亮度和最低亮度干什么？」
   *
   * 根因：子代理在虚拟屏上打开「设置」调亮度，但**亮度是全局设置**，
   * 不分虚拟屏 —— 改了就影响用户主屏，而且用户不知道。
   *
   * 这类「在设置界面里点」的操作，AI 以为是操作虚拟屏，
   * 实际是在改用户的手机。必须明确警告。
   */
  const _GLOBAL_SETTING_SENSITIVE = [
    '亮度', '自动调整亮度', '阳光模式', '深色模式', '护眼模式',
    '字体', '显示大小', '自动熄屏', '音量', '震动',
    'WiFi', 'WLAN', '蓝牙', '移动网络', '飞行模式',
    '勿扰', '定位', 'NFC', '电池', '存储',
  ];
  let _globalWarn = '';
  try {
    /* **判据用 r.ok**（2026-12-02 修）。
     * 原来用 `String(r.out || '').includes('注入')`，但 r.out 的格式是
     * 「已在 display=N 注入 tap（（已注入））」—— 确实含"注入"，
     * 但前面的 `st?.displayId` 引用了不存在的变量 st，
     * 抛异常被 catch 吞掉，整段永远不执行。
     */
    if (r.ok !== false) {
      /* 查当前屏上是不是设置 App；displayId 复用本轮结果，不再重复 vd.status()。 */
      const _d = r.displayId || _preStatus?.displayId;
      if (_d) {
        const _top = await vd.shell(
          `dumpsys activity activities 2>/dev/null | sed -n '/Display #${_d}/,/Display #/p' | grep -m1 topResumedActivity`
        );
        if (/com\.android\.settings/.test(String(_top || ''))) {
          _globalWarn = '\n\n⚠️ **你正在操作系统设置界面。** 这里的设置是**全局的**，'
            + '不分虚拟屏 —— 改了就影响用户手机本身（比如亮度、音量、WiFi）。'
            + '\n如果只是测试点击，建议换个 App 或明确知道自己在改什么。';
        }
      }
    }
  } catch { /* 查不到就不警告 */ }

  if (r.blocked === true && r.reason === 'L4') {
    return {
      text: '⛔ 已阻断：这个 App 是 L4（禁止档，如抢购/游戏），只允许人工操作，这次一次点击都没发出去。\n'
        + '不要再换参数、换坐标、换 kind 重试 —— 重试同样会被阻断，而且徒增风控痕迹。\n'
        + '正确做法：vdisplay_edge { state: "critical", reason: "L4 禁止档，交给用户" }，'
        + '然后 handoff 给用户，由他本人在主屏操作。',
      blocked: true,
      reason: 'L4',
    };
  }
  const _l3Warn = (r.l3Warning === true)
    ? '\n\n⚠️ L3（严格）App 上的写操作。规范要求先问用户再做 —— 注意：无论用户是否同意，工具都会拦住，改数据要交给人。这是第一次，已执行；如果用户没同意，请立即停止。'
    : '';
  // changed 必须透传：false 表示"动作发出去了但画面没变"，这是有效信息，
  // 不是"注入失败"。早期把它包成"注入失败"会让调用方以为工具坏了。
  /* **主屏有没有被顶掉**（2026-11-29 加，11-30 修位置）。
   *
   * 场景：虚拟屏上点日历里的「天气」卡片，那个 App 会 startActivity
   * 且 Intent 不带 display flag —— 系统默认把它送到主屏。
   * Android 固有行为，插件拦不住，但必须告诉调用方。
   *
   * **必须放在所有提前 return 之前**：外部 Intent 把主屏顶掉时，
   * 虚拟屏往往一点没变（changed=false），走的是下面那条提前 return。
   * 第一版把它写在了最后的正常 return 上，最该提示的场景反而不提示。
   */
  const _degradeTip = r.degradeWarning ? ('\n' + String(r.degradeWarning)) : '';
  const _mainTip = (() => {
    try {
      if (r.mainChanged !== true) return "";
      const mf = r.mainFocusAfter;
      if (!mf) return "";
      return "\n提示：主屏当前焦点是 " + mf
        + "。如果这不是用户原本在用的，可能是刚才那一下触发了外部 Intent"
        + "（Android 会把它送到主屏）。";
    } catch { return ""; }
  })();

  if (r.changed === false && r.hint) return { text: `${r.hint}\n（display=${r.displayId}，${kind} 已发出）${shotInfo}` + _riskWarn + _l3Warn  + _mainTip + _degradeTip };
  /* **被拦截 ≠ 注入失败。**
   *
   * 2026-11-28 审查指出：blocked 走 ok:false 那条分支会被显示成
   * 「注入失败：…」，AI 会当成 bug 去重试，重试本身是风控特征。
   * 所以单独一条，措辞要明确「这是设计上的边界，不是坏了」。
   */
  if (r.blocked === true) {
    return {
      text: `${r.hint || "这一步被风控规则拦下了"}`,
      blocked: true,
      reason: r.reason,
      displayId: r.displayId,
    };
  }
  if (!r.ok && r.hint) return { ok: false, hint: r.hint, text: `注入失败：${r.hint}` + shotInfo + _riskWarn + _l3Warn + _mainTip };
  const tail = r.out ? `（${r.out}）` : '';
  /* **每次注入都带一句风控状态。**
   * 2026-11-26：隔壁 AI 操作拼多多 85 次，一次 vdisplay_risk 都没调，
   * 浮窗一直「未评估」。提醒只在 launch 时出现过 7 次，AI 当无关信息忽略了。
   * 改在每次 input 返回里带上 —— 这才是真正触发风控的动作。 */
  /* **把用的手段说给 AI 听**（2026-11-28）。
   *
   * 以前 AI 只看到「已注入 tap」，不知道背后用了什么参数。
   * 现在把等级/等待/散布带上，这样：
   *   ① AI 知道为什么这次慢（不是因为卡的）
   *   ② AI 能向用户解释「我在用 L2 拟人化，所以每一步多等 1.6 秒」
   *   ③ 出问题时有据可查
   */
  /* **把 changed 交出去**（2026-12-01 加）。
   *
   * 子代理审查抓到：`vd.input()` 每次都算了 changed，
   * 但 tools.js 只在 changed===false 时才提，成功的路径
   * 一个字都不带 —— 于是 `changed:true` 和 `changed:null`
   * 在 AI 眼里完全一样。
   *
   * 后果：AI 不知道这一下到底生效了没，只能再调 vdisplay_shot
   * 或 vdisplay_text 去看，每次多一轮 6-9 秒的模型往返。
   *
   * 三态必须分开说：
   *   true  → 画面确实变了，可以继续
   *   false → 没变（但已经过了轮询），可能没生效
   *   null  → 没能判断（verify:false 或检测通道不可用）
   */
  const _changedText = (() => {
    if (r.changed === true) return " · 画面已变";
    if (r.changed === false) return " · 画面没变";
    return " · 没测变化（verify 关着）";
  })();

  const _tac = (() => {
    try {
      const t = r.tactic;
      if (!t || !t.level) return "";
      const parts = ["风控 " + t.level];
      if (t.humanMode) parts.push("human=" + t.humanMode + (t.human ? "（拟人）" : "（快）"));
      if (t.waitedMs > 0) parts.push("等待 " + Math.round(t.waitedMs) + "ms");
      if (t.size > 0) parts.push("落点散布 " + t.size);
      return "\n[" + parts.join(" · ") + "]";
    } catch { return ""; }
  })();
  /* **`then`：点完直接等结果，省掉一轮模型往返**（2026-12-01 加）。
   *
   * 用户和子代理都指出：点一下 → 等 AI 想 → 再调 wait_for，
   * 每步多一轮 6-9 秒。而这个等待是确定性的，完全可以合并。
   *
   * 用法：
   *   vdisplay_input({ kind:'tap', nx, ny,
   *                    then: { until:'text_appears', text:'成功', timeoutMs:5000 } })
   *
   * 合并后一次调用完成「点击 + 等结果」，返回里直接带条件是否成立。
   */
  let _thenInfo = '';
  let _thenOk = null;
  /* **then 写错了必须说出来，不能静默跳过**（2026-12-01 修）。
   *
   * 子代理实测：「then 被悄悄丢掉了：没有报错，也没有等结果」。
   * 根因：原来的守卫是 `typeof args.then === 'object'`，
   * 所以 `then: "text_appears"`（字符串）和各种拼错都被静默忽略。
   *
   * 现在：只要传了 then 但格式不对，就在返回里明确说。
   */
  if (args?.then !== undefined && args?.then !== null) {
    if (typeof args.then !== 'object' || Array.isArray(args.then)) {
      _thenInfo = '\n⚠️ `then` 参数被忽略了：它应该是个对象，比如'
        + ' { until:"text_appears", text:"成功", timeoutMs:5000 }，'
        + `你传的是 ${typeof args.then}。`;
    } else if (!args.then.until) {
      _thenInfo = '\n⚠️ `then` 参数被忽略了：缺 `until` 字段。'
        + '可选值：text_appears / text_gone / fingerprint_changes / '
        + 'stable / diff_gt / color_present';
    } else if (!THEN_UNTIL.includes(String(args.then.until))) {
      _thenInfo = '\n⚠️ `then.until` 的值「' + String(args.then.until)
        + '」不认识，等待被忽略。可选：' + THEN_UNTIL.join(' / ');
    }
  }
  if (args?.then && typeof args.then === 'object' && args.then.until
      && THEN_UNTIL.includes(String(args.then.until))) {
    try {
      const cond = args.then;
      const wr = await waitFor({
        until: cond.until,
        text: cond.text,
        timeoutMs: cond.timeoutMs,
        pollMs: cond.pollMs,
        color: cond.color,
        region: cond.region,
        threshold: cond.threshold,
        expensive: cond.expensive,
      });
      _thenOk = /找到了|出现了|已消失|稳定|变了|成功|成立/.test(String(wr?.text || ''));
      _thenInfo = '\n' + (wr?.text || '（等待无结果）');
    } catch (e) {
      _thenInfo = '\n等待条件时出错：' + String(e?.message || e).slice(0, 100);
    }
  }

  return { text: `已在 display=${r.displayId} 注入 ${kind}${tail}${shotInfo}` + _riskWarn + _tac + _l3Warn  + _mainTip + _degradeTip + _changedText + _thenInfo + _globalWarn + _coordWarn };
}

export async function shot(args) {
  try { stream.setState('looking'); } catch { /* ignore */ }
  const frames = Number(args?.frames) || 1;

  // frames=1 → 单张截图（读字用）
  if (frames <= 1) {
    const region = (args?.region && typeof args.region === 'object') ? args.region : null;
    // **不做自动裁剪浏览器壳了**（原来的 crop:'content' 已移除）。
    //
    // 原因是经过对抗审查和实测，这个功能有三个拿不到的假设：
    //   ① 壳在底部 —— 实测这台 Edge 顶部还会有翻译条，clientHeight 从 1372 变 1276，
    //      只从底部切会把顶部壳留下、同时切掉 96px 真实内容；
    //   ② 单位不变 —— layoutViewport 是 deprecated 字段（可能是 DP 也可能是 CSS px），
    //      那个 flag 一翻，裁剪量从 220 变 906，直接切掉一半画面；
    //   ③ 前台真是浏览器 —— 不校验时虚拟屏上开着设置页也会被切掉底部。
    // 而它只省 13%，region 已经能更好地解决"想看清"这个需求（2 倍细节、更便宜、不用猜）。
    // 所以宁可多花 13% 的 token，也不留三个静默出错的口子。
    //
    // 需要跳过浏览器壳时，用 region 显式选内容区，坐标自己给 —— 明确比自动猜可靠。
    const cropPx = 0;
    let cropNote = args?.crop === 'content'
      ? '\nℹ️ crop 已废弃：浏览器壳的上下分布拿不到可靠信号，自动裁会切错内容。想看细节请用 region。'
      : '';

    // region 时默认宽度不能超过 region 本身，否则是上采样（信息不增加，只花 token）。
    // 比如 region 只有 200 宽却交付到 540，放大 2.7 倍，图更贵但更清楚不了一分。
    const reqW = Number(args?.width) || 0;
    const defaultW = region ? Math.min(540, Math.max(240, Math.round(Number(region.w) || 540))) : 540;
    const outW = reqW || defaultW;
    const r = await vd.shot((args?.dir ? String(args.dir) : undefined), {
      width: outW,
      format: args?.format === 'png' ? 'png' : 'jpeg',
      cropPx,
      region,
    });
    if (!r.ok) return { ok: false, text: `截图失败：${r.hint}` };
    /* 记下图片尺寸，供 input() 判断 x/y 是不是「图里的像素」 */
    _lastShotImgW = Number(r.imageWidth) || 0;
    _lastShotImgH = Number(r.imageHeight) || 0;
    const lines = [`虚拟屏截图：${r.path}（displayId=${r.displayId}，屏 ${r.width}x${r.height}）`];
    if (r.unchanged) lines.push('画面和上次完全一样，可以直接复用这张，不用再看一次。');
    else lines.push('用 read_image 打开它就能看到界面。');
    /* **必须说清「图被缩放过」**（2026-12-03 加，实测踩到）。
     *
     * 现场：子代理用 adb shell input -d 直接注入，把这张图里的像素坐标
     * 当成了设备坐标 —— 图 418 宽、设备 720 宽，差 1.72 倍，
     * 于是「点 8 出来 7」「点 0 出来 00」，它一直以为是工具坏了。
     *
     * 一句话就能防住：图宽和设备宽不一样，x/y 用设备像素。
     */
    const _shotW = Number(r.imageWidth) || 0;
    const _shotH = Number(r.imageHeight) || 0;
    if (_shotW && _shotH && Number(r.width) && Number(r.height)
        && (_shotW !== Number(r.width) || _shotH !== Number(r.height))) {
      const _rx = (Number(r.width) / _shotW).toFixed(2);
      const _ry = (Number(r.height) / _shotH).toFixed(2);
      /* **两个轴都要说**（2026-12-04 审查）：只说宽度比例，模型会把 1.33 套到纵向，
       * 或者拿图高去比设备高，纵向差 0.75 倍 = 约 400px = 好几行按键。 */
      const _same = _rx === _ry;
      lines.push(`⚠️ **这张图是 ${_shotW}x${_shotH}，设备是 ${r.width}x${r.height}。**`
        + ( _same
          ? `缩放比例 x/y 都是 ×${_rx}。`
          : `逐轴比例：x×${_rx}、y×${_ry}（两轴不同，不能混用）。`)
        + 'x/y 一律按**设备像素**给。'
        /* **region 图的换算不一样**（2026-12-04 复核 R1）：这张图只是屏的一块，
         * 直接除图宽得到的是「区域内的比例」，而 input 按整屏解释。 */
        + (region
          ? `要换成整屏 nx/ny：nx = (${region.x || 0} + 图内 x × ${region.w} / 图宽) / ${r.width}，`
            + `ny = (${region.y || 0} + 图内 y × ${region.h} / 图高) / ${r.height}。`
          : '最稳的写法是用 nx/ny（0..1）：nx = 图内 x / 图宽，ny = 图内 y / 图高。'));
    } else {
      lines.push('点坐标时可以用 nx/ny（0..1 归一化）代替 x/y，不用自己算像素。');
    }
    // **裁剪后 nx/ny 的基准变了**：ny 按整屏算会落到壳里，偏一个裁剪量。
    // 对抗审查指出的第 4 条 —— 这里必须说清楚，否则模型照着推荐用 nx/ny 就会点歪。
    if (cropPx > 0) {
      lines.push(`⚠️ 已裁掉底部 ${cropPx}px 浏览器壳。这张图的 ny=0..1 对应的是「内容区」，不是整屏；`
        + '若要用整屏归一化坐标，请改用 x/y（设备像素）。');
    }
    if (region) lines.push('这是一张局部放大图：x/y 仍是**整屏设备像素**（区域偏移不会自动补），'
      + '最稳是用 nx/ny，按整屏比例给。');
    if (cropNote) lines.push(cropNote);
    lines.push('');
    /* **引导到 vdisplay_burst，不要引导 frames=9**（2026-12-01 改）。
     *
     * 子代理实测：`frames=9` 走 timeline.capture()，用 adb screencap 连拍，
     * 只有 1.9-2.5fps，而且会被缓存帧坑 —— 画面在动也可能采到 9 张一样的。
     * 它连续 4 次都报「只采到 1 个不同帧」，即使后台在重启 App。
     *
     * 真正能抓转场的是 vdisplay_burst：读视频缓冲（20-60fps），
     * 一条 ffmpeg 解码，还能回溯「操作前」的帧。
     */
    lines.push('想看"刚才发生了什么"用 **vdisplay_burst**（读视频缓冲，能抓到转场，约 350ms）。');
    return { text: lines.join('\n'), path: r.path, width: r.width, height: r.height };
  }

  /* **多帧分支已删除**（2026-12-02 用户要求）。
   *
   * 原来走 timeline.capture()：adb screencap 连拍，1.9-2.5fps，
   * 抓不到几百毫秒的转场。子代理实测连 4 次都只采到 1 个不同帧。
   *
   * 现在统一用 vdisplay_burst（读视频缓冲 20-60fps，能回溯操作前）。
   * 两个都留会让 AI 选错慢的那个。
   */
  return { ok: false, text: '多帧模式已移除。要看「刚才发生了什么」请用 vdisplay_burst。' };
}

export async function mainShot(args) {
  const focus = await vd.mainFocus();
  const r = await vd.mainShot((args?.dir ? String(args.dir) : undefined), {
    width: Number(args?.width) || 540,
    format: args?.format === 'png' ? 'png' : 'jpeg',
  });
  if (!r.ok) return { ok: false, text: `主屏截图失败：${r.hint}` };
  return { text: `主屏截图：${r.path}\n主屏当前焦点：${focus || '(未测到)'}` };
}

/** 注册失败的工具（本会话不可用），一句话说明；没有就返回空串。 */
function regFailureNote() {
  try {
    const fails = globalThis.__VDISPLAY_REG_FAILURES;
    if (!Array.isArray(fails) || !fails.length) return '';
    return `\n⚠️ ${fails.length} 个工具注册失败（本会话不可用）：`
      + fails.slice(0, 6).map((x) => String(x).slice(0, 60)).join('；');
  } catch { return ''; }
}

export async function status() {
  const st = await vd.status();
  const focus = await vd.mainFocus();
  if (!st.running) {
    return { text: `虚拟屏没有在运行。\n主屏焦点：${focus || '(未测到)'}\n所有屏：${Array.isArray(st.allDisplays) ? st.allDisplays.join(', ') : '(查询失败)'}` + regFailureNote() };
  }
  /* **把「屏上还有没有 App」变成明确的一句话。**
   *
   * 用户 2026-11-25：「App 被划掉或者崩了 AI 也要知道」。
   * 以前这里只报 displayId 和原始 dumpsys 串，AI 读不出「App 没了」。
   */
  let extra = '';
  try {
    const ss = await vd.screenState();
    const desc = vd.describeScreenState(ss);
    if (desc) extra = '\n' + desc;
    else if (ss.state === 'app' && ss.pkg) extra = `\n屏上 App：${ss.pkg}（${ss.taskCount} 个任务）`;
    else if (ss.state === 'unknown') extra = '\n（屏上状态没测到 —— dumpsys 可能超时，不代表正常）';
  } catch { /* ignore */ }
  let overlayExtra = '';
  try {
    const _id = Number(st.displayId) || 0;
    const _mode = wantsOverlay(_id);
    const _port = screenPorts.get(_id) || 0;
    let _win = '端口未记录';
    if (_port) {
      const w = await windowState(_port);
      if (!w.exists) _win = '窗口不存在';
      else if (w.shown === false) _win = '窗口存在但 Surface: shown=false（被系统或 App 隐藏）';
      else if (w.shown === true) _win = '窗口存在且 Surface: shown=true';
      else _win = '窗口存在，shown 未知';
    }
    overlayExtra = `\n悬浮窗模式：${_mode ? '有窗口（overlay:true）' : '无窗口（headless）'}；${_win}${_port ? '（port=' + _port + '）' : ''}`;
  } catch { /* 状态查询失败不阻塞 status */ }
  return {
    text: `虚拟屏运行中：displayId=${st.displayId}，SF id=${st.sfId}，已运行 ${st.uptimeSec} 秒，${st.width}x${st.height} @ ${st.dpi}dpi`
      + `\n主屏焦点：${focus || '(未测到)'}`
      /* **标出每块屏是什么**（2026-12-01 改）。
       * 子代理反馈：「我只建了一块屏，`所有屏：0, 586, 1779, 1780`
       * 里 1780 是哪来的没解释」。
       *
       * 现在标注：0=主屏，当前这块，其他叫「未识别」。
       */
      + (() => {
        const all = Array.isArray(st.allDisplays) ? st.allDisplays : null;
        if (!all) return '\n所有屏：(查询失败)';
        const labeled = all.map((d) => {
          const n = String(d);
          if (n === '0') return '0(主屏)';
          if (n === String(st.displayId)) return n + '(当前)';
          return n + '(其它屏：可能是推流镜像/旧屏，来源未确认)';
        });
        return '\n所有屏：' + labeled.join('  ');
      })()
      + extra
      + overlayExtra
      + regFailureNote(),
  };
}

export async function stop(args) {
  // **只关这一块屏的窗口，不要全关。**
  // 原来这里是不带参数的 overlayStop() = 全关 —— 用户有 2 块屏时销毁其中一块，
  // 两块的悬浮窗都会被关掉（对抗审查 S「Node 侧必须同步改」）。
  const stopDisp = vd.getActive()?.displayId;
  const stopPort = stopDisp != null ? (screenPorts.get(Number(stopDisp)) || 0) : 0;
  await overlayStop(stopPort || undefined, 'vdisplay-stop').catch(() => {});

  // **屏关了就停 framesrv** —— 用户的要求：「关闭就跟着自动关闭推流屏」
  /* **只停这一块屏的推流，不要全停。**
   *
   * 2026-11-23 审查抓到：原来 `fsrv.stop()` 不带 displayId = 全停，
   * 于是开着 3 块屏时对当前这块调 vdisplay_stop，另外两块的 framesrv
   * 也被杀掉 → 它们的窗口进「重连中」→ 3 分钟后自动关窗，而屏和 App 还活着。
   */
  try {
    const fsrv = await import('./framesrv.js');
    const curDisp = Number(stopDisp) || 0;
    if (curDisp) await fsrv.stop(curDisp);        // 只停这一块
    else await fsrv.stop();                        // 没有 displayId 才全停（收尾用）
  } catch { /* 没起来就算了 */ }
  // 只有池里没有别的屏了，才停全局 stream
  let otherAlive = 0;
  try {
    const poolMod = await import('./pool.js');
    const pi = poolMod.info ? poolMod.info() : null;
    /* 计数必须排除正在停的这块屏（2026-12-17 审查 P2-3）：pool.info().count
     * 包含当前屏，单屏停屏时 count===1 → otherAlive=1 → 不调 stream.stop()，
     * 留下继续运行的推流定时器/stream.json。按 displayId 排除后计数。 */
    const list = Array.isArray(pi?.screens) ? pi.screens : null;
    if (list) {
      const cur = Number(stopDisp) || 0;
      otherAlive = list.filter((s) => Number(s?.displayId) !== cur).length;
    } else {
      otherAlive = Number(pi?.count ?? 0) || 0;
    }
  } catch { /* ignore */ }
  if (otherAlive <= 0) await stream.stop().catch(() => {});
  /* **all=true 时把残留的 framesrv 全清掉。**
   * 2026-11-26 新手实测：每次建屏都会漏一块 dsh-frames 镜像屏，
   * 因为 stop 只按账本清，而账本在进程重启后是空的。
   * 这里在「全停」时补一刀 —— 反正用户要的就是全清干净。
   */
  if (args?.all === true) {
    try {
      await vd.shell("pkill -9 -f 'framesrv.Main' 2>/dev/null; true");
    } catch { /* 清不掉不影响主流程 */ }
  }
  const r = await vd.stop({ forceStopApps: args?.forceStopApps === true });
  // **停屏后把这页从 stream.json 里摘掉**（按屏过滤；没别的屏了才清空并标 not running）。
  try {
    if (stopDisp != null || args?.all === true) {
      const fr = await stream.forgetDisplay?.(stopDisp ?? null, stopPort || 0);
      if (fr && fr.ok && fr.changed && fr.remaining === 0 && otherAlive <= 0) {
        await stream.stop?.().catch(() => {});
        await stream.forgetDisplay?.(null, 0).catch(() => {});
      }
    }
  } catch { /* 状态清理失败不影响停屏 */ }
  const lines = ['虚拟屏已销毁。'];
  if (r.killed?.length) lines.push(`已清理后台 App：${r.killed.join('、')}`);
  if (r.hint) lines.push(r.hint);
  // **停屏时也把常驻助手关掉。**
  // 原来是「用一次 find_image / vdisplay_text 之后，OpenCV(80-150MB) 和
  // OCR(15MB 模型) 会一直挂到插件卸载」—— 实测确实如此（独立复核指出）。
  // closeAll 里虽然写了 shutdown，但 closeAll 全库没有调用点（死代码）。
  // 这里直接关，让「停屏」真正释放全部资源。
  try { const vis = await import('./vision.js'); vis.shutdown(); } catch { /* ignore */ }
  try { const oc = await import('./ocr.js'); oc.shutdown(); } catch { /* ignore */ }

  return { text: lines.join('\n') };
}

/** 悬浮窗 APK 的包名。装了就能把画面浮在任何 App 上。 */
const OVERLAY_PKG = 'com.dsh.overlay';

/**
 * 拉起 / 关掉悬浮窗 APK。
 *
 * **为什么要自动做**：手动敲三条 adb 命令太麻烦，而且容易忘。
 * 起推流时自动把端口传给它，停推流时自动关掉 —— 用户只要调 vdisplay_stream 就够。
 *
 * APK 不在就静默跳过：胶囊仍然能用，只是没有跨 App 的悬浮窗。
 */
/**
 * 确保悬浮窗 APK 装好 —— **用户不需要手动装**。
 *
 * ## 为什么必须装 APK（实测过，不是偷懒）
 *
 * `app_process` 画不了悬浮窗：`WindowManagerService.openSession` 建的 `Session`
 * 要求调用进程在 ActivityManager 的进程表里，而 app_process 从 adb shell 起、
 * 不是 zygote fork 的应用进程 → `Unknown pid` 直接拒绝。
 * 探针代码在 `probe/src/com/dsh/probe/OverlayProbe.java`，结论在
 * `tests/NO-APK-OVERLAY-PROBE.md`。
 *
 * ## 怎么做到用户无感
 *
 * APK 就在插件包里（`assets/overlay/ai-overlay.apk`）。
 * 第一次用悬浮窗时自动 push + install + 授权，用户什么都不用做。
 */
/* **装没装是进程内常量，缓存住。**
 * 2026-11-26 实测：pm list packages 要 100-300ms，而每次 streamStart
 * 都会查一遍。浮窗包在运行期间不会消失了，缓存到进程结束足够。 */
let _overlayInstalled = false;
/* 惰性取路径：tools.js 里的 join/homedir 都是在函数内动态引入的，
 * 模块顶层用它们会直接 ReferenceError（2026-12-05 实测踩到）。 */
async function overlayMarkerPath() {
  const { join } = await import('node:path');
  const { homedir } = await import('node:os');
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-screen', 'overlay-installed.sha256');
}

/** 内置悬浮窗 APK 的路径（找不到返回 null）。 */
async function findOverlayApk() {
  try {
    const { existsSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join: j } = await import('node:path');
    const { homedir } = await import('node:os');
    const here = dirname(fileURLToPath(import.meta.url));
    /* 多给几个候选：插件可能从 workspace 加载，也可能从 profile 的
     * node_modules 加载，两种路径下 assets 的位置不同（2026-12-06）。 */
    const roots = [
      here,
      j(here, '..'),
      j(process.env.DSH_HOME || j(homedir(), '.dsh'), 'profiles', 'web', 'node_modules', 'dsh-go-plugin-screen', 'src'),
    ];
    for (const root of roots) {
      for (const rel of ['../assets/overlay/ai-overlay.apk', './assets/overlay/ai-overlay.apk']) {
        const p = j(root, rel);
        if (existsSync(p)) return p;
      }
    }
    /* 找不到要把**实际找过的每个路径**说出来，不能静默返回 null。 */
    const triedAll = [];
    for (const root of roots) {
      for (const rel of ['../assets/overlay/ai-overlay.apk', './assets/overlay/ai-overlay.apk']) triedAll.push(j(root, rel));
    }
    console.error('[overlay] 找不到内置 APK，找过：' + triedAll.join(' | '));
  } catch (e) {
    console.error('[overlay] 查找内置 APK 时异常：' + String(e?.message || e).slice(0, 120));
  }
  return null;
}

async function sha256OfFile(p) {
  try {
    const { readFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    return createHash('sha256').update(readFileSync(p)).digest('hex');
  } catch { return ''; }
}

async function ensureOverlayInstalled(run, target) {
  if (_overlayInstalled) return { ok: true, already: true, cached: true };
  // 已装就直接返回
  try {
    const { stdout } = await run('adb', ['-s', target, 'shell',
      `pm list packages ${OVERLAY_PKG}`], { timeout: 8000 });
    /* **花括号不能省。** 2026-11-26 审查抓到：
     * 原来写在同一行没加 {}，return 跑到 if 外面 ——
     * 函数永远返回「已装」，永远不会执行安装，缓存也永远不置位。 */
    /* **装了不等于是最新的**（2026-12-05 审查指出）。
     * 只看「包存在」就返回，改过悬浮窗之后永远不会升级 ——
     * 用户手上的还是旧行为（比如旧的「3 分钟后自毁窗口」）。
     * 现在用 APK 的 sha256 做版本标记：变了就重装。 */
    if (String(stdout || '').includes(OVERLAY_PKG)) {
      const apkPath = await findOverlayApk();
      const curHash = apkPath ? await sha256OfFile(apkPath) : '';
      let installedHash = '';
      try {
        const { readFileSync } = await import('node:fs');
        installedHash = readFileSync(await overlayMarkerPath(), 'utf8').trim();
      } catch { /* 没标记 = 旧版 */ }
      if (!curHash) {
        /* 算不出哈希（读文件失败）就不要判「不是最新」：
         * 否则每次都会走安装路径，日志一直说「不是最新」。
         * 真读不到文件时安装也会失败，交给安装那步去报错。 */
        _overlayInstalled = true;
        return { ok: true, already: true, note: '无法计算 APK 哈希，跳过版本比对' };
      }
      if (installedHash === curHash) {
        _overlayInstalled = true;
        return { ok: true, already: true, hash: curHash.slice(0, 12) };
      }
      console.error('[overlay] 已装但不是最新（' + (installedHash || '无标记').slice(0, 12)
        + ' → ' + (curHash || '?').slice(0, 12) + '），重新安装');
    }
  } catch { /* 查不到就当没装，继续试装 */ }

  // 找内置 APK：只保留一处实现（findOverlayApk），避免两份查找逻辑分叉
  const apk = await findOverlayApk();
  if (!apk) return { ok: false, why: '找不到内置 APK（assets/overlay/ai-overlay.apk）' };

  // **直接用本地路径装，不要 push 后再装。**
  // 实测：`adb install <设备路径>` 会走 Incremental Install，报
  // "failed to stat ... No such file or directory"，装不上；
  // 给本地路径则是 Streamed Install，正常。
  try {
    const r = await run('adb', ['-s', target, 'install', '-r', apk], { timeout: 90000 });
    const out = String(r.stdout || '') + String(r.stderr || '');
    if (!/Success/i.test(out)) return { ok: false, why: 'install 失败: ' + out.slice(0, 120) };
    // 给悬浮窗权限（不用用户手点）
    await run('adb', ['-s', target, 'shell',
      `appops set ${OVERLAY_PKG} SYSTEM_ALERT_WINDOW allow`], { timeout: 8000 }).catch(() => {});
    /* 记下装了哪个版本，下次才知道要不要升级（见上面的版本标记说明）。 */
    try {
      const h = await sha256OfFile(apk);
      if (h) {
        const { mkdirSync, writeFileSync } = await import('node:fs');
        const { dirname } = await import('node:path');
        const marker = await overlayMarkerPath();
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, h);
      }
    } catch { /* 标记写不进去只是下次会重装，不影响功能 */ }
    _overlayInstalled = true;
    return { ok: true, already: false };
  } catch (e) {
    return { ok: false, why: String(e?.message || e).slice(0, 80) };
  }
}

/**
 * **关掉「端口已经不合法」的僵尸浮窗。**
 *
 * 2026-11-22 用户报：「我最小化悬浮窗你怎么还又开了一个」。
 *
 * 根因：反复 stop/start 时新屏会拿到**新端口**（38838 → 38842 …），
 * 于是给新端口建了新窗口，而用户最小化的旧窗口还在（收起状态仍然是个窗口）。
 * 两个窗口叠在一起，用户看到的就是「又开了一个」。
 *
 * 修法：推流起来之后，把所有「端口不在当前有效列表里」的窗口关掉。
 * 为什么不在 overlayStart 里直接 closeAll 再开：多屏时会把别的屏的窗口也关了。
 * 所以按端口白名单清，只杀不在名单里的。
 *
 * @param {number[]} validPorts 当前所有应该在的端口
 */
/**
 * **验证浮窗到底在不在 —— 必须截主屏看，不能只信 dumpsys。**
 *
 * 用户 2026-11-22 的原话方法论：
 *   「有时候你要是测试你就要调用截屏截图我主屏看看是不是真的有悬浮窗，
 *     没有就看看是不是最小化了没看见，还没有就看看后台是不是真的创建了还是有 bug」
 *
 * 判断顺序：
 *   ① dumpsys 里有没有这个端口的窗口 → 没有 = 真的没建
 *   ② 有的话看宽度 → 36dp 左右 = 最小化了，不是没建
 *   ③ 截主屏看那个矩形有没有内容 → 空 = 建了但没画出来
 *
 * 为什么要截主屏：`dumpsys window` 有记录不代表用户能看到 ——
 * 窗口可能在屏幕外、可能被完全遮住、可能 ImageView 没拿到帧所以是个透明壳。
 * 今天所有「说创建了但用户看不到」的故障，都是只信了 dumpsys。
 */
export async function verifyOverlayVisible(port) {
  const p2 = Number(port) || 0;
  if (!p2) return { ok: false, state: 'no-port', evidence: '', hint: '没有端口，无法验证' };
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();

    // ① 有没有这个端口的窗口
    const r = await run('adb', ['-s', target, 'shell',
      "dumpsys window windows 2>/dev/null | grep -A4 'dsh-overlay:" + p2 + "'"],
      { timeout: 8000 }).catch(() => ({ stdout: '' }));
    const txt = String(r.stdout || '');
    /* 标题格式：`dsh-overlay:<port>` 或 `dsh-overlay:<port>@<displayId>`（2026-12-06 起带屏号）。
     * 不容纳 @ 后缀时窗口数恒为 0：自检会给出「0 个窗口却可见」的矛盾证据，
     * vdisplay_window 会误报 no-window。 */
    const winMatches = txt.match(/Window\{[a-f0-9]+ u0 dsh-overlay:\d+(?:@\d+)?\}/g) || [];
    if (!winMatches.length) {
      return {
        ok: false, state: 'no-window',
        evidence: 'dumpsys 里没有 dsh-overlay:' + p2 + ' 的窗口',
        hint: '窗口根本没建出来（不是最小化，是真的没有）',
      };
    }

    // 位置与尺寸
    let posStr = '';
    let w0 = 0, h0 = 0, x0 = 0, y0 = 0;
    const am = txt.match(/mAttrs=\{[(-]?(\d+),(-?\d+)\)\((\d+)x(\d+)\)/);
    const am2 = txt.match(/mAttrs=\{\((-?\d+),(-?\d+)\)\((\d+)x(\d+)\)/);
    if (am2) {
      x0 = Number(am2[1]); y0 = Number(am2[2]); w0 = Number(am2[3]); h0 = Number(am2[4]);
      posStr = '(' + x0 + ',' + y0 + ') ' + w0 + 'x' + h0;
    }

    // ② 最小化判定：宽度接近 36dp
    const dpiR = await run('adb', ['-s', target, 'shell', 'wm density'], { timeout: 6000 })
      .catch(() => ({ stdout: 'Physical density: 480' }));
    const dm = String(dpiR.stdout || '').match(/(\d+)/);
    const density = dm ? Number(dm[1]) / 160 : 3.0;
    const collapsedW = Math.round(36 * density);
    if (w0 > 0 && w0 <= collapsedW + Math.round(8 * density)) {
      return {
        ok: true, state: 'collapsed',
        /* **文案要说清楚「它在哪、多大、怎么展开」**（2026-12-01 改）。
         * 用户实测反馈「操作时怎么没看到浮窗」—— 它在，只是收起了，
         * 而且只有屏幕宽的 4%，很容易被忽略。
         */
        evidence: '窗口存在但**已收起**（' + posStr
          + '，缩略图约 ' + Math.round(117 / density) + 'dp 宽）',
        hint: '这是正常的收起状态，不是没建。**在屏幕上点它一下就会展开**。',

      };
    }

    // ③ 截主屏看那个矩形有没有内容（手机端临时图放 /data/local/tmp/dsh-shots，不经过相册）
    let bright = -1;
    let tmp = '';
    let remoteVerify = '';
    try {
      tmp = shots.makeFramePath({ kind: 'probe', ext: 'png', pkg: 'verify' });
      remoteVerify = shots.remotePath(shots.remoteName('verify', 'png'));
      await run('adb', ['-s', target, 'shell', `${shots.remoteMkdirCmd()}; screencap -p ${remoteVerify}`],
        { timeout: 12000 });
      await run('adb', ['-s', target, 'pull', remoteVerify, tmp],
        { timeout: 15000 });
      const py = [
        'import sys',
        'from PIL import Image',
        'im=Image.open(sys.argv[1]).convert("L")',
        'x,y,w,h=[int(v) for v in sys.argv[2:6]]',
        'x=max(0,min(x,im.width-1)); y=max(0,min(y,im.height-1))',
        'w=max(1,min(w,im.width-x)); h=max(1,min(h,im.height-y))',
        'box=im.crop((x,y,x+w,y+h)).resize((16,16))',
        'd=list(box.getdata()); n=len(d); m=sum(d)/n',
        'v=(sum((q-m)**2 for q in d)/n)**0.5',
        'print(int(m), int(v))',
      ].join('\n');
      const out = await run('python3', ['-c', py, tmp,
        String(x0), String(y0), String(w0), String(h0)], { timeout: 15000 });
      const pp = String(out.stdout || '').trim().split(/\s+/);
      if (pp.length >= 1) bright = Number(pp[0]);
    } catch { /* 截图失败不当作故障，只在证据里说明 */ }
    finally {
      if (remoteVerify) {
        try { await run('adb', ['-s', target, 'shell', `rm -f ${remoteVerify}`], { timeout: 5000 }); } catch { /* ignore */ }
      }
      if (tmp) { try { await run('rm', ['-f', tmp], { timeout: 3000 }); } catch { /* ignore */ } }
    }

    if (bright >= 0) {
      if (bright > 3) {
        return {
          ok: true, state: 'visible',
          evidence: '窗口在 ' + posStr + '，主屏对应区域亮度 ' + bright,
          hint: '',
        };
      }
      return {
        ok: false, state: 'blank',
        evidence: '窗口在 ' + posStr + ' 但主屏那块是空的（亮度 ' + bright + '）',
        hint: '窗口存在但没画出内容 —— 可能第一帧还没到，或被完全遮挡',
      };
    }
    return {
      ok: true, state: 'unknown',
      evidence: '窗口在 ' + posStr + '（截主屏验证不可用，只确认了 dumpsys）',
      hint: '',
    };
  } catch (e) {
    return {
      ok: false, state: 'error',
      evidence: String(e?.message || e).slice(0, 80),
      hint: '验证过程出错',
    };
  }
}


/**
 * 从设备上读出**实际存在的**悬浮窗端口。
 *
 * 为什么需要：`screenPorts` 是进程内 Map，换一个进程就是空的。
 * 于是「重建屏前先关掉旧窗口」那一步拿不到端口，旧窗口留着对死端口重试，
 * 屏幕上挂「重连中」，两三分钟后自己消失（2026-12-05 实测确认这条链）。
 */
/**
 * 每个悬浮窗端口对应哪块屏（问 framesrv 的 /status）。
 * 端口不应答 = 那块屏的取帧服务已经不在了，返回 displayId: null。
 */
export async function listOverlayPortsWithDisplay() {
  /* **优先从窗口标题读 displayId**（2026-12-06）。
   * 标题形如 `dsh-overlay:<port>@<displayId>`，由窗口自己携带身份 ——
   * 不依赖端口上有没有 framesrv 应答。framesrv 死掉时端口不应答，
   * 以前就完全查不出这个窗口属于哪块屏。 */
  const titleMap = new Map();
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();
    const r = await run('adb', ['-s', target, 'shell',
      "dumpsys window windows 2>/dev/null | grep -oE 'dsh-overlay:[0-9]+(@[0-9]+)?' | sort -u"],
      { timeout: 8000 }).catch(() => ({ stdout: '' }));
    for (const line of String(r.stdout || '').split('\n')) {
      const m = line.trim().match(/^dsh-overlay:(\d+)(?:@(\d+))?$/);
      if (m) titleMap.set(Number(m[1]), m[2] ? Number(m[2]) : null);
    }
  } catch { /* 拿不到就退回问端口 */ }

  const ports = await listOverlayPorts();
  const out = [];
  for (const p of ports) {
    let displayId = titleMap.has(p) ? titleMap.get(p) : null;
    if (displayId == null) {
      try {
        const r = await fetch('http://127.0.0.1:' + p + '/status', { signal: AbortSignal.timeout(1500) });
        if (r.ok) {
          const j = await r.json().catch(() => null);
          if (j && j.displayId != null) displayId = Number(j.displayId);
        }
      } catch { /* 不应答 */ }
    }
    out.push({ port: p, displayId });
  }
  return out;
}

export async function listOverlayPorts() {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();
    const r = await run('adb', ['-s', target, 'shell',
      "dumpsys window windows 2>/dev/null | grep -oE 'dsh-overlay:[0-9]+' | sort -u"],
      { timeout: 8000 }).catch(() => ({ stdout: '' }));
    return String(r.stdout || '').split('\n')
      .map((x) => Number(String(x).trim().split(':')[1]))
      .filter((n) => n > 0 && !Number.isNaN(n));
  } catch { return []; }
}

export async function closeOrphanWindows(validPorts) {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();
    // 看现在实际有哪些端口的窗口
    const r = await run('adb', ['-s', target, 'shell',
      "dumpsys window windows 2>/dev/null | grep -oE 'dsh-overlay:[0-9]+' | sort -u"],
      { timeout: 8000 }).catch(() => ({ stdout: '' }));
    const alive = String(r.stdout || '').split('\n')
      .map((x) => x.trim()).filter(Boolean)
      .map((x) => Number(String(x).split(':')[1]))
      .filter((n) => n > 0 && !Number.isNaN(n));
    const keep = new Set((validPorts || []).filter((n) => n > 0));
    /* **任何情况下都不关 keep 里的端口 —— 这是硬保护。**
     *
     * 2026-11-22 用户报：「原本有浮窗，你开始控制之后浮窗没了，但工具还说悬浮窗已创建」。
     * 最可能的原因就是这个函数把刚建好的窗口当成「僵尸」关掉了 ——
     * 它跑在自检之后，所以工具已经打了「创建完成」，用户却在下一秒看到窗口消失。
     *
     * 加的这层保护：即使 validPorts 因为路径变化漏了当前端口，
     * 也绝不动 —— 宁可留一个多余窗口，也不能关掉正在用的那个。
     */
    if (!keep.size) {
        // 一个有效端口都没拿到 → 不敢判断谁是僵尸，直接不动
        return { ok: false, skipped: 'no-valid-ports（不敢清，怕关错）' };
    }
    /* **只关确实没人应答的窗口**（2026-12-05 改）。
     *
     * 原来按「不在我的账本里」判孤儿 —— 但账本是进程内的，
     * 另一个进程正在用的活窗口会被当成僵尸关掉。
     * 现在先探 /status：有人应答就是活的，留着。
     */
    const dead = [];
    for (const p of alive) {
      if (keep.has(p)) continue;
      let live = false;
      try {
        const resp = await fetch('http://127.0.0.1:' + p + '/status', { signal: AbortSignal.timeout(1500) });
        live = resp.ok;
      } catch { live = false; }
      if (!live) dead.push(p);
    }
    const orphans = dead;
    for (const p of orphans) {
      try { await overlayStop(p, 'closeOrphan'); } catch { /* 单个失败不影响其它 */ }
    }
    return { ok: true, closed: orphans, kept: [...keep].filter((p) => alive.includes(p)) };
  } catch (e) {
    return { ok: false, hint: String(e?.message || e).slice(0, 80) };
  }
}

async function overlayStart(port, displayId = 0) {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();
    // **装不上就自动装**（用户无感）
    const inst = await ensureOverlayInstalled(run, target);
    if (!inst.ok) return { ok: false, why: inst.why };
    // 给权限（幂等，已给过也不报错）
    await run('adb', ['-s', target, 'shell',
      `appops set ${OVERLAY_PKG} SYSTEM_ALERT_WINDOW allow`], { timeout: 8000 }).catch(() => {});
    // 拉起并把端口传进去
    await run('adb', ['-s', target, 'shell',
      `am start -n ${OVERLAY_PKG}/.MainActivity --ei port ${port}`
        + (Number(displayId) > 0 ? ` --ei displayId ${Number(displayId)}` : '')], { timeout: 8000 });

    /* **必须验证窗口真的出现了。**
     *
     * 2026-11-21 对抗审查抓到：原来这里 `am start` 退出码 0 就直接返回 ok，
     * streamStart 随即打印「悬浮窗已浮起」—— 而 am start 成功**不等于**窗口存在。
     * 隔壁「热成像助手」对话就是被这句假成功骗了：它以为浮窗起来了，
     * 实际没有，用户看不到，它又没有任何工具能自检，最后写下「悬浮窗不可用」。
     *
     * 现在最多等 3 秒，用 dumpsys 确认窗口真的挂上了；确认不到就返回失败，
     * 让调用方（和 AI）看到真话。
     */
    /* 按端口验证，不是按包名数 —— 否则旧窗口会让新调用直接 ok。 */
    for (let i = 0; i < 25; i++) {
      const r = await run('adb', ['-s', target, 'shell',
        `dumpsys window windows 2>/dev/null | grep -c 'dsh-overlay:${port}'`],
        { timeout: 6000 }).catch(() => ({ stdout: '0' }));
      const cnt = Number(String(r.stdout).trim());
      if (cnt > 0) { diag('overlay', 'start', { port, wins: cnt }); return { ok: true, autoInstalled: inst.already === false, wins: cnt }; }
      /* **100ms 而不是 500ms**：窗口通常 100-200ms 就出现，500ms 粒度太粗。 */
      await new Promise((res) => setTimeout(res, 100));
    }
    diag('overlay', 'start-failed', { port });
    return { ok: false, why: 'am start 成功但窗口没出现（可能缺悬浮窗权限，或服务被系统拦了）' };
  } catch (e) {
    return { ok: false, why: String(e?.message || e).slice(0, 60) };
  }
}

/**
 * 关悬浮窗。
 *
 * @param {number} [port] 只关这个端口的窗口；省略 = 全关。
 *
 * **多窗口后必须支持单关**：一块屏停止推流时，不该把别的屏的窗口也关了。
 */
/**
 * **把一个 App 从虚拟屏还回主屏 —— 但不要拉到前台。**
 *
 * 用户 2026-11-24 的原始要求：「你浏览器用完给回我时放后台就行了，
 * 不需要把浏览器直接在我主屏打开，不然太影响我操作了」。
 *
 * 为什么不能简单 `am start --display 0`：那会把 App 拉到前台，
 * 用户正在看的视频/正在打的字全被打断。
 *
 * 做法（`am stack move-task` 在 Android 14+ 被拒，实测报
 * 「Attempt to move task ... to rootTask ...」，所以走这条路）：
 *   ① 记下用户现在主屏前台是哪个 component
 *   ② `am start --display 0` 把目标 App 搬回主屏（它会短暂到前台）
 *   ③ 立刻把 ① 记下的 App 拉回前台
 * 结果：目标 App 在 display 0 的后台，用户原来的 App 还在前台。
 * 中间会闪一下，但比「直接被顶走」好得多。
 *
 * @param {{pkg?:string, activity?:string}} args
 */
export async function returnToMain(args = {}) {
  const pkg = String(args.pkg || '').trim();
  if (!pkg) return { text: '要给 pkg，比如 com.microsoft.emmx' };

  /* **shell 引用：必须包成单引号并转义内部的单引号。**
   *
   * 审查抓到（2026-11-24）：`mainFocus()` 的正则显式允许 activity 名里带 `$`
   * （内部类 Activity，比如 `...Settings$TopLevelSettingsActivity`）。
   * 直接 `am start -n ${prev}` 拼进 shell，设备上的 sh 会把 `$TopLevelSettingsActivity`
   * 当变量展开成空 → 实际启动的是错误组件，用户被扔到别的界面。
   * 这是**确定性 bug**，不是偶发。
   */
  const shq = (v) => "'" + String(v == null ? '' : v).replace(/'/g, "'\\''") + "'";

  /* ① 记下用户原来的前台 */
  let prev = '';
  try { prev = await vd.mainFocus(); } catch { /* ignore */ }

  /* ② 找这个包的入口 component */
  let comp = '';
  if (args.activity) {
    comp = `${pkg}/${args.activity}`;
  } else {
    const res = await vd.shell(
      `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${shq(pkg)} 2>/dev/null | tail -1`
    );
    const m = String(res || '').trim().match(/^([\w.]+)\/([\w.$]+)$/);
    comp = m ? `${m[1]}/${m[2]}` : '';
  }
  if (!comp) return { text: `找不到 ${pkg} 的启动入口。可以显式传 activity。` };

  /* ③ 搬回主屏。**用 -W 等它真的起来**，不要盲等固定毫秒。
   *
   * 审查指出：原来固定 800ms 不够 —— 冷启动浏览器要 1.5~3 秒，
   * 第二发会在它起来之前执行，最后仍被浏览器顶上来，工具却谎报「已拉回」。 */
  const out = await vd.shell(`am start -W --display 0 -n ${shq(comp)} 2>&1`);

  /* ④ 把用户原来的 App 拉回前台，并且**轮询确认真的成了** */
  let restored = false;
  let tries = 0;
  if (prev && prev.includes('/') && !prev.startsWith(pkg + '/')) {
    const [pp, pa] = prev.split('/');
    for (let i = 0; i < 12; i += 1) {
      tries = i + 1;
      /* **必须带 --display 0，否则会启动到错误的屏**（2026-12-02 修）。
       *
       * 用户实测：「在 YouTube 看视频时，视频莫名其妙变成官方最小化窗口」。
       *
       * 根因：这句漏了 `--display 0`，而上面第 1914 行的主启动有。
       * 后果：把用户原来的 App 拉回前台时，`am start` 不知道去哪个屏，
       * 系统可能选错显示器 → 用户正看着的 YouTube 被挤成 PiP 小窗。
       *
       * 而且这段是**循环 12 次**（下面 for 循环），每次都调用一次，
       * 一旦某次判断失误就会连着拉起 12 个窗口。
       */
      await vd.shell(`am start --display 0 -n ${shq(pp + '/' + pa)} 2>&1`).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      let now = '';
      try { now = await vd.mainFocus(); } catch { /* ignore */ }
      if (now === prev) { restored = true; break; }
    }
  } else if (!prev) {
    restored = false;   // 没测到原前台，不谎报
  } else {
    restored = true;    // 原前台就是目标包，不用拉
  }

  const lines = [
    `${pkg} 已还回主屏（后台）。`,
    prev
      ? `你原来的 App：${prev} → ${restored ? `已拉回前台 ✅（试了 ${tries} 次）` : '**没能确认拉回**，你可能要手动切一下'}`
      : '没测到你原来的前台 App，请自己确认一下现在停在哪。',
    '',
    '如果看到的是目标 App，说明拉回失败 —— 按一次 Home 或切回你原来的 App 即可。',
  ];
  return { text: lines.join('\n'), restored };
}

/**
 * **查浮窗现在的状态：在不在、最小化没有、在哪、多大。**
 *
 * 用户 2026-11-24 说：「有时候我看浮窗太挡主屏我最小化后你能感觉出来吗？
 * 会不会让你误以为浮窗没了……有时候我都不敢动浮窗」。
 *
 * 以前确实不知道 —— `overlayStop` 查过一次可见性就完了，没有「当前状态」这个概念。
 * 用户一最小化，我就只能看到浮窗尺寸变了，没有任何接口能读。
 *
 * 判定依据：
 *   · 有没有 `dsh-overlay:<port>` 窗口
 *   · `Surface: shown=true/false`（被系统藏了没）
 *   · mAttrs 的宽高：展开约 486x1074，最小化约 117x208（差一个数量级）
 *
 * @param {number} [port] 不传就查第一个浮窗
 * @returns {Promise<{exists:boolean, shown:boolean, collapsed:boolean|null,
 *   x:number|null, y:number|null, w:number|null, h:number|null, port:number|null}>}
 */
/* **dumpsys window 的短 TTL 缓存。**
 *
 * 2026-11-26 实测：一次 `dumpsys window windows` 输出 101KB、耗时 76ms。
 * 自检流程里 2-3 秒内会连查好几次，每次都要把 101KB 从设备传过来。
 *
 * TTL 只设 800ms —— 比一次自检的间隔短，不会读到过期的窗口列表；
 * 但能把「同一个阶段里的连查」合并成一次。
 * 任何写操作（launch/stop/input）之后调用方应主动 invalid 掉。
 */
let _winDumpCache = { at: 0, text: '' };
async function windowDumpCached(ttlMs = 800) {
  const now = Date.now();
  if (_winDumpCache.text && now - _winDumpCache.at < ttlMs) return _winDumpCache.text;
  const t = await vd.shell('dumpsys window windows 2>/dev/null');
  _winDumpCache = { at: Date.now(), text: String(t || '') };
  return _winDumpCache.text;
}
export function invalidateWindowDump() { _winDumpCache = { at: 0, text: '' }; }

export async function windowState(port) {
  const out = { exists: false, shown: false, collapsed: null, x: null, y: null, w: null, h: null, port: null };
  /* daemon 的 runTool 会把整个参数对象传进来（{port, __clientId}），
   * 插件入口传的是数字；两种形状都要认，否则 MCP/CLI 的 vdisplay_window
   * 会拼出 `dsh-overlay:[object Object][^0-9]` 永远返回 exists:false（2026-12-17 审查）。 */
  const portNum = Number(typeof port === 'object' && port !== null ? port.port : port) || 0;
  try {
    /* **按 `Window #` 切块，只取包含目标端口的那一块。**
     *
     * 审查抓到（2026-11-24）：原来用 `grep -A25` 取后 25 行，
     * 而一个 window block 有 30~50 行 —— 25 行不够，
     * 会串到**下一个窗口**的 `Surface: shown=`，于是误报「浮窗被藏」。
     */
    const pat = portNum ? `dsh-overlay:${portNum}[^0-9]` : 'dsh-overlay:';
      /* **不要 grep 过滤，直接拿完整 dumpsys。**
       *
       * 2026-11-25 用户报「我最小化了，AI 不知道」。
       * 根因：原来用 grep -E 预过滤，每个 Window 块里混进了**上一个窗口**的
       * Surface: 行（它在 Window # 之前），切块后第一行就是别人的 Surface，
       * 判定全乱 —— 实测返回 exists:false，而窗口明明在（117x208 最小化态）。
       */
      const d = await windowDumpCached();
    const all = String(d || '');
    if (!all.trim()) return out;

    /* 切块：每块以 `Window #` 开头 */
    const blocks = all.split(/(?=\n\s*Window #\d+ )/);
    const target = blocks.find((b) => new RegExp(pat).test(b));
    if (!target) return out;
    out.exists = true;

    /* 端口：用 `[^0-9]` 边界，避免查 4123 命中 41234 */
    const mp = target.match(/dsh-overlay:(\d+)/);
    if (mp) out.port = Number(mp[1]);

    out.shown = /Surface: shown=true/.test(target);

    const ma = target.match(/mAttrs=\{\((-?\d+),(-?\d+)\)\((\d+)x(\d+)\)/);
    if (ma) {
      out.x = Number(ma[1]); out.y = Number(ma[2]);
      out.w = Number(ma[3]); out.h = Number(ma[4]);

      /* **最小化判定用「相对屏幕宽度的比例」，不用绝对像素。**
       *
       * 原来写死 `w < 200`：这台机器（密度 520）展开 486px、收起 117px，能用。
       * 但换台 1080p/密度 1.25 的手机，展开可能只有 192px → 恒判收起。
       * 收起时宽约是屏幕宽的 9~10%，展开时约 40~46%，用 20% 当分界线两头都安全。
       */
      let sw = 0;
      try {
        const sz = await vd.shell('wm size 2>/dev/null | head -1');
        const m = String(sz || '').match(/(\d+)x(\d+)/);
        if (m) sw = Number(m[1]);
      } catch { /* 拿不到就退回绝对阈值 */ }
      out.collapsed = sw > 0 ? (out.w < sw * 0.20) : (out.w < 200);
    }
  } catch { /* 查不到就当不存在 */ }
  return out;
}

export async function overlayStop(port, by = '') {
  /* **服务没在跑就别发停止指令。**
   *
   * 2026-11-21 用户报：浮窗早关了，过一会又弹一个「已关闭」。
   * 根因不只在那个 Toast —— 5 分钟空闲看门狗会调 streamStop()，
   * 而 overlayStop() 用 `am start` 发 stop，**即使服务已经停了，
   * 这条 Intent 也会把那个透明 Activity 拉起来**：旧 APK 弹 Toast，
   * 新 APK 也会短暂抢一次焦点/键盘。删 Toast 只是去掉症状。
   *
   * 所以先查服务在不在，不在就直接返回，连 Intent 都不发。
   */
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run0 = promisify(execFile);
    const t0 = await adbTarget();
    const { stdout: svc } = await run0('adb', ['-s', t0, 'shell',
      `dumpsys activity services ${OVERLAY_PKG} 2>/dev/null | grep -c "${OVERLAY_PKG}"`],
      { timeout: 6000 });
    if (Number(String(svc).trim()) === 0) {
      diag('overlay', 'stop-skipped', { reason: 'service-not-running' });
      return { ok: true, skipped: 'service-not-running' };
    }
  } catch { /* 查不到就当它在跑，继续原来的路 */ }

  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const target = await adbTarget();
    /* **端口查不到时不许关全部窗口。**
     *
     * 2026-11-22 复核抓到：原来 0 / null / undefined 全都走 `--ez stop true`
     * （= closeAll）。而 screenPorts 是**进程内** Map：
     * 插件建的屏由 daemon 去 stop 时，映射查不到 → 参数变 undefined
     * → 本该「只关这一块」变成「关掉所有窗口」。
     * 三处调用点的注释都写着「只关这一块」，代码却没有保证。
     *
     * 现在的约定：
     *   port > 0       → 只关这个端口
     *   port === 'all' → 明确要求全关（只有真正需要的调用方显式传）
     *   其他（0/null/undefined）→ **什么都不做**，因为不知道要关哪一个。
     *     宁可留一个窗口让 3 分钟超时自己清，也不能误关用户正看着的别的窗口。
     */
    let arg = null;
    if (port === 'all') arg = '--ez stop true';
    else if (typeof port === 'number' && port > 0) arg = `--ei closePort ${port}`;
    else {
      diag('overlay', 'stop-skipped', { reason: 'unknown-port', port: String(port) });
      return { ok: false, skipped: 'unknown-port（不知道关哪个，不动）' };
    }
    await run('adb', ['-s', target, 'shell',
      `am start -n ${OVERLAY_PKG}/.MainActivity ${arg}`], { timeout: 8000 });
    diag('overlay', 'stop', { port: port === 'all' ? 'all' : port, by: by || 'unknown' });
    return { ok: true };
  } catch (e) {
    diag('overlay', 'stop-failed', { port: String(port), err: String(e?.message || e).slice(0, 60) });
    return { ok: false };
  }
}

/** 开始把虚拟屏画面推给原生胶囊插件（装了悬浮窗 APK 的话一起拉起来）。 */
/** displayId → framesrv 端口。多屏时用于按屏关推流/画标记。 */
export const screenPorts = new Map();

export async function streamStart(args) {
  // **支持为指定的屏开推流（屏幕池用）。**
  // 屏幕池里的屏不是 vd 的活动屏，不能走 vd.start()（那会去建/复用另一块）。
  // 传了 displayId 就直接用它，跳过 vd.start()。
  let s;
  if (args?.displayId) {
    s = { ok: true, displayId: Number(args.displayId), sfId: args?.sfId || null,
          width: args?.width, height: args?.height };
  } else {
    s = await vd.start();
    if (!s.ok) return { text: `建屏失败：${s.hint}` };
  }
  const fps = Math.min(Math.max(Number(args?.fps) || 2, 1), 15);   // 上限 15（原来 4 是桥接遗留）
  const width = Math.min(Math.max(Number(args?.width) || 360, 240), 720);
  // 传真实的 focusedApp：以前这里写死空串，导致胶囊永远只显示"操作中 12s"。
  const focus = await vd.focusedApp();
  try { stream.setState('looking'); } catch { /* ignore */ }

  // **优先走 framesrv（ImageReader，76fps）**。
  // screencap 每帧 141ms 的 Surface 回读是它的工作方式决定的，改不了；
  // ImageReader 从合成器直接拿 buffer，实测快 30 倍。
  let fast = { ok: false };
  try {
    const fsrv = await import('./framesrv.js');
    fast = await fsrv.start({
      displayId: s.displayId, width: s.width || 720, height: s.height || 1592,
    });
  } catch (e) { fast = { ok: false, why: String(e?.message || e).slice(0, 60) }; }

  // **只有快路径失败时才起 screencap 推流。**
  // 审计发现：原来无条件起，两条路同时跑，多烧 0.31 核，而且胶囊读的是慢的那条
  // （screencap 143ms/帧），用户看到的反而是差的那一路。
  let r = { ok: false, port: 0, hint: '跳过了（快路径已在跑）' };
  if (!fast.ok) {
    r = await stream.start({ sfId: s.sfId, displayId: s.displayId, fps, width, focusedApp: focus });
    if (!r.ok) return { text: `推流启动失败：${r.hint}` };
    try { screenPorts.set(Number(s.displayId), r.port); } catch { /* ignore */ }
    /* 慢路径同样把实际推流端口给边缘/状态文件，避免边光效路由落空。 */
    try { vd.setFramesrvPort(r.port); } catch { /* ignore */ }
  } else {
    // **登记外部后端**，让 stream.js 的 writeState 也报 framesrv 的端口
    try { stream.setExternalBackend(fast.port, 'imagereader'); } catch { /* ignore */ }
    // **必须记下 displayId → port 的映射。**
    // 对抗审查发现：这个 Map 只有 get/delete、从没 set，
    // 于是 stop() 取到 0 → overlayStop(undefined) → `--ez stop true` → **关掉所有窗口**。
    try { screenPorts.set(Number(s.displayId), fast.port); } catch { /* ignore */ }
    /* 边缘状态文件要用 framesrv 端口，不能用 scrcpy 的 forward 端口 —— 见 vd.setFramesrvPort 注释 */
    try { vd.setFramesrvPort(fast.port); } catch { /* ignore */ }
    // **快路径在跑 → 把 stream.json 指向 framesrv**，让胶囊读快的这一路。
    // 胶囊读 stream.json 的 port 去取 /frame.jpg 和 /status，
    // framesrv 的这两个端点返回的字段是兼容的（running/frames/fps/aspect）。
    try {
      const { writeFile, readFile, mkdir } = await import('node:fs/promises');
      const { homedir } = await import('node:os');
      const { join } = await import('node:path');
      const dir = join(homedir(), '.dsh', 'plugin-screen');
      await mkdir(dir, { recursive: true });
      // **多屏：扁平字段保留「活动那块」（胶囊兼容），另加 screens 列表。**
      let prevScreens = [];
      try {
        const oldRaw = await readFile(join(dir, 'stream.json'), 'utf8');
        const oldJ = JSON.parse(oldRaw);
        if (Array.isArray(oldJ.screens)) prevScreens = oldJ.screens;
      } catch { /* 第一次写 */ }
      // **尺寸优先用 framesrv 查到的真实值**，不是调用方传的（可能没传 → 0x0）。
      let meSize = (s.width && s.height) ? (s.width + 'x' + s.height) : '';
      try {
        const fsrv = await import('./framesrv.js');
        const fi = await fsrv.info(Number(s.displayId));
        if (fi && fi.size) meSize = fi.size;
      } catch { /* 查不到就用估算 */ }
      const me = {
        displayId: Number(s.displayId), port: fast.port,
        aspect: s.width && s.height ? (s.width / s.height) : 0,
        size: meSize || '?',
      };
      const screens = prevScreens.filter((x) => Number(x.displayId) !== me.displayId);
      screens.push(me);
      /* **原子写：浮窗每 3 秒读这个文件刷新状态行。**
       * 直接 writeFile 覆盖时有个瞬间文件是空或半截的，浮窗正好在那个瞬间读
       * 就会 parse 失败，可能误判推流停了而关窗。改成写 tmp 再 rename。 */
      const { atomicWrite: awStream } = await import('./atomic-write.js');
      await awStream(join(dir, 'stream.json'), JSON.stringify({
        port: fast.port, running: true, startedAt: Date.now(),
        fps, width, displayId: String(s.displayId),
        focusedApp: focus || '',
        state: 'looking',
        aspect: me.aspect,
        backend: 'imagereader',
        screens,
      }));
    } catch { /* 写不进去不影响推流 */ }
  }

  // 悬浮窗连哪个端口：优先 framesrv（快）
  const viewPort = fast.ok ? fast.port : (r.port || 0);
  /* **`overlay:false` 时不要建窗口。**
   *
   * 2026-11-24 用户报：「拖进删除区确实删了，但过一会又回来了」。
   *
   * 根因：daemon 的 10 秒 tick 有个「推流看门狗」，探不到推流就调
   * T.streamStart()，而这里**无条件** overlayStart() → 窗口被重建。
   * 于是「用户故意关窗」和「推流真的挂了」在 tick 眼里长得一模一样，
   * 一律被当成需要修复。
   *
   * 修法：给 streamStart 一个开关。看门狗只负责把推流端起来，
   * **窗口要不要存在由用户和 AI 决定**，不由看门狗决定。
   * 推流端起来但没窗口，下次用户主动开屏/开窗就能直接用。
   */
  /* **管理窗口的开关**（2026-12-18 报告后的修复）。
   *
   * 看门狗只需要「把推流补起来」，不该决定窗口开/关，更不能改持久模式。
   * `manageOverlay:false` 时：不读写 screens-mode，不新建也不关闭已有窗口。
   *
   * 显式 overlay:true/false 仍然是「这块屏以后要不要窗口」的持久意图；
   * 没传就查记录；没记录默认 true（兼容旧行为）。
   */
  const manageOverlay = args?.manageOverlay !== false;
  let wantOverlay = manageOverlay ? wantsOverlay(s.displayId) : null;
  if (manageOverlay && args && typeof args.overlay === 'boolean') {
    wantOverlay = args.overlay;
    await setMode(s.displayId, args.overlay);
  }
  let ov;
  if (!manageOverlay) {
    ov = { ok: true, skipped: 'manageOverlay:false（只补推流，不动悬浮窗）' };
  } else if (wantOverlay) {
    ov = await overlayStart(viewPort, s.displayId);
  } else {
    /* 无窗口模式：顺手把这块屏已有的窗口关掉。
     * 否则窗口服务被系统拉起时会从 SharedPreferences 复活旧窗口，
     * 「没有窗口」就只是暂时的（2026-12-05 审查指出）。 */
    let closed = 0;
    for (const { port: wp, displayId: wd } of await listOverlayPortsWithDisplay()) {
      if (wd != null && Number(wd) === Number(s.displayId)) {
        if ((await overlayStop(wp, 'headless-switch').catch(() => ({})))?.ok) closed += 1;
      }
    }
    ov = { ok: true, skipped: 'overlay:false（这块屏按无窗口模式运行）', closedWindows: closed };
  }

  const lines = [];
  if (fast.ok) {
    lines.push(`取帧走 ImageReader（快路径）：127.0.0.1:${fast.port}`);
    lines.push('实测 76 fps，静止时不抓帧几乎不耗 CPU。');
  } else {
    lines.push(`取帧走 screencap（慢路径，${fps} fps）：127.0.0.1:${r.port}`);
    lines.push(`ImageReader 没起来：${fast.why || '未知'} —— 先跑 framesrv/build.sh 编译`);
  }
  lines.push(ov.ok
    ? (wantOverlay === null
      ? '只补推流：未改变悬浮窗开关，也未开关已有窗口'
      : (wantOverlay
        ? '悬浮窗已浮起（可拖动，单击收起，浮在任何 App 上）'
        /* 无窗口模式要说清楚「什么在跑、什么没跑」，否则看起来像没成功 */
        : `无窗口模式：未创建窗口（推流${fast.ok ? ' ✓' : ' 走 screencap'}；取帧服务仍在跑，AI 照样能看屏）`))
    : `悬浮窗没起来（${ov.why}）`);
  lines.push('打开 DSH Go 输入框上方的「AI 画面」胶囊也能看。');
  return { text: lines.join('\n') };
}

/**
 * 停推流。
 * @param {{displayId?:number}} [args] 只停这一块屏；省略 = 全停。
 */
export async function streamStop(args) {
  const oneId = args?.displayId != null ? Number(args.displayId) : null;
  if (oneId != null) {
    // **只停这一块**：关它的悬浮窗 + 停它的 framesrv，别的不动
    const p = screenPorts.get(oneId) || 0;
    if (p) await overlayStop(p, 'stream-stop-one');
    /* 停止是否真的成功要带出去：调用方（卸载钩子）靠它决定能不能删共享状态文件。
     * 原来这里把失败吞掉，外面分不清「真停了」和「以为停了」。 */
    let stopped = false;
    try {
      const fsrv = await import('./framesrv.js');
      const r = await fsrv.stop(oneId);
      stopped = !(r && r.ok === false);
    } catch { stopped = false; }
    screenPorts.delete(oneId);
    // **从 stream.json 里摘掉这块屏**（按屏过滤，保留其它屏；全无才清空）。
    if (stopped) {
      let fr = { ok: false, remaining: null };
      try { fr = (await stream.forgetDisplay?.(oneId, p)) || fr; } catch { /* 写不进去不影响停推流 */ }
      if (fr.ok && fr.changed && fr.remaining === 0) {
        try { await stream.stop(); } catch { /* ignore */ }
        try { await stream.forgetDisplay?.(null, 0); } catch { /* ignore */ }
      }
    }
    return {
      text: `已停掉 displayId=${oneId} 的推流` + (p ? `（端口 ${p}）` : '')
        + (stopped ? '' : '\n（注意：framesrv 未能确认停止，状态文件保持不变）'),
      stopped,
    };
  }
  /* 这里是「全停」语义（调用方没指定 displayId），所以显式传 'all'。
   * 2026-11-22：overlayStop 的约定改了 —— 不传参不再等于全关，
   * 因为「查不到端口」和「要求全关」是两种完全不同的意图，不能共用一个默认值。 */
  await overlayStop('all', 'stream-stop-all');  // 先关悬浮窗，否则它会自己发现推流没了才关（多留一会儿）
  // **真的把 framesrv 停掉。**
  // 审计发现：原来全库没有任何 framesrv.stop() 调用点 ——
  // app_process 起来了就一直在，一直编码，直到手机重启或 OOM。
  let stoppedFast = false;
  try {
    const fsrv = await import('./framesrv.js');
    await fsrv.stop();
    stoppedFast = true;
  } catch { /* 没起来就算了 */ }
  try { stream.clearExternalBackend(); } catch { /* ignore */ }
  await stream.stop();
  try { await stream.forgetDisplay?.(null, 0); } catch { /* ignore */ }
  return { text: stoppedFast
    ? '推流已停止（framesrv 已退出，胶囊和悬浮窗都不再显示画面）。'
    : '推流已停止（胶囊和悬浮窗都不再显示画面）。' };
}

export async function closeAll() {
  // **视觉助手也要关。** 和 OCR 当初同款泄漏：OpenCV 常驻进程占 80-150MB，
  // 不关就成孤儿进程（对抗审查发现的 P0）。
  try { const v = await import('./vision.js'); v.shutdown(); } catch { /* ignore */ }
  await stream.shutdown();
  // **OCR 的 Python 常驻进程必须在这里关掉。**
  // 不关的话：用过一次 vdisplay_text 之后，插件卸载/引擎重启/daemon 闲置自杀
  // 都会留下一个带着 15MB 模型的 python3 孤儿进程，重载一次多一个。
  try { const ocr = await import('./ocr.js'); ocr.shutdown(); } catch { /* 没装 OCR 就算了 */ }
  await vd.stop();
  return { text: '虚拟屏与推流都已关闭。' };
}

export async function text(args) {
  try { stream.setState('looking'); } catch { /* ignore */ }
  const st = await vd.status();
  if (!st.running) return { ok: false, text: '虚拟屏没在运行。先 vdisplay_start 建屏、vdisplay_launch 投 App。' };

  const ocr = await import('./ocr.js');
  const fresh = args?.fresh === true;

  // 拿一张原生分辨率的截图（OCR 要在原生尺度上跑，缩小会丢小字）
  const shot = await vd.shot((args?.dir ? String(args.dir) : undefined), {
    width: Math.min(1080, Math.max(360, st.width || 720)),
    format: 'png',
  });
  if (!shot.ok) return { ok: false, text: `截图失败：${shot.hint}` };

  const r = await ocr.recognize(shot.path, {
    minConf: args?.minConf === undefined ? 0.45 : Number(args.minConf),
    maxLines: Number(args?.maxLines) || 80,
    hash: fresh ? null : shot.hash,
  });

  if (!r.ok) return { ok: false, hint: r.hint, text: r.hint };

  /* **OCR 坐标是图内像素，必须按图尺寸归一化**（2026-12-04 审查）。
   * 用设备宽（720）去除 540 宽的图，nx 会整体偏小 0.75 倍。 */
  const W = Number(shot.imageWidth) || Number(shot.width) || 720;
  const H = Number(shot.imageHeight) || Number(shot.height) || 1280;
  const lines = [
    `识别到 ${r.count} 行文字${r.total > r.count ? `（共 ${r.total}，已截断）` : ''}`
      + `，耗时 ${r.cached ? '0（画面没变，复用上次）' : `${(r.elapsedMs / 1000).toFixed(1)} 秒`}`,
    `图 ${W}x${H}（OCR 在这张图上跑的），下面每行的 nx/ny 是归一化坐标，可直接传给 vdisplay_input。`,
    '',
  ];
  for (const l of r.lines) {
    const nx = ((l.x + l.w / 2) / W).toFixed(3);
    const ny = ((l.y + l.h / 2) / H).toFixed(3);
    lines.push(`  [${l.conf.toFixed(2)}] (${String(l.x).padStart(4)},${String(l.y).padStart(4)}) ${l.w}x${l.h}  nx=${nx} ny=${ny}  ${l.text}`);
  }
  lines.push('');
  lines.push('要读的位置画面对不上？用 vdisplay_shot(frames=1) 看实际画面。');
  lines.push('要看清某个按钮长什么样？用 vdisplay_shot 配合坐标自己判断。');
  return { text: lines.join('\n') };
}


/**
 * 查「用户现在在用手机吗」，以及目标 App 的风险等级。
 *
 * ## 为什么必须有这个工具
 *
 * `tools/user-busy.sh` 的判据是对的（topResumedActivity + mInputShown），
 * 但它只是个脚本，不在工具链路里 —— 所以模型根本不知道要调它。
 * 2026-11-17 抢键盘事故就是这么发生的：我用 mcp__phone__open 打开 Edge，
 * 用户正在 DSH Go 里打字的 InputConnection 被 detach，半截草稿丢了。
 *
 * 同理 `docs/risk.json` 记了 44 个 App 的风控等级（带 forbid:["batch","pay"]），
 * 但全库零引用 —— PLAYBOOK 里「L3 只读」只是散文，模型可以直接在微信/支付宝上
 * 点发送转账，没有任何自动拦截。
 *
 * 这个工具把两件事变成机器可查的。
 */

/**
 * 按文字找位置 / 按文字点击。
 *
 * ## 为什么必须有
 *
 * 现在模型是「看 OCR 返回的一堆 nx/ny，自己挑一个坐标去点」——
 * 实测存在一定点空率，主要原因是模型算坐标时会算错/挑错行。
 *
 * 这两个工具把「找文字 → 算坐标 → 点」变成一次调用，坐标由代码算，模型不用碰。
 *
 * ## 匹配规则
 *
 * 默认「包含」匹配（要找「蓝牙」，OCR 行的「蓝牙」或「蓝牙 已开启」都算命中）。
 * 可以先精确匹配（exact），也可以正则（regex）。
 * 多个命中时：默认取最靠上的（第一个），可以指定 nth。
 */
export async function findText(args) {
  const need = String(args?.text || '').trim();
  if (!need) return { ok: false, text: '要给要找的文字，比如「蓝牙」' };

  // **不要先调 text()**：那会 OCR 一次，然后下面又 OCR 一次，
  // 实测浪费 2 秒（4.2s vs 2.1s）。直接走下面的单次识别。
  const st = await vd.status();
  if (!st.running) return { ok: false, text: '虚拟屏没在运行。先 vdisplay_start。' };
  const ocr = await import('./ocr.js');
  const shot = await vd.shot((args?.dir ? String(args.dir) : undefined), {
    width: Math.min(1080, Math.max(360, st.width || 720)), format: 'png',
  });
  if (!shot.ok) return { ok: false, text: `截图失败：${shot.hint}` };
  // **必须传 hash**，否则 cacheKey 为 null、缓存对 find/tap_text 完全不生效 ——
  // 而这两个正是循环里最常用的工具（对抗审查 + OCR 专项审查都指出）。
  const rr = await ocr.recognize(shot.path, {
    minConf: args?.minConf ?? 0.4,
    maxLines: 200,
    hash: args?.fresh ? null : shot.hash,
  });
  if (!rr.ok) return { text: rr.hint };

  const mode = String(args?.mode || 'contains');
  const rx = mode === 'regex' ? new RegExp(need) : null;
  let hits = [];
  for (const l of rr.lines) {
    const t = String(l.text || '');
    let hit = false;
    if (mode === 'exact') hit = t.trim() === need;
    else if (mode === 'regex') hit = rx.test(t);
    /* **只允许「行里包含目标」，不允许「目标包含整行」。**
     *
     * 2026-11-25 审查抓到：后半段是反向包含 —— 搜「确定」会命中
     * 「取消/确定」整行，而且 OCR 出来的长串会整行匹配，点下去位置就偏了。
     */
    else hit = t.includes(need);
    if (hit) hits.push(l);
  }
  /* **符号同义回退**（2026-12-05）：OCR 对数学符号不可靠 ——
   * × 常读成大写 X，= ÷ − 经常整行读不出。
   * 真的找不到时，用等价字形再试一轮，不要直接判失败。 */
  let symbolNote = '';
  if (!hits.length) {
    const ALIASES = {
      '×': ['×', 'x', 'X', '✕', '✖', '*', '＊'],
      '÷': ['÷', '/', '／'],
      '−': ['−', '-', '–', '—'],
      '-': ['-', '−', '–', '—'],
      '=': ['=', '≡', '＝'],
      '+': ['+', '＋'],
      '.': ['.', '·', '•'],
    };
    const aliases = ALIASES[need] || [];
    for (const al of aliases) {
      if (al === need) continue;
      for (const l of rr.lines) {
        if (String(l.text || '').includes(al)) hits.push(l);
      }
      if (hits.length) { symbolNote = `（「${need}」按等价字形「${al}」命中）`; break; }
    }
  }
  /* **仍然没命中 → 提高检测分辨率重试一次。**
   *
   * 默认 det_limit_side_len=320 是为了速度（实测快 2.5 倍），
   * 但单字符符号（× = ÷）在 320 下会被缩得认不出来。
   * 只对短目标重试，且只在已经失败时才多花这一次时间（2026-12-05）。
   */
  if (!hits.length && need.length <= 3) {
    const hi = await ocr.recognize(shot.path, {
      minConf: args?.minConf ?? 0.4, maxLines: 200, detLimit: 960, hash: null,
    });
    if (hi.ok) {
      for (const l of hi.lines) {
        const t = String(l.text || '');
        const hit = mode === 'exact' ? t.trim() === need
          : mode === 'regex' ? rx.test(t) : t.includes(need);
        if (hit) hits.push(l);
      }
      if (hits.length) symbolNote = '（高分辨率重识别命中）';
    }
  }
  if (!hits.length) {
    const near = rr.lines
      .map((l) => ({ l, d: levenshtein(need, String(l.text || '')) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3)
      .filter((x) => x.d <= Math.max(2, need.length));
    const hint = near.length
      ? '相近的有：' + near.map((x) => `「${x.l.text}」`).join('、')
      : '屏幕上没找到相近文字';
    /* **失败也要给出路**（2026-12-06）：符号（× ÷ = −）是图形，OCR 经常完全认不出。
     * 把刚截的图带上，模型可以看图自己算 nx/ny，再用 vdisplay_input 点，
     * 不必在这一步卡死。 */
    return {
      text: `没找到「${need}」。${hint}\n`
        + `可以改用坐标：看图 ${shot.path} ，按图里位置算 nx/ny（nx=图内x/图宽，ny=图内y/图高），`
        + '再调 vdisplay_input {kind:"tap", nx, ny}。',
      found: 0,
      shotPath: shot.path,
    };
  }

  /* 同 text()：按交付图尺寸归一化（2026-12-04 审查） */
  const W = Number(shot.imageWidth) || Number(shot.width) || 720;
  const H = Number(shot.imageHeight) || Number(shot.height) || 1280;
  const nth = Math.min(Math.max(0, Number(args?.nth) || 0), hits.length - 1);
  const target = hits[nth];
  const cx = (target.x + target.w / 2) / W;
  const cy = (target.y + target.h / 2) / H;

  const lines = [
    `找到 ${hits.length} 处「${need}」${symbolNote}，用第 ${nth + 1} 处：`,
  ];
  hits.slice(0, 5).forEach((l, i) => {
    const x = ((l.x + l.w / 2) / W).toFixed(3);
    const y = ((l.y + l.h / 2) / H).toFixed(3);
    lines.push(`  ${i === nth ? '→' : ' '} 「${l.text}」 nx=${x} ny=${y}`);
  });
  if (hits.length > 5) lines.push(`  …还有 ${hits.length - 5} 处`);
  lines.push('', `目标坐标：nx=${cx.toFixed(3)} ny=${cy.toFixed(3)}`);
  lines.push('要直接点，用 vdisplay_tap_text（它会自己找坐标，不用你传）。');

  return {
    text: lines.join('\n'), found: hits.length, nx: cx, ny: cy,
    label: String(target.text || ''),
    // **把这张截图传出去给 tapText 复用。**
    // tapText 原来自己又截一张（376ms），纯浪费 —— findText 刚刚才截过同一屏。
    shotPath: shot.path, shotHash: shot.hash,
  };
}

/**
 * 找到文字并点它 —— 一次调用完成「找 → 算坐标 → 点 → 确认」。
 *
 * ## 为什么校验要自己重做，不能用 input() 返回的 changed
 *
 * 实测踩到：点「蓝牙」明明跳进了蓝牙设置页，但 `input()` 的画面哈希校验
 * 报「画面在 2 秒内一直没有变化」—— **假失败**。
 *
 * 原因：`frameHash()` 用两次 screencap 比 SHA1，而页面跳转的转场时间
 * 可能超过检查窗口，或者两次截图都截在转场前。
 *
 * 假失败比不校验更糟：调用方会重试 → 重复操作（点两次「购买」）。
 *
 * 所以这里改成**用 OCR 判断页面身份变了没有**：
 * 点之前记一个屏指纹，点之后等一会儿再取一次，不同就算成功。
 * 这个判据慢一点（多一次 OCR），但它判断的是「页面确实变了」，不是「像素闪了一下」。
 */
/** **按控件 ID 点击**（2026-11-30 加）。
 *
 * 为什么需要：AI 在计算器上连续点错两次，因为它得自己算坐标。
 * `vdisplay_ui` 会给 `#digit_4` 这样的资源 ID，但当时没有工具能
 * 「按这个名字点」—— AI 只能自己把像素换算成 nx/ny，算错了。
 *
 * 这个工具完全绕开坐标系：给 ID，我查控件树拿中心点，直接注入。
 *
 * **什么时候用**：
 *   · 界面是原生控件（`vdisplay_ui` 能读到 `#id`）
 *   · 按钮上没有文字或文字认不准（计算器、图标栏、游戏 HUD）
 *
 * **什么时候不能用**：
 *   · 自绘 UI / 游戏 SurfaceView —— 控件树里没有 ID
 *   · 那时退回 `vdisplay_tap_text`（有文字）或 `vdisplay_input`（自己给坐标）
 */
export async function tapId(args) {
  const want = String(args?.id || '').replace(/^#/, '').trim();
  if (!want) return { text: '要给 id，比如 id:"digit_4"（vdisplay_ui 输出里 # 后面那个）' };

  const st = await vd.status().catch(() => null);
  const disp = Number(args?.displayId || (st && st.displayId) || 0);
  if (!disp) return { text: '还没有虚拟屏。先调 vdisplay_start。' };

  let raw = '';
  try {
    raw = await activityTopForDisplay(disp, st);
  } catch (e) {
    return { text: '读控件树失败：' + String(e?.message || e).slice(0, 80) };
  }

  const U = await import('./ui-tree.js');   // 和 ui() 一样，动态导入
  const parsed = U.parseTopDump(raw, disp);
  if (!parsed.elements.length) {
    return {
      text: '控件树是空的（这个界面可能是自绘 UI 或游戏）。'
        + '\n改用 vdisplay_text 看有没有文字，或者 vdisplay_shot 看图自己判断位置。',
    };
  }

  /* 先精确匹配，再后缀匹配（AI 可能只记得 `digit_4` 而实际是 `com.android.calculator2:id/digit_4`） */
  let hit = parsed.elements.find((e) => e.id === want);
  if (!hit) hit = parsed.elements.find((e) => e.id && e.id.endsWith('/' + want));
  if (!hit) hit = parsed.elements.find((e) => e.id && e.id.endsWith(want));
  if (!hit) {
    const near = parsed.elements.filter((e) => e.id)
      .map((e) => (String(e.id).startsWith('#') ? String(e.id) : '#' + e.id)).slice(0, 12);
    return {
      text: `没找到 id 为「${want}」的控件。\n`
        + `这个界面有的 id：${near.join(' ')}\n`
        + '（用 vdisplay_ui 看完整列表）',
    };
  }
  if (!hit.clickable) {
    return { text: `找到了 #${hit.id}，但它不可点击（可能是容器或纯展示控件）。` };
  }

  const nx = hit.cx / (st.width || 720);
  const ny = hit.cy / (st.height || 1592);
  const r = await input({ ...args, kind: 'tap', nx, ny, x: undefined, y: undefined });
  /* input() 失败/被拦截/被操作权挡住时会返回 ok:false 或 blocked:true 或失败文案；
   * 这里曾经恒返回 clicked:true，导致 tapSymbolById 把未执行的点击当成成功
   *（2026-12-17 审查 P2-4）。判据和 tapText/tapImage/tapColor 保持一致。 */
  const failed = r?.ok === false || r?.blocked === true
    || /失败|不允许|不可用|拒绝|⛔|没有执行|未执行/.test(String(r?.text || ''));
  const head = failed
    ? `未点击 #${hit.id}（中心 nx=${nx.toFixed(3)} ny=${ny.toFixed(3)}，像素 ${hit.cx},${hit.cy}）`
    : `点了 #${hit.id}（中心 nx=${nx.toFixed(3)} ny=${ny.toFixed(3)}，像素 ${hit.cx},${hit.cy}）`;
  return { text: head + '\n' + String(r?.text || ''), clicked: !failed, id: hit.id };
}


/**
 * 符号 → 常见控件 id 片段。
 *
 * 为什么需要：OCR 对细线符号经常**完全检测不到**（实测 320 和 960 两档都读不出
 * `=` 和 `−`，`÷` 也没有），这时任何分辨率重试都没用。
 * 但原生控件树里有 `#eq` / `#op_div` 这种稳定 id，按 id 点才可靠（2026-12-05）。
 */
const SYMBOL_IDS = {
  '×': ['mul', 'multiply'],
  '=': ['eq', 'equal'],
  '÷': ['div'],
  '−': ['sub', 'minus'],
  '-': ['sub', 'minus'],
  '.': ['dot', 'point', 'decimal'],
  /* + 和 % 故意不放：OCR 一般能认出来，
   * 而 `add`/`pct` 这类短片段很容易命中 add_contact、discount_pct 之类的无关按钮。 */
};

/** OCR 找不到符号时，按控件 id 再试一次。返回 null 表示也没找到。 */
async function tapSymbolById(args) {
  const want = String(args?.text || '').trim();
  const cands = SYMBOL_IDS[want];
  if (!cands) return null;
  const st = await vd.status().catch(() => null);
  const disp = Number(args?.displayId || (st && st.displayId) || 0);
  if (!disp) return null;
  let raw = '';
  try { raw = await activityTopForDisplay(disp, st); } catch { return null; }
  const U = await import('./ui-tree.js');
  const parsed = U.parseTopDump(raw, disp);
  if (!parsed.elements.length) return null;
  for (const c of cands) {
    /* 只接受可点击控件，且 id 必须精确等于或作为完整段结尾：
     * 避免把 `#submit` 之类的 id 误判成 `sub`。 */
    /* 只接受这几种确定形式：完全相等、`/c` 结尾、或 `op_c`（计算器用 op_div / op_mul）。
     * 不允许任意 `_c` 后缀 —— 那会把 add_contact 当成 `+`。 */
    /* 控件自身的文字必须对得上（或没有文字）：
     * 只靠 id 后缀会点到名称巧合的无关控件（2026-12-05 审查指出）。 */
    const textOk = (e) => {
      const t = String(e.title || '').trim();
      return !t || t.includes(want) || t === c;
    };
    const hit = parsed.elements.find((e) => e.clickable && e.id && textOk(e)
      && (e.id === c || e.id.endsWith('/' + c) || e.id === 'op_' + c
          || e.id.endsWith('/op_' + c) || e.id.endsWith('_op_' + c)));
    if (hit) {
      const res = await tapId({ id: hit.id, displayId: disp });
      if (res?.clicked !== true) {
        return { ...res, text: `（OCR 认不出「${want}」，按控件 id 也没点成）\n` + String(res?.text || '') };
      }
      return { ...res, text: `（OCR 认不出「${want}」，已按控件 id 点击）\n` + String(res.text || '') };
    }
  }
  return null;
}

export async function tapText(args) {
  try { vd.touchWorking(); void vd.flushAutoEdge('working')?.catch?.(() => {}); } catch { /* ignore */ }
  const r = await findText(args);
  if (!r.found) {
    /* OCR 完全失败时，有控件树就按 id 再试一次。 */
    try {
      const byId = await tapSymbolById(args);
      if (byId) return byId;
    } catch { /* 回退失败就照原样报 OCR 的错 */ }
    return r;
  }

  // **点击前记画面指纹 —— 复用 findText 已经截过的那张图，不再单独截。**
  // 原来这里额外调一次 vd.shot(160 宽)，250-400ms；加上后面的固定 1.2 秒，
  // tap_text 真实墙钟 4.2-6.2 秒（OCR 专项审查指出）。
  const V = await import('./vision.js');
  // **必须用同一种哈希。**
  // findText 返回的 shotHash 是 shot() 算的 SHA1（40 位，整张 PNG 字节），
  // 而下面 after 用的是 vision 的 dHash（16 位，9×8 灰度）—— 两种字符串永远不等，
  // 于是 pageChanged 恒 true，**校验退化成返回常量 true**。
  // 这是「防假成功的代码自己在造假成功」（独立复核发现，最讽刺也最危险的一条）。
  // 正确做法：用同一张图的路径重新算 dHash 当基线。
  let before = null;
  if (r.shotPath) {
    const fp0 = await V.dhash(r.shotPath);
    before = fp0.ok ? fp0.hash : null;
  }

  const t = await input({
    kind: 'tap', nx: r.nx, ny: r.ny,
    verify: false,          // 不用它的哈希校验（会假失败），下面自己做
    shotAfter: false,
  });

  // **等一次就够，不要循环截图。**
  // 我第一版写成「每 150ms 截一张比对」—— 每张截图 376ms，
  // 循环三次就是 1.1 秒，反而比固定 1.2 秒还慢（实测 tapText 5.9 秒）。
  // 改成：等 500ms（覆盖多数转场）→ 截一张 → 比一次。最多再补一次。
  // 只后验一次：多数转场 500ms 内完成，截两次的第二次基本是白等。
  let after = null;
  await new Promise((res) => setTimeout(res, 500));
  const g2 = await grabFullPng();
  if (g2.ok) after = (await V.dhash(g2.path)).hash;
  /* **用局部差异判断，不用整屏 dHash。**
   *
   * 2026-11-25 审查抓到：整屏 dHash 会被转场动画、时钟秒数、光标闪烁、
   * 视频画面干扰 —— 它回答的是「两张图一样吗」，不是「我这一下点中了吗」。
   * V.diff 内部按 24×24 网格算最大格差，并用仓库标定的阈值（mad/255>0.005 || mc/255>0.15）给出 changed。
   */
  let pageChanged = false;
  let diffInfo = null;
  try {
    if (!r.shotPath) throw new Error('no before shot');
    const d = await V.diff(r.shotPath, g2.path);
    /* **补 maxCell 局部判据。**
     * 2026-11-26 新手实测：往空显示区点第一个数字（计算器的「1」），
     * d.changed 是 false（整屏 MAD 被大片静态背景稀释），
     * 但实际算对了 —— 这是「空→有内容」的局部变化。
     * maxCell 按 24×24 网格算最大格差，能抓到这种小区域变化。 */
    if (d && d.ok) {
      diffInfo = d;
      pageChanged = Boolean(d.changed) || Number(d.maxCell) >= 0.12;
    }
  } catch { /* 退回哈希判据 */ }
  if (!diffInfo && before && after) pageChanged = before !== after;
  const tapOk = !((/失败|不允许|不可用|拒绝|⛔/.test(String(t.text || '')) || t.blocked === true || t.ok === false ));

  const verdict = !tapOk
    ? '⚠️ 注入失败'
    : pageChanged
      ? '✅ 点了，页面已变化'
      : '✅ 点了（没测到画面变化 —— 四种可能：开关类控件、页面本来就该保持不动、**往空的显示区点第一个字符（空→有内容的变化整屏 dHash 抓不到）**、或者这一下真没生效。下次判断请用 vdisplay_shot 看，别只信这句话）';

  return {
    text: `${verdict}\n点击目标：「${r.label}」 nx=${r.nx.toFixed(3)} ny=${r.ny.toFixed(3)}\n`
      + `画面：${pageChanged ? '变了' : '没变'}` + riskTailOf(t),
    clicked: tapOk,
    pageChanged,
    label: r.label,
    nx: r.nx, ny: r.ny,
  };
}

  /* **从 input() 的返回里提取风控信息，供高层工具透传。**
   *
   * 2026-11-28 审查抓到：`tap_text` / `tap_image` / `tap_color`
   * 内部调 `input()` 后把返回文字丢了，自己拼一个新的 ——
   * 于是走这条路一次风控提示都收不到。
   * 而手册推荐的就是 `tap_text`，所以「85 次点击只提醒 7 次」
   * 很可能就是这个原因。
   */
  function riskTailOf(t) {
    try {
      const s = String((t && t.text) || "");
      /* **按行挑，不用正则跨行匹配。**
       * 2026-11-28 头一版用 `\n(风控等级：.*|⚠️ 当前 App（.*)$/`，
       * 但 `.*` 不跨行，而实际输出是：
       *   \n⚠️ 当前 App（xxx）的风控还没评估 —— 建议先调 …
       *   \n[风控 L3 · 等待 2132ms · 落点散布 32]
       * 两行都要带，正则只能抓到一行。
       */
      const keep = s.split('\n').filter((l) => {
        const x = l.trim();
        return x.startsWith('风控等级：')
          || x.startsWith('⚠️ 当前 App（')
          || (x.startsWith('[') && x.includes('风控 '));
      });
      return keep.length ? '\n' + keep.join('\n') : "";
    } catch { return ""; }
  }
  
/** 编辑距离（用于「没找到」时给相近建议）。 */
function levenshtein(a, b) {
  a = String(a); b = String(b);
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}


/* ═══════════════════════════════════════════════════════════════════════════
 * **空闲看门狗：AI 不干活就把资源全放掉。**
 *
 * ## 为什么必须有
 *
 * 实机实测（2026-11-19）：对话结束后虚拟屏+悬浮窗+framesrv 一直在跑，
 * framesrv 持续 **10.3% CPU**，因为悬浮窗连着 MJPEG 长连接，
 * framesrv 就认为「有人在看」，一直编码。
 *
 * 用户的原话：「dsh 引擎停了 ai 也会停，那还要后台屏一直开着干嘛？」
 *
 * 对。屏和推流唯一的用途是「给 AI 操作 + 给用户看」。AI 不调工具了，
 * 就是没人需要它。留着纯烧电。
 *
 * ## 判据
 *
 * 每次工具调用都刷新 `lastToolCallAt`。看门狗每分钟检查一次：
 *   - 超过 IDLE_STOP_MS 没有任何工具调用 → 停推流（关悬浮窗 + framesrv）
 *   - 再超过 IDLE_DISPLAY_MS → 连虚拟屏一起销毁
 *
 * 为什么分两步：停推流是零风险的（屏还在，随时能再开）；
 * 销毁屏会丢掉屏上的 App 状态，所以多等一会儿。
 *
 * ## 不受影响的场景
 *
 * 用户主动调 vdisplay_stream / vdisplay_start 时也会刷新时间戳，
 * 所以「用户想一直看」不会被打断 —— 只要有人调工具就活着。
 */
// **超时时间由 AI 按任务预估设定**（1~360 分钟）。
// 用户的原话：「让 ai 自己判断这个任务需要使用多久后台屏，在 ai 不操作的情况下才开始计时，
// 一旦操作立刻重置计时」。
//
// 默认 5 分钟：绝大多数交互式任务每几分钟就会有工具调用，不会误关；
// 长任务（挂机/等待/轮询）由 AI 自己调大。
const IDLE_MIN_DEFAULT = 5;
const IDLE_MIN_FLOOR = 1;      // 最少 1 分钟
const IDLE_MIN_CEIL = 360;     // 最多 6 小时
let idleTimeoutMin = IDLE_MIN_DEFAULT;
let lastToolCallAt = Date.now();
let idleTimer = null;
let idleStoppedStream = false;
let idleStoppedDisplay = false;
let idleLogged = false;   // 只提示一次，不重复刷日志

/** 每次工具调用时调一下，重置空闲计时。 */
export function touchActivity() {
  lastToolCallAt = Date.now();
  idleStoppedStream = false;
  idleStoppedDisplay = false;
  /* **不要在这里 touchKeepAwake**（2026-12-17 审查 P3-3）：
   * 插件包装器每次调用都会进这里，连 vdisplay_status / screen_modes /
   * vdisplay_fingerprint 这类只读查询也会把悬浮窗的 FLAG_KEEP_SCREEN_ON
   * 续期 2 分钟，用户放下手机后自动熄屏被打断。只有 input() 注入前那条
   * 真正操作路径需要保持亮屏；只读查询不碰。 */
}

/** 启动看门狗（插件加载时调一次）。 */
export function startIdleWatchdog() {
  if (idleTimer) return;
  idleTimer = setInterval(async () => {
    const idle = Date.now() - lastToolCallAt;
    const limitMs = idleTimeoutMin * 60 * 1000;
    if (idle <= limitMs) return;
    try {
      /* **到点了，但什么都不销毁。**
       *
       * 2026-11-23 稳定性审查指出这条和产品意图直接冲突：
       *   · `lastToolCallAt` 是**进程内**变量，只有插件自己的工具包装器刷新。
       *     MCP / CLI 路径不刷新 → 5 分钟后它以为「AI 空闲」→
       *     streamStop()（关所有浮窗）+ vd.stop()（销毁屏）。
       *   · 但产品意图是「用户随时能瞄一眼」，AI 在等聊天回复的那几分钟里
       *     屏和窗口就被拆了 —— 用户回来看到的是全空。
       *   · 而且 CPU 早就不是问题了：framesrv 的 IDLE_PAUSE_MS（15 秒没人取帧
       *     就停编码）已经在管这件事，这个看门狗省不了多少。
       *
       * 按「宁可少一个功能，不能多一个会自己坏的机制」——销毁那一步删掉。
       * 只留一行日志，让用户知道「AI 很久没动了」（信息有价值，破坏没有）。
       * 真要释放内存/电量，用户显式调 vdisplay_stop。
       */
      if (!idleLogged) {
        idleLogged = true;
        try {
          console.error('[dsh-screen] AI 已空闲 ' + Math.round(idle / 60000)
            + ' 分钟（上限 ' + idleTimeoutMin + ' 分钟）。屏和浮窗保持不动，'
            + '要释放请显式调 vdisplay_stop。');
        } catch { /* ignore */ }
      }
    } catch { /* 看门狗自己不能崩 */ }
  }, 60 * 1000);   // 每分钟检查一次
  // 不阻止进程退出
  if (idleTimer.unref) idleTimer.unref();
}

/**
 * 设定「AI 停止操作多久后自动关掉后台屏」。
 *
 * @param {number} minutes 1~360 分钟
 * @returns {{ok:boolean, minutes:number, hint?:string}}
 */
export function setIdleTimeout(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n)) return { ok: false, minutes: idleTimeoutMin, hint: '要给分钟数，比如 30' };
  const clamped = Math.min(IDLE_MIN_CEIL, Math.max(IDLE_MIN_FLOOR, Math.round(n)));
  idleTimeoutMin = clamped;
  // 设置完立刻刷新计时，避免「刚设完就被判定空闲」
  lastToolCallAt = Date.now();
  idleStoppedStream = false;
  idleStoppedDisplay = false;
  return { ok: true, minutes: clamped };
}

/** 当前设定（给诊断用）。 */
export function getIdleTimeout() { return idleTimeoutMin; }

/** 停看门狗（插件卸载时用）。 */
export function stopIdleWatchdog() {
  if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
}


/**
 * 调整「AI 停止操作多久后自动关掉后台屏」。
 *
 * 长任务（挂机、等转盘、轮询消息）需要屏活久一点；
 * 短任务（点几下就完）可以设短，省电更彻底。
 *
 * 任何工具调用都会重置计时，所以只要 AI 一直在操作，屏就不会被关。
 */
export function keepAlive(args) {
  const min = args?.minutes;
  const r = setIdleTimeout(min);
  if (!r.ok) {
    return { text: `设置失败：${r.hint}。当前是 ${getIdleTimeout()} 分钟。` };
  }
  const lines = [
    `✅ 后台屏空闲超时设为 **${r.minutes} 分钟**`,
    '',
    '含义：AI 连续 ' + r.minutes + ' 分钟没有调用任何工具 → 自动关闭推流 + 销毁虚拟屏。',
    '任何工具调用都会重置计时，所以只要还在操作就不会被关。',
    '',
    `范围：1~360 分钟。当前设定：${getIdleTimeout()} 分钟。`,
  ];
  if (r.minutes === 360) lines.push('', '⚠️ 已设为上限 6 小时 —— 期间会持续占 CPU，确认真的需要这么久。');
  return { text: lines.join('\n'), minutes: r.minutes };
}


/* ═══════════════ 视觉方法（OpenCV，常驻助手）═══════════════
 *
 * 这些工具之前完全没有 —— 只有 OCR（文字）和截图（给模型看）。
 * 加了之后，「找没有文字的东西」终于有路了：
 *   图标、开关、技能格、血条、准星、红心、返回箭头 …
 *
 * 实测耗时（tests/CV-BENCHMARK-ARM.md，1592×720）：
 *   模板匹配 5.7ms（温）/ 16-30ms（Node 往返）
 *   指纹 7ms、差分 2.3ms、颜色 6.8ms、边缘 0.7ms
 *
 * 对比 OCR 的 1600ms —— 快 100-280 倍。
 */

/**
 * 截一张原分辨率 PNG 给 CV 用（不缩放，缩放会丢模板精度）。
 *
 * **不要先调 vd.status()** —— 它内部又走一遍 alive()（2 次 dumpsys）+ 一次
 * dumpsys window displays，实测多花 ~250ms。vd.shot() 自己会做必要的检查。
 */
async function grabFullPng() {
  // **零开销守卫：屏没建就直接返回，不能让 vd.shot() 静默建一块。**
  // vd.shot 第一行是 start()，displayId 为空时会完整建屏（1.8 秒）——
  // 一个只读探测工具（fingerprint/probe/diff）顺手建了一块屏还留着，
  // 再截到全黑空屏，用户完全不知道发生了什么（对抗审查 S16）。
  // 用 getActive() 而不是 status()：后者要 3 次 dumpsys（约 250ms）。
  const st = vd.getActive();
  if (!st || !st.displayId) {
    return { ok: false, hint: '虚拟屏没在运行。先 vdisplay_start 建屏，再调这个工具。' };
  }
  const shot = await vd.shot(undefined, { width: 1080, format: 'png' });
  if (!shot.ok) return { ok: false, hint: `截图失败：${shot.hint}` };
  return { ok: true, path: shot.path, width: shot.width, height: shot.height };
}

/**
 * 模板匹配找图。**这是找「没有文字的东西」的唯一快路。**
 *
 * 用法：先 `vdisplay_shot` 看一眼，把目标图标的位置告诉 AI，
 * 或者 AI 自己截一小块存成模板文件，之后就能反复找。
 */
export async function findImage(args) {
  const tpl = String(args?.template || '').trim();
  if (!tpl) return { ok: false, text: '要给模板图路径（PNG/JPG）。先用 vdisplay_shot 截图，再裁出目标存成文件。' };
  const { existsSync } = await import('node:fs');
  if (!existsSync(tpl)) return { ok: false, text: `模板文件不存在：${tpl}` };

  const g = await grabFullPng();
  if (!g.ok) return { ok: false, text: g.hint };

  const V = await import('./vision.js');
  // **默认多尺度。**
  // 文档教的「vdisplay_shot 截图 → 裁出目标存 PNG」拿到的模板是 540 宽，
  // 而 find_image 走 PNG 原生 720 —— 模板小 25%，单尺度匹配分数从 0.8 掉到 0.45
  // 直接报「没找到」（实测：单尺度 0.454 找不到，多尺度 scale=1.3 得 0.796 找到）。
  // 这不是优化，是让文档教的做法真能用。
  const scales = Array.isArray(args?.scales) && args.scales.length
    ? args.scales.map(Number).filter((x) => x > 0)
    : [0.55, 0.65, 0.75, 0.85, 1.0, 1.15, 1.33, 1.5];
  const thr = Number.isFinite(Number(args?.threshold)) ? Number(args.threshold) : 0.75;
  const r = await V.match(g.path, tpl, {
    region: args?.region || null,
    threshold: thr,
    scales,
  });
  if (!r.ok) return { text: `模板匹配失败：${r.hint}` };

  const lines = [
    r.found
      ? `✅ 找到目标（score ${r.score} ≥ 阈值 ${r.threshold}）`
      : `❌ 没找到（最高分 ${r.score} < 阈值 ${r.threshold}）`,
    `模板：${tpl}（内部标准差 ${r.tplStd}，用 ${r.method}）`,
    `位置：屏幕 (${r.x}, ${r.y}) 大小 ${r.w}×${r.h} → 中心 nx=${r.cx} ny=${r.cy}`,
    `耗时 ${r.elapsedMs}ms`,
  ];
  if (!r.found) {
    lines.push('', '可以试：① 调低 threshold（0.6-0.7）② 模板换成更清晰的一块 ③ 换用 OCR 找文字');
  } else {
    lines.push('', '要直接点它，用 vdisplay_tap_image（它会自己找再点）。');
  }
  return { text: lines.join('\n'), found: r.found, nx: r.cx, ny: r.cy, score: r.score };
}

/**
 * 找到图并点它。
 *
 * **不能无条件报成功。** 原来传 verify:false 然后检查文本里有没有"失败"，
 * 但 verify:false 时 input() 的文本恒为「已在 display=N 注入 tap」，
 * 永远不含"失败" → ok 恒 true。屏死、坐标出屏、控件不可点全报「✅ 已点击」，
 * AI 会以为点了购买/发送其实什么都没发生（对抗审查发现的 P0）。
 *
 * 现在照 tapText 的做法：点前后各取一次画面指纹，如实说变没变。
 */
export async function tapImage(args) {
  try { vd.touchWorking(); void vd.flushAutoEdge('working')?.catch?.(() => {}); } catch { /* ignore */ }
  const r = await findImage(args);
  if (!r.found) return r;
  const V = await import('./vision.js');
  const g1 = await grabFullPng();
  const before = g1.ok ? (await V.dhash(g1.path)).hash : null;

  /* shotAfter:false 必须传：input() 默认会在返回前跑一次 9 格连拍（约 700ms），
   * 而下面的“点前基准”截图是在它返回之后才拍的 —— 基准就成了点后画面，
   * pageChanged 恒为 false，AI 会以为没反应而再点一次（2026-12-07 审查指出）。 */
  const t = await input({ kind: 'tap', nx: r.nx, ny: r.ny, verify: false, shotAfter: false });
  // **tools.input() 从不返回 ok 字段** —— 它所有返回路径都只有 {text}。
  // 所以 `t.ok !== false` 恒为 true（undefined !== false），注入失败也报 ✅。
  // 改成和 tapText 一致的文本判据。
  const injected = !((/失败|不允许|不可用|拒绝|⛔/.test(String(t.text || '')) || t.blocked === true || t.ok === false ));
  await new Promise((res) => setTimeout(res, 900));

  const g2 = await grabFullPng();
  const after = g2.ok ? (await V.dhash(g2.path)).hash : null;
  /* **用局部差异判断，不用整屏 dHash。**
   *
   * 2026-11-25 审查抓到：整屏 dHash 会被转场动画、时钟秒数、光标闪烁、
   * 视频画面干扰 —— 它回答的是「两张图一样吗」，不是「我这一下点中了吗」。
   * V.diff 内部按 24×24 网格算最大格差，并用仓库标定的阈值（mad/255>0.005 || mc/255>0.15）给出 changed。
   */
  let pageChanged = false;
  let diffInfo = null;
  try {
    const d = await V.diff(g1.path, g2.path);
    /* **补 maxCell 局部判据。**
     * 2026-11-26 新手实测：往空显示区点第一个数字（计算器的「1」），
     * d.changed 是 false（整屏 MAD 被大片静态背景稀释），
     * 但实际算对了 —— 这是「空→有内容」的局部变化。
     * maxCell 按 24×24 网格算最大格差，能抓到这种小区域变化。 */
    if (d && d.ok) {
      diffInfo = d;
      pageChanged = Boolean(d.changed) || Number(d.maxCell) >= 0.12;
    }
  } catch { /* 退回哈希判据 */ }
  if (!diffInfo && before && after) pageChanged = before !== after;

  const verdict = !injected
    ? '⚠️ 注入失败'
    : pageChanged
      ? '✅ 点击已生效（画面变了）'
      : '✅ 已点击，但没测到画面变化（可能是开关类控件、空→有内容的局部变化、或这一下没打到可点的地方）';
  return {
    text: `${verdict}\n模板目标 nx=${r.nx} ny=${r.ny}（score ${r.score}）\n画面：${pageChanged ? '变了' : '没变'}` + riskTailOf(t),
    clicked: injected, pageChanged, nx: r.nx, ny: r.ny,
  };
}

/**
 * 界面指纹（64 位 dHash）。
 *
 * 用途：判断「现在是不是那个界面」——比截图比对便宜得多（7ms vs 143ms），
 * 也比 OCR 可靠（不依赖文字）。
 */
export async function fingerprint(args) {
  const g = await grabFullPng();
  if (!g.ok) return { text: g.hint };
  const V = await import('./vision.js');
  const r = await V.dhash(g.path);
  if (!r.ok) return { text: `指纹失败：${r.hint}` };

  // 和上次的比，判断界面变了没
  const { readFile, writeFile } = await import('node:fs/promises');
  // **必须清洗 key**：原来直接用，传 "../../etc/passwd" 会写到 /etc/passwd.json
  // （root 下可写），读侧同样能读任意 .json 并回显内容。
  const key = String(args?.key || 'default').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'default';
  const store = '/tmp/dsh-fp-' + key + '.json';
  let prev = null;
  try { prev = JSON.parse(await readFile(store, 'utf8')); } catch { /* 没有上次 */ }

  let dist = null;
  if (prev && prev.hash && /^[0-9a-f]{16}$/i.test(String(prev.hash))) {
    // 汉明距离（先校验格式，缓存文件被写坏时 BigInt 会抛 SyntaxError 冒到工具层）
    let d = 0;
    const a = BigInt('0x' + prev.hash), b = BigInt('0x' + r.hash);
    let x = a ^ b;
    while (x) { d += Number(x & 1n); x >>= 1n; }
    dist = d;
  }
  try { await writeFile(store, JSON.stringify({ hash: r.hash, at: Date.now() })); } catch { /* ignore */ }

  const lines = [
    `界面指纹：${r.hash}（${r.w}×${r.h}，${r.elapsedMs}ms）`,
    prev ? `上次：${prev.hash} → 汉明距离 ${dist} ${dist === 0 ? '（完全相同的界面）' : dist <= 10 ? '（同一界面，变了点细节）' : '（不同界面）'}` : '（第一次记录）',
  ];
  return { text: lines.join('\n'), hash: r.hash, distance: dist, changed: dist === null ? null : dist > 10 };
}

/**
 * 两张截图的差异（MAD + maxCell）。
 *
 * **maxCell 是关键**：全局 MAD 会被大面积静态背景稀释，
 * 小区域变化（比如一个数字变了）MAD 可能只有 0.0012 但 maxCell 有 0.31。
 */
export async function screenDiff(args) {
  const a = String(args?.before || '').trim();
  const g = await grabFullPng();
  if (!g.ok) return { text: g.hint };
  if (!a) {
    // 没有 before 就和上一张比
    const { readFile, writeFile } = await import('node:fs/promises');
    const store = '/tmp/dsh-lastshot.json';
    let prev = null;
    try { prev = JSON.parse(await readFile(store, 'utf8')); } catch { /* ignore */ }
    try { await writeFile(store, JSON.stringify({ path: g.path, at: Date.now() })); } catch { /* ignore */ }
    if (!prev || !prev.path) {
      return { text: `已记录当前画面（${g.path}）。再调一次就能看差异。`, first: true };
    }
    args = { ...args, before: prev.path };
  }

  const V = await import('./vision.js');
  const r = await V.diff(args.before, g.path);
  if (!r.ok) return { text: `差异计算失败：${r.hint}` };
  return {
    text: [
      `差异：MAD ${r.mad}，最大格 ${r.maxCell}（在 ${r.maxCellAt.gx},${r.maxCellAt.gy} 格）`,
      `判定：${r.changed ? '画面有实质变化' : '画面基本没变'}`,
      `（MAD 会被大片静态背景稀释，小区域变化要看 maxCell）`,
      `耗时 ${r.elapsedMs}ms`,
    ].join('\n'),
    mad: r.mad, maxCell: r.maxCell, changed: r.changed,
  };
}

/**
 * 探测当前界面适合用什么识别方法。
 *
 * 这是「按 App 自动选方法」的第一步：先量，再选。
 * 返回边缘密度、颜色可分性、亮度对比，据此判断：
 *   边缘密度 5-18% 且对比够 → 模板匹配可用
 *   颜色 top5 占比高且色数少 → 颜色/连通域可用
 *   看起来空白 → 可能 FLAG_SECURE 或没加载完
 */
export async function probeScreen(args) {
  const g = await grabFullPng();
  if (!g.ok) return { text: g.hint };
  const V = await import('./vision.js');
  const r = await V.probe(g.path);
  if (!r.ok) return { text: `探测失败：${r.hint}` };

  const recs = [];
  if (r.looksBlank) recs.push('⚠️ 画面接近空白 —— 可能是 FLAG_SECURE 或界面没加载完');
  if (r.canTemplate) recs.push('✅ 模板匹配可用（边缘 5-30%、对比够）');
  else recs.push('⚠️ 模板匹配可能不稳（边缘太密或太少）');
  if (r.canColor) recs.push('✅ 颜色/连通域可用（色块集中）');
  else recs.push('⚠️ 颜色方法可能不稳（颜色太杂）');
  recs.push('ℹ️ OCR 永远可用（文字是另一条路）');

  return {
    text: [
      `界面 ${r.w}×${r.h}，耗时 ${r.elapsedMs}ms`,
      `边缘密度 ${r.edgeDensity}（5-18% 适合形状检测）`,
      `颜色：top5 占比 ${r.colorTop5}，色数 ${r.colorCount}（色数少才好用）`,
      `亮度 ${r.brightness}，对比 ${r.contrast}`,
      '',
      ...recs,
    ].join('\n'),
    data: r,
  };
}


/**
 * 按颜色找色块（颜色阈值 + 连通域）。
 *
 * ## 能干什么
 *
 * 找**固定颜色**的东西：血条（红/绿）、按钮底色、选中状态的边框、
 * 小地图上的敌我点、进度条、生命值/魔法值条。
 *
 * **和模板匹配的分工**：
 *   模板匹配 → 形状固定但颜色会变的（图标）
 *   颜色检测 → 颜色固定但位置会变的（血条长度、小地图点位）
 *
 * ## 为什么必须用 Lab
 *
 * 实测踩过：用绝对 RGB 阈值，HDR 内容/不同色温下全部失效。
 * Lab 的 a/b 通道描述的是「色相」，和亮度解耦，色偏时仍然稳。
 *
 * 耗时：6.8ms（实测，tests/CV-BENCHMARK-ARM.md）。
 */
export async function findColor(args) {
  const tgt = args?.color;
  if (!tgt) {
    return {
      text: '要给目标颜色。两种写法：\n'
        + '  {r:200,g:50,b:50}   RGB（会自动转 Lab）\n'
        + '  {l:128,a:180,b:150} 直接给 Lab\n'
        + '先用 vdisplay_shot 看一眼，从图上取色。',
    };
  }

  const g = await grabFullPng();
  if (!g.ok) return { text: g.hint };

  const V = await import('./vision.js');
  const r = await V.color(g.path, tgt, {
    tolerance: args?.tolerance === undefined ? 20 : Number(args.tolerance),
    minArea: args?.minArea === undefined ? 200 : Number(args.minArea),
    max: args?.max === undefined ? 10 : Number(args.max),
    region: args?.region || null,
  });
  if (!r.ok) return { text: `颜色检测失败：${r.hint}` };

  if (!r.count) {
    return {
      text: `没找到该颜色的色块（容差 ${args?.tolerance ?? 20}）。\n`
        + '可以试：① 调大 tolerance（30-50）② 调小 minArea（50-100）③ 确认颜色值取对了',
      count: 0,
    };
  }

  const lines = [`找到 ${r.count} 个色块（耗时 ${r.elapsedMs}ms）：`];
  r.boxes.slice(0, 8).forEach((b, i) => {
    lines.push(`  ${i + 1}. 位置 (${b.x},${b.y}) 大小 ${b.w}×${b.h} 面积 ${b.area}`
      + ` → 中心 nx=${b.cx} ny=${b.cy}`);
  });
  if (r.count > 8) lines.push(`  …还有 ${r.count - 8} 个`);
  lines.push('', '最大的那个通常是目标（比如血条）。要点它用坐标或 vdisplay_input。');
  return { text: lines.join('\n'), count: r.count, boxes: r.boxes, biggest: r.boxes[0] };
}

/** 找颜色并点最大的那个色块。校验同 tapImage —— 不能无条件报成功。 */
export async function tapColor(args) {
  try { vd.touchWorking(); void vd.flushAutoEdge('working')?.catch?.(() => {}); } catch { /* ignore */ }
  const r = await findColor(args);
  if (!r.count) return r;
  const b = r.biggest;
  const V = await import('./vision.js');
  const g1 = await grabFullPng();
  const before = g1.ok ? (await V.dhash(g1.path)).hash : null;

  /* 同 tapImage：不传 shotAfter:false 的话，“点前基准”会变成点后画面。 */
  const t = await input({ kind: 'tap', nx: b.cx, ny: b.cy, verify: false, shotAfter: false });
  const injected = !((/失败|不允许|不可用|拒绝|⛔/.test(String(t.text || '')) || t.blocked === true || t.ok === false ));
  await new Promise((res) => setTimeout(res, 900));

  const g2 = await grabFullPng();
  const after = g2.ok ? (await V.dhash(g2.path)).hash : null;
  /* **用局部差异判断，不用整屏 dHash。**
   *
   * 2026-11-25 审查抓到：整屏 dHash 会被转场动画、时钟秒数、光标闪烁、
   * 视频画面干扰 —— 它回答的是「两张图一样吗」，不是「我这一下点中了吗」。
   * V.diff 内部按 24×24 网格算最大格差，并用仓库标定的阈值（mad/255>0.005 || mc/255>0.15）给出 changed。
   */
  let pageChanged = false;
  let diffInfo = null;
  try {
    const d = await V.diff(g1.path, g2.path);
    /* **补 maxCell 局部判据。**
     * 2026-11-26 新手实测：往空显示区点第一个数字（计算器的「1」），
     * d.changed 是 false（整屏 MAD 被大片静态背景稀释），
     * 但实际算对了 —— 这是「空→有内容」的局部变化。
     * maxCell 按 24×24 网格算最大格差，能抓到这种小区域变化。 */
    if (d && d.ok) {
      diffInfo = d;
      pageChanged = Boolean(d.changed) || Number(d.maxCell) >= 0.12;
    }
  } catch { /* 退回哈希判据 */ }
  if (!diffInfo && before && after) pageChanged = before !== after;

  const verdict = !injected
    ? '⚠️ 注入失败'
    : pageChanged
      ? '✅ 点击已生效（画面变了）'
      : '✅ 已点击，但没测到画面变化（可能不是可点区域，也可能是空→有内容这种整屏 dHash 抓不到的变化）';
  return {
    text: `${verdict}\n色块 ${b.w}×${b.h} 中心 nx=${b.cx} ny=${b.cy}\n画面：${pageChanged ? '变了' : '没变'}` + riskTailOf(t),
    clicked: injected, pageChanged, nx: b.cx, ny: b.cy,
  };
}

/**
 * 自动判断当前界面该用什么识别方法，并给出建议顺序。
 *
 * ## 为什么需要
 *
 * 现在工具多了（OCR / 模板 / 颜色 / 指纹 / 差分），模型不知道该用哪个。
 * 这个工具**先量再选**，把「用哪个」变成数据驱动的决定，不是猜。
 *
 * ## 判据（都来自实测数据）
 *
 * | 界面特征 | 推荐方法 | 依据 |
 * |---|---|---|
 * | 边缘密度 5-18% + 对比够 | **模板匹配** | 5.7ms，形状清晰 |
 * | 颜色 top5 占比 >35% + 色数 <260 | **颜色检测** | 6.8ms，色块集中 |
 * | 文字多（跑一次 OCR 探）| **OCR / find_text** | 唯一能读文字的 |
 * | 画面接近空白 | **先怀疑 FLAG_SECURE 或没加载完** | std < 3 |
 *
 * ## 结果会缓存
 *
 * 同一个界面（用 dHash 判断）第二次问直接返回缓存，省掉探测的 100ms。
 */
export async function chooseMethod(args) {
  const { readFile, writeFile, mkdir } = await import('node:fs/promises');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const cacheDir = join(homedir(), '.dsh', 'plugin-screen');
  const cacheFile = join(cacheDir, 'method-cache.json');

  const g = await grabFullPng();
  if (!g.ok) return { text: g.hint };

  const V = await import('./vision.js');
  const fp = await V.dhash(g.path);
  const pr = await V.probe(g.path);
  if (!pr.ok) return { text: `探测失败：${pr.hint}` };

  // 读缓存
  let cache = {};
  try { cache = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { /* 没有缓存 */ }

  const key = String(args?.key || 'default') + '|' + fp.hash;
  const cached = cache[key];
  if (cached && !args?.fresh) {
    return {
      text: [
        `✅ 这个界面见过（指纹 ${fp.hash}），直接用上次的结论：`,
        '',
        ...cached.methods.map((m, i) => `  ${i + 1}. ${m.tool} —— ${m.why}`),
        '',
        `（要重新探测传 fresh:true）`,
      ].join('\n'),
      methods: cached.methods, cached: true,
    };
  }

  // 打分
  const methods = [];
  if (pr.looksBlank) {
    methods.push({ tool: 'vdisplay_probe_secure', why: '画面近空白，先确认是不是 FLAG_SECURE', score: 100 });
  }
  if (pr.canTemplate) {
    methods.push({ tool: 'vdisplay_find_image', why: `边缘密度 ${(pr.edgeDensity * 100).toFixed(1)}%、对比 ${pr.contrast}，模板匹配 5.7ms 最划算`, score: 90 });
  }
  if (pr.canColor) {
    methods.push({ tool: 'vdisplay_find_color', why: `颜色 top5 占比 ${(pr.colorTop5 * 100).toFixed(0)}%、色数 ${pr.colorCount}，色块集中适合颜色检测`, score: 85 });
  }
  methods.push({ tool: 'vdisplay_text', why: 'OCR 永远可用 —— 文字是唯一能「读懂内容」的路（1.9-3.3s）', score: 60 });
  methods.push({ tool: 'vdisplay_fingerprint', why: '判断「还是不是同一屏」用指纹，7ms，不依赖内容', score: 50 });
  methods.sort((a, b) => b.score - a.score);

  // 写缓存
  try {
    await mkdir(cacheDir, { recursive: true });
    cache[key] = { methods, at: Date.now(), stats: { edge: pr.edgeDensity, top5: pr.colorTop5, colors: pr.colorCount, contrast: pr.contrast } };
    // 只留最近 100 条
    const keys = Object.keys(cache);
    if (keys.length > 100) for (const k of keys.slice(0, keys.length - 100)) delete cache[k];
    await writeFile(cacheFile, JSON.stringify(cache));
  } catch { /* 写不进去不影响 */ }

  return {
    text: [
      `界面 ${pr.w}×${pr.h}，指纹 ${fp.hash}（新界面，已缓存）`,
      `边缘密度 ${(pr.edgeDensity * 100).toFixed(1)}%　颜色 top5 ${(pr.colorTop5 * 100).toFixed(0)}%　色数 ${pr.colorCount}　对比 ${pr.contrast}`,
      '',
      '推荐的识别方法（按性价比）：',
      ...methods.map((m, i) => `  ${i + 1}. ${m.tool}\n     ${m.why}`),
      '',
      '要点按优先用 vdisplay_tap_text（有文字）或 vdisplay_tap_image（有图标）。',
    ].join('\n'),
    methods, cached: false, fingerprint: fp.hash,
  };
}


/**
 * 条件等待 —— 替代所有「固定等 2 秒再截图」。
 *
 * ## 为什么这是最高价值的一个
 *
 * 现在每个操作之后都是固定 sleep，然后截图。实测：
 *   - 固定等 2 秒 + OCR 2-3 秒 = 每步 4-5 秒
 *   - 门控等待（7ms 指纹先看变没变，变了才 OCR）= 多数 150-400ms
 *
 * `cheapFirst` 是核心：先用 7ms 的 dHash 判断画面变没变，
 * **只有真变了才跑 OCR**。等待类操作的绝大多数时间都省在这里。
 *
 * ## 支持的判据
 *
 *   text_appears   —— 出现某段文字（OCR，慢但准）
 *   text_gone      —— 某段文字消失
 *   fingerprint_is —— 指纹等于某值（7ms，最快）
 *   fingerprint_changes —— 指纹和开始时不同（7ms）
 *   diff_gt        —— 画面变化超过阈值（2.3ms）
 *   color_present  —— 出现某个颜色（6.8ms）
 *   stable         —— 连续 N 次画面不变（转场结束）
 */
export async function waitFor(args) {
  const until = String(args?.until || '').trim();
  const timeoutMs = Math.min(30000, Math.max(200, Number(args?.timeoutMs) || 8000));
  const pollMs = Math.min(2000, Math.max(50, Number(args?.pollMs) || 150));
  const cheapFirst = args?.cheapFirst !== false;
  const text = String(args?.text || '');
  const t0 = Date.now();

  const st = vd.getActive();
  if (!st || !st.displayId) return { text: '虚拟屏没在运行。先 vdisplay_start。' };

  const V = await import('./vision.js');
  /* **零成本变化检测**（2026-12-01 加）。
   *
   * 子代理实测：原来每次轮询都 grabFullPng() → vd.shot()，
   * 单次 250-623ms。而 pollMs 默认 150ms —— **轮询比抓帧还快**，
   * 8 秒超时只能跑 15-30 轮。
   *
   * 真正的零成本：videoReader.frames 是单调递增的计数器，
   * 读它是纯内存操作（实测 0.06µs）。用它判「变了没」，
   * 只在需要 OCR/颜色/区域时才截图。
   */
  const tickOf = () => {
    try {
      const s2 = vd.getActive();
      const rd = s2 && s2.videoReader;
      if (rd && typeof rd.frames === 'number') return rd.frames;
      if (rd && rd.packets) return rd.packets.length;
    } catch { /* ignore */ }
    return -1;
  };

  const grab = async () => {

    const g = await grabFullPng();
    if (!g.ok) return null;
    return g.path;
  };

  /* **基线：帧计数优先，只有在需要哈希时才截图**（2026-12-01 优化）。
   *
   * 原来无条件 `await grab()` 截图算 baseHash —— 单次 250-623ms，
   * 而 fingerprint_changes / diff_gt 其实用帧计数就够判了。
   *
   * 现在：
   *   · 先读 _baseTick（0.06µs）
   *   · 只有直到真正需要 baseHash（fingerprint_is / diff_gt）时，
   *     才在循环里第一次用到 p0 的地方懒加载。
   *
   * 效果：画面静止时一个 wait_for 从 1.8 秒降到 ~50ms。
   */
  let baseHash = null;
  let p0 = null;
  const _baseTick = tickOf();
  /* 只有这些判据需要像素基线，其他都能用帧计数跳过 */
  const _needPixels = ['fingerprint_is', 'diff_gt', 'text_appears', 'text_gone',
    'color_present', 'stable'];
  const _lazyBase = async () => {
    if (p0 !== null || baseHash !== null) return;
    p0 = await grab();
    if (p0) baseHash = (await V.dhash(p0)).hash;
  };
  if (_needPixels.includes(until)) await _lazyBase();

  const targetHash = String(args?.hash || '') || null;
  let stableCount = 0;
  let lastHash = null;
  let polls = 0;
  let ocrRuns = 0;
  let _lastTick = -1;

  while (Date.now() - t0 < timeoutMs) {
    polls += 1;
    /* **先用 0 成本判据过滤，避免每轮都截图**（2026-12-01 优化）。
     *
     * 只对「变化类」判据有效：帧数没变说明画面没动，
     * 那 fingerprint_changes / diff_gt 肯定不成立，
     * fingerprint_is / text_appears 也不可能成立（画面没更新）。
     *
     * 唯一不能跳过的是 stable（它要「连续几次一样」）。
     */
    const _tickNow = tickOf();
    const _canSkip = (_tickNow >= 0 && _lastTick >= 0
      && _tickNow === _lastTick && until !== 'stable');
    if (_canSkip) {
      await new Promise((r) => setTimeout(r, pollMs));
      continue;
    }
    if (_tickNow >= 0) _lastTick = _tickNow;

    const path = await grab();
    if (!path) { await new Promise((r) => setTimeout(r, pollMs)); continue; }
    const h = (await V.dhash(path)).hash;

    // ── 便宜判据，先用 ──
    if (until === 'fingerprint_is' && targetHash) {
      if (h === targetHash) return ok('指纹已匹配');
    } else if (until === 'fingerprint_changes') {
      /* **直接用帧计数判定，0 成本**（2026-12-01 优化）：
       * 视频流的 frames 单调递增，变了就是画面变了。
       * 不需要截图、不需要算哈希。 */
      if (_baseTick >= 0 && _tickNow >= 0 && _tickNow !== _baseTick) {
        return ok('画面已变化（帧计数 ' + (_tickNow - _baseTick) + ' 帧）');
      }
      if (baseHash && h !== baseHash) return ok('画面已变化（指纹变了）');
    } else if (until === 'stable') {
      if (h === lastHash) { stableCount += 1; } else { stableCount = 0; lastHash = h; }
      if (stableCount >= (Number(args?.stableTimes) || 2)) return ok('画面已稳定');
    } else if (until === 'diff_gt') {
      /* **不再先跑一次自己比自己的 diff**（2026-12-01 修）。',
       * 原来是 `V.diff(path, path)` —— 结果恒为 0，纯浪费一次计算。
       * 真正的比较在下面 `V.diff(p0, path)`。 */
      if (baseHash && h !== baseHash) {
        const d2 = await V.diff(p0, path);
        if (d2.ok && (d2.maxCell >= (Number(args?.threshold) || 0.15))) return ok(`变化 ${d2.maxCell} 超过阈值`);
      }
    } else if (until === 'color_present') {
      const c = await V.color(path, args?.color || { r: 255, g: 0, b: 0 }, {
        tolerance: Number(args?.tolerance) || 30,
        minArea: Number(args?.minArea) || 300,
        region: args?.region || null,
      });
      if (c.ok && c.count > 0) return ok(`找到 ${c.count} 个该颜色色块`);
    } else if (until === 'text_appears' || until === 'text_gone') {
      // **cheapFirst：画面没变就不跑 OCR**
      // 这是省时间的关键 —— 等待期间画面多数时候是静止的。
      const changed = baseHash && h !== baseHash;
      if (cheapFirst && !changed && polls > 2) {
        await new Promise((r) => setTimeout(r, pollMs));
        continue;
      }
      const ocr = await import('./ocr.js');
      const rr = await ocr.recognize(path, { minConf: 0.4, maxLines: 200, hash: h });
      if (!rr.ok) { await new Promise((r) => setTimeout(r, pollMs)); continue; }
      ocrRuns += 1;
      const hit = rr.lines.some((l) => String(l.text || '').includes(text));
      if (until === 'text_appears' && hit) return ok(`「${text}」已出现`);
      if (until === 'text_gone' && !hit && text) return ok(`「${text}」已消失`);
      if (hit) baseHash = h;    // 已出现但等它消失时，把基线滑过去
    } else {
      return { text: `不认识的 until「${until}」。可用：text_appears / text_gone / fingerprint_is / fingerprint_changes / diff_gt / color_present / stable` };
    }

    await new Promise((r) => setTimeout(r, pollMs));
  }

  return {
    text: `⏱ ${Math.round((Date.now() - t0) / 1000)} 秒内没等到「${until}」`
      + (text ? `（${text}）` : '')
      + `\n轮询 ${polls} 次，跑了 ${ocrRuns} 次 OCR`
      + (cheapFirst ? '（cheapFirst 生效：画面没变就跳过 OCR）' : '')
      + '\n可以：① 加长 timeoutMs ② 换判据 ③ 直接截图看看现在是什么',
    ok: false, elapsedMs: Date.now() - t0, polls, ocrRuns,
  };

  function ok(why) {
    return {
      text: `✅ ${why}（等了 ${Date.now() - t0}ms，轮询 ${polls} 次`
        + (ocrRuns ? `，OCR ${ocrRuns} 次` : '，没跑 OCR') + '）',
      ok: true, elapsedMs: Date.now() - t0, polls, ocrRuns,
    };
  }
}


/* ═══════════════════════════════════════════════════════════════
 * 用户事件（悬浮窗 → AI）
 *
 * 用户在悬浮窗上「拖到滑轨右端删除」某块后台屏时，overlay 会调
 * framesrv 的 /event?type=user_deleted，写一行到
 *   /data/local/tmp/dshframe/events.log
 *
 * 这里把它读出来，附在工具返回里 —— 这样 AI 就知道
 * 「用户手动关了我的后台屏，可能是我影响了他操作」。
 * ═══════════════════════════════════════════════════════════════ */

const EVENTS_REMOTE = '/data/local/tmp/dshframe/events.log';
const EVENTS_SEEN_FILE = 'user-events-seen.txt';
let userEventsWarned = [];

/** 读新出现的用户事件（只看上次之后的新条目）。 */
export async function pollUserEvents() {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { readFile, writeFile, mkdir } = await import('node:fs/promises');
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);
    const target = await adbTarget();

    const r = await run('adb', ['-s', target, 'shell', `cat ${EVENTS_REMOTE} 2>/dev/null`],
      { timeout: 6000, maxBuffer: 1 << 20 }).catch(() => ({ stdout: '' }));
    const raw = String(r.stdout || '').trim();
    if (!raw) return [];

    const dir = join(homedir(), '.dsh', 'plugin-screen');
    const seenPath = join(dir, EVENTS_SEEN_FILE);
    let lastSeen = 0;
    try { lastSeen = Number(await readFile(seenPath, 'utf8')) || 0; } catch { /* 第一次 */ }

    const fresh = [];
    let maxTs = lastSeen;
    for (const lineText of raw.split('\n')) {
      const parts = lineText.split('|');
      if (parts.length < 3) continue;
      const ts = Number(parts[0]) || 0;
      if (ts <= lastSeen) continue;
      if (ts > maxTs) maxTs = ts;
      /* **必须把 stopScreen 也带出来。**
       * 2026-11-21 对抗审查抓到：浮窗写 `ts|type|displayId|stopScreen=N`，
       * 这里只取前 3 段 → stopScreen 被丢掉 → AI 分不清用户是
       * 「只关浮窗」（嫌挡路，活可能还要继续）还是「连屏一起停」（明确要求停手）。
       */
      let stopScreen = false;
      for (let k = 3; k < parts.length; k++) {
        if (parts[k].startsWith('stopScreen=')) stopScreen = parts[k].endsWith('=1');
      }
      fresh.push({ ts, type: parts[1], displayId: parts[2], stopScreen });
    }
    if (!fresh.length) return [];

    try { await mkdir(dir, { recursive: true }); await writeFile(seenPath, String(maxTs)); } catch { /* ignore */ }
    return fresh;
  } catch {
    return [];
  }
}

/** 把用户事件格式化成给 AI 看的提示。 */
export function formatUserEvents(events) {
  if (!events || !events.length) return '';
  const lines = [];
  for (const e of events) {
    if (e.type === 'user_deleted') {
      lines.push(
        `⚠️ **用户手动关闭了 displayId=${e.displayId} 的后台屏。**`,
        '这通常意味着你的操作影响到了用户 —— 请先确认：',
        '  · 是不是抢了他的前台/键盘？（用 screen_user_state 查）',
        '  · 是不是那块屏上的 App 他被顶掉了？',
        '  · 是不是悬浮窗挡住了他要点的地方？',
        '**不要自动重建那块屏**，先问用户要不要继续。',
      );
    } else {
      lines.push(`⚠️ 用户事件：${e.type}（displayId=${e.displayId}）`);
    }
  }
  return lines.join('\n');
}

export async function userState() {
  const target = await adbTarget();
  const run = (cmd) => new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) => {
      execFile('adb', ['-s', target, 'shell', cmd], { timeout: 8000 }, (e, out) => {
        resolve(String(out || ''));
      });
    });
  });

  const [front, ime] = await Promise.all([
    run("dumpsys activity activities 2>/dev/null | grep -m1 topResumedActivity"),
    run("dumpsys input_method 2>/dev/null | grep -m1 mInputShown"),
  ]);

  // 前台包名
  let frontPkg = '';
  const m = front.match(/([a-zA-Z][\w.]*)\/[\w.]*/);
  if (m) frontPkg = m[1];

  const imeShown = /mInputShown=true/.test(ime);
  const dshFg = /dsh_app|ccch1mneyyy/.test(front);

  // 判据：DSH Go 在前台 或 输入法挂着 → 用户在用
  const busey = dshFg || imeShown;
  const reasons = [];
  if (dshFg) reasons.push('DSH Go 在前台（用户正在跟 AI 对话）');
  if (imeShown) reasons.push('输入法正在显示（用户可能在打字）');

  // **先查有没有「用户手动关了后台屏」这类事件**
  let evText = '';
  try {
    const evs = await pollUserEvents();
    evText = formatUserEvents(evs);
  } catch { /* ignore */ }

  const lines = [
    busey ? '🔴 用户正在用手机 —— 不要抢前台/抢键盘' : '🟢 用户没在用手机，可以操作',
    '',
    `前台 App：${frontPkg || '(查不到)'}`,
    `输入法：${imeShown ? '显示中' : '收起'}`,
  ];
  if (reasons.length) {
    lines.push('', '判据命中：', ...reasons.map((r) => `  · ${r}`));
    lines.push('', '如果要操作主屏（am start / mcp__phone__type / input text），建议改走：',
      '  · 虚拟屏（vdisplay_*）—— 不碰用户前台',
      '  · 浏览器 CDP（web_*）—— 不抢焦点',
      '  · 或等用户停下来');
  }
  return {
    text: (evText ? evText + '\n\n' : '') + lines.join('\n'),
    busy: busey, frontPkg, imeShown,
    userEvents: userEventsWarned,
  };
}

/**
 * **操作前提醒 AI 做风控评估。**
 *
 * 用户 2026-11-24 的原始需求：「风控等级和操作方式应该由这个插件**提醒 AI** 给出
 * 这些信息然后才开始操作」。
 *
 * 所以这里不判断、不填值，只做一件事：**如果这个包还没评估过，就在返回文本里提示**。
 * AI 看到提示后可以调 `vdisplay_risk` 补上，也可以明确说「不用评估」继续。
 *
 * @param {string} pkg
 * @returns {string} 要追加到结果里的话；不需要提醒时返回空串
 */
function riskReminder(pkg) {
  try {
    const cur = vd.getRiskAssessment ? vd.getRiskAssessment() : null;
    if (cur && cur.pkg === pkg) return '';   // 这个包评估过了
    return [
      '',
      '⚠️ 这个 App 还没做风控评估。',
      `   建议先调 vdisplay_risk { pkg: "${pkg}", level: "L0..L5 或 ?", mode: "操作方式", reason: "依据" }`,
      '   依据可以来自：上网查 / 按 App 类型推理 / 小规模试一次（有风险，自己权衡）。',
      '   判断不了就传 level:"?"，浮窗会显示「未评估」。',
    ].join('\n');
  } catch { return ''; }
}

/**
 * **AI 告诉插件「这个 App 该按什么等级、什么方式操作」。**
 *
 * 用户 2026-11-24 定的信息流：判断由 AI 做，插件只负责提醒和显示。
 * AI 可以上网搜、按可能性推理、或者做小规模测试（有风险要自己权衡），
 * 得出结论后调这个工具，浮窗就会显示 AI 的判断。
 *
 * @param {{pkg?:string, level?:string, mode?:string, reason?:string}} args
 */
export async function riskSet(args = {}) {
  const pkg = String(args.pkg || '').trim();
  /* **包名要校验格式。**
   * 2026-11-26 审查抓到：vdisplay_launch/checkApp 都有 /^[a-z][\w.]*$/i 校验，
   * 唯独这里没有 —— 包名写错也「设置成功」，然后浮窗永远「未评估」。 */
  if (!/^[a-zA-Z][\w.]*$/.test(pkg)) {
    return { text: '包名不合法：' + JSON.stringify(pkg) + '。应该是 com.tencent.mm 这种格式（字母开头，只含字母数字点下划线）。' };
  }
  /* ═══ 第二阶段 C：AI 自报的等级低于参照值时，「依据」变必填 ═══════════
   *
   * 问题：等级完全由 AI 自己给，它随手定个 L0 就把后面所有约束全绕过了
   * （零等待、零散布、L3 警告、L4 阻断统统不生效）。
   * `assets/risk.json` 里有一张人工整理的参照表，是唯一不受 AI 影响的锚点。
   *
   * 做法：AI 给的等级**低于**参照值、又没写 reason → 不写入，让它补一句依据。
   *
   * **为什么只是「补 reason」而不是直接拒绝或强制抬高档位**：
   *   · 参照表本身会过时（比如某 App 关掉了风控），强制抬高会误伤；
   *   · 直接拒绝会让 AI 反复重试，而重试在目标站点上本身就是风控特征；
   *   · 要一句依据，成本最低，又能把「随手定 L0」挡在外面 —— 它得先说出为什么。
   *
   * **只在「低于」时要求**：AI 定得比参照值高（更保守）不需要解释，
   * 那本来就是安全方向的偏差。
   *
   * 读表失败、包里没有记录、或参照值不是 0..5 的数字 → 一律跳过校验，
   * 不让一个坏掉的 risk.json 把整个工具卡死。
   */
  let refLevel = null;
  try {
    const ref = await riskCheck(pkg);
    if (ref && typeof ref.level === 'number' && Number.isFinite(ref.level)) refLevel = ref.level;
  } catch { refLevel = null; }
  /** 'L3' / '3' / 'l3' → 3；认不出返回 null */
  const lvNum = (v) => {
    const m = String(v == null ? '' : v).trim().toUpperCase().match(/^L?([0-5])$/);
    return m ? Number(m[1]) : null;
  };
  const newLevel = lvNum(args.level);
  const hasReason = String(args.reason || '').trim().length > 0;
  if (newLevel != null && refLevel != null && newLevel < refLevel && !hasReason) {
    return {
      text: `⚠️ 你定的 L${newLevel} 低于参照值 L${refLevel}（assets/risk.json）。\n`
        + `要继续请再调一次并传 reason，说明你的依据（比如「查过它没有实名/支付机制」）。\n`
        + `注意：等级一低，L3 的写操作提醒和 L4 的硬阻断就都不会生效。`,
      needReason: true,
      refLevel,
      newLevel,
    };
  }
  const r = vd.setRiskAssessment({
    pkg,
    level: args.level,
    mode: args.mode,
    reason: args.reason,
  });
  if (!r.ok) return { text: `设置失败：${r.hint}` };
  const LEVELS = {
    'L0': '无风控 —— 随便操作',
    'L1': '轻微 —— 控制频率',
    'L2': '中等 —— 操作拟人化',
    'L3': '严格 —— 只读；写操作会被直接拦下（不是问一句就放行）',
    'L4': '禁止 —— 抢购/游戏等高危，只能交给人',
    'L5': '硬边界 —— 技术上做不到',
    '?': '判断不了 —— 按最保守的方式做，或者先问用户',
  };
  const lines = [
    `已记录 ${pkg} 的风控评估：${r.level}（${LEVELS[r.level] || '未知等级'}）`,
  ];
  if (args.mode) lines.push(`操作方式：${args.mode}`);
  if (args.reason) lines.push(`依据：${args.reason}`);
  /* 第二阶段 C：定得比参照值低时，记下来提醒一句（不拒绝，见上面的长注释）。 */
  if (newLevel != null && refLevel != null && newLevel < refLevel) {
    lines.push('');
    lines.push(`⚠️ 你定的 L${newLevel} 低于参照值 L${refLevel}。你给的依据已记录；`
      + '如果事后发现这个判断错了，请重新调本工具改回高档位。');
  }
  lines.push('');
  lines.push('浮窗会显示这个等级。改主意了再调一次覆盖即可。');
  /* **立刻同步到浮窗，不等 20 秒的 tick。**
   * 2026-11-26：设完等级后 opmode 还是 `?`，要等 daemon 的下一次
   * syncRiskLevel（每 2 个 tick = 20 秒）才更新。用户体感是「设了没反应」。 */
  try { await vd.syncRiskLevel(); } catch { /* 同步失败不影响记录 */ }
  return { text: lines.join('\n') };
}

/** 查某个包的风控等级（读 docs/risk.json）。 */
export async function riskCheck(pkg) {
  /* **同时接受字符串和 {pkg} 对象。**
   *
   * 2026-11-23 对抗审查抓到：插件路径传的是 `a?.pkg`（字符串），
   * 但 daemon/MCP 的 runTool 把整个 args 对象传进来 —— 于是 name 变成
   * "[object Object]"，任何 App 都查成「未知」，风控闸门等于失效。
   */
  const raw = (pkg && typeof pkg === 'object') ? (pkg.pkg ?? pkg.name ?? '') : pkg;
  const name = String(raw || '').trim();
  if (!name) return { text: '要给包名，比如 com.tencent.mm' };
  let data = null;
  try {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../assets/risk.json', '../docs/risk.json', '../../docs/risk.json']) {
      try {
        const raw = await readFile(join(here, rel), 'utf8');
        data = JSON.parse(raw);
        break;
      } catch { /* 试下一个 */ }
    }
  } catch { /* ignore */ }
  if (!data) return { text: '读不到 docs/risk.json（插件没带这个文件？）' };

  const apps = data.apps || data;
  const info = apps[name];
  if (!info) {
    return {
      text: `未知 App（${name}）→ 按默认 L${data.rules?.unknown_level ?? 3} 处理：先只读观察，写操作前问用户。`,
      level: data.rules?.unknown_level ?? 3,
      name: '',
    };
  }
  const LEVELS = {
    0: 'L0 无风控 —— 随便操作',
    1: 'L1 轻微 —— 控制频率即可',
    2: 'L2 中等 —— 操作要拟人化',
    3: 'L3 严格 —— 只读，写操作必须问用户',
    4: 'L4 禁止 —— 抢购/游戏等高危，只能交给人',
    5: 'L5 硬边界 —— 技术上也做不到',
  };
  const lines = [
    `${info.name || name}：${LEVELS[info.level] || ('L' + info.level)}`,
    `包名：${name}`,
  ];
  if (info.readOnly) lines.push('⚠️ 标记为只读：不要点任何会改变状态的东西');
  if (Array.isArray(info.forbid) && info.forbid.length) {
    lines.push(`⚠️ 禁止动作：${info.forbid.join('、')}`);
  }
  return { text: lines.join('\n'), level: info.level, name: info.name || name, forbid: info.forbid || [] };
}

export async function apps() {
  const r = await vd.adb(['shell', 'pm list packages -3 2>/dev/null']);
  if (!r.ok) return { text: `列应用失败：${r.err || 'adb 不可用'}` };
  const pkgs = String(r.out || '')
    .split('\n')
    .map((l) => l.trim().replace(/^package:/, ''))
    .filter(Boolean)
    .sort();
  if (!pkgs.length) return { text: '没读到第三方 App。确认 adb 连着、且设备不是空的。' };
  return {
    text: `第三方 App 共 ${pkgs.length} 个（用包名调 vdisplay_launch）：\n`
      + pkgs.map((p) => `  ${p}`).join('\n'),
  };
}

/* ===== 多屏池 ===== */

export async function poolInfo() {
  const pool = await import('./pool.js');
  const info = pool.info();
  if (!info.count) {
    return { text: '池里还没有屏。用 screen_new 建一块。' };
  }
  const lines = [`共 ${info.count} 块屏，活动屏：${info.active || '(无)'}`, ''];
  for (const s of info.screens) {
    const mark = s.screenId === info.active ? ' ← 活动' : '';
    lines.push(`  ${s.screenId}  displayId=${s.displayId}  dpi=${s.dpi}${mark}`);
  }
  lines.push('');
  lines.push('所有 vdisplay_* 操作都作用在活动屏上。切换用 screen_use。');
  return { text: lines.join('\n') };
}

export async function newScreen(args) {
  const pool = await import('./pool.js');
  const r = await pool.create({
    orientation: args?.orientation,
    hwc: args?.hwc,
  });
  if (!r.ok) return { text: `建屏失败：${r.hint}` };

  const lines = [
    `新屏已建好：${r.screenId}（displayId=${r.displayId}，dpi=${r.dpi}）`,
    `它现在是活动屏。注意：vdisplay_* 那一套作用于「活动屏」，`,
    `所以建完立刻调 vdisplay_launch 确实会投到它上面 —— 但混用两套 API 容易搞混，`,
    `单屏场景直接 vdisplay_start 更简单。`,
  ];

  // **屏幕池的屏也要有自己的推流和悬浮窗。**
  // 用户的要求：「开多少个就带多少个悬浮窗起来」。
  // 原来 newScreen 完全不启动推流 → 池里的屏用户看不见（只有 vdisplay_start 才有窗口）。
  // overlay:false 可以显式关掉（用户说「喊 ai 不启动悬浮窗」）。
  if (args?.overlay !== false) {
    try {
      const r2 = await streamStart({ displayId: r.displayId, sfId: r.sfId, overlay: true });
      const t = String(r2?.text || '');
      if (/悬浮窗已浮起/.test(t)) lines.push('✅ 这块屏的悬浮窗已浮起（多屏会按级联位置错开）');
      else lines.push('⚠️ 推流：' + t.split('\n').slice(0, 2).join(' '));
    } catch (e) {
      lines.push('⚠️ 自动推流失败：' + String(e?.message || e).slice(0, 60));
    }
  } else {
    lines.push('（按你的要求没有起悬浮窗；要看画面用 vdisplay_stream）');
  }
  lines.push(`想切回别的屏用 screen_use。`);
  return { text: lines.join('\n') };
}

export async function useScreen(args) {
  const pool = await import('./pool.js');
  /* 传对象，带上 clientId —— 否则 pool 记不住「谁绑定了哪块屏」 */
  const r = pool.use({
    screenId: String(args?.screenId || ''),
    __clientId: args?.__clientId,
  });
  if (!r.ok) return { text: r.hint };
  return { text: `已切到 ${args.screenId}（displayId=${r.displayId}）。之后的操作都作用在这块屏上。` };
}

export async function closeScreen(args) {
  const pool = await import('./pool.js');
  const id = String(args?.screenId || '');
  const r = await pool.destroy(id, { forceStopApps: args?.forceStopApps === true });
  if (!r.ok) return { text: r.hint };
  return { text: `已销毁 ${id}。池里还剩 ${r.remaining} 块。` };
}

export async function checkApp(args) {
  const pkg = String(args?.pkg || '').trim();
  if (!/^[a-z][\w.]*$/i.test(pkg)) return { text: 'pkg 看起来不是合法包名。用 vdisplay_apps 查。' };
  const occ = await import('./occupancy.js');
  const pool = await import('./pool.js');
  // 把池里的屏 id 传给检测器，它才能区分「我们的屏」和「外来屏」
  const info = pool.info();
  const ourScreens = new Map(info.screens.map((s) => [Number(s.displayId), s.screenId]));
  const r = await occ.checkApp(pkg, { ourScreens });
  return { text: occ.describe(r) };
}

/* ===== 租约 ===== */

export async function claimApp(args) {
  const lease = await import('./lease.js');
  const pkg = String(args?.pkg || '').trim();
  if (!/^[a-z][\w.]*$/i.test(pkg)) return { text: 'pkg 看起来不是合法包名。用 vdisplay_apps 查。' };
  const pool = await import('./pool.js');
  const info = pool.info();
  if (!info.active) return { text: '还没有活动屏。先 screen_new 建一块。' };

  const r = await lease.claim({
    pkg,
    screenId: info.active,
    owner: String(args?.owner || 'this-session'),
    mode: args?.mode,
    priority: args?.priority,
    preemptible: args?.preemptible,
    nonPreemptibleReason: args?.nonPreemptibleReason,
    onConflict: args?.onConflict || 'fail',
    ttlMs: args?.ttlSec ? Number(args.ttlSec) * 1000 : undefined,
  });

  if (r.ok) {
    const l = r.lease;
    const lines = [`已占用「${l.pkg}」→ ${l.screenId}（${l.leaseId}，还剩 ${l.remainingSec} 秒）`];
    if (!l.preemptible) lines.push(`  标记为不可抢${l.nonPreemptibleReason ? `：${l.nonPreemptibleReason}` : ''}`);
    if (r.preempted) lines.push(`  接管自 ${r.preempted.owner}`);
    if (r.note) lines.push(`  ${r.note}`);
    return { text: lines.join('\n') };
  }
  return {
    text: `${r.hint}\n${r.holder ? `原持有者：${r.holder.owner}（${r.holder.screenId}，还剩 ${r.holder.remainingSec} 秒）` : ''}`
      + (r.next?.action ? `\n建议：${r.next.action}` : ''),
  };
}

export async function releaseApp(args) {
  const lease = await import('./lease.js');
  const id = args?.leaseId ? String(args.leaseId) : '';
  if (id) {
    const r = lease.release(id);
    return { text: r.ok ? `已释放 ${id}` : (r.hint || '释放失败') };
  }
  const r = lease.releaseAll(String(args?.owner || 'this-session'));
  return { text: r.released.length ? `已释放 ${r.released.length} 个租约：${r.released.join(', ')}` : '当前会话没有持有租约。' };
}

export async function leases() {
  const lease = await import('./lease.js');
  return { text: lease.describeList() };
}

/* ============================================================
 * 感知层工具（2026-11-16 新增）
 *
 * 这些能力在 vd.js / video.js 里已经做好并真机验证过，但一直只是模块导出，
 * 工具层没暴露 —— 等于 AI 用不到。这里补齐。
 * ============================================================ */

/**
 * 起/停视频流的常驻解码器，或只看状态。
 *
 * 为什么要单独一个工具：常驻解码器不启动的话，`vdisplay_live_shot` 只能走
 * 按需解码（244ms）；启动之后读帧是内存拷贝（<1ms）。
 */
async function _liveImpl(args) {
  const action = String(args?.action || 'status');
  if (action === 'start') {
    const r = await vd.startLive({ quality: Number(args?.quality) || 5 });
    const s = await vd.videoStats();
    return {
      // **必须给 text**：out() 的 schema 里 text 是 required 且 additionalProperties:false，
      // 少这个字段模型拿到的是空结果（审计发现的 P0）。
      text: r.ok
        ? `解码器 ${s.decoder ? '已启动' : '未启动'}；流 ${s.width}x${s.height}，${s.frames} 帧，实测 ${s.fps || 0} fps。`
        : `解码器操作失败：${r.hint || '未知'}`,
      ok: Boolean(r.ok),
      hint: r.hint,
      decoder: s.decoder,
      stream: { width: s.width, height: s.height, frames: s.frames, fps: s.fps },
      note: r.ok
        ? '常驻解码器已启动。画面静止时 scrcpy 不发帧，读不到画面是正常的。'
        : undefined,
    };
  }
  if (action === 'stop') {
    const r = await vd.stopLive();
    // **必须给 text**：out() 的 schema 里 text 是 required，
    // 少了模型拿到空结果（同文件其他分支都写了，这两处漏了 —— 审查 S13）。
    return { text: `常驻解码器已停止${r?.hint ? '：' + r.hint : '。'}`, ok: true, ...r };
  }
  const s = await vd.videoStats();
  const ready = Boolean(s.headerDone && !s.headerError);
  return {
    text: ready
      ? `解码器 ${s.decoder ? '在跑' : '未启动'}；流 ${s.width}x${s.height}，${s.frames} 帧，${s.fps || 0} fps；`
        + `${s.hasKeyframe ? '已收到关键帧' : '还没关键帧（画面静止时不发帧，正常）'}。`
      : '视频流还没接上（先 vdisplay_start 建屏）。',
    ok: ready,
    width: s.width,
    height: s.height,
    frames: s.frames,
    fps: s.fps,
    hasKeyframe: s.hasKeyframe,
    badSizes: s.badSizes,
    decoder: s.decoder,
    hint: s.headerDone ? undefined : '视频流还没接上（先 vdisplay_start 建屏）',
  };
}

/** **外层包装：保证返回 JSON 合法**（2026-12-01 加）。 */
export async function live(args) {
  return _cleanJson(await _liveImpl(args));
}

/* **上一次操作的记录**（2026-12-01 加）。
 *
 * 用途：`vdisplay_burst` 默认继承这里的信息，
 * 这样 AI 点完直接调 burst，图上就自动带轨迹和标签，不用重复传参。
 */

/* **清掉返回对象里的 undefined**（2026-12-01 加）。
 *
 * 背景：子代理实测 vdisplay_live 报
 * `value is not lossless JSON` —— DSH 插件层要求返回的每个字段
 * 都能无损转成 JSON，而 `undefined` 不行（会变成 null 或直接丢）。
 *
 * 这个 helper 递归清掉 undefined，让返回值一定合法。
 */
function _cleanJson(o) {
  if (o === undefined) return null;
  if (o === null || typeof o !== 'object') {
    if (typeof o === 'number' && !Number.isFinite(o)) return null;
    return o;
  }
  if (Array.isArray(o)) return o.map(_cleanJson);
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    out[k] = _cleanJson(v);
  }
  return out;
}


/* then.until 的合法值（和 vdisplay_wait_for 的 until 一致） */
const THEN_UNTIL = [
  'text_appears', 'text_gone', 'fingerprint_changes',
  'fingerprint_is', 'stable', 'diff_gt', 'color_present',
];
let _lastAction = null;
let _lastActionAt = 0;
let _lastActionAtMs = 0;
/* 上次截图的**图片**尺寸（不是屏幕尺寸）。
 * 用来判断调用方给的 x/y 是不是从图上量的像素 —— 见 input() 里的提醒。 */
let _lastShotImgW = 0;
let _lastShotImgH = 0;


/**
 * 从视频流里取一张**最新帧**（比 vdisplay_shot 快得多）。
 *
 * 前提：必须先 `vdisplay_live action=start`，而且**画面要动** ——
 * scrcpy 只在内容变化时发帧，静止的屏一个包都不发。
 */
/**
 * **抓「操作前后」的帧序列，拼成一张带标注的图**（2026-12-01 加）。
 *
 * 用户需求：AI 每做一步都要「看一眼画面」才知道点对没点对。
 * 普通截图只有「现在」；这个能拿到「刚才到现在」的过程。
 *
 * 比连续截图快 5 倍：一条 ffmpeg 命令解码 9 帧（350ms vs 2.2 秒）。
 */
/**
 * 拼图不可用时**自动降级为单张截图**，而不是让模型自己再发一次请求。
 *
 * 用户明确要求这条链全自动（2026-12-05）：
 * 拼图 → 备用拼图 → 截图，不该由模型去选。
 */
async function burstFallbackShot(reason, args) {
  try {
    const s = await shot({
      width: Number(args?.width) || 418,
      ...(args?.region ? { region: args.region } : {}),
    });
    const txt = String(s?.text || '');
    /* 截图也可能失败（例如 adb 掉线）。别把失败包成 ok:true 骗调用方。 */
    if (!s?.path || !txt || txt.startsWith('截图失败')) {
      return { text: `9 格拼图不可用（${reason}），单张截图也失败：${txt.slice(0, 120)}`, ok: false, fallback: 'vdisplay_shot' };
    }
    const pinnedNote = args?.pinned === true
      ? '\n（已降级为单张截图，未写入拼图元数据，pinned 未生效）'
      : '';
    return {
      text: `（9 格拼图不可用：${reason}；已自动降级为单张截图，这是静止的单帧，没有操作前后对比）${pinnedNote}\n` + txt,
      ok: true,
      path: s?.path,
      fallback: 'vdisplay_shot',
      degraded: true,
    };
  } catch (e) {
    return { text: `拼图不可用（${reason}），单张截图也失败：${String(e?.message || e).slice(0, 90)}`, ok: false };
  }
}

export async function burstCapture(args) {
  /* **`o` 必须在这里定义**（2026-12-03 修，实测抓到的真 bug）。
   *
   * 原来 `const o = args || {}` 写在函数第 57 行，
   * 而第 24 行的 DisplayHost 取流分支已经在用 `o.settleMs` ——
   * 这是 TDZ（暂时性死区）：访问未初始化的 const 会抛 ReferenceError，
   * 被外层 try/catch 静默吞掉，于是**每次都静默降级到 scrcpy 老路径**。
   *
   * 表现：isRawH265=false、st 是 videoReader 对象、
   * 帧号体系对不上、burst 只出 1-5 格且全是 BEFORE。
   * 排查花了两轮——因为没有任何报错。
   */
  const o = args || {};
  try {
    const videoMod = await import('./video.js');
    /* **优先用 DisplayHost 的 H.265 流**（2026-12-02 加，2026-12-23 延后 startLive）。
     *
     * 新架构下屏是 DisplayHost 建的，它的编码器一直在跑，
     * 直接取 /stream.h265 比走 scrcpy 的 videoReader 更直接，
     * 而且不依赖 scrcpy 进程——没必要在走 H.265 前白起一次 H.264 解码器。
     *
     * 降级：DisplayHost 不可用或取流失败时，再启动 H.264 live 解码器回退。
     */
    let st = null;
    let _srcKind = 'h264';
    let _curDisplay = Number(vd.getActive?.()?.displayId) || 0;
    let _focusInfo = vd.getFocusInfo ? vd.getFocusInfo() : { pkg: '', activity: '' };
    try {
      const dh = await import('./disphost.js');
      const running = await dh.isRunning();
      if (running) {
        /* **等一小会儿再取流，让「点击后」有帧**（2026-12-03 修，实测）。
         *
         * 踩的坑：点完立刻取流，窗口末尾就是点击那一刻，
         * 于是 9 格里全是 BEFORE/NOW，一个 AFTER 都没有 ——
         * 用户想看「点了以后发生了什么」，恰恰看不到。
         *
         * 现在：先等 700ms（约 2-6 帧），让点击后的画面进入缓冲。
         * 代价 0.7 秒，换来完整的「前/中/后」三段。
         */
        /* 自动连拍时 input 已经做过帧驱动等待（且画面已变化），这里只补一小段让 post 帧进缓冲；
         * 单独 vdisplay_burst 仍保留 700ms 安全默认。 */
        const _waitMs = Number(o.settleMs) || (o.__alreadySettled === true ? 220 : 700);
        if (_waitMs > 0) await new Promise((r2) => setTimeout(r2, _waitMs));
        /* **必须把当前屏号传下去**（2026-12-09）：不传时宿主会拒绝，
         * 传错时返回 409 —— 这是防止把用户主屏当虚拟屏返回给 AI 的关键。
         * 顺带复用这次 status 的 focusedApp 写元数据，不再额外跑 adb。 */
        /* 调用方（tools.input）已经把这轮 displayId/焦点传进来时不再额外跑 status；
         * 单独 vdisplay_burst 仍实时查一次。 */
        if (o.__focusInfo && typeof o.__focusInfo === 'object') {
          if (o.__displayId != null) _curDisplay = Number(o.__displayId) || _curDisplay;
          if (o.__focusInfo.pkg) _focusInfo = { pkg: o.__focusInfo.pkg, activity: o.__focusInfo.activity || '' };
        } else {
          const _stVd = await vd.status().catch(() => null);
          _curDisplay = Number(_stVd?.displayId) || _curDisplay;
          if (_stVd?.focusedApp && vd.parseFocusInfo) {
            const _fi = vd.parseFocusInfo(_stVd.focusedApp);
            if (_fi.pkg) _focusInfo = _fi;
          }
        }
        const r = await dh.streamH265(4000, null, _curDisplay);   // 取最近 4 秒
        if (r.ok && r.buf && r.buf.length > 100) {
          st = r.buf;
          _srcKind = 'h265';
          /* **取流时刻要重新记**：等了 700ms，capturedAtMs 要跟着往后推，
           * 否则 anchor 算出来还是偏后。 */
          o._capturedAtMs = Date.now();
        }
      }
    } catch (e) {
      console.error('[burst-DH] 取流失败: ' + String(e?.message || e).slice(0, 150));
    }
    console.error('[burst-DH] st=' + (st ? ('Buffer(' + st.length + ')') : 'null')
      + ' srcKind=' + _srcKind);

    if (!st) {
      const live = await vd.startLive({ quality: Number(args?.quality) || 5 });
      if (!live || live.ok === false) {
        return await burstFallbackShot('视频解码器起不来：' + String(live?.hint || '未知原因'), args);
      }
      st = vd.videoReader();
      _srcKind = 'h264';
    }
    if (!st) {
      return await burstFallbackShot('视频流还没接上', args);
    }

    const cols = Number(o.cols) || 3;
    const rows = Number(o.rows) || 3;
    /* 默认竖屏 198（用户反馈 138 太糊，500 token 预算下最合适）；
     * 横屏 cellHeight 只有竖屏的一半不到，改用 320 让标注和文字读得清。 */
    const _aw = Number(vd.getActive?.()?.width) || 0;
    const _ah = Number(vd.getActive?.()?.height) || 0;
    const _landscape = _aw > 0 && _ah > 0 && _aw > _ah;
    const cellWidth = Number(o.cellWidth) || Number(o.width) || (_landscape ? 320 : 198);

    /* 动作信息：要么调用方显式给，要么从上一次 input 自动继承 */
    let action = o.action || null;
    if (!action && _lastAction) action = _lastAction;
    const atFrame = o.atFrame !== undefined ? Number(o.atFrame) : (_lastActionAt || 0);

    /* **取流结束时刻**：burst 取的是「最近 N 毫秒」，所以结束时刻≈现在。
     * 传给 burstJpeg 用来把 atMs 换算成窗口内的帧号。
     */
    const _capturedAtMs = o._capturedAtMs || Date.now();
    const r = await videoMod.burstJpeg(st, {
      cols, rows, cellWidth, action, atFrame,
      atMs: o.atMs !== undefined ? Number(o.atMs) : (_lastActionAtMs || 0),
      capturedAtMs: _capturedAtMs,
      /* H.265 裸流没有尺寸元数据，要显式告诉它 */
      /* **用当前屏尺寸，不要写死 720x1592**（2026-12-04 审查）。
       * 注意 `st` 在 H.265 分支里是 Buffer，没有 width/height 属性，
       * 必须从活动上下文拿真实尺寸（上一版写成 st.width，等于没改）。 */
      width: _srcKind === 'h265' ? (Number(vd.getActive()?.width) || 720) : undefined,
      height: _srcKind === 'h265' ? (Number(vd.getActive()?.height) || 1592) : undefined,
      displayId: _curDisplay,
      pkg: _focusInfo.pkg || '',
      activity: _focusInfo.activity || '',
      label: o.label != null ? String(o.label) : (action?.label || ''),
      sourceKind: _srcKind,
      pinned: o.pinned === true,
      ...(o.out ? { out: String(o.out) } : {}),
    });
    if (!r.ok) {
      return await burstFallbackShot(`抓帧失败：${r.hint || '未知'}`, args);
    }

    const ms = Math.round(r.spanMs || 0);
    const lines = [
      `帧序列：${r.path}`,
      `${r.cols}×${r.rows} = ${r.cells} 格，每格 ${r.cellW}×${r.cellH}，画布 ${r.canvasW}×${r.canvasH}`,
      `覆盖最近约 ${(ms / 1000).toFixed(1)} 秒（${r.frames} 个包，${Math.round(r.fps)} fps）`,
      '',
      '**怎么读这张图**：',
      '· 每格下方标签左侧 = 相对「操作时刻」的有符号毫秒数（负数是操作前，正数是操作后）',
      '· 每格下方标签右侧 = 阶段（BEFORE=点击前 / NOW=点击中 / AFTER=点击后）',
      '· 格子边框颜色也区分阶段：蓝=前 黄=中 绿=后',
      '· 红色十字 = 点了哪里；青色→红色虚线 = 滑动轨迹',
      '· 标签均独立在画面下方，不遮挡 App 内容',
      '',
      '用 read_image 打开看。默认竖屏 cellWidth=198、横屏=320（约 500 token 上下）；要更清楚可传 210（竖屏），更省可传 168。',
    ];
    if (!action) {
      lines.push('', '（这次没有动作信息，所以图上没有轨迹标记。'
        + '先调 vdisplay_input，再调这个，会自动带上。）');
    }
    return {
      text: lines.join('\n'),
      ok: true,
      path: r.path,
      ...(r.metaPath ? { metaPath: r.metaPath } : {}),
      ...(Array.isArray(r.cellOffsetsMs) ? { cellOffsetsMs: r.cellOffsetsMs } : {}),
      cells: r.cells,
      canvasW: r.canvasW,
      canvasH: r.canvasH,
      spanMs: ms,
      fps: Math.round(r.fps),
      /* 真实不同的帧数：远小于格子数说明画面几乎是静止的，
       * 模型据此不必逐格细看（2026-12-06）。 */
      uniqueFrames: r.uniqueFrames,
    };
  } catch (e) {
    return { text: '抓帧出错：' + String(e?.message || e).slice(0, 150), ok: false };
  }
}


/** **接管一块别的 AI 用过的屏**（2026-12-01 加）。 */
export async function screenClaim(args) {
  const pool = await import('./pool.js');
  const r = pool.claim({
    screenId: String(args?.screenId || '').trim(),
    force: args?.force === true,
    __clientId: args?.__clientId,
  });
  if (r.ok) {
    return {
      text: r.hint || `已接管 ${r.screenId}`,
      ok: true,
      screenId: r.screenId,
      displayId: r.displayId,
      prevOwner: r.prevOwner,
      idleSec: r.idleSec,
    };
  }
  return {
    text: r.hint || '接管失败',
    ok: false,
    state: r.state,
    idleSec: r.idleSec,
    owner: r.owner,
  };
}

/** **主动释放一块屏**（2026-12-01 加）。 */
export async function screenRelease(args) {
  const pool = await import('./pool.js');
  const r = pool.release({
    screenId: String(args?.screenId || '').trim(),
    __clientId: args?.__clientId,
  });
  return {
    text: r.hint || '已释放',
    ok: r.ok === true,
    screenId: r.screenId,
    prevOwner: r.prevOwner,
  };
}


export async function liveShot(args) {
  const r = await vd.liveShot({
    dir: (args?.dir ? String(args.dir) : undefined),
    width: Number(args?.width) || 0,
  });
  if (!r.ok) {
    return {
      // **text 必填**，失败分支也要给
      text: `取帧失败：${r.hint || '未知'}。改用 vdisplay_shot（走 screencap，静止屏也能截）。`,
      ok: false,
      hint: r.hint,
      fallback: '用 vdisplay_shot（走 screencap，静止屏也能截）',
    };
  }
  return _cleanJson({
    // **text 必填**（out() 的 schema 要求），少了模型拿到空结果
    text: `从流里取到一帧：${r.path || '(无路径)'}（${r.bytes || 0} 字节）`,
    ok: true,
    path: r.path,
    width: r.width,
    height: r.height,
    source: r.source,
    frameAgeMs: r.frameAgeMs,
    fps: r.fps,
    displayId: r.displayId,
  });
}

/**
 * 等画面稳定下来再返回（替代固定 sleep）。
 *
 * 实测：滑动后 121-182ms 就稳了，比固定 `sleep(500)` 快 300ms 左右，
 * 而且截图不会撞上转场中间态。
 */
export async function waitStable(args) {
  const r = await vd.waitStable({
    stableMs: Number(args?.stableMs) || 120,
    maxWaitMs: Number(args?.maxWaitMs) || 2500,
    threshold: Number(args?.threshold) || 0.5,
  });
  return {
    // **text 必填**
    text: `画面${r.stable !== false ? '已稳定' : '未稳定'}，等了 ${r.waitedMs || 0} ms（尾部 MAD ${r.tailMad ?? '?'}）。`,
    ok: r.stable !== false,
    waitedMs: r.waitedMs,
    stable: r.stable,
    tailMad: r.tailMad,
    hint: r.hint,
  };
}

/**
 * 自动挑一块值得看的区域（局部放大）。
 *
 * 同样的 token 预算下，裁剪 1:1 比全屏缩放清晰 2 倍左右。
 * 返回的 `region` 可以直接传给 `vdisplay_shot`。
 */
export async function roi(args) {
  const r = await vd.pickRoi({
    // 544 而不是 420：地板价 169 覆盖到 544²，同价多 68% 面积
    outputWidth: Number(args?.outputWidth) || 544,
    minArea: Number(args?.minArea) || 0.04,
  });
  if (!r) {
    return {
      // **text 必填**，失败分支也要给
      text: '挑不出合适的区域（画面可能完全没有变化，也没有最近的点击位置）。直接 vdisplay_shot 全屏。',
      ok: false,
      hint: '挑不出合适的区域（画面可能完全没有变化，也没有最近的点击位置）。直接 vdisplay_shot 全屏。',
    };
  }
  return {
    // **text 必填**
    text: `推荐区域 region{ x:${r.x}, y:${r.y}, w:${r.w}, h:${r.h} }，来源 ${r.src || '?'}，占屏 ${((r.area || 0) * 100).toFixed(1)}%。`,
    ok: true,
    region: { x: r.x, y: r.y, w: r.w, h: r.h },
    src: r.src,
    area: r.area,
    hint: `把 region 传给 vdisplay_shot，同 token 下清晰约 2 倍`,
  };
}

/**
 * 黑屏探针：判断这块屏上的内容是不是抓不到（FLAG_SECURE）。
 *
 * A 正常 / B? 疑似受保护 / C 整屏黑 / A? 误报纠正
 */
export async function probeSecure(args) {
  const r = await vd.probeSecure({ dir: (args?.dir ? String(args.dir) : undefined) });
  if (!r.ok) return { text: `黑屏探针失败：${r.hint || '未知'}`, ok: false, hint: r.hint };
  return {
    // **text 必填**（out() 的 schema 要求），少了模型拿到空结果
    text: `黑屏探针结论：${r.verdict || '正常出画'}（置信度 ${r.confidence ?? '?'}）。${r.hint || ''}`,
    ok: true,
    verdict: r.verdict,
    confidence: r.confidence,
    why: r.why,
    upperMax: r.upMax,
    lowerMax: r.downMax,
    secureWindows: r.secureWins,
    path: r.path,
    hint: r.hint,
  };
}
