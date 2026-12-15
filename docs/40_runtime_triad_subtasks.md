# docs/40 — 运行时三桶（起动／誘発／常時）详细分工子任务清单

> 上游：`docs/39-runtime-triad-implementation-plan.md`（计划草案）。
> 拆分原则：单任务只读 1–3 个文件、代码改动控制在 ~30–150 行、严格遵循 `AGENTS.md §6` 域锁隔离（A=`server/`、B=`web/app.js+index+style`、C=`web/detail+rules+extras+gallery`、D=`tools/*.js` 除 `e2e_check`、E=`web/engine/*+docs/*+AGENTS.md`）。

---

## T0：契约冻结与规则裁决（前置门禁，零代码改动）

| 编号 | 子任务 | 域 / 角色 | 最小上下文 | 产出与边界 | 前置 / 验收 |
|---|---|---|---|---|---|
| **T0-1** | Master 三项裁决确认 | E / Master + 主控 | `docs/39 §2, §6` | 确认：① 三桶命名 `activation/trigger/continuous` 及 §2 schema；② 打标范围仅 9728 张（12044 条，FAQ 仅作语义依据）；③ 本轮 `continuous` 实现派生重算骨架 | 无前置；三项落定后启动 T0-2 |
| **T0-2** | 冻结文档与契约写入 | E / 主控 | `AGENTS.md §0`、`docs/38`、`docs/39` | 将三桶一句话写入 `AGENTS.md §0`；标注 `docs/38` 为「按 docs/39 收敛中」；在 `docs/39 §2` 锁定字段名与 `card_type`（`CH/EV/IT/AR`）映射 | 依赖 T0-1；`AGENTS.md` 行数保持约束内 |

---

## T1：打标工具扩展与数据生成（D/E 域，不碰服务端运行时）

| 编号 | 子任务 | 域 / 角色 | 最小上下文 | 改动内容（约 40–100 行/步） | 前置 / 验收 |
|---|---|---|---|---|---|
| **T1-1** | 分类器纯函数扩展（三桶 + 元数据） | D / E 域子代理 | `tools/annotate_effects.js`（`classifyAbility` 244–301 行）、`docs/39 §2` | 新增 `inferCardType(cid)` 与桶映射函数：产出 `runtime_kind`、`card_type`、`era`、`src_type`、`process`、`timing`、`modifiers[]`；`IT/AR` 单卡拆出「动作(`activation`) + 效果(`continuous`)」两条候选记录 | 依赖 T0-2；`node --check tools/annotate_effects.js` 通过 |
| **T1-2** | 全量重跑与 `--stats` 三桶统计 | D / E 域子代理 | `tools/annotate_effects.js`（`printStats` 308–334 行、`main` 372–465 行） | 扩展 `--stats` 输出三桶分布与 `card_type` 分布；保留既有 `verified`/`manual_only` 指纹不变，新条目一律标 `candidate`；重跑生成 `data/ability_annotations.json` | 依赖 T1-1；`node tools/annotate_effects.js --stats` 输出三桶统计且既有 `verified` 条目新字段无空值 |
| **T1-3** | 文档数字锁更新 | D / 主控 | `tools/docs_claims_check.js`（252 行） | 在 `CLAIMS` 或 `CONTRACTS` 中追加三桶覆盖基线/schema 校验锁，防止后续漂移 | 依赖 T1-2；`node tools/docs_claims_check.js` 全绿 |

---

## T2：抽样复核（E 域，纯数据核对）

| 编号 | 子任务 | 域 / 角色 | 最小上下文 | 改动内容 | 前置 / 验收 |
|---|---|---|---|---|---|
| **T2-1** | 生成分层抽样样本 | E / E 域子代理 | `data/ability_annotations.json`、`docs/39 §3 T2` | 从 `activation / trigger / continuous` 每桶抽取 10–20 条，强制纳入 `タックス / ペナルティ / デッキ・ボーナス / サイドアタック` 及 `EV/IT/AR` 样本输出复核清单 | 依赖 T1-2；样本清单含原文、`cid` 与机器标定字段 |
| **T2-2** | 人工/审核代理复核与落表 | E / 审核代理 | T2-1 样本清单、`data/ability_annotations_review.json`（266 行）、`docs/07, 36, 37` | 逐条核对准确率；`サイドアタック` 等冲突项标 `ambiguous`；确认无误的规则写入 `ability_annotations_review.json` 并重跑 `annotate_effects.js` 升为 `verified` | 依赖 T2-1；抽样准确率 **≥ 95%**（否则回 T0 修映射规则） |

---

## T3：实测分布裁决（Go / No-Go 闸门）

| 编号 | 子任务 | 域 / 角色 | 最小上下文 | 产出与边界 | 前置 / 验收 |
|---|---|---|---|---|---|
| **T3-1** | 实测报告与 Go/No-Go 裁决 | E / Master + 主控 | T1-2 `--stats` 输出 + T2-2 准确率 | 将实测三桶覆盖率、未知率、零选择语义类别数 N 写入 `docs/39`；若 N ≤ ~30 放行 T4，否则停在「只打标、不自动」 | 依赖 T2-2；Master 签字放行 |

---

## T4：服务端执行层实现（A 域为主，按桶与职责拆为 5 个低耦合步骤）

> 约束：`server/rules/ast.php` 三处白名单（542 / 689 / 745 行）、`server/rules/effects.php`（`EFFECT_AUTO_TYPES` 37 行 + `effectStep` 122 行）与 `server/api.php`（`triggerCanAutoStep` 1441 行 / `triggerExecStep` 1467 行）必须同批对齐，避免出现「解析过、执行跳过」的死分支。

| 编号 | 子任务 | 域 / 角色 | 最小上下文 | 改动内容（约 50–120 行/步） | 前置 / 验收 |
|---|---|---|---|---|---|
| **T4-1** | AST 与 `effects.php` 零选择步扩充 | A+E / 主控 | `server/rules/ast.php`（542/689/745 行）、`server/rules/effects.php`（37, 122–186 行） | 根据 T3 放行的零选择语义类别，同步扩充 `ast.php` 三处 `$autoTypes` 与 `effects.php` 的 `EFFECT_AUTO_TYPES` + `effectStep()`（严格零选择、零猜测） | 依赖 T3-1；`php -l` 无误，`node tools/ast_check.js` 485+ 全绿 |
| **T4-2** | `trigger` 桶执行白名单镜像对齐 | A / 主控 | `server/api.php`（`triggerCanAutoStep` 1441 行、`triggerExecStep` 1467 行、`triggerResolveOne` 1534 行） | 将 T4-1 新增零选择 step 镜像到 `triggerCanAutoStep/ExecStep`；确保 `タックス` 类分支仅提示原文不代付；补充诱发队列中对自身衍生新诱发机会的阻断守卫（防自触发环） | 依赖 T4-1；`php -l server/api.php` 通过 |
| **T4-3** | `activation` 入口补齐 `EV/IT/AR` 与无宣言分支 | A / 主控 | `server/api.php`（`chainDst` 2560 行、`chainSendCard` 2586 行、`chainMountItems` 2518 行、`case 'declare'` 2746/4280 行） | 核对 `EV/IT/AR` 三种 `source` 的 `declare/resolve` 流转（IT 装備/AR 配置不替玩家选目标或格位）；为 `空想具現化` 类 `modifiers:['no_declaration']` 提供无宣言窗口的 `activation` 结算入口 | 依赖 T4-1；`node tools/engine_check.js`（57）与现有 `e2e` 回归无退化 |
| **T4-4** | `continuous` 派生重算骨架（独立函数层） | A / 主控 | `server/api.php`（`battleStat` 808 行、`cardStat` 358 行、`fieldPlacement` 附近） | 新增纯派生重算函数 `recomputeContinuous($r)`（**不写进 `applyOps` switch**，不改写原始 `ap`/`dp`/`sp`）：处理同源不叠加、离场/宿主离场即消失（IT 绑定 `host`）、已行动（`r=1`）仍生效、AR 移动不重触发；接入 `battleStat()` 读侧 | 依赖 T4-3；`battleStat()` 与 `cardStat()` 原始/当前值分离契约保持完好 |
| **T4-5** | `ast_check` 补充新 step 与边界断言 | D / 主控 | `tools/ast_check.js`（393 行） | 为 T4-1 新增的零选择语义与正反例模板追加断言（含 `continuous` 不落入一次性 op 的校验） | 依赖 T4-1；`node tools/ast_check.js` 全绿并记录新总数 |

---

## T5：前端日志接入与端到端测试（A+B+D 串行/分域）

