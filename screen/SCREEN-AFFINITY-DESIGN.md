# 屏归属（Screen Affinity）设计 —— 让「操作」自己知道该落哪块屏

> 状态：设计方案，未实现。
> 方法：纯静态分析（读源码 + `node` 导入 `tool-spec.js` 枚举），**未触碰设备**。
> 日期：2026-11-30 · 对应 `SCREEN-LEASE-DESIGN.md` §7.3 遗留项。

---

## 零、先纠正一个前提

任务描述里的「约 12 个工具」是低估的。用 `node` 导入 `src/tool-spec.js`
枚举全部 47 个工具，再用 `src/index.js` 的注册表把工具名映射到 `tools.js` 的处理函数，
逐个检查函数体有没有解引用活动上下文，结果是 **25 个**：

```
vdisplay_launch      vdisplay_input       vdisplay_shot       vdisplay_text
vdisplay_stop        vdisplay_edge        vdisplay_live       vdisplay_live_shot
vdisplay_wait_stable vdisplay_roi         vdisplay_probe_secure  vdisplay_ui
vdisplay_find        vdisplay_tap_text    vdisplay_tap_id     screen_keepalive
vdisplay_find_image  vdisplay_tap_image   vdisplay_fingerprint   vdisplay_diff
vdisplay_probe       vdisplay_find_color  vdisplay_tap_color  vdisplay_choose_method
vdisplay_wait_for
```

判据是函数体里出现 `grabFullPng(` / `vd.getActive` / `vd.status(` / `vd.shot(` /
`input(` / `findText(` / `vd.input(` / `vd.launch(` 等解引用。
其余 22 个是真正不带屏上下文的（`vdisplay_apps` / `screen_pool` / `vdisplay_risk` /
`screen_shot_main` / `vdisplay_start` …）。

**25 个全都要处理，不是 12 个。**

---

## 一、串屏到底会不会发生

**会。而且真实触发概率比「两个 AI 各自 point-blank 撞一下」高得多。**

### 1.1 推理链

```
① 活动屏是模块级单例
   src/vd.js:414  let state = makeState();
   src/vd.js:423  export function setActive(ctx) { state = ctx || makeState(); }
   28 个 `export function` 里有 29 个读写 `state.*`（静态扫描得出）。

② 25 个工具不接收 screenId
   node 枚举 tool-spec：只有 screen_use / screen_close 声明了 screenId。

③ setActive 是**粘性全局**，不是 per-request
   pool.use() 直接把 state 指向那块屏的 ctx，一直保持到下一次 setActive。
   没有任何「请求结束就还原」的机制。

④ daemon 一个进程服务所有 MCP 客户端
   bin/mcp-server.mjs 每个客户端一个进程，全部 POST 到同一个 127.0.0.1:<daemon端口>。
   args.__clientId 已经注入了（bin/vdisplayd.mjs:557），但只有 pool.create / pool.claim
   用了它（存 owner），**没有任何「活动屏」按 clientId 分区**。

⑤ 所以 A 的 vdisplay_input 落到哪块屏，取决于「A 发请求那一刻 state 指向谁」。
```

### 1.2 全局 mutex **不能**防止串屏 —— 这是最关键的判断

把 mutex 想象成「一次只放一个人进机房」。它保证的是**不同时进**，
一点也没保证**进的是自己的机房**。

```
t0  AI-A: screen_use("sd-1")        → state = C1
t1  AI-A: vdisplay_input(tap)       → mutex 内执行，落在 C1   ✅
t2  AI-B: screen_use("sd-2")        → state = C2
t3  AI-A: vdisplay_input(tap)       → mutex 内执行，落在 C2   ❌ 串屏
t4  AI-B: vdisplay_shot()           → mutex 内执行，落在 C2   （B 的，但画面已被 A 点过）
```

mutex 只把「A 在 t3 点错」这件事从并发竞态变成了**确定性的、可复现的**错误：
每次都是「最后执行 screen_use 的那个 AI 赢」。串行化在这里帮倒忙 ——
它让错误变得稳定，看起来更像「功能就是这样」。

