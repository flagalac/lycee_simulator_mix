# docs/18 · v2.5 顶栏信息架构 + 遮罩穿透修复（契约冻结）

> 状态：**契约已冻结，待代理实现**
> 日期：2026-11-01
> 上游：docs/15 §8（顶栏观察）、§9.4（遗留清单）、docs/16 §9.6（手牌旋转越界）、docs/09 §4.4（右键空白格）

## 1. 现状核对（2026-11-01 20:45，真浏览器实测）

Master 要求做 docs/15 §9.4 遗留的 5 项。实测发现**两条与旧记录不符**，先纠正：

| 项 | 旧记录 | 实测 | 结论 |
|---|---|---|---|
| `#logPanel` 收起仍占 ~280px | docs/15 §8 第 4 条 | `#btnLog` 收起后 `#tableWrap` 宽度 1360→**1656**、`padding-right` 296→**0px**、`#table` 左缘 0→70 | **已修**（`style.css` 的 `#tableScreen:has(#logPanel[hidden])` 那组规则）。本轮只需补一条回归断言，不改代码 |
| 右键空白格菜单 | docs/09 第 731 行标 ⬜ 未实现 | `renderField` 的 `oncontextmenu` + `emptySlotMenu()` 都在，实测右键 G 格弹出「空格 G（前·左）— 从手牌放卡」+「上角色」「贴场地卡」两按钮 | **已实现**。本轮只修 docs/09 的过期标记 + 补断言，**不新增功能** |

其余三条确认存在：

| 项 | 实测证据 |
|---|---|
| 顶栏过密 | 16 个 `<button>`，`#topbar` 高 **105.5px = 3 行**（按钮 top 值分三组：6/7、48/57、76）。控件清单见 §2.1 |
| 「先攻」重复 | `#firstLabel` 写「先攻: 未定」（app.js:873），`#ruleTurn` 写「先攻 未定 ｜ 当前 P1」（rules.js:258），同屏两处 |
| `#btnToken` 穿透失败 | 点按钮后 `#modal` 打开，`document.elementFromPoint(桌面中心)` = **`modal`**（不是 `table`）；派发 pointerdown 后 `tokens` 仍为 `[]`、modal 被关掉 → 与 docs/15 §9.5 描述一致 |
| 手牌旋转越界 | `web/app.js:1019` 为 `rot = off*3`，无 n 衰减；n=30 时最右卡 bbox 从 84 撑到 ~142 |

## 2. 目标：顶栏降到 2 行内

### 2.1 现有 16 个按钮（实测顺序）

`◀ 大厅` `🚪 离开` · `猜拳` `重新开局` `+标记` `构筑/换卡组` `日志` `整理` `抽牌 2 张（强制）` `下一阶段` `回合结束（交棒）` `🔗 观战链接` `🎲掷骰` `🪙硬币` `↩撤销` `手牌:扇形`

其中后 4 个（观战链接/掷骰/硬币/手牌排列）由 `app.js` 的 `mkTop()` 动态追加，`整理/抽牌/下一阶段/回合结束` 由 `rules.js` 动态追加。

### 2.2 分组方案（**移容器，不改文案**）

> ⚠️ **绝不能把按钮改成图标或缩写**：`tools/ui_flow_check.js` 的 `I-01~I-05` 靠 `/掷骰/`、`/硬币/`、`/撤销/`、`/手牌/` 匹配 `#topbar button` 的 `textContent`，改文案会一次打红 5 条。
> 做法是**把低频按钮搬进 `#tbMoreMenu` 下拉容器**（容器必须在 `#topbar` 内，`querySelectorAll('#topbar button')` 才仍能命中）。

**常驻（`#tbMain` 内直接可见）**

| 元素 | 来源 |
|---|---|
| `button#btnLobby` | index.html |
| `button#btnLeave` | index.html |
| `span#roomLabel` / `span#seatLabel` / `span#watchBadge` | index.html |
| `span#logToggleWrap > button#btnLog` | index.html |
| `button#ruleChk`（规则辅助开关） | rules.js `#ruleBar` |
| `span#ruleTurn`（先攻 + 当前回合，**承接 `#firstLabel` 的职责**） | rules.js |
| `span#ruleDeck` | rules.js |
| `button#ruleSort`（整理） | rules.js |
| `button#btnWarmup` / `button#btnPhaseNext` / `button#btnTurnPass` | rules.js turn bar |
| `button#tbMore`（新，「⋯ 更多」） | index.html |

