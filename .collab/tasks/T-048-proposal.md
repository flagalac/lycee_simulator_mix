# T-048 提案 · `selection.kind='slot'`（选列）最小契约草案

> 范围：**只读设计草案，未改任何业务代码**。
> 目标：在不破坏既有 `kind='card'` 交互的前提下，最小化扩展 `selection` + `selectTarget`，解锁以 `CH-0321 / CH-0321A`「局地地震」为代表的「列１つ」能力。

---

## 1. 卡池实测规模与代表卡

- 全库正则 `/列[１1]つ|好きな列|選んだ列/u` 命中 **53 张**（**CH 30 / EV 23**）。
- 代表试点卡（S2b-6c 目标）：
  - **`CH-0321` / `CH-0321A`「魔想 志津香」**：
    - 代偿：`[T][無]`
    - 限制：`相手ターン中に使用する。`（已有 `abilityOppTurnOnly()`，⑧）
    - 正文：`列１つのキャラ全てはターン終了時までバトル参加キャラに指定できない。`
    - 官方 QA：`[Q]` 对应对方攻击宣言指定攻击者所在列时如何处理？`[A]` **攻击宣言失败，战斗中断**。
- 其余样本：`CH-4918B`（列１つのエリア全て破棄）、`CH-4211K`（列１つのキャラ２体に AP+1）、`CH-4459`（列１つの味方キャラ全て未行動）、`EV-0429`（列１つのエリア破棄）、`EV-0064`（列１つの相手キャラ全て破棄）。

---

## 2. 现状盘点（锚点均已核对源码）

| 层 | 位置 | 现状 |
| :--- | :--- | :--- |
| 服务端校验 | `server/api.php:4030` `selectionPrecheck()` | 只校验 `$op['ids']`（整数实例 ID 数组，且 ∈ `candidates[].i`） |
| 服务端构造 | `server/api.php:4110` `abilityTargetSelection()` | 只构造单张场上角色 `candidates` |
| 服务端脱敏 | `server/api.php:2882` `sanitize()` | 回答者拿 `candidates` + `ctx.ability{name,n}`；对手/观战剥 `ctx`、`source` 与候选 `c` |
| 同列几何 | `server/api.php:1223` `sameColSlots($seat, $slot)` | **已存在**：给定任意座位 + 格位，返回跨座位同列 **4 格**（含自己） |
| 前端弹窗 | `web/app.js:1984` `maybeSelectionPrompt()` | 只渲染 `.peekcard` 卡列表，点击发 `{ op: 'selectTarget', ids: [i] }` |

---

## 3. 最小契约扩展（向后兼容 `kind='card'`）

### 3.1 `selection` 对象形态

**既有 `kind='card'`（缺省 `kind` 一律视作 `'card'`，零破坏）**：不变。

**新增 `kind='col'` vs `kind='slot'` 命名决定**：
- 为与 `docs/45 §4.5`、`docs/48` 一致，外层字段继续用 **`kind: 'slot'`**，并加 **`mode: 'col'`**（预留未来选单格 `mode: 'cell'` 时不改顶层名）：

```json
{
  "id": "sel_...",
  "kind": "slot",
  "mode": "col",
  "seat": "1",
  "count": 1,
  "prompt": "请选择要作用的一列（左 / 中 / 右）",
  "raw": "列１つのキャラ全てはターン終了時までバトル参加キャラに指定できない。",
  "expiresRev": 42,
  "candidates": [
    { "col": 0, "anchor": { "seat": "1", "slot": "G" }, "label": "左列", "count": 2 },
    { "col": 1, "anchor": { "seat": "1", "slot": "H" }, "label": "中列", "count": 1 },
    { "col": 2, "anchor": { "seat": "1", "slot": "I" }, "label": "右列", "count": 0 }
  ],
  "ctx": {
    "ability": { "name": "局地地震", "n": 0, "cid": "CH-0321", "i": 12 },
    "forbidSpec": { "flag": "noBattle", "dur": "turn", "who": "pickedCol" }
  }
}
```

**视角口径关键点**：
- `col` 统一按**回答者 `seat` 自身视角**编号（`0` = 左 `G/J`、`1` = 中 `H/K`、`2` = 右 `I/L`）。
- 每项带 `anchor: { seat, slot }`，服务端结算时**只用 `anchor` 喂给既有 `sameColSlots($anchor.seat, $anchor.slot)`**，**绝不另写第二套镜像公式**！
- `count` 只计该列 4 格内的**正面角色**数（盖伏角色不计入、不泄密）。
- **空列是否允许选？** 允许！官方规则里「列１つ」本身合法，选中 `count=0` 的列时结算写「该列无正面角色，本次无标记」——不替玩家过滤掉空列。

### 3.2 `selectTarget` op 负载

