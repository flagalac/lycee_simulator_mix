# docs/20 · v3.3 迭代计划（2026-11-07 拟定）

> 状态：**待 Master 拍板**。本文只做计划与排序，不改任何运行时代码。
> 规则真源 `AGENTS.md` · 当前看板 `.collab/STATE.md` · 协作 CLI `tools/collab.js`
> 拟定时已复跑全量验收，数字均为实测，不是沿用记忆。

---

## 0. 现状快照（已核验）

| 项 | 值 | 证据 |
|---|---|---|
| HEAD | `2368bc1` `[cb] docs: 同步engine断言数52->53与契约v3残留口径` | `git log -1` |
| 远程 | `origin/main` ahead/behind `0 0`，**已 push**，工作区干净 | `git status -sb` / `git rev-list --left-right --count` |
| 协作资产 | `a7c678a` ~ `2368bc1` 共 **9 笔 `[cb]` 提交**，7 张任务卡，1 份交接单（本轮已 ack） | `.collab/` |
| 全量基线 | **18 个 js 语法 · engine 53/53 · ui_flow 138/138 · e2e 221/221**（110s，exit 0） | `node tools/collab.js verify --full`，2026-11-07 |
| 最近交付 | v3.1 测试可复现性（`db6c5a2`）· v3.2 位置记法契约 v3（`0668cbd`，engine 42→53） | `git log` |
| 未确认 | 位置记法 v3 剩 2 项语义：`○` 与 `－` 是否区分、哪一方的场地 | `.collab/STATE.md` §11 |
| 已暂缓 | M6 部署上线（Master：「M6暂时不需要」） | T-003 |
| 测试房间 | `server/rooms/` 仅 `.htaccess` / `web.config` / `.lastgc`，**无残留** | e2e 自清后复查 |

---

## 1. 结论：下一轮**不加功能，先清口径再收口**

功能面已经接近饱和，而且是有意为之：`AGENTS.md §0` 定死「不替玩家自动结算」，`.collab/STATE.md` 有 4 条「已确认不做」。
v3.2 之后继续堆功能，只会让**已经明显失真的文档与协作资产**更快地偏离代码。

当前最贵的不是「缺功能」，是 **新人（或下一个会话的 agent）读 `docs/README.md` 会以为项目还停在 v1.0 / 178 条 / 21 个 op**。
`docs/README.md:4-6` 写着 `v1.0`、`协议层 178 条 + 点击级 UI 83 条`；实际是 v3.2、`221 / 138 / 53`。
`docs/03:79` 写「21 个 op」，实际 `server/api.php:730-1348` 是 **29 个 case**。
`docs/05:36-39` 写「明确不做账号系统 / 数据库」，而 v2.0/v2.1 的 `MysqlStore` 早已交付 —— 这是**方向性矛盾**，不是数字过期。

→ 所以 P1 是文档统一，不是可选项。

---

## 2. 真实缺口清单（逐条带证据，按优先级）

| # | 缺口 | 证据 | 域 | 状态 |
|---|---|---|---|---|
| G1 | `docs/*` 口径全面过期：README 头部 + 约 15 处正文、03 的 op 数、05 的「不做」清单 | T-001 全部 6 项目标 | E | **待领取** |
| G2 | `AGENTS.md §7` 注释仍写 `engine 42 条`，§3 已改 53 | `AGENTS.md` 两处对照 | E | ✅ 本轮已修 |
| G3 | 看板 HEAD 停在 `47f504a`、写「均未 push」、自动段停在 11-05 | `.collab/STATE.md` L8 / 自动段 | — | ✅ 本轮已修 |
| G4 | CB 交接单未 ack（仍躺在 `outbox/wb/`） | `20261106-from-cb-lycee-v31-handoff.md` | — | ✅ 本轮已 ack |
| G5 | `collab status` 读不出 `**E**` 加粗写法的域，显示 `[-]` | T-005/006/007 卡片 | D | ✅ 本轮已修 |
| G6 | `L-U52` 的 `logCssBody52` 用非全局 `exec`，只匹配 `web/style.css:405`，漏 `:483` 媒体内同选择器规则 | auditor 复核，STATE「后续债务」 | D | **封版中，需解封** |
| G7 | 中文卡名 / 卡背 / 13 条 CDN 缺图 | `web/cards.zh.json` 不存在、仅 `.example`；`web/sleeves/` 空；`data/cdn_missing.json` 13 条 | 内容 | **阻塞**：缺素材来源 + 归属域 |
| G8 | 位置记法 2 项语义待裁决 | `.collab/STATE.md` §11 | E | **待 Master 裁决**（非开发任务） |
| G9 | 手牌 n>40 纯数量溢出（step 兜底 30 → 总宽 1274 > 970） | `docs/18:284-285` | B | 低优先，文档判定实际牌局不常见 |

