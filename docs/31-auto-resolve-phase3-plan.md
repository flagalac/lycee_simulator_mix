# docs/31 · v4.0 第三期规划（补齐规则缺口）

> 立项 2026-12-06 15:54（Master：「继续做尚未做的」）
> 上位：`docs/27`（分阶段）· `docs/28`（第一期 + 契约 v2）· `docs/29`（第二期 AST/普查）
> 现状：`HEAD=2e016be`，工作区干净；基线 20 js · engine 57/57 · ui_flow 152/152 · e2e 236/236。

---

## 1. 本期五项（按 Master 上一轮列出的「尚未做」）

| # | 事项 | 域 | 关键契约 |
|---|---|---|---|
| 1 | `respond` 的**类型限制**（规则 1105） | A + D | 只允许事件/支持（EV/IT/AR）；角色能力对应另见 §5 |
| 2 | `resolve` 校验 **`paid`**（堵住白嫖费用） | A + B + D | `needsCost` 由卡库 `cost[]` 算，无费用卡直接 `paid=true` |
| 3 | 宣言时选 **`slot`**（落格手势） | B | 拖到格位 = `declare{ids,slot}`；拖到宣言区空白处 = 不带 slot（留区提示手动） |
| 4 | ~~**道具挂载**：`declare` 收多张~~（**2026-12-10 废止**，见 §2.2） | A + B + D | 现行：道具对场上已有角色**单独宣言** |
| 5 | `ast.php` 接入 `effects.php` | A | 执行口径严格按 `docs/29 §9.3` 的表 |

---

## 2. 冻结契约（三域并行唯一依据）

### 2.1 `chain.items[]` 字段变更（相对 `docs/28 §3.1`）

```jsonc
{
  "seq": 1,
  "seat": "1",
  "i": 12,                    // 角色（批次第 1 张）的实例 id
  "cards": [                  // 新增：本次宣言的所有卡（多张时 >1）
    { "i":12, "c":"CH-5001", "dq":1 },
    { "i":84, "c":"IT-0001", "dq":1 }
  ],
  "card": "CH-5001",          // 保留：= cards[0].c，兼容既有断言/AI
  "layer": "char",
  "dst": { "zone":"field", "slot":"G" },
  "needsCost": true,          // 新增：card.cost 非空 → 要付费；空 → 免费
  "paid": false,              // needsCost=false 时 declare/respond 当场就写 true
  "ast": { "type":"unknown", "raw":"..." }
}
```

- ~~**一次宣言 = 一条 item**，多张卡只增加 `cards[]`，**不**拆成多条 item~~（**已废止**：现行 `cards[]` 恒为 1 张，见 §2.2）。
- `seq` / `dst` / `paid` 的语义不变；`i` / `card` 保留为第 1 张，向后兼容。
- `needsCost` 只在服务端算（读 `web/cards.json` 的 `cost` 数组长度），前端与 AI 从 `chain.items[]` 读。

### 2.2 `declare` / `respond` 的 `ids`：恒为 1 张（2026-12-10 起）

> ⛔ 旧契约（1~N 张、同批挂道具）已废止：复核规则 `0810` / `0814` 后确认
> **角色登场与道具装备是两个独立行动**，道具必须对**已在场**的角色单独宣言。

| op | body | 约束 |
|---|---|---|
| `declare` | `{ids:[i], slot?, host?}` | `ids` **只能 1 张**；`count>1` 直接被 `chainBatchCheck()` 拒绝，文案「一次宣言只能指定一张卡…」 |
| `respond` | 同上 | 同上；类型限制见 §2.3 |

- 道具不单独占 `seq`、不单独有 `dst`；它由**独立 `declare`** 进入链，`resolve` 时挂到 `host` 指定的角色。
- `host` = **自己场上已存在角色的实例 id**（不是链上 seq）；未指定或指向不存在的角色 → 拒绝（规则 0814）。
- `chain.items[].cards[]` 形状保留，但**恒为 1 张**；`chainMountItems()` 已删除。

> 历史（2026-12-09 ~ 2026-12-10）：一度按「`ids:[角色, 道具...]` 同批提交、同一条 `dq`」实现，
> 后判定该理解错误并废止（`cea6f16`）。函数名 `chainBatchCheck` 保留，语义已反转为「拒绝多张」。

### 2.3 `respond` 类型限制（规则 1105）

允许：**EV / IT / AR**（事件 / 支持），以及**具对应能力的角色**（见 §5）。
拒绝：普通 CH。文案：`这类卡不能用于对应（只允许事件/支持/具对应能力的角色）`。

判定放在 `chainPrecheck()` 的 `respond` 分支，`chainInHand` 之后、`chainDst` 之前。

### 2.4 `paid` 校验

- `declare` / `respond`：`needsCost = count(cost) > 0`；`paid = !needsCost`。
- `payCost`：目标条的 `paid !== true`（无费用卡不让付，避免乱丢手牌）。
- `resolve` 前置：**所有 `items[].paid === true`** 才允许结算；否则拒，文案：`还有宣言没付清费用，先付完再结算`。
- `secret.warn` 口径不变：不改 rev、不压快照。

