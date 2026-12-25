# 总清单（2026-11-23 00:45）

> 用户要求：全部搞定 + 交叉验证 + 对抗挑刺，确认了才推送。
> 压缩上下文后按这份重建。

## 2026-12-25（0.9.6 升版与兼容说明准备，待发布）

- [x] `30804d7` 的 6 项修复：`mcp-server.mjs` 的 `serverInfo.version` 动态读 `package.json`（兜底 `0.0.0`）；隐藏浮窗建议从 `com.android.settings` 改为 `com.android.calculator2` / `com.android.calendar`；`tool-spec.js`/`ProbeActivity.java` 的 `hwc` 描述/过期注释修正（不再自动写 `debug.sf.enable_hwc_vds`，3D 出画取决于 ROM 默认合成）；`vdisplay_open` 仅额外放行精确 `about:blank`（仍拒 `file://`/`javascript:`/`content:`）；`vdisplay_launch` 支持白名单校验+转义的 `extras`；`overlay/build.sh --install` 失败只报错退出、不自动 uninstall `com.dsh.overlay`
- [x] 升版：`screen/package.json`、`screen/dsh.plugin.json` 0.9.5 → **0.9.6**；根 `package.json` 保持 private 0.1.0
- [x] 文档同步：`README.md`、`screen/README.md`、`README.en.md`、`llms.txt`、`HANDOFF.md`、`CHECKLIST.md` 补 0.9.6 条目
- [x] 实测兼容结论（红魔 NX809J / Android 16）：`com.mojang.minecraftpe`（L0 单人）在 `debug.sf.enable_hwc_vds=0` 默认合成、横屏 1592×720 下直接渲染 3D 标题画面约 **60.2 FPS**（ANGLE/Vulkan 1.4.295，0 EGL/Vulkan 报错），冷启约 **10.31s**、截图约 **56ms**；其他 3D 游戏不保证；带 `libanogs`/`libnesec`/`libtersafe` 的联机反作弊网游仍不建议跑在虚拟屏
- [x] 验证：`cd screen && node --test test/*.test.mjs` **41/41**（`serverInfo.version` 随 package.json 变 0.9.6）；`node --check`、`git diff --check`；`npm pack --dry-run` 0.9.6 / 54 文件 / 无 `.jks`/`.OLD-LEAKED`
- [ ] 待发布：本轮未 commit/push/publish；`.github/workflows/ci.yml` 原样保留

## 2026-12-25（0.9.5 发布）

- [x] 新增只读体检 `vdisplay doctor`（`screen/src/doctor.js` + `bin/vdisplay.mjs` + `test/doctor.test.mjs`，支持 `--json`，不启动 daemon、不改设备、不删文件；不增加 MCP 工具数，仍 49 spec / 47 MCP）
- [x] 统一 `DSH_ADB_TARGET` > `ADB_TARGET` 口径：`disphost.js`、`target.js`、`vd.js`、displayhost/framesrv 构建脚本、CLI helper 与 doctor
- [x] 签名 hygiene：`overlay/build.sh` 移除默认口令，未设置 `DSH_OVERLAY_STORE_PASS`（兼容旧 `DSH_KS_PASS`）立即报错退出且不打印口令；`.gitignore` 补 `*.jks` / `*.jks.*` / `*.keystore` / `*.OLD-LEAKED*`；tracked 文件与 staged 扫描无密钥（本地 ignored 密钥不入包）
- [x] 对外文档同步：`README.md`、`screen/README.md`、`README.en.md`、`docs/MCP-配置指南.md`、`llms.txt`（工具数、core profile、doctor、空屏、shots 隔离/TTL/pinned、human 边界、新浮窗、双 dex 随包、Batch 1 性能、ADB 环境变量）
- [x] 升版：`screen/package.json` 与 `screen/dsh.plugin.json` 0.9.4 → 0.9.5；根 `package.json` 是 private workspace 0.1.0，不动
- [x] 验证：`node --check` 全部改动 JS；`git diff --check`；`node --test test/*.test.mjs` **37/37** 通过（含 doctor 4 项 + perf-batch1 6 项）；`vdisplay doctor` 发布前 16✅/1⚠️（/sdcard 8 个历史残留只提示）/0❌，清理后发布记录 **17✅/0⚠️/0❌**；`npm pack --dry-run` 54 文件、无 `.jks`/旧密钥/临时文件、含 `shots.js`/`doctor.js`/双 dex/ai-overlay.apk
- [x] 发布：GitHub `origin/main` 已推送 `7efdd62`（release: 0.9.5）；npm `ai-background-screen@0.9.5` 已发布并核验（`latest=0.9.5`，**54 文件**，shasum `b2ec8eb26030b1dc13beed8d3350ab333503c6e9`，**10 个 bin 全完好**）
- [x] 发布后干净环境演练（a17，`/tmp/clean-npm-095` 已删）：`npm install ai-background-screen@0.9.5` 仅 1 包；安装后 `vdisplay doctor` 17✅/0⚠️/0❌（无 DSH 源码目录也能找到随包 assets）；`vdisplay-mcp` full=47、`VD_TOOL_PROFILE=core`=13；`import('ai-background-screen')` 正常；DSH App 当前装的是本地 workspace symlink `dsh-go-plugin-screen` → 0.9.5
- [x] CI：新增 `.github/workflows/ci.yml`（main push/PR；Node 22/24；语法检查+单测+pack 卫生断言：拒绝 `.jks`/`.OLD-LEAKED`/`.env`/`node_modules`/`.git`，并要求 doctor/shots/双 dex/scrcpy/APK/risk 必含）
- [x] 已知小问题（未改 0.9.5）：`mcp-server.mjs` 的 `initialize.serverInfo.version` 仍硬编码 `0.1.0`，与包 0.9.5 不一致；`gh` CLI 本机未安装，无法用 `gh auth status` 检查（未推送/未建 GitHub Release）