**结论：mutex 解决的是「并发导致状态撕裂」，不是「归属错乱」。
这两件事正交。** 任务描述里「如果每次请求都在 mutex 内临时 setActive，
能不能避免串屏」——能，但**前提是「按 clientId 查到的那块屏」是对的**，
而那个映射本身不存在（方案 C 要补的就是这个映射）。

### 1.3 串屏比「两个 AI 抢」更容易发生：槽位是复用的

【实测·静态】`src/pool.js:71-77`：

```js
export async function create(o = {}) {
  const ctx = vd.newContext();
  vd.setActive(ctx);        // ← 先切走
  const r = await vd.start({...});   // ← 再用这个 ctx 建屏
```

建屏成功后 `vd.start()` 内部的 `state` **就是这块新屏**，
也就是 `pool.create()` 返回时活动屏已经切到了新屏。
再加上 `pool.use()` 的粘性，以及插件的 `vdisplay_start`（走 `vd.start()` 直接作用于 `state`）
——**任何一个 AI 建屏，都会把活动屏切到它新建的那块**。

所以串屏最典型的形态不是「A、B 同时活跃」，而是：

```
A 建了 sd-1，干活
B 建了 sd-2                       ← 此时活动屏 = sd-2
A 完全没调 screen_use，直接 input  ← 落到 sd-2
```

A 全程**没有做错任何事**——它既没调 `screen_use`，也没并发。
它只是「另一块屏诞生了」的旁观者。

### 1.4 更糟的一层：30 个工具根本不经过 mutex

`bin/vdisplayd.mjs:578` 的 `MUTATING` 只列了 12 个 action：

```js
['start','stop','launch','input','shot','mainShot','text','poolCreate','poolUse','poolDestroy','claimApp','releaseApp']
```

其余 30 个工具走 `runTool` 通用转发（`bin/vdisplayd.mjs:380`），
`runTool` **不在 `MUTATING` 里** → 直接 `return run()`，**完全不加锁**。

而这 30 个里面有一大半是**会真实操作的 ctx-bound 工具**：

```
vdisplay_tap_text  vdisplay_tap_image  vdisplay_tap_color  vdisplay_tap_id
vdisplay_wait_for  vdisplay_live       vdisplay_edge       vdisplay_wait_stable
vdisplay_probe_secure  vdisplay_find*  vdisplay_fingerprint  vdisplay_diff ...
```

也就是说：**`vdisplay_tap_text` 和 `vdisplay_input` 之间连串行化都没有。**
如果 A 的 `tap_text` 正卡在 OCR（1.9–3.3 秒）里，B 的 `screen_use` 可以插进来，
A 拿完坐标回头注入时 `state` 已经换了 —— 这是**真并发竞态**，不是确定性的。

【推断】之所以过去没被当成 P0，是因为 tap 系列内部会再调 `input()`，
而 `input()` 的第一行是 `const s = await start()` —— 但插件路径**没有 mutex**，
所以这层「自愈」在多 AI 场景下不成立。

### 1.5 一个必须一起修的放大器：跨屏的 `pkill`

【实测·静态】`src/vd.js:526-527` 与 `550-551`：

```js
await shell("pkill -9 -f 'framesrv.Main' 2>/dev/null; "
           + "pkill -9 -f 'com.genymobile.scrcpy.Server' 2>/dev/null; true");
```

这是**全局跨进程 kill**，不区分 displayId。而 pool 明明是逐块管的
（`framesrv.stop(displayId)`、`overlayStop(port)` 都有分屏版本）。

后果用「租约」的语言说：B `claim(sd-2, force:true)` 后只要触发一次 `start()`
（`input`/`shot`/`launch` 的第一行都会触发），A 屏上的 scrcpy server 和 framesrv
就被 SIGKILL —— **A 的屏和屏上的 App 一起没了**。租约只拦住了「别人拿不到凭证」，
没拦住「别人把设备拆了」。

> 另外这条清理分支**当前是死代码**：`if (nLeft > 0 && !state.displayId)`
> 位于 `if (state.displayId) {`（`src/vd.js:502`…`618`）内部，
> `!state.displayId` 恒为 false。用 node 做花括号配对确认过。
> 所以现在没炸，但一旦有人「修好」这个条件，1.5 会立刻变成实机事故。

