package com.dsh.overlay;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PathMeasure;
import android.graphics.RectF;
import android.os.SystemClock;
import android.view.View;

/**
 * **悬浮窗边缘光效层。**
 *
 * 只画在悬浮窗自己的边框上，不碰手机主屏的边 —— 这是硬要求：
 * 用户要的是「AI 那块屏现在是什么状态」，不是整个手机的装饰。
 *
 * 设计原则（第一性原理）：
 *
 * 1. **颜色不能是唯一区分手段。** 红绿色盲占男性 8%，只靠颜色区分「完成」和
 *    「出错」等于对这部分人完全失效。所以每种状态的运动模式必须不同：
 *      完成 = 从左到右扫过；出错 = 整框快脉冲；警告 = 整框慢呼吸。
 *    闭着眼看节奏也能分出是哪种。
 *
 * 2. **不工作时一行都不画。** 悬浮窗是常驻的，每帧重绘纯属烧电。
 *    idle 时 setWillNotDraw(true)，系统直接跳过这个 View 的绘制通道。
 *
 * 3. **只画边缘，不遮内容。** 内部是用户要看的画面，任何填充式遮挡都是错的。
 *    只画描边 + 向内很短的羽化。
 */
class EdgeView extends View {

    static final int MODE_STANDBY = -1;   // 待机：常亮淡描边（用户 2026-11-25 要求）
    static final int MODE_IDLE = 0;       // 不画
    static final int MODE_WORKING = 1;    // 环绕流动
    static final int MODE_DONE = 2;       // 完成：横扫 + 淡出
    static final int MODE_WARNING = 3;    // 警告：慢呼吸
    static final int MODE_ERROR = 4;      // 出错：快脉冲
    static final int MODE_CRITICAL = 5;   // 严重：粗红边高频闪

    private int mode = MODE_STANDBY;   // 一建出来就是待机描边（用户要求）
    private int color = Color.TRANSPARENT;
    private float intensity = 1f;
    private long endsAt = 0;
    private long startedAt = 0;

    private final Paint stroke = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint halo = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint tail = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF rect = new RectF();
    private final Path boxPath = new Path();
    private final PathMeasure measure = new PathMeasure();
    private final Path segPath = new Path();
    private final float d;
    /** 缓存路径长度：尺寸不变时不重算（原来每帧都算）。 */
    private float cachedPer = 0;
    private int cachedW = -1, cachedH = -1;
    /** 所有状态共用同一套圆角/内缩，回退时不会出现「胶囊 → 尖角矩形」跳变。 */
    static final float CORNER_RADIUS_DP = 14f;
    static final float EDGE_INSET_DP = 2f;
    private long lastFrameAt = 0;

    EdgeView(Context c) {
        super(c);
        d = c.getResources().getDisplayMetrics().density;

        stroke.setStyle(Paint.Style.STROKE);
        stroke.setStrokeWidth(dp(2.5f));
        stroke.setStrokeCap(Paint.Cap.ROUND);

        /* **不用 BlurMaskFilter。**
         *
         * 2026-11-22 对抗审查指出：蒙版模糊每帧都要真算一遍，
         * 而且这个动画是压在**正在播放的视频**上面的 —— 掉帧风险真实存在。
         * 改成「两层描边」模拟光晕：内层细且亮、外层宽且淡。
         * 视觉上几乎一样，成本从「每帧一次高斯模糊」降到「多画一个圆角矩形」。
         */
        halo.setStyle(Paint.Style.STROKE);
        halo.setStrokeWidth(dp(8f));
        // 不再设 MaskFilter

        tail.setStyle(Paint.Style.STROKE);
        tail.setStrokeWidth(dp(3.2f));
        tail.setStrokeCap(Paint.Cap.ROUND);

        /* **不再关绘制**：待机也要画常亮描边（用户 2026-11-25 要求）。
         * 只有真正 MODE_IDLE（完全隐藏）才关，那个状态现在没人用。 */
        setWillNotDraw(false);
    }

    private float dp(float v) { return v * d; }

