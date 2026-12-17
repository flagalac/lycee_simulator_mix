#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/etl_sex.py —— 从 SpiderResult.db3 的「性別」格回填 cards.json 的 sex 字段。

数据源：D:/SpiderResult.db3 → Content 表：
  - 内容列 HTML 里的 <td>性別　♀/♂/♂♀</td>
  - qa 列（辅）+ tools/_faq_dump.txt 全量 FAQ（辅）：只用来对「性別」为空白的卡做人工/FAQ 核查

口径（Master 2026-12-17 裁决）：
  ♀   → "female"
  ♂   → "male"
  ♂♀  → "both"（卡面「性別：男女」；FAQ 未裁定是否计入男性/女性 → 求值侧回退 manual）
  空白 → 扫一遍 FAQ；FAQ 没有写明的按「无性别」→ "none"
  CH-5613B（不在采集库）→ 人工确认 "female"
  FAQ 勘误覆写（采集库未跟进的旧文本）：CH-3310 → both、CH-3472 → male
  非 CH 卡不写 sex（不适用）

写 web/cards.json（只给 t=='CH' 的卡补 sex，其他字段与序列化风格不变）。

用法：
  python tools/etl_sex.py            # 写入 cards.json
  python tools/etl_sex.py --verify   # 只校验不写
"""
import json
import os
import re
import sqlite3
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = Path(os.environ.get('LYCEE_SPIDER_DB', r'D:\SpiderResult.db3'))
CARDS_JSON = ROOT / 'web' / 'cards.json'
FAQ_DUMP = ROOT / 'tools' / '_faq_dump.txt'

SEX_CELL = re.compile(r'性別\u3000([^<]*)</td>')
MAP = {'♀': 'female', '♂': 'male', '♂♀': 'both'}
MANUAL = {'CH-5613B': 'female'}          # 人工确认（不在采集库）
# tools/_faq_dump.txt 官方勘误但采集库「内容」仍留旧值：
#   R1181 CH-3310 デネブ＆セネカ 性別：女 → 性別：男女（2011-08-04）
#   R1192 CH-3472 桜庭 優       性別：女 → 性別：男  （2011-07-11）
ERRATA = {'CH-3310': 'both', 'CH-3472': 'male'}
FAQ_GENDER = re.compile(r'性別|男性|女性|♂|♀')


def read_db():
    con = sqlite3.connect(str(DB))
    out = {}
    for cid, html, qa in con.execute('SELECT 编号, 内容, qa FROM Content'):
        m = SEX_CELL.search(html or '')
        out[cid] = (m.group(1).strip() if m else '', qa or '')
    return out


def scan_faq(blank_names, cards):
    """在空白「性別」的卡里扫 FAQ 是否写明性别；返回可疑命中（需人工）。"""
    if not FAQ_DUMP.is_file():
        return []
    text = FAQ_DUMP.read_text(encoding='utf-8', errors='replace')
    hits = []
    for cid, name in blank_names:
        for m in re.finditer(re.escape(name), text):
            seg = text[max(0, m.start() - 120):m.end() + 120]
            if FAQ_GENDER.search(seg):
                hits.append((cid, name, seg.replace('\n', ' ')[:200]))
                break
    return hits


def main():
    verify_only = '--verify' in sys.argv
    cards = json.loads(CARDS_JSON.read_text(encoding='utf-8'))['cards']
    db = read_db()

    ch = [k for k, v in cards.items() if v.get('t') == 'CH']
    counts = Counter()
    blanks = []
    changes = []

    for cid in ch:
        c = cards[cid]
        if cid in MANUAL:
            sex = MANUAL[cid]
        elif cid in ERRATA:
            sex = ERRATA[cid]
        else:
            raw = db.get(cid, ('', ''))[0]
            if raw in MAP:
                sex = MAP[raw]
            elif raw == '':
                sex = 'none'            # 空白 + FAQ 无载 → 无性别
                blanks.append((cid, c.get('n', '')))
            else:
                raise SystemExit(f'未知性別值 {cid!r}: {raw!r}')
        counts[sex] += 1
        if c.get('sex') != sex:
            changes.append((cid, sex))

    hits = scan_faq(blanks, cards)
    print(f'CH 卡 {len(ch)}：' + ' · '.join(f'{k}={v}' for k, v in sorted(counts.items())))
    print(f'空白按无性别 {len(blanks)} 张；FAQ 性别命中 {len(hits)} 条')
    for h in hits[:10]:
        print('  FAQ-HIT', h)
    print(f'需更新 sex: {len(changes)} 张')
    if verify_only:
        return

    for cid, sex in changes:
        cards[cid]['sex'] = sex

    # 以原文件的顶层键顺序重写，避免无谓 diff
    orig = json.loads(CARDS_JSON.read_text(encoding='utf-8'))
    order = list(orig.keys())
    payload = {k: (cards if k == 'cards' else orig[k]) for k in order}
    CARDS_JSON.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print('已写入', CARDS_JSON)


if __name__ == '__main__':
    main()
