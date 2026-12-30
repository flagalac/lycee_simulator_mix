# docs/45 — 特殊能力自动化（2026-12-16 Master 裁决立项）

> 上游：`docs/38`（可行性结论「不建议」）· `docs/39/40`（三桶运行时框架，已交付零选择子集）
> 裁决：Master 2026-12-16「特殊能力自动化 要做。继续推进。」——`docs/38 §7.1` 的悬置项至此结案为 **做**。
> ⚠️ 本文是立项 + 契约冻结，**具体候选清单与第一阶段范围待三域研究报告回填**（见 §4）。

---

## 1. 裁决与纪律口径（最关键，先写死）

`docs/38` 的「不建议」建立在一条推论上：**70.9% 的特殊能力需要玩家选目标，自动执行 = 替玩家选 = 违反 `AGENTS §0`「不猜」**。

这条推论只对了一半。Master 裁决「要做」之后，合法形态必须重新界定：

| 形态 | 是否违反 §0 | 说明 |
|---|---|---|
| 服务端**自己挑**目标（「相手キャラ１体」随便选一个） | ❌ 违反 | 就是「猜」，依然是禁区 |
| 服务端**延迟到时点**自动触发需玩家表态的效果 | ❌ 违反 | 「延后时点」仍是禁区 |
| **玩家通过 UI 明确选择 → 服务端按选择执行** | ✅ 不违反 | 目标由玩家定，服务端只做合法性校验 + 结算 |
| 零选择、单卡定死的效果（抽/弃/横置/进墓等） | ✅ 不违反 | 现有白名单与三桶子集，继续扩大 |

**结论：「做」= 建设「玩家选目标 → 服务端执行」的闭环 + 继续扩大零选择白名单；不是把 9749 条全量硬编码。**

`AGENTS.md §0` 原有「涉及目标选择一律降级提示原文」的表述需要按本口径微调——**玩家已明确选择的目标不再属于「涉及目标选择」的禁区**（见 §6 待改清单）。

## 2. 现状基线（动手前实测，别用 docs/38 旧数字）

| 项 | 当前值（2026-12-16 复跑） |
|---|---|
| engine | 57/57 |
| store | 37/37 + parity 19/19 |
| ast_check | 496/496 |
| docs_claims | 26/26 |
| ui_flow | 167/167 |
| e2e | 352/352 |
| 三桶落盘 | 1665 条（13.82%），activation 41 / trigger 1624 / continuous 0 |
| cont 白名单 | 32 张（12-14 静态 22 + 12-15 D 类 3 + 12-16 A 类 5） |
| 对局级计数 | `$r['gameUse']` 三子表（declare / effect / stack） |

## 3. 三阶段推进框架

| 阶段 | 内容 | 域 | 门禁 |
|---|---|---|---|
| **S1 基础设施** | 目标选择 ask 骨架（服务端中间态 + 前端交互 + 合法性校验）；不新增卡 | A + B | 复用现有对应/盾代受 ask 范式，不另起一套 |
| **S2 首批卡** | 从研究报告的高价值零选择候选里挑 ≤30 张落地；选目标卡只做「选完能执行」的 | A + D | 每张卡走原生卡文核对，不猜 |
| **S3 扩大与收口** | 按句式族批量扩（牌库操作 / 除外 / 换位 / 数值修正…）；审核 + 全量闸门 | A + B + D | 不违反 §0，覆盖率上调需带实测 |

## 4. 研究报告回填区

> 三路只读研究：①卡池侧候选与目标句式分布 ②服务端执行层 / op 缺口 ③前端选目标 UI 挂点。
> 回填后在此处写死：第一阶段卡号清单（≤30）、目标类型优先级、op 缺口三分类。

### 4.2 服务端执行层（已回填，源码实测）

**两条硬编码降级点（能力自动结算当前为零的根因）**：
1. `chainAbilityItem()`（api.php:3637）把 `ast` **写死** `['type'=>'unknown','raw'=>'能力宣言（没有卡：效果与使用代偿都请手动处理）']`；这条 raw 是内部说明，不是能力原文。
2. `case 'resolve'` 能力独立分支（api.php:6141-6150）**永远只 addLog「请手动处理能力效果…」+「能力原文：…」然后跳过**，根本不调 `applyEffect()`。注释明写「能力效果几乎都涉及目标选择/延后时点，按 §0 必须降级」。

