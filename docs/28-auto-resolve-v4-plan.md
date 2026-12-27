# docs/28 · v4.0 自动结算 · 第一期规划与冻结契约

> 立项 2026-12-06 01:09（Master：「下个版本开始做自动结算的。做出规划 然后派出合适数量的子代理做第一期」）
> 上位文档：`docs/27`（完整规则引擎立项 · P0–P5 分阶段）· 规则真源：`rule/lycee_verture_rule_text_all.txt`
> 边界变更：`AGENTS.md §0` 已改写 —— **默认开启自动结算**，顶栏开关可退回纯手动桌面。

---

## 1. 一句话


把「宣言 → 支付费用 → 询问对应 → 无对应才结算」这条链做成**服务端状态机**，
结算由服务端执行并写日志；前端只发意图、显示窗口和结果；AI 走同一套接口。

**为什么在服务端而不是前端**：房间状态是唯一真源、`sanitize()` 在服务端、AI 与真人必须共用同一套裁决。
前端再算一遍必然漂移（现有 `declCost/declPay` 已经是「前端各写各的」的教训）。

---

## 2. 第一期范围（P1 + P2 核心）

| 做 | 不做 |
|---|---|
| `chain` 状态机 + 5 个 op（declare / payCost / pass / respond / resolve） | 战斗伤害公式与胜负判定 |
| 优先权：TP 先动，无对应才结算；**结算逆序** | 逐张 `eff` 全量解析（只做白名单句式） |
| 效果白名单 v0：抽 N / 弃 N / 横置 / 唤醒 / 登场 / 进墓 | 需要玩家选目标的效果（降级为「提示原文、不执行」） |
| 顶栏「自动结算」开关（默认开）+ 窗口提示 + 结算日志 | 卡组构筑张数规则 |
| AI 走同一接口，收到对应窗口自动 pass（不卡死） | 观战视角的特殊显示 |

---

## 3. 冻结契约（三个并行任务的唯一依据，改契约 = 改本文档 + 三个任务卡）

### 3.1 落盘结构

`server/rooms/<id>.json` 新增顶层键 `chain`，**空链 = `null`**（旧房间缺该键一律按 `null` 处理）：

```json
{
  "chain": {
    "items": [
      { "seq": 1, "seat": "1", "i": 12, "card": "EV-0656",
        "cards": [{"i":12,"c":"EV-0656"}], "layer": "other",
        "dst": { "zone": "trash" },
        "ast": { "type": "draw", "n": 1 }, "paid": true }
    ],
    "priority": "1",
    "window": "response",
    "passes": { "1": false, "2": false }
  }
}
```

> ⚠️ **两处与本文档初稿不同（2026-12-09 按实现校正）**：
> 1. 条目**多了一个 `cards`（数组）**，与原有的 `card`（卡号字符串）**并存** ——
>    因为「多张同批宣言（角色 + 道具）」后来在 `docs/31 §2.2` 落地了（见 §6.2 的补注）。
>    语义分工：`i` = **第一张**的实例 id、`card` = 第一张的卡号、`cards[]` = 同批全部卡记录
>    （同批道具只在这里）。**不要以为 `card` 被 `cards` 取代了** —— 两者都在。
> 2. `window` **只有两个值**：`response` / `resolve`。初稿写的 `declare` 从未出现过 ——
>    链是「有人宣言时才创建」的，创建时已经是 `response`；**没有链 = 还没人宣言**，
>    所以不存在「等待首次宣言」的链状态。写 `if (chain.window === 'declare')` 会是一条死分支。

- `seq`：链内序号，从 1 递增，**从 1 起连续**；结算逆序 = `seq` 大的先结算。
- `layer`：`char` / `item` / `area` / `other`（EV）。判定同前端 `layerOf`：卡号前缀 `CH|AR|IT`，其余 `other`。
- **卡的实际位置 = `zones[seat].decl`，带 `dq = seq`**（复用现有宣言区；`decl.js` 已经在画它）。
  `chain.items` 只是元数据索引，不另存卡。宣言阶段卡就已经**离开手牌进宣言区**，符合
  Master 2026-12-06 01:13 的口径「宣言进入宣言处理区域」。
- `dst`：**结算时这张卡该去哪**，由 `declare` 时定下：
  | layer | dst |
  |---|---|
  | `other`（EV） | `{ "zone": "trash" }` |
  | `char` | `{ "zone": "field", "slot": "G"…"L" }` |
  | `item` | `{ "zone": "field", "host": <角色那条 item 的 seq> }` |
  | `area` | `{ "zone": "field", "slot": "G"…"L" }` |
  | 能力宣言（无卡） | `dst: null`（卡不动） |
