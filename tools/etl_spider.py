# -*- coding: utf-8 -*-
"""把火车采集器 SpiderResult.db3 (官网关站前原始数据) 解析为结构化卡数据。
与 Unity 侧 carddb.json 交叉验证属性枚举, 产出 data/spider_cards.json
"""
import sqlite3, json, re, collections, os, html as ihtml

DB   = r'E:/BaiduNetdiskDownload/SpiderResult.db3'
UNI  = 'data/carddb.json'
OUT  = 'data/spider_cards.json'

# cr_icon_0N.gif -> 属性  (由内容HTML内 icon/alt 同现统计得出, 见 docs/)
ICON = {'01':'雪','02':'月','03':'花','04':'宙','05':'日','06':'無'}
JP2EN = {'星':'Star','雪':'Snow','月':'Moon','花':'Flower','宙':'Sky','日':'Sun','無':'None'}
EN_IDX = {'Star':0,'Snow':1,'Moon':2,'Flower':3,'Sky':4,'Sun':5}

def parse_attrs(field):
    """属性字段: 纯文本('花'/'星') 或 畸形HTML('<img src=images/cr_icon_01.gif alt="雪')"""
    s = (field or '').strip()
    out = []
    if '<' in s:
        for m in re.finditer(r'cr_icon_(\d+)\.gif', s):
            jp = ICON.get(m.group(1))
            if jp and jp != '無': out.append(jp)
    else:
        out = [ch for ch in s if ch in '星雪月花宙日']
    # 去重保序
    seen=set(); r=[]
    for x in out:
        if x not in seen: seen.add(x); r.append(x)
    return r

def parse_cost(field):
    """cost 字段: '花花<img ...無...' -> 前缀真实cost, 后续为無占位"""
    s = (field or '').strip()
    head = s.split('<')[0]
    out = [ch for ch in head if ch in '星雪月花宙日']
    if not out:  # 纯 HTML 型
        for m in re.finditer(r'cr_icon_(\d+)\.gif', s):
            jp = ICON.get(m.group(1))
            if jp and jp != '無': out.append(jp)
    return out

def strip_html(s):
    """效果文本: 去标签 + 反转义 + 压缩空白, 保留 <br> 换行"""
    if not s: return ''
    s = re.sub(r'(?i)<br\s*/?>', '\n', s)
    s = re.sub(r'<img[^>]*alt="([^"]*)"[^>]*>', lambda m: '['+m.group(1)+']', s)
    s = re.sub(r'<[^>]+>', '', s)
    s = ihtml.unescape(s)
    s = re.sub(r'[ \t\u3000]+', ' ', s)
    s = re.sub(r'\n\s*\n+', '\n', s)
    return s.strip()

def int_or(v):
    v=(v or '').strip()
    m=re.search(r'-?\d+', v)
    return int(m.group()) if m else None

def main():
    c = sqlite3.connect(DB); c.row_factory = sqlite3.Row
    rows = c.execute('SELECT * FROM Content').fetchall()
    uni  = json.load(open(UNI, encoding='utf-8'))

    cards = {}
    dup_report = collections.Counter()
    for r in rows:
        code = (r['编号'] or '').strip()
        if not code: continue
        at = parse_attrs(r['属性'])
        cs = parse_cost(r['cost'])
        oth = r['其他'] or ''
        om = re.search(r'original\s*/\s*([^<\n]*)', oth)
        im = re.search(r'illust\s*/\s*([^<\n]*)', oth)
        rec = {
            'n': (r['卡名'] or '').strip(),
            't': code.split('-')[0],
            'jp_attr': at,
            'attr': [JP2EN[x] for x in at],
            'cost': [JP2EN[x] for x in cs],
            'ex': int_or(r['EX']) or 0,
            'ap': int_or(r['AP']), 'dp': int_or(r['DP']), 'sp': int_or(r['SP']),
            'eff': strip_html(r['效果']),
            'orig': (om.group(1).strip() if om else ''),
            'ill': (im.group(1).strip() if im else ''),
            'qa': strip_html(r['qa']),
        }
        if code in cards:
            dup_report[code] += 1
            # 合并: 保留信息更全的一条
            old = cards[code]
            if len(rec['eff']) > len(old['eff']): old['eff'] = rec['eff']
            if rec['ap'] is not None: old['ap'] = rec['ap']; old['dp']=rec['dp']; old['sp']=rec['sp']
            if not old['orig']: old['orig'] = rec['orig']
        else:
            cards[code] = rec

    # ---- 与 Unity 侧交叉验证属性枚举 ----
    base = {}
    for code, v in cards.items():
        b = re.match(r'^([A-Z]+-\d+)', code)
        if b: base.setdefault(b.group(1), v)
    xcheck = collections.defaultdict(collections.Counter)
    miss = 0
    for uid, uv in uni.items():
        m = re.match(r'^([A-Z]+-\d+)', uid)
        if not m: continue
        v = base.get(m.group(1))
        if not v or not v['attr']: miss += 1; continue
        ja = tuple(sorted(v['attr']))
        ua = tuple(sorted(['Star','Snow','Moon','Flower','Sky','Sun'][x] for x in uv['Attributes']))
        xcheck[ja][ua] += 1

    json.dump({'ver':2, 'cards':cards}, open(OUT,'w',encoding='utf-8'),
              ensure_ascii=False, separators=(',',':'))
    print('spider cards:', len(cards), '| 重复编号:', sum(dup_report.values()))
    print('交叉验证 (日文属性 -> Unity属性) :')
    agree = sum(cnt for ja,d in xcheck.items() for ua,cnt in d.items() if ja==ua)
    total = sum(cnt for ja,d in xcheck.items() for ua,cnt in d.items())
    for ja, d in sorted(xcheck.items(), key=lambda x:-sum(x[1].values()))[:12]:
        mark = '✓' if sum(v for k,v in d.items() if k==ja) else '✗'
        print(f'   {mark} {ja} -> {dict(d)}')
    print(f'一致率: {agree}/{total} = {agree*100//max(1,total)}%  (未匹配 {miss})')
    # 覆盖率
    for k in ['ap','eff','orig','ill','qa','cost']:
        n = sum(1 for v in cards.values() if v[k])
        print(f'   {k}: {n}/{len(cards)}')
if __name__=='__main__': main()
