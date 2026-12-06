/**
 * video.js — 从 scrcpy 的视频 socket 实时解码画面。
 *
 * ## 为什么需要
 *
 * 之前所有截图都走 `screencap`：**每帧 133-153ms，实测最高 7fps**，而且每次都要一次
 * adb 往返。对快节奏内容（游戏、动画）等于看不见中间发生了什么。
 *
 * 但 `vd.js` 起 scrcpy-server 时本来就连了**两个** socket：video + control。
 * 控制通道用来注入触摸，而视频流的数据一直是 `s.on('data', () => {})` —— **直接扔掉**。
 *
 * 实测这个流里是真的 H.264：3.5 秒收到 916KB，解出 97 帧 720x1592，约 28fps。
 *
 * ## 协议（实测出来的，不是文档抄的）
 *
 * 连接建立后服务端先发固定头：
 *
 * ```
 * [0]        dummy 字节（scrcpy 在第一个连接上发的握手字节）
 * [1..64]    设备名，64 字节补零
 * [65..68]   编码格式 ascii，"h264"
 * [69..71]   session 包头：0x80 = bit63 置位，表示这是 session 包
 * [72]       低 1 位 = client_resized
 * [73..76]   宽（u32 BE）
 * [77..80]   高（u32 BE）
 * [81..]     视频包
 * ```
 *
 * 每个视频包：
 *
 * ```
 * [0..7]    u64 BE：高 3 位是 flag，低 61 位是 PTS（微秒）
 *              bit63 = session 包（尺寸变化/编码器重启时重发，本层已跳过）
 *              bit62 = config 包（SPS/PPS），这种包 PTS 是 0
 *              bit61 = 关键帧
 * [8..11]   载荷长度（u32 BE）
 * [12..]    H.264 载荷（Annex-B，自带 00 00 00 01 起始码）
 * ```
 *
 * **实测校验**：按这个结构解析，916,485 字节里切出 97 帧，offset 精确走到文件末尾（100%）。
 *
 * ## 用法
 *
 * ```js
 * import * as video from './video.js';
 * video.attach(socket);          // 把视频 socket 的数据喂进来
 * const jpg = video.latest();    // 拿最新一帧 JPEG（可能是 null，还没来帧）
 * ```
 *
 * ## 为什么不在插件里跑 ffmpeg 解码常驻
 *
 * 试过两条路：
 *   ① 每个包自己解 —— 不行，H.264 有帧间依赖，必须整条流喂解码器
 *   ② 常驻 ffmpeg 子进程，边收边解 —— 可行，但 CPU 常驻（720x1592 解码约 0.3 核）
 *
 * 现在是**按需解码**：只在你真的要一帧时，把手上缓冲的若干包丢给 ffmpeg 解一次。
 * 好处是闲时不耗 CPU；代价是每次要等解码（约 40-80ms，仍比 screencap 快一半）。
 */

const HEADER_MIN = 81;   // 固定头长度（dummy 1 + 名字 64 + codec 4 + 4 + 宽 4 + 高 4）

/** 一个视频流的解析状态。 */
function makeState() {
  return {
    buf: Buffer.alloc(0),        // 还没解析的原始字节
    headerDone: false,
    width: 0,
    height: 0,
    codec: '',
    /** 最近的包，按到达顺序。每项 {pts, key, cfg, data:Buffer} */
    packets: [],
    /** 配置包（SPS/PPS），解码前要先喂它 */
    config: null,
    frames: 0,                   // 收到的视频帧数（不含配置包）
    bytes: 0,
    firstPts: null,
    lastPts: null,
    attachedAt: 0,
  };
}

/*
 * 留多少包。
 *
 * **不能太小。** 关键帧间隔实测约 10 秒（25fps 就是 250 帧），第一版留 120 个包，
 * 关键帧很快被挤出去，之后所有解码都报「无输出」——因为没有 SPS/PPS 就解不了。
 * 留 400（约 16 秒）能保证绝大多数时候缓冲里至少有一个关键帧。
 *
 * 内存代价：每帧平均 9KB × 400 ≈ 3.6MB，可以接受。
 */
const PACKET_KEEP = 400;

function makeStateChecked() {
  const s = makeState();
  return s;
}

export function createReader() {
  return makeStateChecked();
}

/**
 * 把收到的字节推进解析器。
 * @param {object} st createReader() 的返回值
 * @param {Buffer} chunk
 */
export function push(st, chunk) {
  if (!st || !chunk || !chunk.length) return;
  st.bytes += chunk.length;
  st.buf = st.buf.length ? Buffer.concat([st.buf, chunk]) : chunk;

  // ① 先啃固定头
  if (!st.headerDone) {
    if (st.buf.length < HEADER_MIN) return;
    const b = st.buf;
    st.width = b.readUInt32BE(73);
    st.height = b.readUInt32BE(77);
    st.codec = b.toString('ascii', 65, 69).replace(/\0/g, '');
    st.headerDone = true;
    st.attachedAt = Date.now();
    st.buf = b.subarray(HEADER_MIN);
    // **宽高不对就直接判失败**：宁可报错也不要拿 0x0 去解码
    if (!(st.width > 0 && st.width < 8192 && st.height > 0 && st.height < 8192)) {
      st.headerError = `头部宽高不合理：${st.width}x${st.height}`;
    }
  }

  // ② 逐个包切
  while (st.buf.length >= 12) {
    const rawPts = st.buf.readBigUInt64BE(0);
    const size = st.buf.readUInt32BE(8);
    // 长度不合理就丢弃缓冲，等下一批（避免死循环）
    if (size > 8 * 1024 * 1024) {
      st.buf = Buffer.alloc(0);
      st.badSizes = (st.badSizes || 0) + 1;
      break;
    }
    if (st.buf.length < 12 + size) break;   // 还没收全

    /*
     * **标志位在 u64 的高 3 位，低 61 位才是 PTS（微秒）。**
     *   位 63 = session 包（这层已经跳过了，媒体包里不会出现）
     *   位 62 = config 包（SPS/PPS），PTS 被清零
     *   位 61 = 关键帧
     * 我第一版把 63 当 config、62 当 key，分类全错位 —— 碰巧因为包顺序没变还能解出画面，
     * 但那是运气，不是正确。
     */
    const cfg = (rawPts & (1n << 62n)) !== 0n;
    const key = (rawPts & (1n << 61n)) !== 0n;
    const pts = Number(rawPts & ((1n << 61n) - 1n));
    const data = st.buf.subarray(12, 12 + size);

    if (cfg) {
      // SPS/PPS：解码前必须先喂给解码器
      st.config = Buffer.from(data);
      // 常驻解码器在跑的话，参数集随时更新
      feedDecoder(st, st.config, true);
    } else {
      st.frames += 1;
      if (st.firstPts === null) st.firstPts = pts;
      st.lastPts = pts;
      // **同时记到达时刻。** scrcpy 的 PTS 高位被 flag 占了（位 63/62/61 都见过被置位），
      // 用 PTS 算帧率会得出几十万秒这种荒谬结果，所以帧率按墙钟算。
      const pkt = { pts, key, at: Date.now(), data: Buffer.from(data) };
      st.packets.push(pkt);
      if (st.packets.length > PACKET_KEEP) st.packets.shift();
      // 喂常驻解码器（没起就不做事）
      feedDecoder(st, pkt, false);
    }
    st.buf = st.buf.subarray(12 + size);
  }
}

/**
 * 视频流当前的实测帧率。
 *
 * **按墙钟算，不按 PTS。** 实测 scrcpy 的 PTS 高位被 flag 占用（0x4000...
 * 是关键帧、0x2000... 也出现过），拿它当微秒数会算出几十万秒的跨度。
 *
 * 取最近 N 帧的到达时间窗口来算，这样「刚连上时」和「画面静止时」都不会给出虚高值。
 */
export function fps(st) {
  if (!st || st.packets.length < 2) return 0;
  const pk = st.packets;
  const win = pk.slice(-30);          // 最近 30 帧足以反映当前节奏
  const dur = (win[win.length - 1].at - win[0].at) / 1000;
  if (dur <= 0) return 0;
  return Math.round(((win.length - 1) / dur) * 10) / 10;
}

/**
 * 把缓冲的包拼成一条 H.264 Annex-B 流。
 *
 * 注意顺序：**配置包必须在最前面**，否则解码器拿不到 SPS/PPS 会解不出画面。
 */
/**
 * **把 H.265 裸流写成 ffmpeg 能直接读的 Buffer**（2026-12-02 加）。
 *
 * 和 h264() 的区别：
 *   · h264 从 `st.packets` 拼（scrcpy 的 H.264 解析器产出）
 *   · h265 直接吃 DisplayHost 的 `/stream.h265` 原始字节
 *
 * DisplayHost 已经在设备端把 VPS/SPS/PPS 拼在流最前面了
 * （见 Encoder.paramHeader()），所以这里**不需要再做参数集处理**，
 * 直接返回原始 buffer 即可。
 *
 * @param {Buffer} raw  DisplayHost /stream.h265 的原始响应
 * @returns {Buffer|null}
 */
