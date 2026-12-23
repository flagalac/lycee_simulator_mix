# 06 · 代码约定与 Agent 交接协议

## 1. 运行与调试

```bash
cd C:/Users/Flagalac/WorkBuddy/lycee_simulator_mix
php -S 127.0.0.1:8642 server/router.php   # 必须带 router.php; /web/ 与 /server/ 同源
# 入口 http://127.0.0.1:8642/web/
# 双开浏览器(一个普通窗口+一个无痕窗)即可自测双人联机
```

> ⚠️ **铁律：禁止 `php -S 127.0.0.1:8642 -t .`**。`-t .` 会把整个仓库当 web root，
> `server/rooms/*.json`（双方手牌 + 座位 token）、`.git/config`、`plan.md`、`tools/`
> 全部可被直接下载 —— `sanitize()` 是业务层的事，这种静态请求根本不走业务逻辑。
> `server/router.php` 是唯一门禁：前缀白名单，只放行 `/web/` 与 `/server/api.php`，其余 403。
> Windows 下双击 `tools/serve.bat` 等价。

语法检查（改完必跑）：
```bash
php -l server/api.php
node --input-type=module -e "..."   # vm.Script 包裹 app.js 查语法, 见 06 注
```

## 2. 代码风格（现有代码即为规范）

- 前端：原生 ES Module，无构建链、无框架、无外部依赖
  - `$()` 查询、`op()` 发操作、`esc()` 转义必须复用，不得另起炉灶
  - 新 UI 优先复用 `.crow / .panel / .cardlist` 既有类
- 后端：单文件 api.php，PHP 7.4 兼容语法，**禁用新扩展依赖**
  - 所有写路径必须经过 saveRoom()（flock 原子写）
  - 新 op = applyOps() 里一个 case + log 一条，保持纯函数
- 数据：schema 变更必须 bump cards.json 的 ver 并更新 docs/02-data.md

## 3. 铁律（违反即返工）

1. **信息隐藏只在服务端 sanitize() 层做**，禁止前端持有对手隐藏数据后再遮罩
2. 卡号/卡图 URL 规则、属性枚举以 docs/README「硬事实速查」为准，**以此为准，勿另行改写**
3. 属性数据以卡牌基础字典为权威（merge_cards.py 已裁定），禁止恢复并集策略
4. CDN 失败必须有本地兜底（img 三级降级链不得移除）
5. docs/ 与代码同 commit 更新；改协议必须同步 03-architecture.md
6. 不要动 `E:/BaiduNetdiskDownload/SpiderResult.db3` 原文件（只读源）

## 4. Agent 交接协议

接手模块时：
1. 读 docs/README.md 硬事实 → 读 04-modules.md 对应小节
2. 用「验收」条目自测，全部通过才算完成
3. 完成后：更新 04-modules.md 状态列 + 在 `.workbuddy/memory/当日.md` 追加 3-5 行纪要
4. 发现文档与代码不符：**以代码实际行为修正文档**，并在纪要中标注

## 5. 已修复 bug 档案（避免复发）

