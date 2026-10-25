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