| 编号 | 子任务 | 域 / 角色 | 最小上下文 | 改动内容 | 前置 / 验收 |
|---|---|---|---|---|---|
| **T5-1** | UI 结算日志按三桶区分文案 | B / B 域主控（或 CB） | `web/app.js`（日志渲染与 `CHAIN_WIN_TEXT` 1213 行附近）、`AGENTS.md §4` | 在前端展示/日志中按 `activation / trigger / continuous` 区分前缀提示；**不新增替玩家选牌/选目标按钮**；遵守 `AGENTS §4`（严禁出现 `规则+数字`） | 依赖 T4-4；`node --check` 22 个 JS 全绿 |
| **T5-2** | 新增 `e2e` 回归组 `RK-01~RK-14` | A(e2e) / 主控 | `tools/e2e_check.js`（6743 行）、`docs/39 §2.1, §3 T5` | 拆两小批写入 `e2e_check.js`：先写三桶调度与 `タックス`/`サイドアタック` 降级、同源不叠加、已行动常時生效；再补 `RK-12`（EV 无宣言）、`RK-13`（IT 宿主离场失效）、`RK-14`（AR 移动不重触发） | 依赖 T4-4；清房间后单跑 `node tools/e2e_check.js` 全绿 |
| **T5-3** | UI 流程回归与全量串行验收 | D / 主控 | `tools/ui_flow_check.js`（3957 行）、`tools/collab.js` | 先执行 `php tools/clean_rooms.php --hours=0.01`，再**串行**运行 `ui_flow_check` 与 `e2e_check`；确认 `OPS-01` 与 `TXT-01` 守门全过 | 依赖 T5-1, T5-2；`node tools/collab.js verify --full` 全绿 |

---

## T6：审核、文档同步与提交收口

| 编号 | 子任务 | 域 / 角色 | 最小上下文 | 改动内容 | 前置 / 验收 |
|---|---|---|---|---|---|
| **T6-1** | 独立审核代理挑错与修复 | 全域 / 审核代理 + 主控 | T4–T5 改动 diff、`docs/39 §5` 8 条风险 | 对照 `docs/39 §5` 逐项复审（防 `applyOps` 静默跳过、防 `cardStat/battleStat` 混用、防自触发环、防文案含规则行号）；有打回则修复并重跑 T5-3 | 依赖 T5-3；审核无阻断问题 |
| **T6-2** | 文档基线同步与 git 提交 | E / 主控 | `AGENTS.md §3`、`docs/38`、`docs/39`、`.collab/STATE.md` | 更新 `AGENTS.md §3` 所有测试新条数、`docs/38` 结论按实测改写、`docs/39` 标为已落地；`git status --porcelain` 核对后按明确路径提交（无前缀） | 依赖 T6-1；`collab verify --full` 零基线漂移 |

---

## 执行调度建议

- **并行与域锁**：T1-1/T1-2 仅在 D/E 域工作时，可先做好 T4-3/T4-4 的只读接口核对；但**同一文件绝不双端并行**，B 域（T5-1）与 A 域（T4）通过 `.collab/tasks/` 明确契约后再动。
- **单次派单粒度**：向子代理派单时，每次只给 **1 个微任务编号 + 对应的 1–3 个文件路径 + 明确的验收命令**，避免塞入 `server/api.php` 全文导致上下文膨胀。

---

## 执行状态（每包完成后更新）

> 包号规则：一个「包」= 一次 Gemini 发包（或主控本地直改）+ 落地/验收 + Gitee 提交。
> **两个包之间必须提交 Gitee**（Master 2026-12-09 22:44 指令）。
> 状态：`⬜` 待发包 · `🟡` 已发包待验收 · `✅` 已验收并提交 · `⛔` 阻断。