## 2026-12-21（0.9.4 发布）

- [x] 去掉自动恢复：`vd.start()` 不再恢复 `lastScreenPkgs`/`launchedPkgs`；`vd.stop()` 清空恢复清单；`markLost()` 不再保存恢复清单
- [x] 去掉随机自动投 App：`tools._start()` 不传 `pkg` 时屏保持空屏，需显式 `pkg` 或 `vdisplay_launch`
- [x] 工具说明与文档同步：`vdisplay_start`、README、screen/README；版本 0.9.4
- [x] 验证：`node --check` 3 个改动文件；`node --test test/*.test.mjs` 14 项通过；真机无窗口验证空屏/计算器停止后不恢复；结束无残留
- [x] 发布：GitHub `origin/main` 已推送 `9b7f15d`（release: 0.9.4）；npm 已发布 `ai-background-screen@0.9.4` 并核验（`latest=0.9.4`，tarball 52 文件，shasum `6526f6b7…`）

## 2026-12-18（0.9.3 发布）

- [x] P0：`streamStart manageOverlay:false` + 看门狗只补推流（不读写 screens-mode、不新建/关闭已有浮窗）；显式 `overlay:true/false` 仍是持久窗口模式
- [x] P1：`pickHomeLike` 移除 `com.android.settings` 并用 HOME intent 过滤 type=home；自动投候选 `launch` 返回 `ok:false` 不再当作投上；无 pkg 空屏自检 `allowEmpty` 跳过画面项（⏭）不触发自动修复
- [x] P1：`selfCheck 悬浮窗可见` 要求 Window 标题匹配 + `Surface: shown=true` + 位置尺寸可见；`vdisplay_status`/CLI/daemon `status` 增加悬浮窗模式/端口/shown 字段
- [x] CLI：`vdisplay input --intent read|write|pay|login|face` 透传
- [x] 验证：`node --check` 38 文件；`node --test` 8/8（含真机 `full-verify` 21/21）；定向真机 `start` 无 pkg→calculator2 自检全绿含 shown=true、`manageOverlay:false` 后窗仍在且 `screens.json {}`、CLI `--intent read` 正常；结束无残留
- [x] 文档：README、screen/README、docs/AI-使用手册、README.en、llms.txt、HANDOFF、CHECKLIST 同步（manageOverlay、空屏自检、Surface shown、CLI intent、0.9.2 已知 P0）
- [x] 发布：GitHub `origin/main` 已推送 `4298070`（release: 0.9.3）；npm 已发布 `ai-background-screen@0.9.3` 并核验（`latest=0.9.3`，tarball 52 文件，shasum `21d6b659…`，bin 10 个入口都在）
- [ ] 0.9.2 处置（`npm deprecate` / `npm unpublish` / 不动）等主人决定

## 2026-12-18（0.9.2 发布）

