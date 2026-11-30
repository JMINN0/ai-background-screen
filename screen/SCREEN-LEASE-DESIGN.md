# 屏租约：可见性 / 不误清 / 陈旧接管

> 需求原话：「不同 ai 对话互相要知道有 ai 现在或者刚才在操作虚拟屏，并不是僵尸屏
> 不需要清理，但如果是僵尸屏太久没动也可以选择清理或者接管」
>
> 本文档只做静态分析 + 设计，未改代码、未碰设备。
> 标注：【实测】= 读过源码确认；【推断】= 由代码事实推出的后果；【不知道】= 需设备验证。

---

## 〇、先说结论

1. **不新建一套并行的 broker。** `src/lease.js` 已经有完整的租约骨架（TTL / 宽限期 /
   抢占 / 幂等 / 撤销通知），缺的只是「按屏」而不是「按 App」，以及**真的身份**。
   复用它，不要重写。
2. **身份用「MCP 进程自报的 UUID」+「插件路径的 exec.agent.session.id」两条路，
   零协议改动。** 首选方案：MCP server 启动时 `randomUUID()`，塞进自己的 HTTP 请求头。
3. **永不自动销毁。** 陈旧只标记、只建议，销毁必须是显式动作。
4. **必须先修 3 个现存缺陷**，否则任何租约设计都白搭（见第二节）。

---

## 一、身份：怎么区分「不同 AI」

### 1.1 四条候选的评估

| 方案 | 能不能拿到 | 要改协议吗 | 结论 |
|---|---|---|---|
| **A. MCP 客户端传 token/名字** | 拿不到 | 要 | ❌ 不选。MCP 客户端不认自定义字段，改不动别人的客户端 |
| **B. 连接来源 pid** | 能，但不稳 | 不要 | ⚠️ 半选。pid 可复用、重启即变，只做**辅助**，不做主键 |
| **C. AI 自报名字** | 能 | 不要 | ⚠️ 半选。**只能当标签，不能当身份** —— 两个 AI 可以报同一个名字 |
| **D. HTTP header 带客户端标识** | 能 | 不要 | ✅ **选它** |

**D 成立的关键事实**：

- 【实测】`bin/mcp-server.mjs:403` `createInterface({ input: process.stdin })` ——
  MCP 是 **stdio 传输**，**一个客户端一个进程**。所以「进程内造一个 UUID、整个生命周期不变」
  天然等于「一个客户端一个稳定身份」。
- 【实测】`bin/mcp-server.mjs` 的 `callDaemon()` 是自己拼 `fetch(127.0.0.1:port/cmd)`
  的。加一个 header 就是一行 —— 这**不是改 MCP 协议**，是改我们自己的 HTTP 信封。
- 【实测】MCP `initialize` 里客户端会带 `params.clientInfo`（名字/版本），
  而 `bin/mcp-server.mjs:342` 的 `initialize` 分支**完全没读 params**。
  顺手接住它就有了人类可读的标签（`cursor` / `dsh-go` …），零成本。

### 1.2 推荐身份模型

```js
// 身份 = 主键(机器) + 标签(人读)
{
  clientId: "c7f3a1e2-…",   // MCP server 启动时 randomUUID()，全生命周期不变
  label: "cursor-1",          // 来源优先级：clientInfo.name → 显式 as → "cursor-1@a1e2"
  kind: "mcp" | "plugin",     // 哪条路径
  pid: 12345,                 // 辅助：排查用，不做主键
}
```

- **MCP 路径**：`x-vd-client-id` / `x-vd-client-label` 两个 header。
- **插件路径**：【实测】`defineTool` 会把 `exec` 原样透传给 `execute(args, exec)`
  （`/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js:422` 起，
  `async execute(args, exec) { … return userExecute(args, exec) }`），
  且 `exec.agent.session.id` 真实存在（同文件 79/100/106 行有
  `session: exec.agent?.session`、`sessionId: session.id`）。
  **`src/index.js` 现在写成 `(a) => T.start(a)`，把 exec 丢了** ——
  这正是 `BROKER-DESIGN.md:200` 说过的那个坑，至今没改。