| bug | 根因 | 教训 |
|---|---|---|
| 页 NaN / 列表空 | `let qPage` 不挂 window, `window['qPage']=undefined` → `slice(NaN,NaN)` | 模块作用域变量≠window 属性；分页状态用闭包持有 |
| 对局内构筑器卡组列表空 | deckChanged 只渲染 #deckList 漏了 #deckList2 | 双实例 UI 渲染必须循环所有实例 |
| AR-0006 显示 6 属性 | 爬虫属性字段畸形 HTML 污染并集 | 多源冲突时程序化数据>爬取数据 |
| op 后状态不保存 | applyOps 后漏调 saveRoom | 写路径集中在 saveRoom, 新增分支必查 |
| 空响应 | saveRoom 把已 fclose 的句柄塞回状态 | PHP 文件句柄生命周期集中在锁区段内 |
| 卡组保存「点了没反应」（v0.5） | 功能已写 localStorage 但**界面零回执** | 生效 ≠ 可见；每个写操作都要给用户一次可见回执（toast） |
| 建房密码填了不生效（v0.5） | `createRoom()` 误取加入框 `#joinPass`, 建房框 `#roomPass` 被忽略 | 同类输入框必须逐个核对绑定源 |
| 带密码建房后房主自己被拒（v0.5） | `enterTable()` 一律取 `#joinPass`=空 → 房主 op 全被判密码错 | 建/加两条进房路径的凭证必须分别传递 |
| 「刷新房间」判定为死按钮（v0.5 测试误报） | 首屏已刷过一次, 再刷 toast 文本与 innerHTML **完全相同** | 探测变化要比较内容而非长度；内容也可能巧合相同, 需先消除重复前置 |
| **move 跨座位偷牌（v0.7 P0）** | move case 在 `['1','2']` 双座位全部区域查找目标卡, 无属主校验 → P2 把 P1 手牌 move 到自己 hand 并读到卡号 | **凡「按实例 id 定位卡」的 op, 必须先限定在本座位区**；前端「拖拽仅自己卡」不是安全边界 |
| **flip/rotate 跨座位（v0.7 P0）** | 同构缺陷：遍历双座位 → 可翻开对手盖伏卡看卡面 | 同类遍历写法要成组审查；一个 op 漏校验, 同族 op 通常一起漏 |
| ops 非数组 → PHP Fatal 裸 HTML（v0.7 P1） | `$in['ops'] ?? []` 直传 `applyOps(array)`, 传字符串即 TypeError | 入口一律 `is_array()` 校验；PHP 警告/Fatal 会**污染 JSON 响应体**而 HTTP 仍是 200 |
| init.cards 含数组 → Notice（v0.7 P1） | 元素未做类型白名单, 数组转字符串触发 Notice | 外部传入的标量一律经 `sstr()` 规整, 脏元素静默跳过 |
| draw n 负数 → 手牌反而增加（v0.7 P2） | `array_splice($a, 0, -3)` 是「去掉末尾 3 张」语义, 不是「抽 -3 张」 | 数量参数必须 `max(min)` 双边钳制, 不能只钳上限 |
| **P0 存活多轮未被测试发现（v0.7 元教训）** | e2e 越权断言只覆盖 stack/reveal, move/flip/rotate/tokenDel **零断言** | **测试覆盖率要与「安全声明」对齐**：文档说「服务端会拒绝越权」，就必须对每个有 id 参数的 op 各写一条越权断言 |
| **观战提示反复出现（v0.8 根因纠正）** | 误判为权限 bug。实测服务端完全正确（`seat='s'` + op 拒绝）。真因是**没有 leave**：身份一旦粘上只能等 6h 归档，`localStorage` 会话又存 24h → 刷新/回大厅都是观战 | **「功能不生效」先分清是权限逻辑错，还是流程缺环**。缺少出口（leave）会让正确的权限判定看起来像 bug |
| 观战门禁「太晚」（v0.8） | 校验写在 `#btnLoadDeck`（装入卡组）里，用户能开构筑器、选完卡、点到最后一步才被拒 | 权限校验要在**入口**（进桌即 disable 按钮），不是在**终点**（提交时 alert） |
| **详情层挡住所有按钮（v0.8）** | `#detailPanel` 是 `position:fixed;inset:0;background:#0008` 的**全屏模态遮罩**，铺满视口 | 游戏内「看卡」是**非模态浮层**，不是系统弹窗。用零尺寸容器 + `pointer-events:none` 分层，仅面板本体 `auto` |
| **jsdom 的 `dispatchEvent` 会绕过 `disabled`（v0.8 测试陷阱）** | 真实浏览器点 disabled 按钮不派发 click；jsdom 直接 `dispatchEvent` 照样触发 handler，导致「按钮已禁用」的断言假通过/假失败 | 测试要**自行模拟真实语义**（disabled 时不派发）；同时 handler 内必须留第二道防御，不能只靠 `disabled` |
| jsdom 不支持 `getComputedStyle` 计算 `pointer-events`（v0.8） | 查到 `auto` 误判为「遮罩还在」 | 校验 CSS 声明用 **CSSOM `rule.style.pointerEvents`** 或直接解析 CSS 文本，别用 `getComputedStyle` |
| 死按钮扫描误报（v0.8） | 遍历所有 `button`，把 `hidden`/`disabled`/已激活 Tab 都算进去 → 构筑器收进隐藏 Tab 后大量误报 | 死按钮的语义是「用户**点得到**但没反应」，扫描前必须排除 hidden / disabled / `offsetParent===null` / Tab 幂等项 |
| **`tapped` 区必须显式接入每一处 `foreach (ZONES)`（v0.9 头号坑）** | `tapped` 故意不入 `ZONES` 常量（否则任何卡都能 move 进横置区）。代价是 `move` 取卡/目标白名单、`flip`、`rotate`、`stack` 目标+源、`marker`、`reveal` 共 8 处遍历都要手写 `array_merge(ZONES,[TAPPED])` | **漏任何一处都是「静默失效」**——不报错、不写日志、接口照样 200。新增区时要全文枚举 `ZONES` 引用点逐一核销 |
| **`sanitize` 漏 `tapped` → 前端完全看不到横置区的卡（v0.9）** | `sanitize()` 只按 `ZONES` 做视角过滤，横置区卡片不在其中 → 丢失 see 结果之外的全部前端渲染都拿不到数据 | 与上一同脉：**加区最容易漏的就是 `sanitize` 和 `newZones`** |
| **旧房间 JSON 没有新区的键 → 满屏 PHP Notice 污染 JSON（v0.9）** | 房间有 6h 归档期，v0.9 上线时仍活着的房间缺 `tapped` 键 | 任何新加的区，读取处一律 `?? []`；更好的做法是在 `loadRoom()` 里统一兜底 + 版本号迁移（`v<2` → 补齐并重算 `slot`） |
| **「服务端接受但前端不画」的隐性丢卡（v0.9 BUG-1）** | `renderField` 的道具绘制写在 `if (char)` 分支内；角色横置后该格没有 `layer==='char'` 的卡 → 道具**完全隐形**，看不见也右键不到 | **渲染分支不能只考虑「数据在场」的经典形态**。凡是服务端认可的状态组合，前端都必须有一个可见出口，否则等于丢卡 |
| **前后端「选格」判定不一致会持续损卡（v0.9 BUG-2）** | `firstEmptySlotForMySeat()` 对 `item`/`other` 层的占用判定写反，把道具指向「完全空白的格」→ 该格无角色，服务端按规则把道具**破棄进墓地** | 四类层的可用条件完全不同（area 看场地位、char 看角色位、**item 必须要有角色**、other 不占层）。改成「算不出就不带 slot，把选择权交回服务端」是更安全的默认姿态 |
| **测试全绿 ≠ 玩家不会踩（v0.9 元教训）** | 163+74 条断言全绿，但两个真实 bug 都是 QA 代理**主动写对照实验**才挖出来的，不是既有断言拦下的 | 「Mark 型断言」只验证服务端字段，**验证不了前端渲染分支**。涉及 UI 分支覆盖的场景要专门写「服务端接受了，前端画出来了吗」的反向断言 |

