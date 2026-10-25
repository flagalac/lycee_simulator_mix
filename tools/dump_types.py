import dnfile
p=r'D:/Lycee Simulator/Lycee Simulator_Data/Managed/Assembly-CSharp.dll'
pe=dnfile.dnPE(p)
mt=pe.net.mdtables
def s(x):
    try: return str(x.value) if hasattr(x,'value') else str(x)
    except Exception: return str(x)
for t in mt.TypeDef.rows:
    name=s(t.TypeName); ns=s(t.TypeNamespace)
    if name.startswith('<') or '+<' in name: continue
    if ns.startswith('Photon') or ns.startswith('Emo') or ns.startswith('Bitpackers'): continue
    fields=[]
    try: fields=[s(f.row.Name) for f in t.FieldList]
    except Exception: pass
    meths=[]
    try: meths=[s(m.row.Name) for m in t.MethodList]
    except Exception: pass
    print(f'\n### {ns+"." if ns else ""}{name}')
    if fields: print('   F:', ', '.join(fields))
    ms=[m for m in meths if m not in ('.ctor','.cctor') and not m.startswith('<')]
    if ms: print('   M:', ', '.join(sorted(set(ms))))