- `kind='card'`（不变）：`{ op: 'selectTarget', ids: [12] }`
- `kind='slot'`（新增）：`{ op: 'selectTarget', cols: [0] }`（若 `mode='col'`）
  - **严格互斥校验**：`kind==='slot'` 时只认 `cols`；同时传 `ids` 或缺少 `cols` 直接拒绝，绝不静默择一。
  - 校验项：存在 / `seat` 匹配 / 未过期 / `count($cols) === $count` / 每个值 ∈ `candidates[].col`（且为整数 0..2）/ 无重复。
  - 复用 `selectTarget` op，**不新增第 56 个 op**（保持 `docs/03` 契约收敛）。

### 3.3 `sanitize()` 隐私规则

- 回答者：拿到完整 `candidates`（含 `col` / `anchor` / `label` / `count`）+ 最小 `ctx.ability{name,n}`（与 S1 一致，剥 `forbidSpec` 等内部字段）。
- 对手 / 观战：剥 `ctx` 与 `source`；`candidates` 保留公开几何元数据 `{ col, label, count }`（不含盖伏信息；`anchor` 本身是公开格位坐标，不泄露卡号）。

### 3.4 战斗中断处理（对齐 `CH-0321` 官方 QA）

- 当 `CH-0321` 结算对 `pickedCol` 上的正面角色写入 `noBattle` 后，检查当前是否存在进行中的战斗（`battleOf($r) !== null`）：
  - 若攻击者 `$b['a']` **被本次 `noBattle` 标记**且 `$b['ph'] === 'defend'`（对手攻击宣言尚未确定防御者时响应），写日志「攻击角色已不能指定为战斗参加角色，攻击宣言失败，战斗中断」并置 `$r['battle'] = null`！
  - ⚠️ **不把战斗中断逻辑写进通用 `forbidApply()`**：仅在 `CH-0321` 结算钩子（或独立的 `battleAbortIfNoBattle()`）显式处理，且需单独写 e2e 正反例（攻击者在该列 → 中断；攻击者在其他列 → 不中断；`result` 阶段不强行篡改）。

### 3.5 前端最小改动（B 域 `web/app.js`）

- 在 `maybeSelectionPrompt()` 分支判断 `sel.kind === 'slot' && sel.mode === 'col'`：
  - 复用同一个 `modal()` 与 `shownSelIds` 去重机制；
  - 渲染 3 个清晰按钮：**「左列（N 名正面角色）」「中列（N）」「右列（N）」**；
  - 点击发 `{ op: 'selectTarget', cols: [cd.col] }`；
  - 取消 / Esc / 点遮罩行为与 `kind='card'` 一致（不发 op，摘除 `shownSelIds` 允许重弹）。
- 可选增强（非 MVP 必须）：hover 某列按钮时高亮棋盘对应 4 格。

---

## 4. T-049 实施切片与验收矩阵（待 Master 批准草案后开工）

1. **切片 1（A 域 `server/api.php`）**：
   - `abilityForbidSpec()` 扩 `CH-0321` / `CH-0321A`（`n=0`, `flag='noBattle'`, `dur='turn'`, `who='pickedCol'`, `timing='oppTurn'`, `selection='col'`）。
   - `selectionPrecheck()` 兼容 `kind='slot'` + `cols`。
   - `sanitize()` 兼容 `slot` 候选。
   - `case 'selectTarget'` 分发 `forbidSpec` + `sameColSlots()` + `forbidApply()`。
   - （单独小步）对齐 `CH-0321` QA 的「攻击宣言响应时中断战斗」。
2. **切片 2（B 域 `web/app.js`）**：`maybeSelectionPrompt()` 支持 `kind='slot'` 三列按钮。
3. **切片 3（D 域测试）**：
   - `e2e` 新增 `GM-01 ~ GM-08`：自己回合被拒（⑧）/ 对方回合宣言挂 `selection` / 选列给同列 4 格正面角色上 `noBattle`（盖伏与他列不标记）/ 选空列正常结算 / 非回答者与非法 `cols` 与同时带 `ids` 被拒 / 对应攻击宣言时选攻击列 → 战斗中断 / 选他列 → 不中断 / `turnPass` 清理。
   - `ui_flow` 新增 `SL-01`：弹窗渲染左/中/右三列按钮、点击发出 `{ op: 'selectTarget', cols: [...] }`。

## 5. 明确不做

- 本契约不覆盖 `mode='cell'`（单格选择）、`count > 1` 多列选择、以及 `EV` 卡选列（需 `effects.php` 另接通道）。
- 不扫描卡文泛化其他 51 张选列卡，仍坚持「一卡一白名单」。
- 不改既有 `contSelectTargets()` 与 `sameColSlots()` 本体。
