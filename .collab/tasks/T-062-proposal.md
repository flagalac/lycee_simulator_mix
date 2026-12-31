# T-062 契约草案：跨回合一次性禁唤醒（`nextWakeup` · 全池 86 张）

> 状态：**已拍板并按 2005 旧版规则收口（2026-12-31）：`Q-NW1 = A`（不计入 997 名单）+ `startPhaseToMain()` 清空 997 + `auto` 模式仅 `start` 阶段允许/显示「唤醒」/ `Q-NW2 = A`（基础设施 + 首批 8 张代表卡 + `T62-01~08` e2e 回归）**
> 编制时间：2026-12-31
> 依据：`web/cards.json` 全池实测 + `docs/46` 回合重置确认契约 + `server/api.php` 现有 `fb[]` 与 `turn.pending` 架构。

---

## 1. 卡池实测分布（86 张）

正则 `/次の[^。\n]*ウェイクアップ[^。\n]*未行動状態に戻らない/u` 全池命中 **86 张**（`CH 68` + `EV 14` + `AR 2` + `IT 2`）：

| 句式变体 | 张数 | 语义归约（作用时点） |
|---|---:|---|
| `次の相手のウェイクアップで未行動状態に戻らない` | 52 | 施放者对手（`oppSeat`）的下一次ウェイクアップ |
| `次の自分のウェイクアップで（、）未行動状態に戻らない` | 16 | 施放者本人（`ownSeat`）的下一次ウェイクアップ |
| `次のウェイクアップで未行動状態に戻らない` | 10 | 下一次任意ウェイクアップ（通常是该角色控制者的下一次开始阶段） |
| `次の（そのキャラの）持ち主のウェイクアップで未行動状態に戻らない` | 8 | 该角色所属座位的下一次ウェイクアップ |

**核心发现**：全部 86 张都可归约到同一数据结构，不需要按句式造四套生命周期。

---

## 2. 数据契约（复用现有 `card['fb']`，零新顶级字段）

在既有 `card['fb']` 条目 `{ f, d, ... }` 上扩展一种新的 `dur` 枚举值：

```json
{
  "f": "noWakeup",
  "d": "nextWakeup",
  "ws": "2",
  "turnNo": 3
}
```

| 字段 | 类型 | 含义 |
|---|---|---|
| `f` | `'noWakeup'` | 复用既有禁止标记枚举，**所有 `charHasForbid(..., 'noWakeup')` 读口零改造直接命中** |
| `d` | `'nextWakeup'` | 跨回合一次性生命周期（**不**被 `clearTurnGrFb` 在回合结束时清除！） |
| `ws` | `'1' \| '2' \| 'any'` | 监听哪一位玩家的下一次ウェイクアップ（`wakeupSeat`）：默认等于被标角色所在座位；若卡文为「次の相手/自分のウェイクアップ」则按施放时确定的具体座位写入 `'1'`/`'2'` |
| `turnNo` | `int` | 施加该标记时的 `turn.no`（仅用于防同回合极边角重入 & 审计溯源） |

---

## 3. 生命周期与 4 个重置入口的精确交互

### 3.1 规则本质
「次のウェイクアップで未行動状態に戻らない」锁的是**下一次ウェイクアップ步骤本身**（无论该角色在那个步骤里当时是 `r=1` 还是 `r=0`、无论玩家选了「全部重置」「部分重置」还是「不重置」），**步骤结束（离开 `start` 进入 `main`）时这条一次性锁定即消费消失**，绝不能无限延后到下下个回合。

### 3.2 四个入口的精确定义