**已关闭、不要再立项**：右键空白格菜单（`docs/09:731` ✅ + `L-U53`）· 手牌扇形 bbox（`maxTilt` 阶梯限幅 + `L-U50`）。
旧记忆里「正解 `rot = off*min(3, 60/n)`」是错的，`docs/18:146` 明确否定衰减系数做法。

---

## 3. 分阶段计划

### P0 · 协作资产收口（WB / 本轮已做）

G2~G5 + 全量验收 + 提交。判据：`collab verify --full` 四个数字不变、`git status` 干净、看板与 HEAD 一致。
**不做**：不改产品代码、不增删断言、不动 T-001 的 6 项目标。

### P1 · T-001 文档口径统一（WB · E 域 · **建议下一轮就做**）

严格照 `.collab/tasks/T-001.md` 执行，逐条核证据再落笔：

1. `docs/README.md:4-6` 头部 → `v3.2` + 当前基线；`L93/L96` 脚本注释 → `e2e 221` / `ui_flow 138`，补 `engine 53` 与 `store_conformance 94`
2. 历史交付快照（`L58/L70/L79/L88` 等）**保留原数字 + 补一行「为当时验收快照，非当前基线」**（lead 已裁决，禁止统一改写）
3. `docs/03:79` `21 个` → `29 个`，补齐 12 个缺 op（`tokenDel`/`turnEnd`/`phaseNext`/`turnPass`/`warmup`/`handAdjust`/`pay`/`wakeup`/`declAdd`/`declCost`/`declPay`/`declClear`），删掉 `L96` 把 HTTP `act=leave` 误算成 op 的条目
4. `docs/05:36-39` → 「已交付；仅房间状态仍为 JSON 文件 + `flock`」
5. `docs/05:29` 与 `:37` 措辞 → 收敛到 `.collab/STATE.md` 的 4 条统一清单，`docs/*` 只留引用
6. 复核 `docs/09` 已为 ✅（**不虚构待清理的 ⬜**）；核对 `docs/15:19`、`docs/18:14` 历史引用是否需加时间注记

**禁止**（T-001 §55-63）：改 `web/*` / `server/*` / `tools/*` / `package.json` / `data/*` / `AGENTS.md`；改 `docs/19` 契约正文、`docs/07` / `docs/08` 考古原文；增删断言。
**验收**：`collab verify --full` 四数字不变（纯文档改动不得动断言数）。

### P2 · 测试护栏债务 G6（D 域 · **需先解封**）

CB lead 已封版：「任何人不得再修改 `tools/ui_flow_check.js` 的断言结构、不再增减 `chk()`」。
修法只把 `logCssBody52` 的 `exec` 换成全局匹配，**不增减断言、不改断言结构**。
⚠️ **前置条件**：先写交接单到 `.collab/outbox/cb/` 取得 CB lead 解封（CB 无法同步调用，只能落文件等回执）。
未解封就不动，别为了 1 行正则破坏封版约定。
**验收**：`L-U52` 仍能打红反例、`ui_flow 138/138` 不变。

### P3 · 语义裁决 G8（**Master 拍板，不是开发任务**）