export function h265(raw) {
  if (!raw || raw.length < 100) return null;
  return raw;
}

export function h264(st, { maxPackets = 0 } = {}) {
  if (!st) return null;

  /*
   * **必须从一个关键帧开始切，不能随便取最后 N 个包。**
   *
   * 第一版取 `slice(-N)`，结果 ffmpeg 报 `non-existing PPS 0 referenced` ——
   * 关键帧里带着 SPS/PPS，把开头丢掉之后解码器就没有参数集了，一帧都解不出。
   *
   * 做法：从后往前找最近的关键帧，从它开始切到结尾。缓冲里没有关键帧时，
   * 就从头取（缓冲本身是从关键帧起步的）。
   */
  let start = 0;
  for (let i = st.packets.length - 1; i >= 0; i -= 1) {
    if (st.packets[i].key) { start = i; break; }
  }
  // **从关键帧到末尾整段取，不能再 slice(-N) 裁一遍。**
  // 裁掉开头就等于又丢了 SPS/PPS。H.264 的 P 帧不能跳过，所以 GOP 有多长就取多长。
  const pk = st.packets.slice(start);

  const parts = [];
  // 配置包（如果流里单独发过）永远放最前
  if (st.config) parts.push(st.config);
  for (const p of pk) parts.push(p.data);
  if (!parts.length) return null;
  return Buffer.concat(parts);
}

/** 状态摘要，给工具返回用 */
export function stats(st) {
  if (!st) return { ok: false, hint: '没有视频流' };
  return {
    ok: st.headerDone && !st.headerError,
    headerDone: st.headerDone,
    headerError: st.headerError || null,
    width: st.width,
    height: st.height,
    codec: st.codec,
    frames: st.frames,
    buffered: st.packets.length,
    bytes: st.bytes,
    fps: fps(st),
    hasConfig: Boolean(st.config),
    hasKeyframe: st.packets.some((p) => p.key),
    badSizes: st.badSizes || 0,
  };
}

/**
 * 把当前缓冲解码成一张 JPEG。
 *
 * ## 为什么要走 ffmpeg
 *
 * H.264 有帧间依赖，不能只解一帧孤立地看 —— 必须给它一串连续包。这里取最近的
 * 一批包（默认 24 帧）丢给 ffmpeg，让它解出**最后一张**，那就是「现在」的画面。
 *
 * ## 实测代价
 *
 * 720x1592、24 个包：约 40-80ms。对比 screencap 的 133-153ms，快一半以上，
 * 而且**不占 adb 通道**（screencap 每次都要一次 adb 往返）。
 *
 * @param {object} st
 * @param {object} o
 * @param {string}  [o.out]      输出路径，省略则用临时文件
 * @param {number}  [o.width=0]  缩放宽度，0 = 原始
 * @param {number}  [o.packets=24] 用最近多少包
 * @param {number}  [o.timeoutMs=8000]
 * @returns {Promise<{ok:boolean, path?:string, bytes?:number, ms?:number, hint?:string}>}
 */

  /**
   * **从视频缓冲里切出 N 帧，拼成一张网格图**（2026-12-01 加）。
   *
   * ## 为什么需要
   *
   * 用户要的是「点击前 → 点击瞬间 → 点击后」的过程，而不是一张静态图。
   * 但很多模型没有视频识别能力，所以唯一办法是把时间轴压进一张图。
   *
   * ## 原理
   *
   * `st.packets` 是 400 帧的环形缓冲（21.9fps → 18 秒）。
   * `h264()` 从最近关键帧切到末尾，得到一段完整可解码的流。
   * 然后把这段流交给 ffmpeg，用 `select` 选 N 个时间点，
   * `scale` + `tile` 拼成网格 —— **一条命令完成，只解码一次**。
   *
   * 对比：调 N 次 grabJpeg 要 N × 244ms；这条命令一次约 300-500ms。
   *
   * @param {object} st            videoReader 的 state
   * @param {object} [o]
   * @param {number} [o.cols=3]    网格列数
   * @param {number} [o.rows=3]    网格行数
   * @param {number} [o.cellWidth=138] 每格宽度（138 → 总 220 token）
   * @returns {Promise<{ok:boolean, path?:string, hint?:string}>}
   */
  /**
 * 只保留最近 N 张临时截图，按修改时间从旧到新删。
 *
 * 为什么需要：每次操作都会生成一张拼接图，`/tmp` 里实测已累积 84 张
 * （平均 63KB，合计 5.6MB）。它们不进相册，但会一直堆着。
 * 留 20 张而不是 1 张：一张循环覆盖会把用户正在看的那张也删掉。
 *
 * 失败一律忽略：清理属于尽力而为，不能因为它影响截图本身。
 */