---

## 二、四个候选方案的评估

### A. 给 25 个工具都加 `screenId`

| | |
|---|---|
| 防错能力 | **最强**。调用点和屏强绑定，不存在「查错了」的中间层 |
| 改动量 | 中。`tool-spec.js` 25 处 `parameters` + `index.js` 25 处注册 + 插件路径 `state` 解析 |
| 破坏向后兼容 | 否。`screenId` 可选，不传 = 沿用活动屏 |
| 主要缺陷 | **AI 会忘传**，而忘了之后行为退回方案 B 前的老样子，且**没有任何提示** |

**评价：必须做，但不能只做它。** 「AI 会忘」不是靠写文档解决的，
因为忘了的代价是静默的。必须配一条「不传时也要能查对」的兜底 —— 那就是 B。

### B. daemon 按 `clientId` 维护「激活屏」

| | |
|---|---|
| 防错能力 | **中高**。解决 1.3（建屏抢活动屏）和 1.1（A 被 B 的 use 覆盖） |
| 改动量 | 小。`Map<clientId, screenId>` + `poolUse` 写 + 每次请求前解析 |
| 内存 | 每客户端一个 8 字节 key + 一个短字符串，**可忽略** |
| 主要缺陷 | ① **插件路径没有 clientId**（插件从不启动 daemon，`src/index.js:94` 自己写了这条），单机上它退化成一个全局槽位 —— 但那本来就是单 AI 场景，问题不大；② 解决不了 1.4（30 个工具不加锁）和 1.5（跨屏 pkill） |

**评价：性价比最高的一层。建议做。**

### C. 每次请求在 mutex 内临时 setActive

**评价：作为机制正确，作为「方案」不成立 —— 它只是 B 的执行细节。**

- 「临时 setActive」本身极便宜（见 §3，**57–106 ns**），完全可以每个请求做一次。
- 「查 `clientId → screenId` 映射」也极便宜（同一个 `Map.get`）。
- 但 C 描述的是**怎么切**，没说**切到哪**。切到哪必须来自 B 的映射或 A 的参数。
- **一个真实的坑**：`setActive` 之后必须还原，而 `pool.list()`
  （`src/pool.js:195-222`）已经有这个模式并且注释写着「2026-11-23 审查抓到：
  查完不还原 → 调一次 screen_pool 就把活动屏切到列表最后一块」。
  **同一个 bug 已经犯过一次了**。所以「临时 setActive + 还原」必须做成
  `withScreen(fn)` 一个函数，用 `try/finally` 包住，不许 25 个调用点各写一遍。

**结论：C 是 A/B 的实现方式，不是并列候选。**

### D. 单屏不警告，多屏强制传

| | |
|---|---|
| 防错能力 | **取决于「强制」怎么实现** |
| 「强制」= 报错拒绝 | ❌ **不可行**。AI 第一次调用就失败，正好违反用户原话「不需要什么都慢慢试出来」。而且单 AI 多屏（用户自己开了两块屏）会被无谓拦住 |
| 「强制」= 自动推断 + 明说 | ✅ **可行且推荐** |

**评价：方向对，但要选「自动推断 + 显式告知」，不是「拒绝」。**

---

## 三、推荐方案：**四层，按开销从零往上堆**

核心设计原则一句话：**归属在「解析」层一次确定，之后全程绑定，永不回读全局 `state`。**

### L0 · 零成本层：单屏直通（覆盖 95% 的会话）

```js
// pool.js —— 新增
export function soleScreenId() {
  return screens.size === 1 ? screens.keys().next().value : null;
}
```

- `screens.size === 1` 时，25 个工具**一行代码都不用改**（`setActive` 早就指向它了）。
- 解析函数第一句就是 `if (screens.size <= 1) return null;` → 一次 `Map.size` 读取。
- 不要求任何新参数，不发出任何提示。**单屏场景开销 = 0，行为 = 与今天逐字节相同。**

### L1 · 绑定层（替代「全局 setActive」）

把 25 个工具对 `state` 的隐式依赖，改成在**处理函数入口解析一次、全程绑定**。

两条路，推荐后者：