    void setMode(int m, int col, float inten, long durationMs) {
        boolean wasIdle = (mode == MODE_IDLE);
        boolean sameMode = (mode == m);

        /* **同一个状态重复设置时，绝对不重置动画起点。**
         *
         * 2026-11-22 独立复核抓到：这里原来无条件 `startedAt = now()`，
         * 而 refreshEdge() 挂在 3 秒定时器上 —— 于是 working 的光斑每 3 秒
         * 跳回起点重跑一圈，done 会重播两三次，看起来像卡帧。
         * 用户要的是「持续状态」，不是「每 3 秒重播一次」。
         *
         * 只有真的换了状态才重置相位；同状态只更新剩余时长和颜色。
         */
        long nowMode = SystemClock.uptimeMillis();
        if (!sameMode) {
            mode = m;
            startedAt = nowMode;
            lastFrameAt = 0;
            endsAt = durationMs > 0 ? nowMode + durationMs : 0;
        } else if (durationMs > 0) {
            // 同状态：保持相位，但从「现在」续期；不能从 startedAt 重算，
            // 否则每 500ms 刷新一次会把长 TTL 越续越短。
            endsAt = nowMode + durationMs;
        } else {
            // 同状态显式传 0 = 不自动过期（working/critical 手动态）。
            endsAt = 0;
        }
        color = col;
        intensity = Math.max(0f, Math.min(1f, inten));

        boolean nowHidden = (m == MODE_IDLE);
        if (wasIdle == nowHidden) { invalidate(); return; }
        setWillNotDraw(nowHidden);
        invalidate();
    }

    int getMode() { return mode; }

    /** **完全隐藏态**：不画任何东西。只有这个状态才允许 setWillNotDraw(true)。
     *
     * 2026-11-26 审查抓到：上一版把 STANDBY 也算进 isIdle()，
     * 而 OverlayService 有 4 处 `if (!ev.isIdle()) ev.setMode(MODE_IDLE)`
     * —— 那些判断全部失效，浮窗再也切不回隐藏态。功能性回归。
     * 所以拆成两个方法：isIdle 只表示「真的什么都没画」。
     */
    boolean isIdle() { return mode == MODE_IDLE; }

    /** **是不是有待机描边**（静态可见但不闪烁）。和 isIdle 语义不同，别混用。 */
    boolean isStandby() { return mode == MODE_STANDBY; }

    @Override
    protected void onDraw(Canvas cv) {
        if (mode == MODE_IDLE) return;
        /* **待机也画**：用户要求「每个状态都要有发光条围绕，待机也要」。
         *
         * 之前 idle 直接 setWillNotDraw(true)，系统跳过整个绘制通道 ——
         * 所以待机时窗口看起来「什么状态都没有」，用户不知道 AI 是待命还是死了。
         *
         * 待机画法：一圈静态淡描边，不闪不呼吸（静态 = 不触发持续重绘，几乎不耗电）。
         */

        long now = SystemClock.uptimeMillis();
        /* 动画放完**回落到待机描边**，不是彻底不画 —— 否则窗口看起来像死了。 */
        if (endsAt > 0 && now >= endsAt) { setMode(MODE_STANDBY, Color.TRANSPARENT, 1f, 0); return; }

        // 最后 400ms 淡出，不要突然消失 —— 突然消失看起来像卡了
        float fade = 1f;
        if (endsAt > 0 && endsAt - now < 400) fade = Math.max(0f, (endsAt - now) / 400f);

        int w = getWidth(), h = getHeight();
        if (w <= 0 || h <= 0) return;
        /* 和 ImageView 的 14dp 圆角对齐；所有状态共用 rect/inset，切换零跳变。 */
        float inset = dp(EDGE_INSET_DP);
        float r = dp(CORNER_RADIUS_DP);
        rect.set(inset, inset, w - inset, h - inset);
        if (mode == MODE_STANDBY) { drawStandby(cv, r); return; }

        /* **路径只在尺寸变化时重建。**
         * 原来每帧 setPath + getLength + 16 次 getSegment，
         * 60fps 下就是每秒上千次几何计算。尺寸不变时这些全是浪费。
         */
        if (cachedW != w || cachedH != h) {
            cachedW = w; cachedH = h;
            boxPath.reset();
            boxPath.addRoundRect(rect, r, r, Path.Direction.CW);
            measure.setPath(boxPath, false);
            cachedPer = measure.getLength();
        }
        float per = cachedPer;

        float t = (now - startedAt) / 1000f;
        int alpha = Math.round(255 * intensity * fade);

        /* 跟 VSync 走（postInvalidateOnAnimation）；144Hz 上按最小 12ms 抽帧，
         * 约 48-60fps，比固定 33ms 顺滑，又不把所有帧都画满。 */
        if (lastFrameAt != 0 && now - lastFrameAt < 12) {
            postInvalidateOnAnimation();
            return;
        }
        lastFrameAt = now;

        switch (mode) {
            case MODE_WORKING:  drawWorking(cv, t, alpha, r, per);  break;
            case MODE_DONE:     drawDone(cv, t, alpha, r);          break;
            case MODE_WARNING:  drawWarning(cv, t, alpha, r); break;
            case MODE_ERROR:    drawError(cv, t, alpha, r);   break;
            case MODE_CRITICAL: drawCritical(cv, t, alpha, r);      break;
            default: return;
        }
        /* 用 postInvalidateOnAnimation 跟 VSync；下一帧仍受上面的 12ms 抽帧限制。 */
        postInvalidateOnAnimation();
    }