| 包 | 子任务 | 执行方 | 状态 | 验收 / 提交 |
|---|---|---|---|---|
| P0 | T0-1 三项裁决 | Master | ✅ | 22:44「按计划依次执行」视为确认 |
| P0 | T0-2 冻结文档 | 主控 | ✅ | AGENTS §0 三桶句 + docs/38 状态注已落 |
| P1 | T1-1 分类器扩展 | Gemini + 主控修正 | ✅ | 第 3 次走 inline 通道成功（桥恢复但 GitHub 导入仍报 `both-import-item-and-more-missing`，改不传 github_repo、源全文塞 prompt）。主控 2 处小改：删 Gemini 尾部混入的 5 行摘要、收紧 `no_declaration` 只认空想具現化、税务卡原因码精确化。`node --check` ✅ · 隔离验收 40/40 · docs 21/21 · engine 57/57。commit 见下 |
| P2 | T1-2 全量重跑 + stats | Gemini + 主控修正 | ✅ | inline 通道产出 792 行。主控修 2 缺口：preserved 分支回填 8 个元数据字段（否则 --stats 三桶全 unknown）、`dualRecordCards` 计数移到 early-continue 前。回归：verified/manual **1626/1626** 键+hash 不变；三桶分布 activation 3 / trigger 1591 / continuous 32；`--stats` 与重跑均正常。守门 docs 21/21 · engine 57/57 · `--check` ✅ · `data/ability_annotations.json` 已重跑（+14643 行纯元数据增量）。commit 见下 |
| P3 | T1-3 文档数字锁 | 主控（D 域，即时调试） | ✅ | 主控直改 `tools/docs_claims_check.js`，加 3 条 CONTRACTS：① 三桶 schema 8 字段齐全（timing 允许 null，trigger 必填）；② verified≥1608/manual≥18 审核结论未回退；③ `dual_record_cards≥1`（基线 493）。即时调试抓到 1 次误报：把 `timing:null`（continuous/activation 本就无 timing）当缺失，已修锁口径而非改数据。`node --check` ✅ · docs **24/24**。commit 见下 |
| P4 | T2-1 分层抽样样本 | 主控（E 域，即时调试） | ✅ | 新增 `tools/sample_annotation_review.js`（确定性等距抽样，只读），产出 `data/annotation_review_sample.json`：13 组 / 90 条去重样本（三桶各 3/20/20 + EV/IT/AR + 6 关键词 + manual_only 全量）。`サイドアタック`/`空想具現化` 落盘中为 0 → 如实记 0 并提示回 unclassified 源补查，不造样本。隔离验收 38/38（即时调试抓到 2 处**验收脚本口径**误报：跨组重复≠错、小池全量≠不足）。commit 见下 |
| P5 | T2-2 复核落表（首轮） | 主控/审核 | ⛔→✅ | 首轮审核代理复核 90 条三桶准确率 77.8%＜95%，抓出 3 处系统性缺陷；主控全量修复后重跑，见 P5b |
| P5b | T2-2 回 T0 修映射规则 + T1 重跑 | 主控（不走 Gemini） | ✅ | 修 `tools/annotate_effects.js` 4 处：① `src_type` 真源改 ability_name（新增 `NAME_TO_SRCTYPE` 30+ 能力名映射 + raw_text 方括号名兜底）；② timing 优先级反转（`inferTriggerTiming` 细分先生效，ast 写死 `activated` 仅兜底），补 OCR 变体 `ボ-ナス`/`タックストラッシュ`；③ `backfillMeta` 从「补空」改「刷新元数据」（否则 1626 条 preserved 错误元数据不更新）+ タックス强制 auto=false（含计数口径）；④ 复合脏记录诱発关键词优先于使用型（CH-0303/1936/2672）。全量重跑：三桶 activation 32 / trigger 1594、**tax auto 残留 0**、timing 分布 on_penalty 504/on_bonus 1083/on_tax 7。回归 **1626/1626** 人工结论（status/hash/effects）不变；隔离验收 30/30；docs **24/24** · engine **57/57** · node --check ✅。重生成 90 条样本后审核代理复核：三桶准确率 **95.4%**（83/87）达标，timing 细分 0 错、tax auto 0 错 → **放行 T3** |
| P6 | T3-1 Go/No-Go | Master + 主控 | 🟡 | **T3 实测报告已出**（`docs/39 §8`，P7h 后口径）：N=3（draw/discard/trash，均已在 effects.php）、未知率 82.74%、覆盖率 **13.63%**、三桶 6156/5490/473。**待 Master 签字**；另附「T4-1 无新增可扩类别」的裁项 |
| P6b | 剩余 5% 逐条追查 + 覆盖缺口实测 | 主控（不走 Gemini） | ✅ | 审核代理点名的 4 条复合脏记录（CH-0303/1936/1936A/2672）已全归 trigger，但 `src_type` 仍为首关键词「使用型」→ 与桶自相矛盾，已修（src_type 跟随桶改「常時型」）。实测还发现**比 5% 大得多的缺口**：见下节 |
| **P7c** | **T2-2 返工：IT/AR 按文本拆 + timing 邻近配对 + 抽样口径修正** | 主控（不走 Gemini） | ✅ | 审核代理终轮 94.3% 未过闸门，14 条桶错 **100% 落在 IT/AR 动作记录**。本包三处改动：① IT/AR 双记录由「硬编码 action=activation / effect=continuous」改为**按句拆**（动作段=声明形子句→activation，效果段→自身分桶）；② timing 判定改「动词邻近配对」（不再枚举动词活用形），泛化 `triggered` 214→**37（0.67%）**；③ **抽样工具的展示口径修正**（此前给所有记录填「整条原文」，导致审核代理拿动作记录去比整条文本 → 14 条**假错**）。落盘 1626 条**零漂移**；闸门 engine 57/57 · ui_flow 164/164 · e2e 316/316 · ast 485/485 · docs **25/25** · store 37/37+19/19 · `node --check` 23 js。详见下节 |
| **P7d** | **口径审计修正：动作段排除「从句内任何 とき/時」** | 主控（不走 Gemini） | ✅ | T3 审计发现 82 条动作记录里 **8 条是触发后果句**（「…されたとき、…装備する。」：动作动词在句尾、触发标记在句首，旧判据两头都没命中）。按 `docs/39 §2.1` 契约收紧为「句内含任何 とき/時 即非声明形」→ 归效果段；`docs_claims_check` 契约锁同步收紧。重算：记录 12126→**12119**、动作 82→**75**、双记录卡 82→**75**、三桶 5877/5505/744→**5869/5509/741**、样本 360→**354**。落盘 1626 零漂移。详见 `docs/39 §8` |
| **P7e** | **未落盘 continuous 自审：`ブースト` 迁回 activation** | 主控（不走 Gemini） | ✅ | 未落盘 continuous 抽样 20 条里 10 条是 `ブースト`（「条件を満たした場合、[花][花]を支払う」= コスト型追加支払い），应归 `activation`。`NAME_TO_SRCTYPE` 新增 `'ブースト': 'コスト型'`。重算：**345/345 条 `ブースト` 全 activation**；三桶 5869/5509/741 → **6207/5509/403**；落盘 1626 条非元数据字段**零漂移**；样本仍 27 组 / 354 条。全量闸门 200.4s 全绿。详见下节 |
| **P7f** | **起动信号补全：`使う` + `できない` 从句按句判定** | 主控（不走 Gemini） | ✅ | P7e 后自审再抓 42 条：`使う/用いる` 2 条 +「一次性动作 + `できない` 限制」38 条 + `trigger→activation` 1 条。修 `hasUseSignal*` 与 `hasOneShotOp`（按句跳过限制从句），并补 `DECLARE_SIGNAL` 的句尾形防回归。结果 **39 条 continuous→activation**、**1 条 trigger→activation**、**0 条 activation→continuous**；三桶 **6247/5508/364**；落盘 1626 零漂移；样本 27 组 / 353 条。全量闸门 202.9s 全绿 |
| **P7g** | **IT/AR 纯授予效果段 = continuous + 半角中点归一** | 主控（不走 Gemini） | ✅ | 复核实测 493 条 IT/AR 效果记录里约 120 条「授予」被判 activation（授予内容含一次性动词）。修：① `isPureGrantEffect()`——句首授予、前面无一次性动作/时点、非自失型 → `continuous`（混合/自失保持原判）；② 名称 `･`/`·` → `・` 归一（修 `タックス･トラッシュ`）；③ `ONE_SHOT_VERBS` 补 `装備する` / `ドロ[-－]する`（修 11+1 条反向错误）。三桶 6247/5508/364 → **6156/5490/473**；落盘 1626 零漂移；样本 353 → **352**。主控独立判据复判 + 逐条仲裁：**0 条明确错误 / 5 条边界 → 98.6%~100%**（非独立审核代理） |
| **P7h** | **T7-5 首包：零选择 `seq` 链验证（6 种文本 / 39 条）** | 主控（不走 Gemini） | ✅ | 严格逐句核对后只取「`ast=seq` + 每步 draw/discard + 无选择词/无 trigger 包装」的 6 种文本。补 `astEffectOps()`：`seq` 没有 `effects` 字段，原审核比对只能比空串 → 从 `ast.steps` 摊平后再比。落盘 1626→**1665**，自动可执行 1602→**1641（+39）**，覆盖率 **13.30%→13.63%**，`review_mismatch=0`。剩余 90 条含 trigger 包装/条件句、31 条 `ast=none`，需代码。 |
| **P7i** | **任意名「〜とき」trigger 注册（登场/离场/攻击/支援/装备）** | 主控（不走 Gemini） | ✅ | 修 `triggerAbilityNames` 只收 8 个标准名导致任意名诱発能力从不入队：新增 `triggerAllCardEntries` / `triggerTimingSteps` / `triggerRegisterArbitrary`。只登记「匹配已知时点 + 该时点分支的步骤全扁平（draw/discard/trash/rest/wakeup）」；条件分支**整条拒绝**（不拆开只执行前半）。`onceKey` 补 timing（否则同一能力的登场/离场互相去重）。挂接 enter/leave/attack/support/equip 五个点。运行时解锁 **25 条**（21 登场/离场 + 4 攻击/支援/装备）；注解覆盖率不变（文本驱动执行，不进 review 表）。e2e 323→**325**（TR-07/TR-08） |
| **P7j** | **条件求值引擎 + 缺数据契约（docs/43）** | 主控（不走 Gemini） | ✅ | 按 Master「先冻结字段与标准、再按标准实现」：`docs/43` 定 `sex` / `turn.deckDmg` / `meta.supportTarget` / `ctx.lastDiscard` 四个契约。实现 `triggerCondEval()`（手牌数/AF/属性复数/性别/牌库受伤/目标名）、`when` 条件节点、步骤上下文、回合开始/结束钩子、`deckDmg` 追踪与重置、支援目标上下文。**条件不可判（如 sex 缺失）→ 整条回滚 manual**。7 条可求值（属性复数1/手牌1/AF2/牌库受伤2/目标1），男性 2 条待 `sex` 数据（T7-D1）。e2e 325→**326**（TR-09） |
| P7 | T4-1 AST + effects 扩充 | Gemini | ⬜ | 待发包。**T3 报告显示可执行类别只有 3 类且已实现 → T4-1 暂无「扩类」材料**；先等 Master 对 T4 范围（T4-2/T4-3 先行、T4-1 暂缓）的裁决。T4 前置审计与替代专项 **T7 解析覆盖率** 的拆分见 `docs/41` |
| P8 | T4-2 trigger 白名单镜像 | Gemini | ⬜ | 待发包 |
| P9 | T4-3 activation EV/IT/AR | Gemini | ⬜ | 待发包（**依赖 P7c 的新 IT/AR 契约**） |
| P10 | T4-4 continuous 重算骨架 + 写入侧 | 子代理（主控复验） | ✅ | 接手 dsh 后本轮完成。`server/api.php:950` `recomputeContinuous()` 派生重算骨架（不写 applyOps、不改原始 ap/dp/sp、四条语义）；Master 裁决「补写入侧」后新增 `continuousDecl()` 白名单（:941，IT-0120 AP+1→host / AR-0012 DP+1→slot），在 `chainSendCard`(:3309) 与 `move`(:4241) 落 field 前写 `cont`。无可靠全量自动数据源（落盘 continuous=0）→ 只收「无条件+静态值+self/host/slot」卡。engine 57/57 · ast 491/491 |
| P11 | T4-5 ast_check 断言 | 子代理（主控复验） | ✅ | `tools/ast_check.js:336-370` 新增 6 条源码级守门：continuous 不得进 AST/effects 一次性 op 白名单、不得接 applyOps case、recomputeContinuous 只被 battleStat 调用一次。485→**491**，主控复验 PASS 491/491 |
| P12 | T5-1 UI 三桶日志 | 子代理（主控复验） | ✅ | Master 裁决「打通日志桶标签」。服务端 `addLog`(:2339) 加可选第 4 参 kind 白名单（仅命中写 `k`），实打标 24 处：trigger 15（api.php）+ activation 9（api.php 2 + effects.php 7）；**continuous 不打**（纯读无离散结算时刻）；连锁#N 流程日志不打（非起动能力）。前端 `web/app.js:1846` 白名单 `KM` 按 `l.k` 显示 `[起动]/[誘発]/[常時]` 前缀，缺省不显示；纯展示、无新按钮、无规则行号。TXT-01 未踩线 |
| P13 | T5-2 e2e RK 回归 | 子代理（主控复验） | ✅ | 原阻塞（cont 无写入方）已随 P10 解除。`tools/e2e_check.js:7177+` 新增 **RK-01~06**（非原计划 14 条，按真实可构造场景收敛）：白名单 cont 写入证据 / 同源不叠加 / 离场即消失 / 已行动仍生效 / AR 移动不重触发。现场反查实例 id，派生值从战斗日志读。326→**332**，连跑两次 332/332 |
| P14 | T5-3 全量串行验收 | 主控 | ⬜ | 待执行 |
| P15 | T6-1 审核挑错 | 主控 | ⬜ | 待执行 |
| P16 | T6-2 文档同步 + 收口 | 主控 | ⬜ | 待执行 |

---

## 95.4% 的真实覆盖面（P6b 实测，2026-12-10）

> ⚠️ **本节是 P6b 当时的快照**。P7c/P7d/P7e/P7f/P7g 修正分类规则后已重算：
> 全量三桶 = **activation 6156 / trigger 5490 / continuous 473**（12119 条记录）。
> 引用时以 P7g 结果表与 `docs/39 §8` 为准，不要把下面的 7000/12044 旧数字当现状。

95.4% 是**「87 条落盘样本」上的准确率**，不是全量准确率。落盘只覆盖 `source_total=12044` 条里的
**1626 条（13.5%）**，其余 10918 条 `auto_resolvable=false` → 不落盘 → **从未进入任何抽样框**。

### 全量 12044 条跑分类器的真实三桶分布（未落盘部分一并统计）

| 桶 | 全量 | 落盘 | 未落盘（未验证） |
|---|---|---|---|
| continuous | **7000** | **0** | 7000 |
| activation | 1649 | 32 | 1617 |
| trigger | 3888 | 1594 | 2294 |

### 三个未覆盖缺口（P6b 实测，非推测）

