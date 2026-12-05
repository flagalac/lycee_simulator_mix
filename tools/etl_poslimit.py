#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/etl_poslimit.py —— 从 SpiderResult.db3 提取「登場制限」6 格点阵。

数据源：D:/SpiderResult.db3 → Content 表 → 编号 / 位置HTML 列。

关键口径（2026-12-05 取证修正）：
  cr_icon_j_NNb.gif = 红点 = 可登场
  cr_icon_j_N.gif   = 白点 = 不可登场
  N=01..03 → G/H/I（AF 左中右）；N=04..06 → J/K/L（DF 左中右）

输出 data/card_poslimit.json:
  { "CH-5208K": "RRR/wRw", ... }

用法：
  python tools/etl_poslimit.py                 # 全量提取并写入
  python tools/etl_poslimit.py --verify        # 只校验 Golden + 已落盘文件，不写
  LYCEE_SPIDER_DB=/path/to/db3 python tools/etl_poslimit.py
"""
import json
import os
import re
import sqlite3
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = Path(r"D:\SpiderResult.db3")
OUT = ROOT / "data" / "card_poslimit.json"
CARDS_JSON = ROOT / "web" / "cards.json"

ICON_RE = re.compile(r'cr_icon_j_(\d{2})(b?)\.gif', re.I)
GOLDEN = {
    "CH-5208K": "RRR/wRw",
    "CH-5207A": "RRR/wRw",
    "CH-3921": "www/RRR",
    "CH-3229": "RwR/RwR",
    "CH-3228": "RRR/wRw",
    "CH-4626": "RRR/RwR",
}


def parse_pos(html):
    """返回 'RRR/wRw'；不足 6 格或图标序号异常返回 None。"""
    cells = [None] * 6
    for num, red in ICON_RE.findall(html or ""):
        i = int(num) - 1
        if 0 <= i < 6:
            cells[i] = "R" if red else "w"
    if any(c is None for c in cells):
        return None
    return "".join(cells[:3]) + "/" + "".join(cells[3:])


def load_from_db(db_path):
    if not db_path.exists():
        raise SystemExit(f"[fatal] DB 不存在：{db_path}")
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        cur = con.cursor()
        cur.execute("SELECT * FROM Content")
        cols = [d[0] for d in cur.description]
        i_no = cols.index("编号")
        i_pos = cols.index("位置HTML")
        out = {}
        skipped = 0
        total = 0
        for row in cur:
            total += 1
            cid = str(row[i_no] or "").strip()
            pat = parse_pos(row[i_pos])
            if cid and pat:
                out[cid] = pat
            else:
                skipped += 1
        return out, total, skipped
    finally:
        con.close()


def check_golden(data):
    bad = [(cid, want, data.get(cid)) for cid, want in GOLDEN.items() if data.get(cid) != want]
    return bad


def coverage(data):
    if not CARDS_JSON.exists():
        return None
    raw = json.loads(CARDS_JSON.read_text(encoding="utf-8"))
    if isinstance(raw, dict):
        # cards.json 顶层是 {ver, attr, cards:<id -> card>}
        ids = set((raw.get("cards") or {}).keys()) if isinstance(raw.get("cards"), dict) else set(raw.keys())
    elif isinstance(raw, list):
        ids = set()
        for c in raw:
            if isinstance(c, dict):
                v = c.get("cid") or c.get("id") or c.get("cardId")
                if v:
                    ids.add(str(v))
    else:
        return None
    have = ids & set(data)
    missing = sorted(ids - set(data))
    return {
        "cards": len(ids),
        "covered": len(have),
        "missing": len(missing),
        "missing_sample": missing[:12],
    }


def main():
    args = sys.argv[1:]
    verify_only = "--verify" in args
    db_path = DEFAULT_DB
    if "--db" in args:
        db_path = Path(args[args.index("--db") + 1]).expanduser().resolve()
    else:
        env = os.environ.get("LYCEE_SPIDER_DB")
        if env:
            db_path = Path(env).expanduser().resolve()

    data, total, skipped = load_from_db(db_path)
    bad = check_golden(data)
    print(f"DB 行 {total} · 解析 {len(data)} · 跳过 {skipped}")
    print("Golden:", "OK" if not bad else f"FAIL {bad}")
    cov = coverage(data)
    if cov:
        print("覆盖率: {covered}/{cards}（缺 {missing}）样例={missing_sample}".format(**cov))
    print("分布 Top10:")
    for k, v in Counter(data.values()).most_common(10):
        print(f"  {k:<8} {v:>5}")

    if bad:
        return 1
    if verify_only:
        if not OUT.exists():
            print(f"[verify] 未找到 {OUT}")
            return 1
        disk = json.loads(OUT.read_text(encoding="utf-8"))
        if disk != data:
            print("[verify] 已落盘文件与 DB 提取结果不一致")
            return 1
        print("[verify] 已落盘文件一致")
        return 0

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        json.dumps(data, ensure_ascii=False, indent=0, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    print("已写入", OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
