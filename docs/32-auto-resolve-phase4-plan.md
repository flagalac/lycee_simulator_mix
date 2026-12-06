# docs/32 · v4.0 第四期规划（补齐剩余规则缺口）

> 立项 2026-12-06 22:1x（Master：「将目前完成的进度和下一步计划写入工作空间日志里」+「继续完成未完成的任务」）
> 上位：`docs/28`（一期契约）· `docs/29`（二期 AST/普查）· `docs/31`（三期契约）
> 现状：`HEAD=57ae170`，工作区干净；基线 **20 js · engine 57/57 · ui_flow 156/156 · e2e 244/244 · ast_check 434/434**。
> 日志：`.workbuddy/memory/2026-12-06.md`「工作空间日志：进度 + 下一步计划」。

---

## 1. 未完成清单（按优先级）

| 优先 | 项 | 域 | 现状 / 依据 |
|---|---|---|---|
| **P0** | 真人 UI 站位限制 | A + B + D | `data/card_poslimit.json`（9827 条，点阵 `"RRR/wRw"`）不在 `/web/` 门禁内；AI 侧 `allowedSlots()` 已接，真人侧 6 个「手牌→场地」入口只拦同名（`deployBlocked`） |
| **P1** | 费用属性匹配 | A + D | `payCost` 只验「卡在自己手牌」，不验颜色。规则 `0710` 使用代償：コスト；`cost[]` 是要求属性符号，`a[]` 是支付卡产生的属性。AI `planCost` 已按颜色挑卡，服务端可复用同一判据 |
| **P2** | 角色「基本能力 / 特殊能力」对应 | A + B + D | 规则 1105 四类，三期只放了 EV/IT/AR（`docs/31 §5`）。需无卡能力条目（`dst:null`）+ 能力选择 UI，跨三域 |
| **P3** | AST v2：`if/trigger` 节点 + 代价行结构切分 + 动作词汇表 | E + A | `docs/29 §9`：放宽阶梯 930→996→**2561**（拆条件触发 +1565，`とき`1457 / `場合`283）；40.4%（3927 张）卡在代价行/属性行混排；v1 全卡池整段命中 `auto=0` |
| **P3** | `host` 跨批指定 · 手牌 n>40 溢出 · 能力 `[T]` 幻影 · M6 上线 | — | 前两项 `docs/31 §5` 明确不做；后两项历史遗留 / 暂缓 |

---

## 2. P0 冻结契约（本期开工唯一依据）

### 2.1 公开数据接口

```
GET /server/api.php?act=poslimit
→ {"ok":true,"count":9827,"poslimit":{"CH-0071":"www/RRR", ...}}
```

- `act` 走 **query**（`AGENTS.md §2`）；成功判「无 `err`」，不依赖 `ok`。
- 纯公开数据：**不含房间、token、账号信息**，不需要入座；用 `lycee_json()` 输出（`docs/28` X-08/X-09 的序列化护栏）。
- 允许 `Cache-Control: public, max-age=3600`。数据文件不可用时 503 + JSON，不返回空 body。
- `AGENTS.md §2` 的 act 清单补 `poslimit`。

### 2.2 点阵判据（与 AI 侧 `tools/ai_opponent.js:202 allowedSlots()` 逐字对齐）

- 格式 `"aaa/bbb"`，`a` = AF G/H/I，`b` = DF J/K/L；`R` = 红点 = **可登场**，`w` = 白点 = 不可。
- 全库只有 `R` / `w` 两种字符（实测）。`www/www`（82 张 CH）= 任何格都不能登场。
- 缺记录 / 格式非法 / 数据未加载 → **一律放行**（软辅助，绝不把正常操作变死键；`docs/19 §3.4` 同源纪律）。
- **只对 `src==='hand'` 且 `layer==='char'` 生效**：场内换位不误伤（与同名拦截同一条纪律），道具/场地/事件不套角色登場制限。

### 2.3 前端接线

- `POSLIMIT` 在 `loadCards()` 里异步拉取；失败只 `console.warn`，`POSLIMIT=null` → 全部放行。
- `deployBlocked(ids, slot?)` 扩展第二参数：同名判定之后、`slot` 存在时追加点阵判定；拦下则 `toast('这张卡不能登场到该格位')`（**不写规则行号**，`AGENTS.md §4`）。
- 4 个「手牌→场地」入口传入已知格位：拖拽→格位、拖拽→场地容器空白、peek「→ 场地（正面）」、空格右键「上角色」。
- 「场地容器空白」与 peek 没有显式格位：用 `firstAllowedEmptySlotForMySeat(cid)` 从允许集合中挑第一个空格并**显式带 slot 发 op**；若允许集合全被占 → 拦下并提示，不再让服务端 `firstEmptySlot` 猜出非法格。
- 拖到**宣言区空白处**（不带 slot 的 `declare`）不判站位：服务端留白、卡不落格，结算时由 `dst.slot` 决定；玩家手动登场那一拍再判。

### 2.4 明确不做（P0 边界）