1. **continuous 桶 7000 条全未落盘 → 该桶准确率实为 0%（一次都没测过）**
   抽样工具只读 `ability_annotations.json`，continuous 落盘 0 条 ⇒ 抽样组 `bucket:continuous` pool=0。
   用**独立规则**（不复用分类器）重判这 7000 条：可判 3416 条中，只有 **122 条（3.6%）**真的是
   「持续生效」，**3294 条误落 continuous**（应为 activation 1900 / trigger 1394）。
   典型误落：`このキャラが登場したとき…`（应 trigger）、`自ターン中に使用する…`（应 activation）。
   → **continuous 目前是「分不出来」的兜底桶，不是真正的持续桶。**

2. **IT/AR 双记录 0 条落盘**（493 张双记录卡全是 candidate）→ docs/39 §2.1 的 EV/IT/AR 处理未被验证。

3. **LO 专属誘発能力在卡池里几乎不存在**：`リカバリー` 1 条（且是「ナイスリカバリー」复合词误命中）、
   `ターンリカバリー`/`チャージ`/`ガッツ`/`プリンシパル` 各 **0 条**。
   → 全量 `src_type=誘発型` 只有 1 条。**LO 誘発型这条路径在本卡池上无实际样本可测。**

### 结论

- 95.4% 只覆盖「已人工审核 + 自动可执行」这个最容易的子集，**不能代表全量分类质量**。
- T4 执行层扩充前，**continuous 桶必须先修分类规则**（否则骨架建在错分桶上）。
- 非阻断：不阻塞 T4-1/T4-2（activation/trigger 侧已验），但**阻塞 T4-4（continuous 重算骨架）**。

---

## P7c：IT/AR 按文本拆 + timing 邻近配对（2026-12-10）

### 起因：终轮复核 94.3% 未过闸门

审核代理三轮轨迹：**79.9% → 98.4% → 94.3%**（末轮下降不是模型变差，是 **IT/AR 首次进入抽样框**暴露 21 条 action 记录错 14 条）。
剔除样本内 49 条 IT/AR 记录后，其余 **196/196 全对** —— 错误 100% 集中在一个族。

### 根因（三层，缺一层都修不干净）

| # | 根因 | 实测证据 | 修法 |
|---|---|---|---|
| ① | **IT/AR 双记录硬编码**：动作槽恒为 `activation`、效果槽恒为 `continuous`，两条记录**共用同一段全文** | 493 条 IT/AR 能力中 **348 条含触发语义、244 条含持续语义** | 改为**按句拆两段**：动作段=「装備/配置/使用」**声明形**子句→`activation`；效果段=其余子句→**自身分桶**。无声明形子句时只出效果段一条 |
| ② | **timing 正则枚举动词活用形必然漏** | 泛化 `triggered` **214 条**（trigger 桶 4.13%）：`取り除いた`／`置いた`／`指定された`／`支払った`／`ダメージを受ける`／`状態になった` 全漏 | 改「**动词邻近配对**」：日文触发句语序固定为「动词 … とき/時」，用「动词后 ≤14 字内出现 とき/時」判定（`[^。\n]` 不跨句） |
| ③ | 🚨 **抽样工具的展示口径错了**（**这条是「假错」的主因**） | 抽样时给**所有**记录都填「整条原文」，于是审核代理拿**动作记录**去比**整条文本**（里面有触发语义）→ 判错 | 抽样改填**记录自己的** `raw_text`，另存 `full_raw_text` 供对照 |

> 根因 ③ 是上一轮「14 条全错」的直接来源：**记录本身的文本是对的，是清单给错了文本**。
> 但根因 ① 也是真的 —— 旧口径下动作记录确实硬编码 `activation`，且效果记录确实硬编码 `continuous`（348/493 条与文本矛盾）。两者都修才算干净。

### 结果

> 下表按 **P7d 校正后**的实测值；P7c 原报的 `575 / 82 / 12126` 已被 P7d 替换（原因见下小节）。

| 指标 | P7c 前 | P7d 后（含 P7c 修法） |
|---|---|---|
| IT/AR 记录数 | 986（493 动作 + 493 效果） | **568**（动作 **75** + 效果 493），双记录卡 **75** 张 |
| IT/AR 三桶 | 动作全 `activation` / 效果全 `continuous` | 动作全 `activation`；效果 **continuous 62 / trigger 325 / activation 106** |
| 全量三桶（12119 条记录） | — | **activation 5869 / trigger 5509 / continuous 741** |
| timing 泛化 `triggered` | **214**（4.13%） | **37**（**0.67%**） |
| 落盘 1626 条 | — | **零漂移**（元数据 8 字段 + 人工结论 5 字段全等） |
| 抽样规模 | 25 组 / 244 条 | **27 组 / 354 条**（新增「动作记录 75 条**全量**纳入」+「效果记录 40 条」） |

**闸门**（P7d 后实测）：engine **57/57** · ui_flow **164/164** · e2e **316/316** · ast **485/485** ·
docs_claims **25/25**（新增 1 条 P7c 契约锁）· store_json **37/37** · store_parity **19/19** · `node --check` **23** 个跟踪 js 全过。

### P7d：动作段判据的最后一处漏洞（2026-12-10）

T3 口径审计发现：**82 条动作记录里 8 条其实是触发后果句**，例如

```
このアイテムが破棄されたとき、…このアイテムをこのキャラを除くキャラ１体に装備する。
```

动作动词（装備する）在**句尾**、触发标记（とき）在**句首**，而旧判据只看
「动作动词**紧邻** とき/時」→ 两头都没命中，整句被当成声明形。
这违反 `docs/39 §2.1`「动作段必须是声明形子句」的契约，也会让审核代理把 8 条判错。

**修法**：`isActionDeclSentence()` 只要句内出现任何 `とき/時` 即排除（归效果段）；
`docs_claims_check` 的契约锁同步收紧为同一判据。
重算后：动作 82 → **75**、双记录卡 82 → **75**、记录 12126 → **12119**、样本 360 → **354**；
落盘 1626 条仍**零漂移**。详见 `docs/39 §8.5`。

### P7e：未落盘 continuous 抽样暴露的 `ブースト` 误判（2026-12-10）

审核代理无正式报告（Step-5-Preview 不可用、general-purpose 429），主控接手自审。
从 `data/annotation_review_sample.json` 的 `unlanded:bucket:continuous` 组抽 20 条，
其中 **10 条**是同一族：

```text
相手キャラが４体以上の場合、[花][花]を支払う
```

这是 `ブースト`：满足条件时追加支付使用代偿，按 `docs/39 §2` 属 **コスト型 → activation**。
旧分类器 `NAME_TO_SRCTYPE` 没有该能力名映射 → 全量 **338 条** `ブースト`
落入 continuous 兜底（另 7 条已靠文本信号命中 activation）；`ブースト` 共 345 条
（含 `アクアブースト` 1 条）。

**修法（真源只有一处）**：`tools/annotate_effects.js` 的 `NAME_TO_SRCTYPE` 增加：

```js
'ブースト': 'コスト型',
```

`srcTypeFromName()` 的 includes 分支自动覆盖 `アクアブースト` 等变体。

| 指标 | P7d | P7e |
|---|---:|---:|
| `ブースト` 记录 | continuous 338 / activation 7 | **activation 345 / continuous 0** |
| 全量三桶（12119 条） | 5869 / 5509 / 741 | **6207 / 5509 / 403** |
| 落盘 1626 条 | — | **零漂移**（非元数据字段全等） |
| 复核样本 | 27 组 / 354 条 | **27 组 / 354 条** |

**闸门**：`collab verify --full` **200.4s 全绿**；engine 57/57 · ui_flow 164/164 ·
e2e 316/316 · ast 485/485 · docs_claims 25/25 · store_json 37/37 · store_parity 19/19 ·
`node --check` 23 js。

### P7f：起动信号补全（2026-12-10）

P7e 后的未落盘 continuous 自审又抓到两类系统性漏判：

| # | 漏判 | 实测 | 修法 |
|---|---|---|---|
| ① | `使う` / `用いる` 未纳入使用信号 | 2 条（如 `CH-0097#0`「バトル中に使う。バトルを中断する。」） | `hasUseSignal()` / `hasUseSignalAnywhere()` 收 `使う|用いる`，否定形按句跳过 |
| ② | `hasOneShotOp()` 全文只要出现 `できない` 就返回 false | 38 条同时含一次性动作和限制从句（如「自分のデッキを１枚破棄する。 …指定できない。」） | 改为按句判定：限制从句跳过，其他句子仍有一次动作即 `activation` |

🔧 修中抓到并清零一处回归：按句切分会丢掉句号，`できる。` 不再匹配 → 8 条 `activation→continuous`。
`DECLARE_SIGNAL` 补 `できる$` / `宣言する$` 后归零。

| 指标 | P7e | P7f |
|---|---:|---:|
| 桶迁移 | — | continuous→activation **39**、trigger→activation **1**、反向 **0** |
| 全量三桶（12119 条） | 6207 / 5509 / 403 | **6247 / 5508 / 364** |
| 落盘 1626 条 | — | **零漂移**（非元数据字段全等） |
| 复核样本 | 27 组 / 354 条 | **27 组 / 353 条** |

**闸门**：`collab verify --full` **202.9s 全绿**；engine 57/57 · ui_flow 164/164 ·
e2e 316/316 · ast 485/485 · docs_claims 25/25 · store_json 37/37 · store_parity 19/19 ·
`node --check` 23 js。

### P7g：IT/AR 纯授予效果段 = continuous（2026-12-10）

