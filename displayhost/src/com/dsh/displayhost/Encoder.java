package com.dsh.displayhost;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.view.Surface;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

/**
 * **H.265 (HEVC) 编码器 —— 给虚拟屏当渲染目标**（2026-12-02 加）。
 *
 * ## 为什么必须自己编码
 *
 * 用 `DisplayManager` 建虚拟屏时，必须给一个**真实的 Surface** 当渲染目标，
 * 否则屏建出来是 `state OFF`（实测：传 null → 屏立刻熄，投 App 无反应）。
 *
 * 但传 `ImageReader` / `SurfaceTexture` 当渲染目标，画面就会被吃进那个 Surface，
 * 后续 scrcpy 或 framesrv 都抓不到（实测：9 格全黑）。
 *
 * **scrcpy 的解法**：传 MediaCodec 编码器的 input Surface。
 * 画面进编码器 → 变成 H.264/H.265 码流 → 消费者解码后就能看到画面。
 * 这样屏有真实渲染目标（state ON），画面也不丢。
 *
 * ## 为什么用 H.265 而不是 H.264
 *
 * 实测这台设备的硬件编码器：
 *   · c2.qti.hevc.encoder       ← 高通硬件 HEVC
 *   · c2.qti.hevc.encoder.cq    ← 恒质量模式
 *   · c2.qti.avc.encoder        ← 高通硬件 H.264
 *
 * 同画质下 H.265 码率约为 H.264 的 50-60%。对我们这个场景：
 *   · 帧数据小 → burst 拼图更快、内存占用低
 *   · 后台长时间跑不容易把系统打爆（今天卡死过一次）
 *
 * ## 输出格式
 *
 * 裸 Annex-B 码流（和 scrcpy 一样的封装方式）：
 *   每帧 = [u32 长度][H.265 数据]，通过 HTTP 逐帧吐出去。
 */
final class Encoder {
    private static final String MIME = MediaFormat.MIMETYPE_VIDEO_HEVC;   // H.265
    private static final int BITRATE = 4 * 1024 * 1024;   // 4Mbps，720p 足够
    private static final int FPS = 30;
    private static final int I_FRAME_INTERVAL = 2;        // 2 秒一个关键帧

    private MediaCodec codec;
    private Surface inputSurface;
    private int width, height;

    /** 最近一个关键帧（新消费者接入时先给它，否则解不出画面）*/
    private byte[] lastKeyFrame = null;
    /** 累计编码帧数（诊断用）*/
    private volatile long frameCount = 0;
    private volatile long totalBytes = 0;
    /** 编码器进入不可恢复故障时置 true（防 alive() 假绿）*/
    private volatile boolean failed = false;
    private volatile String failReason = null;

    /**
     * 启动编码器。
     * @return null 表示成功，否则是错误信息
     */
    String start(int w, int h) {
        failed = false;
        failReason = null;
        try {
            width = w;
            height = h;

            MediaFormat fmt = MediaFormat.createVideoFormat(MIME, w, h);
            fmt.setInteger(MediaFormat.KEY_COLOR_FORMAT,
                    MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
            fmt.setInteger(MediaFormat.KEY_BIT_RATE, BITRATE);
            fmt.setInteger(MediaFormat.KEY_FRAME_RATE, FPS);
            fmt.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, I_FRAME_INTERVAL);
            /* **实时模式**：告诉编码器不要为了压缩率攒帧，立刻出码流。
             * 虚拟屏交互需要低延迟，这个很重要。 */
            fmt.setInteger(MediaFormat.KEY_LATENCY, 0);
            try {
                fmt.setInteger(MediaFormat.KEY_PRIORITY, 0);   // 0 = realtime
            } catch (Throwable t) { /* 老平台没有这个 key */ }

            codec = MediaCodec.createEncoderByType(MIME);
            codec.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            inputSurface = codec.createInputSurface();
            codec.start();

            startDrainLoop();

            /* **主动等 CSD 出现**（2026-12-02 修时序问题）。
             * 编码器的 format（含 SPS/PPS）要等第一个关键帧编码完才产生。
             * 原来解码器在 start 之后立刻要 CSD，等不到就失败。
             * 现在在这里等，最多 5 秒。
             */
            for (int i = 0; i < 50 && csd0 == null; i++) {
                Thread.sleep(100);
            }
            System.out.println("ENC_CSD " + (csd0 == null ? "MISS" : "OK " + csd0.remaining()));
            return null;
        } catch (Throwable t) {
            failed = true;
            failReason = t.getClass().getSimpleName() + ": " + String.valueOf(t.getMessage()).split("\n")[0];
            try { if (codec != null) { codec.stop(); codec.release(); } } catch (Throwable ignore) { }
            codec = null;
            try { if (inputSurface != null) inputSurface.release(); } catch (Throwable ignore) { }
            inputSurface = null;
            return failReason;
        }
    }