### 5.1 规则必须落到原文行号（v0.9 新增）

**任何涉及规则的争议，以 `rule/lycee_verture_rule_text_all.txt` 的原文行号定案，不靠记忆、不靠二手转述。**
本次改造中三条被反复引用的条文，均由 grep 原文核实后才敢落设计：

- `0310` 第 698 行「フィールド１つには、キャラクターカード１枚と…エリアカード１枚を置きます」→ 一格三层
- `0250` NOTES 第 596 行「エリアカードの効果はプレイヤー自身が使用します…キャラが配置されていなくても処理可能です」→ **场地卡与角色平行，不属于角色**
- `0240` 第 519/522 行 → 道具上限 1/角色，超限者破棄

反面情况：「除外区」在官方全文里 **grep 不到**（官方是 `ゴミ箱` graveyard + `シールド` shield）。这类「看起来理所当然存在」的东西尤其要先验证。
**主动偏离官方时必须登记**（本次的独立横置区即为 Master 拍板的偏离，已在 `09-field-slot-refactor-plan.md` §6.1 记录代价与兜底）。

### 5.1 点击级 UI 测试的三条探测铁律（写新测试时务必遵守）

1. **比较内容，不比较长度**：`innerHTML.length` 会漏判（房间号 4 字符换 4 字符、toast 文本等长）。
2. **等待需 ≥1500ms**：轮询周期 700ms，异步 op 的界面回执要等下一轮 poll 才出现；等 120ms 会把正常功能误判成死按钮。
3. **先摆好前置状态**：`<select>` 要同时派发 `input`+`change`（真实浏览器两者都发）；
   「打开类」按钮面对已关闭面板、「关闭类」按钮面对已打开面板，否则点击只是把它设成它已经是的值。
   破坏性按钮（删除/重开/建房/加入/离开）移出死按钮扫描，单独用真实流程验证。

