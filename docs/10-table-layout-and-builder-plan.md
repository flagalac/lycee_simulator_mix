# 10 · 桌面布局重排 + 抽牌入口 + 横置语义分离 + 构筑器修正

> 状态：**方案（待 Master 确认后派工）** — 本次不改代码
> 版本目标：v1.0
> 规则依据：`rule/lycee_verture_rule_text_all.txt`（行号为原文行号）

---

## 0. 结论先行

| # | 项 | 结论 |
|---|---|---|
| 1 | 卡组/墓地区位 | 移到 6 格**右侧**（1P）/ **左侧**（2P），整套布局改为**严格点对称**。个人竖栏整体镜像，不只是卡组 |
| 2 | 抽牌等操作 | **已实现**（卡组右键/左键菜单 `pileMenu` 第 1013-1016 行：抽1/抽5/洗牌/看顶/看底），问题是**入口完全不可见**。改为顶栏常驻按钮 + 卡组区常驻快捷条 |
| 3 | 侧边区 `side` | ⚠️ **待拍板**。新几何下桌面放不下第 4 个堆；建议**桌面移除 + 服务端保留区键兼容旧房间**，并把 `doSort` 溢出目标改到手牌 |
| 4 | 横置 vs `[T]` | 规则上**是三件事**，必须分离。见 §4（附原文行号） |
| 5 | 构筑器列表对齐 | 根因 5 条已定位（双 `margin-left:auto` 争空间 + `.pvp` 条件渲染 + `.vrow` 缩进 + 卡名无定宽）。改 **CSS Grid 固定列** |
| 6 | 构筑器单击弹窗 | 已定案：**构筑器右侧「我的卡组」网格（`.dtile`）** 单击/悬停时的大图浮窗，删掉 |
| 7 | 🚨 **房间 JSON 可被直接下载** | **P0 安全漏洞**（§12）。`/.git/config`、`/server/rooms/<id>.json` 均返回 200，泄露**双方 token、密码、全部手牌、撤销历史** |
| 8 | 双人卡组「被共用」 | 服务端**是独立的**（实测 30/10 互不干扰）；问题在前端：构筑器只有**一个** `deck` 数组，且不按座位区分，也不与房间同步 |
| 9 | 牌堆有卡但卡组空 | 确认是 bug：`deck` 从不从房间回填（`let deck=[]` 第 57 行，只由 localStorage 填充） |
| 10 | 日志面板 | 默认**展开**，移到**右侧** |

---

## 1. 现状核查（实测）

### 1.1 桌面几何（`web/app.js` ZR，第 5-9 行）

```js
'2': { deck:[1120,30,100,140], trash:[1240,30,...], exile:[1360,30,...], side:[1480,30,...],
       hand:[1120,190,460,110], tapped:[1120,312,460,132], field:[20,10,1080,420] },
'1': { deck:[1120,730,...], ..., hand:[1120,600,460,110], tapped:[1120,456,460,132], field:[20,470,1080,420] },
```

**问题**：`deck/trash/exile/side` 双方都在 `x=1120..1580`。2P 的卡组在屏幕**右侧**，违反点对称
—— 2P 视角下「格子右边」应当是屏幕左侧。当前只有**格内**做了镜像（`slotRect` 第 21-22 行），
**区外**完全没有镜像，等于半套点对称。

### 1.2 抽牌入口

`renderPile` 第 1053 行 `d.onpointerdown = e => { if (e.button===0 && !drag) pileMenu(...) }`，
菜单里有 `抽 1 张 / 抽 5 张 / 洗牌 / 查看卡组顶 / 查看卡组底`。
顶栏 `mkTop`（第 1322-1334 行）只有：观战链接、🎲掷骰、🪙硬币、↩撤销、手牌扇形 —— **没有抽牌/洗牌**。
→ 结论：功能在，但玩家没有任何可见入口，等于没有。

### 1.3 侧边区 `side`

- 服务端 `ZONES` 6 区之一，`sanitize` 公开区
- 前端 `PILES` 第 4 个，`ZNAME.side='侧边'`
- 官方规则**没有这个区**（`除外` 也是自制，但 Master 2026-10-26 已拍板保留）
- 唯一有语义的用途：`rules.js doSort()` 超出 6 张时的溢出目标

