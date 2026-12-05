# docs/23 · 原版卡组导入公共库 —— 计划与过程记录

> 状态：**已交付**（2026-12-04）。19 个原版卡组全部导入公共卡组库，owner = `flagalac`。
> 结论先行：**原版 Unity 客户端的本地存档里就有 19 套合法 60 张卡组**，直接导入，无需重建。

---

## 1. 目标

把「被本项模仿的原版 LYCEE Simulator（Unity 版）」本地卡组数据导入到本项目的公共卡组库，
让玩家在大厅能直接浏览/复制成熟的 60 张卡组。

---

## 2. 数据源定位（关键步骤）

| 排查项 | 结果 |
|---|---|
| 项目内 `data/carddb.json` | ❌ 只是卡牌字典（卡号→卡数据），不含卡组 |
| 项目内 `web/cards.json` | ❌ 卡池（9728 张），不含卡组 |
| `server/store_data/decks/` | ❌ 空（0 个卡组） |
| **`%LOCALAPPDATA%Low\riki Games\Lycee Simulator\savedata.json`** | ✅ **命中** |

原版开发商是 **riki Games**（与项目记忆一致）。Unity 的 `Application.persistentDataPath` 落在
`C:\Users\<user>\AppData\LocalLow\<Company>\<Product>\`，存档结构：

```jsonc
{
  "UserName": "Flagalac",
  "MasterVolume": 4,
  "Decks": [
    { "DeckName": "闪光(解禁赛制)",
      "CardAssetIDs": ["CH-2636", "CH-0860", ...],   // 恰好 60 条
      "Sleeve": "LyceeBack", "Playmat": "" }
  ]
}
```

附带发现：`D:\Lycee Simulator\` 是原版游戏安装目录（含 `Lycee Simulator_Data/`），
不是源码工程；卡组只存在 LocalLow 存档里，安装目录没有卡组文件。

---

## 3. 合规校验（导入前）

规则书依据（`rule/lycee_verture_rule_text_all.txt`）：
- `96-97`：一个卡组合计 **60 张**
- `100`：同编号卡 **≤4 张**
- `115`：Leader **≤1 张**（本批 19 组均无 Leader）

另加项目自身约束：卡号必须过 `validCardId()` 正则 `^[A-Za-z0-9]{1,4}-[0-9A-Za-z]{1,7}$`，
卡组名 ≤24 字（`normDeckName`）。

校验结果：**19/19 全部合规，0 不合格，0 缺卡**（所有卡号都存在于 `web/cards.json`）。

| 卡组名 | 张数 | 不同卡 | 卡组名 | 张数 | 不同卡 |
|---|---|---|---|---|---|
| 闪光(解禁赛制) | 60 | 26 | MT | 60 | 20 |
| combo | 60 | 19 | 多色花单 | 60 | 27 |
| 雪月控制 | 60 | 28 | NAV单 | 60 | 19 |
| 月宙 | 60 | 30 | 日宙 | 60 | 26 |
| 宙单 | 60 | 31 | 八月单 | 60 | 24 |
| 星单(樱花杯) | 60 | 18 | 日和子月 | 60 | 35 |
| AKB单 | 60 | 18 | 原野恋雪 | 60 | 29 |
| 雪日艾博娜 | 60 | 26 | GS leaf | 60 | 21 |
| LB轴VA单 | 60 | 19 | 黄昏雪月宙 | 60 | 22 |
| 我流VA单 | 60 | 21 | | | |

---

## 4. 实现

脚本：`tools/seed_decks_from_original.php`（D 域，零依赖，纯 CLI）

设计要点：
1. **走 `store()->createDeck()`**，不手写 JSON —— id/created_at/updated_at 由存储层生成，
   与线上行为完全一致；换 MySQL 后端时脚本自动跟着走。
2. **幂等**：按 `(owner_uid, name)` 查重，同名已存在则跳过，重复运行不会刷副本。
3. **先校验后写入**：不合格卡组打印原因并跳过，不静默写脏数据。
4. `--dry-run` 只校验不写库，`--user` 指定归属，`--src` 指定存档路径。

```bash
php tools/seed_decks_from_original.php --dry-run    # 预览
php tools/seed_decks_from_original.php              # 正式导入
```

---

## 5. 执行结果

```
归属账号：flagalac（U3VPBG8QADDRG）
+ 已导入 19 个（visibility = public），跳过 0，不合格 0
公开库现有：19 个卡组
```

接口验证：
- `act=deck&op=browse` → `ok=true`，19 条，每条约 `count=60 / visibility=public / owner=Flagalac`
- `act=deck&op=detail&id=DZV2UA829NKV9` → `name=闪光(解禁赛制) count=60 vis=public`，
  卡号序列与源存档逐条一致

---

## 6. 交付物

| 文件 | 变更 |
|---|---|
| `tools/seed_decks_from_original.php` | 新增（导入脚本，可重复运行） |
| `docs/23-deck-seed-from-original.md` | 新增（本文） |
| `server/store_data/decks/*.json` | 新增 19 个卡组记录（运行时数据） |

**未改动**：`server/*.php`（store 接口零改动）、`web/*`、其它 `tools/*.js`。

---

## 7. 后续可选

1. **卡套/桌布字段**：源存档带 `Sleeve`/`Playmat`，当前 `createDeck` 不存这两个字段
   （`updateDeck` 的 patch 白名单也只有 name/cards/visibility）。若要保留，
   需在 store 层扩字段 + 前端展示，属新需求。
2. **在 web 端一键「从原版导入」**：目前靠 CLI。若要给玩家用，需要 B 域做一个按钮 + 后端接口，
   但涉及读取服务端本地文件，安全边界要单独设计，**不建议客户端直连 LocalLow 路径**。
