# -*- coding: utf-8 -*-
"""合并 Unity 侧(卡号/卡图/Unity属性/闪卡) + 爬虫侧(AP/DP/SP/cost/效果/画师/原作/QA)
产出 web/cards.json (前端唯一数据源, ver=2)
优先级: 卡号与卡图以 Unity 为准; 数值与文本以爬虫为准; 属性取两侧并集(Unity更全)
"""
import json, re, collections

U = json.load(open('data/carddb.json', encoding='utf-8'))
S = json.load(open('data/spider_cards.json', encoding='utf-8'))['cards']

ATTR = ['Star','Snow','Moon','Flower','Sky','Sun']
CT   = {0:'CH',1:'EV',2:'AR',3:'IT'}
JPCN = {'Star':'星','Snow':'雪','Moon':'月','Flower':'花','Sky':'宙','Sun':'日'}

# 爬虫索引: 精确号 + 基础号
exact = S
base  = {}
for k,v in S.items():
    m = re.match(r'^([A-Z]+-\d+)', k)
    if m: base.setdefault(m.group(1), v)

out = {}
stat = collections.Counter()
for uid, uv in U.items():
    m = re.match(r'^([A-Z]+-\d+)', uid)
    b = m.group(1) if m else uid
    s = exact.get(uid) or base.get(b)
    ua = [ATTR[x] for x in uv['Attributes'] if x < len(ATTR)]
    if s:
        stat['matched'] += 1
        # 属性以 Unity 为权威(程序化数据, 爬虫 HTML 畸形易污染); Unity 为空时才信爬虫
        ua = [a for a in ua if a in ATTR]
        attrs = ua if ua else [a for a in s['attr'] if a in ATTR]
        rec = {
            'n': s['n'] or uv['cardName'],
            't': CT[uv['cardType']],
            'a': attrs,
            'jp': [JPCN[a] for a in attrs],
            'cost': [a for a in s['cost'] if a in ATTR],
            'ex': s['ex'],
            'ap': s['ap'], 'dp': s['dp'], 'sp': s['sp'],
            # DMG（ダメージ）：规则 1874「攻撃キャラのＤＭＧの値がデッキへのダメージ」。
            # ⚠️ **它是独立字段，不是 ap 的派生副本**（Master 2026-12-08 裁决）：
            #    · OVERTURE（本作）的卡面不印 DMG，其值恒等于「元のＡＰ」＝ ap；
            #    · 但**后续导入 LO（旧版 Lycee）卡时会出现 ap != dmg**，所以必须独立存。
            #    · 初次生成没有独立数据源时，默认取 ap（**只在缺失时兜底，不是恒等式**）。
            # 数据源优先级：spider 若给了 dmg 就用它 → 否则退回 ap。
            'dmg': (s['dmg'] if s.get('dmg') is not None else s['ap']),
            'eff': s['eff'],
            'orig': s['orig'], 'ill': s['ill'], 'qa': s['qa'],
            'k': bool(uv['isKira']),
        }
    else:
        stat['unity_only'] += 1
        rec = {'n': uv['cardName'], 't': CT[uv['cardType']], 'a': ua,
               'jp': [JPCN[a] for a in ua], 'cost': [], 'ex': uv['EX'],
               'ap': None,'dp': None,'sp': None,'dmg': None,'eff':'','orig':'','ill':'','qa':'',
               'k': bool(uv['isKira'])}
    out[uid] = rec

json.dump({'ver':2,'attr':ATTR,'cards':out},
          open('web/cards.json','w',encoding='utf-8'),
          ensure_ascii=False, separators=(',',':'))

print('合并结果:', dict(stat), '-> 总卡数', len(out))
import os; print('文件大小: %.0f KB' % (os.path.getsize('web/cards.json')/1024))
c = collections.Counter()
for v in out.values():
    for k in ['ap','eff','cost','orig','ill','qa']:
        if v[k]: c[k]+=1
print('信息覆盖:', dict(c), '/', len(out))
print('类型分布:', collections.Counter(v['t'] for v in out.values()))
print()
print('=== 样例 ===')
for i,(k,v) in enumerate(out.items()):
    if i>2: break
    print(' ',k, json.dumps(v,ensure_ascii=False)[:260])
