package com.dsh.displayhost;

import android.os.Looper;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.view.Surface;
import java.lang.reflect.Method;

/**
 * **DisplayHost —— 建一块「不依赖 scrcpy 进程」的持久虚拟屏。**
 *
 * ## 关键发现
 *
 * `DisplayManager` 有两个 createVirtualDisplay：
 *   · **静态**（隐藏 API）：`static createVirtualDisplay(name, w, h, displayIdToMirror, surface)`
 *     → 内部用系统 Context（包名 com.android.shell，和 uid 2000 匹配）→ **能过权限检查**
 *   · **实例**（公开 API）：`createVirtualDisplay(name, w, h, dpi, surface, flags)`
 *     → 用调用者 Context（app_process 下是 "android"）→ **SecurityException**
 *
 * framesrv 用的是静态那个，所以它能成功。
 *
 * ## 静态版本的限制
 *
 * 它的 flags 固定为 0，且第 4 个参数是 displayIdToMirror：
 *   · 传真实 displayId → 镜像那个屏
 *   · 传 -1 → 建独立屏，但**类型是 FLAG_PRIVATE**
 *
 * 所以这条路能建出「持久屏」，但默认 private。
 * 需要在建完之后用别的方式提升能力，或者接受 private。
 */
public final class Main {
    private static VirtualDisplay vd;

    public static void main(String[] args) {
        int w = 720, h = 1592;
        String name = "dsh-host";
        for (String a : args) {
            if (a.startsWith("--width=")) w = Integer.parseInt(a.substring(8));
            else if (a.startsWith("--height=")) h = Integer.parseInt(a.substring(9));
            else if (a.startsWith("--name=")) name = a.substring(7);
        }
        if (Looper.myLooper() == null) Looper.prepareMainLooper();

        try {
            Class<?> atCls = Class.forName("android.app.ActivityThread");
            Object at = atCls.getMethod("systemMain").invoke(null);
            /* 静态版本不需要 Context，但 systemMain 要调一次来初始化 */
            System.out.println("HOST_INIT at=" + (at != null));

            /* **静态版本**：invoke 第一个参数传 null */
            Method m = DisplayManager.class.getDeclaredMethod("createVirtualDisplay",
                    String.class, int.class, int.class, int.class, Surface.class);
            m.setAccessible(true);
            vd = (VirtualDisplay) m.invoke(null, name, w, h, -1, (Surface) null);
            if (vd == null) { System.out.println("HOST_FAIL vd null"); return; }

            int id = vd.getDisplay().getDisplayId();
            System.out.println("HOST_OK displayId=" + id + " " + w + "x" + h);
            Looper.loop();
        } catch (Throwable t) {
            Throwable r = t; while (r.getCause() != null && r.getCause() != r) r = r.getCause();
            System.out.println("HOST_FAIL " + r.getClass().getName() + ": "
                    + String.valueOf(r.getMessage()).split("\n")[0]);
        }
    }
}
