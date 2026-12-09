package com.dsh.displayhost;

import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.content.Context;
import android.os.Looper;
import android.view.Surface;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.LinkedHashSet;
import java.util.Set;

/**
 * **DisplayHost —— 独立持有虚拟屏的守护进程。**
 *
 * ## 为什么存在
 *
 * 原来虚拟屏由 scrcpy 的 `new_display` 创建，屏的生命周期绑死在 scrcpy 进程上：
 *   · scrcpy 退出 → `VirtualDisplay.release()` → 屏消失
 *   · 客户端断开 → 写 socket 失败(EPIPE) → 异常 → 退出 → 屏消失
 *
 * 于是 daemon 重启、网络抖动、任何让 scrcpy 退出的原因，屏就没了。
 * AI 那边表现为「屏还在但看不到画面」。
 *
 * 这个进程把「持有屏」从 scrcpy 里剥出来：
 *   · 本进程建屏、守着，屏的生命周期只取决于本进程
 *   · scrcpy 用 `display_id=<id>` 连接，只当编码器，不持有屏
 *   · scrcpy 崩了 → 重启重连即可，屏和 App 全都还在
 *
 * ## 三个关键技术点（都是实测踩出来的）
 *
 * 1. **用静态 createVirtualDisplay**（invoke 第一个参数传 null）。
 *    实例版本会用调用者 Context 的包名，而 app_process 下是 "android"，
 *    和 uid 2000 的 com.android.shell 对不上 → SecurityException。
 *
 * 2. **必须传真实 Surface**，不能传 null。
 *    传 null → 屏建出来是 state OFF，screencap 都不认。
 *
 * 3. **必须持续读帧**。ImageReader 缓冲满了会卡住，屏不再更新可能掉回 OFF。
 *
 * ## HTTP 接口
 *
 *   GET  /status            当前状态（displayId / 尺寸 / 是否就绪）
 *   GET  /create?w=720&h=1592  建屏（已有则返回现有的）
 *   GET  /destroy           销毁当前屏
 *   GET  /quit              退出进程
 */
public final class Main {
    private static volatile VirtualDisplay vd;
    private static volatile ImageReader reader;
    private static volatile int displayId = -1;
    private static volatile int width = 0, height = 0;
    private static volatile long frameCount = 0;
    private static volatile boolean draining = false;
    private static ScDisplay scdRef = null;
    private static Surface surfaceRef = null;
    private static VirtualDisplay vdRef2 = null;
    private static HandlerThread createThread = null;
    private static Handler createHandler = null;
    private static Encoder encRef = null;
    private static Decoder decRef = null;
    private static android.graphics.SurfaceTexture stRef = null;
    private static HandlerThread frameThread;

    public static void main(String[] args) {
        int port = 38890;
        int w = 0, h = 0;
        for (String a : args) {
            if (a.startsWith("--port=")) port = Integer.parseInt(a.substring(7));
            else if (a.startsWith("--width=")) w = Integer.parseInt(a.substring(8));
            else if (a.startsWith("--height=")) h = Integer.parseInt(a.substring(9));
        }
        if (Looper.myLooper() == null) Looper.prepareMainLooper();

        try {
            Class<?> atCls = Class.forName("android.app.ActivityThread");
            atCls.getMethod("systemMain").invoke(null);
        } catch (Throwable t) {
            System.out.println("HOST_FAIL init: " + t);
            return;
        }

        // 启动时如果给了尺寸就直接建
        if (w > 0 && h > 0) {
            String err = doCreate(w, h);
            if (err != null) System.out.println("HOST_CREATE_FAIL " + err);
        }

        startSelfWatch();
        /* **绑定成功才算在监听**：失败就明确退出，不要让 HOST_EXIT 空置超时
         * 把真实原因盖掉（2026-12-08 对抗审查指出）。 */
        ServerSocket bound = bindHttp(port);
        if (bound == null) {
            System.out.println("HOST_EXIT 端口 " + port + " 绑定失败，退出");
            return;
        }
        System.out.println("HOST_LISTEN " + port);
        serveHttp(bound);
        Looper.loop();
    }