### 5.2 v1.0 新增踩坑档案

| 坑 | 现象 / 误判 | 正确做法 |
|---|---|---|
| **跨域删：服务端先删、前端后删会产生「静默失效」** | 批次 1 删了服务端 `side`，批次 2 才删前端 `ZR.side` → `renderTable()` 在 `op()` 的 `.then()` 里抛 `TypeError`，被 `.catch()` 吞掉后 `op()` 返回 **null**，`doUndo()` 因 `if (!j) return;` 静默返回 →表现为「点了完全没反应」，而 HTTP 全是 200、`php -l` 也通过 | 拆批次删东西时，**中间态必须 validated 一次**；「无告警 + HTTP 200」不等于没坏。快速判据：直接调用一次 `renderTable()` 看是否抛错 |
| **`clientWidth` 含 padding，光加 `padding-right` 不会缩小宽度** | 给 `#tableWrap` 加 `padding-right:296px` 想给侧栏让位，`fit()` 读 `clientWidth` 拿到的是 padding box → `scale()` 算出来没变，桌面照样滑到侧栏底下 | padding 与 `width:calc(100% - N)` **必须同时给**；前者是契约、后者才是真正改 `clientWidth` 的那个 |
| **`.gitignore` 整目录规则会吞掉目录里的白名单文件** | `server/rooms/` 一行把新加的 `.htaccess` / `web.config`（P0 部署兜底）一起忽略，导致这两个文件**根本交付不出去**，`git add -f` 硬加后人照样踩 | 改成 `server/rooms/*` + `!server/rooms/.htaccess` + `!server/rooms/web.config`。**验收要看 `git status` 干不干净，不能只看 「文件在磁盘上」** |
| **测试脚本里的 `__dirname` 在本环境会解析错** | node 报 `ENOENT: ...\WorkBuddy\web\index.html`（少了一层项目目录） | 探针脚本里直接写绝对路径 `C:/Users/Flagalac/WorkBuddy/lycee_simulator_mix`，不要用 `__dirname` |
| **区菜单用 `pointerdown` 时，`click + stopPropagation()` 拦不住** | 子按钮点一下仍触发父容器的区菜单 —— `pointerdown` 比 `click` 早 | 子按钮要同时挂 `onpointerdown` 拦截，且父容器侧用 `e.target.closest('.btn')` 二次判断（双保险） |
| **`.dtile` 单击仍弹详情：捕获阶段委托 app.js 挡不住** | 删了元素自身的 `mouseenter` 监听没用——`detail.js` 在 `document` **捕获阶段**委托，早于目标元素 handler | 找弹窗来源要一路查到 `document` 级的委托，不能只看元素本身绑了什么 |
