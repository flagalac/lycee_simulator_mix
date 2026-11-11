# 01 · 项目总览与原版逆向结论

## 1. 项目定位

原版《Lycee Overture Simulator》是 2021 年 riki Games 出品的 Unity+Photon 联机卡牌桌面，已多年无人维护、官方服务器已停。本项目用现代 Web 技术栈复刻其全部能力，并在此基础上做**原版做不到的增强**（规则辅助、构筑分析、零安装）。
> 注：**中文卡名**原列于此，Master 2026-11-11 明确「不需要」→ 已取消。`web/zh.js` 覆盖机制作为已交付代码保留但不启用。

**设计原则（发挥主观能动性的边界）**：
1. 原版的手动自由度是特性不是缺陷 —— 不做强制规则裁判，做**可选的规则辅助层**
2. 数据完整性优先 —— 原版卡面只有图，我们让每张卡可搜索、可看文本、可分析
3. 零安装、链接即玩、弱网可用（轮询同步而非长连接）

## 2. 原版逆向结论（100% 侦查完毕）

### 2.1 技术栈
- Unity 2020.3.0f1 (Mono) + Photon PUN2 + Addressables
- AssetBundle 19456 个：卡数据 bundle（<8KB）+ 卡图 bundle（415×580 RGB24）
- 无混淆，类名清晰（`DeckVisual` `HandVisual` `JankenDialog` 等）

### 2.2 核心发现：原版没有规则引擎
`CardAsset` ScriptableObject 仅有 5 个字段：`cardType / cardName / isKiraCard / Attributes[] / EX`。
**没有 AP/DP/SP/费用/效果文本** —— 全部印在卡图上。它本质是「Lycee 专用手动虚拟桌面」。

### 2.3 原版功能清单（复刻基线）
| 类 | 功能 | 复刻状态 |
|---|---|---|
| MoveSceneManager | Photon 房间/同步 | ✅ 改为 HTTP 轮询 |
| TableVisual | 8 区域 × 2P 桌面 | ✅ |
| DeckLogic/DeckVisual | 卡组堆叠/洗牌 | ✅ |
| RightClickMenu | Shuffle/ScryTop/Bottom/ExileAll | ✅ |
| JankenDialog | 猜拳定先攻 | ✅ |
| DeckCreator | EX+6属性统计构筑器 | ✅ 已增强 |
| SearchSystem / SearchRoom | 搜索/密码房间 | ✅ |
| LogView | 全员日志 | ✅ |
| UserSettings | DeckContent 存档 | ✅ localStorage |

### 2.4 属性枚举的考证过程（方法论存档）
1. dnfile 读 Assembly-CSharp.dll TypeDef → `AttributeType { Star=0, Snow=1, Moon=2, Flower=3, Sky=4, Sun=5 }`
2. 官网爬虫数据 icon/alt 同现统计 → `cr_icon_01=雪 02=月 03=花 04=宙 05=日 06=無`
3. 卡号 join 两侧数据交叉验证 → **一致率 95%**（差异全部可归因于爬虫 HTML 畸形）
4. 最终裁定：属性以 Unity 为权威，爬虫仅在 Unity 缺失时兜底

> 教训：官网 HTML 的 alt 属性大量未闭合（`alt="雪<img src=...`），绝不可用字符串截取解析，
> 必须以 icon 文件名 + 双源交叉验证。多源数据冲突时，**程序化数据 > 爬取数据**。

## 3. 与原版的差异决策记录

| 决策 | 原版 | 本项目 | 理由 |
|---|---|---|---|
| 客户端 | Unity 桌面程序 | Web 单页 | 零安装、跨平台 |
| 联机 | Photon UDP | PHP+JSON 轮询 | 无状态服务、部署门槛≈0 |
| 卡数据 | 仅 5 字段 | 全量(AP/DP/SP/效果/画师/原作/QA) | 爬虫数据兜底可用 |
| 卡图 | 本地 bundle | CDN + 本地兜底 | 部署体积 917MB→0 |
| 存档 | 本地文件 | localStorage（同 schema） | 兼容旧习惯 |
