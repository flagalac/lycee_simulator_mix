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
      { "seq": 1, "seat": "1", "i": 12, "card": "EV-0656", "layer": "other",
        "dst": { "zone": "trash" },
        "ast": { "type": "draw", "n": 1 }, "paid": true }
    ],
    "priority": "1",
    "window": "response",
    "passes": { "1": false, "2": false }
  }
}
```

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
- `window`：`declare`（等待首次宣言）/ `response`（等待对方是否对应）/ `resolve`（双方都 pass，可结算）。
- `priority`：当前拥有优先权的座位（`'1'` / `'2'`）。

### 3.2 五个 op（`applyOps` switch 新增 case）

| op | body | 前置校验 | 效果 |
|---|---|---|---|
| `declare` | `{ids:[i], slot?, host?}`（1 张） | 卡在**自己手牌**；`window!=='resolve'`；`seat===priority` | 卡 `move` 进 `zones.decl`（`dq=seq`）；按 layer 算出 `dst`（`char`/`area` 取 `slot`，`item` 取 `host`，`other` 固定 `trash`）；写 `ast`；`window='response'`；**`priority` 交给对手** |
| `payCost` | `{ids:[i...]}` | 自己那条已 declare 且 `paid!==true`；卡在**自己手牌** | 逐张进 `zones.decl`（同一 `dq`，标 `pd` 费用卡）；全部付清后 `paid=true`；不改 `window` |
| `pass` | `{seq?}` | `seat===priority`；`window==='response'` | `passes[seat]=true`；双方都 true → `window='resolve'`，`priority` 归还链主（`items[0].seat`） |
| `respond` | `{ids:[i], slot?, host?}`（1 张） | `window==='response'`；`seat===priority`；**不能对应自己的宣言**；卡在**自己手牌** | 追加 `items` 末尾（`seq` 续接，算出的 `dst` 同上）；`priority` 交给对手；`passes` 重置为双方 false |
| `resolve` | `{}` | `window==='resolve'`；`seat===priority` | 取 `seq` 最大的一条：**① 按 `dst` 把该条的卡从宣言区送出去**（`trash` → 墓地；`field+slot` → 该格位，沿用现有 `case 'move'` 的「已有角色则破弃 / 6 格已满」规则；`field+host` → 装到那个角色上；`dst:null` → 不动）**② 执行 `ast`** ③ 写日志 ④ 移除该 item；`items` 空 → `chain=null` |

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
# 期望：engine 57 / ui_flow 143+4=147 / e2e 222+8=230 全绿
```

外加手工判据（双 AI 自测）：一场对局里出现「宣告 → 对方 pass → 结算 → 日志写明抽了几张」。
