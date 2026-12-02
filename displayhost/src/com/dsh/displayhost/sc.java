package com.dsh.displayhost;

import android.os.IBinder;
import android.view.Surface;
import java.lang.reflect.Method;

/**
 * **用 SurfaceControl 建/管虚拟屏**（scrcpy 走的就是这条路）。
 *
 * ## 为什么不用 DisplayManager.createVirtualDisplay
 *
 * 实测对比（2026-12-02）：
 *   · 传 null Surface  → 屏 state OFF，screencap 报 "Display Id is not valid"
 *   · 传 ImageReader   → 屏 state ON，但 **App 的画面被画到那个 ImageReader 上**，
 *                        scrcpy 抓出来全黑，framesrv 镜像也几乎全黑
 *
 * SurfaceControl 这条路不一样：它只创建一个 display token，
 * 渲染完全交给 SurfaceFlinger，不会把内容绑到我给的任何 Surface 上。
 * 所以 scrcpy 才能正常抓到画面。
 *
 * ## 流程（AOSP + scrcpy 反编译确认）
 *
 *   1. `SurfaceControl.createDisplay(name, secure)` → IBinder token
 *   2. `SurfaceControl.openTransaction()`
 *   3. `SurfaceControl.setDisplaySurface(token, surface)`  ← surface 传 null 也行
 *   4. `SurfaceControl.setDisplayProjection(token, rotation, viewport, frame)`
 *   5. `SurfaceControl.closeTransaction()`
 */
final class ScDisplay {
    private Object token;          // IBinder display token
    private Method mOpenTx, mCloseTx, mSetSurface, mSetProjection, mSetLayerStack;

    /** 建一块 display。返回 displayId，失败抛异常。 */
    int create(String name, int w, int h, int layerStack) throws Exception {
        Class<?> sc = Class.forName("android.view.SurfaceControl");

        Method createDisplay = sc.getDeclaredMethod("createDisplay", String.class, boolean.class);
        createDisplay.setAccessible(true);
        token = createDisplay.invoke(null, name, false);
        if (token == null) throw new IllegalStateException("createDisplay 返回 null");

        mOpenTx = sc.getDeclaredMethod("openTransaction");
        mOpenTx.setAccessible(true);
        mCloseTx = sc.getDeclaredMethod("closeTransaction");
        mCloseTx.setAccessible(true);

        /* setDisplaySurface(IBinder token, Surface surface) —— surface 传 null */
        try {
            mSetSurface = sc.getDeclaredMethod("setDisplaySurface", IBinder.class, Surface.class);
        } catch (NoSuchMethodException e) {
            mSetSurface = sc.getDeclaredMethod("setDisplaySurface", IBinder.class, long.class);
        }
        mSetSurface.setAccessible(true);

        /* setDisplayProjection(IBinder token, int orientation, Rect layerStackRect, Rect displayRect) */
        mSetProjection = sc.getDeclaredMethod("setDisplayProjection", IBinder.class, int.class,
                android.graphics.Rect.class, android.graphics.Rect.class);
        mSetProjection.setAccessible(true);

        /* setDisplayLayerStack(IBinder token, int layerStack) */
        mSetLayerStack = sc.getDeclaredMethod("setDisplayLayerStack", IBinder.class, int.class);
        mSetLayerStack.setAccessible(true);

        /* 开一个 transaction 设好参数 */
        mOpenTx.invoke(null);
        try {
            try {
                mSetSurface.invoke(null, token, (Surface) null);
            } catch (Throwable t) {
                mSetSurface.invoke(null, token, 0L);
            }
            android.graphics.Rect viewport = new android.graphics.Rect(0, 0, w, h);
            android.graphics.Rect frame = new android.graphics.Rect(0, 0, w, h);
            mSetProjection.invoke(null, token, 0, viewport, frame);
            mSetLayerStack.invoke(null, token, layerStack);
        } finally {
            mCloseTx.invoke(null);
        }

        return getDisplayId();
    }

    /** 从 token 或系统里查出 displayId。 */
    int getDisplayId() throws Exception {
        Class<?> sc = Class.forName("android.view.SurfaceControl");
        /* StaticDisplayInfo / getDisplayInfo 系列在不同版本不一样，
         * 兜底：用 dumpsys 之外的方式 -- 直接调用 getDisplayToken 的映射。
         * 实务上我们建完立刻查 get-displays 的差集更可靠，所以这里先返回 -1，
         * 由调用方（runner）负责查出真实 id。
         */
        return -1;
    }

    void destroy() {
        if (token == null) return;
        try {
            Class<?> sc = Class.forName("android.view.SurfaceControl");
            Method destroy = sc.getDeclaredMethod("destroyDisplay", IBinder.class);
            destroy.setAccessible(true);
            destroy.invoke(null, token);
        } catch (Throwable t) { /* ignore */ }
        token = null;
    }
}