- `ast`：见 §3.3，无法解析时存 `{ "type": "unknown", "raw": "原文" }`。
- `window`：`response`（等待对方是否对应）/ `resolve`（双方都 pass，可结算）。
  ~~`declare`（等待首次宣言）~~ —— **该状态不存在**，见上方校正说明。
- `priority`：当前拥有优先权的座位（`'1'` / `'2'`）。

### 3.2 五个 op（`applyOps` switch 新增 case）

> **2026-12-10 修订（rule_engine_fix_suggestions.md §1，规则 0603/1197）**：
> 「宣言 → 支付」必须**原子**完成。`declare` / `respond` 现在接受 `costIds`（手牌费用卡实例数组）
> 与 `tapIds`（支付 [T] 的己方场上角色），并在**同一次请求**里当场扣掉：
> 费用卡直接进 `zones.trash`（1197「宣言の処理時にゴミ箱に置かれています」），不再停在宣言区等 resolve。
> `paid` 在入链时就已是 `true`。`payCost` 保留为旧客户端/AI 的兼容路径：
> **auto 模式**下它也把费用卡直接送墓；**manual 模式**下维持上表原行为（进 decl + `pd=1`）。
> auto 模式下「要费用却不带 `costIds`」直接拒绝；`resolve` 仍要求所有条目 `paid===true`。
> `tapIds` 目前用于能力宣言/对应的 `[T]` 代偿（`abilities.php` 的 `cost` 含 `'T'` 时要求恰好 1 个）。
> 详见 `docs/41b-rule-engine-diff-fixes.md`。

| op | body | 前置校验 | 效果 |
|---|---|---|---|
| `declare` | `{ids:[i], slot?, host?, costIds?, tapIds?, ability?}`（1 张；能力宣言 `ids:[]`） | 卡在**自己手牌**；`window!=='resolve'`；`seat===priority`；auto 下还要求 `phase==='main'` 且 `seat===turn.mainPri`（非战斗） | 卡 `move` 进 `zones.decl`（`dq=seq`）；按 layer 算出 `dst`（`char`/`area` 取 `slot`，`item` 取 `host`，`other` 固定 `trash`）；写 `ast`；**当场支付 `costIds`/`tapIds`**；`window='response'`；**`priority` 交给对手** |
| `payCost` | `{ids:[i...], seq?}` | 自己那条已 declare 且 `paid!==true`；卡在**自己手牌** | **auto**：逐张 手牌 → 墓地（与原子支付同一终点）；**manual**：逐张 手牌 → `zones.decl`（同一 `dq`、`pd=1`，`resolve` 时由 `chainFlushCost` 送墓）；本次 ids 全付完才 `paid=true` |
| `pass` | `{seq?}` | `seat===priority`；`window==='response'`；**自己名下没有未付清的宣言** | `passes[seat]=true`。**`pass` 的人不是链主（`items[0].seat`）→ 立刻 `window='resolve'`、`priority` 归还链主**（Master 裁决：对方没对应就结算；规则 1105 下链主本来就不能对应自己的宣言，不该再让他点一次放弃）。链主自己 pass 只发生在「对手刚追加对应」之后 → 把 `priority` 交给对手 |
| `respond` | `{ids:[i], slot?, host?, costIds?, tapIds?, ability?}`（1 张；能力对应无卡） | `window==='response'`；`seat===priority`；**不能对应最后一条宣言（`items` 末尾）**；卡在**自己手牌**；自己名下没有未付清的宣言 | 卡 `move` 进 `zones.decl`（`dq=seq`）；追加 `items` 末尾（`seq` 续接，算出的 `dst` 同上）；**当场支付 `costIds`/`tapIds`**；`priority` 交给对手；`passes` 重置为双方 false |
| `resolve` | `{}` | `window==='resolve'`；`seat===priority`；所有条目 `paid===true` | 取 `seq` 最大的一条：**① 按 `dst` 把该条的卡从宣言区送出去**（`trash` → 墓地；`field+slot` → 该格位，沿用现有 `case 'move'` 的「已有角色则破弃 / 6 格已满」规则；`field+host` → 装到那个角色上；`dst:null` → 不动）**② 执行 `ast`** ③ 写日志 ④ 移除该 item；`items` 空 → `chain=null` |

**统一拒绝口径**：不满足前置 → 与现有 op 一样进 `secret.warn`，**不改 rev、不改状态**（参考 `rotate` 被拒的写法）。

### 3.3 效果 AST 白名单 v0