**第三处收窄**：`triggerTimingSteps()`（:1946）只接受 `draw/discard/trash/rest/wakeup` 五类，choice/条件/其它节点返回 null → 诱発不入队。

**EFFECT_AUTO_TYPES**（effects.php:39）= `['draw','discard','rest','wakeup','trash']`；`triggerCanAutoStep()`（:2347）更窄：`discard` 只认 deck→self/opp 或 opp 手牌随机（己方手牌破弃拒），`trash|rest|wakeup` 只认 self 且 cid 在自己 field。

**目标选择中间态：完全没有**（源码实测）。房间初值键（:414-447）无 pending/selection/target/ask。`$secret` 是单次请求回传通道，不落盘，不能当 pending 容器。

**可复用 ask 骨架**：`damageDiscard()`（:2597）返回 `['ask'=>true,'left'=>N]` → `battleResolve()` 写 `battle.pendingDmg` + `ph='damage'` → 玩家 `battleDamage` op 带 `via=shield|deck` 表态 → 结清清 battle。即「服务端写中间态 → 公开快照 → 玩家 op 带选择 → 服务端执行」的完整范式。`handAdjust`（:5710）是「同包带 ids + 服务端校验」的另一范式。

**op 缺口三分类（实测）**：
| 分类 | 项 |
|---|---|
| 已具备 | 牌库顶/底操作与洗牌（`draw`/`recover`/`move where=top,bottom`/`shuffle`/`see`） |
| 部分具备 | 永久数值修正（`modify` 改 ap/dp/sp，只增量；⚠️ 2026-12-27 实测 `case 'modify'` 已支持 sp，旧表述「无 SP」已过期）· 定向除外（`move zone:exile` 但无原子理由）· 换位（`move→field` 到空格，无两卡原子交换）· 条件求值（`triggerCondEval` ~10 句式，chain resolve 不求值）· 时机状态机（6 类固定 hook，无自定义时点） |
| 完全缺失 | **能力授予/丧失** · **禁止效果** |

**架构要点**：新 `$r['selection']` 容器（进 hist 快照键 `sl`，undo 同步恢复）+ 新 op `selectTarget`；合法性只在服务端 `selectionPrecheck()` 校验；sanitize 必须显式决定下发范围（候选含私密区要 hideCard）；once 键登记时已消耗，玩家不答会永久丢失，需回合末清理；`triggerResolveOne` 的 `$backup` 只适合同一请求原子回滚，跨 op 要改幂等键。

### 4.3 前端 UI 侧（已回填，源码实测）

**一套浮层**：全项目共用 `#modal` / `#modalBox`（index.html:191），不造第二套。`modal()`(app.js:2555) / `closeModal()`(2599) / `bindModalDismiss()`(2612) / `modalConfirm()`(2568) / `modalPrompt()`(2582)。

**可直接复用的选卡范式**（都是 modal + `.peekcard` 列表）：`pickTapCost`(1517) · `battleDefendMenu`(306) · `supportForTarget`(275，唯一候选直接执行、多候选弹窗) · `chainDeclareItem`(1652) · `chainRespondAbilityMenu`(1422，选选项)。**两段式**：`emptySlotMenu`(2809) 先选层→点手牌卡→落格位；`stackMenu`(3026) 多选卡 + Set 高亮。

**op 发送**：`op(...ops)`(1194) → `api({act:'op'},{room,pass,token,ops})` → `Promise<state|null>`，warn 自动 toast(1202-1205)。`LyceeApp`(3361) 导出 op/api/getState/getMe/getCards/toast 等，**未导出 modal/renderTable**——UI 改动只能落在 app.js 内部。

**挂点决策**：采用候选 **A**——服务端下发候选 ids + 文案 → 复用 `modal` + `.peekcard` 单选列表 → 点选回传 `selectTarget` op。理由：改动量小、与拖拽/选中互斥风险低；候选 B（桌面卡点选）会和 `attachDrag` pointerdown(2392) 冲突、易误触，放弃。

