import UnityPy, os, json, random, collections
ROOT=r'D:/Lycee Simulator/Lycee Simulator_Data/StreamingAssets/aa/StandaloneWindows64'
files=[f for f in os.listdir(ROOT) if f.endswith('.bundle')]
small=[f for f in files if os.path.getsize(os.path.join(ROOT,f))<8000]
print('total bundles',len(files),'small(=CardAsset?)',len(small))
random.seed(1)
sample=random.sample(small,120)
schema=collections.Counter(); rows=[]
for f in sample:
    try:
        env=UnityPy.load(os.path.join(ROOT,f))
        for obj in env.objects:
            if obj.type.name=='MonoBehaviour':
                tt=obj.read_typetree()
                keys=tuple(sorted(k for k in tt if not k.startswith('m_')))
                schema[keys]+=1
                rows.append({k:tt[k] for k in keys})
                break
    except Exception as e:
        print('ERR',f,e)
print()
print('=== schema variants ===')
for k,v in schema.most_common():
    print(' ',v,'x',k)
print()
print('=== sample rows ===')
for r in rows[:20]: print(' ',json.dumps(r,ensure_ascii=False))
json.dump(rows,open('tools/sample_120.json','w'),ensure_ascii=False,indent=1)