    /** working：一段光沿边框匀速跑圈 + 很淡的底边（让人知道 AI 在干活）。 */
    private void drawWorking(Canvas cv, float t, int alpha, float r, float per) {
        stroke.setColor(color);
        stroke.setAlpha(Math.round(alpha * 0.36f));   // 深色画面下底轨也要看得见
        cv.drawRoundRect(rect, r, r, stroke);
        halo.setColor(color);
        halo.setAlpha(Math.round(alpha * 0.14f));
        cv.drawRoundRect(rect, r, r, halo);

        final int SEG = 16;
        final float LEN = 0.26f;               // 尾迹 + 头，占整圈 26%
        float head = (t * 0.85f) % 1f;         // 一圈约 1.2 秒
        for (int i = 0; i < SEG; i++) {
            float f = i / (float) SEG;
            float a = head - f * LEN;
            if (a < 0) a += 1f;
            int al = Math.round(alpha * (1f - f) * 1.0f);
            if (al <= 4) continue;
            float start = a * per;
            float len = Math.max(per * 0.012f, per * LEN / SEG * 1.4f);
            float end = start + len;
            if (end > per) end = per;
            segPath.reset();
            measure.getSegment(start, end, segPath, true);
            tail.setColor(color);
            tail.setAlpha(al);
            cv.drawPath(segPath, tail);
        }
    }