| 做法 | 改动量 | 风险 |
|---|---|---|
| 给 `vd.*` 全部加 `ctx` 参数 | 大（29 个函数 + 148 处 `state.`） | 高 |
| **`withScreen` 包裹 + `try/finally` 还原** | **小**（25 个 wrapper，不改 `vd.js`） | 低 |

```js
// pool.js
export async function withScreen(screenId, fn) {
  if (!screenId) return fn();                       // 不传 = 沿用当前，零开销
  const s = screens.get(String(screenId));
  if (!s) return { error: E_NO_SUCH_SCREEN, hint: noSuchScreenHint(screenId) };
  const prev = vd.getActive();
  vd.setActive(s.ctx);
  try { return await fn(); }
  finally { try { vd.setActive(prev); } catch {} }   // 还原，绝不能漏
}
```

```js
// index.js —— 25 个注册点统一套壳
[inputSpec, (a) => T.withScreenId(a, () => T.input(a))],
```

**关键约束**：`withScreen` 必须在**一次 await 之内**完成切换与执行，
所以它天然要求串行化。这引出 L3。

> 为什么这样「不会多一次 adb 往返」：工厂出来的 `ctx` 对象里
> `sockets`（含控制通道 `sockets[1]`）、`scid`、`port`、`videoReader` 都是**活的**。
> `setActive` 只是让模块级 `state` 指向它。`vd.start()` 的复用分支
> （`src/vd.js:557-614`）会看到 `state.displayId` 非空 → 走复用 → 不重建、不重连
> （`reconnectControl` 第 1513 行有 `sockets.length >= 2` 的短路）。
> **所以「临时 setActive」不会重建 scrcpy 连接，也不会多一次 adb 往返。**

### L2 · 推断层（AI 忘传时也不出错）

```js
function resolveScreen(args, clientState) {
  // ① 显式参数 —— 最可信
  if (args?.screenId) return { screenId: String(args.screenId), how: 'explicit' };
  // ② 单屏直通 —— 零开销
  if (screens.size === 1) return { screenId: null, how: 'sole' };   // null = 沿用
  // ③ 本客户端自己的激活屏（方案 B）
  const mine = clientState.get(args?.__clientId);
  if (mine && screens.has(mine)) return { screenId: mine, how: 'client' };
  // ④ 唯一的「我的」活跃屏
  const live = [...screens.values()].filter(s => (Date.now() - s.lastOpAt) < 60_000);
  if (live.length === 1) return { screenId: live[0].screenId, how: 'only-live' };
  // ⑤ 认不出 → 按活动屏执行，但**必须说出来**
  return { screenId: null, how: 'ambiguous' };
}
```

`how === 'ambiguous'` 时**不拒绝**，而是执行后追加一段自解释提示（见 §5）。
这样 AI 第一次调用一定成功，同时拿到足够信息决定下次要不要传参。

### L3 · 锁层（修 1.4 和 1.5）

1. **把 `runTool` 纳入串行化。**
   ```js
   // vdisplayd.mjs:581
   if (!MUTATING.has(payload.action) && payload.action !== 'runTool') return run();
   ```
   代价：`vdisplay_fingerprint`(7ms)、`vdisplay_find_color`(6.8ms) 这类快操作
   会被建屏（60–120 秒）排在后面 —— 但这**本来就是设计**：
   `MUTATING` 里已经有 `start` 了，`input` 也一样在排队。
   收益：消除 §1.4 的真并发竞态。

   > 若要保住「读类工具不被建屏卡住」，可以细分成两把锁：
   > `writeLock`（建屏/销毁/切换）与 `screenLock`（真正注入）。
   > 只读探测类只取 `screenLock`。这是可选的优化，默认先统一用一把。

2. **把跨屏 `pkill` 收窄到 displayId。**
   ```js
   // 错：pkill -9 -f 'framesrv.Main'
   // 对：只杀这块屏对应的 pid（framesrv.js 已经按 displayId 管进程）
   ```
   并在 `pool.destroy()` 里按 `s.ctx.displayId` 停该屏的 framesrv/overlay
   （`src/pool.js:150-160` 已经这么做了，把 `vd.start()` 里的全局版对齐过来即可）。