---

## 2. 战斗页：布局重排（严格点对称）

### 2.1 目标几何（已核账，全部无重叠）

```
TW=1600  TH=900
COL_W=400        // 每座位「个人竖栏」宽度（卡组/墓地/除外/手牌/行动済み）
FIELD_W=720      // 6 格区宽度
CELL_W=224  CELL_H=170  CELL_GAP=24
  → 3*224 + 2*24 = 720  ✓ 正好填满
  → 2*170 +   24 = 364  在 420 内居中 → offset 28

field : '1': [440, 470, 720, 420]      '2': [440, 10, 720, 420]

1P（带 y 470..890，自上而下）:
  deck  [1180, 470, 124, 140]   trash [1316, 470, 124, 140]   exile [1452, 470, 124, 140]
  hand  [1180, 620, 400, 110]
  tapped[1180, 740, 400, 132]

2P（带 y 10..430，点对称镜像）:
  tapped[  20,  28, 400, 132]
  hand  [  20, 170, 400, 110]
  deck  [ 296, 290, 124, 140]   trash [ 160, 290, 124, 140]   exile [  24, 290, 124, 140]
```

### 2.2 点对称自检（逐项对过）

| 1P | 镜像 (1600−x, 900−y) | 2P 实际 | ✓ |
|---|---|---|---|
| deck x 1180..1304, y 470..610 | x 296..420, y 290..430 | `[296,290,124,140]` | ✓ |
| trash x 1316..1440 | x 160..284 | `[160,290,124,140]` | ✓ |
| exile x 1452..1576 | x 24..148 | `[24,290,124,140]` | ✓ |
| hand y 620..730 | y 170..280 | `[20,170,400,110]` | ✓ |
| tapped y 740..872 | y 28..160 | `[20,28,400,132]` | ✓ |
| field x 440..1160 | x 440..1160 | 同位 | ✓ |

**纵向核账**：2P `28–160 / 170–280 / 290–430`（带 10..430 ✓）；1P `470–610 / 620–730 / 740–872`（带 470..890 ✓）
**横向核账**：2P 栏 `24–420`，field `440–1160`，1P 栏 `1180–1576` ✓ 全无重叠

**副产品**：格子从 200×172 变成 **224×170**，比现在还宽一点，卡图 84×118 + 场地卡 + 道具三层更宽松。

### 2.3 连带改动

- `slotRect()` 不用改逻辑（仍从 `ZR[seat].field` 算），但 `CELL_W/CELL_H/CELL_GAP` 常量要改
- `zoneAt()` 遍历 `Object.keys(ZR[p])` 自动适配，**但要先 `slotAt` 后 `zoneAt`**（既有约定，不动）
- `renderPile` 的 `zlabel` 后缀 `↑/↓` 保留
- `extras.js` 的角标定位、`renderHand` 的 `fan/overlap` 排布：只换容器矩形，不改算法

---

## 3. 战斗页：抽牌等操作可见化

### 3.1 顶栏新增（第 1322-1334 行 `mkTop` 段）

```
🂠 抽牌   → 小菜单：抽 1 张 / 抽 3 张 / 抽 5 张 / 自定义…
🔀 洗牌   → 直接 op({op:'shuffle', zone:'deck'})
```
两个都要 `if (!isSeatPlayer()) return;` 门禁（沿用既有观战者防御）。

### 3.2 卡组区常驻快捷条（推荐做法）

`renderPile` 里给 `deck`/`trash` 追加一行**常驻可见的小按钮**（不再依赖右键）：

| 区 | 快捷按钮 |
|---|---|
| deck | `抽1` `抽5` `洗` `看顶` |
| trash | `回手` `回顶` `列表` |

按钮尺寸约 28×20，排在区标签下方；`pointer-events` 要单独打开，且**不能**触发区菜单
（在按钮 handler 里 `e.stopPropagation()`，`onpointerdown` 改判 `e.target` 是否按钮）。
仅 `isMine(p)` 时渲染。

### 3.3 空区引导

`deck` 为 0 张时在区内显示「未装卡组 · 点『装卡组』」之类提示，避免新玩家面对空区不知道干嘛。

---

