package com.dsh.displayhost;

import android.graphics.Bitmap;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.Handler;
import android.os.HandlerThread;
import android.view.Surface;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

/**
 * **把 HEVC 码流解回画面，输出 JPEG**（2026-12-02 加）。
 *
 * ## 为什么需要
 *
 * DisplayHost 用 MediaCodec 编码器的 Surface 当虚拟屏的渲染目标，
 * 换来两个好处：屏能 state ON、画面不被吃掉。
 *
 * 但代价是画面变成了 H.265 码流。要给 AI 看（截图 / burst 拼图），
 * 得先解回 RGB。这个类就是干这个的。
 *
 * ## 为什么不复用 framesrv
 *
 * framesrv 是「用 ImageReader 镜像别人的屏」。但我们的屏的渲染目标
 * **已经是编码器了** —— 再镜像一次没有意义（内容不在 SurfaceFlinger 的
 * 默认输出上）。
 *
 * 所以直接在 DisplayHost 内部闭环：
 *   屏 → 编码器 → H.265 → 【本类】解码 → ImageReader → JPEG
 *
 * 好处：一块屏一个进程，没有跨进程传输，故障点最少。
 */
final class Decoder {
    private MediaCodec dec;
    private Surface outSurface;
    private ImageReader imgReader;
    private HandlerThread th;
    private volatile Bitmap latest;
    private final Object lock = new Object();
    private volatile long frameCount = 0;
    private volatile boolean started = false;
    private int width, height;

    String start(int w, int h) {
        try {
            width = w; height = h;

            MediaFormat fmt = MediaFormat.createVideoFormat(
                    MediaFormat.MIMETYPE_VIDEO_HEVC, w, h);
            /* **必须带 CSD**（SPS/PPS），否则解不出一帧。
             * 编码器在 INFO_OUTPUT_FORMAT_CHANGED 时才给出 csd-0，
             * 所以这里要等一下。 */
            System.out.println("DEC_WAIT_CSD");
            java.nio.ByteBuffer csd = null;
            for (int i = 0; i < 100; i++) {
                csd = csdSrc == null ? null : csdSrc.get();
                if (csd != null) break;
                Thread.sleep(100);
            }
            if (csd == null) return "等不到 CSD（SPS/PPS），解码器无法启动";
            csd.rewind();
            fmt.setByteBuffer("csd-0", csd);
            System.out.println("DEC_GOT_CSD " + csd.remaining() + " bytes");

            /* **解码输出到 ImageReader**，这样能直接拿 BufferedImage 转 JPEG。
             * 用 Surface 模式（COLOR_FormatSurface）性能最好。
             */
            imgReader = ImageReader.newInstance(w, h, android.graphics.PixelFormat.RGBA_8888, 3);
            outSurface = imgReader.getSurface();

            dec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_HEVC);
            dec.configure(fmt, outSurface, null, 0);
            dec.start();

            th = new HandlerThread("dec");
            th.start();
            imgReader.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
                @Override public void onImageAvailable(ImageReader r) {
                    try {
                        Image img = r.acquireLatestImage();
                        if (img == null) return;
                        try {
                            latest = imageToBitmap(img);
                            frameCount++;
                        } finally { img.close(); }
                    } catch (Throwable t) { /* ignore */ }
                }
            }, new Handler(th.getLooper()));

            startFeed();
            return null;
        } catch (Throwable t) {
            return t.getClass().getSimpleName() + ": " + String.valueOf(t.getMessage()).split("\n")[0];
        }
    }

    /** 从编码器取帧喂给解码器。 */
    private void startFeed() {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                while (dec != null) {
                    try {
                        int idx = dec.dequeueInputBuffer(10000);
                        if (idx < 0) continue;
                        ByteBuffer ib = dec.getInputBuffer(idx);
                        if (ib == null) continue;
                        ib.clear();
                        /* 从 Encoder 拿最新码流 */
                        byte[] pkt = pktSrc == null ? null : pktSrc.poll(50);
                        if (pkt == null || pkt.length == 0) {
                            dec.queueInputBuffer(idx, 0, 0, 0, 0);
                            continue;
                        }
                        /* **必须先喂一个关键帧（IDR）**，否则解码器没有参考帧，
                         * 后面所有帧都解不出来（实测：decFrames 一直 0）。
                         *
                         * 判断方式：H.265 NAL 头，type 在 (b0>>1)&0x3F。
                         *   VPS=32, SPS=33, PPS=34, IDR=19/20/21
                         * 前几种都是「能起解码」的。
                         */
                        if (!started) {
                            if (pkt.length < 2) { dec.queueInputBuffer(idx, 0, 0, 0, 0); continue; }
                            int nalType = (pkt[0] >> 1) & 0x3F;
                            boolean canStart = (nalType == 32 || nalType == 33
                                    || nalType == 34 || nalType == 19
                                    || nalType == 20 || nalType == 21);
                            if (!canStart) {
                                dec.queueInputBuffer(idx, 0, 0, 0, 0);
                                continue;   // 丢掉，等关键帧
                            }
                            started = true;
                            System.out.println("DEC_START_FROM_NAL " + nalType);
                        }
                        ib.put(pkt);
                        dec.queueInputBuffer(idx, 0, pkt.length, 0, 0);

                        int oi = dec.dequeueOutputBuffer(info, 5000);
                        if (oi >= 0) dec.releaseOutputBuffer(oi, true);
                    } catch (Throwable e) {
                        if (dec == null) break;
                        try { Thread.sleep(20); } catch (InterruptedException ie) { break; }
                    }
                }
            }
        }, "dec-feed");
        t.setDaemon(true);
        t.start();
    }

    /* 由 Main 注入 —— 避免循环依赖 */
    static interface PacketSource { byte[] poll(long ms) throws InterruptedException; }
    static interface CsdSource { java.nio.ByteBuffer get(); }
    private static PacketSource pktSrc = null;
    private static CsdSource csdSrc = null;
    static void setSources(PacketSource p, CsdSource c) { pktSrc = p; csdSrc = c; }

    /** 把 Image 转 Bitmap。 */
    private Bitmap imageToBitmap(Image img) {
        Image.Plane[] planes = img.getPlanes();
        if (planes.length == 0) return null;
        ByteBuffer buf = planes[0].getBuffer();
        int rowStride = planes[0].getRowStride();
        int pixelStride = planes[0].getPixelStride();
        int w = img.getWidth(), h = img.getHeight();
        int rowPadding = rowStride - pixelStride * w;
        Bitmap bmp = Bitmap.createBitmap(w + rowPadding / pixelStride, h, Bitmap.Config.ARGB_8888);
        buf.rewind();
        bmp.copyPixelsFromBuffer(buf);
        return Bitmap.createBitmap(bmp, 0, 0, w, h);
    }

    Bitmap latest() { return latest; }
    long frames() { return frameCount; }

    void stop() {
        try { if (dec != null) { dec.stop(); dec.release(); } } catch (Throwable t) { }
        dec = null;
        try { if (imgReader != null) imgReader.close(); } catch (Throwable t) { }
        imgReader = null;
        try { if (outSurface != null) outSurface.release(); } catch (Throwable t) { }
        outSurface = null;
        try { if (th != null) th.quitSafely(); } catch (Throwable t) { }
    }
}
