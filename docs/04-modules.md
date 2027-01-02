# 04 · 模块规格与 Agent 分工表

> 每个模块独立可交接：写明输入/输出/验收。领取模块的 agent 只需读
> README（硬事实）+ 本文件对应小节 + 06-conventions。

## 分工总表

> 状态图例：✅ 已完成（含验收） ｜ 🔨 开发中（部分交付, 有明确剩余项） ｜ ⬜ 未开工
> 版本对应：v0.1 基础原型 / v0.2 数据合并+bug 修复 / v0.3 多 agent 协作轮（6 新 op + 构筑增强） /
> v0.4 第二轮多 agent（M2 前端 UI + M3/M4/M5 交付, 123 条端到端验收全绿） /
> **v0.5 集成测试轮（新增点击级 UI 验收 58 条, 修复「点了没反应」类缺陷 3 个 + 建房密码链路 2 个）** / **v0.6 M7 收口 + 公开徽标落地（双开发代理并行 + 独立验收 + 测试验收, 181 条验收全绿）** / **v0.7 安全审计轮（双模型交叉审计 → P0 越权修复 + 测试盲区封堵, e2e 123→132）** / **v0.8 主流程重构（act=leave 座位释放 + 观战门禁前置 + 大厅 Tab 对局优先 + 详情层去模态 / Q&A 折叠, e2e 132→142, UI 58→64）**
>
> **后续版本（本文不维护基线数字 / op 总数：数字唯一真源 = `AGENTS.md §3`，op 列表 = `docs/03-architecture.md`）**：
> v0.9 官方 6 格位 + 格内三层 + 独立横置区 / v1.0 点对称布局 + P0 静态目录封堵 /
> v1.1 存储型 XSS 封堵 / v1.2 横置区通用化 + 同オーダー/隣接/同列判定 /
> v1.3 回合阶段流程 + `[T]` 支付 / v1.4 抽牌控件去重 / v1.5 房间 GC 改直接删除 / v1.6 `[T]` 原地横置 /
> **v2.0 用户系统 + 服务端卡组库** / **v2.1 MysqlStore + 建表回填脚本 + 双后端等价验收** /
> v2.2 桌面密度收敛 / v2.3 官方列式布局 / v2.4 宣言区 / v2.5 顶栏信息架构 +
> **v3.0 规则引擎（四模块纯函数 + 按卡解释）** / v3.0.1 页面文案去规则行号 /
> v3.1 测试可移植化 + 窄屏规则条 / **v3.2 位置记法结构化解析 + 按卡解释可见化**
>
> ℹ️ 上面各轮的断言数（58 / 123 / 132 / 142 / 181…）都是**当时的验收快照**，非当前基线。