- [x] 移除未验证的僵尸屏自动重建/判据（`screenState` 不再按焦点判 zombie；`vdisplay_status` 只按任务数报 App / 没有 App）
- [x] 修 `tools._start` 建屏 state OFF 重试分支的 `ReferenceError`（保留 orientation/maxFps/imePolicy）
- [x] 只读工具集改对：`shot/text/find*/probe*` 等触发 `vd.start()` 的工具纳入操作权租约，纯只读集合见 `screen/src/tool-meta.js`
- [x] `vd.launch` 统一校验 pkg/activity 白名单，堵住 daemon/MCP/CLI 的 activity 命令注入
- [x] `windowState` 兼容对象参数；watchdog `vdisplay.json` 缺失不误退出；`stream.forgetDisplay` 扁平复位 + daemon stop 清 stream；`tapId` 尊重失败；`start` 返回 `ok:true`；只读调用不续 keepawake；`open` 复用 launch 定级/working；停屏计数排除当前屏
- [x] 文档同步：工具数 49（MCP 47）、版本 0.9.2、僵尸态/只读语义说明（README、README.en、llms.txt、ARCHITECTURE、AI-使用手册、MCP-配置指南、HANDOFF）
- [x] 验证：`cd screen && node --check`（38 文件）通过；`node --test` 8/8（含真机 `full-verify` 21/21）通过；结束无 daemon/lock/虚拟屏，主屏焦点回到 DSH Go
- [x] 发布：GitHub `origin/main` 已推送 `24be785`（release: 0.9.2）；npm 已发布 `ai-background-screen@0.9.2` 并核验（`latest=0.9.2`，tarball 52 文件，shasum `2a1be470…`，bin 10 个入口都在）

## 已完成（今天全部改动）

### 用户报的 bug
- [x] 「浮窗没了但说已创建」根因：③ 内容检测没有 opBusy 保护，建屏中被自己拆掉
- [x] 重建前 markLost（否则 T.start 复用死屏、无限循环）
- [x] tick 重建走 withLock（和外部请求同一把锁）
- [x] 「卡住」根因：daemon 串行锁无超时 → 90 秒上限 + 超时不破坏互斥
- [x] 「待机黑屏」根因1：framesrv 120 秒自杀 → 屏还在就不退
- [x] 「待机黑屏」根因2：**stop() 账本泄漏导致端口漂移**（实测 3 个进程挤同一端口）
- [x] tick 端口改成从账本读，不用公式

### 作用域/静默失败（同型 bug 三次）
- [x] emptyStreak / streamFailStreak 未声明
- [x] opBusy 声明位置错
- [x] lastStreamStartAt 声明位置错
- [x] 删掉 3 处会吞作用域错误的 try{赋值}catch
- [x] tick catch 改成打日志
- [x] T.start 套 5 分钟超时
- [x] tick 防重入（ticking + finally）

### 转屏/横屏
- [x] EDGE_GUARD 被级联引擎打穿（实测 x=106）
- [x] autoPos 死标志
- [x] clampAll 全量夹取
- [x] 横屏尺寸不再压成细缝
- [x] 横屏自动收起 15.1% → 0.74%
- [x] 启动即横屏时 watchMode 不初始化
- [x] 全屏进出不重排
- [x] 单位混用 dp/px
- [x] 右侧投放条 END 语义
- [x] layoutWatchThumbs 尊重 autoPos
- [x] 自动收起时弹 Toast 解释

### 边缘光效
- [x] 六档状态 + 双编码（颜色 + 运动）
- [x] critical 1.43Hz（WCAG 光敏性癫痫合规）
- [x] critical 线宽按窗口缩放（36dp 缩略图不糊成红块）
- [x] 自动 working/done/idle
- [x] AI 手动 warning/error/critical 优先级保护
- [x] working/done 不再解除 critical 保护
- [x] 操作停下来先亮 4 秒绿 done
- [x] 按端口路由
- [x] 500ms 快速轮询
- [x] BlurMaskFilter 改两层描边
- [x] 路径测量缓存
- [x] **限帧真正生效**（固定 33ms，原来 lastDrawAt 从未赋值）
- [x] tool-spec 重写（删掉会擦掉自己警告的矛盾说明）

### 点击标记
- [x] 多指支持（收集 p1/p2/p2To、swipe 起终点）
- [x] 连续点击不再互相擦除（遍历所有标记）
- [x] 静止画面年龄环（startMarkAnim 重绘线程）
- [x] 过期后推干净帧

