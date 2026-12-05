# T-023 交接单 · 事件卡拖进付费位要问「使用 / 支付费用」（B 域）

**日期** 2026-12-06 · **执行** ev-cost-choice（子代理）· **域** B（`web/app.js`）+ 测试脚手架（`tools/ui_flow_check.js`）+ 基线数字（`AGENTS.md` §3）

## 结论

`web/app.js` 的拖放分流在「手牌落到宣言区槽」这一支不再无条件 `declCost`，改为走新的 `declSlotDrop(seq, ids)`：
事件卡（`layerOf === 'other'`，即卡号前缀 `EV`）在该支上弹二选一，其余层级**行为逐字不变**。

## 改了哪几处（改后行号）

| # | 位置 | 现在 |
|---|---|---|
| 1 | 拖放分流 · 宣言区槽 | `web/app.js:1403` `if (d.src === 'hand' && dh.seat === mySeat()) declSlotDrop(dh.seq, d.ids);`（原来是 `if (dh.seq && …) op({op:'declCost'…})`；两个前置条件原样保留，空槽也交给新函数判） |
| 2 | `handCardsOf(ids)` | `web/app.js:1446` 手牌下标 → 手牌卡对象；`S.zones[mySeat()].hand` 缺失时返回空数组（降级 = 走原行为） |
| 3 | `isEventCard(cid)` | `web/app.js:1451` `layerOf(cid) === 'other'`，与服务端 `cardLayer` 同规则 |
| 4 | `declSlotDrop(seq, ids)` | `web/app.js:1452-1500`：无事件卡 → `if (seq) op({op:'declCost', seq, ids})`（**空槽静默吞掉，与改前一致**）；有事件卡 → `modal()` 二选一；`seq === null` → 单项「使用」确认 |
| 5 | 复用路径 | 付费 `op({op:'declCost', seq, ids})`；使用 `autoPhantom(op({op:'move', ids, zone:'trash'}), ids)`（即 move→trash 成功后逐张 `declAdd`，未新写 op） |

浮层一律用本文件已有的 `modal(html, mount)` + `closeModal()`，按钮 `.mitem`（与 `declSlotMenu` / `pileMenu` 同写法），
卡名走 `esc(cname(...))`（SEC-1）。文案无规则行号（`使用这张卡（→ 墓地，并登记为一条新宣言）` 这种「是什么」写法）。

## 判定口径（最终落地）

1. 只有事件卡（`layerOf ⇒ 'other'`）在**有内容的槽**上弹二选一：`作为费用支付（挂到这条连锁）` / `使用这张卡（→ 墓地，并登记为一条新宣言）`。
2. 角色 / 道具 / 场地 → 直接 `declCost`，不弹窗（每次付费多一步纯干扰）。
3. `ids` 里只要有一张是事件卡就弹（`evCount >= 1`）；混选时整批一起走玩家选的那条路（`declCost(ids)` / `move(ids)→trash + declAdd×N`），弹窗顶部列出卡名，不静默拆批。
4. 空槽（`hitTest` 返回 `seq: null`）：事件卡弹**单项**「使用」确认（付费得先有一条连锁）；非事件卡仍静默吞掉。
5. 取消（点遮罩 / Esc）= 不发任何 op，卡仍在手牌（`op` 只在按钮回调里发）。

## 新增断言 L-U55

`tools/ui_flow_check.js:1659-1739`（紧跟 L-U43/U44 之后、L-U45 之前，同一个 `u.w`）。
一个 `chk` 里合并四件事：

1. 拖 `EV-0656` 到第 1 条连锁槽 → `#modal` 打开且 `.mitem ≥ 2`，同时含「使用这张卡」与「作为费用支付」；
2. 点「作为费用支付」→ wire 有 `{op:'declCost', seq:1, ids:[该卡实例]}` 且**没有** move；
3. 再拖一张点「使用」→ wire 里 `move:trash` 之后紧跟 `declAdd`；
4. 拖到**空槽**（无连锁的第 5 槽）→ 只有 1 个选项（使用），不给「费用」。

脚手架要点（两个坑都踩过并写进注释）：

- `init` 会整块重装座位 → L-U43/U44 造的两条连锁会随之消失，所以本用例自己用真实 op
  `move(field,slot) + declAdd` 重建 dq=1/2；否则 `hitTest` 只返回 `seq:null`，二选一分支**走不到**（假绿）。
- 服务端 `init` 里 `shuffle()` 会打乱手牌顺序 → 不能取「第一张手牌」，必须按 `dataset.cid="EV-0656"` 精确取那张 `cardimg`。
- 坐标按 `ZR['1'].decl = [330,470,650,170]` 手算：槽从 `top:18` 起、≤5 条时每条 130 宽 → `x = 330+130(k-1)+65`、`y = 470+18+(170-18)/2`。

## 验收（实跑）

- `node --check web/app.js` → 通过（exit 0）
- `node --check tools/ui_flow_check.js` → 通过（exit 0）
- `node tools/ui_flow_check.js`（8642 在跑）→ **143 条：PASS 143 / FAIL 0**（基线 142 → +1，L-U55 首次即绿，未放宽任何断言）
- `AGENTS.md` §3 的 ui_flow 数字 141 → **143**，并补一句 L-U55 说明

## 未做（留给主控）

- 未 commit；未跑 `e2e_check.js` / `collab verify --full`（本任务只动了前端 + 该脚本的断言段）
- 无头 jsdom 只能证明「发出正确的 op」，弹窗的视觉留白 / 按钮宽度仍需真人肉眼过一遍（建议拖 `EV-0656` 到第 1 槽看一眼）