- **兜底**：两条都拿不到时，用 `kind:pid:启动时间戳`，并在返回里明说
  「本次身份是临时的，重启后认不出」。**不要静默降级成 `'unknown'`**。

### 1.3 为什么这条最重要

【实测】现在 `src/tools.js:3618` 是
`owner: String(args?.owner || 'this-session')`，
`bin/vdisplayd.mjs:433` 是 `owner: String(args?.owner || 'unknown')`。

**后果**（这是现存最严重的 bug，直接违背「不误清」）：
`src/lease.js:129` 有 `const sameOwner = held && held.owner === (o.owner || 'unknown')`。
所有没显式传 owner 的 AI 都叫 `this-session` → **AI-B 去 claim 时会被判成
「同一个人重复申请」，走 `reused: true` 分支，静默返回 A 的租约**。
B 以为自己拿到了，其实什么都没拿到。租约形同虚设。

---

## 二、必须先修的 3 个现存缺陷

这三条不修，租约再漂亮也没用。

| # | 位置 | 缺陷 | 为什么致命 |
|---|---|---|---|
| **D1** | `bin/vdisplayd.mjs:713` → `shutdown()` → `:642` `pool.destroyAll()` | daemon **10 分钟无请求就自杀，并把池里所有屏全销毁** | 这是**真正会误清的路径**。A 建了屏去吃午饭，10 分钟没请求，daemon 退出，A 的屏被清。B 完全无从得知 |
| **D2** | `bin/vdisplayd.mjs:982` `cleanupOrphanDisplays()` | `for p in $(ps -A -o PID,NAME \| awk '$2=="app_process"') ; kill -9` —— **杀全部 app_process**，包括别人在用的屏 | 全局模式，违反项目自己的「危险命令要具体」规则。当前**零调用点**（只有定义），是颗地雷 |
| **D3** | `src/tools.js:2612` 附近 `keepAlive` 的说明文字 | 工具描述写「AI 连续 N 分钟没调工具 → 自动关闭推流 + 销毁虚拟屏」，而 `startIdleWatchdog`（`:2520`）实际**只打日志、不销毁** | 文档与实现相反。AI 会按错误描述估 ttl，用户按错误描述期待行为 |

> **误清不是假想，这个项目已经真被打过一次。**
> `offscreen-android/docs/产品意图.md:51-52` 原文：
> 「2026-11-23 实测踩到反例：用户侧滑返回，虚拟屏里的拼多多也返回了。
> 根因不是输入路由，**是看门狗误判把屏拆了重建**」。
> 后果是用户正在看的屏被拆掉重来，屏上的 App 状态全丢。
> 这就是本文档要彻底堵掉的那类事故 —— 而那时的看门狗还只是「按全局时间判空闲」。

**D1 的修法**：`shutdown('idle')` 之前先查租约账本。
**只要有任意一块屏处于 ACTIVE 或 IDLE，就不许 idle-exit**（只退 HTTP 循环没意义，
要么保活，要么明确报「还有人在用」）。至少要做到：**把 `destroyAll()` 换成
`destroyStale()`** —— 只销毁 STALE 且无人认领的屏，其余原样留着。

**D2 的修法**：把「杀所有 app_process」改成「按 displayId 杀，
且 displayId 不在账本里」。或者干脆删掉这个函数 —— 它现在既然没人调，
留着只是未来某次「人工诊断」时的误伤源。

---

## 三、状态机

### 3.1 状态与判定条件

所有时间是**默认值**，每个屏可单独配（60–7200 秒）。

| 状态 | 判定条件（全部满足） | 能不能清 |
|---|---|---|
| `ORPHAN` | display 在系统里活着，但不在账本里 | 可清（需二次确认） |
| `ACTIVE` | 有有效租约 且 `now - lastOpAt < 120s` | 禁止 |
| `IDLE` | 有有效租约 且 `120s ≤ now - lastOpAt < ttl` | 禁止 |
| `STALE` | `now - lastOpAt ≥ ttl`（默认 600s）**或** 租约已过期 | **只标记，不自动清** |
| `CLAIMING` | 正在走接管裁决（毫秒级） | 禁止 |
| `GONE` | display 已不存在（LMK 杀掉了宿主） | 无需清 |