## 4. ⚠️ 横置 / `[T]` / 横向き：规则上是三件事

### 4.1 原文证据

| 行号 | 原文 | 含义 |
|---|---|---|
| 144-145 | 「カードを正位置から時計回りに９０度回転させた状態を『横』『横向き』と呼称します。」NOTES:「あくまで目安です…正確に９０度横でなくてもルール違反にはあたりません」 | **横向き = 纯物理摆放**，任何卡都能横，是**标记手段** |
| 499-506 | 「フィールドに置かれたキャラクターカードは行動済み状態または未行動状態です。・行動済み状態：キャラクターカードを**横向き**にします。」 | **行動済み状態 = 场上角色才有的游戏状态**，用横向き**表示** |
| 500 | 「フィールドに置かれていない間、この情報は失われます」 | 离场即丢失 |
| 997 | 「自分の場に置かれている行動済みのキャラクターカード１枚を未行動にします。（１回のウォームアップで同じキャラを２回指定することはできません）」 | **ウォームアップ**：每回合把 1 张行動済み恢复未行動，同角色不能重复 |
| 1282-1296 | 「使用代償欄にアイコン`[T]`が表示されている場合…対象は宣言された特殊能力を持つキャラクターカード…未行動状態でないキャラ…指定できません。１．`[T]`の対象として指定された、**未行動状態のキャラ１体を行動済み状態にします**」 | **`[T]` = 使用代償图标**。支付成功 = 把该角色变成行動済み |

### 4.2 三者关系（一张图）

```
[T]（代价图标，卡面印着）
   │ 支付成功
   ▼
行動済み状態（角色在场上才有的状态，规则含义：不能再支付 [T]、某些动作不可用）
   │ 表示方式
   ▼
横向き（卡顺时针转 90°，是物理摆放；任何卡都能横，横了不代表行動済み）
```

**当前代码的混淆点**：
- `rotate` op 翻转任意卡的 `r` → 这是**横向き**（标记），但视觉上和行動済み一样是 90°
- `move zone:'tapped'` → 这是**行動済み**，我们却叫它「横置区」
- 两者视觉完全相同，玩家和后续规则引擎都分不清

### 4.3 修正方案（4 条）

1. **术语改名（UI 层）**：`ZNAME.tapped` 从 `'横置'` 改为 `'行動済み'`；
   tooltip 写明「= 規則上的行動済み状態（支付 `[T]` 后 / 攻击后）。卡横放本身（横向き）只是标记，不代表行動済み」
   代码常量 `TAPPED='tapped'` **不变**（避免 api.php 大改）
2. **视觉区分**：
   - 行動済み区角色：90° 旋转 + 角标 **`済`** + 来源格字母（`fromSlot`）
   - 手动横放的卡（`r=1` 但不在行動済み区）：90° 旋转 + 角标 **`横`**，无格字母
   新增 CSS 类 `.badge-done` / `.badge-sideways`
3. **校验收紧（服务端）**：
   - 行動済み区内的卡**禁止** `rotate` 翻转 `r`（避免出现「行動済み但视觉竖着」的矛盾状态）；
     rotate 落在行動済み区卡上时应被忽略 + 返回提示
   - 只有 `layer==='char'` 且当前在 `field` 的卡能进（已如此，加断言）
4. **新增显式操作**：
   - 右键场上**未行動**角色 → 「支付 `[T]`（行動済みにする）」= move → tapped
   - 右键行動済み区角色 → 「**ウォームアップ**（未行動に戻す）」= move → field（按 `fromSlot` 归位）
   文案用规则原词，把 `[T]` 显式化，避免玩家把「横放」和「行動済み」混为一谈

### 4.4 不在本次范围

`[T]` 的**自动支付校验**（检查能力栏是否印着 `[T]`、是否一回合一次、対象是否合法）需要卡面能力解析，
属于规则引擎范畴，本次只做**手动触发器 + 术语/视觉分离**。

---

## 5. 构筑器修正

### 5.1 列表对齐：根因（5 条，全部实测）

