# -*- coding: utf-8 -*-
"""Merge per-chunk notes into the final structured notebook."""
import re, os, json

NOTES = 'tools/_faq_notes'
OUT = 'docs/07-老Lycee-FAQ结构化笔记.md'

# ---- 1. load chapters from all chunk notes, in file order ----
chapters = []  # (raw_text_lines,)
for i in range(1, 15):
    p = f'{NOTES}/notes_{i:02d}.md'
    txt = open(p, encoding='utf-8').read()
    blocks = re.split(r'(?m)^## ', txt)
    head = blocks[0]
    if head.strip():
        raise SystemExit(f'unexpected head in {p}: {head[:80]!r}')
    for b in blocks[1:]:
        name = b.split('\n', 1)[0].strip()
        body = b.split('\n', 1)[1] if '\n' in b else ''
        chapters.append((name, body.rstrip()))

# ---- 2. demote heading levels by one ----
def demote(body):
    out = []
    for ln in body.split('\n'):
        if ln.startswith('### '):
            ln = '#' + ln
        out.append(ln)
    return '\n'.join(out)

GROUPS = [
    ('CH', '二、キャラクターカード（角色卡）ＣＨ',
     '按卡号由小到大。绝大多数条目是「对象如何取／使用代償何时支付／対応（连锁响应）插在哪里」三类问题的个案裁定。'),
    ('EV', '三、イベントカード（事件卡）ＥＶ',
     '事件卡裁定集中在「コストとして宣言する」（作为代价宣言）与「対応宣言时机」，多张卡反复出现同类问答。'),
    ('IT', '四、アイテムカード（物品卡）ＩＴ',
     '围绕「装备条件／装备后离场或移动时的处理／一件装备的叠加」展开。'),
    ('AR', '五、エリアカード（区域卡）ＡＲ',
     '条目最少，主要是对フィールド（场格）状态的持续影响与「何时失去效力」。'),
    ('通用主题', '六、通用主题（文末按日文主题词分组）',
     '整份文档中最接近「通用规则」的部分，建议优先通读；其中混入少量抽奖卡活动事务问答，已逐条标注。'),
]

lines = []
used = set()
for pref, gtitle, gnote in GROUPS:
    lines.append(f'\n---\n\n## {gtitle}\n')
    lines.append(f'\n> 章节说明：{gnote}\n')
    for name, body in chapters:
        key = '通用主题' if name.startswith('通用主题') else name.split('-')[0]
        if key != pref:
            continue
        used.add(name)
        title = name.replace('通用主题：', '')
        lines.append(f'\n### {title}\n')
        lines.append('\n' + demote(body) + '\n')
missing = [n for n, _ in chapters if n not in used]
assert not missing, missing

# ---- 3. assemble ----
head = open('tools/_faq_head.md', encoding='utf-8').read()
doc = head + ''.join(lines)

# ---- 4. appendix: collect 待确认 ----
items = []
cur_ch, cur_card = '', ''
body_start = doc.find('## 二、')
for ln in doc[body_start:].split('\n'):
    if ln.startswith('### '):
        cur_ch = ln[4:].strip()
        cur_card = ''
    elif ln.startswith('#### '):
        cur_card = ln[5:].strip()
    elif '⚠️ 待确认' in ln:
        txt = ln.strip().lstrip('- ').replace('⚠️ 待确认：', '').strip()
        items.append((cur_ch, cur_card, txt))

if items:
    doc += '\n\n---\n\n## 附录：⚠️ 待确认／矛盾点索引\n\n'
    doc += f'> 共 {len(items)} 处，按正文出现顺序汇总，便于集中复核。\n\n'
    doc += '| 章节 | 卡号／卡名 | 待确认内容 |\n|---|---|---|\n'
    for ch, card, t in items:
        t = t.replace('|', '／').replace('\n', ' ')
        doc += f'| {ch} | {card or "—"} | {t} |\n'

os.makedirs('docs', exist_ok=True)
open(OUT, 'w', encoding='utf-8').write(doc)
print('WROTE', OUT, len(doc), 'chars')
print('chapters', len(chapters), '待确认', len(items))
