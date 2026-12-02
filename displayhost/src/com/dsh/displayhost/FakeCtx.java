package com.dsh.displayhost;

import android.content.Context;
import android.content.ContextWrapper;

/**
 * **假 Context —— 只为了骗过包名检查**（2026-12-02 加）。
 *
 * ## 为什么需要
 *
 * `DisplayManager.createVirtualDisplay()` 内部会把
 * `mContext.getOpPackageName()` 传给系统，而系统会校验：
 *   「packageName 必须匹配调用者的 uid」
 *
 * 在 app_process 里，用 `ActivityThread.systemMain().getSystemContext()`
 * 拿到的 Context，包名是 **"android"**；而我们的 uid 是 2000，
 * 对应包名是 **"com.android.shell"** —— 对不上，于是：
 *   SecurityException: packageName must match the calling uid
 *
 * scrcpy 也遇到同样的问题，它的解法是造一个 FakeContext：
 *   `com/genymobile/scrcpy/FakeContext.java`
 * 重写 `getPackageName()` / `getOpPackageName()` 返回 "com.android.shell"，
 * 然后用反射 `DisplayManager.class.getDeclaredConstructor(Context.class)`
 * 构造一个**绑定到这个假 Context 的 DisplayManager 实例**。
 *
 * 我们照抄这个做法。
 */
public final class FakeCtx extends ContextWrapper {
    /** uid 2000 对应的包名，必须是这个值，否则系统校验不过。 */
    private static final String SHELL_PKG = "com.android.shell";

    public FakeCtx(Context base) {
        super(base);
    }

    @Override
    public String getPackageName() {
        return SHELL_PKG;
    }

    @Override
    public String getOpPackageName() {
        return SHELL_PKG;
    }
}