**折叠进 `#tbMoreMenu`（`hidden` 默认）**

| 元素 | 来源 | 理由 |
|---|---|---|
| `button#btnJanken` 猜拳 | index.html | 开局一次性 |
| `button#btnRestart` 重新开局 | index.html | 开局一次性 |
| `button#btnToken` +标记 | index.html | 低频（本轮同时修好它） |
| `button#btnCreator` 构筑/换卡组 | index.html | 低频 |
| `button#btnWatchLink` 🔗 观战链接 | app.js `mkTop` | 低频 |
| `button#btnDice` 🎲掷骰 | app.js `mkTop` | 中频但可用菜单 |
| `button#btnCoin` 🪙硬币 | app.js `mkTop` | 同上 |
| `button#btnHandArrange` 手牌:扇形 | app.js `mkTop` | 显示偏好，进菜单 |

**留在常驻的 `↩撤销`**：撤销是对局高频操作，**不折叠**（`mkTop` 追加到 `#tbMain`）。

### 2.3 冻结的 DOM 契约（逐字节，两个代理都按这个写）

```html
<div id="topbar">
  <div id="tbMain"></div>                        <!-- 常驻区，flex-wrap -->
  <div id="tbMoreMenu" hidden role="menu"></div> <!-- 下拉，position:absolute -->
</div>
```

- `#tbMain` / `#tbMoreMenu` 都是 `#topbar` 的**直接子元素**，顺序固定（`#tbMain` 在前）
- `#tbMoreMenu` 内每个按钮 `role="menuitem"`
- `#tbMore` 的 `aria-controls="tbMoreMenu"`、`aria-expanded` 由 JS 维护
- **`#firstLabel` 整个删除**（`span` 从 index.html 移除）；`app.js:873` 那行改为向 `#roomLabel` 追加先攻信息**不做**，直接删掉该行（先攻只由 `#ruleTurn` 显示）

### 2.4 高度验收

| 视口 | 目标 |
|---|---|
| 1680×1050 | `#topbar` 高度 **≤ 76px**（2 行内），`#tableWrap` 顶部不被遮挡 |
| 1360×900 | 同上，且不得出现水平滚动 |

## 3. `#btnToken` 修复契约（事件穿透）

### 3.1 根因

`#modal` 是 `position:fixed;inset:0;z-index:60` 的全屏遮罩，`#table` 在它下面。
旧实现 `$('#table').onclick = e => {...}` 永远收不到事件 —— `elementFromPoint` 实测命中 `modal`。

### 3.2 修法（**不改遮罩结构，不改 `bindModalDismiss` 的既有行为**）

在 `#btnToken` 的 `modal()` 回调里，给 `#modal` 挂一个 **capture 阶段** 的 `pointerdown` 监听：

```js
$('#btnToken').onclick = () => {
  const txt = prompt('标记内容'); if (!txt) return;
  const t = txt.trim(); if (!t) return;
  modal(`<h3>点击桌面任意位置放置「${esc(t)}」</h3>
         <div class="hint">点提示框本身或按 Esc 取消</div>`, () => {
    const m = $('#modal');
    const onDown = e => {
      if (e.target.closest && e.target.closest('#modalBox')) return;  // 点内容盒 = 取消，交给 bindModalDismiss
      const r = $('#table').getBoundingClientRect();
      const scale = r.width / TW;
      const inside = e.clientX >= r.left && e.clientX <= r.right
                  && e.clientY >= r.top  && e.clientY <= r.bottom;
      if (!inside) return;                                           // 点桌面之外：不落标记，但也不额外处理
      m.removeEventListener('pointerdown', onDown, true);
      e.stopPropagation();                                           // 别让 bindModalDismiss 再关一次
      const x = Math.round((e.clientX - r.left) / scale);
      const y = Math.round((e.clientY - r.top)  / scale);
      closeModal();
      op({ op: 'token', text: t, x, y });
    };
    m.addEventListener('pointerdown', onDown, true);                  // capture 优先于 bindModalDismiss 的 bubble
  });
};
```

