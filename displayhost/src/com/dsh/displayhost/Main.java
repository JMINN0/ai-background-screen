package com.dsh.displayhost;

import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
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

        startHttp(port);
        System.out.println("HOST_LISTEN " + port);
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
        if (displayId > 0 && vd != null) {
            return null;   // 已有，直接复用
        }
        try {
            /* **用 DisplayManager 的静态 createVirtualDisplay**（2026-12-02 改回）。
             *
             * 走过的弯路：
             *   ① SurfaceControl.createDisplay → Android 16 已删除这个方法，
             *      报 NoSuchMethodException（这就是「DisplayHost 一直降级」的原因）
             *   ② DisplayManager 实例方法 → SecurityException: packageName
             *      must match the calling uid（app_process 的包名是 "android"，
             *      而 uid 2000 对应 com.android.shell）
             *   ③ DisplayManager 静态方法 + ImageReader.getSurface()
             *      → 屏 state ON，但 App 画面被画进 ImageReader，
             *        scrcpy 抓出来全黑
             *
             * 现在试的是 ③ 的变体：**传一个不消费内容的 Surface**。
             * 用 SurfaceTexture 但不 attach 到 GL —— 内容被丢弃，
             * 但屏有合法输出目标，所以 state 是 ON。
             */
            Set<String> before = listDisplayIds();

            /* **SurfaceTexture 当输出目标**：
             * 创建一个 SurfaceTexture，默认不会消费任何帧（除非 attach 到 GL 并 updateTexImage）。
             * 这样屏有合法 surface → state ON，但内容不会被我们截走。
             */
            android.graphics.SurfaceTexture st =
                new android.graphics.SurfaceTexture(0);
            st.setDefaultBufferSize(w, h);
            Surface surface = new Surface(st);

            Method m = DisplayManager.class.getDeclaredMethod("createVirtualDisplay",
                    String.class, int.class, int.class, int.class, Surface.class);
            m.setAccessible(true);
            /* **静态方法**：第一个参数 null。
             * 实例版会用 app_process 的 "android" 包名，被系统拒绝。
             */
            VirtualDisplay nvd = (VirtualDisplay) m.invoke(null, "dsh-host", w, h, -1, surface);
            if (nvd == null) {
                return "createVirtualDisplay 返回 null";
            }

            /* 等屏出现（差集） */
            int newId = -1;
            for (int i = 0; i < 25; i++) {
                Thread.sleep(120);
                Set<String> now = listDisplayIds();
                for (String id : now) {
                    if (!before.contains(id) && !id.equals("0")) {
                        newId = Integer.parseInt(id);
                    }
                }
                if (newId > 0) break;
            }
            if (newId <= 0) {
                try { nvd.release(); } catch (Throwable t) { }
                return "建屏后没查到新 displayId";
            }

            surfaceRef = surface;
            stRef = st;
            vd = nvd;
            width = w;
            height = h;
            displayId = newId;
            frameCount = 0;
            return null;
        } catch (Throwable t) {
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
        try { if (vd != null) { vd.setSurface(null); vd.release(); } } catch (Throwable t) { }
        try { if (surfaceRef != null) { surfaceRef.release(); } } catch (Throwable t) { }
        try { if (stRef != null) { stRef.release(); } } catch (Throwable t) { }
        scdRef = null; surfaceRef = null; stRef = null;
        reader = null; vd = null; displayId = -1; width = 0; height = 0; frameCount = 0;
        draining = false;
    }

    private static String statusJson() {
        return "{\"ok\":true,\"displayId\":" + displayId
                + ",\"width\":" + width + ",\"height\":" + height
                + ",\"frames\":" + frameCount
                + ",\"ready\":" + (displayId > 0) + "}";
    }

    private static void startHttp(final int port) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    ServerSocket ss = new ServerSocket(port, 8,
                            InetAddress.getByName("127.0.0.1"));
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
                if (err != null) { body = "{\"ok\":false,\"error\":\"" + esc(err) + "\"}"; code = 500; }
                else body = statusJson();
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