### §3 性能开销估算

| 操作 | 开销 | 依据 |
|---|---|---|
| `setActive(ctx)`（一次赋值） | **57 ns** | 【实测】本机 node 微基准，200 万次 |
| `Map.get(screenId)` + 归属校验 | **106 ns** | 【实测】同上，8 块屏线性扫描 |
| `resolveScreen()` 含 try/catch | **61 ns** | 【实测】同上 |
| 每请求临时 `setActive` + 还原 | **≈ 0.12 µs** | 两次赋值 |
| 每请求多一次 `dumpsys` | **150–300 ms** | 【实测】`src/vd.js:1198` 注释里的实测账 |
| daemon HTTP 回环往返（若走 B 的 per-client 查询） | **≈ 32 ms** | 【参考】`SCREEN-LEASE-DESIGN.md:392` 引 `BROKER-DESIGN.md` U1 |

**结论：**
- 解析 + 切换比一次 `dumpsys` 便宜 **10⁶ 倍**，完全不需要优化。
- **绝不要**为了确定屏状态去调 `vd.status()`（它内部 3 次 dumpsys）。
  `pool.info()` 是纯内存的，可以随便调。
- 若 L2 的第 ③ 步要跨进程查 daemon，那就**不能**放在 per-request 路径上
  （32 ms × 每步 = 8 步就是 256 ms）。解决：插件路径用进程内 `screens` Map
  （本来就是同一个进程），只有 MCP 路径需要，而 MCP 路径 daemon 侧
  `pool.screens` 也是内存 Map —— **根本不需要 HTTP，`args.__clientId` 已经在 daemon 里了。**

---

## 四、报错与提示文案

设计目标：**AI 第一次调用就该成功，且从返回里就知道下次怎么做得更好。**

`how` 决定尾部提示，正文永远是真实执行结果。

### 4.1 `ambiguous`（多屏、没传、认不出）——**不报错，执行完附一句**

```
✅ 已点击（画面变了） nx=0.500 ny=0.820

⚠️ 这次是按「活动屏」执行的：sd-1。
   当时有 2 块屏在用（sd-1 活跃 · sd-2 空闲 30 秒），分不出你要哪块。
   下次传 screenId:"sd-1" 就不用猜了；也可以用 screen_use 先切过去。
```

### 4.2 `client`（按本客户端上次 use 的屏）

```
✅ 已点击（画面变了）

ℹ️ 本次作用在 sd-2 上 —— 这是你这个会话上次 screen_use 选的那块。
   要换屏传 screenId，或再调一次 screen_use。
```

### 4.3 `explicit` 但屏不存在

```
⛔ 没有这块屏「sd-9」。

现有的 2 块：
  sd-1  displayId=210  dpi=320  活跃（4 秒前有人操作）
  sd-2  displayId=211  dpi=321  空闲（2 分钟）

屏 ID 一次开机内不复用，关掉的不会回来 —— 用 screen_new 建一块新的。
```

### 4.4 屏存在但已死（账本有、系统没有）

**不要只说「没找到」。** AI 需要知道这是「要重建」而不是「我参数写错了」。

```
⛔ sd-2 在账本里，但系统里已经没这块屏了（displayId=211 查不到）。
   可能是 daemon 重启或被系统回收。

   两种修法：
     · screen_close("sd-2") 清掉账本，再 screen_new
     · 直接 vdisplay_start（会复用或重建当前活动屏）
   已自动帮你把 sd-2 标成 stale，screen_pool 能看到。
```

### 4.5 单屏场景：**一个字都不加**

`screens.size <= 1` 时 `resolveScreen` 走 `sole` 分支，返回体与今天完全一致。
多一个字都是噪声 —— 95% 的会话只有一块屏。

---

## 五、单屏场景为什么不变慢

三条独立的保证，任何一条成立就够了：

1. **不做解析。** `resolveScreen` 第一句 `if (screens.size === 1) return null;`
   —— 一次 `Map.size` 读取，纳秒级。
2. **不做切换。** `withScreen(null, fn)` 直接 `return fn()`，连 `setActive` 都不调。
3. **不多参数。** `screenId` 是 optional，schema 里 `required` 一个都没加；
   不传时 `args.screenId === undefined`，走 ①③。

