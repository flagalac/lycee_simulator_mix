import json, re, urllib.request, concurrent.futures as cf, collections
CDN='https://moetcg-card.hkg.bcebos.com/lycee-img'
def url(cid):
    m=re.match(r'^([A-Z]+)-(\d+)([A-Z]*)$', cid)
    if not m: return None
    return f"{CDN}/{m.group(1).lower()}_{m.group(2)}{m.group(3)}_l.jpg"
cards=json.load(open('web/cards.json',encoding='utf-8'))['cards']
ids=list(cards)
def head(u):
    if not u: return 'BADID'
    try:
        r=urllib.request.Request(u, method='HEAD')
        with urllib.request.urlopen(r, timeout=15) as f: return str(f.status)
    except Exception as e:
        return getattr(e,'code',str(e)[:12])
# 先验证具体几个
for cid in ['CH-5629B','CH-4426B','CH-0001C','EV-0639','AR-0114','CH-0003']:
    u=url(cid); print(f'  {cid} -> {u.split("/")[-1]} : {head(u)}')
print()
sample=ids[:60]
with cf.ThreadPoolExecutor(20) as ex:
    res=list(ex.map(lambda i: head(url(i)), sample))
print('抽样 60 张 CDN 状态:', collections.Counter(res))