### 2.5 `ast.php` 接入

`server/rules/effects.php` 的 `parseEffect($cid)` 改为委托 `server/rules/ast.php` 的 `lycee_ast_parse($cid)`；
`applyEffect()` 消费新 AST 时：

| AST | 处置 |
|---|---|
| `auto`（`draw`/`discard`/`rest`/`wakeup`/`trash`） | 按现有 `applyEffect` 执行 |
| `costed` + `requires` 含 `tap` | **不执行 steps**，整条写日志「需手动处理：<原文>」 |
| `costed` + `requires` 只有 `cost-declare` | 执行 `steps`；`unparsed` 逐句写日志 |
| `choice` / `unknown` / 任一句不认得 | 不执行，逐句写日志 |
| 人工登记 `partial` | 执行 `steps`，`manual` 逐句写日志 |

已知 v0 白名单（`EV-0656` 抽 1）**不能丢**：它落在 `costed + cost-declare + partial`，照上表执行。

---

## 3. 并行分工

| 任务 | 域 | 文件 | 出口 |
|---|---|---|---|
| **T-030** 后端四项（类型限制 / paid / 多张 declare / ast 接入） | A | `server/api.php`、`server/rules/effects.php`、`tools/e2e_check.js` | e2e 新增 `Y-01~Y-08` |
| **T-031** 前端落点手势（slot + 多张 declare + 付费提示） | B | `web/app.js`、`web/index.html`、`tools/ui_flow_check.js` | ui_flow 新增 `B-U01~B-U04` |
| **T-032** AI 适配新契约 | D | `tools/ai_opponent.js` | `--selftest 12` 三次全绿、带 slot、付费 0 白嫖 |

- 三个任务都按 §2 冻结契约写代码；**契约有疑问先报主控，不许各自改字段**。
- 断言文件按域分：A 写 `e2e_check.js`，B 写 `ui_flow_check.js`，D 不改断言脚本。

---

## 4. 出口

```bash
node tools/collab.js verify --full
# 实测：20 js · engine 57/57 · ui_flow 156/156 · e2e 244/244（132.4s，全绿）
node tools/ast_check.js                                        # 434/434
node tools/ai_opponent.js --selftest 12 --deck-name "八月单"   # 3 次，exit=0
```

外加手工：新房一局，真人宣言角色带 slot → AI 对应 → 结算落到指定格；给场上角色装道具走 `declare` 多张路径。

## 4.1 收口记录（2026-12-06）

| 任务 | 提交 | 实测 |
|---|---|---|
| T-031 前端 | `2e8dcc6` | ui_flow 156/156；B-U01~B-U04 四条 wire 全绿 |
| T-030 后端 | `0cfd6ac` | e2e 244/244；Y-01~Y-08 全绿；CH-01~CH-12 按新契约补齐付费步骤，断言意图未削弱 |
| T-032 AI | `4726ec0` | 三次 `--selftest 12`：declare 21/17/13 · respond 6/4/2 · payCost = needsCost · 被拒 0 · 同批 declare 2~3 次 · chain=null |

⚠️ 流程事故：`phase3-ai2` 因模型 429 频率限制失败（未交付、未提交），AI 域由主控本地接管验收并提交；
`e2e B-05b` 在收口期间出现 3 次假红（观测视角空场），单独复跑与 `verify --full` 复跑均绿，
与既有「约 1/5 概率假红、复跑即绿」记录一致，未改产品代码。

---

## 5. 明确不做 / 已知限制

- **角色「基本能力 / 特殊能力」对应**：规则 1105 允许，但 `chain` 的对应单位是「卡」，不是「能力」；
  要做成能力宣言需引入 `dst:null` 的无卡条目 + 能力选择 UI，属于下一期。本期只允许 EV/IT/AR。
- **费用属性匹配**：现在 `payCost` 只要求「手牌里的卡」，不校验颜色是否与 `cost[]` 一致。本期只堵「完全不付」，不补颜色校验。
- **`host` 跨批指定**：本期不开放，只做同批自动挂载。
- **`act=leave` 不是 op**（`AGENTS.md §2`），op 表仍 34 个（`declare.ids` 语义扩展不算新 op）。

> ⚠️ **上面这句是 2026-12-06 的快照，现在已不成立**：后续几期陆续加了
> `shieldAdd / damage / down / attack / defend / battlePass / battleResolve / ability / reserve /
> recover / mulligan / modify` 等，**当前 op 表是 46 个**（真源见 `docs/03 §已实现 ops 全集`，
> 以及 `server/api.php` 的 `applyOps` case 去重计数；`e2e B-42` 会把实际数与文档数比对）。
> 读本文档时请注意：**凡是「N 个 op」这类计数都以 `docs/03` 为准**。