**文案铁律**：AGENTS.md §4（210-225）可见文本 / title / 右键菜单 / 确认弹窗禁止「规则+数字」，前端 U-E11 扫 DOM+title、服务端 warn/addLog 由 e2e TXT-01 守门；能力名空写「能力 N」不编名(1441)；卡名一律 `esc()`；提示原文已有 `.hint` 样式(style.css:24)。

**P1-3.2 分组可挂新入口**：`fieldCardMenu`(2876-2880) 的 `mk(label, fn, tip, cls, quick|fine)` 第 5 参决定落 quick/moves/fine 组，CSS 已就绪(style.css:458-463)。⚠️ 分组必须保持 `open`、项必须保留 `.mitem`（测试按文案找按钮并派发 click）。

### 4.1 卡池 / 分类器侧（已回填，实测）

**落盘 1665 条**：activation 41 / trigger 1624 / continuous 0；card_type CH 1662 / EV 3 / IT 0 / AR 0。字段满值：cid/ability_index/raw_text/status/cost/auto_resolvable/runtime_kind/card_type/era/src_type/process/record_role；39 条 effects 为空 = `ast.type='seq'` 复合句（op 藏在 steps，effects.php:207 支持逐句，非漏网）。

**🚨 决定性事实：白名单外候选 = 空集**。筛选 `status==='verified' && auto_resolvable===true` 且 op 超白名单 → **0 条**（摊平 ast.steps 后仍 0）。落盘 1641 条 auto 的 op 100% 落在 `draw/discard/rest/wakeup/trash`，**本来就在自动执行**。→ 原定「挑 20+ 张白名单外高价值卡」不成立，不能编造；`ast_check.js:468` 的标注-引擎同源守门是必然结果。

**另一关键事实**：`server/` 全目录对 `ability_annotations` **零引用**——该 JSON 是离线审计产物，不参与运行时；引擎实时用 `server/rules/ast.php` + `effects.php` 解析 `web/cards.json`。「标注 auto=true」≠「引擎真的执行」，必须 e2e 实测。

**真正缺口**：未分类 **10454 条**（占 12044 的 86.8%）。docs/38 的 9749/6760 与当下 10454 属同类「未解析」集合随卡池增长的变化，非矛盾。

**目标 / 位置句式分布（9728 卡 / 9535 有 eff，实测命中卡数）**：
| 句式 | 命中卡数 | 唯一文本 |
|---|---:|---:|
| **キャラ１体** | **2745** | 1952 |
| 味方キャラ | 1586 | 1068 |
| 相手キャラ | 1377 | 917 |
| 一番下 | 1090 | 733 |
| 指定する | 445 | 320 |
| 一番上 | 429 | 295 |
| 選ぶ | 330 | 211 |
| 好きな値/数 | 258 | 176 |

→ 选目标 UI 优先支持：**选单个角色**（最大头）→ 我方/对方角色筛选 → 显式选择动词。「一番上/下」多为系统取顶底，不进 UI；「ランダム」不需 UI。

### 4.4 第一阶段冻结结论（主控裁决）

**放弃「扩大零选择白名单」作为第一步**——实测该集合为空，白名单内零选择句已在跑。改为：

> **第一阶段 = 建设「玩家选目标 → 服务端执行」闭环（S1），不挑卡。**
> 具体：服务端 `$r['selection']` 中间态 + `selectTarget` op + `selectionPrecheck()` 合法性校验；
> 前端复用 `modal + .peekcard` 单选弹窗；先打通「能力条目」这条死通道
> （`chainAbilityItem` 写死 unknown + `resolve` 只写日志），让「能一眼定死、无需选目标」的能力
> 真正进入 `applyEffect()`；需选目标的走 selection 闭环，玩家答完再执行。

门禁：不违反 §0（服务端不猜目标）；不新增无调用方的 op；全量闸门保持绿。

### 4.5 selection 契约（S1 冻结，A/B 两域按此实现，不许各自解释）