| # | 根因 | 位置 | 表现 |
|---|---|---|---|
| 1 | `.attrs{margin-left:auto}` 与 `.vcount{margin-left:auto}` **双 auto 争空间** | style.css 54 / 154 | 有变体的行与无变体的行右侧**完全不对齐**（变体行被挤到中间） |
| 2 | `.pvp` 仅 `c.ap!=null` 时渲染 | app.js 438 | EV/IT/AR 行没有 AP/DP/SP 列 → EX 标签左移 |
| 3 | `.vrow{padding-left:28px}` | style.css 155 | 变体行整体缩进 28px，与主键行**列不对齐** |
| 4 | `.cname` 无固定宽度，flex 自动撑开 | app.js 441 | 属性/数值列起点随卡名长度漂移 |
| 5 | 展开按钮/近似标签/变体计数都是**不定宽**地拼在末尾 | app.js 459-462 | 尾部宽度逐行不同 |

### 5.2 修法：改 CSS Grid 固定列

```css
.crow{
  display:grid;
  grid-template-columns: 30px 84px minmax(0,1fr) 44px 96px 44px 88px;
  align-items:center; gap:8px;
  padding:4px 8px; border-bottom:1px solid #2c313c; cursor:pointer; font-size:13px;
}
.crow .attrs{ margin-left:0; display:flex; gap:3px; align-items:center }   /* 去掉 auto */
.crow .vcount{ margin-left:0; width:88px; text-align:right }               /* 去掉 auto，定宽 */
.crow.vrow{ padding-left:8px }        /* 缩进改到首列，用 grid-column 占位，不整体偏移 */
```

配套 `app.js` 改动：
- `cardRow` 里 `.pvp` **始终渲染**（`ap==null` 时输出 `<span class="pvp pvp-na">—/—/—</span>` 占位）
- 变体行不再靠 `padding-left` 缩进，改为首列渲染一个 `.vindent` 占位块
- `extra` 内容（展开按钮 / 变体计数 / 近似标签）统一放进最后一格，定宽右对齐

### 5.3 ⚠️ 单击弹窗：待确认指哪一个

代码里列表单击 = `addToDeck`（**不弹窗**）。可能的三种：

| 候选 | 位置 | 说明 |
|---|---|---|
| A. hover 大图浮窗 `showCardTip` | app.js 445 / 486 | 悬停出卡名/编号/大图/效果，鼠标移开才消失；单击加卡后浮窗仍停留遮挡下一行 |
| B. 瀑布流 hover 详情面板 | gallery.js 148 `HOVER_MS` → `openDetail` | 瀑布流模式悬停 500ms 弹详情面板，同样会挡住列表 |
| C. 「已加入卡组 · 共 N 张」toast | gallery.js 141 | 单击后的提示条（严格说不是弹窗） |

**我的判断**：多半是 **A + B**（悬停浮窗太黏手）。建议做法：
列表区 hover 改为 **仅显示单行轻量 tooltip（卡名 + 编号）**，大图/效果只在**右键或双击**时出详情面板；
`#deckList`（卡组区）保留现有 hover 大图（那里是确认已选卡，有用）。
→ **请 Master 确认是哪一个**。

---

## 6. 决策记录（Master 已拍板）

| # | 决策点 | 结果 |
|---|---|---|
| D1 | 侧边区 `side` | **③ 彻底删除（含服务端）** —— `ZONES`、`PRIVATE_ZONES`、`PILES`、`ZR`、`ZNAME`、`move` 目标、三处区域列表、`doSort` 溢出全部清理 |
| D2 | `[T]` 语义分离 | **① 全做**（术语 + 视觉 + 校验 + 显式操作） |
| D3 | 抽牌入口 | **③ 只加区上快捷条**（不加顶栏按钮） |
| D4 | 单击弹窗 | **构筑器右侧「我的卡组」网格 `.dtile`** —— 去掉它的 hover/click 大图浮窗（`showCardTip`） |
| D5 | 日志面板 | 默认展开，放右侧 |
| D6 | 卡组隔离 | 按座位区分，并与房间双向同步 |

### D1 副作用：`side` 的删除清单（实测 11 处）