| 入口 | 行为 | `nextWakeup` 处置 |
|---|---|---|
| **`wakeupAll`**（auto 全部重置） | 逐张唤醒己方 `r=1` 角色；命中 `charHasForbid(..., 'noWakeup')` 的角色**跳过不立回**（保持 `r=1`，日志写明跳过原因） | 全部遍历完、进入 `main` 前，清除双方场上 `ws === $seat \|\| ws === 'any'` 的 `d==='nextWakeup'` 条目 |
| **`wakeupSkip`**（auto 进入 `partial`） | 仅把 `pending.type` 改为 `'partial'`，仍在 `start` 阶段 | **不清除**（玩家正在逐张点 `wakeup`，锁定必须在 `partial` 期间持续生效！） |
| **`wakeup`**（单张唤醒） | 若 `charHasForbid(..., 'noWakeup')` 为真，拒绝唤醒（保持 `r=1`） | **不清除**（否则玩家在 `partial` 期间连点两次 `wakeup` 就能把第一次消费掉、第二次白嫖唤醒！） |
| **`wakeupDone`**（auto 结束 `partial` 或不重置直进 `main`） | 推进 `start → main`，清空 `pending` | 推进进入 `main` 时，清除双方场上 `ws === $seat \|\| ws === 'any'` 的 `d==='nextWakeup'` 条目 |

### 3.3 `manual` 模式兼容
- `manual` 模式没有 `turn.pending` / `wakeupAll` / `wakeupDone`，回合流转靠 `phaseNext`（`start → main`）与玩家手动 `wakeup`。
- 因此在 `phaseNext` 从 **`start → main`** 推进时（`$prevPhase === 'start' && $nextPhase === 'main'`），同样触发一次 `consumeNextWakeup($r, $tp)`：
  - 在 `start` 阶段内手动点 `wakeup` 会被 `charHasForbid(..., 'noWakeup')` 拦截；
  - 点 `phaseNext` 进入 `main` 后，该次ウェイクアップ阶段结束，条目自动消费清除。
- **双模式统一函数**：`consumeNextWakeup(array &$r, string $seat): int`，仅在「某座位的开始阶段结束进入主要阶段」的唯一时点调用（`wakeupAll` / `wakeupDone` / `manual` 的 `start→main` `phaseNext`）。

---

## 4. 边界、撤销与信息隐藏

1. **离场即失**：角色离开 `field`（进墓地 / 回手 / 除外 / 进牌库）时既有逻辑已 `unset($c['fb'])`，`nextWakeup` 自然随离场清空。
2. **回合结束不误清**：`clearTurnGrFb()` 只清 `d === 'turn'` 与对方回合结束时的 `d === 'oppTurn'`，**原样保留 `d === 'nextWakeup'`**。
3. **撤销（`undo`）**：`fb` 与 `turn` 同在房间快照 `hist` 内，`undo` 天然完整回滚，无需额外状态表。
4. **前端可视化（复用 T-057）**：只需在 `web/app.js` 的 `DUR_ZH` 映射里加 1 行 `nextWakeup: '至下次重置'`，`.badge-status` 与菜单状态提示即自动展示「ウェイクアップ不回未行动（至下次重置）」。
5. **不改 op 集**：`forbidEffect` 已有 `dur` 参数，仅将合法枚举从 `['turn','perm']` 扩到 `['turn','oppTurn','perm','nextWakeup']`（可选 `ws`），op 总数维持 **55** 不变。

---

## 5. 待 Master 下轮审批的 2 个拍板点

1. **Q-NW1 · 规则 997 名单交互**：被 `nextWakeup` 拦住未立回的角色，在 `wakeupAll` 之后本回合是否**计入**规则 997「已指定过」名单？
   - **A（推荐）**：不计入（因未执行唤醒，若玩家随后用其他卡效解除该标记或离场后再登场不受误伤；且在 `partial` 期间本身仍被 `nextWakeup` 挡住，不存在重复白嫖）。
   - **B**：计入 997 名单。
2. **Q-NW2 · 首批落地范围**：
   - **A（推荐）**：基础设施（`nextWakeup` 生命周期 + `consumeNextWakeup` + `e2e` 8 条生命周期测试）+ 首批 5~8 张纯静态/单目标代表卡（如 `EV-*` 冻住对手角色 1 体、`CH-*` 登场/起动冻住 1 体）。
   - **B**：先只落基础设施与 `forbidEffect` 手动入口，再按卡族分批扩白名单。