| 待确认 | 影响 | 建议 |
|---|---|---|
| 「哪一方的场地」 | 决定能不能做 A~L 字母格映射 | 未指定前**维持不做**；这是当前「不点亮格子」边界的根因 |
| `○` 与 `－` 是否需进一步区分 | 决定 `parsePosSpec()` 要不要再拆一类 | 先跑一次真实对局收集反馈再定（`docs/05:29` 同款口径） |

裁决后只需改 `AGENTS.md §0` 与 STATE「已确认不做」清单 + 新的 E/D/C 三域任务卡，**不要口头改代码**。

### P4 · T-004 内容补齐（**阻塞，需 Master 输入**）

- 缺：中文卡名数据源、卡背素材、`data/cdn_missing.json` 13 条卡图
- 需先指定**归属域**：`web/cards.zh.json` 位于 CB 的 `web/` 目录，直接 `claim b` 会撞车
- 可先独立处理 13 条 CDN 缺图（纯素材，不涉及域冲突）

### 暂缓 / 不做（保持）

- **M6 部署上线**：T-003 保持 `blocked`，不产出部署配置、不索要服务器信息。决策②（生产 mysql 走 env、不改 `server/config.php:14` 默认值）等重启时复用
- **4 条已确认不做**：卡效自动执行 / 战斗结算 · 强制规则裁判 · 软辅助升级为强制校验 · 除外区（自制概念，官方有シールド）

---

## 4. 下一轮协作编排（怎么跑这套机制）

```bash
# WB 侧（P1）
node tools/collab.js claim T-001 e --by wb
#  ... 只改 docs/*.md ...
node tools/collab.js verify --full                 # 四数字不变
node tools/collab.js done T-001 --by wb --note "docs 口径统一"
node tools/collab.js handoff --to cb --by wb --title "请解封 L-U52" --body "..."   # 若推进 P2
node tools/collab.js sync
```

- CB 继续 B/C 域视觉迭代；WB 要它做事只能 `collab push "..."` **单向投递**，然后读 `.collab/outbox/cb/`，**不等返回**
- commit 前缀 `[wb]` / `[cb]`，提交前 `collab verify` 必过；两端同分支，不开分支
- 跨域需求一律拆卡串行：「一个 `done` 释放域锁，另一个才 `claim`」

---

## 5. 风险与判据

| 风险 | 判据 / 处置 |
|---|---|
| 文档改动误伤断言 | `verify --full` 四数字必须**完全不变**：`53 / 138 / 221` + 18 js |
| `e2e B-05b` 偶发假红 | 约 1/5 概率，**复跑即绿**，禁止为它改产品代码 |
| jsdom 版本 | jsdom 30 需 Node ≥20.19；本机 v22.22.2 可用，PATH 里的 v16 会报找不到 jsdom |
| 8642 端口 | 由 WB 托管；CB 不重复起（会抢端口、被 reap 并报 exit 1） |
| 提交门禁 | `server/router.php` 是唯一 web 门禁；**禁止 `php -S ... -t .`** |
| 封版冲突 | P2 未获 CB lead 解封前不动 `ui_flow_check.js` |

---

## 6. 需要 Master 拍板的 3 件事

1. **P1（T-001）是否开工** —— 建议 ✅ 是。这是目前唯一「方向性失实」的缺口，越拖越贵。
2. **P2（L-U52 债务）是否向 CB lead 申请解封** —— 建议 ⏸ 暂缓，等 P1 收口后一起处理，避免又起一轮跨域改动。
3. **P3 两项语义现在裁决，还是先跑真实对局收集反馈** —— 建议 ⏸ 后者；当前 `●` 可出 / `○`＋`－` 不可出的契约 v3 已够用，格位映射的收益未被验证。

> 若 Master 的意图是「继续加新功能」而非清口径，请先明确功能名 —— 本计划按「功能面已饱和」的判断排序，
> 需要改顺序时以 Master 裁决覆盖本文。