`lastOpAt` 是**每块屏自己的**时间戳，不是全局的。
【实测】现在 `pool.js` 里 **没有任何** `owner` / `lastOp` / 活动时间字段
（`screens.set(screenId, { screenId, ctx, dpi, displayId, sfId, createdAt })`），
daemon 的 `lastActive`（`:33`）是**全局一个**，任何一个 AI 发请求都会刷新它。
这正是「B 看不到 A 在干什么」的根因。

### 3.2 迁移

```
        create()
  ──────────────▶ ACTIVE ──(120s 无操作)──▶ IDLE
                    ▲  ▲                      │
       touch/操作    │  │                      │ (≥ ttl 无操作)
       (同 owner)    │  └──────────────────────┘
                    │                         ▼
                    │                      STALE ────claim()────▶ ACTIVE(新 owner)
                    │                         │
                    │                         └──(显式 screen_close)──▶ GONE
                    │
              claim() 成功（CAS 换 owner）
```

**关键：`STALE` 不自旋成 `GONE`。** 用户原话是「也可以**选择**清理或者接管」——
选择权在人/AI 手上，不在定时器手上。

### 3.3 怎么防止两个 AI 同时接管

三层，从便宜到贵：

1. **daemon 单进程 + 现有 mutex**。【实测】`bin/vdisplayd.mjs:540` 的 `MUTATING`
   集合已经串行化了 `poolCreate/poolUse/poolDestroy`。把 `claim/release` 加进去即可，
   **零新增机制**。
2. **epoch（代际号）乐观锁**。每块屏有 `epoch`，每次 claim 成功 +1。
   调用方必须带 `expectedEpoch`（从 `screen_pool` 拿到的那个），不匹配就返回
   `E_STALE_EPOCH` 并附当前状态。这挡住「AI 读了旧列表再动手」。
3. **claim 是唯一入口**。任何「换主人」的动作都必须过 claim，
   禁止 `screen_use` 隐式改主人。

【实测】`lease.js` 的抢占已经是「转移租约、不杀进程」（文件头注释③），
`preempt` 走 `revoke()` + 新 `grant()`。这套直接搬过来，改成按 `screenId` 而不是按 `pkg`。

---

## 四、租约模型

### 4.1 四个问题的答案

**① 什么时候开始？**
**建屏时**。`screen_new` / `poolCreate` 立即给创建者一个租约。
理由：屏是唯一互斥资源（`BROKER-DESIGN.md` 第一节的硬结论），
建屏就是「我要用它」的最强信号。等「第一次操作」会有空窗期，
别人正好在这期间接管。

**② 多久过期？**
默认 **600 秒**，可配 60–7200。
复用 `lease.js:41` 的 `DEFAULT_TTL_MS = 10 * 60 * 1000`（`GRACE_MS` 在 `:38`），保持一致，别引入第二个数。

**③ 过期后屏怎么办？**
**什么都不做。** 标记 `STALE`，保留 display、保留屏上的 App 和 UI 状态。
理由见 3.2，以及【实测】`src/tools.js:2500` 附近那段注释里已经写下的教训：
「按『宁可少一个功能，不能多一个会自己坏的机制』——销毁那一步删掉」。
这条产品判断是对的，租约设计必须服它。

**④ 谁来续租？**
**隐式续租为主，显式 heartbeat 为辅。**
- 隐式：`touch(screenId, clientId)` 挂到每一次真正作用在那块屏上的操作
  （launch / input / shot / text / find / tap / wait_for…）。
- 显式：`screen_heartbeat` 给「我在等一个很久的东西」的场景
  （挂机、等转盘、轮询），这时没有操作可挂。
- **不要**要求 AI「每次操作前先续租」——那一定会忘。项目里 `keepAlive` 的前车之鉴：
  它是全局一个开关，AI 早就不管它了。

### 4.2 用户问的那个场景

```
AI-A 建屏 → 操作 → 停止操作（但没关屏）→ 去吃午饭
```