- **服务端不重复校验**：本期只做「前端软辅助」。绕过前端直接发 `move/declare` 仍能落到非法格；权威校验排 P0-b（下一轮，改 `fieldPlacement()` 共用实现，不另写一份）。
- 不改 `data/card_poslimit.json` 内容与 ETL；不改 AI 侧 `allowedSlots()`。

### 2.5 断言（`tools/ui_flow_check.js`，D 域）

| id | 判据 |
|---|---|
| `C-U01` | `act=poslimit` 返回合法 JSON、`count>=9800`、含样本卡 `CH-0071="www/RRR"`；无 `err` |
| `C-U02` | `www/RRR`（仅 DF）的手牌角色拖到 AF 格 → wire **无** `move`/`declare`，toast 含「不能登场」 |
| `C-U03` | 同一张卡拖到 DF 格 → wire 正常；且**场内换位**（src≠hand）不受点阵影响 |

---

## 3. P1 待考古口径（开工前必须定案，不许猜）

1. `cost[]` 是**属性符号的多重集**（`["Moon","Moon","Moon"]`），支付卡 `a[]` 产生各 1 点。需核对规则 `0710` 附近「使用代償の支払いの宣言」的三步手顺与「支払った要素と要求された使用代償の比較」。
2. 「無属性のコスト１つの支払いは、あらゆる属性のコスト１つによって満たされます」—— 无属性支付卡（`a=[]`）如何计入？规则原文在 `○無属性` 节，需与手顺节交叉核对（`AGENTS.md §5` 考古纪律）。
3. 余分：`NOTES` 说「手札のカードを余分に破棄することは可能ですが、余剰したコストを別の支払いで利用することはできません」→ 允许多付、禁止跨宣言挪用。
4. 定案前**不改服务端**，只出考古结论（写进本文档 §3.1）。

---

## 4. 出口（P0 已实测达标）

```bash
node tools/collab.js verify --full
# 实测：20 js · engine 57/57 · ui_flow 159/159 · e2e 244/244（143.4s）
node tools/ast_check.js   # 434/434
```

P0 已同步 `AGENTS.md §2`（act 清单补 `poslimit`）/ `§3`（156→159）与 `.collab/STATE.md`，提交前缀 `[wb]`。

## 5. 执行纪律

- 按 `AGENTS.md §6` 拆域；共享 git index，只 `git add <明确路径>`，commit 前 `git status --porcelain`。
- `phase3-ai2` 刚因 DEEPSEEK4.1flash 429 失败（00:26:45 重置）；本轮先由主控本地实施 P0。若再派代理，按 429 提示切默认模型；失败即本地接管，不留半成品 WIP。
- 每完成一项：跑全量、改基线、写日志、提交；未完成项照实列在下一轮计划里，不冒充已交付。

## 6. P0 收口记录（2026-12-06）

| 域 | 文件 | 落地 |
|---|---|---|
| A | `server/api.php` | `act=poslimit`：`lycee_json()` 输出 9827 条、`Cache-Control: public, max-age=3600`、数据不可用 503+JSON；**不改 `router.php` 白名单** |
| B | `web/app.js` | `POSLIMIT` + `posAllowedSlots()` + `deployBlocked(ids, slot?)` + `firstAllowedEmptySlotForMySeat()`；4 个入口显式带 slot |
| D | `tools/ui_flow_check.js` | `boot()` 的 poslimit stub + `mkDesk(label, bootOpt)` + `C-U01~C-U03` |

**实现期发现的契约外冲突**：`CH-0003` 点阵 `wRw/RwR`（G 白点），而 `B-U01/B-U02/B-U04` 全把 `CH-0003` 拖到 G。
真实点阵一旦加载，三条断言必红。解法不是改测试卡、也不是给产品代码开后门，而是 `boot()` 的 fetch stub 把 `act=poslimit` 默认返回**空表**（`{}`）→ 前端「缺记录一律放行」；C 段用 `o.poslimit` 注入点阵测拦截，`'real'` 才走真实接口。既有 156 条零改动。

**两条实现口径补充**（冻结契约未写、开工后定案）：

1. 站位只判**自己的**格位：AF/DF 是相对自己场地的登场制限，拖到对方场地是搬运不是登场。
2. `firstAllowedEmptySlotForMySeat(cid, i, fallback)` 带 `fallback`：无站位数据 / 非手牌（peek 卡组顶底）/ 非角色时**一字不改**沿用旧落点，只有「手牌角色且有点阵记录」才显式带 slot。避免把道具 / 场地卡的旧路径也改掉。
3. `deployBlocked` 拆成两段：同名依赖引擎快照、站位只依赖 `POSLIMIT`。引擎不在场时同名整段降级，站位仍能拦 —— 不能让「引擎没加载」把站位也一并吞掉。

**P0-b 待办**：服务端权威校验仍未做（本期按 §2.4 明确不做）。绕过前端直发 `move/declare` 仍能落到非法格；下一轮改 `fieldPlacement()` 共用实现，不另写一份。