| 模块 | 内容 | 依赖 | 优先级 | 状态 | 已交付 | 剩余项 |
|---|---|---|---|---|---|---|
| M1 | 构筑器增强 | cards.json | P0 | ✅ v0.3 完成 | 搜索/分页/过滤/高级语法/统计/cost 曲线/导入导出/变体折叠/近似搜索/**右键「删此卡全部」(extras.js)** | 无 |
| M2 | 对战桌面完善 | api.php ops | P0 | ✅ v0.4 完成（v0.5 补点击回执, v0.6 补公开徽标, v0.8 补观战门禁+离开房间） | **全部 op**（清单见 `docs/03-architecture.md`，现 56 个）curl 实测 + 前端 UI 全接入（右键菜单 stack/marker/reveal/undo、顶栏 roll/coin、marker/stack 渲染、横置 ⟳ 徽标、手牌扇形-重叠切换）+ v0.5 toast 操作回执 + **v0.6 公开徽标 👁(服务端 revealedIds 回传 + extras.js 渲染)** + **v0.8 `act=leave` 座位释放（HTTP 接口，非 op）+ `applySeatGating()` 观战门禁进桌即禁用 8 个玩家专属按钮 + 顶栏「观战中」徽章** + v1.2 判定 + v1.3 回合流程 + v1.6 `[T]` 原地横置 + v2.3 列式布局 + v2.4 宣言区 + v2.5 顶栏 IA + v3.0 规则引擎 | 无 |
| M3 | 卡牌详情视图 | cards.json | P1 | ✅ v0.4 完成（v0.8 交互重构） | detail.js 点击常驻大图面板（四类卡排版、`[雪]` 占位替换官方图标、盖伏卡只显卡背）+ hover tip（列表行/卡组 tile）+ **v0.8 非模态浮层（零尺寸容器 + pointer-events 分层，不再遮挡下方按钮）/ 按锚点定位 / mouseleave 自动关闭 / Q&A 折叠（默认收起, hover tip 移除 Q&A）** + 桌面卡 hover 接入（v0.6 extras.js）+ 默认卡背 `web/cardback.webp`（四模块统一） | 无 |
| M4 | 中文卡名/界面 | 外部翻译数据 | P1 | ✅ v0.4 完成 | 属性名中文化、界面文案全中文、zh.js 覆盖机制（列表行/hover/详情三处中文化, 文件缺失静默） | 无 —— 中文卡名内容 Master 2026-11-11 取消，机制保留不启用；卡背素材已接入（`web/cardback.webp`，旧素材 `web/sleeves/lycee-overture-official-back.jpg` 保留） |
| M5 | 规则辅助层 | M1+M2 | P2 | ✅ v0.4 完成（v3.0 规则引擎） | 费用角标/battle 浮窗/回合指示/牌堆预警/一键整理/总开关, 全部非阻断可关 + **v3.0 规则引擎（`web/engine/{geom,effects,snapshot,validate}.js` 四模块纯函数 + `rules.js` 按卡解释；只读解释器，不自动结算）** + v3.2 位置记法结构化解析 | 无（费用判定已按 EX 最大流落地，见 `docs/46 §1.5`；剩余候选见 `docs/50 §2`（T-068/T-069/T-070）） |
| M6 | 部署上线 | — | P1 | ✅ 已上线（2027-01-02） | 生产环境：AWS EC2 + 宝塔 Docker（lnmp / PHP 7.4）+ nginx 白名单 + Let's Encrypt HTTPS；公网入口 https://lycee.moetcg.club/ | 运维维护（证书续期 / 容器内更新 / 线上数据备份） |
| M7 | 房间持久化/断线重连 | api.php | P2 | ✅ 完成 | **6h 无活动直接删除**（v1.5 起，不再归档；api.php 节流 GC + `tools/clean_rooms.php`）+ **会话持久化/断线重连 + 观战只读链接 + 连接中断可见化 + rev=0 全量一致性** | 无 |

---

## M1 · 构筑器（web/app.js, initBuilder/searchCards/deckChanged）

**已完成**：双栏搜索+分页(60/页)、类型/属性/EX 过滤、高级搜索语法、
EX+属性分布统计、超4张警告、localStorage 卡组管理、左右栏同步渲染。

**高级搜索语法**（searchCards 已实现, 需补 UI 提示）：
```
ap>=4 dp:3 sp:2 ex:2 cost:月      数值/cost 过滤
宙 桜                              任意关键词命中 卡号/卡名/效果/画师/原作
```

**待办**：
- [x] 搜索框 placeholder 写明高级语法
- [x] 卡组列表右键「删除此卡全部」(v0.6 extras.js)
- [x] cost 曲线图（1-6+ 费用分布柱状, 纯 CSS bar）— v0.3 已实现
- [x] 导出/导入文本格式 `CH-0003x3` — v0.3 已实现（errors/notes 分离, 有合法卡即导入）
- [x] 主卡(非变体)优先显示开关 — v0.3 已实现（默认折叠, 行内 ▾ 展开, 点行仍加卡）
- [x] 近似卡名搜索（编辑距离≤2 + 长度差/首字符预筛 + 200 上限）— v0.3 已实现

**验收**：9728 卡任意过滤 <50ms（模糊最坏 13ms）；装 50 张卡组不卡顿；刷新页面卡组不丢。

## M2 · 对战桌面（web/app.js table 部分 + server/api.php）

**已完成（v0.1）**：建房/密码/加入/观战、猜拳、6 区×2P、拖拽、翻面/横置、抽/洗/弃、
看顶/底(私密)、墓地清空=除外、文本标记、日志、rev 增量轮询。
**已完成（v0.3）**：6 个新 op —— stack / marker / reveal / roll / coin / undo，
以及 restart 清 hist/revealed。op 语义与参数见 docs/03-architecture.md §4。
经 Step-5-Preview 双座位 curl 实测 + 打回 2 个 BLOCKER（undo 跨座位回滚、reveal/stack/marker 越权）
修复后复审放行。

**已完成（v0.4 前端接入）**：
- [x] 右键菜单接入 stack/marker/reveal + undo（对手卡不显示这三项, 服务端亦会拒绝越权）
- [x] 顶栏 roll/coin/undo 按钮 + 手牌排列切换（扇形/重叠, 存 localStorage）
- [x] marker 卡角计数徽标（多标记纵向排列, 归零移除）、stack 叠放偏移 3px/张
- [x] 横置 ⟳ 徽标
- [x] `cards.zh.json` 之外全部与服务端 op 对齐（v0.4 当时 18 op；当前 op 全集见 `docs/03-architecture.md`，56 个）

**已完成（v0.5 集成测试轮修复，均由 `tools/ui_flow_check.js` 发现）**：
- [x] **操作回执 toast**（`toast()` 统一实现）：保存/新建/删除卡组、导入、复制导出、刷新房间、
      建房、出拳——此前这些操作实际生效但界面零反馈，用户体感为「点了没反应／点不了」
- [x] **建房密码链路修复**：`createRoom()` 原取加入框 `#joinPass`（建房框的 `#roomPass` 被完全忽略），
      现改为取 `#roomPass`，并在建房后收起创建框
- [x] **房主自建带密码房间后不再被自己拒**：`enterTable(j, passOverride)` 传入建房密码
      （原一律取 `#joinPass`=空 → 房主所有 op 被服务端判密码错误，掷骰/硬币/撤销静默失效）
- [x] 「卡组名留空 = 覆盖当前选中卡组」语义写入 UI（placeholder + title 提示），
      仅「未选中任何卡组 + 留空」才回退「我的卡组」
- [x] 首屏 `refreshRooms(true)` 静默刷新（避免一进页面就弹「已刷新」）

**产品行为决策（v0.4 定稿, 勿随意回退）**：
1. **拖拽范围 = 仅自己的卡**（原逻辑允许拖对手已翻开卡）。理由：op 只作用于本座位, 允许拖对手卡会给用户「能帮对手摆位」的错觉但实际越权。双方协商摆位请用右键菜单。
2. **盖伏语义 = 连自己也看不到卡面**（`visible = c.f && c.c`）。但盖伏卡上的 marker/stack 角标**仍然显示**（角标与卡图解耦）——既保住「盖放」语义又不丢战术信息。
3. **抽到手的牌 f=true**（修复 api.php:197 `foreach` 按值遍历的死代码）→ 从手牌落到场上默认正面, 遵循「打出即亮牌」。
4. **公开徽标已落地（v0.6）**：服务端 `sanitize()` 仅向 reveal 操作者本人回传 `revealedIds`（对手/观战永不含此字段, 守住信息隐藏铁律）；前端 `extras.js` 用 MutationObserver + rAF + 指纹去重渲染 👁 徽标, CSS `.reveal-badge` 已启用。

**待办**：
- [x] 服务端 sanitize 回传 `revealedIds`（仅操作者可见）→ 前端公开徽标(v0.6 已落地)
- [x] `api()` 网络失败时的 Promise 拒绝处理（v0.7：`op()` 包装层 catch → toast「网络异常，请重试」并返回 null；`api()` 保持 throw 契约供 `pollState` 计失败数）

**已完成（v0.7 安全审计轮修复 —— 双模型交叉审计实锤、主控亲手复现）**：
- [x] **P0 `move` 跨座位偷牌**：原逻辑在 `['1','2']` 双座位全部区域查找被移卡 → P2 可把 P1 手牌/deck 的卡 move 到自己手上并读到卡号。现改为**仅在本座位区内查找**，找不到静默跳过（与 stack/marker 语义一致）；`dstSeat` 仍可自由选 '1'/'2'（把卡交给对手是合法玩法），但先 `sstr()` 规整 + 严格 `in_array(..., true)`
- [x] **P0 `flip`/`rotate` 跨座位**：原遍历双座位 → P2 可翻开/横置 P1 盖伏卡并看到卡号。现限定 `$r['zones'][$seat]`
- [x] **P1 `tokenDel` 无属主校验**：现加 `$tk['p'] === $seat`，无法删他人标记
- [x] **P1 `ops` 非数组 → PHP Fatal 裸 HTML 混入 JSON**：op 入口加 `is_array()` 校验，失败返回 `{"ok":false,"err":"bad ops"}`（响应体零 PHP 错误文本）
- [x] **P1 `init.cards` 含数组/对象元素 → "Array to string conversion" Notice**：逐元素类型白名单过滤（新增 `sstr()` 统一标量转换）
- [x] **P2 `draw`/`see` n 为负数 → `array_splice` 反向语义（手牌反而增加）**：统一 `max(1, min(n,20))`
- [x] **安全约束：`op` 的 room/token 只认 POST body，拒绝 query 回退**（token 进 URL 会落 access log / 浏览器历史 / Referer = 凭证泄漏）
- [x] **T2 测试盲区封堵（根因）**：原 e2e 越权断言只覆盖 stack/reveal，move/flip/rotate/tokenDel **零断言** → P0 存活至今。新增 G 段 9 条（G-01..G-09，含 4 条越权 + 3 条形变输入 + 正向对照 + 干净 JSON 扫描 `DIRTY` 正则）
- 回归：`e2e 132/132` + `UI 58/58`；`tools/ui_flow_check.js` 补自动清理自建房（原每次都留 1 个「集成测试房」）

**验收**：双浏览器实测全部 op；断网 30s 恢复后状态一致；对手手牌任何操作下不可见。
**实测状态（v0.8）**：18 op + `act=leave` 全通过；三视角信息隐藏 10/10；P0 攻击脚本 4/4 全部失效；正向对照 9/9 合法路径未被修坏；`leave` 五场景（玩家释放/新人坐回/观战幂等/伪造 token 不误清/房间不存在）全通过。

## M3 · 卡牌详情视图（web/app.js tipHTML/showCardTip/moveCardTip）

**规格**：点击列表卡/桌面卡 → 弹大图(右) + 信息(左)：卡号/名/类型/属性图标/cost/AP/DP/SP/EX/效果(全文, 属性词内嵌图标)/原作/画师/QA。
数据全部来自 cards.json 现有字段，零后端改动。

**已完成（v0.2 交付, 经 DOM stub 逻辑验证）**：
- [x] hover 悬浮详情层 `#cardTip`：200px 大卡图 + 右侧信息栏, 跟随鼠标, 近右下角自动翻转, 垂直钳制不溢出, `pointer-events:none` 不挡操作
- [x] 信息栏内容：卡名+卡号（闪卡 ✦）/ 类型·EX·属性官方图标 / AP·DP·SP（仅 CH）/ cost 图标序列 / 效果全文（保留换行, 长文本滚动）/ 原作 / **官方 Q&A**（899 张卡有）
- [x] 接入点：构筑器搜索列表行 + 卡组网格 tile（deckTile, 右键删除同层实现）

**已完成（v0.4, detail.js）**：
- [x] 点击**常驻**大图面板（Esc / ✕ / 点遮罩关闭, 点其他卡切换内容）
- [x] 效果文本 `[雪]`/`[月]`/`[宙宙]` 等占位替换为官方图标 img（含多字符占位）
- [x] 盖伏卡只显卡背（实测：自己盖伏 / 对手盖伏 / 对手手牌 三类场景零泄露）
- [x] 接入点：列表行 `.crow img`、卡组 tile `.dtile`、桌面卡 `.cardimg`（点击卡图开面板, `stopPropagation` 避免误加卡）
- [x] 拖拽抑制：pointerdown→up 位移 >5px 视为拖拽, 200ms 内抑制 click, 避免拖完卡弹面板

**待办**：
- [x] 桌面卡 hover 接入(v0.6 extras.js：hover 出 tip, 盖伏只显卡背, 常驻面板/拖拽中不弹)

**验收**：CH/EV/IT/AR 四类卡详情排版正确；效果文本中 `[雪]` 占位替换为图标 img。

## M4 · 中文卡名与界面

**约束**：不做机器翻译落库。方案（择优组合）：
1. 卡名保留日文 + `jp` 字段属性名已中文化（雪月花宙日）
2. 界面文案已全中文
3. 预留 `cards.zh.json` 覆盖文件：`{"CH-0003":"藤林杏"}` —— ❌ **Master 2026-11-11 裁决「不需要」，内容永不补齐**（机制保留，不启用）

**已完成（v0.4, zh.js）**：属性名中文化、界面文案全中文、
`cards.zh.json` 覆盖机制（文件不存在时静默跳过无报错；存在时列表行 / hover tip / 详情面板三处均显示「中文主显 + 日文小字」）。
格式示例见 `web/cards.zh.json.example`。
**待办**：无 —— 中文卡名内容已由 Master 2026-11-11 取消，覆盖机制保持「已交付但不启用」。
**卡背**：官方原图已落盘 `web/sleeves/lycee-overture-official-back.jpg`（T-004，200×279）；
**2027-01-02 起默认卡背为 `web/cardback.webp`（Lycee TCG 深蓝金徽记，400×560，四模块统一）**，旧素材保留未删。

**验收**：zh.json 存在时卡名显示中文、原日文以小字保留。

## M5 · 规则辅助层（差异化核心, 纯前端可选开关）

M5 为可选软辅助层（只读提示 + 非阻断角标）；自动结算由服务端规则引擎承担。
**已完成（v0.4, rules.js + rules.css）**：
- [x] 登场费用提示（可点击忽略, 角标 title 明确写「仅供参考」）
- [x] CH 卡 battle AP/DP 对比浮窗（仅数值对比, **不做胜负判定**）
- [x] 回合指示器（读 `S.first` 先攻方, 可点击手动切换, 纯本地）
- [x] 卡组剩余预警（≤5 黄色「将尽」, =0 红色「已空」）
- [x] 一键整理（按属性分列, **需 confirm 后才发 op**）
- [x] 总开关（顶栏复选框, 存 localStorage；关闭即清零 DOM + 后续 update 早退）

**⚠️ 已知局限（v0.4 软辅助阶段，勿当作权威规则）**：当时的费用判定是**启发式**——Lycee 真实费用支付依赖已横置的费用区卡, 而当时服务端未记录费用区, 故用「我方场上正面未横置卡提供的属性池」近似。
> 📌 **演进注记（2026-12-24 / v4.0 后）**：费用判据已升级为 **EX 点数最大流模型**（`server/api.php` `costMatchError()`，`docs/46 §1.5`），
> 付费宣言走 `chain` 原子支付，不再依赖该启发式。本段保留为 v0.4 历史记录。
**验收**：所有辅助可一键全关，关闭后行为与纯手动模式一致。
**实测状态（v0.4）**：开关关闭 → 零角标 / 零计算 / 指示器隐藏；重开 → 正确恢复；所有提示非阻断（0 弹窗）。

## M6 · 部署（生产已上线 · 2027-01-02）

> 状态历史：2026-11 曾由 Master 裁决「M6 暂时不需要」而暂缓；**该暂缓已解除，生产环境已部署上线**（原计划 CentOS + PHP-FPM 的做法作废，实际采用下述形态）。

**生产环境（实际形态）**：

- 入口：**https://lycee.moetcg.club/**（root = 项目 `web/`，不带 `/web/` 前缀；旧 `/web/xxx` 301 去前缀）
- 主机：AWS EC2（`ssh aws-ec2`），宝塔面板跑在 Docker 容器 `bt`（lnmp / PHP 7.4，`php-cgi-74.sock`）；宿主机无 git/php，操作走 `docker exec bt`
- 代码：`/www/wwwroot/lycee.moetcg.club` = `git clone --depth 1`（gitee `origin/main`）；更新方式 = 容器内 `git pull`；站点目录属主 `www`
- nginx 白名单：站点 conf 的 extension 里 `whitelist.conf` —— `web/` 静态区 `try_files $uri $uri/ =404`（目录内无敏感物、无 `.php`，等效白名单）；唯一 fastcgi = `/server/api.php`（location 内 root 重设为项目根）
  ⚠️ 宝塔面板「网站设置-PHP版本」必须保持关闭，开了会把 `/tools/*.php` 暴露给执行面
- HTTPS：Let's Encrypt（ECC），容器内 `acme.sh`，证书挂到 panel vhost/cert，`nginx -s reload` 生效；续期靠容器内 `crond`
- 写目录：`server/rooms/`、`server/store_data/`（`api.php`/`store.php` 自动 `mkdir`，被删会自愈）；`web/cards/` 本地兜底图未上传，卡图降级链 CDN → 本地 jpg(缺) → SVG 卡背
- 线上数据（2027-01-02）：账号已迁移为 `flagalac`；19 个 public 卡组已迁入线上公共卡组库
- 房间状态无数据库，`server/rooms/` 需写权限（账号与卡组库可切 MySQL，见 `docs/14`；**房间状态本身仍是 JSON 文件 + `flock`**）
- 卡图走 CDN，静态站只需 web/ + server/ 两目录（<10MB 不含本地兜底图）
- 线上验收（2027-01-02）：`/`、`/app.js`、`/cards.json` 均 200；`act=list` 返回 `{"ok":true,"rooms":[]}`；`/server/rooms/`、`/server/store.php`、`/.git/config` 均 404；`/web/app.js` 301；`create/join/state/leave` 冒烟通过（测试房已删）
- 验收入口仍适用：公网两台设备联机全流程可跑通

## M7 · 房间持久化与断线重连

**已完成（v0.3）**：
- [x] 房间 6h 无活动清理（v0.3 原本是「惰性归档」：loadRoom 时检查 lastActive, 持锁 rename 到 server/rooms/_archive/）— 经 Step-5 复审确认无锁外竞态
  ⚠️ **v1.5 起改为「直接删除」**（不再归档，`server/rooms/_archive/` 不再产生）：清理走 api.php 节流 GC + `tools/clean_rooms.php`。

**待办（v0.6 全部收口）**：
- [x] token 存 localStorage，断线重进免输房号（web/app.js `lycee_mix_session`）
- [x] 观战链接分享（只读 token, `?room=` + 🔗 复制按钮）
- [x] 断线恢复后状态一致性（rev=0 全量拉取, 验收线通过）
- [x] 连接中断可见化 + 自愈（顶栏红色标记 + toast 恢复）
- [ ] 已知遗留（非阻塞）：老房间 hist 条目无 s1/s2 时降级为允许 undo（迁移兼容）；stack 的 onto 只查顶层卡