| 时间 | A 的屏状态 | AI-B 调 screen_pool 看到什么 |
|---|---|---|
| 0–120s | `ACTIVE` | 「sd-1 由 cursor-1 在用，12 秒前有操作」 → 不能碰 |
| 120s–10min | `IDLE` | 「sd-1 由 cursor-1 持有，租约还剩 340 秒，8 分钟没操作」 → 不能碰 |
| 10min 之后 | `STALE` | 「sd-1 由 cursor-1 持有，**已过期 2 分钟**，可 claim 接管」 |

B 在 `STALE` 阶段能做的只有两件事：`screen_claim`（接管）或 `screen_close`
（清理，需 `force:true`）。**它不能"顺手"清掉** —— 因为（a）工具默认拒绝，
（b）返回里明确写着原主人是谁。

---

## 五、API 设计

### 5.1 新增 3 个工具（45 → 48）

```js
screen_claim({
  screenId: "sd-1",          // 必填
  expectedEpoch: 7,          // 必填。从 screen_pool 拿，防止读旧数据后乱抢
  onConflict: "fail",        // "fail"(默认) | "takeover"
  reason: "原主人 12 分钟没动",  // 可选，会记进日志给对方看
})
// → { ok, screen, previousOwner, epoch, note }
// → { ok:false, code:"E_SCREEN_ACTIVE", holder:{...}, retryAfterMs }
// → { ok:false, code:"E_STALE_EPOCH", current:{...} }

screen_release({
  screenId: "sd-1",          // 主动放手，屏不销毁，App 状态保留
})
// → { ok, screen, state:"ORPHAN_UNCLAIMED" }

screen_heartbeat({
  screenId: "sd-1",          // 只给长等待用；普通操作自动续租
  ttlSec: 1800,              // 可选，同时延长
})
// → { ok, expiresAt, state }
```

### 5.2 改 3 个现有工具（不新增）

**`screen_pool`（已有，加输出）** —— 这是「可见性」的承载点，
用户要的「互相知道有 AI 现在或刚才在操作」全靠它，**不需要新工具**：

```js
screen_pool()
// → {
//   count: 2, active: "sd-1",
//   screens: [{
//     screenId: "sd-1", displayId: 210, dpi: 320, alive: true,
//     owner: { clientId:"c7f3…", label:"cursor-1" },   // ← 新增
//     state: "IDLE",                                    // ← 新增
//     lastOpAt: 1794755723812, lastOpAgoSec: 480,       // ← 新增
//     leaseExpiresAt: …, leaseRemainingSec: 340,        // ← 新增
//     epoch: 7,                                         // ← 新增
//     heldByOther: true,                                // ← 新增：一眼看出不是自己的
//     canClaim: false, reclaimableInSec: 120,           // ← 新增
//   }]
// }
```

**`screen_new`（已有，加参数）**：

```js
screen_new({ label: "cursor-1-测试", ttlSec: 1800, orientation, hwc })
// label 只做展示；ttlSec 默认 600
```

**`screen_close`（已有，加防御）**：
- 不是自己的屏 → 必须 `force: true`，否则 `E_NOT_OWNER`。
- 对方是 `ACTIVE` → 即使 `force` 也要求 `confirmActive: true`。
- 销毁前把「被谁销毁的、原主人是谁」写一条日志。

### 5.3 为什么不加第 4、5 个工具

- **不做 `screen_whoami`**：`screen_pool` 已经有 `active` + `heldByOther`，
  多一个工具只增加 AI 的选择成本（45 个工具已经够多了）。
- **不做 `screen_reap`**：清理就是 `screen_close` + `force`，同一件事不要两个名字。
- **`screen_leases`（已有）保留**，但它现在只管 App 租约。让它的输出带上
  屏租约一节即可，不新开工具。

### 5.4 怎么让 AI 不容易忘记续租

四道保险，按重要性排：

1. **默认隐式续租**（最重要，见 4.1④）。
2. **报错里带下一步**：任何因为「屏已被别人持有」失败的操作，返回
   `next: { action: 'claim', screenId, expectedEpoch }` 或
   `next: { action: 'create_screen' }`。AI 看得懂具体动作，比看得懂错误码有用。
