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

    /**
     * 启动编码器。
     * @return null 表示成功，否则是错误信息
     */
    String start(int w, int h) {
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
            return t.getClass().getSimpleName() + ": " + String.valueOf(t.getMessage()).split("\n")[0];
        }
    }

    /** 给 createVirtualDisplay 用的渲染目标。 */
    Surface surface() {
        return inputSurface;
    }

    long frames() { return frameCount; }
    long bytes() { return totalBytes; }
    byte[] keyFrame() { return lastKeyFrame; }

    /** **码流队列**（给 Decoder 按顺序喂）。
     * 解码器必须收到完整连续流，不能跳帧 —— 只存最新包解不出来。
     */
    private final java.util.concurrent.LinkedBlockingQueue<byte[]> packetQueue =
            new java.util.concurrent.LinkedBlockingQueue<>(200);
    byte[] pollPacket(long ms) throws InterruptedException {
        return packetQueue.poll(ms, java.util.concurrent.TimeUnit.MILLISECONDS);
    }

    /** 编码器输出的 CSD（SPS/PPS），解码前必须喂给解码器。 */
    private volatile java.nio.ByteBuffer csd0 = null;
    java.nio.ByteBuffer csd() { return csd0; }

    /** 后台线程：不停取编码输出，存到 ring buffer / 关键帧缓存。 */
    private void startDrainLoop() {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                while (codec != null) {
                    try {
                        int idx = codec.dequeueOutputBuffer(info, 10000);   // 10ms
                        if (idx >= 0) {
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
                                try { packetQueue.offer(data); } catch (Throwable t) { /* 满了丢 */ }
                            }
                            codec.releaseOutputBuffer(idx, false);
                        } else if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                            MediaFormat of = codec.getOutputFormat();
                            System.out.println("ENC_FORMAT " + of);
                            /* **存 CSD**：H.265 的 SPS/PPS 在 csd-0 里，
                             * 解码器建好后必须先喂它，否则一帧都解不出。 */
                            try {
                                if (of.containsKey("csd-0")) csd0 = of.getByteBuffer("csd-0");
                                else if (of.containsKey("csd-1")) csd0 = of.getByteBuffer("csd-1");
                            } catch (Throwable t) { /* ignore */ }
                        }
                    } catch (Throwable e) {
                        if (codec == null) break;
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
    }
}
