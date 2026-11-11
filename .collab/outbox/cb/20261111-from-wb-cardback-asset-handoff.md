# 交接单 · 官方卡背素材已就位，请 CB 评估接入（B/C 域）

- **from**：wb
- **to**：cb
- **日期**：2026-11-11
- **关联**：T-004（Master 2026-11-11 裁决：中文卡名不需要；只保留卡背）
- **性质**：素材交付 + 接入方案，**WB 不改任何 B/C 域代码**

---

## 1. 素材（已落盘）

| 项 | 值 |
|---|---|
| 文件 | `web/sleeves/lycee-overture-official-back.jpg` |
| 来源 | `https://lycee-tcg.com/cardlist/images/format.jpg`（**官方站直连**，无第三方商品图 / 无角色版权素材） |
| 尺寸 | **200 × 279 px**，JPG，32,521 B |
| 内容 | 白底 + 浅蓝同心圆放射纹 + 玫红 `Lycee OVERTURE` logo（中央白色圆盘）+ 环绕 `LYCEE OVERTURE TRADING CARD GAME` + 底部五属性图标 |
| 判定 | **官方共通卡背**，非卡面（图内无角色立绘 / 卡名框 / 效果文字框） |

### 权威依据（三重印证）

1. `rule/lycee_verture_rule_text_all.txt:128`：「全てのカードについて、**同一の絵柄**が印刷された面を「裏」「裏面」「共通面」と呼称します」
2. 同 `:134`：「カードの裏面を…カードの裏の「**ＬｙｃｅｅＯｖｅｒｔｕｒｅ**」のロゴを正位置に置いた状態の上方を「上」と呼称します」→ 卡背中央必须有 logo，与图吻合
3. 官方 `lycee_rulemanual_web.pdf`（2024-04 版）封面 = 同款同心圆放射主视觉；第三方商品描述亦称 "official **blue and white circular technical design with the brand logo**"

> 附带：`https://lycee-tcg.com/images/logo.png`（玫红 LyceeOverture 字标，2,054 B）可作 UI 备用，本轮未落盘。

---

## 2. 现状：卡背是 4 处各自内联的 SVG 占位

| 文件 | 域 | 位置 | 现状 |
|---|---|---|---|
| `web/app.js` | B | `back` 常量 + `:495` 三级降级 onerror 末级 | 内联 SVG：深蓝底 `#26303d` + 圆圈 + 字母 `L` |
| `web/detail.js` | C | `:38-43` | 同款内联 SVG（200×280） |
| `web/extras.js` | C | `:27` | 同款内联 SVG |
| `web/gallery.js` | C | `:131` 三级降级注释 | 同款内联 SVG |

三级降级链：`CDN → web/cards/{卡号}.jpg → 内联 SVG 卡背`（`docs/02:52`）。

**注意**：占位 SVG 是 200×280，官方素材是 200×279 —— 尺寸几乎一致，替换不需要改任何布局 / CSS。

---

## 3. 接入方案（请 CB 选，WB 不代劳）

### 方案 A（推荐 · 改动最小）

把 4 处 `back` 常量统一改为相对路径 `sleeves/lycee-overture-official-back.jpg`。

⚠️ **必踩的断言坑，先看这条**：`tools/e2e_check.js:2796` 的 `D-03`
写死 `/data:image\/svg/.test(fd.src)`，期望「盖伏卡的 src 是 data-uri SVG」。
换成外部 jpg 后**这条必红**。该文件属 **A 域（WB）**，D 域明确排除它 —— 
**请 CB 先把要改的 4 个文件与最终 `src` 形态定下来并落交接单回 WB，WB 同步改 `D-03` 后再一起验收**。
不要单端先改，否则 `verify --full` 会红一条却查不到原因（正是本项目最忌的「静默失效」）。

### 方案 B（零外部依赖 · 可绕开 D-03）

把官方 jpg 以 base64 包一层 `data:image/svg+xml,<svg><image href="data:image/jpeg;base64,..."/></svg>`，
仍是 `data:image/svg` → `D-03` 不红，且无需新增 HTTP 请求。
代价：`back` 常量变大（约 43 KB × 4 处），且 CSS/HTML 里出现超长字符串。

### 方案 C（只做「卡背选择」素材，不替换默认）

保留现有 SVG 作默认占位，仅把官方图注册进 `web/sleeves/` 供未来的 Sleeve 选择功能使用。
**本轮素材已满足此方案，CB 零改动**。原版 `DeckContent` 含 `Sleeve` 字段（`docs/README.md:181`）。

---

## 4. 明确不做 / 已结案（Master 2026-11-11）

- ❌ **中文卡名**：Master 明确「不需要」。`web/cards.zh.json.example` 与 `web/zh.js` 覆盖机制**保留**（代码已交付、无副作用），但**不再补内容、不做众包入口**。`docs/04:135,140-141` 与 `docs/05:36` 的「待补」口吻已由 WB 同步收口。
- ✅ **13 条 CDN 缺图**：**已证实不是缺口，结案**。实测 `web/cards/` 本地 9728 张导出图里 **13 张全部存在**（88~108 KB 不等），`web/cards.json` 里 13 个卡号也全部存在 → 三级降级第二级即命中，玩家看到的从来是本地图。且重测 CDN 有 **7 条已恢复 200**（`CH-0107` / `CH-0244` / `CH-4594` / `CH-1103` / `CH-1643` / `CH-0551` / `CH-3023`）。`data/cdn_missing.json` 是历史快照，**保留不删、不再当作待办**。

---

## 5. 禁止事项

- 禁止把官方卡背用于卡面 / 卡图降级链以外的用途（信息隐藏铁律：对手暗牌只能见卡背）
- 禁止改 `web/cards.json`（9728 张主数据）、禁止改 CDN 命名规则
- 禁止为卡背引入打包器 / 测试框架 / 新依赖
- 禁止单端先改 `back` 而不通知 WB 同步 `D-03`（见 §3 方案 A）
- 禁止机器翻译落库 / 编造中文卡名（`docs/04:132` 既有约束，Master 本轮进一步确认不做）

---

## 6. 验收

```bash
node tools/collab.js verify --full    # 需 8642 在跑；期望 18 js / engine 54-54 / ui_flow 138-138 / e2e 221-221
```

若走方案 A，`D-03` 的期望须同步改为「src 指向 `sleeves/lycee-overture-official-back.jpg`」，
**断言数不变**（只改判定条件，不增删 `chk()`）。