    /**
     * done：**两束光从底边中点出发，沿左右两侧上行，在顶边中点合拢。**
     *
     * 2026-11-22 复核抓到：原来这里用 `cv.drawLine(sweep, top, sweep, bottom)`
     * 画一条从上到下贯穿的竖线 —— 那是横穿用户正在看的内容，
     * 直接违背本文件开头写的「只画边缘不遮内容」。而且一条竖线扫过
     * 也看不出「完成」这个语义。
     *
     * 改成沿边框的双向合拢：光是贴着边走的，一个字都不挡；
     * 两束在顶边会合，这个动作本身就读作「收尾/完成」，
     * 不依赖颜色也能懂。
     */
    private void drawDone(Canvas cv, float t, int alpha, float r) {
        final float DUR = 0.9f;                       // 合拢用时
        float k = Math.min(1f, t / DUR);
        float e = ease(k);

        // 整框淡底，让「完成」这件事有整体感
        stroke.setColor(color);
        stroke.setAlpha(Math.round(alpha * 0.20f));
        cv.drawRoundRect(rect, r, r, stroke);

        float per = cachedPer > 0 ? cachedPer : measure.getLength();
        // 半周长：从底边中点沿一侧走到顶边中点
        float half = per * 0.5f;
        float startD = per * 0.5f;                    // 底边中点（周长 50% 处）

        final int N = 12;
        for (int i = 0; i < N; i++) {
            float f = i / (float) N;
            int al = Math.round(alpha * (1f - f * 0.5f) * 0.9f);
            if (al <= 4) continue;
            float len = Math.max(per * 0.008f, per * 0.03f);
            // 左行：底边中点 → 逆时针
            float s1 = startD - half * e - f * len;
            float e1 = s1 + len;
            if (s1 >= 0) {
                segPath.reset();
                measure.getSegment(Math.max(0, s1), Math.min(per, e1), segPath, true);
                tail.setColor(color); tail.setAlpha(al);
                cv.drawPath(segPath, tail);
            }
            // 右行：底边中点 → 顺时针
            float s2 = startD + half * e + f * len;
            float e2 = s2 - len;
            if (s2 <= per) {
                segPath.reset();
                measure.getSegment(Math.max(0, e2), Math.min(per, s2), segPath, true);
                tail.setColor(color); tail.setAlpha(al);
                cv.drawPath(segPath, tail);
            }
        }

        // 合拢之后：整框亮一下再淡出
        if (k >= 1f) {
            float f2 = Math.max(0f, 1f - (t - DUR) / 1.4f);
            stroke.setColor(color);
            stroke.setAlpha(Math.round(alpha * 0.62f * f2));
            cv.drawRoundRect(rect, r, r, stroke);
        }
    }

    /** 呼吸/脉冲通用：整框亮度按正弦变化。period 越小越急。 */
    private void drawBreath(Canvas cv, float t, int alpha, float r,
                            float period, float lo, float hi) {
        float s = (float) (0.5 + 0.5 * Math.sin(t * 2 * Math.PI / period));
        float k = lo + (hi - lo) * s;
        stroke.setColor(color);
        stroke.setAlpha(Math.round(alpha * k));
        cv.drawRoundRect(rect, r, r, stroke);
        halo.setColor(color);
        halo.setAlpha(Math.round(alpha * 0.4f * s));
        cv.drawRoundRect(rect, r, r, halo);
    }

    /**
     * warning：**不对称慢呼吸** —— 吸气快、呼气慢，像深吸一口气。
     *
     * 2026-11-22 复核抓到：原来 warning 和 error 都调 drawBreath，
     * 只是周期不同（1.6s vs 0.62s）。对红绿色盲来说这两个状态
     * **在运动上也无法区分** —— 都是一条正弦，只是快慢。
     * 而「注意」和「失败」是完全不同的意思，必须靠节奏分开：
     *   warning = 不对称呼吸（快起慢落，人放松时就是这种节奏）
     *   error   = 双拍「咚-咚」（机械、警急、不像呼吸）
     */
    /**
     * **待机常亮描边**（用户 2026-11-25 要求）。
     *
     * 用户原话：「悬浮窗除了操作、出错等每个操作都要有发光条围绕，那么待机也要有」。
     *
     * 设计要点：
     *   · **静态，不闪不呼吸** —— 动态动画会持续 invalidate，待机时白烧电；
     *   · 淡青色，alpha 约 0.42，一眼能看出「AI 在线待命」但不抢眼；
     *   · 只有描边，不加光晕 —— 光晕在最小化的小窗上会糊成一片（见 drawCritical 注释）。
     */
    private void drawStandby(Canvas cv, float r) {
        /* 待机也走 onDraw 算好的统一 rect/14dp 圆角，不再另起一套圆角/内缩。 */
        if (rect.isEmpty()) return;
        stroke.setColor(0xFF4DD0E1);          // 青色 = 待命
        stroke.setStrokeWidth(dp(2.5f));
        stroke.setAlpha(215);                 // 深色底下也看得见
        cv.drawRoundRect(rect, r, r, stroke);
    }

