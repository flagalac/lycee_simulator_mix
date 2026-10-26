# Lycee Simulator 复刻计划

> ⚠️ **本文件是 v0.1 时代的历史规划，已被 `docs/` 体系取代，勿作为当前进度依据。**
> 当前权威进度见 [`docs/README.md`](docs/README.md) 模块进度速览 与 [`docs/04-modules.md`](docs/04-modules.md) 分工总表（M1-M7）。
> 本文件保留的是**原版逆向侦查结论**（技术栈/数据结构/运作逻辑），这部分仍然有效且有参考价值；
> 但下方的里程碑 checkbox 与「卡图导出进行中」等状态描述**已全部过时**（数据与卡图早已通过 CDN 管线交付）。

> 基于 `D:\Lycee Simulator`（riki Games, 2021, Unity 2020.3.0f1 + Photon PUN2）的完整逆向侦查结论制定。
> 侦查产出：`data/carddb.json`（9728 卡全量数据，0 错误）、`tools/types_dump.txt`（全部类型/字段/方法清单）、`tools/`（提取脚本）。

═══════════════════════════════════════════

## 一、原版运作逻辑（逆向结论）

### 1.1 技术栈
| 层 | 技术 |
|---|---|
| 引擎 | Unity 2020.3.0f1（Mono 后端，非 IL2CPP） |
| 联机 | Photon PUN2 + Photon Chat + PUN2-Simple（帧同步插值） |
| 资源 | Addressables 1.16.16，StreamingAssets 内 19456 个 bundle |
| UI | uGUI + TextMeshPro + DOTween |

### 1.2 数据模型（已 100% 还原）
```
CardAsset (ScriptableObject, 每卡一个 bundle)
├─ cardType    : CardType    {Character=0, Event=1, Area=2, Item=3}
├─ cardName    : string      (日文原名)
├─ isKiraCard  : bool        (闪卡, 1943 张)
├─ Attributes  : int[]       (属性: Star=0, Snow=1, Moon=2, Flower=3, Sky=4, Sun=5)
└─ EX          : int         (0:141 / 1:2052 / 2:7503 / 3:32)

卡号编码: {类型前缀}-{编号}[{闪卡标记}]
  CH-xxxx  8368 张   EV-xxxx  871 张   IT-xxxx  298 张   AR-xxxx  191 张
```
⚠️ **注意：卡面数值（AP/DP/能力文本）不存在于任何数据结构中** —— 全部印在卡图（415×580 jpg）上。

### 1.3 核心结论：原版没有规则引擎
从全部 80+ 个类型的字段与方法清单看，**不存在**回合制/战斗计算/能力解析逻辑。
它是一个 **纯手动 TCG 虚拟桌面**（类似 Tabletop Simulator 的 Lycee 专用版）：
- 玩家自己读卡图上的数值
- 所有区域操作（抽/弃/洗/检索/除外）都是手动按钮或拖拽
- 唯一的"规则辅助"：构筑器里的 **EX 值分布 + 6 属性分布统计**（只统计显示，不硬校验）

### 1.4 功能架构（从类型系统还原）
```
[构筑阶段]                         [对局阶段]
DeckCreator ─┬─ 浏览全部 9728 卡   MoveSceneManager ── 建房/加入/房间列表
             ├─ 搜索过滤            RoomWindow ─────── 用户名 + 房间密码
             │   (类型/属性/文本)    JankenDialog ───── 猜拳决定先攻(Gu/Choki/Pa)
             ├─ EX/属性分布统计     TableVisual ────── 8 区域 × 2P + 桌布
             ├─ 卡背选择(9种)       DeckVisual ─────── 抽牌/弃牌/回牌/洗牌/列表
             └─ 桌布 URL 自定义     TrashVisual ────── +全部除外(ExileAll)
                                    ExileVisual ────── 除外区
UserSettings ── 本地存档            HandVisual ─────── 手牌 + しゃかぱち(扇形展开)
└─ SaveData                        RightClickMenu ─── 堆叠菜单:洗牌/顶/底检索/除外
   ├─ UserName                     CardVisual ─────── 翻面(_RotateCardY)
   ├─ MasterVolume                 │                   横置(_RotateCardZ)
   └─ Decks[]: DeckContent         SelectObjectSystem─ 框选多卡
      ├─ DeckName                  Draggable ──────── 拖拽位置同步
      ├─ CardAssetIDs[]            MouseCursorObject ─多人可见光标
      ├─ Sleeve                    LogView ────────── 全员可见日志
      └─ Playmat                   SettingsButton ─── 复制房名/离房/重新开局
```

### 1.5 联机模型
- Photon 房间制：1-2 玩家 + 观战者
- 同步内容：区域内容增删（RPC）、卡位置/旋转（Draggable._SyncMove）、光标颜色、日志、猜拳结果、铭牌
- 断线重连由 PUN 处理；重新开局 = RequestRebattle