    /** 给 createVirtualDisplay 用的渲染目标。 */
    Surface surface() {
        return inputSurface;
    }

    long frames() { return frameCount; }

    /** **编码器还活着吗**（2026-12-02 加，2026-12-23 补 failed 标志）。
     *
     * 判据：未进入不可恢复故障、codec 对象非空、inputSurface 有效。
     */
    boolean alive() {
        if (failed || codec == null || inputSurface == null) return false;
        /* isReleased() 是 API 30+ 的，但 android-30.jar 里可能没有，
         * 用 isValid() 替代（API 1 就有）。 */
        try { return inputSurface.isValid(); } catch (Throwable t) { return false; }
    }
    boolean isFailed() { return failed; }
    String failReason() { return failReason; }
    long bytes() { return totalBytes; }
    byte[] keyFrame() { return lastKeyFrame; }

    /* ═══ **带时间戳的环形缓冲**（2026-12-02 加）═══
     *
     * burst（多帧拼图）需要「最近 N 秒的帧序列」，不是单帧。
     * 这个环形缓冲保存最近几秒的包，每个带相对时间戳，
     * Node 侧取走之后用 ffmpeg 按时间均匀抽帧。
     *
     * 容量按 60fps × 10 秒 = 600 包算，实际 30fps 下够 20 秒。
     */
    static final int RING_CAP = 1200;
    private final java.util.LinkedList<long[]> ringTs = new java.util.LinkedList<>();  // [tsMs, len]
    private final java.util.LinkedList<byte[]> ringData = new java.util.LinkedList<>();
    private final Object ringLock = new Object();
    private long firstTs = 0;

    /** 取最近 ms 毫秒内的所有包（按时间顺序），**从关键帧开始**。
     *
     * 为什么必须从关键帧开始（2026-12-02 踩到）：
     *   ffmpeg 从中间帧开始解会报 `PPS id out of range` —— 没有 SPS/PPS
     *   参考帧，后面所有帧都解不出来。
     *
     * 所以往前找最近的一个关键帧，从它开始截取。
     */
    java.util.List<byte[]> snapshot(long sinceMs) {
        java.util.List<byte[]> out = new java.util.ArrayList<>();
        synchronized (ringLock) {
            long cutoff = System.currentTimeMillis() - sinceMs;
            /* ① 先找 cutoff 之后第一个关键帧的下标 */
            int startIdx = -1;
            for (int i = 0; i < ringTs.size(); i++) {
                if (ringTs.get(i)[0] < cutoff) continue;
                if (isKeyPacket(ringData.get(i))) { startIdx = i; break; }
            }
            /* ② 没找到就往回找 cutoff 之前最近的关键帧 */
            if (startIdx < 0) {
                for (int i = ringTs.size() - 1; i >= 0; i--) {
                    if (isKeyPacket(ringData.get(i))) { startIdx = i; break; }
                }
            }
            if (startIdx < 0) return out;   // 一个关键帧都没有，返回空
            for (int i = startIdx; i < ringTs.size(); i++) out.add(ringData.get(i));
        }
        return out;
    }

