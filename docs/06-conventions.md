# 06 · 代码约定与 Agent 交接协议

## 1. 运行与调试

```bash
cd C:/Users/Flagalac/WorkBuddy/lycee_simulator_mix
php -S 127.0.0.1:8642 -t .          # docroot=项目根, /web/ 与 /server/ 同源
# 入口 http://127.0.0.1:8642/web/
# 双开浏览器(一个普通窗口+一个无痕窗)即可自测双人联机
```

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
2. 卡号/卡图 URL 规则、属性枚举以 docs/README「硬事实速查」为准，**不要再逆向验证**
3. 属性数据以 Unity 源为权威（merge_cards.py 已裁定），禁止恢复并集策略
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

### 5.1 点击级 UI 测试的三条探测铁律（写新测试时务必遵守）

1. **比较内容，不比较长度**：`innerHTML.length` 会漏判（房间号 4 字符换 4 字符、toast 文本等长）。
2. **等待需 ≥1500ms**：轮询周期 700ms，异步 op 的界面回执要等下一轮 poll 才出现；等 120ms 会把正常功能误判成死按钮。
3. **先摆好前置状态**：`<select>` 要同时派发 `input`+`change`（真实浏览器两者都发）；
   「打开类」按钮面对已关闭面板、「关闭类」按钮面对已打开面板，否则点击只是把它设成它已经是的值。
   破坏性按钮（删除/重开/建房/加入/离开）移出死按钮扫描，单独用真实流程验证。
