package com.dsh.overlay;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.GridLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * **虚拟屏上的「桌面替身」。**
 *
 * 为什么不用系统 launcher（2026-12-11 事故的结论）：
 *   系统桌面是 `type=home` 的全局单例。用 `am start --display N` 把它投到虚拟屏，
 *   系统会按 singleTask 语义把**主屏那个 task 直接搬走** —— 主屏的上滑手势
 *   （Quickstep 的 TouchInteractionService）跟着一起走，整块主屏就废了。
 *   而且 Quickstep 的手势/概览服务是进程级单例，就算真起了第二个实例，
 *   也只会共享同一份状态、互相穿模，不会「各自独立」。
 *
 * 所以这里是一个**普通 Activity**：不声明 CATEGORY_HOME，launchMode 默认 standard，
 * 包名独立（com.dsh.overlay），主屏没有它的任务，因此：
 *   · 投到虚拟屏只会**新建**一个 task，不会 reparent 任何已有任务；
 *   · 永远不会变成 type=home，不碰 Quickstep；
 *   · 主屏手势完全不受影响。
 *
 * 它扮演的是「虚拟屏的落脚点」：列出可启动的 App，点一下就在**当前这块屏**启动。
 * 插件把它当 `vdisplay_home` 用，替代「按 HOME 键」。
 *
 * 注意：启动别的 App 时用 `setLaunchDisplayId`，对**主屏已有任务的 App** 仍会 reparent。
 * 这是「投 App」本身的固有行为，不是本 Activity 引入的 —— 调用方（插件）已有护栏。
 */
public class DesktopActivity extends Activity {

    private static final String TAG = "DSH_DESKTOP";

    /** 一块应用的「图标 + 名字 + 点击目标」。 */
    private static final class Entry {
        final String label;
        final Drawable icon;
        final Intent intent;
        Entry(String label, Drawable icon, Intent intent) {
            this.label = label; this.icon = icon; this.intent = intent;
        }
    }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        try {
            setContentView(buildUi());
        } catch (Throwable t) {
            // 建界面失败不能崩：至少让用户看到原因
            TextView tv = new TextView(this);
            tv.setText("桌面替身启动失败：" + t);
            tv.setTextColor(Color.WHITE);
            tv.setPadding(40, 80, 40, 40);
            setContentView(tv);
        }
    }

    /** 拿到「可启动的普通 App」列表。 */
    private List<Entry> loadApps() {
        List<Entry> out = new ArrayList<>();
        try {
            PackageManager pm = getPackageManager();
            Intent probe = new Intent(Intent.ACTION_MAIN);
            probe.addCategory(Intent.CATEGORY_LAUNCHER);
            List<ResolveInfo> ris = pm.queryIntentActivities(probe, 0);
            String self = getPackageName();
            for (ResolveInfo ri : ris) {
                try {
                    if (ri.activityInfo == null) continue;
                    // 不列自己，免得点进去还是这个界面
                    if (self.equals(ri.activityInfo.packageName)) continue;
                    CharSequence lab = ri.loadLabel(pm);
                    Drawable icon = ri.loadIcon(pm);
                    Intent it = new Intent(Intent.ACTION_MAIN);
                    it.addCategory(Intent.CATEGORY_LAUNCHER);
                    it.setComponent(new ComponentName(ri.activityInfo.packageName, ri.activityInfo.name));
                    it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    out.add(new Entry(lab == null ? ri.activityInfo.packageName : lab.toString(), icon, it));
                } catch (Throwable ignore) { /* 单个 App 出错不影响整体 */ }
            }
            Collections.sort(out, new Comparator<Entry>() {
                @Override public int compare(Entry a, Entry b) { return a.label.compareTo(b.label); }
            });
        } catch (Throwable t) {
            android.util.Log.w(TAG, "loadApps 失败: " + t);
        }
        return out;
    }

    private View buildUi() {
        int pad = dp(28);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(0xFF12161C);
        root.setPadding(pad, dp(36), pad, dp(16));

        // 顶部说明：告诉看的人「这是虚拟屏，不是你的手机」
        TextView title = new TextView(this);
        title.setText("虚拟屏桌面");
        title.setTextColor(Color.WHITE);
        title.setTextSize(20);
        root.addView(title);

        TextView sub = new TextView(this);
        sub.setText("点任意 App 在本屏打开 · 主屏不受影响");
        sub.setTextColor(0xFF8A93A0);
        sub.setTextSize(12);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(6);
        subLp.bottomMargin = dp(18);
        root.addView(sub, subLp);

        List<Entry> apps = loadApps();

        ScrollView sv = new ScrollView(this);
        GridLayout grid = new GridLayout(this);
        grid.setColumnCount(4);
        for (Entry e : apps) {
            grid.addView(cell(e), gridParams());
        }
        sv.addView(grid);
        root.addView(sv, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        TextView foot = new TextView(this);
        foot.setText(apps.size() + " 个可启动 App");
        foot.setTextColor(0xFF5C6672);
        foot.setTextSize(11);
        LinearLayout.LayoutParams footLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        footLp.topMargin = dp(10);
        root.addView(foot, footLp);

        return root;
    }

    private GridLayout.LayoutParams gridParams() {
        GridLayout.LayoutParams lp = new GridLayout.LayoutParams();
        lp.width = 0;
        lp.height = ViewGroup.LayoutParams.WRAP_CONTENT;
        lp.columnSpec = GridLayout.spec(GridLayout.UNDEFINED, 1f);
        lp.setMargins(0, 0, 0, dp(20));
        return lp;
    }

    /** 一个格：图标上、名字下，点一下在当前屏启动。 */
    private View cell(final Entry e) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);

        ImageView iv = new ImageView(this);
        iv.setImageDrawable(e.icon);
        box.addView(iv, new LinearLayout.LayoutParams(dp(52), dp(52)));

        TextView tv = new TextView(this);
        tv.setText(e.label);
        tv.setTextColor(0xFFD7DCE3);
        tv.setTextSize(11);
        tv.setGravity(Gravity.CENTER);
        tv.setMaxLines(2);
        LinearLayout.LayoutParams tvLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tvLp.topMargin = dp(7);
        box.addView(tv, tvLp);

        box.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { launchHere(e); }
        });
        return box;
    }

    /**
     * 在**本 Activity 所在的这块屏**启动目标 App。
     *
     * 关键：`ActivityOptions.setLaunchDisplayId` 用的是本 Activity 的 displayId，
     * 而不是硬编码 0 —— 否则会把 App 拉到主屏，那就成了「AI 抢用户屏幕」。
     */
    private void launchHere(Entry e) {
        try {
            int displayId = getDisplay() != null ? getDisplay().getDisplayId() : 0;
            Intent it = new Intent(e.intent);
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (displayId > 0) {
                try {
                    android.app.ActivityOptions opts = android.app.ActivityOptions.makeBasic();
                    opts.setLaunchDisplayId(displayId);
                    startActivity(it, opts.toBundle());
                } catch (Throwable t) {
                    // 拿不到 ActivityOptions 就退回普通启动：至少 APP 能起来
                    android.util.Log.w(TAG, "setLaunchDisplayId 失败: " + t);
                    startActivity(it);
                }
            } else {
                startActivity(it);
            }
        } catch (Throwable t) {
            android.util.Log.w(TAG, "启动失败 " + e.label + ": " + t);
        }
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