    /** 判断一个包是不是关键帧起始（H.265 NAL type）。
     *
     * **必须跳过 Annex-B 起始码再读 NAL 头**（2026-12-02 踩到）。
     * 实测编码器输出：
     *   00 00 00 01 40 01 0c 01   ← VPS
     *   ^^起始码^^^ ^^NAL头
     *   0x40 >> 1 & 0x3F = 32 = VPS
     *
     * 原来直接读 pkt[0]（= 0x00）算出来 type=0，永远判不中关键帧。
     */
    private static boolean isKeyPacket(byte[] pkt) {
        if (pkt == null || pkt.length < 6) return false;
        int off = 0;
        /* 跳过 4 字节起始码（00 00 00 01）或 3 字节（00 00 01） */
        if (pkt[0] == 0 && pkt[1] == 0 && pkt[2] == 0 && pkt[3] == 1) off = 4;
        else if (pkt[0] == 0 && pkt[1] == 0 && pkt[2] == 1) off = 3;
        if (pkt.length <= off + 1) return false;
        int t = (pkt[off] >> 1) & 0x3F;
        /* VPS(32) / SPS(33) / PPS(34) / IDR(19/20/21) 都算可起点 */
        return t == 32 || t == 33 || t == 34 || t == 19 || t == 20 || t == 21;
    }

    /** 缓冲里有多少包 / 覆盖多少毫秒。 */
    int ringCount() { synchronized (ringLock) { return ringData.size(); } }
    long ringSpanMs() {
        synchronized (ringLock) {
            if (ringTs.isEmpty()) return 0;
            return System.currentTimeMillis() - ringTs.get(0)[0];
        }
    }

    private int _dbgCount = 0;
    /* **保存 VPS/SPS/PPS**（2026-12-02 修）。
     *
     * 实测：编码器只在最开始发一次参数集，之后全是 IDR/TRAIL。
     * 环形缓冲会把它挤掉，导致取出来的流没有 SPS/PPS，
     * ffmpeg 报 `PPS id out of range` 解不出来。
     *
     * 现在：按 NAL 类型分别存，输出流时永远拼在最前面。
     */
    private volatile byte[] paramVPS = null;
    private volatile byte[] paramSPS = null;
    private volatile byte[] paramPPS = null;

    private void captureParams(byte[] data) {
        /* 一个包可能包含多个 NAL，逐个扫 */
        int i = 0;
        while (i < data.length - 5) {
            if (data[i] == 0 && data[i+1] == 0 && data[i+2] == 0 && data[i+3] == 1) {
                int t = (data[i+4] >> 1) & 0x3F;
                if (t == 32 || t == 33 || t == 34) {
                    /* 从起始码到下一个起始码（或包尾） */
                    int end = data.length;
                    for (int j = i + 4; j < data.length - 4; j++) {
                        if (data[j] == 0 && data[j+1] == 0 && data[j+2] == 0 && data[j+3] == 1) {
                            end = j; break;
                        }
                    }
                    byte[] nal = new byte[end - i];
                    System.arraycopy(data, i, nal, 0, end - i);
                    if (t == 32) paramVPS = nal;
                    else if (t == 33) paramSPS = nal;
                    else paramPPS = nal;
                    i = end;
                    continue;
                }
                i += 4;
            } else {
                i++;
            }
        }
    }

    /** 参数集是否齐了。 */
    boolean hasParams() { return paramVPS != null && paramSPS != null && paramPPS != null; }

    /** 输出时拼在最前面的头。 */
    byte[] paramHeader() {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        try {
            if (paramVPS != null) bos.write(paramVPS);
            if (paramSPS != null) bos.write(paramSPS);
            if (paramPPS != null) bos.write(paramPPS);
        } catch (Throwable t) { /* ignore */ }
        return bos.toByteArray();
    }

