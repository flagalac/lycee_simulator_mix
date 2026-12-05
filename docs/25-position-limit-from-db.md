# docs/25 · 站位限制：从本地采集库提取并接入 AI（2026-12-05）

> 前情：`docs/24` §6 把「登場制限」列为已知缺口，并判断「卡图是唯一来源」。
> **该判断已撤回**：Master 提示本地原始采集库里有数据，实测 `D:\SpiderResult.db3` 确实存了官方页面原始的 6 点 HTML。
> 任务卡：`T-015`（ETL + AI，D 域）· `T-016`（文档，E 域）。

---

## 1. 结论先行

| 项 | 结果 |
|---|---|
| 数据源 | `D:\SpiderResult.db3` → `Content` 表 → `位置HTML` 列 |
| 提取规则 | `cr_icon_j_NNb.gif` = **红点（可登场）**；`cr_icon_j_N.gif` = 白点（不可） |
| 输出 | `data/card_poslimit.json`（9,827 条） |
| Golden | 6/6 通过 |
| 覆盖率 | `web/cards.json` 9,728 张 → 9,727 张有站位表；唯一缺 `CH-5613B`（DB 无此卡） |
| AI 接入 | `tools/ai_opponent.js` 出角色时只选红点对应空位；无记录时退回旧 AF 优先逻辑 |
| 双 AI 验收 | 八月单 + 纯 DF-only 卡组，双方站位均 OK |

---

## 2. 取证与口径修正

### 2.1 数据库结构

`Content` 表 18 列，关键列：

```
编号 TEXT          例 CH-5208K
卡名 TEXT
位置HTML TEXT      官方卡详情页面的 2×3 点阵 HTML
```

样例（`CH-5208K`）：

```html
<table>
  <tr>
    <td><img src="images/cr_icon_j_01b.gif" /></td>
    <td><img src="images/cr_icon_j_02b.gif" /></td>
    <td><img src="images/cr_icon_j_03b.gif" /></td>
  </tr>
  <tr>
    <td><img src="images/cr_icon_j_04.gif" /></td>
    <td><img src="images/cr_icon_j_05b.gif" /></td>
    <td><img src="images/cr_icon_j_06.gif" /></td>
  </tr>
</table>
```

### 2.2 关键修正：`b` = 红点，不是白点

第一轮 ETL 用正则 `cr_icon_j_(\d+)` 只抓「无 b」的图标，误把 **白点当红点**。
`web/cards/CH-5208K.jpg` 放大后可见实际上排 3 红、下排中 1 红：

```
RRR
wRw
```

而 DB 里上排全是 `01b/02b/03b`，下排中是 `05b`。
故正确口径是：

- `cr_icon_j_NNb.gif` → **R**（红点 / 可登场）
- `cr_icon_j_N.gif` → **w**（白点 / 不可登场）

这一步修正后，`docs/24` 里已实证的样本全部复现。

### 2.3 图标 → 格位映射

与 `web/engine/geom.js` 的 `SLOT_POS` 同源（`col 0..2 = 左中右`，`row 0=AF / 1=DF`）：

| 图标序号 | 格位 | 行 |
|---|---|---|
| 01 | G | AF 左 |
| 02 | H | AF 中 |
| 03 | I | AF 右 |
| 04 | J | DF 左 |
| 05 | K | DF 中 |
| 06 | L | DF 右 |

输出串固定 `AF三格/DF三格`，如 `RRR/wRw` → 可登场 `G,H,I,K`。

### 2.4 Golden 校验

| 卡号 | DB 提取 | 与 docs/24 实证一致 |
|---|---|---|
| CH-5208K | `RRR/wRw` | ✅ |
| CH-5207A | `RRR/wRw` | ✅ |
| CH-3921 | `www/RRR` | ✅（DF 专用） |
| CH-3229 | `RwR/RwR` | ✅ |
| CH-3228 | `RRR/wRw` | ✅ |
| CH-4626 | `RRR/RwR` | ✅ |

---

## 3. ETL 实现

`tools/etl_poslimit.py` 从图像方案改为 **SQLite 直读**（只用 Python 标准库，不再依赖 Pillow）：