**为什么用 capture**：`bindModalDismiss()` 在 `init` 时给 `#modal` 挂了 **bubble** 阶段的 `pointerdown`，`e.target === m` 就 `closeModal()`。capture 监听先生效，处理完再 `stopPropagation()`，顺序才可控。

**为什么不用 `#table.onclick`**：`#table` 不在事件路径上（遮罩是它的兄弟节点上方），capture 也够不着。

### 3.3 验收

- 点 `#btnToken` → `prompt` 输入 → 弹提示 → 点桌面中心 → `state.tokens` 增加 1 条，`x/y` 与点击位置误差 ≤ 4 逻辑 px
- 点内容盒 / 按 Esc → 不落标记，modal 关闭
- 取消 `prompt` → 不弹 modal

## 4. 手牌旋转衰减契约

### 4.1 现状

```js
if (mode==='fan') { const off = i - (cards.length-1)/2; rot = off*3; top = baseY - Math.abs(off)*3; }
```

n=30 时单卡旋转最多 ±43.5°，`84×118` 的 bbox 变成 ~142 宽，最右卡视觉右缘越出手牌区并蹭到场地左边框 1010。

### 4.2 新公式（最大倾斜角随 n 阶梯衰减，**不是**对系数做 `60/n`）

```js
// 手牌卡 84×118 旋转 θ 后 bbox 宽 = 84·cosθ + 118·sinθ。θ 一大就撑破区宽，
// 所以衰减的是「最大倾斜角」而不是「每张的角度增量」—— 后者在 n 大时 off 也大，乘积照样爆炸。
const maxTilt = n <= 8 ? 12 : n <= 12 ? 10 : n <= 18 ? 7 : n <= 24 ? 4 : 0;
if (mode === 'fan') {
  const offMax = Math.max(1, (n - 1) / 2);
  const off = i - (n - 1) / 2;
  const rotK = maxTilt / offMax;                 // 每张角度增量
  rot = off * rotK;
  top = baseY - Math.abs(off) * rotK * 0.6;      // 波浪起伏同样按比例收
}
```

### 4.3 验收表（`w = 970`，`step = max(30, min(110, (970-80)/n))`）

| n | maxTilt | rot_max | bbox 宽 | step | 总宽 = 14+(n-1)·step+bbox | ≤ 970 |
|---|---|---|---|---|---|---|
| 7 | 12° | 12° | ~107 | 110 | 14+660+107 = 781 | ✓ |
| 8 | 12° | 12° | ~107 | 110 | 14+770+107 = 891 | ✓ |
| 10 | 10° | 10° | ~103 | 89 | 14+801+103 = 918 | ✓ |
| 12 | 10° | 10° | ~103 | 74.2 | 14+816+103 = 933 | ✓ |
| 18 | 7° | 7° | ~98 | 49.4 | 14+840+98 = 952 | ✓ |
| 24 | 4° | 4° | ~92 | 37.1 | 14+853+92 = 959 | ✓ |
| 30 | 0° | 0° | 84 | 30 | 14+870+84 = 968 | ✓ |

判据：**任何 n 下，最右卡视觉右缘 ≤ 手牌区右缘（`x+w`）+ 2px**。

## 5. 文案收敛清单

| 位置 | 旧 | 新 |
|---|---|---|
| `#ruleDeck` 牌堆为 0 | `牌堆 0（已空）` | `牌堆 0`（保留 `warn0` 红色警示类，括号里的「已空」与数字 0 重复） |
| `#ruleDeck` ≤5 | `牌堆 ${n}（将尽）` | `牌堆 ${n}（将尽）` — **不变** |
| `#firstLabel` | `先攻: 未定` / `先攻: 名字` | **删除该 span**，先攻只由 `#ruleTurn` 显示 |
| `TAPPED_TIP`（横置区 `title`） | 60 字两条规则号 | `横置区：卡效「横に置く」的暂存区，与「已行动」无关（规则 144-145 / 499-506）` |
| `style.css` `.tapped-zone .slot-empty` | 死规则（`renderPile` 不产 `slot-empty`） | **删除** |

