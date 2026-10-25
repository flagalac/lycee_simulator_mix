import UnityPy, os, json, collections
ROOT=r'D:/Lycee Simulator/Lycee Simulator_Data/StreamingAssets/aa/StandaloneWindows64'
files=[f for f in os.listdir(ROOT) if f.endswith('.bundle') and os.path.getsize(os.path.join(ROOT,f))<8000]
out={}; errs=[]; ct=collections.Counter(); exv=collections.Counter(); attr=collections.Counter(); kira=0
for i,f in enumerate(files):
    try:
        env=UnityPy.load(os.path.join(ROOT,f))
        for obj in env.objects:
            if obj.type.name=='MonoBehaviour':
                tt=obj.read_typetree()
                cid=tt.get('m_Name')
                out[cid]={'cardName':tt['cardName'],'cardType':tt['cardType'],
                          'Attributes':tt['Attributes'],'EX':tt['EX'],
                          'isKira':tt['isKiraCard'],'bundle':f}
                ct[tt['cardType']]+=1; exv[tt['EX']]+=1; kira+=tt['isKiraCard']
                for a in tt['Attributes']: attr[a]+=1
                break
    except Exception as e:
        errs.append((f,str(e)))
    if i%1000==0: print(i, flush=True)
json.dump(out, open('data/carddb.json','w',encoding='utf-8'), ensure_ascii=False)
print('CARDS',len(out),'ERRS',len(errs))
print('cardType dist',dict(ct))
print('EX dist',dict(exv))
print('attr dist',dict(sorted(attr.items())))
print('kira',kira)