**房间状态**（`$r['selection']`，无则为 null）：
```js
{
  id: 'sel|<rev>|<seq>',        // 唯一；前端用它去重，防轮询重复弹窗
  seat: '1'|'2',                // 唯一合法回答者
  source: 'ability'|'trigger',
  kind: 'card',                 // 第一阶段只做 card；slot/数值不在本期
  candidates: [{seat, zone, i, c?}],  // c 仅在公开区下发；私密区只给 i/zone/seat
  count: 1,                     // 必须选几张（第一阶段恒 1）
  prompt: string,               // 给玩家的文案，禁止「规则+数字」（AGENTS §4）
  raw: string,                  // 能力/诱发原文，可原样展示，不猜不删
  ctx: { ability?:{i,n,cid,text}, trig?:array, steps?:array }  // 延迟执行上下文
}
```

**新 op**：`{op:'selectTarget', ids:[i,...]}`。

**合法性（只在服务端）**：新函数 `selectionPrecheck($r,$seat,$op)` 校验——selection 存在、`seat` 匹配、`i ∈ candidates`、`ids` 数量 == `count`、无重复、未过期。失败 → `secret.warn` + `continue`（压快照前），rev 不变。参照 `chainPrecheck`(api.php:3985) / `handAdjust`(:4335) 的拒绝带写法。

**快照/undo**：`api.php:4495-4529` 的 hist 快照加键 `sl`；`case 'undo'`(:5498-5543) 同步恢复（`array_key_exists('sl',$snap)` 守老房间）。

**下发范围**：`sanitize()`(:2618) 对 `selection` 显式处理——回答者本人拿完整候选；对手/观战拿 `candidates` 但剥 `c`（私密区不泄露卡号）。

**生命周期**：`selectTarget` 成功后立即 unset selection 并执行 `ctx`；`turnPass`/`phaseNext` 清理过期 selection（防玩家不答永久卡住）。

**前端（B 域 app.js）**：轮询 state 检测 `S.selection && S.selection.seat===mySeat() && !shownSelIds.has(S.selection.id)` → 复用 `modal()` + `.peekcard` 单选列表（`pickTapCost`:1517 范式）→ 点选后 `op({op:'selectTarget', ids:[i]})`；取消/Esc 不回传，允许再次点开。文案走 `.hint`，卡名 `esc()`，能力名空写「能力 N」。

**不做**：第一阶段不接 `kind:'slot'`/数值选择；不改 `contSelectTargets()`（那是常时自动求值，非交互）。

## 5. 风险与不做边界

- **不猜**：玩家没明确选的目标、延后时点、需要推断数值的，一律继续提示原文。
- **重复造轮**：现有 ask 骨架（对应宣言 / 盾代受 / 战斗表态）优先复用；新写一套必红。
- **死代码**：`docs/38 §8` 那六类规则（切札 / 探す / 入れ替える / 能力値修正 / 能力得失）若仍无卡调用方，不新增 op。
- **数据前置**：`sex` 已于 2026-12-17 全量回填（`docs/43 T7-D1` ✅；8368 CH：female 7129 / male 1123 / both 6 / none 110；含 FAQ 勘误 CH-3310→both、CH-3472→male）；AR-0147 / IT-0126 的性别条件可求值，是否自动仍取决于 AST/执行白名单。`both`（性別：男女）因 FAQ/规则书未裁定，`triggerCondEval` 返回 null → manual。

## 5.5 S1 实现回填（2026-12-16，A/B 两域已落地）