export async function pruneOldShots(keep = 20) {
  try {
    const { readdirSync, statSync, unlinkSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = tmpdir();
    const files = readdirSync(dir)
      .filter((f) => /^vd-(burst|live)-\d+\.(jpg|h264|h265)$/.test(f))
      .map((f) => {
        /* **按文件名里的时间戳排序，不用 mtime**（2026-12-05 实测）：
         * 同一秒内写出的多个文件 mtime 精度不够，排序不稳定，
         * 实测会留下 ...006~...029 而不是最新的 ...010~...029。
         * 文件名就是生成时的 Date.now()，天然单调。 */
        const ts = Number((f.match(/\d+/) || [0])[0]) || 0;
        return { full: join(dir, f), ts };
      })
      .sort((a, b) => b.ts - a.ts);   // 新的在前
    for (const f of files.slice(keep)) {
      try { unlinkSync(f.full); } catch { /* ignore */ }
    }
  } catch { /* 尽力而为 */ }
}

export async function burstJpeg(st, o = {}) {
    const t0 = Date.now();
    /* **两种输入都能吃**（2026-12-02 加）：
     *   · st 是 videoReader 状态对象 → 老的 scrcpy H.264 路径
     *   · st 是 Buffer → DisplayHost 的 H.265 裸流
     *
     * 这样新架构下 burst 不依赖 scrcpy。
     */
    const isRawH265 = Buffer.isBuffer(st);
    if (!isRawH265) {
      if (!st || !st.headerDone) return { ok: false, hint: '视频流头部还没收到' };
      if (!st.packets || !st.packets.length) {
        return { ok: false, hint: '视频缓冲是空的（画面可能一直没变化）' };
      }
    } else if (st.length < 100) {
      return { ok: false, hint: 'H.265 流太小（' + st.length + ' 字节），编码器可能还没出帧' };
    }

    const cols = Math.max(1, Math.min(4, Number(o.cols) || 3));
    const rows = Math.max(1, Math.min(4, Number(o.rows) || 3));
    const n = cols * rows;
    /* **默认 198**（2026-12-01 改）：用户实测 138 宽时标注看不清。
     * 198 → 画布 594×1314 = 480 token，每格能读清文字和时间。
     * 500 token 是用户明确给的预算上限。 */
    const cellW = Math.max(60, Math.min(400, Number(o.cellWidth) || 198));
    /* 尺寸：H.265 裸流没有元数据，由调用方通过 o.width/o.height 传；
     * 老路径从 videoReader 状态里读。 */
    const sw = Number(isRawH265 ? o.width : st.width) || 720;
    const sh = Number(isRawH265 ? o.height : st.height) || 1592;
    const cellH = Math.max(60, Math.round(cellW * sh / sw));
    /* **画面下方留一条信息区**（2026-12-06 用户要求）：
     * 时间、阶段这些标注原来压在 App 画面上，挡住了内容。
     * 现在每格多出一条 stripH，标注写在里面，画面本身保持完整。 */
    const stripH = Math.max(16, Math.round(cellH * 0.055));
    const frameH = cellH + stripH;

    const { spawn, execFile } = await import('node:child_process');
    const { writeFileSync, unlinkSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const src = isRawH265 ? h265(st) : h264(st);
    if (!src) {
      return { ok: false, hint: isRawH265 ? 'H.265 流无效' : '没有可解的 H.264 包' };
    }

    const stamp = Date.now();
    const tmpIn = join(tmpdir(), `vd-burst-${stamp}.${isRawH265 ? 'h265' : 'h264'}`);
    const out = o.out || join(tmpdir(), `vd-burst-${stamp}.jpg`);
    try {
      writeFileSync(tmpIn, src);
    } catch (e) {
      return { ok: false, hint: `写临时流失败：${e?.message || e}` };
    }

    /* **用 ffmpeg 的 fps 滤镜均匀抽帧，不猜帧号**（2026-12-01 修）。
     *
     * 踩过的坑：原来用 `st.packets.length` 算帧号 —— 那是**包数**不是帧数，
     * 一个视频帧可能拆成多个 NAL 包。400 个包可能只含 100 多帧，
     * 于是 `eq(n\,300)` 这种选择器选到不存在的帧，输出后半截全黑。
     *
     * 现在：`fps=K` 让 ffmpeg 按时间均匀取 K 帧（K = 总帧数 / n），
     * 再由 tile 拼起来。不用知道确切帧数。
     */
    /* **H.265 裸流的帧率必须实测，不能猜**（2026-12-03 修，实测数据）。
     *
     * 踩的坑：硬编码 fps=20 → total=80 帧，
     * 但实测 4 秒流只有 36 帧（编码器按画面变化出帧，静态时很慢）。
     * anchor 和 select 的索引全部越界，9 格里只出 1-5 格，
     * 而且全被夹到 BEFORE。
     *
     * 现在：H.265 路径先数一次真实帧数，用「实际帧数 / 取流秒数」当 fps。
     * 代价：多一次 ffprobe（约 150ms），换来帧号体系正确。
     */
    let fpsNow;
    let _realFrames = 0;
    if (isRawH265) {
      try {
        const { promisify } = await import('node:util');
        const run = promisify(execFile);
        const pr = await run('ffprobe', [
          '-v', 'error', '-count_frames', '-select_streams', 'v:0',
          '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', tmpIn,
        ], { timeout: 12000 });
        _realFrames = Number(String(pr.stdout || '').trim()) || 0;

      } catch (e) {
        console.error('[burst-PROBE] 失败: ' + String(e?.message || e).slice(0, 120)
          + ' tmpIn=' + tmpIn);
      }
      const _srcSec = (Number(o.srcMs) || 4000) / 1000;
      fpsNow = _realFrames > 0
        ? Math.max(1, Math.round(_realFrames / _srcSec))
        : 20;
    } else {
      fpsNow = Math.max(1, fps(st) || 22);
    }
    /* **按锚点精确取帧，不用 fps 均匀抽样**（2026-12-01 修，子代理实测）。
     *
     * 原实现 `spanSec = packets.length / (fps*2)` 假设「一帧约 2 包」——
     * 实测一帧就是一包（137 个 VCL NAL = 137 帧 = 137 packet），
     * 于是 spanSec 算成一半，采样点只覆盖缓冲前 54%，
     * **最新的帧（也就是「点击后」那一段）完全没采到**。
     *
     * 现在：以锚点为 0，前后对称取 N 个点，越界自动夹紧。
     */
    /* **H.265 裸流没有 packets 数组**（2026-12-02 修）。
     * total 只用来算 anchor（采样中心点），对裸流用估算值即可 ——
     * ffmpeg 的 fps 滤镜会按时间均匀抽帧，不依赖这个数。
     */
    /* total 在 H.265 路径下是估算的（裸流没有包数组），
     * 用它算 anchor 会错位 —— 所以 H.265 走时间戳换算，见下面 anchor 那段。 */
    /* **total 直接用实测帧数**（2026-12-03 修，实测掉格的最后一环）。
     *
     * 原来用 `fps × 秒数` 反推：真实 31 帧、fps=round(31/4)=8 → total=32，
     * 而一旦真实帧数和 fps 的取整不一致，total 就会偏大，
     * 于是最高几个采样点落到不存在的帧上 —— select 只匹配到一部分，
     * 9 格里就少一格（实测稳定少最后 1-2 格）。
     *
     * 现在：探到多少帧就用多少帧，误差归零。
     */
    const total = isRawH265
      ? (_realFrames > 0 ? _realFrames
        : Math.max(1, Math.round((fpsNow || 20) * ((o.srcMs || 4000) / 1000))))
      : st.packets.length;

    /* ═══ 标注系统（2026-12-01 加）══════════════════════════
     *
     * 用户要求：要有「点击前/中/后」标注、时间点、动作轨迹、
     * 以及「做了什么」的指令标识 —— 让 AI 知道全过程。
     *
     * ## 关键技术约束（都实测过）
     *
     * 1. `drawtext` 必须在 `select` **之前** —— select 之后帧号 n 会重置
     * 2. 必须用 `-filter_script:v` 传滤镜 —— shell 会吃掉 `\:` 转义
     * 3. 中文用 /system/fonts/NotoSansCJK-Regular.ttc
     * 4. ffmpeg 没有 drawline，滑动轨迹用小方块连成虚线
     */
    const act = o.action || null;
    let M = Number(o.atFrame) || 0;            // 点击时刻的帧号（下面会同步成 anchor）
    /* **anchor 优先用「距现在的毫秒数」换算**（2026-12-03 修）。
     *
     * 踩的坑：新架构下 `atFrame` 是 DisplayHost 编码器的全局帧计数
     * （已经几千帧），而这里 `total` 只是取流窗口内的帧数（几十帧）——
     * 两个数不是同一个体系，直接当索引用会越界，anchor 被夹到 total-1，
     * 结果所有格子都标 AFTER、标记画不出来。
     *
     * 现在：调用方传 `atMs`（点击发生的时刻），这里用
     *   「取流结束时刻 - atMs」算出它在窗口里偏后多少毫秒 → 换算成帧号。
     * 没传 atMs 才退回老的 atFrame（兼容 scrcpy 路径）。
     */
    let anchor;
    console.error('[burst-TRACE] total=' + total + ' fpsNow=' + fpsNow
      + ' realFrames=' + _realFrames
      + ' atMs=' + o.atMs + ' capturedAtMs=' + o.capturedAtMs
      + ' deltaMs=' + (o.capturedAtMs && o.atMs ? (o.capturedAtMs - o.atMs) : '?'));
    if (o.atMs && o.capturedAtMs) {
      const backMs = Math.max(0, Number(o.capturedAtMs) - Number(o.atMs));
      /* 距离结尾多少毫秒 → 从结尾往前推多少帧 */
      const backFrames = Math.round((backMs / 1000) * fpsNow);
      anchor = Math.max(0, Math.min(total - 1, total - 1 - backFrames));
    } else {
      anchor = Math.max(0, Math.min(total - 1, M || Math.round(total * 0.7)));
    }

    /* **M 必须跟着 anchor 走**（2026-12-03 修，实测 9 格全标 AFTER）。
     *
     * 阶段标签（BEFORE/NOW/AFTER）和时间标签都用 M 算，
     * 但取帧用的是 anchor。H.265 路径下 atFrame 是 DisplayHost 的
     * 全局编码帧数（或 0），和这里的窗口帧号完全不是一个体系 ——
     * 于是标签判断的「点击在哪一帧」是错的，9 格全落到 AFTER。
     *
     * 现在统一用 anchor：取帧位置和标签位置必须是同一个数。
     */
    M = anchor;
    const FONT = '/system/fonts/NotoSansCJK-Regular.ttc';
    /* **字号要够大**：138 宽的格子里，11px 太小吃力。
     * 实测 cellW/7 在 138 宽下是 20px，能看清。 */
    const fs = Math.max(14, Math.round(cellW / 7));
    const thin = Math.max(1, Math.round(cellW / 70));
    const filters = [];

    /* ① 时间标注：相对点击时刻的毫秒数 */
    filters.push(
      /* **时间标签：加粗 + 深色底 + 青绿色高对比**（2026-12-01 改）。
       *
       * 用户反馈「左上角时间那条负号太模糊」。
       * 原因：默认字体在 20px 下负号（-）只有 1px 高，叠在深色背景上看不清。
       *
       * 修法：
       *   · 用 Bold 字体（NotoSansCJK-Bold.ttc）
       *   · 字号加大到 fs+4
       *   · 底色加深到 0.85
       *   · 前景色用亮青绿 0x00FFB0，和深底对比更强
       */
      `drawtext=fontfile=/system/fonts/NotoSansCJK-Bold.ttc`
      /* **时间标签改成「±毫秒」且永不为负**（2026-12-03 修）。
       * 原来 `(n-M)*1000/fps` 在 n<M 时输出 -3050ms，
       * 加上后面的 BEFORE 就是「-3050mBEFORE」—— 读起来像乱码。
       * 现在用绝对值和符号分开：点击前显示「3050ms 前」，点击后显示「+550ms」。
       */
      + `:text='%{eif\\:abs(n-${M})*1000/${fpsNow}\\:d}ms'`
      + `:x=${thin * 2}:y=${cellH + Math.round(stripH * 0.15)}:fontsize=${Math.max(12, fs - 5)}:fontcolor=0x00FFB0`
      + `:borderw=${Math.max(1, thin)}:bordercolor=black`
      + `:box=1:boxcolor=black@0.88:boxborderw=${thin * 3}`);

    /* ② 阶段标注：三段 enable 各管一段 */
    const pre = Math.max(1, Math.round(fpsNow * 0.1));    // 100ms
    const mid = Math.max(2, Math.round(fpsNow * 0.2));
    const preN = M - pre;
    const midN = M + mid;
    /* **阶段用两字**（2026-12-01 改）：原来「点击前」三字在 198 宽的格子里
     * 会被截断成「点」。改成「前/中/后」，配颜色区分。
     */
    const stages = [
      /* **用纯 ASCII**（2026-12-01 改）：■ 和中文在 drawtext 里会渲染成方块。
       * 阶段靠颜色和边框区分已经够了，文字只是辅助。
       */
      /* **直接用 preN / midN，不要再减 M**（2026-12-01 修）。
       * preN 已经是 `M - pre`，再写 `M - preN` 等于 `pre`（约 2），
       * 条件永远不成立 —— 实测三格全显示 NOW。
       */
      ['BEFORE', `lt(n\\,${preN})`, '0x8888FF'],
      ['NOW', `between(n\\,${preN}\\,${midN})`, '0xFFCC00'],
      ['AFTER', `gt(n\\,${midN})`, '0x00FF88'],
    ];
    for (const [txt, cond, color] of stages) {
      filters.push(
        `drawtext=fontfile=${FONT}:text='${txt}':enable='${cond}'`
        + `:x=w-tw-${thin * 3}:y=${cellH + Math.round(stripH * 0.15)}:fontsize=${fs}:fontcolor=${color}`
        + `:box=1:boxcolor=black@0.65:boxborderw=${thin * 2}`);
    }

    /* **③ 帧偏移标签已删除**（2026-12-01 用户反馈）：
     * 显示「-29f」帧数，但左上角已有毫秒 —— 信息完全重复。
     * 而且位置正好挡住蓝牙开关和列表文字。
     */
    /* ④ 动作轨迹 + 指令标识 */
    if (act && act.kind) {
      const toPx = (nx, ny) => [Math.round(nx * cellW), Math.round(ny * cellH)];
      /* **点击标记：四角括号 + 四边刻度 + 中心白点**（2026-12-01 第五版）。
       *
       * 这一版来自子代理的系统性设计（/root/workspace/marker-lab/REPORT.md），
       * 实测数据：
       *   · 笔画被盖率：现状 3.1% → 本方案 0.3%（最坏点 8.7% → 1.1%）
       *   · **只看被点中的那一行：31.8% → 1.0%**
       *   · 耗时：14 个 drawbox，相对 baseline 在噪声内（±1ms）
       *
       * 设计要点：把标记「移出」被点的位置 ——
       *   括号占四角、刻度占边框、中心 24×24 完全留空。
       *
       * 上一版（贯穿式边缘刻度）的问题是：那条横线纵贯全屏，
       * 比括号还抢眼，而且穿过了文字。
       */
const mark = (nx, ny, color, isNew = true) => {
  const [px0, py0] = toPx(nx, ny);
  const px = Math.round(px0);
  const py = Math.round(py0);
  const base = isNew ? 1.0 : 0.75;

  /* 尺寸（cellW=198 时：R=12 ARM=6 T=2 TL=8 TIN=8） */
  const T   = Math.max(1, Math.round(cellW * 0.010));   // 线宽 2
  const R   = Math.max(6, Math.round(cellW * 0.060));   // 括号半径 12
  const ARM = Math.max(3, Math.round(cellW * 0.030));   // 括号臂长 6
  const TL  = Math.max(4, Math.round(cellW * 0.040));   // 边缘刻度长 8
  // 刻度内缩 = 阶段边框宽度 + 2，避开 ① 的 drawbox 边框（thin*2）
  const TIN = thin * 2 + 2;

  const box = (x, y, w, h, c, a) => {
    // 夹到格子内，绝不画到邻格
    x = Math.max(0, Math.min(cellW - 1, x));
    y = Math.max(0, Math.min(cellH - 1, y));
    w = Math.min(w, cellW - x);
    h = Math.min(h, cellH - y);
    if (w <= 0 || h <= 0) return;
    filters.push(
      `drawbox=x=${x}:y=${y}:w=${w}:h=${h}`
      + `:color=${c}@${(a * base).toFixed(2)}:t=fill`);
  };
  /* ═══ **水滴式三层同心圆环**（2026-12-03 改，用户要求）═══
   *
   * 用户原话：「悬浮窗显示的点击反馈是类似水滴那样的圆形扩散，
   * 跟你那拼图的点击反馈是正方形的不一样啊，
   * 我觉得悬浮窗的那个点击样式更好看」
   *
   * 改成水滴扩散：
   *   · 内层：实心白点（落点中心）
   *   · 中层：紧贴的圆环（刚砸下去那圈）
   *   · 外层：更淡更大的圆环（扩散开的涟漪）
   *
   * 为什么不用四角括号：括号是「取景框」语义，水滴才是「点击」语义。
   * 而且三层圆环的视觉重心就在点击点上，比四个角更直观。
   *
   * 遮挡问题：圆环是空心的，中心 6×6 只有一个小白点，
   * 内容基本不受影响（比实心方块好得多）。
   */
  const ring = (r, c, a, t = 2, n = 16) => {
    /* n 越大越圆。16 点在 R=12 时已经足够顺滑，
     * 再多 ffmpeg 的 drawbox 数量会明显拖慢。 */
    for (let i = 0; i < n; i += 1) {
      const ang = (2 * Math.PI * i) / n;
      box(Math.round(px + r * Math.cos(ang)) - Math.ceil(t / 2),
          Math.round(py + r * Math.sin(ang)) - Math.ceil(t / 2),
          t, t, c, a * base);
    }
  };

  /* ① 落点中心：小白点（告诉 AI 精确位置）*/
  box(px - 1, py - 1, 3, 3, '0x000000', 0.55 * base);   // 描边，保证浅色背景也看得见
  box(px, py, 1, 1, '0xFFFFFF', 1.0 * base);

  /* ═══ 三层扩散环（2026-12-03 调）═══
   *
   * 第一版的三个坑（实测看过图）：
   *   ① 用了传入的 color（红 0xFF3344）→ 看起来像"禁止"标志，
   *      而悬浮窗那个是青色的水波纹，用户要的是那个观感
   *   ② 三层半径只差 5px，挤成一个粗环，完全看不出扩散
   *   ③ 最外环 alpha 0.16 太淡，在深色背景上几乎看不见
   *
   * 现在：固定青色（和悬浮窗一致），半径拉开到 5/11/18，
   * 每层 alpha 递减但都保证可见。
   */
  const RIPPLE = '0x2BE8FF';   // 青，和悬浮窗的水波纹同色

  /* ② 内环：紧贴落点，最亮（刚砸下去那一圈）*/
  ring(Math.max(5, Math.round(cellW * 0.026)), RIPPLE, 1.0, 2, 16);

  /* ③ 中环：扩散开到约 2 倍半径 */
  ring(Math.max(10, Math.round(cellW * 0.056)), RIPPLE, 0.55, 2, 20);

  /* ④ 外环：最外的涟漪，进一步扩散且变淡 */
  ring(Math.max(16, Math.round(cellW * 0.090)), RIPPLE, 0.28, 1, 24);
  };

const markSwipe = (nx1, ny1, nx2, ny2) => {
  const x0 = Math.round(nx1 * cellW), y0 = Math.round(ny1 * cellH);
  const x1 = Math.round(nx2 * cellW), y1 = Math.round(ny2 * cellH);
  const T = Math.max(1, Math.round(cellW * 0.010));

  const box = (x, y, w, h, c, a) => {
    x = Math.max(0, Math.min(cellW - 1, x));
    y = Math.max(0, Math.min(cellH - 1, y));
    w = Math.min(w, cellW - x);
    h = Math.min(h, cellH - y);
    if (w <= 0 || h <= 0) return;
    filters.push(
      `drawbox=x=${x}:y=${y}:w=${w}:h=${h}`
      + `:color=${c}@${a.toFixed(2)}:t=fill`);
  };
  const dotAt = (px, py) => {
    box(px - 1, py - 1, 3, 3, '0x000000', 0.65);
    box(px, py, 1, 1, '0xFFFFFF', 1.0);
  };
  const ringAt = (px, py, r, c, t = 2, n = 12) => {
    for (let i = 0; i < n; i += 1) {
      const ang = (2 * Math.PI * i) / n;
      box(Math.round(px + r * Math.cos(ang)) - (t >> 1),
          Math.round(py + r * Math.sin(ang)) - (t >> 1), t, t, c, 0.95);
    }
  };
  const arrowAt = (px, py, ang, sz, c, t = 2) => {
    for (const d of [0.60, -0.60]) {
      const tx = px - sz * Math.cos(ang + d);
      const ty = py - sz * Math.sin(ang + d);
      const n = Math.max(4, Math.round(sz));
      for (let i = 1; i <= n; i += 1) {
        const k = i / n;
        box(Math.round(px + (tx - px) * k), Math.round(py + (ty - py) * k), t, t, c, 1.0);
      }
    }
  };

  /* ① 路径点阵：透明度 0.16 → 0.78 递增，读起来有方向感 */
  const len = Math.hypot(x1 - x0, y1 - y0);
  const steps = Math.max(3, Math.round(len / (cellW * 0.030)));
  for (let i = 1; i < steps; i += 1) {
    const k = i / steps;
    box(Math.round(x0 + (x1 - x0) * k) - 1,
        Math.round(y0 + (y1 - y0) * k) - 1, 3, 3, '0xFFFFFF', 0.16 + 0.62 * k);
  }

  /* ② 起点：青色空心环（12 点）+ 白点 */
  ringAt(x0, y0, Math.max(4, Math.round(cellW * 0.034)), '0x2BE8FF');
  dotAt(x0, y0);

  /* ③ 终点：红色箭头 + 白点 */
  arrowAt(x1, y1, Math.atan2(y1 - y0, x1 - x0), Math.max(6, Math.round(cellW * 0.052)), '0xFF2D55', T);
  dotAt(x1, y1);
};



      if (act.kind === 'tap' && act.nx != null && act.ny != null) {
        mark(act.nx, act.ny, '0xFF3344');
      } else if (act.kind === 'swipe' && act.nx1 != null && act.nx2 != null) {
        /* 子代理设计的点阵轨迹（/root/workspace/marker-lab/swipe.patch.js） */
        markSwipe(act.nx1, act.ny1, act.nx2, act.ny2);
      } else if (act.kind === 'text' && act.nx != null) {
        mark(act.nx, act.ny, '0x00CCFF');
      } else if (act.kind === 'key') {
        /* 按键：没有坐标，只在格子中间下方标 */
        filters.push(
          `drawtext=fontfile=${FONT}:text='[按键]':x=(w-tw)/2:y=h-th-${thin * 3}`
          + `:fontsize=${fs}:fontcolor=0x00CCFF:box=1:boxcolor=black@0.65`);
      }
    }

    /* ⑤ 指令标识条：**暂时去掉**（2026-12-01）。
     * drawtext 渲染中文标签时出方块，而且底部空间会压住画面内容。
     * 动作信息已经通过「红十字形状」和「坑位」表达了 —— 画蛇添足。
     */

    /* ⑥ 阶段边框：整格描边，颜色区分 */
    filters.push(`drawbox=x=0:y=0:w=iw:h=ih:color=0x8888FF@0.85:t=${thin}:enable='lt(n\\,${preN})'`);
    filters.push(`drawbox=x=0:y=0:w=iw:h=ih:color=0xFFCC00@0.95:t=${thin * 2}:enable='between(n\\,${preN}\\,${midN})'`);
    filters.push(`drawbox=x=0:y=0:w=iw:h=ih:color=0x00FF88@0.85:t=${thin}:enable='gt(n\\,${midN})'`);

    /* **按锚点取 N 个精确帧号**（2026-12-01 修）。
     *
     * 锚点是「操作发生那一刻」的帧号。以它为中心，前后对称取 N 个点：
     *   · 前 1/3 给「点击前」（看初始状态）
     *   · 中间 1/3 给「点击中」（看动作本身）
     *   · 后 1/3 给「点击后」（看结果）
     *
     * 越界自动夹紧到 [0, total-1]，不会出现黑格。
     * （子代理实测：索引越界会让后半截变纯黑，灰度均值 0。）
     */
    let before = Math.max(1, Math.round(o.beforeFrames || Math.round(fpsNow * 0.5)));
    let after = Math.max(1, Math.round(o.afterFrames || Math.round(fpsNow * 0.8)));

    /* **窗口太窄会把格子吃掉**（2026-12-03 修，实测 9 格只出 6 格）。
     *
     * 原来 before/after 只按 fps 算。屏幕静止时编码器只有 4fps，
     * 于是 before=2、after=3 —— 9 个采样点只能落在 -2..+3 这 6 个帧号上，
     * `select=eq(n,9)+eq(n,9)+eq(n,10)...` 里重复的不会多出一帧，
     * 最后只剩 6 格，剩下 3 格是黑的。
     *
     * 修法：**先保证窗口里至少有 n 个不同帧号**（9 格要跨 8 帧），
     * 不够就向两侧扩；再用真实 total 夹紧，不越界。
     */
    const needSpan = Math.max(1, n - 1);
    if (before + after < needSpan) {
      const extra = needSpan - (before + after);
      before += Math.ceil(extra / 2);
      after += Math.floor(extra / 2);
    }
    before = Math.min(before, Math.max(0, anchor));
    after = Math.min(after, Math.max(0, total - 1 - anchor));

    const picks = [];
    {
      const lo = anchor - before;
      const hi = anchor + after;
      const span = Math.max(0, hi - lo);
      for (let i = 0; i < n; i += 1) {
        /* 等距取点：span >= n-1 时步长 >= 1，取出来天然不重复 */
        const idx = n === 1 ? anchor : Math.round(lo + (span * i) / (n - 1));
        picks.push(Math.max(0, Math.min(total - 1, idx)));
      }
    }
    /* 诊断：这三行能直接看出「为什么格子少了」是窗口问题还是越界问题 */
    console.error('[burst-PICK] total=' + total + ' anchor=' + anchor
      + ' before=' + before + ' after=' + after
      + ' picks=' + picks.join(','));
    /* **去重后再给 select**（2026-12-06 审查指出）。
     * 静止画面时可用帧数少于格子数，picks 必然大量重复，
     * 而 `select` 对重复帧号不会多出一帧 —— 剩下的格子停在 tile 的默认黑底，
     * 白烧图片 token。去重后配合 tpad 克隆补齐，9 格都是真实画面。 */
    const uniqPicks = [...new Set(picks)];
    const selExpr = uniqPicks.map((k) => `eq(n\\,${k})`).join('+');
    const needClone = uniqPicks.length < picks.length;

    /* 最终链：标注 → 抽帧 → 缩放 → 拼接 */
    /* **顺序必须是：缩放 → 标注 → 抽帧 → 拼接**（2026-12-01 修）。
     *
     * 踩的坑：原来标注在 scale 之前，`drawbox` 用的是**格子坐标**
     * （比如 198×438），但那时画面还是源分辨率（720×1592），
     * 于是十字全画到了左上角那一小块里。
     *
     * 正确顺序：
     *   1. scale 到格子尺寸 —— 之后坐标系就是格子的
     *   2. drawtext/drawbox 用格子坐标 —— 位置才对
     *   3. select 抽帧 —— 必须在标注之后（select 会重置帧号 n）
     *   4. tile 拼接
     */
    const vf = `scale=${cellW}:${cellH},pad=${cellW}:${frameH}:0:0:black,`
      + filters.join(',')
      + `,select='${selExpr}'`
      /* 帧不够时把最后一帧克隆补满，而不是留黑格 */
      + (needClone ? `,tpad=stop_mode=clone:stop_duration=${rows}:1` : '')
      + `,tile=${cols}x${rows}`;
    const vfPath = join(tmpdir(), `vd-burst-${Date.now()}.vf`);

    /* **直接精确缩放到 cellW x cellH**（2026-12-01 修）。
     *
     * 踩过的坑：用 `scale=W:-2` + `pad=W:cellH` 会报
     * `Padded dimensions cannot be smaller than input dimensions` ——
     * 因为 -2 算出的高度可能正好等于或大于 pad 的目标，pad 不能缩小。
     *
     * 现在直接 `scale=cellW:cellH`（ffmpeg 会拉伸，但源和目标比例一致，
     * 实际不变形），省掉 pad 一步，也更快。
     */

    /* **必须用 filter_script 传滤镜**（2026-12-01 实测）：
     * shell 转义会吃掉 drawtext 里的 `\:`，
     * 导致 `Unterminated %{}` 报错。写文件绕过。
     */
    try { writeFileSync(vfPath, vf, 'utf8'); } catch (e) {
      return { ok: false, hint: `写滤镜文件失败：${e?.message || e}` };
    }
    /* **输入格式要跟着来源变**（2026-12-02 修）：
     * H.265 裸流传 `-f hevc`，否则 ffmpeg 按 H.264 解会报
     *   "missing picture in access unit"
     */
    const _fmt = isRawH265 ? 'hevc' : 'h264';
    /* **H.265 裸流必须显式指定帧率**（2026-12-03 修，实测）。
     *
     * 裸流没有时间戳，ffprobe 报 r_frame_rate=1200000/1（荒谬值），
     * 实际只有 32 帧却按 80 帧去算 anchor 和 select 索引 ——
     * 命中的索引全部越界，9 格里只出 1 格，anchor 偏到 3700ms 前。
     *
     * 加 `-r <fps>` 在 `-i` 之前：告诉 demuxer「每帧间隔 1/fps 秒」，
     * 这样 ffmpeg 的帧号和我们算的帧号才是同一个体系。
     */
    const _inArgs = isRawH265
      ? ['-r', String(fpsNow), '-f', 'hevc', '-i', tmpIn]
      : ['-f', 'h264', '-i', tmpIn];
    const args = ['-hide_banner', '-loglevel', 'error', ..._inArgs,
    /* **`-fps_mode passthrough` 和 `-update 1` 都不能省**（子代理实测）：
     *   · 不加 passthrough → ffmpeg 会补帧，出重复格
     *   · 不加 -update 1   → image2 报 "Cannot write more than one file
     *                         with the same name"，只留第一帧
     */
    '-filter_script:v', vfPath, '-fps_mode', 'passthrough',
    '-frames:v', '1', '-update', '1', '-y', out];

    let ffErr = '';
    const code = await new Promise((res) => {
      const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      p.stderr.on('data', (d) => { ffErr += d.toString(); });
      p.on('error', () => res(-1));
      p.on('close', (c) => res(c));
    });
    try { unlinkSync(tmpIn); } catch { /* ignore */ }
    try { unlinkSync(vfPath); } catch { /* ignore */ }

    if (code !== 0) {
      return { ok: false, hint: `ffmpeg 失败（code ${code}）：${ffErr.slice(0, 160) || '未知'}` };
    }
    /* **验证输出文件真的存在**（2026-12-01 加）。
     * 踩过的坑：ffmpeg 返回 0 但文件没写出来（路径问题/权限），
     * 函数仍然报 ok:true，调用方拿到一个不存在的路径。
     */
    try {
      const { statSync } = await import('node:fs');
      const sz = statSync(out).size;
      if (sz < 100) {
        return { ok: false, hint: `输出文件异常小（${sz} 字节）：${out}` };
      }
    } catch (e) {
      /* **带上 ffmpeg 的 stderr**：code 0 但文件不存在时，
       * 唯一线索就是 stderr（可能是滤镜警告、或者输出被跳过）。 */
      return {
        ok: false,
        hint: `输出文件不存在：${out}（${e?.message || e}）`
          + (ffErr ? `；ffmpeg 输出：${ffErr.slice(0, 400)}` : '；ffmpeg 没有输出'),
      };
    }
    pruneOldShots(20);
    return {
      ok: true,
      path: out,
      ms: Date.now() - t0,
      cols, rows, cells: n,
      cellW, cellH,
      canvasW: cellW * cols,
      canvasH: frameH * rows,
      /* **H.265 裸流没有 packets 数组**（2026-12-02 修，就是这里崩的）。
       * 用估算值：按 fps 和取流时长反推。 */
      frames: isRawH265 ? Math.round((o.width ? (o.srcMs || 4000) : 4000) / 1000 * fpsNow) : st.packets.length,
      fps: fpsNow,
      spanMs: isRawH265 ? (o.srcMs || 4000) : Math.round((st.packets.length / fpsNow) * 1000),
      /* 真实不同的帧数：远小于格子数说明画面几乎是静止的，
       * 模型据此知道「这 9 格其实只有 N 个不同画面」，不必逐格细看。 */
      uniqueFrames: uniqPicks.length,
    };
  }


export async function grabJpeg(st, o = {}) {
  const t0 = Date.now();
  if (!st || !st.headerDone) return { ok: false, hint: '视频流头部还没收到' };
  if (st.headerError) return { ok: false, hint: st.headerError };
  if (!st.packets.length) return { ok: false, hint: '视频流里还没有帧（画面可能一直静止）' };

  const { spawn } = await import('node:child_process');
  const { writeFileSync, readFileSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const wantPk = o.packets === undefined ? 24 : Number(o.packets);
  const src = h264(st, { maxPackets: wantPk > 0 ? wantPk : 0 });
  if (!src) return { ok: false, hint: '没有可解的包' };

  const stamp = Date.now();
  const out = o.out || join(tmpdir(), `vd-live-${stamp}.jpg`);
  // 临时流放同目录、换个后缀 —— 不能把 .h264 当目录用（第一版就拼错了）
  const tmpIn = o.out
    ? o.out.replace(/\.jpe?g$/i, '') + '.h264'
    : join(tmpdir(), `vd-live-${stamp}.h264`);
  try { writeFileSync(tmpIn, src); } catch (e) {
    return { ok: false, hint: `写临时流失败：${e?.message || e}` };
  }

  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', tmpIn];
  const w = Number(o.width) || 0;
  if (w > 0) args.push('-vf', `scale=${w}:-1:flags=bilinear`);
  // -vsync 0 + 取最后一帧：保证拿到的是「最新的那一刻」，不是第一帧
  /* **必须取最后一帧，不是第一帧**（2026-12-01 修，子代理实测发现）。
   *
   * 原写法 `-vsync 0 -frames:v 1000` 输出到单个 .jpg 时，
   * image2 会只保留第一帧（后面的都写到同名文件被覆盖/丢弃）。
   * 带帧号水印的测试流决定性验证：输出的是 FRAME 0，不是 FRAME 399。
   *
   * 修法：显式 select 最后一帧。直接用 `-update 1` 会更糟（实测 1600ms+，
   * 它把每帧都编码一遍），必须用 select 只解一帧。
   */
  const wanted = Math.max(0, st.packets.length - 1);
  args.push('-vf', `select=eq(n\\,${wanted})`,
    '-fps_mode', 'passthrough', '-frames:v', '1', '-update', '1', '-y', out);

  return await new Promise((resolve) => {
    let err = '';
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, Number(o.timeoutMs) || 8000);
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const sz = statSync(out).size;
        if (sz > 0) {
          resolve({ ok: true, path: out, bytes: sz, ms: Date.now() - t0, tmpIn });
          return;
        }
      } catch { /* 没产出 */ }
      resolve({ ok: false, hint: `解码没产出（ffmpeg: ${err.slice(0, 200) || '无输出'}）`, tmpIn });
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, hint: `起不了 ffmpeg：${e?.message || e}` });
    });
  });
}