**不改**：`空`（field 空格占位）、`slot-label`（`G 前·左`）、`#ruleRel` 的关系提示。

## 6. 文件域分工（严格隔离，并行不冲突）

| 代理 | 文件域 | 任务 |
|---|---|---|
| **A** | **仅 `web/app.js`** | §3 btnToken 修复、§4 手牌旋转、§5 的 `#firstLabel` 删除与 `TAPPED_TIP`、`mkTop` 目标改 `#tbMoreMenu`（`#btnUndo` 除外）、`#tbMore` 开关逻辑 |
| **B** | **`web/index.html`、`web/style.css`、`web/rules.js`** | §2.3 DOM 结构（`#tbMain`/`#tbMoreMenu`/`#tbMore`）、§2 样式、`#ruleBar`/turn bar 的 append 目标改 `#tbMain`、§5 的 `#ruleDeck` 文案与死规则删除 |
| **C** | **仅 `tools/ui_flow_check.js`** | §7 新增断言，**只写不跑**（并行期必假红） |

**三者都不得触碰**：`server/*`、`web/decl.js`、`web/extras.js`、`web/auth.js`、`web/decklib.js`、`tools/e2e_check.js`、`docs/*`、`.tmp_shots/*`。

**不得执行** `git add/commit/push`（主控统一提交）。**不得**起 `php -S`（8642 已由主控运行）。

## 7. 新增断言（C 负责）

`tools/ui_flow_check.js`，编号从 `L-U47` 起：

| id | 判据 |
|---|---|
| `L-U47` | 顶栏高度 ≤ 76px（jsdom 没有布局，改为断言 CSS 契约：`#tbMain` 与 `#tbMoreMenu` 都是 `#topbar` 直接子元素、`#tbMoreMenu` 默认 `hidden`、`#tbMore` 存在且有 `aria-controls`) |
| `L-U48` | 顶栏「先攻」只出现一次：`#topbar` 内 `textContent` 含「先攻」的元素恰好 1 个，且该元素 `id === 'ruleTurn'`；`#firstLabel` 不存在 |
| `L-U49` | `#btnToken` 全流程：stub `prompt` → 点 `#btnToken` → `#modal` 打开 → 派发 `pointerdown` 到 `#modal`（clientX/Y 取 `#table` 矩形中心）→ `tokens.length` 从 0 变 1，且 `#modal` 已关 |
| `L-U50` | 手牌旋转衰减：直接读 `web/app.js` 源码文本，断言存在 `maxTilt` 阶梯且 `rot = off * rotK`（或等价），**且**不再出现 `rot = off*3` |
| `L-U51` | 顶栏全部原控件仍可达：`#topbar button` 的 textContent 集合包含 `大厅 / 离开 / 猜拳 / 重新开局 / +标记 / 构筑 / 日志 / 整理 / 抽牌 / 下一阶段 / 回合结束 / 观战链接 / 掷骰 / 硬币 / 撤销 / 手牌` 16 项（即 I-01 的加强版，防止搬容器时漏掉） |
| `L-U52` | 日志面板收起归还宽度：断言 `style.css` 里 `#tableScreen:has(#logPanel[hidden])` 组的 `#tableWrap` 规则含 `width:100%` 与 `padding-right:0`（回归护栏，防有人删掉） |
| `L-U53` | 右键空白格菜单存在：断言 `web/app.js` 源码含 `emptySlotMenu`，且 `renderField` 里挂了 `oncontextmenu`；再加一条 DOM 断言：在 `field` 容器上派发 `contextmenu`（坐标取某空格中心）后 `#modal` 打开且 `#modalBox` 含「上角色」「贴场地卡」 |

## 8. 边界（本轮不做）

- 不改 `fit()` 缩放算法、`#tableWrap`/`#logPanel` 的 296px 预留数值
- 不改 `applySeatGating()` 的 `gateIds` 名单（搬容器后 id 不变，门禁照常生效）
- 不改 `#ruleBar` 内部结构（`ruleChk`/`ruleRel` 保持原样），只改它 append 的目标容器
- 不给顶栏加图标化 / 缩写 / 折叠动画
- 不新增区域、不动 `ZR`、不动 `decl`
- 不引入新依赖、不用构建链
