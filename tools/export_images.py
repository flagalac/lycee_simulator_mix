import UnityPy, os, sys, time
ROOT=r'D:/Lycee Simulator/Lycee Simulator_Data/StreamingAssets/aa/StandaloneWindows64'
OUT=r'C:/Users/Flagalac/WorkBuddy/lycee_simulator_mix/web/cards'
files=[f for f in os.listdir(ROOT) if f.endswith('.bundle') and os.path.getsize(os.path.join(ROOT,f))>300000]
print('exporting',len(files),'card images',flush=True)
t0=time.time(); n=0; errs=[]
for f in files:
    try:
        env=UnityPy.load(os.path.join(ROOT,f))
        for obj in env.objects:
            if obj.type.name=='Texture2D':
                d=obj.read()
                d.image.convert('RGB').save(os.path.join(OUT,d.m_Name+'.jpg'),quality=88)
                n+=1
                break
    except Exception as e:
        errs.append((f,str(e)))
    if n%500==0 and n>0: print(n,flush=True)
print('DONE',n,'errs',len(errs),'secs',round(time.time()-t0,1),flush=True)
for e in errs[:10]: print(e)