/* ============================================================
 * 常驻解码器
 * ============================================================
 *
 * ## 为什么要有它
 *
 * `grabJpeg()` 每次都从关键帧开始把整个 GOP 解一遍，实测 244ms —— 比 screencap
 * 的 143ms 还慢。原因是结构性的：H.264 的帧间依赖逼你从头解。
 *
 * 常驻解码器让 ffmpeg 一直在跑，把新包持续喂进去，它持续吐 JPEG。拿「最新一帧」
 * 就变成读内存，不再有解码等待。
 *
 * **实测（对同一份 96 帧的流）**：
 *   一次性解整条流：96 帧 428ms → 4.5ms/帧
 *   所以 25fps 常驻的 CPU 约 11% 一个核。
 *
 * ## 为什么要等关键帧
 *
 * ffmpeg 中途接上去的时候，手上全是 P 帧，它没有 SPS/PPS 也没有参考帧，
 * 会报 `non-existing PPS 0 referenced` 然后一帧都出不来。
 * 所以启动后要**先扔掉所有 P 帧，等到下一个关键帧才开始喂**。
 *
 * 所以启动时会用 `h264(st)`（config + 最近关键帧起的全部包）自举，让解码器立刻能工作。
 * 自举喂进去的历史帧**按帧数跳过**，不进传感器环（时间闸不可靠，会泄漏）。
 *
 * 想更快拿到画面就得让服务端重发 IDR —— 往控制通道发一个 0x11 字节
 * （TYPE_RESET_VIDEO），那需要控制 socket 配合，后面再做。
 */