    private void pushRing(byte[] data) {
        captureParams(data);
        long now = System.currentTimeMillis();
        /* 诊断：打印前 3 个包的头部，确认是 Annex-B 还是 AVCC */
        if (_dbgCount < 3 && data.length >= 8) {
            _dbgCount++;
            StringBuilder sb = new StringBuilder("ENC_PKT[" + _dbgCount + "] len=" + data.length + " head=");
            for (int k = 0; k < Math.min(8, data.length); k++) {
                sb.append(String.format("%02x ", data[k]));
            }
            System.out.println(sb.toString());
        }
        synchronized (ringLock) {
            ringData.addLast(data);
            ringTs.addLast(new long[]{now, data.length});
            while (ringData.size() > RING_CAP) {
                ringData.removeFirst();
                ringTs.removeFirst();
            }
        }
    }

    /** 编码器输出的 CSD（SPS/PPS），仅用于启动就绪观测。 */
    private volatile java.nio.ByteBuffer csd0 = null;
    java.nio.ByteBuffer csd() { return csd0; }

    private static final int MAX_DRAIN_ERRORS = 10;

    /** 后台线程：不停取编码输出，存到 ring buffer / 关键帧缓存。 */
    private void startDrainLoop() {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                int consecutiveErrors = 0;
                while (codec != null && !failed) {
                    try {
                        int idx = codec.dequeueOutputBuffer(info, 10000);   // 10ms
                        if (idx >= 0) {
                            consecutiveErrors = 0;
                            ByteBuffer buf = codec.getOutputBuffer(idx);
                            if (buf != null && info.size > 0) {
                                byte[] data = new byte[info.size];
                                buf.position(info.offset);
                                buf.get(data);
                                totalBytes += data.length;
                                frameCount++;
                                /* 关键帧（IDR）存起来，给新接入的消费者 */
                                boolean isKey = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                                if (isKey) lastKeyFrame = data;
                                pushRing(data);
                            }
                            codec.releaseOutputBuffer(idx, false);
                        } else if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                            consecutiveErrors = 0;
                            MediaFormat of = codec.getOutputFormat();
                            System.out.println("ENC_FORMAT " + of);
                            try {
                                if (of.containsKey("csd-0")) csd0 = of.getByteBuffer("csd-0");
                                else if (of.containsKey("csd-1")) csd0 = of.getByteBuffer("csd-1");
                            } catch (Throwable t) { /* ignore */ }
                        }
                    } catch (MediaCodec.CodecException ce) {
                        if (codec == null) break;
                        if (!ce.isRecoverable() && !ce.isTransient()) {
                            failed = true;
                            failReason = "CodecException: " + ce.getDiagnosticInfo();
                            System.out.println("ENC_FATAL " + failReason);
                            break;
                        }
                        consecutiveErrors++;
                        System.out.println("ENC_CODEC_ERR(" + consecutiveErrors + ") transient=" + ce.isTransient() + " recoverable=" + ce.isRecoverable());
                        if (consecutiveErrors >= MAX_DRAIN_ERRORS) {
                            failed = true;
                            failReason = "CodecException repeated " + consecutiveErrors + "x";
                            System.out.println("ENC_FATAL " + failReason);
                            break;
                        }
                        try { Thread.sleep(20); } catch (InterruptedException ie) { break; }
                    } catch (Throwable e) {
                        if (codec == null) break;
                        consecutiveErrors++;
                        System.out.println("ENC_DRAIN_ERR(" + consecutiveErrors + ") " + e.getClass().getSimpleName() + ": " + e.getMessage());
                        if (consecutiveErrors >= MAX_DRAIN_ERRORS) {
                            failed = true;
                            failReason = e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage()).split("\n")[0];
                            System.out.println("ENC_FATAL " + failReason);
                            break;
                        }
                        try { Thread.sleep(20); } catch (InterruptedException ie) { break; }
                    }
                }
            }
        }, "enc-drain");
        t.setDaemon(true);
        t.start();
    }

    void stop() {
        try { if (codec != null) { codec.stop(); codec.release(); } } catch (Throwable t) { }
        codec = null;
        try { if (inputSurface != null) inputSurface.release(); } catch (Throwable t) { }
        inputSurface = null;
        failed = false;
        failReason = null;
    }
}