| 文件:行 | 内容 | 处理 |
|---|---|---|
| `server/api.php:15` | `const ZONES = [... 'side', ...]` | 移除 `'side'` |
| `server/api.php:17` | `const PRIVATE_ZONES = ['deck','hand','side']` | 移除 `'side'` |
| `server/api.php:551` | `removeCard($r,$seat,'side',$cid)` | 移除该回退分支 |
| `web/app.js:16` | `const PILES = ['deck','trash','exile','side']` | 移除 |
| `web/app.js:1033` | `else if (zn==='side')` 菜单分支 | 移除 |
| `web/app.js:1162` | `stackMenu` 区域列表 | 移除 |
| `web/detail.js:255` | 区域列表 | 移除 |
| `web/extras.js:80` | 区域列表 | 移除 |
| `web/rules.js:100` | 区域统计列表 | 移除 |
| `web/rules.js:188` | 区域列表 | 移除 |
| `web/rules.js:300` | `doSort` 溢出 `zone:'side'` | 改为**留在手牌并提示**（不破棄） |
| `web/app.js` `ZNAME.side` | `'侧边'` | 删除 |
| `web/app.js` `ZR` | `side:[...]` × 2 | 删除 |

> ⚠️ 旧房间 JSON 里仍有 `side` 键 → `loadRoom()` 的 `v<2` 迁移里要 `unset($r['zones'][$p]['side'])`，
> 否则 `sanitize` 遍历 `ZONES` 时读不到（无害）但 `newZones()` 不会再建（无害），
> 真正的风险是任何残留 `?? []` 缺失处报 Notice 污染 JSON。

---

## 7. 多代理分工（文件域隔离，按批次串行/并行）

### 批次 1 —— 并行 3 个（文件域完全不重叠）

| 代理 | 文件域 | 任务 |
|---|---|---|
| `hy4-builder` | `web/app.js`（**仅** `cardRow`/`renderCardList`/`deckTile` 段，约 435-500 行）<br>`web/style.css`（**仅** `.crow` 相关 50-60 / 153-156 行）<br>`web/gallery.js` | Grid 对齐（§5.1/5.2）+ 删 `.dtile` 浮窗（D4）+ 瀑布流同步 |
| `hy4-srv` | `server/api.php` | `side` 彻底删除（D1 清单 13 处）+ 行動済み区禁止 `rotate`（§4.3-3）+ **token 只存 hash**（§12.3） |
| `hy4-sec` | **仅新建文件**：`server/router.php`<br>`server/rooms/.htaccess`<br>`server/rooms/web.config`<br>`tools/serve.*`（启动脚本） | 封堵静态目录暴露（§12.1/§12.2），**零改动现有文件** |

### 批次 2 —— 1 个（依赖批次 1，避免同时写 `app.js`）

| 代理 | 文件域 | 任务 |
|---|---|---|
| `hy4-table` | `web/app.js`（`ZR`/`slotRect`/`renderTable`/`renderPile`/`renderTapped`/`menus`/`enterTable`/`init`）<br>`web/index.html`<br>`web/style.css`（**仅末尾追加**） | 布局重排（§2）+ 区上快捷条（§3，D3 只做这个）+ 行動済み术语/视觉/操作（§4.3）+ **日志面板（§13）** + **卡组按座位同步（§14）** |

> ⚠️ `app.js` 是唯一的瓶颈文件。批次 1 的 builder 代理和批次 2 的 table 代理**必须串行**，
> 否则后者读到的不是前者的产出，会整体覆盖。这是 v0.9 验证过的铁律。

### 批次 3 —— QA

| 代理 | 文件域 | 任务 |
|---|---|---|
| `hy4-qa` | `tools/e2e_check.js` / `tools/ui_flow_check.js` | 补断言（§8）+ 全量回归 |

### 批次 4 —— 独立审核

| 代理 | 权限 | 任务 |
|---|---|---|
| `step5-review` | **只读** | 八项核查（契约一致性、点对称自检、旧房间兼容、断言真实性…）→ 放行/打回 |

主控负责：契约冻结、批次调度、文档同步、git 提交。

---

## 8. 契约冻结（派工前必须锁死，否则返工）

