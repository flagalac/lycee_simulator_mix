# -*- coding: utf-8 -*-
"""Split FAQ dump into chapter-aligned chunk files for parallel note-taking."""
import re, os, json

SRC = 'tools/_faq_dump.txt'
OUT = 'tools/_faq_chunks'
os.makedirs(OUT, exist_ok=True)

rows = []
for line in open(SRC, encoding='utf-8').read().split('\n'):
    if not line.strip():
        continue
    p = line.split('\t')
    d = {}
    for c in p[1:]:
        k, _, v = c.partition('=')
        d[k[0]] = v
    rows.append((p[0], d))

data = rows[1:]  # drop header


def chapter_of(d):
    a = d.get('A', '')
    m = re.match(r'^(CH|EV|IT|AR)-(\d{4})', a)
    if m:
        return f'{m.group(1)}-{m.group(2)[:2]}xx番台'
    return '通用主题：' + a


chapters = []
for r, d in data:
    key = chapter_of(d)
    if not chapters or chapters[-1]['key'] != key:
        chapters.append({'key': key, 'rows': []})
    chapters[-1]['rows'].append((r, d))

# merge tiny adjacent topic chapters is NOT allowed (keep FAQ order) -> just list
for c in chapters:
    c['chars'] = sum(len(x[1].get('C', '')) + len(x[1].get('D', '')) for x in c['rows'])

# pack chapters into chunks ~22k chars
chunks = []
cur, curc = [], 0
for c in chapters:
    if cur and curc + c['chars'] > 22000:
        chunks.append(cur)
        cur, curc = [], 0
    cur.append(c)
    curc += c['chars']
if cur:
    chunks.append(cur)

manifest = []
for i, chs in enumerate(chunks, 1):
    path = f'{OUT}/chunk_{i:02d}.txt'
    with open(path, 'w', encoding='utf-8') as f:
        for c in chs:
            f.write(f'<<<CHAPTER {c["key"]}>>>\n')
            for r, d in c['rows']:
                f.write(f'<{r}> A={d.get("A","")} | B={d.get("B","")} | E={d.get("E","")} | F={d.get("F","")}\n')
                f.write(f'  C: {d.get("C","")}\n')
                f.write(f'  D: {d.get("D","")}\n')
    manifest.append({'chunk': i, 'file': path, 'chapters': [c['key'] for c in chs],
                     'rows': sum(len(c['rows']) for c in chs),
                     'chars': sum(c['chars'] for c in chs)})

json.dump(manifest, open(f'{OUT}/manifest.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
for m in manifest:
    print(m['chunk'], m['rows'], m['chars'], '|', ', '.join(m['chapters']))
print('TOTAL rows', sum(m['rows'] for m in manifest))