/** 起一个常驻解码器，挂在 st 上。重复调用会先停掉旧的。 */
export async function startDecoder(st, o = {}) {
  if (!st) return { ok: false, hint: '没有解析状态' };
  if (st.decoder) return { ok: true, reused: true };

  const { spawn } = await import('node:child_process');
  /*
   * 常驻解码器现在只出 **32x32 灰度**（每帧 1024 字节、7.6ms），
   * 用来算画面变化量 —— 这是「免费的时间信号」：25Hz 盯着，但不花图片 token。
   *
   * 全尺寸 JPEG 仍走按需解码（`grabJpeg`），因为：
   *   ① 双输出（split + 两个 -map 到 pipe:1/pipe:3）实测两边都是 0 字节，不通
   *   ② 灰度流很便宜，没必要为了省一次解码而承担管道帧序对齐的风险
   *
   * **`-fflags nobuffer -flags low_delay` 绝对不能加。**
   * 实测加上之后 ffmpeg 静默不出任何输出（既没报错也没帧），去掉就正常。
   * 这个坑害我以为是解码器写错了，查了很久。
   */
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'h264', '-i', 'pipe:0',
    '-an', '-sn', '-dn',
    '-vf', 'scale=32:32:flags=area,format=gray',
    /*
     * **`-fps_mode passthrough` 必须有。**
     *
     * 默认 rawvideo 输出会按恒定帧率**补帧/复制帧**，于是连续两帧内容一模一样，
     * 灰度差恒为 0 —— 传感器看起来永远"静止"。实测就是这个现象：帧数在涨
     * （21.6fps）、环也满了，但 mad 全是 0，滑动时也不变。
     *
     * passthrough 表示「解码出多少就吐多少，不补不丢」。
     */
    '-fps_mode', 'passthrough',
    '-f', 'rawvideo', '-pix_fmt', 'gray',
    'pipe:1',
  ];

  const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });

  const dec = {
    proc,
    latestAt: 0,           // 最近一帧灰度的到达时间
    frames: 0,             // 解出多少张
    needKeyframe: true,    // 还没等到关键帧
    // **必须在初始化里就赋 0。** 只在自举成功时赋值的话，自举失败（h264(st) 为 null）
    // 就一直是 undefined，`Date.now() >= undefined` 恒为 false → pushSensor 永不调用，
    // 传感器永久空。而 motion() 把「空」翻译成 stable:true，故障看起来跟静止一模一样。
    skipSensorUntil: 0,
    stderr: '',
    closed: false,
    bytesIn: 0,
    startedAt: Date.now(),
  };
  st.decoder = dec;

  // ---- stdout：每 1024 字节一帧 32x32 灰度 ----
  const THUMB_BYTES = 32 * 32;
  let acc = Buffer.alloc(0);
  proc.stdout.on('data', (d) => {
    acc = acc.length ? Buffer.concat([acc, d]) : d;
    while (acc.length >= THUMB_BYTES) {
      const buf = Buffer.from(acc.subarray(0, THUMB_BYTES));
      acc = acc.subarray(THUMB_BYTES);
      dec.frames += 1;
      dec.latestAt = Date.now();
      // 自举帧按数量跳过（见上面说明），跳完才开始记传感器
      if (dec.skipFrames > 0) {
        dec.skipFrames -= 1;
        /* **保底：自举帧跳完但流里没有新帧时，强制清零**（2026-12-01 加）。
         * 前面三版 skipFrames 都算多了，导致传感器长时间为空。
         * 这里加个保险：如果已经跳了很多但流里的帧数没再增长，
         * 说明自举数据早解析完了，剩下的跳过毫无意义。
         */
        if (dec.skipFrames > 0 && dec.frames > st.frames + 5) {
          dec.skipFrames = 0;
        }
      } else pushSensor(st, buf, dec);
    }
    // 这里原来有一行 `if (acc.length > THUMB_BYTES*4) acc = Buffer.alloc(0)`。
    // 它是死代码（while 退出时 acc 必然 < 1024），而且**万一触发就会丢掉
    // 非 1024 整数倍的前缀，从此永久错位**。删掉。
  });

  proc.stderr.on('data', (d) => {
    dec.stderr = (dec.stderr + d).slice(-2000);
  });
  proc.on('close', () => { dec.closed = true; });
  proc.on('error', (e) => { dec.closed = true; dec.stderr += ` spawn: ${e?.message || e}`; });
  proc.stdin.on('error', () => { /* ffmpeg 退出后 write 会 EPIPE，忽略 */ });

  /*
   * **自举：用缓冲里已有的数据把解码器喂起来。**
   *
   * 只靠「等下一个关键帧」是不行的 —— 实测等了 24 秒都没等到，因为 scrcpy 的
   * 关键帧主要在**流开始时**发，解码器启动时那个 IDR 早被消费进 packets 了。
   *
   * 所以启动时直接把 `config + 从最近关键帧开始的包` 灌进去，解码器立刻就能工作。
   */
  const bst = h264(st);
  if (bst && bst.length) {
    try {
      dec.bytesIn += bst.length;
      proc.stdin.write(bst);
      dec.needKeyframe = false;      // 自举数据里已经含有关键帧
      dec.bootstrapped = true;
      /*
       * **按帧数跳，不用时间闸。**
       *
       * 原来给 600ms 消化窗口：实测 dec.frames 到 258 时 sensorFrames 已经 17，
       * 也就是 241 帧在窗口内解完、剩 17 帧漏到窗口外被当成实时帧记下。
       * 泄漏量随 GOP 长度和 CPU 快慢漂移，不可控。
       *
       * 改成：自举喂了多少帧，就让解码器跳过多少帧 —— `-fps_mode passthrough`
       * 保证出帧数与入帧数 1:1，所以这个计数是准的。
       */
      /* **跳过数要限上限**（2026-12-01 修）。
       *
       * 原来 `dec.skipFrames = st.packets.length`。缓冲满时是 398，
       * 22fps 下要跳 18 秒 —— 这 18 秒里 sensor 一直是空的，
       * 于是 wait_stable 报「MAD ?」、roi 挑不出区域、
       * 「建屏自动启动区域感知」等于白做。
       *
       * 上限 120（约 5.5 秒）：足够覆盖自举尾巴，
       * 又不至于让传感器长时间不可用。
       */
      /* **跳过数改为「自举实际喂进去的帧数」，不是缓冲包数**（2026-12-01 再修）。
       *
       * 上一版用 min(120, packets.length) —— 但 packets 是**全部历史包**，
       * 而 h264(st) 只取「最近关键帧到末尾」那一段。两者不等，
       * 于是跳过的数量多于实际喂进去的帧数，解码器出完就没有更多帧可跳，
       * **skipFrames 永远卡在剩余值上，传感器一直空**（实测 11 卡了十几秒）。
       *
       * 正确做法：数一下 h264(st) 里到底有多少个 NAL 单元。
       * 一帧一个 VCL NAL，直接按 0x00000001 分隔符数。
       */
      /* **跳过数用固定上限**（2026-12-01 三修）。
       *
       * 前三版都错了：
       *   v1 `st.packets.length`       → 缓冲满时 398，要跳 18 秒
       *   v2 `min(120, packets.length)` → 仍多于实际喂入帧
       *   v3 数 NAL                     → 一个 NAL 不等于一帧，算出 79 > 流里 77 帧
       *
       * 根本问题：**自举喂进去多少帧无法准确预知**。
       * 保守设 60（约 2.7 秒）；配合下面的「帧不再增长就清零」保底。
       */
      dec.skipFrames = 60;
    } catch { /* 起不来就退回等待模式 */ }
  }

  return { ok: true, bootstrapped: Boolean(dec.bootstrapped) };
}