复核发现：`493` 条 IT/AR 效果记录里约 **120 条**是「授予」
（`このキャラは[ボーナス:…]を得る。` / `次の特殊能力を得る。…`），
却因授予内容里含 `破棄する` / `使用する` 等一次性动词被判成 `activation`。
运行时语义：装备/配置期间**持续**授予 → 必须是 `continuous`，否则 engine 只执行一次、授予消失。

修法（`tools/annotate_effects.js`）：

| # | 修法 | 边界 |
|---|---|---|
| ① | `isPureGrantEffect()`：授予在句首附近、前面无一次性动作/`とき|時`、非 `この特殊能力は…失われる` → `continuous` | 混合效果（先一次性后授予）与自失型**保持原判** |
| ② | 名称归一化 `･`/`·` → `・`（`srcTypeFromName` + `detectAbilityKeyword`） | 修 `タックス･トラッシュ` 落 activation |
| ③ | `ONE_SHOT_VERBS` 补 `装備する` / `ドロ[-－]する` | 修 11 条装备动作 + 1 条 `ドロ-する` 反向落 continuous |

| 指标 | P7f | P7g |
|---|---:|---:|
| 全量三桶（12119） | 6247 / 5508 / 364 | **6156 / 5490 / 473** |
| 落盘 1626 条 | — | **零漂移** |
| 复核样本 | 27 组 / 353 条 | **27 组 / 352 条** |
| 纯授予样本 | — | **22/22 = continuous** |

**准确率实测（主控，非独立审核代理）**：独立判据复判 352 条，
15 条分歧逐条仲裁后 **0 条明确错误**；5 条边界（成本减轻 + 到期触发、复合脏记录等）
按最坏口径计 → **98.6% ~ 100%**。仍建议审核代理复审确认。

**闸门**：`collab verify --full` 见提交（docs_claims 新增「纯授予恒为 continuous」契约锁，25 → 26 条）。

### P7h：零选择 `seq` 链验证批（T7-5 首包，2026-12-11）

按 `docs/42` 的裁决做「不需要新代码」的验证。严格逐句核对后，只有 **6 种文本 / 39 条记录**
同时满足「`ast=seq` + 每步 draw/discard + 无选择词 / 无 trigger 包装」：

| 文本 | 步 | 记录 |
|---|---|---:|
| 弃自己牌库1 + 抽1 | discard(self) → draw | 15 |
| 抽1 + 弃自己牌库1 | draw → discard(self) | 14 |
| 弃对方1 + 弃自己1 | discard(opp) → discard(self) | 4 |
| 抽1 + 弃自己1（半角） | draw → discard(self) | 2 |
| 弃对方2 + 弃自己1 | discard(opp,2) → discard(self,1) | 2 |
| 弃对方5 + 弃自己5 | discard(opp,5) → discard(self,5) | 2 |

**机制补丁**：`seq` 记录没有 `effects` 字段，原审核比对只能比空串 → 新增 `astEffectOps()`，
把 `ast.steps`（仅 draw/discard/trash/rest/wakeup）摊平后参与 `effectsKey` 比对；
含 trigger/choice 的步骤返回空 → 只能写 manual，不能 verified。

**结果**：落盘 1626→**1665**、自动可执行 1602→**1641（+39）**、覆盖率 **13.30%→13.63%**、
`review_mismatch=0`。剩余 90 条含 trigger 包装/条件句，31 条 `ast=none` —— 需解析/执行层代码。

### P7i：任意名「〜とき」trigger 注册（2026-12-11）

**缺口**：`triggerAbilityNames()` 只收 8 个标准名（ペナルティ/ボーナス/…），
卡池里「夏やすみ」「メガ･ド･ダイブ」这类任意名诱発能力**从不入队** —— 实测 25 条纯时点记录因此永远不触发。

**修法**（`server/api.php`，只登记「确定能做」的）：

1. `triggerAllCardEntries()`：绕过标准名白名单，取全部能力条目（带 idx/name/text）。
2. `triggerTimingSteps($text,$phrases)`：多时点能力的 AST 是 `seq` 里嵌 `trigger(when,then)`；
   只取**匹配给定时点**的 `then` 步骤，且要求全部是 draw/discard/trash/rest/wakeup。
   - 另一个**已知时点**的分支 → 跳过（交给对应钩子）；
   - **条件分支**（如「そのうち男性キャラが含まれている場合」）→ **整条返回 null**，
     绝不拆开只执行无条件前半。
3. `triggerRegisterArbitrary()`：把预解析好的 `steps` 写进 `meta.steps`；
   `triggerResolveOne()` 优先用 meta steps（整条多时点文本再解析会得到 trigger 包装，不可扁平）。
4. `triggerRegister()` 的 `onceKey` 补 `timing` —— 否则同一能力的登场与离场会互相去重。
5. 挂接五个动作点：登场 / 离场 / 攻击或バトル参加指定 / サポート宣言 / 装备。

**结果**：运行时解锁 **25 条**（21 登场/离场 + 4 攻击/支援/装备）；
含条件分支的 9 条仍拒绝。注解覆盖率不变（这些是文本驱动执行，不进 review 表）。
测试：`e2e TR-07`（登场/离场登记与执行、条件不登记、标准名不重复）、
`TR-08`（攻击/装备时点步骤抽取、条件整条拒绝）；e2e 323→**325**。

### P7j：条件求值引擎（2026-12-11，docs/43）

Master 裁决：条件字段与填写标准先冻结（`docs/43`），逻辑按标准实现，数据后续补。

**实现**：

- `triggerCondEval()`：手牌数（自/对方）、AF 在场、属性复数、性别、牌库本回合未受伤、支援目标名；
  数据缺失（如 `sex`）返回 `null`。
- `when` 条件节点：`triggerTimingSteps()` 把条件分支保留为 `{type:'when',when,then}`，
  `triggerResolveOne()` 顺序求值；任一条件 `null` → **整条回滚 manual**（不留半截）。
- 步骤上下文 `ctx.lastDiscard`：discard/trash 实际破弃的卡，供「そのうち男性…」「属性复数」使用。
- 回合时点钩子：`phaseNext` start/end + `turnPass` 登记任意名「〜ターン開始/終了時」能力。
- `turn.deckDmg`：牌库实际受伤 +1（盾代受不加），新回合/init 清零；消费「本回合未受伤」。
- `meta.supportTarget`：支援成立时写入目标实例/卡号，消费「対象が「X」の場合」。

**覆盖**：7 条可求值（属性复数 1 / 手牌 1 / AF 2 / 牌库受伤 2 / 目标 1）；
**男性 2 条仍 manual**（`sex` 数据未补，T7-D1）。
测试：`e2e TR-09`（条件求值 true/false/null）与 TR-07/08 新语义；325→**326**。

### 契约变更（需 Master 知悉）

- **docs/39 §2.1 已改写**：IT/AR 由「动作 `activation` + 效果 `continuous`（硬编码）」改为
  「动作段 `activation` + 效果段**自身分桶**」。这是对已冻结契约的**实质修改**，Master 未签字前 T4-3/T4-4 按新契约实现。
- `tools/docs_claims_check.js` 新增契约锁：动作记录必须含声明形子句、且效果记录必须同时存在
  `trigger`/`continuous` 两种桶 —— 若有人改回硬编码，这条断言会红（否则是静默回退）。

### 2026-12-13 接手 dsh 后续：T4-4/T4-5/T5-1/T5-2 收口（Master 两项裁决）

- **裁决一「补 cont 写入侧」**：continuous 桶不做成死代码。实证不存在可靠的自动结构化数据源
  （落盘 1665 条注解里 continuous=0；卡文里 `AP+1` 多是一次性 activation；全量池 473 条 continuous
  未落盘无数值结构）→ 采用**手工白名单卡表** `continuousDecl()`，只收「无条件+静态值+self/host/slot」
  的卡（首期 IT-0120 / AR-0012 两张）。**后续增补白名单卡必须人工核对卡面，不写文本解析器**
  （continuous 判定本身是兜底桶，自动解析会误判）。
- **裁决二「打通日志桶标签」**：服务端 addLog 加英文 kind 枚举 → 前端按白名单显示中文前缀。
  continuous 不打标（派生读函数无离散结算时刻，打标会刷屏）。
- **同源不叠加口径**：按「来源实例+能力序号+目标+属性」为一个发生源（未改成「整张卡只算一次」）。
- **当前基线**：e2e **332**、ast **491**、engine 57、ui_flow 167（未变）。

### 2026-12-13 独立审核代理复审终值（T2-2 闸门）

- **结论：363/370 = 98.11% ≥ 95%，闸门通过**（独立审核代理逐条判，非主控自审）。
  样本实际 **370 条**（27 组；任务书原记 354 是重出前的旧数），错误 7 条。
- **错误分布**：落盘各组全对、action 段 75/75 全对、manual_only 18/18 全对；
  7 条错误**全部集中在未落盘池**——unlanded activation 1、continuous 2、record_role:effect 2、
  タックス 1、デッキ・ボーナス 1。
- **7 条错误明细**（现标签→应判）：CH-1611#2 activation→continuous（纯授予）；CH-4426#2 /
  CH-5671#2 continuous→activation（一次性动作＋自失型）；IT-0071#0@effect activation→continuous
  （授予能力内的 使用/AP+1 不该驱动外层桶）；IT-0170#0@effect continuous→trigger、AR-0008#0@effect
  continuous→trigger（效果段时机信号漏判）；CH-2229#1 activation→trigger（「使用できる」是许可非宣言）。
