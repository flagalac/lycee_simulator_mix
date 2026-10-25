# 02 · 数据源、Schema 与管线

## 1. 双数据源

| 源 | 文件 | 内容 | 权威范围 |
|---|---|---|---|
| Unity bundle | `data/carddb.json`（tools/extract_all_cards.py 产出） | 9728 卡：卡号/卡名/cardType/Attributes[]/EX/isKira | **卡号、卡图对应、属性、闪卡** |
| 官网爬虫 | `E:/BaiduNetdiskDownload/SpiderResult.db3`（77MB SQLite, Content 表 10289 行） | 编号/卡名/EX/AP/DP/SP/属性/cost/效果/其他(original+illust)/qa | **数值、效果文本、画师、原作、QA、cost** |

爬虫是官网关站前的全量快照（火车采集器），`内容` 字段含完整 EUC-JP 页面 HTML。

## 2. 前端卡牌 Schema（web/cards.json, ver=2 —— 权威）

```jsonc
{
  "ver": 2,
  "attr": ["Star","Snow","Moon","Flower","Sky","Sun"],
  "cards": {
    "CH-4426B": {
      "n": "曹操・華琳",          // 卡名(日文)
      "t": "CH",                  // CH角色 | EV事件 | IT道具 | AR区域
      "a": ["Flower","Sky"],      // 属性(英文枚举, Unity权威)
      "jp": ["花","宙"],          // 属性(日文显示名, 与 a 等长对齐)
      "cost": ["Flower","Flower"],// 支付cost序列(爬虫)
      "ex": 2,                    // EX 0-3
      "ap": 4, "dp": 4, "sp": 1,  // 数值(CH卡才有, 其余 null)
      "eff": "...",               // 效果纯文本(\n分段, [雪]形式内嵌图标占位)
      "orig": "恋姫",             // 原作
      "ill": "...";               // 画师
      "qa": "...",                // 官方QA(仅10%卡有)
      "k": false                  // 闪卡
    }
  }
}
```

覆盖率（9728 卡）：AP 8215 · 效果 9535 · cost 8403 · 原作/画师 9728 · QA 899。
文件 5.4MB，首次加载后应考虑 localStorage 缓存或分片。

## 3. 卡号规则

`{类型}-{4位数字}{变体字母?}`，变体 A/B/C/.../Z 为同卡不同版本（闪/再录）。
爬虫库 10289 行含 459 个重复编号，ETL 按「效果更全者优先」合并。

## 4. 卡图资源

**主源 CDN**（Master 提供，BOS）：
```
https://moetcg-card.hkg.bcebos.com/lycee-img/{type小写}_{数字}{后缀原样}_l.jpg
CH-5629B → ch_5629B_l.jpg    EV-0639 → ev_0639_l.jpg
```
前端实现三级降级：CDN → `web/cards/{卡号}.jpg`（本地导出 9728 张全量, 917MB）→ 内联 SVG 卡背。

**图标**（已复用至 `web/icons/`）：`cr_icon_01..06`（雪月花宙日無）、08(0)、09(T)。

## 5. ETL 管线（重跑顺序）

```bash
tools/extract_all_cards.py   # Unity bundles -> data/carddb.json (已完成, 勿轻易重跑, 19k bundle)
tools/etl_spider.py          # SpiderResult.db3 -> data/spider_cards.json
tools/merge_cards.py         # 两源合并 -> web/cards.json   ← 属性裁定逻辑在此
tools/verify_cdn_all.py      # CDN 全量校验 -> data/cdn_missing.json
tools/check_cdn.py           # CDN 命名规则探针
tools/export_images.py       # 本地兜底图导出 (已完成)
```

## 6. 已知坑（后来者必读）

1. 爬虫 `属性` 字段两种形态：纯文本（`花`）与畸形 HTML —— 必须双路解析
2. `cost` 字段尾部全是「無」占位图标，真实 cost 只在前缀
3. 属性并集策略已被否决：AR-0006 曾被污染成 6 属性 → **Unity 单源权威**
4. Unity Attributes 里的 0（Star）从不与它值混搭，476 张独立存在
5. 效果文本中的属性/数字是图片（`cr_icon_01.gif`），strip 后统一转 `[雪]` 文本占位
6. `EX` 原始格式为 `EX　　2`（全角空格），必须 regex 提取数字
