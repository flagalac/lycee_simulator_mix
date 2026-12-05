# T-021 交接单 · 真人 UI 补同名登场拦截（B 域）

**日期** 2026-12-06 · **执行** ui-samename（子代理）· **域** B（只改 `web/app.js`）

## 结论

`web/app.js` 现有一条统一的登场前守卫 `deployBlocked(ids)`（`web/app.js:1298`），
5 个「手牌 → 场地」入口 + 1 个额外发现的入口全部接上。命中 `SAME_NAME` 时 `toast(引擎 msg)` 且**不发 op**。

## 改了哪几处（改后行号）

| # | 位置 | 现在 |
|---|---|---|
| — | `deployBlocked()` 定义 + 注释 | `web/app.js:1290-1334`（放在 `attachDrag` 之前） |
| 1 | 拖放 → 格位 | `:1376` `if (d.src === 'hand' && deployBlocked(d.ids)) return;`（在 `if (hit) {` 首位） |
| 2 | 拖放 → 场地容器空白 | `:1388` 同上，`else if (z.zone==='field')` 改为块，守卫在 `op` 之前 |
| 3 | peek 菜单 `→ 场地（正面）` | `:1537` `mk('→ 场地（正面）', ()=>{ if (deployBlocked([c.i])) return; op(...); });` |
| 4 | `→ 对方场地` | `:1677`（`fieldCardMenu` 内）同款守卫 |
| 5 | `→ 场上（自动补空格位）` | `:1703`（`tappedCardMenu` 内）同款守卫 |
| 6 | **额外发现**：`emptySlotMenu()` 里空格位右键「从手牌放卡」 | `:1618-1621` `dd.onclick` 先守卫再 `closeModal()+op`（拦下时菜单保留，方便改选） |

关于 4 / 5：这两处在本仓库**不是手牌入口**（`fieldCardMenu` 只由 `renderField` 调用、`tappedCardMenu` 只由横置区调用），
守卫在它们上面恒为 `false`（`deployBlocked` 只认「这张卡还在我手里」），是零行为变化的保险丝，
代码里已写注释说明，避免后来者误以为这里漏了。

## `deployBlocked` 最终签名与逻辑

```js
function deployBlocked(ids)   // ids: 手牌下标数组（即 op 里的 ids / c.i）；true = 已拦下，别发 op
```

- `window.LyceeEngine` / `S` / `S.zones` 任一缺失 → `false`（静默放行，绝不让引擎缺文件变死键）
- 按 `hand` 里的 `c.i === id` 找卡；找不到或 `layerOf(c.c) !== 'char'` → 跳过（道具/场地/事件不受限）
- 快照 `snapshot.build(S, mySeat())`，`!snap || snap.ok !== true` → `false`
- 借己方第一个 `cell.empty === true` 的格（`geom.key(seat,slot)`，缺失时 `seat+'|'+slot` 兜底）；
  6 格全无空格 → `false`（把「6 格已满」留给服务端）
- `canPlace(snap, key, 'char', c.c)`：`v.ok` 放行；只认 `reasons[]` 里 `code === 'SAME_NAME'` 的那条，
  `toast(reason.msg)` 并返回 `true`；其它 block（CHAR_LIMIT 等）不在本地抢答

## 验收（实跑）

- `node --check web/app.js` → 通过
- `node tools/collab.js verify` → 19 个 js 语法全过 · engine **57/57** · 全部通过
- `node tools/ui_flow_check.js`（8642 在跑）→ **138/138 PASS**（无回归）
- 行为探针（临时脚本，已删）：同名拦下 / 场内换位放行 / 道具放行 / 引擎缺失放行 / 6 格全满放行 /
  对方同名不拦 / 多选 ids 混合仍拦 → 11 条全过；toast 文案 = `己方场上已有同名角色，不能再次登场`（无规则行号）

## 未做（留给主控）

- 断言未新增（按任务卡由 T-022 在 D 域补）；断言总数不变 138 / 221 / 57
- `--full` 未跑（8642 由 WB 托管，主控侧跑）
- 题外发现：`CH-5208` 卡名带尾随空格（`シンシア・マルグリット `），与 `CH-5208C/K` 的 `nameKey` 不相等，
  同名判定会漏这一对。属 E 域（`web/engine/validate.js` 的 `normName` 未 trim），本任务禁改，仅记录。