- **4 条修规则建议（登记待办，未改代码）**：① 时机检测覆盖效果段所有句子、排除授予能力名括号内的
  とき；② 授予内容（「次の特殊能力を得る」后 / 能力名括号内）从外层 one-shot 判定剔除；
  ③ CH「使用できる」不算起动宣言；④「一次性动作＋できない/処理されない 限制从句＋自失型」落 activation。
  ⚠️ 这 4 条只影响**未落盘池**的分类精度，不动落盘 1665 条结论；若要修需走「改分类器→逐记录 kind 迁移对比→
  落盘零漂移验证→全量闸门」完整流程（见 AGENTS.md 打标层铁律）。

### 2026-12-13 分类器 4 条判据修复（Master 裁决「本轮修」）

- `tools/annotate_effects.js` 按审核建议改 4 处：① `stripGrantedBrackets()` 剥离 `[...]` 授予括号避免跨句吞时机；
  ② 授予内容从外层 one-shot 剔除（`GRANT_EFFECT` 补「キャラ全ては…を得る」）；③ 新增 `hasExplicitUseDecl()`，
  「使用できる」需同时无「使用する/使用可能」且有〜とき 才判 trigger（排除 368 条误翻）；④ `ONE_SHOT_VERBS`
  补 `除外する|好きな値にする|好きな数にする`。
- **7 条错误全部翻正**（主控独立用 classifyAbilityRecords 复现确认，非仅信报告）：CH-1611#2→continuous、
  CH-4426#2/CH-5671#2→activation、IT-0071#0@effect→continuous、IT-0170#0@effect/AR-0008#0@effect→trigger、
  CH-2229#1→trigger。
- **逐记录迁移 46 条**（continuous→activation 3、activation→continuous 23、continuous→trigger 9、
  activation→trigger 11，无 trigger→continuous）；落盘三桶总数不变（41/1624/0），只看总数会漏掉全部 46 条。
- **落盘零漂移**（主控独立 diff HEAD vs 现在）：1665↔1665，非元数据字段漂移 0、人工结论漂移 0、无增删。
  data 文件唯一 diff = `$generated.human_reviewed` 1626→1665（陈旧计数器修正，元数据非人工结论）。
- 全量闸门：engine 57 · store 37+19 · ast 491 · docs 26 · ui_flow 167 · e2e 332，零漂移。

### 2026-12-14 P7l：「使用できない」族 20 条回 activation（Master 裁决「修掉这8条」）

- **为什么单独一轮**：上一轮把规则③的正则 `/使用でき/` 改成 `/使用できる/`（防吃否定形）后，
  8 条目标**仍然是 trigger** —— 实测它们根本没走规则③分支（`使用できる=false`），
  而是被**全文级时机分支**（`hasTimingSignalAnywhere`）吃掉。只改正则不足以修掉。
- **真根因（比正则更深一层）**：「バトル中に使用できない」「相手の宣言に対応して使用できない」禁止的是
  **这个能力自身的使用时机**，说明它本来就有「宣言使用」这件事 → 本质是**起动型**。
  这类卡的后续「〜したとき」多是**刚做完那个一次性动作的次级从句**：
  「…行動済み状態にする。行動済み状態に**したとき**、…」/「…取り除く。取り除い**たとき**、…」。
- **修法**：新增 `hasSelfUseRestriction()`（自我使用限制句 → 起动型），分支插在 `サプライズ` 之后、
  `hasTimingSignal`（首句时机）之前 —— 因为「次级从句的とき」绝不能抢走主判定。
  - ⚠️ 与 `hasUseSignal` 不矛盾：那里「使用できない」是**否定**（不是宣言动作），
    这里是**正面证据**（有「使用」这件事）——一个问「有没有宣言动作」，一个问「这个能力能不能被使用」。
  - ⚠️ 必须排除**按卡名限制他人**的句子（`」は使用できない`）：
    「ターン終了時まで自分の「話題の美人広報」は使用できない」是效果内容，不是自身类型。
- **逐记录迁移 20 条**（trigger→activation 8、continuous→activation 12，无反向、无增删，12119↔12119）：
  - trigger→activation（Master 点名的 8 条）：CH-1914#1 · CH-2496#1 · CH-2491#0 · CH-2384#1 ·
    CH-2384A#1 · CH-5525#2 · CH-1106#0 · CH-4748#2
  - continuous→activation（**同根因**：动作动词不在 `ONE_SHOT_VERBS` 里 —— 与える/入れ替える/変更する/
    登場する/ＤＰ－１する，原本掉进兜底桶）：CH-0934#0 · CH-0379#1 · CH-4299#1 · CH-4299B#1 · CH-4299C#1 ·
    CH-1622#1 · CH-1622A#1 · CH-0454#0 · CH-0304#1 · CH-0304C#1 · CH-4629#0 · CH-4843#0
  - ⚠️ 这 12 条是**顺带修掉的同族**，比 Master 点名的 8 条多。若不一起修，同一判据存在却漏 12 条，
    分类器自相矛盾。**如 Master 认为 12 条不应动，回滚则必须整条规则回滚**（不能只留 8 条）。
- **反例守住 3 条**：CH-5006#2 / CH-5006B#2 / CH-5006K#2 是按卡名限制他人 → 保持 continuous。
- **落盘零漂移**：1665↔1665，**全字段**（含元数据）漂移 0、人工结论漂移 0、无增删 ——
  20 条迁移全部发生在**未落盘池**，不触碰任何人工结论。
- **锁进闸门**：`tools/ast_check.js` 新增 6-e 段 5 条（源码守门 3 + 真实卡文现场跑分类器 2）：
  12 条自我使用限制句必须 activation、3 条按卡名限制必须 continuous。491 → **496**。
- 全量闸门：engine 57 · store 37+19 · ast **496** · docs 26 · ui_flow 167 · e2e 332，零漂移。

### 2026-12-14 cont 白名单扩至 24 张 + 负值口径裁决（Master「允许负值」）

**Master 裁决原文口径**：「允许负值，战斗结算后互相 DP−对手 AP 后仍为负的，没有什么其他特殊能力会 down（然后战斗破坏）。」
- **代码核对结论：无需改代码，现有实现已完全等价**。
  - `cardStat()` 返回卡面原值无夹；`battleStat()` 只 `min(127,$base)` 夹上限（规则 406），**无下限夹**；
  - `battleResolve()` 用 `aAp > dDp`（攻）/ `dAp > aDp`（守）—— 与 `DP−AP<0` 数学等价；
  - `downResolve()` 顺序：`ダウンしない` 拦截 → `ダウンするとき` 置换 → 否则破弃（战斗破坏）。
  - 负值代入验证：守方 DP=−1 攻方 AP=0 → `−1−0<0` 成立；代码 `0>−1` 成立 ✓。反向 AP=−1 DP=0 → 都不成立 ✓。
- **白名单 22 张全部收录**（`server/api.php` 的 `continuousDecl()`），连同原 2 张共 24 张：
  - 5 张纯静态：IT-0027/0028/0029/0039/0050；
  - 15 张静态+附加条款：IT-0042/0070/0083/0084/0085/0016/0168/0169/0170/0180/0184/0188/0236/0275/0277；
  - 2 张高风险负值：IT-0138（AP−3 DP−3）、IT-0236（DP−1）—— Master 裁决负值放行后不再阻碍。
  - ⚠️ 每条只写静态数值修正；关键词赋予 / T 能力 / 回手 / 抽牌 / 时机触发**不在白名单格式内**，
    按「不猜」仍走提示原文不自动执行 —— 与 IT-0120 的 `[ダッシュ]` 条款同例。
  - 「２枚以上装備できる」卡（IT-0039/0050）靠不同实例各写一条 cont 自然叠加；
    「同源不叠加」按「座位:来源实例:能力序号:目标:属性」去重，不冲突。
- **e2e 新增 RK-07 / RK-07b / RK-08**（332→**335**）：
  - RK-07：IT-0138 经 declare 落 field 带 `ap−3/dp−3` 两条负 cont（写入侧证据）；
  - RK-07b：宿主 CH-4426B 原始 AP4/DP4 派生为 AP1/DP1（不退回原值、不夹成 0）；
  - RK-08：**关键反证** —— 攻方 AP=−2、守方 DP=−3。Master 口径 `−3−(−2)=−1<0 → 守方ダウン`；
    代码 `−2>−3 → true → 守方ダウン`；**若有人把负值夹成 0，则 `0>0` 不成立 → 守方不 down → 本条必红**。
  - `parseStats` 正则放宽为 `-?\d+` 以解析负值日志。
- **争议 32 张**（动态值 11 / 附加条件 2 / 时点触发 10 / 群体目标 9）：截至 2026-12-16 已部分收录 —— 动态值真常时 5 张（A 类）、时点触发 IT-0278（stack）、群体常时 3 张（D 类）已落地；其余（附加条件 2 / 剩余时点 / 群体誘発 6）维持不收。
- 全量闸门：engine 57 · store 37+19 · ast 496 · docs 26 · ui_flow 167 · e2e **335**，零漂移。

### 2026-12-14 B 类条件门控落地（Master「先做 B」）