/** 停掉常驻解码器。 */
export function stopDecoder(st) {
  if (!st || !st.decoder) return { ok: true, stopped: false };
  const dec = st.decoder;
  st.decoder = null;
  try { dec.proc.stdin.end(); } catch { /* ignore */ }
  try { dec.proc.kill('SIGKILL'); } catch { /* ignore */ }
  return { ok: true, stopped: true, frames: dec.frames };
}

/**
 * 取最新一张 JPEG。
 *
 * 返回的是**内存里的 Buffer**，不落盘 —— 调用方需要文件时自己写。
 * 这样拿一帧只有内存拷贝成本，实测远低于 1ms。
 */
export function latestJpeg(st) {
  // 常驻解码器现在只出灰度（用来算变化量），不出 JPEG。
  // 全尺寸帧统一走 grabJpeg 的按需解码 —— 返回 null 让调用方回退。
  return null;
}

/** 常驻解码器状态 */
export function decoderStats(st) {
  const dec = st && st.decoder;
  if (!dec) return { running: false };
  const sens = st.sensor || [];
  return {
    running: !dec.closed,
    frames: dec.frames,
    needKeyframe: dec.needKeyframe,
    hasFrame: sens.length > 0,
    sensorFrames: sens.length,
    lastMad: sens.length ? sens[sens.length - 1].mad : null,
    // **ageMs 说明不了传感器新鲜度** —— 它用的是解码器活着的时间。
    // 真正的传感器新鲜度看 sensorAgeMs。
    ageMs: dec.latestAt ? Date.now() - dec.latestAt : null,
    sensorAgeMs: sens.length ? Date.now() - sens[sens.length - 1].at : null,
    // 两路帧计数应该 1:1；2x/3x 就是解码器在重复吐帧
    decoderFrames: dec.frames,
    streamFrames: st.frames,
    skipLeft: dec.skipFrames || 0,
    uptimeMs: Date.now() - dec.startedAt,
    stderr: dec.stderr ? dec.stderr.slice(-300) : '',
  };
}