```python
ICON_RE = re.compile(r'cr_icon_j_(\d{2})(b?)\.gif', re.I)

def parse_pos(html):
    cells = [None] * 6
    for num, red in ICON_RE.findall(html or ""):
        i = int(num) - 1
        if 0 <= i < 6:
            cells[i] = "R" if red else "w"
    if any(c is None for c in cells):
        return None
    return "".join(cells[:3]) + "/" + "".join(cells[3:])
```

运行输出（2026-12-05 实测）：

```
DB 行 10289 · 解析 9827 · 跳过 3
Golden: OK
覆盖率 9727/9728（缺 1）样例=['CH-5613B']
分布 Top: www/www 1467 · RRR/wRw 1123 · RRR/RRR 1020 · ...
已写入 data/card_poslimit.json
```

`--verify` 只校验 Golden + 已落盘文件是否与 DB 一致，不重写文件。

---

## 4. AI 接入

`tools/ai_opponent.js` 改动：

1. 启动即加载 `data/card_poslimit.json`（与 `cards.json` 一样只读一次）。
2. 新增 `allowedSlots(cid)`：把 `"RRR/wRw"` 解成 `['G','H','I','K']`；无记录返回 `null`。
3. 新增 `freeAllowedCharSlot(field, cid)`：只在该卡允许的格位里找空位，**AF 优先**；
   无记录时退回旧的 `freeCharSlot(field, AF)`。
4. `planMoves()` 角色分支由「先定一个 AF 格、再试所有卡」改为「逐卡判站位 + 逐卡付费」：

```js
for (const pick of cands) {
  const slot = freeAllowedCharSlot(field, pick.c);
  if (!slot) continue;                 // 允许格全满 → 不出，更不塞 AF
  const ops = tryPlayAt(hand, [pick], slot, note);
  if (ops) return ops;
}
```

5. 新增 `auditPosLimit(state, seat)`，`--selftest` 收尾核对双方场上角色是否都合法。

**边界**：站位表缺失（如 `CH-5613B`）时退回旧行为，不臆测规则。

---

## 5. 双 AI 房间验收

服务：`http://127.0.0.1:8642`，两个座位由同一进程驱动。

### 5.1 公共卡组「八月单」

```
node tools/ai_opponent.js --selftest 4 --deck-name "八月单"
```

结果：

```
房间 9KR6 · 双方各装 60 张
最终 回合=5 TP=P1
场上卡数 P1=4 P2=7
站位限制 P1=OK P2=OK
✅ 对局跑通（回合推进 + 双方出牌 + 站位合法）
```

日志示例（cost 与站位同时生效）：

```
[AI] CH-5207A cost=[] → 免费
[AI] move:G#65    （RRR/wRw，AF 左可）
[AI] move:J#77    （DF 左可）
```

### 5.2 纯 DF-only 压力用例

```
node tools/ai_opponent.js --selftest 3 --deck "CH-3921,CH-3921,...(×20)"
```

结果：

```
最终 回合=4 TP=P2
场上卡数 P1=3 P2=3
站位限制 P1=OK P2=OK
✅ 对局跑通
```

双方各出 3 张 `CH-3921`，全部落在 `J/K/L`（DF），**零张落 AF**。
同时支付日志显示每次弃 2 张 Moon 牌，cost 逻辑未被站位改动破坏。

---

## 6. 验收命令

```bash
python tools/etl_poslimit.py --verify
node --check tools/ai_opponent.js
node tools/ai_opponent.js --selftest 4 --deck-name "八月单"
node tools/ai_opponent.js --selftest 3 --deck "CH-3921,..."   # DF-only 压力
node tools/collab.js verify --full
```

---

## 7. 遗留

- `CH-5613B` 不在 `SpiderResult.db3`，AI 对这张退回旧 fallback；其余 9,727 张全覆盖。
- `tools/etl_poslimit.py` 依赖本机 `D:\SpiderResult.db3`；可用 `LYCEE_SPIDER_DB` 或 `--db` 指定其他路径。
- 官方页面记法不统一的结论（`docs/19`/契约 v4）**不受影响**：本表只描述「哪几格可登场」，不解释卡面文字里的 `○/●`。