```js
// 桌面几何（§2.1）—— hy4-table 必须严格采用
CELL_W=224; CELL_H=170; CELL_GAP=24;
ZR['1'].field=[440,470,720,420];  ZR['2'].field=[440,10,720,420];
ZR['1']: deck[1180,470,124,140] trash[1316,470,124,140] exile[1452,470,124,140]
         hand[1180,620,400,110]  tapped[1180,740,400,132]
ZR['2']: tapped[20,28,400,132]    hand[20,170,400,110]
         deck[296,290,124,140]    trash[160,290,124,140] exile[24,290,124,140]

// 术语
ZNAME.tapped = '行動済み'          // 代码常量 TAPPED='tapped' 不变

// 新增 CSS 类（style.css 末尾追加，hy4-table 用）
.pile-actions / .pile-btn          // 卡组/墓地区常驻快捷条
.badge-done                        // 行動済み角标「済」
.badge-sideways                    // 手动横放角标「横」
.pvp-na                            // AP/DP/SP 占位（EV/IT/AR 行）

// 构筑器（hy4-builder 用）
.crow grid-template-columns: 30px 84px minmax(0,1fr) 44px 96px 44px 88px
.pvp 始终渲染；.vrow 不再用 padding-left 缩进
```

---

## 9. 测试计划

### 9.1 `tools/e2e_check.js`（现 163）

```
L-01  1P deck 矩形 x 起点 > field 右边界（在格子右边）
L-02  2P deck 矩形 x 终点 < field 左边界（在格子左边）
L-03  点对称：1P deck 中心 (x,y) 与 2P deck 中心互补（1600-x, 900-y）
L-04  1P/2P 六个区矩形两两不重叠（含 hand/tapped）
L-05  行动済み区的卡 rotate 被拒绝，r 保持 1
L-06  未行動角色 move→tapped 成功，fromSlot 正确
L-07  ウォームアップ（tapped→field）归位到 fromSlot
L-08  side 处置后旧房间仍能 load（兼容键）
```

### 9.2 `tools/ui_flow_check.js`（现 74）

```
L-U01  渲染出 2 个「抽牌」入口（顶栏按钮 + 卡组区快捷条）
L-U02  点卡组区「抽1」发出 {op:'draw',n:1}
L-U03  点卡组区「洗」发出 {op:'shuffle',zone:'deck'}
L-U04  快捷条按钮点击不触发区菜单（stopPropagation 生效）
L-U05  行动済み区标签文案含「行動済み」
L-U06  行动済み卡角标含「済」，手动横放卡角标含「横」
L-U07  构筑器：所有 .crow 的 AP/DP/SP 列左边界 x 相同（含变体行）
L-U08  构筑器：变体行与主行首列 x 相同（不再 28px 偏移）
L-U09  瀑布流模式切换后 .gcard 仍可点击加卡
```

**目标**：e2e 163 → **~178**（含 §14.5 的 X-01~X-07），ui_flow 74 → **~83**

### 9.3 手工验收（不可自动化）

- 双方各点卡组区，1P 在屏幕右侧、2P 在屏幕左侧，各自视角下都在**格子右手边**
- 格子里的卡图不被卡组区遮挡
- 构筑器列表上下滚动时，属性/AP/DP/SP/EX 五列**始终在同一竖线**上

---

## 10. 风险登记

| 风险 | 等级 | 对策 |
|---|---|---|
| `side` 移除后旧房间数据残留 | 中 | 服务端保留 `side` 键与 `move` 目标，仅前端不渲染；`doSort` 溢出改到 `hand` |
| 格子从 200 变 224，格内三层（场地/角色/道具）相对位置需重算 | 中 | `slotRect` 派生，`drawFieldCard` 的偏移按 `CELL_W/CELL_H` 比例算，不写死 |
| 卡组区加按钮后挡住拖拽 | 中 | 按钮 `pointer-events:auto`，区容器本身保持；按钮 handler `stopPropagation` |
| `.crow` 改 Grid 破坏 gallery.js 的行隐藏机制 | 中 | gallery 靠 `isCrow()` + `display:none` 工作，Grid 不影响；但要复测 48 条 gallery 断言 |
| 行動済み禁止 rotate 后，undo/hist 行为是否一致 | 低 | rotate 被拒时不写 hist，`rev` 不变 |
| 布局改动导致既有 ui_flow 断言大面积红 | 高 | 先跑基线（现 163/74），每批次跑一次，不允许最后一起跑 |
| 🚨 静态目录暴露未堵干净 | **P0** | router.php 放行用**前缀白名单**（只 `/web/` 与 `/server/api.php`），不要用黑名单；验收必须 curl 实测 403 |
| 改成 router.php 后旧启动命令失效 | 中 | 同步改 `docs/README.md` 与新增 `tools/serve.*`，并在 README 顶部用醒目块写出新命令 |
| token 改 hash 后旧房间 token 全失效 | 中 | `seatByToken` 双轨（明文+hash）平滑迁移；本地开发影响可接受 |