```json
{ "type": "draw",   "n": 1 }
{ "type": "discard","n": 1, "from": "hand" }
{ "type": "rest",   "target": "self" }
{ "type": "wakeup", "target": "self" }
{ "type": "trash",  "target": "self" }
{ "type": "unknown","raw": "原文" }
```

解析器 `parseEffect(cardId) → ast`：
- 只认**句式固定**的少数写法，例如 `自分のデッキから１枚ドローする` → `draw 1`。
- 命中不了 → `unknown`。`unknown` 结算时**只写日志**「需手动处理：<原文>」，其余什么都不动。
- **硬约束**：解析器不许做模糊推断、不许猜数量、不许把「～できる」当「必须」。

### 3.4 结算顺序（规则依据）

- `868-869`：同一时机双方都获得宣言时机 → **TP（回合玩家）先**。
- `1092-1099`：对应宣言**逆序**结算（最后宣言的先结算）。
- `1105`：对应只允许「基本能力 / 特殊能力 / 事件 / 支持」；**不能对应自己的宣言**。
- `1111`：带「对应宣言禁止」的卡跳过对应直接结算。

### 3.5 契约修订记录（v2，2026-12-06 01:24）

第一期三个代理的交付经主控逐条复核后，有四处偏离本契约，已全部退回返工，口径以本节为准：

| # | 原实现 | 修订后 | 依据 |
|---|---|---|---|
| 1 | `pass` 要求**双方都 pass** 才开结算窗口（链主要多点一次「放弃对应」） | **非链主 pass 即结算** | Master 01:13「对方没对应则进行结算」；规则 1105 下链主无动作可做 |
| 2 | `respond` 判「不能对应自己的宣言」取 `items[0].seat` | 取 **`items` 末尾**（最近一条宣言） | 规则 1105 指的是被对应的**那一条**；取 `items[0]` 会让 A→B→A 嵌套永远走不出来，而逆序结算（1092-1099）以此为前提 |
| 3 | `declare` 不让卡离开手牌，`chain.items` 无 `dst`，`resolve` 不送卡 | 宣言/对应时卡 **`move` 进 `zones.decl`（`dq=seq`）**；条目必带 `dst`；`resolve` **先按 `dst` 送卡，再执行 `ast`** | Master 01:13「把宣言处理区域的卡各自送去所应到达的区域」；本契约 §3.1 |
| 4 | 原实现无此约束 | `payCost` 的费用卡进 `zones.decl`（同一 `dq`、`pd=1`），`resolve` 时由 `chainFlushCost` 统一送墓地 | 实现比初稿的「直接进墓地」更好用：玩家在结算前看得见自己付了哪几张；规则上等价（费用卡最终仍进墓地） |

> **2026-12-10 再次修订**：第 4 条只在 **manual 模式**保留。规则 1197 明写费用卡在「宣言の処理時」就进墓地
> （0603 手顺 3 的支付发生在宣言成立前），停在宣言区到 resolve 属于**多留了一个不应存在的中间态**。
> auto 模式改为：`declare/respond` 带 `costIds` 当场支付直接进墓；`payCost` 兼容路径也直接进墓。
> 证据与回归：`e2e AR-02`（不带 costIds / 属性不符都被拒；正确支付后 decl 区只有本体、墓地 +2）。

**落点不确定时不猜**（本节留白口径）：`char` / `item` / `area` 的宣言若未带 `slot` / `host`，`resolve` 后卡**留在宣言区**，只写日志「请手动登场到指定格」。只有 `other`（EV）的 `trash` 是定死的，可以直接送。

---

## 4. 并行分工（第一期，3 个子代理，域隔离）

| 任务 | 域 | 文件 | 出口 |
|---|---|---|---|
| **T-024** chain 状态机 + 5 op + AST v0 | A | `server/api.php`、`server/rules/effects.php`（新） | `e2e_check.js` 新增 `CH-01~CH-08` |
| **T-025** 自动结算 UI（开关 / 窗口 / 无对应 / 日志） | B | `web/app.js`、`web/index.html` | `ui_flow_check.js` 新增 `A-U01~A-U04` |
| **T-026** AI 接同一接口，对应窗口自动 pass | D | `tools/ai_opponent.js` | `--selftest` 不卡死，日志出现完整连锁 |

- A 域独占 `server/*`；B 域独占 `web/app.js` + `index.html`；D 域独占 `tools/ai_opponent.js`。
- **断言文件按域分**：`tools/e2e_check.js` 属 A（T-024 写）、`tools/ui_flow_check.js` 属 D 但 T-025 需要写它 →
  **破例**：T-025 只允许在 `ui_flow_check.js` **追加**断言（不许改既有断言），并在交接单声明改了哪几行。