    private void drawWarning(Canvas cv, float t, int alpha, float r) {
        final float PERIOD = 2.6f;
        float phase = (t % PERIOD) / PERIOD;          // 0..1
        // 快升（0→0.28）慢降（0.28→1）
        float k;
        if (phase < 0.28f) k = phase / 0.28f;
        else k = 1f - (phase - 0.28f) / 0.72f;
        float lvl = 0.28f + 0.52f * k;
        stroke.setColor(color);
        stroke.setAlpha(Math.round(alpha * lvl));
        cv.drawRoundRect(rect, r, r, stroke);
        halo.setColor(color);
        halo.setAlpha(Math.round(alpha * 0.30f * k));
        cv.drawRoundRect(rect, r, r, halo);
    }

    /**
     * error：**双拍「咚-咚」** —— 在一个周期里突然亮两次，然后停一下。
     * 机械、急促、不像呼吸，和 warning 的节奏形态完全不同。
     */
    private void drawError(Canvas cv, float t, int alpha, float r) {
        final float PERIOD = 1.36f;
        float phase = (t % PERIOD) / PERIOD;
        // 两拍：0.00-0.22 亮，0.22-0.34 暗，0.34-0.56 亮，0.56-1.0 暗
        float k = 0.0f;
        if (phase < 0.22f) k = 1f - (phase / 0.22f) * 0.35f;
        else if (phase < 0.34f) k = 0.12f;
        else if (phase < 0.56f) k = 1f - ((phase - 0.34f) / 0.22f) * 0.45f;
        else k = 0.10f;
        stroke.setColor(color);
        stroke.setAlpha(Math.round(alpha * (0.25f + 0.70f * k)));
        cv.drawRoundRect(rect, r, r, stroke);
        halo.setColor(color);
        halo.setAlpha(Math.round(alpha * 0.55f * k));
        cv.drawRoundRect(rect, r, r, halo);
    }

    /** critical：粗红边低频闪（低于 3Hz）。这是有意的刺眼 —— 它表示「可能已经出事」。 */
    private void drawCritical(Canvas cv, float t, int alpha, float r) {
        /* **闪烁频率必须低于 3Hz。**
         *
         * 2026-11-22 复核指出：原来是 0.26 秒一周期 = 3.85Hz，
         * 超过 WCAG 2.3.1 规定的 3Hz 上限 —— 那是光敏性癫痫的触发区间。
         * 提示「可能出事」不该以让人真出事为代价。
         * 改成 0.7 秒（1.43Hz），要更凶就加粗描边和角标，不加频率。
         */
        /* **线宽按窗口大小缩放，别在缩略图上糊死。**
         *
         * 2026-11-22 对抗审查指出：critical 固定 5.5dp 描边 + 13dp 光晕，
         * 在 36dp 的收起缩略图上（可绘制区域只有 28dp）会向内吃满，
         * 左右两边糊在一起 —— 用户看到一个红方块，画面内容完全看不见。
         * 而 critical 恰恰是「出大事了快看一眼」的时候，最需要看清。
         *
         * 按窗口短边取比例，并给下限，保证小窗也能看出是「红边」而不是「红块」。
         */
        /* 所有状态共用同一几何，仅提高亮度/光晕，不改变圆角/描边宽度造成跳变。 */
        float s = (float) (0.5 + 0.5 * Math.sin(t * 2 * Math.PI / 0.7f));
        stroke.setStrokeWidth(dp(2.5f));
        stroke.setColor(color);
        stroke.setAlpha(Math.round(alpha * (0.55f + 0.45f * s)));
        cv.drawRoundRect(rect, r, r, stroke);
        halo.setStrokeWidth(dp(8f));
        halo.setColor(color);
        halo.setAlpha(Math.round(alpha * 0.62f * s));
        cv.drawRoundRect(rect, r, r, halo);
        // 恢复默认线宽，下次别的状态复用同一批 Paint
        stroke.setStrokeWidth(dp(2.5f));
        halo.setStrokeWidth(dp(8f));
    }

    /** 缓动：让扫掠不是匀速，观感更自然。 */
    private static float ease(float x) {
        return x * x * (3 - 2 * x);   // smoothstep
    }
}