/**
 * 把解析出的包喂给常驻解码器。由 push() 内部调用，不需要外部调。
 *
 * 关键规则：
 *   · config 包（SPS/PPS）**永远先写**，否则解码器没有参数集
 *   · 还没等到关键帧之前，所有 P 帧都扔掉（喂了也解不出）
 *   · 关键帧到达时，先写 config 再写它，然后才进入正常喂流
 */
/*
 * 传感器环：每来一帧 32x32 灰度，算它和上一帧的平均绝对差（MAD），
 * 顺带算一个粗略的「变化都在哪儿」的包围盒。
 *
 * 这是整个「免费时间信号」的地基：25Hz 盯着屏幕，但一个 token 都不花。
 * 后面所有决策（要不要截图、截哪儿、截几张）都从这里来。
 *
 * 内存：每帧存 1024 字节灰度 + 几个数字，100 帧约 110KB。
 */
export const SENSOR_KEEP = 100;      // 约 4 秒 @25fps

function pushSensor(st, gray, dec) {
  if (!st) return;
  if (!st.sensor) st.sensor = [];
  const prev = st.sensor.length ? st.sensor[st.sensor.length - 1] : null;

  // 顺手把亮度统计出来：全 0 = 黑屏（FLAG_SECURE），min==max = 纯色（卡住）
  let sum = 0, min = 255, max = 0;
  for (let k = 0; k < 1024; k += 1) {
    const v = gray[k];
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const mean = Math.round((sum / 1024) * 10) / 10;

  let mad = 0;
  let bbox = null;
  if (prev) {
    let sum = 0;
    let minX = 32, minY = 32, maxX = -1, maxY = -1;
    // 判定「这个像素变了」的阈值：32x32 上 8 灰阶差已经很明显
    const TH = 8;
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const i = y * 32 + x;
        const d = Math.abs(gray[i] - prev.gray[i]);
        sum += d;
        if (d >= TH) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    mad = sum / 1024;
    if (maxX >= 0) bbox = { minX, minY, maxX, maxY };
  }

  st.sensor.push({ at: Date.now(), mad, bbox, mean, min, max, gray });
  if (st.sensor.length > SENSOR_KEEP) st.sensor.shift();
  if (dec) dec.lastMad = mad;
}

/**
 * 最近的变化曲线（给决策用）。
 *
 * 返回的是数值，**不含任何图片** —— 用它决定要不要花 token，本身就是免费的。
 */
export function motion(st, { recent = 25 } = {}) {
  const sens = (st && st.sensor) || [];
  /*
   * **传感器空 ≠ 出错。**
   *
   * scrcpy 只在画面变化时发帧。屏幕一直静止的时候一个包都没有，传感器环自然空。
   * 这时候正确的结论是「没有任何变化」，而不是「探测失败」—— 后者会让调用方
   * 白白回退到昂贵路径。
   */
  if (!sens.length) {
    /*
     * **空要分两种情况，不能一律当"稳定"。**
     *
     *   · 解码器没在跑 → 没数据是正常的（没开这项能力）
     *   · 解码器在跑但传感器空 → **可能坏了**（比如自举失败导致 pushSensor 从不被调用）
     *
     * 原来两种情况都返回 stable:true，于是"传感器坏了"看起来跟"画面静止"一模一样 ——
     * 这种故障最难查。现在用 degraded 标出来。
     */
    const dec = st && st.decoder;
    const running = Boolean(dec && !dec.closed);
    return {
      ok: !(running && dec.frames > 0),
      frames: 0,
      windowFrames: 0,
      peakMad: 0, avgMad: 0, tailMad: 0,
      stable: true,
      changing: false,
      spanMs: 0, fps: null,
      lastBbox: null,
      degraded: running && dec.frames > 0,   // 解码器出过帧但传感器收不到 = 坏了
      hint: running
        ? `解码器已解 ${dec.frames} 帧但传感器是空的 —— 传感器链路可能坏了（看 degraded）`
        : '传感器还没有任何帧（解码器没在跑，或画面一直静止）',
    };
  }
  const win = sens.slice(-recent);
  const mads = win.map((s) => s.mad).filter((v, i) => i > 0 || win.length > 1);
  const peak = mads.length ? Math.max(...mads) : 0;
  const avg = mads.length ? mads.reduce((a, b) => a + b, 0) / mads.length : 0;
  // 用后 1/4 的平均值判断「稳没稳」
  const tail = win.slice(-Math.max(2, Math.ceil(win.length / 4)));
  const tailMad = tail.reduce((a, s) => a + s.mad, 0) / Math.max(1, tail.length);
  return {
    ok: true,
    frames: sens.length,
    windowFrames: win.length,
    peakMad: Math.round(peak * 100) / 100,
    avgMad: Math.round(avg * 100) / 100,
    tailMad: Math.round(tailMad * 100) / 100,
    stable: tailMad < 0.5,
    changing: tailMad >= 0.5,
    spanMs: win.length > 1 ? win[win.length - 1].at - win[0].at : 0,
    /*
     * **帧率必须用 ≥1 秒的窗口算。**
     *
     * socket 的 data 事件是批量到达的（64KB ≈ 64 帧，同一批时间戳只差 0-1ms）。
     * 用 25 帧的跨度算，一碰到批量边界 span 就塌成 173ms → 得出 138fps；
     * 下个窗口正常 → 19-21fps。69/138/21.8/19.2 全是这么来的。
     */
    fps: (() => {
      if (sens.length < 2) return 0;
      const last = sens[sens.length - 1].at;
      // 从最后往前找到第一个 ≥1000ms 之前的帧
      let i = sens.length - 1;
      while (i > 0 && last - sens[i].at < 1000) i -= 1;
      const span = last - sens[i].at;
      if (span < 900 || i === sens.length - 1) return null;   // 窗口不够 1 秒就不给数
      return Math.round(((sens.length - 1 - i) / (span / 1000)) * 10) / 10;
    })(),
    lastBbox: win.length ? win[win.length - 1].bbox : null,
    // 最后一次的亮度：全 0 = 黑屏（FLAG_SECURE），min==max = 纯色（卡住）
    lastMean: win.length ? win[win.length - 1].mean : null,
    lastMin: win.length ? win[win.length - 1].min : null,
    lastMax: win.length ? win[win.length - 1].max : null,
    blackScreen: win.length ? win[win.length - 1].max === 0 : null,
  };
}

/**
 * 变化热力图：最后两帧之间，32×32 每一格的灰度差。
 *
 * ## 为什么需要
 *
 * `bbox` 只给一个包围盒。当画面在大范围里动（比如横屏时的首页、滚动中的长列表），
 * 包围盒会覆盖大半个屏，按面积比例算就「太大、不值得裁」——于是放弃裁切，
 * 退化成全屏缩放，白白丢掉「裁剪 = 1:1 像素」的清晰度红利。
 *
 * 有了热力图就能在大包围盒里**挑一块最值得看的 544² 子区**，
 * 而不是要么裁小的、要么放弃。
 *
 * @returns {Float32Array|null} 长度 1024（32×32 行优先），每格 0-255 的差值
 */
export function changeHeatmap(st) {
  const sens = (st && st.sensor) || [];
  if (sens.length < 2) return null;
  const a = sens[sens.length - 2].gray;
  const b = sens[sens.length - 1].gray;
  if (!a || !b) return null;
  const out = new Float32Array(1024);
  let total = 0;
  for (let i = 0; i < 1024; i += 1) {
    const d = Math.abs(b[i] - a[i]);
    out[i] = d;
    total += d;
  }
  if (total <= 0) return null;
  return out;
}

/**
 * 在变化热力图里找「最密集的一块」。
 *
 * 用滑动窗口累加：格子边长 winCells，找总和最大的位置。
 * 32×32 上找 544² 对应约多少格，由调用方按屏宽换算后传进来。
 *
 * @param {object} st
 * @param {number} winCells 窗口边长（格），1-32
 * @returns {{cx:number, cy:number, score:number}|null} 格子坐标中心 + 该窗口的总变化量
 */
export function densestCellWindow(st, winCells) {
  const hm = changeHeatmap(st);
  if (!hm) return null;
  const k = Math.max(1, Math.min(32, Math.round(winCells)));
  if (k >= 32) return { cx: 16, cy: 16, score: 1 };

  // 先算二维前缀和，滑动窗口就是 O(1)
  const pre = new Float64Array((32 + 1) * (32 + 1));
  for (let y = 0; y < 32; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      pre[(y + 1) * 33 + (x + 1)] = hm[y * 32 + x]
        + pre[y * 33 + (x + 1)]
        + pre[(y + 1) * 33 + x]
        - pre[y * 33 + x];
    }
  }
  const sum = (x0, y0, x1, y1) => pre[(y1 + 1) * 33 + (x1 + 1)]
    - pre[y0 * 33 + (x1 + 1)] - pre[(y1 + 1) * 33 + x0] + pre[y0 * 33 + x0];

  let best = -1;
  let bx = 0;
  let by = 0;
  for (let y = 0; y + k <= 32; y += 1) {
    for (let x = 0; x + k <= 32; x += 1) {
      const v = sum(x, y, x + k - 1, y + k - 1);
      if (v > best) { best = v; bx = x; by = y; }
    }
  }
  if (best <= 0) return null;
  return { cx: bx + k / 2, cy: by + k / 2, score: best };
}

export function feedDecoder(st, pkt, isConfig) {
  const dec = st && st.decoder;
  if (!dec || dec.closed) return;
  const sin = dec.proc.stdin;
  if (!sin || sin.destroyed) return;

  const write = (buf) => {
    if (!buf || !buf.length) return;
    dec.bytesIn += buf.length;
    try { sin.write(buf); } catch { /* ffmpeg 走了就忽略 */ }
  };

  if (isConfig) {
    // 配置包随时可以写，解码器会更新参数集
    write(pkt);
    return;
  }

  if (dec.needKeyframe) {
    if (!pkt.key) return;                 // 还没到关键帧，扔掉
    if (st.config) write(st.config);      // 先给 SPS/PPS
    dec.needKeyframe = false;
  }
  write(pkt.data);
}
