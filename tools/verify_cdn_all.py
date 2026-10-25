import json, re, urllib.request, concurrent.futures as cf, collections
CDN='https://moetcg-card.hkg.bcebos.com/lycee-img'
def url(cid):
    m=re.match(r'^([A-Z]+)-(\d+)([A-Z]*)$', cid)
    return f"{CDN}/{m.group(1).lower()}_{m.group(2)}{m.group(3)}_l.jpg" if m else None
cards=json.load(open('web/cards.json',encoding='utf-8'))['cards']
ids=[i for i in cards if url(i)]
def head(u):
    try:
        r=urllib.request.Request(u, method='HEAD')
        with urllib.request.urlopen(r, timeout=20) as f: return str(f.status)
    except Exception as e: return getattr(e,'code','ERR')
ok=0; bad=[]
with cf.ThreadPoolExecutor(32) as ex:
    for i,s in zip(ids, ex.map(lambda i: head(url(i)), ids)):
        if s=='200': ok+=1
        else: bad.append((i,s))
print(f'CDN 可用 {ok}/{len(ids)}  失败 {len(bad)}')
json.dump(bad, open('data/cdn_missing.json','w'), ensure_ascii=False)
for b in bad[:20]: print('  MISS', b)
