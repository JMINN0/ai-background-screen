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
    private static synchronized String doCreate(int w, int h) {
        if (displayId > 0 && vd != null) {
            return null;   // 已有，直接复用
        }
        try {
            /* **用 SurfaceControl 建屏，不用 DisplayManager**（2026-12-02 改）。
             *
             * DisplayManager.createVirtualDisplay 的问题：
             *   · 传 null Surface → 屏 state OFF
             *   · 传 ImageReader  → 屏 state ON，但 App 画面被画到那个 Surface 上，
             *                       scrcpy 抓出来全黑（实测 9 格全黑）
             *
             * SurfaceControl 只创建 display token，渲染归 SurfaceFlinger，
             * 不会把内容绑到我们给的 Surface 上 —— 这是 scrcpy 能正常抓屏的原因。
             */
            Set<String> before = listDisplayIds();
            ScDisplay scd = new ScDisplay();
            int layerStack = 2000 + (int)(System.currentTimeMillis() % 1000);
            scd.create("dsh-host", w, h, layerStack);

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
                scd.destroy();
                return "建屏后没查到新 displayId";
            }

            scdRef = scd;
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

    /** 当前系统里的 displayId 集合（读 dumpsys 太慢，用 SurfaceControl 的静态表更直接，
     *  但 uid 2000 拿不到，所以退回读 /sys/class/graphics 之外的公开接口 —— 这里用
     *  DisplayManager.getDisplays() 即可。 */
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
            /* 兜底：读 sysfs 不行就返回空，由调用方超时 */
        }
        return ids;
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
        try { if (scdRef != null) { scdRef.destroy(); } } catch (Throwable t) { }
        scdRef = null;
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