- **两张卡**：IT-0012 狂気「攻撃しているバトルの間 AP+4」（`when:'attacker'`）、
  IT-0087 アゾット剣「同属性キャラとのバトルの間 AP+2 DP+2」（`when:'sameAttrBattle'`）。
- **不是每卡写死分支**：`cont` 条目加可选 `when` 白名单枚举（现 2 种），
  `server/api.php` 新函数 `contCondition()` 统一求值（纯读 `$r` + `cardRecord()`，不写状态）；
  `recomputeContinuous` 只加 3 行调用。未知 when / 无 battle / 属性无交集 → 一律 `false`（不猜）。
- **生命周期**：`battleResolve` 调 `battleStat` 时 `$r['battle']` 仍在（case 末尾才清空），
  战斗结束 `battle=null` → 加值自然消失，不需要新时限容器、不需要 once、不写 applyOps。
- **同属性口径**：`cardRecord()['a']` 双方 `array_intersect` 非空；缺卡数据一律不生效。
- **IT-0012 附带「战斗结束时破弃自己」仍提示原文不执行**（一次性动作，不属于 cont 格式）。
- **e2e +4（335→339）**：RK-09（when 写入证据）、RK-09b（攻击中 AP4→8）、
  RK-10（同属性 Flower 交集 → AP6/DP6 真实房间）、RK-10b（源码守门：未知 when/无 battle/无交集均 false）。
  ⚠️ RK-10b 原想用纯属性宿主做真实反例，试过 CH-1899 / CH-2228 都被 mkRK 的 move 软拦（host=null），
  **按「不硬造场景」纪律改为源码级断言**，正向仍由 RK-10 真实房间覆盖。
- 全量闸门：engine 57 · store 37+19 · ast 496 · docs 26 · ui_flow 167 · e2e **339**，零漂移。

### 2026-12-14 A/C/D 类方案研究（3 个只读子代理，Master「ACD 各研究下可实现方案」）

共同结论：**三簇都不该每卡写死分支**，走「声明式白名单 + 通用求值器」与 B 类 `when` 同构。
但三簇的落点不同：A/D 的常时部分进 `recomputeContinuous`，C 与 D 的时点部分进诱発引擎。

**A 类（动态值 5 张真常时：IT-0008 / 0067 / 0068 / 0069 / 0057）—— 推荐窄口径计数求值器**
- 不是表达式 DSL：`cont` 加 `cnt:{what:'equip', cid, side:'ally'|'both'|'adjacent'}`，
  新函数 `contCount()` 只数「卡身份 + 宿主 + 格位」，**绝不读 battleStat 派生值**（防自引用/不动点）。
  与 `contCondition` 同构：未知 what/cid/side → null → 整条不产出。
- 逐卡：IT-0008 数**双方**邻接装备者（FAQ docs/07:6232 不问敌我），AP+1/DP+1×N，上限≤4；
  三玉数**己方**装备同名卡数（自身计入，上限≤6），三句分别 DP/SP/AP+1 用 a=0/1/2 区分；
  IT-0057 原文**无「味方」限定** → 数双方（与三玉刻意对照），SP+1×N，上限≤12。
- ⚠️ 两个待 Master 裁决点：① IT-0057 按文本取双方是否认可；② 跨座位隣接需补 server 端镜像几何
  （现只有 `supportAdjacentSlots` 同座位 6 格；web/engine/geom.js 有 12 格镜像，server 无 →
  不补齐则 IT-0008 只能数同座位，与 FAQ 不一致，应改提示原文而非半实现）。
- 实现约束：ITEM_LIMIT=1 → 无 N² 风险；tapped 区道具占据但不应被计数（离场即消失口径）；
  盖伏卡计数属猜 → 不计。测试 RK-15~20。

**C 类（时点触发 16 张）—— 推荐扩诱発引擎，首批只放 4 张**
- 🚨 核心发现：回合时机是**死钩子**。`triggerOnTurnTiming()` 存在但 `triggerTimingSteps()` 只放行
  draw/discard/trash/rest/wakeup，且 ast.php 把「時、」排除 → `ターン開始時、…する。` 解析为 unknown。
  实测全池 2974 条回合时点能力，**仅 2 条可登记**，本任务 16 张**全部 NULL（0 入队）**。
- `triggerCondKind()` 白名单 7 种，不认「このキャラが[X]属性の場合」「味方キャラが５体以上」；
  AST 与 `triggerCanAutoStep()` 都无「能力值修正」步；`modify` op 只写 ap/dp 无 sp、写 md 且无时限。
- 首批**可自动 4 张**：AR-0003 / AR-0002（属性条件+定值修正）、IT-0278（永久 md）、
  AR-0133（已有 `triggerFieldCharCount()` 支持 5 体条件）。
- **manual 12 张**：关键词丧失 3 张（AR-0006/0004/0007，服务端无关键词持有/丧失状态容器，
  只加数值=半截执行）、多子句/选目标 3 张、计数缩放 6 张（伪 A 类，需二批 count 表达式）。
- 方案：诱発引擎加 `modify` 步 + 2 条条件（属性 / 5体）+ `modify` op 补 sp + 新 `$r['turn']['mods']`
  时限容器（expire:'turn_end'|'never'，用 no+tp 绑定防跨回合误清）。⚠️ 现存缺陷：
  `triggerOnTurnTiming` 只扫 `zones[$seat]` 且 $seat=tp → **相手ターン開始時必漏**。
- 待 Master 裁决：IT-0278「修正在回合结束时也不消失」是否按**每回合叠加**理解（文本读作叠加）。

**D 类（群体/目标 9 张）—— 推荐通用 selector，但只解决 3 张**
- 🚨 核心发现：**SP 是死通道**。`supportApply:905` 用 `cardStat(...'sp')` 原值，不走 battleStat
  → 今日所有 SP+ 增量零可观测效果（挡住 IT-0038 / AR-0147 / IT-0126 三张，是前置）。
- `recomputeContinuous` 输出 `$out[座位][目标][属性]` 结构能写多目标，但**外键取来源座位**、
  `battleStat` 按**目标座位**取 → 跨侧表达不了（AR-0147「男性キャラ全て」无「味方」限定正是跨侧）。
- 9 张按机制劈两半：**常時 3 张**（IT-0032 / 0038 / 0289）可进派生；**誘発 6 张**
  （AR-0147 / IT-0126 / IT-0204 / AR-0171·0171B / AR-0020 / IT-0255）必须走时点快照——
  派生会把过去的 +2 回溯给后来登场角色，IT-0126「未行動」过滤会让加值随 r 抖动（违反 §1-4）。
- selector 设计：`['side'=>'own'|'both','geo'=>'any'|'adjacent','where'=>['attr'|'origContains'|'sex'|'r'],'n'=>int]`；
  `to` 为字符串走旧路径逐字不变，为数组走 selector。必防：输出外键改目标座位、去重键用条目下标替 `$a`
  （现全 0，同源两条同 k 会互吞）、SP 通道前置、部分离场时派生一致性。
- 数据缺口：`sex` 全库 0/9728（docs/43 T7-D1）是 **AR-0147 / IT-0126 两张**的硬前置，
  **不是整簇 blocker**（IT-0204 走 `orig` 字段可判）。`hideCard(x)` 不剥 `cont` → 需一并 unset。
- **无论如何不能自动 4 张**：AR-0171/0171B（选目标+选 AP/DP）、AR-0020（选邻接行動済み 1 体）、
  IT-0255（选 2 体）—— 选择权不在服务端，selector 也救不了，只能登记+提示原文。

**待 Master 裁决清单（研究产出，未改代码）**：
1. A 类 IT-0057 无「味方」限定 → 按双方计数是否认可？
2. A 类跨座位隣接是否补 server 镜像几何（不补则 IT-0008 半实现，应改提示原文）？
3. C 类 IT-0278 是否按每回合叠加理解？
4. D 类是否先修 SP 死通道（前置，影响现有 support 加值正确性，不止这 3 张）？

### 2026-12-15 D 类落地（Master 裁决「先修 D」）

先把另一工作线「规则引擎优化核验收口」的 8 个残留文件单独提交（`ac316c9`），清干净工作区再动手，
避免共享 git index 把两条线的改动混进同一提交（上次 `6a21698` 已踩过一次）。

**① SP 死通道（前置）**：`supportApply()` 原来用 `cardStat()` 读主要素 SP **原值** → 所有 continuous 的
SP+ 增量进了 `battleStat` 却进不了支援数值。改为 `battleStat()` 读当前值（含 cont 派生 + md）。
实测：CH-0170 原值 SP=2 + cont sp+2 → 支援 AP+4（旧代码只会给 2）。

**② 通用 selector（不写死卡）**：`recomputeContinuous()` 的 `to` 从字符串扩为可选数组 spec：
`{side:'own'|'both', geo:'any'|'adjacent', where:{attr|origContains|r}, self:bool, n:int}`，
新函数 `contSelectTargets()` 求值、未知键返回 null 整条不产出（不猜）。配套：
- 新增 `fieldNeighbors()`：跨座位曼哈顿 1 邻格，与 `web/engine/geom.js` 的 scrOf/neighbors/fromRR 同源
  （固定 me='1' 物理系），补上 server 之前只有同座位 6 格表的缺口。