### 打包/命名
- [x] screen/package.json files 补 cordis.patch.yml + dsh.plugin.json（**包是坏的**）
- [x] README 不再教用户装 404 的包
- [x] 去掉 invisible 措辞
- [x] **名字统一**：ai-background-screen / android-adb-direct，版本 0.2.0
- [x] 五处一致：package.json / cordis.patch.yml / dsh.plugin.json / src/index.js / README
- [x] adb 项目同样处理（含 repository URL）

### 端到端实测
- [x] 建屏 12 秒、自检通过、截主屏确认浮窗真的可见
- [x] verifyOverlayVisible 工作正常（亮度 189）
- [x] 建屏期间不误触发重建
- [x] 杀 framesrv → 48 秒自愈 → 端口正确 → 画面 200/55KB

## 待做

- [x] 1. ✅ 点击标记实测通过
      · 多标记同时显示：三个位置各 700 左右红像素
      · 年龄环递减：T+3s 多128 → T+7s 多23 → T+11s 多-3（噪声内）
      · 到期清理：T+16s 回到基线（对照组 1163，标记组 1163）
      · 关键：**做对照组才能看出来**，闲鱼界面本身有 1163 个红像素
- [x] 2. ✅ 测试残留已清（虚拟屏/framesrv/浮窗/daemon 全 0）（虚拟屏、framesrv、浮窗、daemon）
- [x] 3. ✅ 冒烟测试通过（40 工具、插件能加载、五处名字一致）（15 个提交的 diff 全看一遍）
- [x] 4. ✅ 六轮子代理审查（命名/作用域/标记/横屏/对抗/发布）
- [x] 5. ✅ 推 GitHub —— ai-background-screen a3da6795 / android-adb-direct ab6a2753
- [x] 6. ✅ 发 npm
      · ai-background-screen@0.2.0 —— **真装验证通过**（39 文件，补丁都在）
      · android-adb-direct@0.2.0 —— **真装验证通过**（21 文件，bin/adbgo 在）
- [x] 7. ✅ offscreen-android 已 deprecate，提示「已改名为 ai-background-screen」

## 已知不做
- cleanupOrphans 不自动跑（端口会漂移，会误杀）
- expandedInWatch 行为不改（修复是空操作，但行为本身合理）
- 两套标记系统不合并（互斥不会同时生效，AI 截图不污染）

## 2026-11-23 深夜：用户新报的问题 + 实测结果

### 已修
- [x] **浮窗拖不到屏幕最左/最右（会被弹回中间）**
      根因：拖动过程没夹、松手时 clampPos 拉回 96px
      修法：拖动用 clampPosFlush（允许贴边），自动摆放保留手势区
      实测：拖到最左松手停在 x=0，不弹回 ✅
- [x] displayHasContent 的 grep 加固（-A6 无锚定 → -A20 + 行尾锚定）
      读错会以为屏空了去拆好屏，正是「浮窗突然没了」那个 bug

### 实测结果（31 分钟最小化稳定性）
- [x] 窗口一直 117x208 在 x=2，没弹回没漂移
- [x] mHasContent 一直 true（之前「40 分钟黑屏」就是它变 false）
- [x] frames 18,967 → 150,379 单调递增，没停过
- [x] framesrv 一直 1 个实例，没重复
- [x] 浮窗一直 1 个，没消失没多开
- [x] daemon 一直活着
- [x] AI 截图 30 次全成功，38-39KB，没有一次黑图
- [ ] 跨过 40 分钟那道坎（跑了 31 分钟，差一点）

### 待做
- [ ] 推 GitHub（2 个提交待推）
- [ ] 发 npm（0.2.0 → 0.2.1）
- [ ] 子代理找出问题直到完全没问题

## 2026-11-23 下午：两个子代理审查后修的（共 10 条）

### 🔴 级
- [x] **边缘光效全灭**：setEdge 写的 state.port 是 scrcpy forward 端口(28xxx)，
      浮窗比的是 framesrv 端口(388xx) → 永远不等 → 永远 idle
      修：加 framesrvPort，streamStart 时记下，边缘文件写它
- [x] **riskCheck 对任何 App 都「未知」**：插件传字符串、daemon 传对象，
      String(pkg) 得到 "[object Object]"。修：两种都接受
- [x] **unknown_level 读错层级**：数据在 rules 下面，代码读顶层
- [x] **npm 包缺 docs/risk.json** → 风控闸门空转。修：复制进 assets + 候选路径
- [x] **「一条装全部」装完 0 个工具**：link: 依赖 pnpm 只建软链不装依赖；
      相对路径在 bundle 加载时也解析不到。修：运行时算绝对路径