---

## 11. 本次不做（记入 roadmap）

- `[T]` 的**自动支付校验**（需卡面能力文本解析 + 一回合一次计数）→ 规则引擎
- 官方**シールド（盾）**区（`0450`，2022/10/21 追記）
- 同列 / 相邻 / 同オーダー 的规则判定（v0.9 已打地基，横置区需按 `fromSlot` 折算）
- 右键空白格「贴场地卡 / 上角色」（`.slot-cell` 是 `pointer-events:none`，需事件穿透）
- ウォームアップ的「同一角色不能两次」计数（997 行）→ 规则引擎

---

## 12. 🚨 P0：房间 JSON / `.git` 可被直接下载

### 12.1 实测证据（今晚 curl 复现）

```
GET /.git/config              → 200  泄露 Gitee 远程地址 + user.name/email
GET /server/rooms/25J9.json   → 200  完整房间 JSON
GET /plan.md                  → 200
GET /tools/e2e_check.js       → 200
```

房间 JSON 实测内容：
```json
{"id":"25J9","pass":"","players":{"1":"旧房间测试","2":null},
 "tokens":{"1":"80b96e9d10884b6f","2":null},        ← 拿到即可冒充该座位
 "zones":{"1":{"deck":[...],"hand":[...]},"2":{...}}, ← 双方完整手牌裸奔
 "hist":{"1":[],"2":[]},"revealed":[],"opSeq":{"1":0,"2":0}}
```

### 12.2 危害

| 泄露项 | 后果 |
|---|---|
| `tokens` | 冒充对手/房主，任意操作其卡组与手牌 |
| `pass` | 密码明文（本例为空，有密码房即明文泄露） |
| `zones[*].deck/hand` | **双方完整手牌与卡组** |
| `hist` | 撤销历史，可推断对手操作意图 |
| `.git` | 源码与提交历史 |

> ✅ **API 业务逻辑层是干净的**：实测 `hideCard`（api.php 137 行）对私密区正确返回 `c:null`；
> `sanitize` 正确 `unset` 了 `pass/tokens/nextId/hist/revealed/opSeq`；日志只写张数不写卡名。
> **漏的是静态文件层，不是业务层** —— 所以前端再怎么藏都没用，必须堵文件。

### 12.3 修复（四层，全做）

**① `server/router.php`（主要手段，新增文件）**

启动方式从 `php -S 127.0.0.1:8642 -t .` 改为 `php -S 127.0.0.1:8642 server/router.php`：

```php
<?php
// php -S 的路由脚本：只放行 web/ 与 server/api.php，其余一律 403
$uri = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) ?: '/';
if ($uri === '/' ) { $uri = '/web/'; }
$allow = (strpos($uri, '/web/') === 0) || ($uri === '/server/api.php');
if (!$allow) { http_response_code(403); header('Content-Type: text/plain; charset=utf-8'); echo '403 Forbidden'; return true; }
// web/ 内部也不放行敏感后缀
if (preg_match('#\.(git|log|htaccess|config)$#', $uri)) { http_response_code(403); echo '403'; return true; }
return false;   // 其余交回内置服务器按静态文件处理
```

**② `server/rooms/.htaccess` + `web.config`（部署兜底）**
```
Deny from all                                        (Apache)
<authorization><deny users="*"/></authorization>      (IIS)
```
`php -S` 不认这两个文件，但将来部署到真服务器时是唯一防线。

**③ token 只存 hash（纵深防御，文件万一仍泄露也不可用）**
`saveRoom()` 前把 `$r['tokens'][$seat]` 换成 `hash('sha256', $token)`；
`seatByToken()` 同时接受明文（旧房间）与 hash（新房间），旧房间下次操作后自动升级。
改动落在 `hy4-srv` 域内（同一个 `api.php`）。