- 三个任务都**只加不改**：现有 29 个 op 的语义、`declAdd/declCost/declPay/declClear` 一律保留（手动桌面还要用）。

---

## 5. 风险

| 风险 | 处置 |
|---|---|
| 前端已有另一套 decl 语义，与 chain 打架 | chain 只接管「自动结算开着」的路径；开关关掉 = 走老 op，两条路不交叉 |
| `eff` 自由文本解析错 | v0 白名单极窄，命中不了就 `unknown`；断言覆盖「unknown 不执行」 |
| 结算后无法撤销 | `resolve` 照常进 `hist` 撤销栈（沿用现有 undo 机制），一期至少要能 undo 一步 |
| 三端并行改契约 | 契约冻结在本文档 §3，任何改动先在任务卡回执里提出，由主控统一改本文档 |

---

## 6. 出口标准（第一期验收）

```bash
node tools/collab.js verify --full
# 实测 2026-12-06 02:4x：语法 20 js · engine 57/57 · ui_flow 152/152 · e2e 234/234（114.4s）
```

- `e2e` 增量 = `CH-01~CH-12`（12 条，不是当初设想的 8 条；编号按实际落地为准：`CH-09` 是嵌套对应 A→B→A，
  `CH-10` EV→trash、`CH-11` 未指定 slot 留宣言区、`CH-12` 落进已有角色格 → 破弃）。
- `ui_flow` 增量 = `A-U01~A-U09`（9 条）。
- 外加手工判据（双 AI 自测）：一场对局里出现「宣告 → 对方 pass → 结算 → 日志写明抽了几张」。

### 6.1 第三期入口条件（第一期遗留）

| 事项 | 为什么必须做 |
|---|---|
| `respond` 的**类型限制**（规则 1105：基本能力/特殊能力/EV/支持） | 现在允许任意手牌对应，是规则缺口 |
| 宣言时可选 `slot`（`dst` 落格） | 现在缺省留宣言区 + 提示手动登场；UX 上要补手势 |
| `resolve` 校验 `paid` | 现在不校验，费用可白嫖（`payCost` UI 已补，但后端仍不拦） |
| `ast.php` 接入 `effects.php` | 见 `docs/29 §9.3` 的执行口径表（**不要**写成「steps 非空就执行」） |

### 6.2 已裁定但未实现：宣言时机连宣言多张（道具挂载）

**缺口**：`host` 的定义是「链上**自己那条**角色宣言的 seq」（§3.1）。而 `resolve` 清链后 `chain=null`，
新开的链里没有可指的 host —— 于是「角色已经在场上、想给它装道具」这条**永远进不了 chain**，只能手动 `move`。
真实规则里道具是跟着角色登场宣言**同时宣言**的，而现在的 `declare` 一次只收 1 张、交完优先权就再没机会，这条时序被切掉了。

**裁定（2026-12-06 03:0x，方案 1）**：`declare` 接受 `ids:[...]` **多张**，同一条 `dq`；道具用 `host` 指向**同批**里的角色那条 seq。
理由：最小改动，`chainFlushCost` / `dst` / 逆序结算全都不用改，且顺带补上「宣言时机可以连宣言多张」这个规则缺口。
落选的方案：`host` 指向场上已有角色（失去「同一条链」的一致性，要新写「找宿主」校验）、新增 `equip` op（op 表扩到 35，且绕开「宣言时机」概念本身）。

**为什么当时不做**：`declare.ids` 从 1 张变 N 张是契约改动，会同时牵动 B 域手势（多选）与 D 域 AI，
A 域一改另两域当天就得跟着改，等于把已绿的 236/152 全部推倒重验；而它不阻塞 Master 当前要的东西（单人局能真打起来、能看见询问对应）。道具手动 `move` 一版可用。

> ⛔ **已在 2026-12-10 废止（`cea6f16`）**：复核规则 `0810` / `0814` 后确认
> **「角色 + 道具同批登场」不成立** —— 角色登场与道具装备是两个独立行动，
> 道具必须对**已在场**的角色单独宣言。原文的多张方案（含 `chainMountItems()`）已删除。
> 现行契约见 **`docs/31 §2.2`**：`declare` / `respond` 的 `ids` **只能 1 张**，
> `>1` 直接被 `chainBatchCheck()` 拒绝；道具走独立 `declare`，`host` = 自己场上**已有**的角色实例 id。
> **本节保留为历史决策记录，不要再照它判断现状或实现。**