3. **`screen_pool` 的 `canClaim/reclaimableInSec`** 让人不用自己算时间。
4. **工具描述里写清楚 TTL 语义**，并和实现保持一致（先修 D3）。

---

## 六、怎么防止误清（最重要的一节）

用户明确说了「并不是僵尸屏不需要清理」。所以「僵尸」的判定必须是**多条件与**，
而且**清理由人/AI 显式触发**。

### 6.1 五重条件（全部满足才算僵尸）

```js
function isReapable(s, now) {
  return (
    now - s.lastOpAt >= s.ttlMs                 // ① 超过 TTL 没操作
    && s.leaseExpiresAt <= now                   // ② 租约已过期
    && !frameConsumerActive(s.displayId)         // ③ 没人在取帧（framesrv 有 IDLE_PAUSE_MS）
    && s.screenFingerprint === s.fingerprintAtLeaseExpiry  // ④ 画面真的没变
    && !s.overlayVisibleToUser                   // ⑤ 用户没在看那个浮窗
  );
}
```

【实测】③ 有现成依据：`src/framesrv.js` 有 `IDLE_PAUSE_MS`（15 秒没人取帧就停编码），
说明「有没有人取帧」是可查的。④ 有 `vdisplay_fingerprint`（7ms）。
⑤ 浮窗是否可见需要设备验证 ——【不知道】，见第九节。

**为什么不能只看时间**：A 可能在跑一个 20 分钟的轮询任务，中间确实不调工具。
只看时间会把他的屏判死。

### 6.2 清理前的二次确认

```js
// 不能在第一次判定时就动手
const snap1 = snapshot(screenId);
await sleep(2000);                    // daemon 空闲，2 秒不影响任何人
const snap2 = snapshot(screenId);
if (snap1.lastOpAt !== snap2.lastOpAt || snap1.epoch !== snap2.epoch) {
  return { ok:false, code:'E_ABORTED', hint:'刚刚有人在操作，取消清理' };
}
```

这条是**便宜的**（2 秒 + 两次内存读），但它挡掉的是「A 在我判断的同一瞬间回来了」
这种最伤人的情况。

### 6.3 清理时通知原主人

**能做到的**：写进 `screen_pool` 的返回值 + daemon 日志。
原主人下次调任何工具，只要它碰的是已消失的屏，就返回
`E_SCREEN_GONE_BY: "sd-1 被 cursor-2 在 14:32 清理（原因：12 分钟无操作）"`。

**做不到的**：主动推送。
【实测】MCP 是 stdio JSON-RPC，请求-响应模型，daemon 侧没有 SSE/WebSocket
（`bin/vdisplayd.mjs` 只有 `/cmd` 和 `/health` 两个路由，`:516`）。
所以**「通知」只能是「下次调用时告诉他」**，不是实时。这一点必须写进工具描述，
不要让 AI 以为会收到推送。

---

## 七、多进程的真实情况

### 7.1 实测到的结构

```
DSH 插件进程（index.js，37 个工具）         MCP server 进程 A     MCP server 进程 B
   │ 自己的 vd.js 单例 state                   │ 独立进程            │ 独立进程
   │ 自己的 pool.js Map                        │ 无状态，全靠转发     │
   │                                           │                    │
   └── 直接操作设备（不走 daemon）              └────────┬───────────┘
                                                       │ HTTP POST /cmd
                                              ┌────────▼────────┐
                                              │  daemon vdisplayd │ ← 自己的 vd.js 单例
                                              │  21 个 action     │   自己的 pool.js Map
                                              └───────────────────┘
```

【实测】依据：
- `bin/mcp-server.mjs:403` stdio → 一客户端一进程。
- `bin/mcp-server.mjs:150` 起的 `callDaemon()` → HTTP `/cmd`。
- `src/tools.js` 里**没有任何** `/cmd` 调用（只有 framesrv 的 `/status`、`/frame.jpg`），
  说明插件是**在进程内直接操作设备**的。
- `src/vd.js:414` `let state = makeState()` —— 模块级单例，
  `setActive()` 直接重新赋值（`:423`）。

### 7.2 这条事实带来的硬后果