    /** 建屏。返回 null 表示成功，否则返回错误信息。 */
    /** 当前系统里的 displayId 集合（用 DisplayManagerGlobal.getDisplayIds()）。 */
    private static Set<String> listDisplayIds() {
        Set<String> ids = new LinkedHashSet<>();
        try {
            Class<?> dmg = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Object inst = dmg.getDeclaredMethod("getInstance").invoke(null);
            Method gd = dmg.getDeclaredMethod("getDisplayIds");
            gd.setAccessible(true);
            int[] arr = (int[]) gd.invoke(inst);
            if (arr != null) for (int i : arr) ids.add(String.valueOf(i));
        } catch (Throwable t) {
            /* 兜底：查不到就返回空，由调用方超时 */
        }
        return ids;
    }

    private static synchronized String doCreate(int w, int h) {
        /* **编码器死了要重建**（2026-12-02 修）。
         * 原来只判 vdRef2，会出现「屏在但编码器没了」还复用的死状态。
         */
        /* **判据要精确**（2026-12-02 修，之前一直误判导致降级）。
         *
         * 原来 `encRef != null` 只说明「对象存在」，不能说明「还在工作」。
         * 实测踩到：屏 49 在、进程在、但 encFrames 一直是 0 ——
         * 底层 codec 已经死了，encRef 却不为 null，于是每次都
         * 「复用」一块拿不到画面的屏。
         */
        boolean encOk = encRef != null && encRef.alive();
        if (displayId > 0 && vdRef2 != null && encOk) {
            System.out.println("HOST_REUSE displayId=" + displayId
                + " encFrames=" + encRef.frames());
            return null;   // 屏和编码器都活着，直接复用
        }
        if (displayId > 0) {
            /* 屏在但编码器死了（或从没出过帧）→ 整块重建。
             * 不能只补编码器：屏的渲染目标就是那个编码器的 Surface。 */
            System.out.println("HOST_REBUILD 编码器不健康（encOk=" + encOk
                + " frames=" + (encRef == null ? -1 : encRef.frames()) + "），重建整块屏");
            doDestroy();
        }
        /* **孤儿屏自检**（2026-12-08 加）。
         *
         * listDisplayIds() 以前定义了从来没人调用，所以宿主从不和系统对账。
         * vdRef2 非空但 displayId<=0 的脱节状态（见上面 vdRef2 赋值处的注释）
         * 会让旧屏留在系统里没人认领。这里至少把它报出来，别让它静默堆积。
         */
        if (vdRef2 != null && displayId <= 0) {
            Set<String> ids = listDisplayIds();
            System.out.println("HOST_ORPHAN_SUSPECT vdRef2非空但displayId=" + displayId
                + " 系统屏列表=" + ids);
        }
        /* **必须跑到有 Looper 的线程上**（2026-12-02 踩到）。
         * HTTP 请求处理在普通 Thread 里，没有 Looper，
         * 而 `DisplayManager(Context)` 构造会 createHandler → 抛
         *   RuntimeException: Can't create handler inside thread
         */
        final Object[] res = new Object[1];
        final java.util.concurrent.CountDownLatch latch =
                new java.util.concurrent.CountDownLatch(1);
        final int fw = w, fh = h;
        if (createThread == null) {
            createThread = new HandlerThread("display-create");
            createThread.start();
        }
        createHandler = new Handler(createThread.getLooper());
        createHandler.post(new Runnable() {
            @Override public void run() {
                try { res[0] = doCreateOnLooper(fw, fh); }
                catch (Throwable t) { res[0] = t; }
                finally { latch.countDown(); }
            }
        });
        try { latch.await(40, java.util.concurrent.TimeUnit.SECONDS); }
        catch (InterruptedException e) { return "等待建屏超时"; }

        if (res[0] instanceof Throwable) {
            Throwable t = (Throwable) res[0];
            return t.getClass().getSimpleName() + ": " + String.valueOf(t.getMessage()).split("\n")[0];
        }
        return (String) res[0];
    }