**④ 启动脚本固化**
新增 `tools/serve.sh` / `tools/serve.bat`，内容就是新命令；
`docs/README.md` 的启动说明一并改掉 —— 否则下次又会用回 `-t .`。

### 12.4 验收

```
curl -i /server/rooms/<id>.json     → 403
curl -i /.git/config                → 403
curl -i /web/                       → 200
POST /server/api.php?act=list       → 200
```

---

## 13. 日志面板：默认展开 + 右侧

现状：`index.html:89` `<div id="logPanel" hidden>`，`style.css:133` `left:10px;bottom:10px`
→ 默认收起，且在**左下角**（正好压住 1P 手牌区）。

改法（`hy4-table` 域）：
1. 去掉 `hidden`，进入房间即展开
2. CSS 移到右侧：`position:fixed;right:8px;top:52px;bottom:8px;width:280px`
3. **不遮挡桌面**：展开时给 `#tableWrap` 加 `padding-right:296px`，
   桌面 `scale()` 适配需按新容器尺寸重算一次
4. 保留 `#btnLog` 收起/展开，状态存 `localStorage['lycee_log_open']`（默认 `true`）
5. 新日志自动滚到底部（`renderTable` 每次重写 `innerHTML`，要显式 `scrollTop = scrollHeight`）

---

## 14. 卡组按座位隔离 + 与房间双向同步

### 14.1 实测结论

```
P1 init 30 张 / P2 init 10 张 → P1 deck=30, P2 deck=10
P1 抽 3 张 → P1 deck=27 hand=3，P2 deck 仍为 10     ✓ 服务端完全独立
```

**服务端没问题，问题全在前端。**

### 14.2 两个 bug 的根因

| 现象 | 根因 |
|---|---|
| 牌堆有卡但卡组是空的 | `let deck = []`（app.js:57）从不从房间回填；只由 `loadDeckByName()` 从 localStorage 填充 |
| 双方卡组感觉被共用 | 只有**一份** `deck` + 一份 localStorage 卡组库，没有座位维度 |

### 14.3 前端修法

1. **按座位缓存**：`const deckBySeat = { '1': [], '2': [] }`，
   所有 `deck` 读写改为 `deckOf(mySeat())`，进入/切换座位时切缓存
2. **房间 → 构筑器回填**：`enterTable()` 后，若本地 `deck` 为空而 `S.zones[mySeat()].deck` 有卡，
   用 `.map(c => c.c)` 回填并 `deckChanged()`
   ⚠️ 只能回填**自己**座位 —— 对手 deck 里 `c` 是 `null`
3. **构筑器 → 房间**：只有一个入口「装入卡组并上场（XP）」，目标永远是**自己**的座位。
   2026-12-10 Master 裁决：不提供「替对手装载」—— 那会把对手的卡组定死，对手进房还会被回填成这套牌；
   服务端 `dstSeat` 仅保留给 AI / 测试（`docs/21`），正常对局 UI 不传别人的座位。
4. localStorage 卡组**模板库**保持共享（合理），但「当前载入房间的卡组」按座位记

### 14.4 服务端改动（`init` 支持 `dstSeat`）

```php
$target = ($op['dstSeat'] ?? '') === '2' ? '2' : '1';
// 双人房里目标座位已被他人占用 → 只允许装自己座位
if (!empty($r['players'][$target]) && $target !== $seat) { addLog($r, $seat, "座位 $target 已被占用，无法装载"); break; }
$r['zones'][$target] = newZones();
// ... 填充 $r['zones'][$target]['deck']
```

### 14.5 新增测试（补进 §9）

```
X-01  GET /server/rooms/<id>.json → 403
X-02  GET /.git/config            → 403
X-03  token 以 hash 形式落盘（读文件确认无明文）
X-04  双方 init 不同卡组 → 各自独立，互不干扰
X-05  进入房间后构筑器 #deckList 张数 == 房间 deck 张数（回填生效）
X-06  服务端 API 可给 2P 装卡组（仅 AI / 测试；UI 不提供入口）；双人模式拒绝装到对方已占用座位
X-07  #logPanel 默认可见且位于视口右半侧
```