- 输出外键由**来源座位**改为**目标座位**（跨座位 selector 必需；旧路径两者相等逐字不变）。
- 去重键用**条目下标**替旧的 `a`（现全 0，同源两条同 k 条目会互吞），selector 附规范化 token。
- `hideCard()` 增剥 `cont`（含 host/slot/selector 结构，盖伏不该泄露）。

**③ 收录 3 张常时群体卡**（白名单 24→27）：
- IT-0032 ポテト：己方全场 [日] 属性 AP+1（side=own + where.attr=Sun，敌方 Sun 不吃）
- IT-0289 スーパー幼なじみ：己方全场 AP+1 DP+1；**第一句 support 目标改写超出 continuous 语义，提示原文不执行**
- IT-0038 カネシタ温泉：宿主 + 邻接全场 SP+1；卡文无「味方」限定 → **含敌方邻格**（FAQ 6232 / geom.js 镜像）

**④ e2e +6（339→345）**：RK-11~16 用 TR-05 的 apiPrefix 范式 PHP CLI 直测纯函数（真房间构造多角色会撞
登場制限/站位软拦，按不硬造纪律改纯函数）：属性过滤 / 跨座位邻接 / 己方全场 / 部分离场一致 / SP 通道原值 2→4
/ 非法 spec 不猜。闸门：engine 57 · store 37+19 · ast 496 · docs 26 · ui_flow 167 · e2e 345。

**未做（仍按不猜维持）**：D 类誘発 6 张（AR-0147 / IT-0126 / IT-0204 / AR-0171·0171B / AR-0020 /
IT-0255）走时点快照而非派生；AR-0147/IT-0126 另缺 `sex` 数据（docs/43 T7-D1）；选目标 4 张永不自动。
### 2026-12-16 A 类动态计数 + C 类对局级计数器落地（Master「A 确认 / C 叠加」）

**Master 两条新裁决**：① A 类裁决点①②拍板 —— IT-0057 数**双方**（卡文无「味方」限定）、跨座位几何已由 D 类
`fieldNeighbors()` 补齐，5 张动态常时卡全部落地；② C 类 IT-0278「回合结束不消失」按**每回合叠加**理解，
且**「游戏一次」要做成按玩家分开计数，并区分「1game 宣言一次」与「效果 game 中不再处理」两类**。

**A 类（动态计数常时）—— 新增 `contCount()` 窄口径计数求值器**
- `cont:{what:'equip', cid, side:'ally'|'both'|'adjacent'}` → contCount() 只数「卡身份 + 宿主 + 格位」的静态
  场面事实，**绝不读 battleStat 派生值**（防自引用/不动点），返回装备该 cid 的角色数（按宿主去重）。
  n 乘这个数；非法 what/cid/side → null → 整条不产出（与 selector / when 同纪律）。
- 收录 5 张（cont 表 27→32）：IT-0008 魔法の腕輪（邻接装备者 1 体ごと AP+1 DP+1，side=adjacent，
  FAQ 6232 不问敌我）；三玉系 IT-0067/0068/0069（每张卡文三句：蟹玉→DP / 猿玉→SP / 鷲玉→AP，
  数己方装备同名玉数，宿主自己那枚也计入）；IT-0057 ぬいぐるみ（双方装备数 SP+1，Master 裁决数双方）。
- ⚠️ ITEM_LIMIT=1 → 每角色最多一件道具，无 N²；tapped 区道具不计数（离场即消失口径）；盖伏宿主不计（不猜）。

**C 类（对局级计数器）—— 新增 `$r['gameUse']`，per-player + 三子表语义互不混用**
- **declare（宣言次数）**：`abilityGameLimit()` 认「１ゲームに N 回まで使用可能」（回合级「１ターンに」不混入）；
  `chainAbilityEntry()` 预检加第 ⑦ 条上限判定，`abilityMarkBoth()` 在宣言成功后同时加回合级 + 对局级次数。
  key = `declare|<seat>|<卡实例i>|<能力序号n>`，整局不归零、按玩家独立。
- **effect（效果已处理）**：`gameEffectDone()` / `gameEffectMark()`，给「ゲーム中、同じ効果は２回以上選べない」
  （EV-0136 令呪 / CH-1879D）用，key 由卡实例 + 选项序号构成，同卡不同选项独立。**与 declare 分开**
  （Master 明确要求）：前者限制同一效果选项整局一次，后者限制宣言次数。当前只提供基础设施，卡牌选项级
  解决逻辑（玩家选哪个效果）仍走提示原文——选效果的选择权不在服务端。
- **stack（累加）**：`gameStackDecl()` 白名单（仅 IT-0278）、`turnStartGameStack()` 在两处回合开始
  （phaseNext start→main / turnPass 交棒）对 TP 座位累加、`recomputeStack()` 纯派生加到宿主角色
  （卡文「このキャラ」= 装备者），battleStat 在 cont 之后叠加。**整局累计、回合结束不消失**（Master 裁决），
  宿主/IT 离场即消失，对方座位误调不累加。
- **undo 一致性**：`gameUse` 进 hist 快照（键 `gu`），undo 恢复 + ensureGameUse 兜底 —— 撤销宣言/累加后计数
  跟着回滚，避免「撤销了却白丢一次 game 1 回」。老房间缺键补三张空表，老快照无 `gu` 不动当前值。
- ⚠️ C 类首批另 3 张（AR-0003/0002 属性条件修正、AR-0133 5体条件）属**回合级时限修正**（ターン終了時まで），
  与对局级计数器是两套机制，需独立 `turn.mods` 容器 + 诱発引擎 modify 步，本轮未做，留待后续。
  关键词丧失 3 张（AR-0006/0004/0007）因服务端无关键词持有/丧失状态容器，维持 manual。

**e2e +7（345→352）**：RK-17~19 A 类计数（三玉 ally/both、非法 what、腕轮邻接含敌方）+ RK-20~23
对局级计数器（game 次数解析/per-player、effect 按选项去重、IT-0278 两回合累加派生+battleStat+离场消失、
gu 快照源码守门）。沿用 TR-05 的 PHP CLI 纯函数直测范式。

闸门：engine 57 · store 37+19 · ast 496 · docs 26 · ui_flow 167 · e2e **352**。

### 遗留

- **审核代理复审已完成**（98.11% 通过），4 条修规则建议已于本轮落地。
- 规则③ 口径待 Master 确认：CH-0414/CH-3881 等带「（…使用可能）」尾巴的卡，其「破棄したとき」视为起动次级从句、
  保持 activation（当前实现）。
- **RK 仅覆盖同源不叠加的弱形式**（单张 IT-0120 只加一次）；真正「两张同源卡不叠加」未构造。
  IT 宿主离场变体未单列——宿主离场时 relayItems 会带走道具，已用「来源卡离场」(RK-03) 覆盖。
- `cont` 白名单已从 2 张陆续扩到 **27 张**（2026-12-14 静态 22 张 + 2026-12-15 D 类群体 3 张，详见上文各落地段）。
  以下预筛清单是当时的存档快照，其中「强候选 22 新增」已于 12-14 全部收录、「争议 32」中 D 类常时 3 张已于 12-15 收录，其余仍待拍板：
  - **强候选 24 张**（IT 23 / AR 1，含已在表 2 张；新增 22）：
    IT-0027 たい焼き(DP-1 SP+1) · IT-0028 うさ耳(AP-1 DP+1) · IT-0029 牛丼(AP+1 SP-1) ·
    IT-0039 レベルアップ(AP+1 DP+1 SP+1) · IT-0042 魔剣カオス(AP+1) · IT-0050 レベルダウン(AP-1 DP-1 SP-1) ·
    IT-0070 学聖ボタン(AP+1 DP+1) · IT-0080 第七聖典(AP+1) · IT-0083 七夜の短刀(AP+1) ·
    IT-0084 宝具・干将・莫耶(AP+2) · IT-0085 宝具・エクスカリバー(AP+1) · IT-0016 仙命樹(AP+2 DP+2) ·
    IT-0138 罠(AP-3 DP-3) · IT-0168 帝ソード(AP+3) · IT-0169 帝ハチマキ(DP+3) · IT-0170 帝リング(SP+3) ·
    IT-0180 宝具・干将莫耶OE(AP+2) · IT-0184 Dig Me No Grave(AP+1) · IT-0188 エンジェルモート制服(SP+3) ·
    IT-0236 鏡像(DP-1) · IT-0275 なでなで(AP+1 DP+1) · IT-0277 モッフモフ(DP+1 SP+1)。
    均为「このキャラに〈静数値〉する」无条件单目标静态常时（IT→host），主控已抽查卡文确认。
  - **争议 32 张**（动态值 11 / 附加条件 2 / 时点触发 10 / 群体目标 9）：这是当时的审核快照；2026-12-16 起 A 动态 5 张 / C stack 1 张 / D 常时 3 张已落地，其余维持不收。
  - ⚠️ `cards.json` 的**对象 key 就是卡号**（`cards['IT-0120'].n === '長剣'`），卡对象无卡号字段（`k:false`）。
    校验候选必须用 key，不要用 `c.c`/`c.k`（会全 NOT FOUND）。
- IT/AR 效果段内部若含**多个不同时机**（如「装備したとき…」+「バトル終了時…」），当前仍是一条记录一个 timing
  （与 CH 卡的多子句文本同粒度）。**T4 若要逐子句执行，需再做一次子句级拆分** —— 已记在 T4-3 前置里。