═══════════════════════════════════════════

## 二、复刻方案

### 方案对比
| | A. Web 单页 (推荐) | B. Godot | C. Unity 重制 |
|---|---|---|---|
| 分发 | 零安装/链接即玩 | 需打包 exe | 需打包 exe |
| 工作量 | 中 | 中高 | 高 |
| 联机 | WebSocket/WebRTC | 自写 | Photon 同款 |
| 卡图 6.1GB | 按需加载/缩略图 | 打包内嵌 | 复用 bundle |
| 跨平台 | ✅ 任何设备 | 需各端构建 | 需各端构建 |
| 后续魔改/汉化 | ✅ 最容易 | 中 | 中 |

**推荐 A**：原版本身就是"手动桌面"，没有 3D/物理需求，DOM/Canvas 完全够用，且最利于后续汉化与 AI 辅助（这正是 `lycee_simulator_mix` 的延展空间）。

### 技术选型（已确认：2026-10-24 Master 拍板）
- **前端**：Web 单页（原生 ES Modules，无构建链），DOM 拖拽渲染卡桌
- **后端**：**PHP**（本机 WAMP PHP 7.4.9 / 部署目标 CentOS）
  - `api.php`：房间 CRUD + 状态拉取/操作提交（JSON 文件存储，无数据库依赖）
  - 联机同步采用**轮询增量**（rev 版本号），任何 PHP 主机可跑、无常驻进程要求；后续可选升级 Workerman WebSocket
- **数据**：
  - `web/cards.json` = 9728 卡精简索引（718KB，已生成）
  - 卡图管线：全量导出 → `web/cards/{卡号}.jpg`（质量 88，进行中）

═══════════════════════════════════════════

## 三、里程碑

### M0 资产管线（一次性）
- [ ] catalog.json key→bundle 完整映射器（已具备解码能力，补齐索引导出）
- [ ] 9728 张卡图批量导出 → `web/cards/{卡号}.jpg` + 尺寸优化的 `thumbs/`
- [ ] 9 种卡背导出
- [ ] cards.json 最终格式冻结

### M1 单人桌面（核心玩法验证）
- [ ] 卡桌布局：8 区域 × 2P（Deck/Hand/Trash/Exile/Side/SlotZone/Playmat/场上自由区）
- [ ] 构筑器：浏览/搜索（类型 4 选 + 属性 6 选 + 文本）/ EX·属性统计条 / 保存卡组
- [ ] 区域操作：抽牌/弃牌/回收/洗牌/查看列表/顶·底检索(Scry)/全部除外
- [ ] 卡片操作：拖拽/翻面/横置/多选框选/预览大图
- [ ] 自由文本标记（对应原版 TextElement，用于手动记伤害/状态）

### M2 联机对战
- [ ] WebSocket 房间服务（建房/密码/房间列表/观战）
- [ ] 状态同步协议（区域增删 + 卡位置 + 日志）
- [ ] 猜拳先攻 + 重新开局 + 离房处理
- [ ] 多人光标

### M3 打磨
- [ ] 本地存档迁移（用户名/音量/卡组，兼容旧格式字段）
- [ ] 桌布 URL、卡背选择、音效
- [ ] （可选）卡图按需加载服务 + 缩略图切换

### 验收标准
两人各开一个浏览器窗口，用同一副卡组完成：建房加入 → 猜拳 → 抽牌铺场 → 手动战斗操作 → 全程日志同步 —— 与原版体验对齐。

═══════════════════════════════════════════

## 四、风险与对策
| 风险 | 对策 |
|---|---|
| 卡图 6.1GB 体积 | jpg 导出后约 800MB；缩略图 ~400MB；或运行时直读原目录 |
| 卡图/卡名版权归 Silver Blitz 等 | 仅本地个人使用，不公开分发资源包 |
| WebSocket 服务需要常驻 | 单人模式完全离线可用；联机可后置，也可用免费 WebRTC(PeerJS) 免服务器 |
| 原版存档格式未知细节 | 兼容字段已还原（DeckName/CardAssetIDs/Sleeve/Playmat），实现时以实际文件校准 |
| 属性图标视觉映射 | 已知枚举值，UI 用色块+日文原名（星/雪/月/花/宙/日），后续可从卡图裁剪真实图标 |

## 五、需要确认的决策点
1. **技术栈**：按推荐走 Web（A）？还是你想要 Godot/Unity？
2. **卡图策略**：全量导出（占盘 ~800MB）/ 仅缩略图 / 运行时直读 D 盘原目录（零拷贝，但换机器就没图）？
3. **联机优先级**：先做单人桌面（M1）验证手感，联机（M2）后置？