**服务端（A 域，`server/api.php` +244 行）**：
- newRoom 加 `selection=>null`（:449）；loadRoom（:318）+ applyOps 顶（:4360）调 `ensureSelection` 兜老房间。
- 新函数：`selectionPrecheck`（:3472，存在/seat/ids 数量/∈candidates/无重复/未过期，过期字段 `expiresRev`=创建 rev+1）、`abilityZeroChoiceAst`（:3506，白名单零选择判定 + 拒己方手牌破弃/unparsed/requires）、`abilityTargetSelection`（:3535，保守构造单角色 selection）。
- sanitize（:2641）：回答者拿完整 candidates（含 c）+ 最小 `ctx.ability{name,n}`；对手/观战剥 c 与整个 ctx；`source` 一律剥。
- `selectTarget` 前置 precheck（:4618）拒绝走 secret.warn + continue（rev 不变、不压快照）；新 case（:5713）先存 ctx 再 unset selection，`ctx.ability`→applyEffect、`ctx.steps`→triggerExecStep 逐条。
- hist 快照加 `sl`（:4679）；undo 用 `array_key_exists` 守老快照（:5684）；turnPass/phaseNext/restart 清 selection。
- **能力 resolve 分支三档**（:6338）：① 零选择白名单 → 覆盖 `chainAbilityItem` 写死的 unknown，真进 applyEffect；② 「相手/味方キャラ１体」类 → 挂 selection 等玩家答；③ 其余维持原文提示不变。

**前端（B 域，`web/app.js` +60 行）**：`maybeSelectionPrompt()`（:1898）+ 模块级 `shownSelIds`（:1897）去重；`renderTable()`（:1861）调用。复用 `modal + .peekcard` 单选；取消/Esc/遮罩不回传且摘 id 允许重弹；私密区候选只显示区域+实例号不编卡名。

**实测能力可解析数字（A 域 PHP CLI 跑 ast.php parse 对 `.cards`）**：cards 9728 / 能力条目 17417 / 有文本 12044 / AST 落白名单 1715 / 无 unparsed+requires 全白名单 1668 / 再排 3 条己方手牌破弃 → **可自动 1665**。类型分布 unknown 7575 / choice 2340 / discard 1170 / draw 452 / costed 273 / trigger 141 / seq 89 / trash 4。
⚠️ 1665 与 §4.1 落盘数同值属**两个独立口径撞同值**（一个是 AST 白名单实测、一个是人工标注落盘），不作互证采信——只是数量巧合。

**偏离点裁决（主控）**：(a) 回答者保留最小 `ctx.ability{name,n}` → **采纳**（前端已按此实现，玩家本就知道自己在宣言哪条能力，不构成新情报）；(b) `expiresRev`=创建 rev+1 → **采纳**（与 revealed 同风格）；(c) 保守构造选目标、选完 choice/unknown 仍降级 → **采纳**（不猜，具体卡效果执行属 S2）；(d) restart 也清 selection → **采纳**（防脏引用）。

**基线同步**：op 全集 49→**50**（新增 `selectTarget`），`e2e B-42` 清单 + `docs/03` op 表已同步。

## 6. 待改清单（落地时同步）

- [x] `docs/38 §7.1` 悬置项标记为「Master 2026-12-16 裁决：做，见 docs/45」
- [x] `docs/03` op 全集 49→50 + `e2e B-42` 清单同步（`selectTarget`）
- [x] `AGENTS.md §0` 边界表述微调（玩家明确选目标的不再属于禁区）+ op 全集口径（已在 `AGENTS.md §0` 与 `docs/03` 完成，2026-12-31 补勾）
- [ ] `docs_claims_check.js` 加第一阶段覆盖基线守门（可选，S2 卡落地后再加更稳）
- [ ] `AGENTS.md` 基线数字（e2e 条数若因新 RK 增加需同步；本轮暂无新断言，仍 352）

## 7. S2 待办（Master 裁决「继续推进」的下一阶段）

- 能力授予/丧失、禁止效果两类 op **完全缺失**——属「长而完整的代码块」，按 Master 2026-12-16 指示派 Gemini Web 发包（GitHub 镜像 + `site=gemini`，产出主控复验后合入）。
- 5 类部分具备（永久数值修正只增量、定向除外无原子理由、换位无两卡交换、条件求值 chain 不求值、时机状态机无自定义时点）逐个评估，只做有真实卡调用方的，避免死代码。
- 需选目标的**具体卡效果执行**：S1 闭环已通，选完目标后 choice/unknown AST 仍降级——S2 按卡逐张补执行，不猜。
- `sex` 数据（T7-D1）已回填（2026-12-17）→ AR-0147 / IT-0126 可进入 S2 复评。