    /** **真正建屏的地方** —— 跑在有 Looper 的 HandlerThread 上。 */
    private static String doCreateOnLooper(int w, int h) {
        try {
            Class<?> atCls = Class.forName("android.app.ActivityThread");
            Object at = atCls.getMethod("systemMain").invoke(null);
            Object sysCtx = atCls.getMethod("getSystemContext").invoke(at);

            /* ① 造 FakeContext */
            Class<?> fakeCls = Class.forName("com.dsh.displayhost.FakeCtx");
            Context fake = (Context) fakeCls
                    .getConstructor(Context.class).newInstance((Context) sysCtx);

            /* ② 用假 Context 构造 DisplayManager 实例 */
            java.lang.reflect.Constructor<?> dmCtor =
                    DisplayManager.class.getDeclaredConstructor(Context.class);
            dmCtor.setAccessible(true);
            DisplayManager dm = (DisplayManager) dmCtor.newInstance(fake);

            /* ③ **先起编码器**，拿它的 input Surface 当渲染目标。
             *
             * 这是 scrcpy 的做法，也是唯一能同时满足两件事的方式：
             *   · 屏有真实渲染目标 → state ON（传 null 会熄屏）
             *   · 画面进编码器 → 不被 Surface 吃掉（传 ImageReader 会吃）
             */
            Encoder enc = new Encoder();
            String encErr = enc.start(w, h);
            if (encErr != null) return "编码器启动失败: " + encErr;
            Surface target = enc.surface();
            if (target == null) return "编码器没给出 Surface";

            /* ④ flags 照抄 scrcpy：0x1CB + SDK 条件补位 */
            int flags = 0x1CB;
            int sdk = android.os.Build.VERSION.SDK_INT;
            if (sdk >= 33) flags |= 0x3C00;
            if (sdk >= 34) flags |= 0x1FC00;
            System.out.println("HOST_FLAGS 0x" + Integer.toHexString(flags) + " sdk=" + sdk);

            /* ⑤ 用编码器 Surface 建屏 */
            VirtualDisplay nvd = dm.createVirtualDisplay("dsh-host", w, h, 320, target, flags);
            if (nvd == null) {
                enc.stop();
                return "createVirtualDisplay 返回 null";
            }

            int newId = nvd.getDisplay().getDisplayId();
            System.out.println("HOST_CREATED displayId=" + newId
                    + " state=" + nvd.getDisplay().getState()
                    + " codec=HEVC");

            vdRef2 = nvd;
            encRef = enc;
            /* **displayId 留到最后写，它是「提交点」**（2026-12-09 对抗审查修正）。
             *
             * 我曾把它提到 vdRef2 旁边，想消灭「vdRef2 有值、displayId 还是 -1」的
             * 脱节窗口。但那样 /status 会在解码器就绪前就报 ready:true 且 width=0，
             * 别的会话据此判尺寸不符 → 降级 scrcpy → 反而又造出两块屏。
             * 正确做法：保持最后写；异常时由 catch 清理半成品。
             */

            /* **不能等编码器出帧**（2026-12-02 修正）。
             *
             * 踩到的坑：我在 create 里等 enc.frames() > 0 再返回，
             * 但那时屏上还没有 App —— 没有画面绘制就没有帧可编码，
             * 等 8 秒也等不到，然后误报失败。
             *
             * 正确的 ready 语义是「编码器配置好了、能接受画面了」，
             * 而不是「已经出过帧了」。出帧要等调用方把 App 投上去。
             */
            System.out.println("HOST_ENC_READY codec=hevc surface=" + (enc.surface() != null));

            /* **解码器必须等屏建好之后才起**（2026-12-02 修时序）。
             *
             * 时序：编码器 → 屏 → App 画面进编码器 → 才产生 CSD(SPS/PPS) → 解码器才能配置
             * 所以不能在 enc.start() 之后立刻起解码器（那时 CSD 还不存在）。
             *
             * 这里异步起：建屏立刻返回（快），解码器在后台等 CSD 然后自己启动。
             */
            final int fw2 = w, fh2 = h;
            Thread decThread = new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        /* 等 CSD 出现（最多 15 秒） */
                        for (int i = 0; i < 150; i++) {
                            Encoder e = encRef;
                            if (e != null && e.csd() != null) break;
                            Thread.sleep(100);
                        }
                        Encoder e = encRef;
                        if (e == null || e.csd() == null) {
                            System.out.println("HOST_DEC_FAIL 等不到 CSD");
                            return;
                        }
                        Decoder dec = new Decoder();
                        Decoder.setSources(
                            new Decoder.PacketSource() {
                                @Override public byte[] poll(long ms) throws InterruptedException {
                                    Encoder ee = encRef;
                                    return ee == null ? null : ee.pollPacket(ms);
                                }
                            },
                            new Decoder.CsdSource() {
                                @Override public java.nio.ByteBuffer get() {
                                    Encoder ee = encRef;
                                    return ee == null ? null : ee.csd();
                                }
                            });
                        String decErr = dec.start(fw2, fh2);
                        if (decErr != null) {
                            System.out.println("HOST_DEC_FAIL " + decErr);
                        } else {
                            decRef = dec;
                            System.out.println("HOST_DEC_OK hevc->rgba async");
                        }
                    } catch (Throwable t) {
                        System.out.println("HOST_DEC_FAIL " + t);
                    }
                }
            }, "dec-init");
            decThread.setDaemon(true);
            decThread.start();


            encRef = enc;
            width = w;
            height = h;
            displayId = newId;   // **提交点**：写下去就代表这块屏可用了
            frameCount = 0;
            return null;
        } catch (Throwable t) {
            /* **异常时清理半成品**：vdRef2/encRef 可能已赋值但 displayId 还没写，
             * 不清理会留下一块「在系统里、宿主不认」的屏，下次建屏再多一块。
             * doDestroy 是 synchronized、同线程可重入（2026-12-09 对抗审查）。 */
            try { if (vdRef2 != null) doDestroy(); } catch (Throwable ignore) { }
            Throwable r = t;
            while (r.getCause() != null && r.getCause() != r) r = r.getCause();
            return r.getClass().getSimpleName() + ": " + String.valueOf(r.getMessage()).split("\n")[0];
        }
    }


    /** 持续读帧，否则 ImageReader 缓冲满了屏不更新。 */
    private static void startDrain() {
        if (draining) return;
        draining = true;
        frameThread = new HandlerThread("drain");
        frameThread.start();
        final Handler fh = new Handler(frameThread.getLooper());
        reader.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
            @Override public void onImageAvailable(ImageReader r) {
                try {
                    Image img = r.acquireLatestImage();
                    if (img != null) img.close();
                    frameCount++;
                } catch (Throwable t) { /* ignore */ }
            }
        }, fh);
    }

    /** 销毁当前屏。 */
    private static synchronized void doDestroy() {
        try { if (reader != null) { reader.setOnImageAvailableListener(null, null); reader.close(); } }
        catch (Throwable t) { }
        try { if (vdRef2 != null) { vdRef2.release(); } } catch (Throwable t) { }
        vdRef2 = null;
        try { if (surfaceRef != null) { surfaceRef.release(); } } catch (Throwable t) { }
        try { if (stRef != null) { stRef.release(); } } catch (Throwable t) { }
        scdRef = null; surfaceRef = null; stRef = null;
        /* **销毁时也要停编码器**（2026-12-02 修）。
         * 原来只停了 VirtualDisplay，编码器还在空转（实测：屏没了但
         * encFrames 一直涨、进程不退，白占 CPU 和内存）。
         */
        try { if (decRef != null) { decRef.stop(); } } catch (Throwable t) { }
        decRef = null;
        try { if (encRef != null) { encRef.stop(); } } catch (Throwable t) { }
        encRef = null;
        reader = null; vd = null; displayId = -1; width = 0; height = 0; frameCount = 0;
        draining = false;
    }

    private static String statusJson() {
        long encFrames = 0, encBytes = 0;
        boolean hasKey = false;
        try {
            if (encRef != null) {
                encFrames = encRef.frames();
                encBytes = encRef.bytes();
                hasKey = encRef.keyFrame() != null;
            }
        } catch (Throwable t) { /* ignore */ }
        return "{\"ok\":true,\"displayId\":" + displayId
                + ",\"width\":" + width + ",\"height\":" + height
                + ",\"frames\":" + frameCount
                + ",\"encFrames\":" + encFrames
                + ",\"encBytes\":" + encBytes
                + ",\"hasKeyFrame\":" + hasKey
                + ",\"codec\":\"hevc\""
                + ",\"decFrames\":" + (decRef != null ? decRef.frames() : 0)
                + ",\"ringPackets\":" + (encRef != null ? encRef.ringCount() : 0)
                + ",\"ringSpanMs\":" + (encRef != null ? encRef.ringSpanMs() : 0)
                /* **ready 必须包含编码器状态**（2026-12-02 修）。
                 * 原来只看 displayId > 0，会出现「屏在但编码器死了」
                 * 仍报 ready:true → 调用方复用一块拿不到画面的屏。
                 */
                /* ready = 屏在 + 编码器健康。**不要求出过帧** ——
                 * 帧要等 App 投上来才有，create 阶段不该等。
                 */
                + ",\"ready\":" + (displayId > 0 && encRef != null && encRef.alive()) + "}";
    }

    /** 屏没了多久就退出进程（避免僵尸）。 */
    private static volatile long emptySince = 0;
    private static final long EMPTY_EXIT_MS = 60 * 1000;

    /** 后台看护：屏被外部销掉后自己退出，别占着内存。 */
    private static void startSelfWatch() {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                while (true) {
                    try {
                        Thread.sleep(5000);
                        if (displayId <= 0) {
                            if (emptySince == 0) emptySince = System.currentTimeMillis();
                            else if (System.currentTimeMillis() - emptySince > EMPTY_EXIT_MS) {
                                System.out.println("HOST_EXIT 空置超时，退出");
                                doDestroy();
                                System.exit(0);
                            }
                        } else {
                            emptySince = 0;
                        }
                    } catch (Throwable e) {
                        try { Thread.sleep(5000); } catch (InterruptedException ie) { break; }
                    }
                }
            }
        }, "self-watch");
        t.setDaemon(true);
        t.start();
    }

    /** 同步绑定端口，成功返回 ServerSocket，失败返回 null。
     *
     * **必须是同步的**（2026-12-08 对抗审查指出）：原来是先起线程再无条件打印
     * "HOST_LISTEN"，绑定失败只在子线程里打 HOST_FAIL。调用方先看到 LISTEN
     * 就以为成功了，实际端口没开 —— 这个假信号骗过排查很久。
     */
    private static ServerSocket bindHttp(int port) {
        try {
            ServerSocket ss = new ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"));
            /* 把实际绑定到的地址打出来：日志说成功但外部看不到时，
             * 要靠这一行区分「绑到别的地址」和「外部查询方式不对」。 */
            System.out.println("HOST_BOUND " + ss.getLocalSocketAddress()
                + " port=" + ss.getLocalPort() + " isBound=" + ss.isBound());
            return ss;
        } catch (Throwable t) {
            System.out.println("HOST_BIND_FAIL " + port + " " + t);
            return null;
        }
    }

    private static void serveHttp(final ServerSocket ss) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    while (true) {
                        final Socket s = ss.accept();
                        new Thread(new Runnable() {
                            @Override public void run() { handle(s); }
                        }).start();
                    }
                } catch (Throwable t) {
                    System.out.println("HOST_FAIL http: " + t);
                }
            }
        }).start();
    }

    private static void handle(Socket s) {
        try {
            BufferedReader br = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"));
            String line = br.readLine();
            if (line == null) { s.close(); return; }
            String body;
            int code = 200;
            String path = line.split(" ").length > 1 ? line.split(" ")[1] : "/";

            if (path.startsWith("/status")) {
                body = statusJson();
            } else if (path.startsWith("/create")) {
                int w = intParam(path, "w", 720);
                int h = intParam(path, "h", 1592);
                String err = doCreate(w, h);
                /* **失败要进日志**：原来只写进 HTTP 响应体，宿主自己的日志里
                 * 什么都没有，事后只剩「HOST_EXIT 空置超时」看不出原因
                 *（2026-12-08 对抗审查指出）。 */
                if (err != null) System.out.println("HOST_CREATE_FAIL http w=" + w + " h=" + h + " " + err);
                if (err != null) { body = "{\"ok\":false,\"error\":\"" + esc(err) + "\"}"; code = 500; }
                else body = statusJson();
            } else if (path.startsWith("/stream.h265")) {
                /* **吐裸 H.265 流给 ffmpeg**（2026-12-02 加）。
                 *
                 * burst 需要「最近 N 秒的帧序列」，用 ffmpeg 解码抽帧。
                 * 这里返回 Annex-B 裸流：所有包直接拼接，ffmpeg 能直接读。
                 *
                 * 参数 ?ms=3000 → 取最近 3 秒
                 */
                int ms = intParam(path, "ms", 3000);
                /* **必须校验请求的是哪块屏**（2026-12-09 真机测试抓到的隐私泄漏）。
                 *
                 * 实测：stop→start 之后，burst 每 9 格拍到的都是用户**主屏**。
                 * 原因就是这个接口不带 displayId、也不校验，只要宿主还活着就返回
                 * 它当前编码的那块 —— 调用方以为拿到的是虚拟屏，其实是别人/主屏。
                 * 现在要求调用方声明 ?display=N，对不上就明确报错，绝不给错画面。
                 */
                int wantDisplay = intParam(path, "display", -1);
                if (wantDisplay > 0 && wantDisplay != displayId) {
                    body = "{\"ok\":false,\"error\":\"display mismatch\",\"want\":" + wantDisplay
                        + ",\"have\":" + displayId + "}";
                    code = 409;
                } else if (wantDisplay <= 0) {
                    body = "{\"ok\":false,\"error\":\"missing display param\"}";
                    code = 400;
                } else {
                Encoder e = encRef;
                if (e == null) {
                    body = "{\"ok\":false,\"error\":\"编码器没在跑\"}";
                    code = 500;
                } else {
                    java.util.List<byte[]> pkts = e.snapshot(ms);
                    byte[] hdrParams = e.paramHeader();
                    int total = hdrParams.length;
                    for (byte[] pkt : pkts) total += pkt.length;
                    java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream(total);
                    try {
                        /* **先把 VPS/SPS/PPS 拼在最前面**（2026-12-02 修）。
                         * 编码器只发一次参数集，环形缓冲会挤掉它；
                         * 不补的话 ffmpeg 报 PPS id out of range 解不出来。
                         */
                        bos.write(hdrParams);
                        for (byte[] pkt : pkts) bos.write(pkt);
                    } catch (Throwable t) { /* ignore */ }
                    byte[] raw = bos.toByteArray();
                    String hdr = "HTTP/1.1 200 OK\r\n"
                            + "Content-Type: application/octet-stream\r\n"
                            + "X-Packets: " + pkts.size() + "\r\n"
                            + "X-Span-Ms: " + e.ringSpanMs() + "\r\n"
                            + "Content-Length: " + raw.length + "\r\n"
                            + "Connection: close\r\n\r\n";
                    OutputStream os = s.getOutputStream();
                    os.write(hdr.getBytes("UTF-8"));
                    os.write(raw);
                    os.flush();
                    s.close();
                    return;   // 已经手写响应，不走下面统一逻辑
                }
                }   // end else (display 校验通过)
            } else if (path.startsWith("/destroy")) {
                doDestroy();
                body = "{\"ok\":true,\"destroyed\":true}";
            } else if (path.startsWith("/quit")) {
                body = "{\"ok\":true,\"bye\":true}";
            } else {
                body = "{\"ok\":false,\"error\":\"unknown path\"}"; code = 404;
            }

            byte[] bytes = body.getBytes("UTF-8");
            OutputStream out = s.getOutputStream();
            out.write(("HTTP/1.1 " + code + (code == 200 ? " OK" : " Error") + "\r\n"
                    + "Content-Type: application/json\r\n"
                    + "Content-Length: " + bytes.length + "\r\n"
                    + "Connection: close\r\n\r\n").getBytes("UTF-8"));
            out.write(bytes);
            out.flush();
            s.close();

            if (path.startsWith("/quit")) {
                doDestroy();
                System.exit(0);
            }
        } catch (Throwable t) {
            try { s.close(); } catch (Throwable t2) { }
        }
    }

    private static int intParam(String path, String key, int def) {
        try {
            int i = path.indexOf(key + "=");
            if (i < 0) return def;
            int j = i + key.length() + 1;
            int k = j;
            while (k < path.length() && Character.isDigit(path.charAt(k))) k++;
            return Integer.parseInt(path.substring(j, k));
        } catch (Throwable t) { return def; }
    }

    private static String esc(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"");
    }
}