- [x] **红条「关闭并停后台屏」实际没停屏**：/quit 只退 framesrv，
      虚拟屏属于 scrcpy server。修：浮窗写停止请求文件，daemon 执行真停屏

### 🟡 级
- [x] multitouch 漏出 CLI/MCP 白名单
- [x] 关窗口会弹「悬浮窗已启动」（语义反了）
- [x] screen_pool（只读工具）会把活动屏切走 → 加 try/finally 还原
- [x] vdisplay_stop 停掉所有屏的推流 → 只停当前这块
- [x] 横屏屏每次 start() 误报配置不一致（拿旋转前的尺寸比）
- [x] activity 参数没校验（命令注入面）→ 加正则白名单
- [x] tap/hold 部分失败会把手指留在按下状态 → 补发 UP 帧
- [x] 引擎重启后控制通道不重连 → hold/多指/中文 paste 全废 → 加 reconnectControl()
- [x] vdisplay / vdisplay-daemon / vdisplay-mcp 命令不存在（文档全在用）

### 验证状态
- [x] JS 语法全过（11 个文件）
- [x] Java 编译过（overlay 30 class / framesrv 10 class）
- [x] APK + dex 打包成功
- [x] 本地功能验证：注入拦截、riskCheck 两种调用、插件四模块加载零失败
- [ ] **设备实测：没做**（用户在用高德导航，不能碰）

### 还没修（🟡 剩余）
- [ ] CLI 调用会拉起 daemon 和插件抢同一块屏
- [ ] critical TTL 三份文档两个答案（代码 0=永不，tool-spec/README 写 60 秒）
- [ ] 插件形态下 settleIfIdle 没人调 → 青色 working 会一直亮
- [ ] opmode/edge 单文件单槽 → 多屏时所有浮窗显示同一个屏号
- [ ] framesrv /status 的 mjpegClients 不修剪 → 恒报 running:true
- [ ] stop() 不清持久化状态
- [ ] 文档：工具数 39 vs 40、两个 README 都说「还没发 npm」、llms.txt 版本包名全错、
      fetch-sdk 的 r8 URL 404、GitHub 无 tag/release

### 架构级问题（2026-12-04 复查）

> 已修的两项在 2026-12-04 真机验证过：杀掉 DisplayHost → 看门狗 15 秒内发现 →
> 重建屏 255 → 计算器自动回到前台；随后主动关屏，看门狗没有再把它拉起来。
- [x] **状态落盘时机不对**（2026-12-04 已修）：`savePersistedState()` 全文只有 3 个调用点
      （`src/vd.js` 的 724 / 879 / 1432），`launch()` 投完 App 不落盘。
      daemon 被 OOM 杀掉时内存里的 `launchedPkgs` 丢，磁盘还是旧值，
      重建屏不知道该把哪些 App 拉回来。`_lastScreenPkgs` 只覆盖正常关屏。
      修法：`launch` / stopApp 之后立即原子写一次。**已做**：launchedPkgs 投一个写一次，
      关屏后的恢复清单 lastScreenPkgs 也落盘；stop() 现在会清 displayId 并立刻写盘。
- [x] **看门狗盯错对象且覆盖不全**（2026-12-04 已修）：`screen/bin/watchdog.mjs` 只 ping daemon 的
      `/health`，完全不看 DisplayHost（它才是持有虚拟屏的那个进程，一死屏就没）。
      另外 `screen/bin/mcp-server.mjs` 里 0 处 `watchdog`，只有 CLI 路径
      （`bin/vdisplay.mjs`）会拉起它 → 走 MCP 工具的用户根本没有看门狗。
      间隔仍是 45s，用户要求调短。**已做**：15 秒一轮，daemon 3 次失败重启、
      DisplayHost 2 次失败重建；mcp-server 启动时也会拉起看门狗（单例锁）。
      顺带修了两个真 bug：看门狗原来的 `setInterval(...).unref()` 会让进程在第一轮后就退出；
      屏意外丢失时 daemon 直接把状态文件删了，导致「想重建却没有任何依据」。
      现在 `markLost()` 保留恢复清单并打 needsRecovery 标记，用户主动 stop 则清零。
- [ ] **两套取帧路径**：`framesrv` 走 ImageReader 镜像，scrcpy 同时又在编码 H.265
      推 `/stream.h265`。同一块屏读两遍 = 两份 CPU/内存/故障点。
      是否合并到 H.265 消费：【推断】需要先实测代价（Node 侧软解可能更贵）。