再叠一层：插件路径（`src/index.js:141-200`）和 daemon 路径（`bin/vdisplayd.mjs`）
是两套注册表，**wrapper 要加到 `src/index.js` 和 `runTool` 两处**，
否则 MCP 用户拿不到修复（这正是 `vdisplay_launch` 定级逻辑曾经「全白做」的原因，
见 `bin/vdisplayd.mjs:200-210` 的注释）。

---

## 六、附带发现（与本设计无关但同源，全是静态确认）

| # | 位置 | 事实 | 影响 |
|---|---|---|---|
| F1 | `src/vd.js:524` | `if (nLeft > 0 && !state.displayId)` 位于 `if (state.displayId){`(502–618) 内部，**恒为 false** | 「建屏前清残留」这段从未运行过。node 花括号配对确认 |
| F2 | `src/vd.js:526,550` | `pkill -f 'framesrv.Main'` / `'com.genymobile.scrcpy.Server'` 是全局跨屏 kill | 见 §1.5。F1 修好之后会立刻变成实机事故 |
| F3 | `bin/vdisplayd.mjs:580` | `runTool` 不在 `MUTATING` | 30 个工具零串行化，`tap_text` 与 `input` 可真并发 |
| F4 | `src/pool.js:73-74` | `create()` 先 `setActive(newCtx)` 再建屏 | 任一 AI 建屏都会把活动屏抢过去（§1.3） |
| F5 | `src/pool.js:233` | `findByDpi()` **全库零调用点** | 「重启后认领已有屏」的金丝雀方案写了但没接上；`vd.js` 的持久化是单屏状态，与池账本对不上 |
| F6 | `src/tool-spec.js:119-190` | `inputSpec` 的 `parameters` 没有 `additionalProperties` 声明 | 宿主对结果严格、对入参宽松；加 `screenId` 不会被拒，但建议顺手补声明 |

---

## 七、实施清单（按收益/风险排序）

| 步 | 内容 | 改动量 | 单独可上线 |
|---|---|---|---|
| 1 | `resolveScreen()` + `withScreen()` 骨架（L2+L1），25 个 wrapper | ~120 行（`pool.js` 80 + `index.js` 25 + `vdisplayd.mjs` 15） | ✅ 纯增量，不传参数行为不变 |
| 2 | 25 处 `tool-spec.js` 的 5 行/处 description + optional `screenId` | 25×5 = 125 行 | ✅ |
| 3 | 把 `runTool` 纳入 `MUTATING` | **1 行** | ✅ 收益最高、风险最低，建议**第一个做** |
| 4 | `per-client` 激活屏 Map（方案 B），`poolUse` 写入 | ~20 行 | ✅ |
| 5 | 跨屏 `pkill` 收窄到 displayId（含修 F1） | ~30 行 | ⚠️ 需要设备验证，建议单独 PR |

**第 3 步应该最先做**：一行改动，消掉的是「真并发竞态」这一整类问题，
而它不依赖前面任何设计。

---

## 八、和产品意图的一致性

`docs/产品意图.md` 写的核心场景是**单 AI、单屏**：
「用户在刷视频，AI 在另一块屏干活」。所以：

- 多 AI 多屏是**延伸场景**，不是核心场景。`LIMITS.md` D-05 也这么定位它。
- 本方案 L0「单屏零开销」不是优化，是**硬要求** ——
  任何让核心场景变慢或变啰嗦的改动都是跑偏。
- L2 的 `ambiguous` 分支选择「执行 + 明说」而不是「拒绝」，
  正是因为**拒绝会让核心场景外的一次误触变成一次失败**，
  而用户原话是「不需要什么都慢慢试出来」。

反过来说：如果团队决定「多 AI 多屏不做」，那这套方案仍然值得做第 1、2、3、4 步 ——
因为 §1.3（建屏抢活动屏）和 §1.4（30 个工具零串行化）在**单 AI 单屏**下也会咬人：
前者让 `vdisplay_start` 之后 `screen_use` 的结果不可预测，
后者让 `tap_text` 与 `input` 能真并发。
