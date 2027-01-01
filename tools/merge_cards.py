# -*- coding: utf-8 -*-
"""合并 Unity 侧(卡号/卡图/Unity属性/闪卡) + 爬虫侧(AP/DP/SP/cost/效果/画师/原作/QA)
产出 web/cards.json (前端唯一数据源, ver=2)
优先级: 卡号与卡图以 Unity 为准; 数值与文本以爬虫为准; 属性取两侧并集(Unity更全)
"""
import json, re, collections

U = json.load(open('data/carddb.json', encoding='utf-8'))
S = json.load(open('data/spider_cards.json', encoding='utf-8'))['cards']
# ── 星费用补丁（data/cost_star_patch.json：cardId → 星数 N）──────────────────
# 为什么需要：spider 的 parse_cost() 只译雪月花宙日（cr_icon_01..05），「無（星）」徽章
# （cr_icon_06）被当占位跳过 → 1325 张 cost=[]，其中 915 张卡面实际有 N 颗星
# （=[無] N 点，支付侧任意属性可满足；规则 0330/0710）。星数由卡面图自动识别
# （黄色五角星连通域，样本人工目视复核）生成；真 0 费 403 张不入表。
COST_STAR = json.load(open('data/cost_star_patch.json', encoding='utf-8'))

ATTR = ['Star','Snow','Moon','Flower','Sky','Sun']
CT   = {0:'CH',1:'EV',2:'AR',3:'IT'}
JPCN = {'Star':'星','Snow':'雪','Moon':'月','Flower':'花','Sky':'宙','Sun':'日'}

# 爬虫索引: 精确号 + 基础号
exact = S
base  = {}
for k,v in S.items():
    m = re.match(r'^([A-Z]+-\d+)', k)
    if m: base.setdefault(m.group(1), v)

# ── 人工补丁：spider 抓取失败的卡（按卡图逐张核对后手工填入）──────────────
# 为什么需要：spider 对「版面特殊」的卡会抓到部分字段（如 ex 有值、ap/dp/sp 全空），
# 而空值会一路传进 cards.json，最终表现为「这张卡没有攻防」—— 战斗中就是算不出伤害且不报错。
# 纪律：**只在读卡图确认后才补**，不许按同类卡推测（AGENTS §0「不猜」）。
# 每条都注明卡面核对来源，便于后人复核。
PATCH = {
    # 幸せのタンゴ（幸运卡活动当選卡）。卡面左下：AP 2 / DP 2 / SP 1，左上属性=星，无使用代偿，EX 2。
    # Unity 侧 carddb 的 Attributes=[0]（Star）与 spider 的 ex=2 均与此吻合，可交叉印证。
    # CH-2145 = 普通版，CH-2145A = 闪卡版（isKira=1），两张版面数值完全相同。
    'CH-2145':  {'ap': 2, 'dp': 2, 'sp': 1},
    'CH-2145A': {'ap': 2, 'dp': 2, 'sp': 1},
}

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
        # 人工补丁优先于 spider 的 null（只在 spider 缺失/为空时生效，不覆盖已有正确值）。
        # 放在这里而不是改 spider_cards.json：spider 是抓取产物，重跑会被覆盖；补丁必须活在管道里。
        apt = PATCH.get(uid, {})
        def val(k):
            v = s[k]
            if (v is None or v == '') and k in apt: return apt[k]
            return v
        rec = {
            'n': s['n'] or uv['cardName'],
            't': CT[uv['cardType']],
            'a': attrs,
            'jp': [JPCN[a] for a in attrs],
            'cost': ([a for a in s['cost'] if a in ATTR]
                     or ['Star'] * COST_STAR.get(uid, 0)),
            'ex': s['ex'],
            'ap': val('ap'), 'dp': val('dp'), 'sp': val('sp'),
            # DMG（ダメージ）：规则 1874「攻撃キャラのＤＭＧの値がデッキへのダメージ」。
            # ⚠️ **它是独立字段，不是 ap 的派生副本**（Master 2026-12-08 裁决）：
            #    · OVERTURE（本作）的卡面不印 DMG，其值恒等于「元のＡＰ」＝ ap；
            #    · 但**后续导入 LO（旧版 Lycee）卡时会出现 ap != dmg**，所以必须独立存。
            #    · 初次生成没有独立数据源时，默认取 ap（**只在缺失时兜底，不是恒等式**）。
            # 数据源优先级：spider 若给了 dmg 就用它 → 否则退回 ap（**退回的是补丁后的 ap**）。
            'dmg': (s['dmg'] if s.get('dmg') is not None else val('ap')),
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