**问题：现在有两个写者、两本账。**

【实测】`offscreen-android/LIMITS.md:323-329`（D-05）自己写明了这条：
「**未实现的是**：跨进程租约共享（**每进程各自记账**）」。
本文档的 7.2 不是新发现，是那条已知限制的具体后果，设计必须正视它。

- 插件建的屏，在 daemon 的 `pool.js` Map 里**不存在**；反之亦然。
- 所以「B 看到 A 的屏」在**跨路径**时是做不到的 —— 不是没设计，是 A 的屏压根
  不在 B 能查到的账本里。

**这是设计的第一约束**：**账本必须只有一个。**
两个选择：
- **（推荐）账本搬到 daemon**，插件路径也改成通过 `/cmd` 走 daemon。
  代价：插件工具都要加一层 HTTP 往返（本地回环，`BROKER-DESIGN.md` 实测 U1 32ms 级别，
  可接受），且插件必须容忍 daemon 没起来。
- （不推荐）账本落盘共享。`vd.js` 已经有 `savePersistedState()`
  写 `$DSH_HOME/plugin-screen/vdisplay.json`，但那是**当前单屏状态**，
  不是池账本，而且**【实测】`lease.js:31` 自己写明了「不持久化」的理由**：
  「写盘只会造出『账本说有人持有、实际没人』的假象」。这个判断是对的，别推翻它。

### 7.3 还有一个更麻烦的：活动屏是全局的

【实测】`pool.info()` 用的 `active` 是「哪个 ctx 等于模块级 `state`」。
而 `vdisplay_input` / `vdisplay_shot` / `vdisplay_launch` / `vdisplay_text` /
`vdisplay_tap_*` 等**都不带 `screenId` 参数**（grep 确认：
`screenId` 只出现在 `screen_use` 和租约报错文案里）。

**后果（【推断】，但推得很硬）**：
A 调 `screen_use(sd-1)` → B 调 `screen_use(sd-2)` → A 再调 `vdisplay_input`
→ **A 的点击落在 B 的屏上**。两个 AI 都没收到任何提示。

所以本文档必须说清楚：**在这套架构下，「多个 AI 同时各操作各的屏」是做不到的**，
不是缺租约，是缺 `screenId` 参数。租约只能保证「别人不抢你的屏」，
保证不了「你的操作不出错屏」。

修法（不在本次租约范围内，但必须记下来）：给约 12 个操作型工具加可选 `screenId`，
不传 = 沿用当前活动屏（向后兼容）。这大概是一个独立的工作项。

---

## 八、实现改动量

| 文件 | 现状 | 改动 | 行数 |
|---|---|---|---|
| `src/pool.js` | 230 行，`screens` Map 只有 6 个字段 | 加 `owner/label/lastOpAt/ttlMs/epoch/leaseExpiresAt`；`touch()`；`deriveState()`；`claim()`；`release()`；`list()` 输出扩字段 | **+130** |
| `src/lease.js` | 314 行，按 `pkg` 的 App 租约 | **不动**。屏租约另开 `src/screen-lease.js`，复用它的 `GRACE_MS`/`DEFAULT_TTL_MS` 常量和 `revoke()` 思路 | **+0** |
| `src/screen-lease.js` | 不存在 | 新建：屏租约账本（`Map<screenId, lease>`）+ epoch + 5 重僵尸判定 | **+150** |
| `bin/vdisplayd.mjs` | 1062 行 | `/cmd` 读 header 建身份（~10）；`poolCreate` 记 owner（~15）；新增 `screenClaim`/`screenRelease`/`screenHeartbeat` 三个 action（~60）；修 D1 `shutdown` 门禁（~20）；修 D2 `cleanupOrphanDisplays` 或删掉（~15）；`MUTATING` 加 3 个 action（1） | **+120** |
| `src/tools.js` | 3824 行 | 3 个新工具实现（~70）；`newScreen` 传 label/ttl（~8）；`closeScreen` 加 force/confirmActive（~20）；**12 个操作型工具加 `touch()`**（每处 1 行，~12）；修 D3 的文案（~5） | **+115** |
| `src/tool-spec.js` | 1190 行 | 3 个 spec（~70）；`poolSpec`/`newScreenSpec`/`closeScreenSpec` 描述与参数更新（~25） | **+95** |
| `src/index.js` | 262 行 | **37 处 `(a) => T.x(a)` 改成 `(a, e) => T.x(a, e)`**（机械替换，可用 sed） | **~37 改** |
| `bin/mcp-server.mjs` | 447 行 | 启动 `randomUUID()`；`initialize` 记 `clientInfo`；`callDaemon` 加 2 个 header | **+18** |

**合计：新增约 470 行，修改约 55 行，动 6 个文件 + 新建 1 个。**

工作量估计：**1.5–2 天**（含静态自检与一轮真机验证）。
`BROKER-DESIGN.md:6` 估的「MVP 2.5–4 天」是含「`vd.js` 去单例化」的，
本次租约不需要去单例化（见 7.3 —— 那是另一个工作项）。

### 验证方式（静态部分现在就做了）

```bash
node --check src/pool.js && node --check src/lease.js \
  && node --check bin/vdisplayd.mjs     # 已跑：SYNTAX OK
```

【实测】上面三条现在都通过，说明基线是干净的，改动可以从这里起步。

---

## 九、做不到 / 不知道

### 9.1 明确做不到

1. **「多 AI 同时各操作各的屏」做不到** —— 见 7.3，操作型工具没有 `screenId`，
   活动屏是进程级单例。租约不解决这个问题，需要另一个改动。
2. **主动推送「你的屏被接管了」做不到** —— daemon 只有请求-响应，无长连接。
   只能做到「下次调用时告诉你」。
3. **不修改 MCP 协议就区分「同一个 AI 的不同子代理」做不到（MCP 路径）** ——
   MCP 层只有一个进程，没有子代理概念。【推断】插件路径反而能拿到
   `exec.agent.session`，所以**插件路径的身份精度比 MCP 路径高**，
   这个不对称要写进文档，不要让 AI 误以为两边一样。
4. **跨路径共享账本，不改插件调用方式做不到** —— 见 7.2。

### 9.2 不知道（需要设备验证）

| 编号 | 问题 | 影响 | 怎么验 |
|---|---|---|---|
| Q1 | 浮窗是否「用户可见」能不能从系统查出来 | 5 重条件里的 ⑤ | `dumpsys window` 查 overlay window 可见性；一条命令能看 |
| Q2 | 不取帧时 framesrv 真的会停编码吗（`IDLE_PAUSE_MS` 15s） | 条件 ③ 是否可信 | 起屏后不操作，看 framesrv CPU |
| Q3 | 屏的指纹在「App 静置」时是否稳定 | 条件 ④ 会不会误判 | 同一屏隔 60 秒取两次指纹比汉明距离 |
| Q4 | daemon 空闲自杀能不能改成「有活租约就不退」 | D1 修法的复杂度 | 读 `:700-730` 的 tick 分支即可，改动小 |

Q1–Q3 不解决，5 重条件只能先上 3 重（① ② ③），④⑤ 留 TODO。
**3 重条件已经比现在（零条件、10 分钟就 destroyAll）安全得多**，可以先发。

---

## 十、落地顺序

1. **修 D1**（daemon 空闲自杀不再 `destroyAll`）—— 一天里最便宜、收益最大的一步。
2. **修身份**（MCP UUID + header；`index.js` 传 exec）—— 让「A 和 B 不是同一个人」成立。
3. **`pool.js` 加 `owner/lastOpAt` + `deriveState()`**，`screen_pool` 输出扩字段
   —— 需求 1「可见性」达成，此时已经能用了。
4. **`screen-lease.js` + 3 个新工具** —— 需求 3/4「陈旧可接管、接管是显式动作」。
5. **修 D3 文案**，补 `screen_close` 的防御 —— 收尾。
6. （独立工作项）给 12 个操作型工具加 `screenId`，解决 7.3。

第 3 步做完，用户原话里的「**互相要知道有 ai 现在或者刚才在操作虚拟屏**」就已经满足了。
第 4 步才满足「**僵屏太久可以清理或接管**」。
