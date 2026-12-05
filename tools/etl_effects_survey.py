#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""T-028 · LYCEE OVERTURE 全卡池效果文本普查（只读 → 三档分类 → 报告用 JSON）

只读 web/cards.json，把每张卡的 eff（日文效果原文）按「纯文本特征」判成四档：

    auto    单一路径、无选择词、无前置代价、数量确定、每个子句都有具体动作
    choice  含选择词（好きな / 選ぶ / 対象 / １枚選び / 好きな数 / 指定 / 選択 / または / いずれか）
    unknown 其余非空文本（含前置代价、可变数量、条件触发、无动作描述、结构噪声）
    empty   效果文本为空 / 缺失（单独一栏，不混进 unknown）

本脚本**不做可执行 AST**（那是 T-027 的 server/rules/ast.php）。
它的数字是「文本特征普查」的分母，不是解析器命中率。

用法：
    E:\\Programs\\Python\\Python312\\python.exe tools/etl_effects_survey.py

幂等：不写时间戳、不依赖随机以外的外部状态（抽样用固定 seed）。
若存在未分类的卡 → 打印前 20 个到 stderr 并 exit 1。
"""

import collections
import json
import os
import random
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "web", "cards.json")
DST = os.path.join(ROOT, "data", "effects_survey.json")

# 卡池张数（T-028 任务卡给的期望值；实测不符只报实数，脚本不做断言失败）
POOL_EXPECTED = 9728
SAMPLE_SEED = 20261206
SAMPLE_PER_TIER = 10

# ---------------------------------------------------------------- 归一化

RE_NOTE_LINE = re.compile(r"^[ \u3000]*\u203b.*$", re.M)  # 「※補足 …」整行
RE_PAREN = re.compile(r"\uff08[^\uff09]*\uff09")            # （１ターンに１回まで使用可能）
RE_SPACES = re.compile(r"[ \u3000]+")


def normalize(raw):
    """去注释行 / 去圆括号内的使用限制 / 折叠空白。返回用于判据的正文。"""
    t = raw.replace("\r\n", "\n").replace("\r", "\n")
    t = RE_NOTE_LINE.sub("", t)
    t = RE_PAREN.sub("", t)
    t = RE_SPACES.sub(" ", t)
    return t.strip()


def split_clauses(text):
    """按「。」与换行切子句，但不切 [] 与 「」 内部（例：[デッキ・ボーナス:…破棄する。]）。"""
    out, buf = [], []
    depth = 0
    for ch in text:
        if ch in "[「":
            depth += 1
        elif ch in "]」":
            depth = max(0, depth - 1)
        if depth == 0 and (ch == "\u3002" or ch == "\n"):
            seg = "".join(buf).strip()
            if seg:
                out.append(seg)
            buf = []
            continue
        buf.append(ch)
    seg = "".join(buf).strip()
    if seg:
        out.append(seg)
    return out


# ---------------------------------------------------------------- 判据表

# 选择词：命中即 choice（choice 永不自动结算，任何放宽都不会让它变 auto）
CHOICE_TOKENS = [
    ("\u597d\u304d\u306a", r"\u597d\u304d\u306a"),                  # すきな
    ("\u9078\u3076", r"\u9078(?:\u3076|\u3073|\u3093\u3067)"),      # えらぶ/えらび/えらんで
    ("\u5bfe\u8c61", r"\u5bfe\u8c61"),                              # たいしょう
    ("\uff11\u679a\u9078\u3073", r"\uff11\u679a\u9078\u3073"),
    ("\u597d\u304d\u306a\u6570", r"\u597d\u304d\u306a\u6570"),
    ("\u6307\u5b9a\u3059\u308b", r"\u6307\u5b9a\u3059\u308b"),      # を指定する（「〜に指定したとき」不在此列）
    ("\u9078\u629e", r"\u9078\u629e"),
    ("\u307e\u305f\u306f", r"\u307e\u305f\u306f"),                  # または（二分支）
    ("\u3044\u305a\u308c\u304b", r"\u3044\u305a\u308c\u304b"),
]

# 前置代价标识：命中即不能算 auto（[0] 单列为「代价行」，见下）
COST_TOKENS = [
    ("[T]", r"\[T\]"),
    ("\u3053\u306e\u30ad\u30e3\u30e9\u3092\u6a2a\u306b\u7f6e\u304f", r"\u3053\u306e\u30ad\u30e3\u30e9\u3092\u6a2a\u306b\u7f6e\u304f"),
    ("\u30b3\u30b9\u30c8\u3068\u3057\u3066\u5ba3\u8a00\u3059\u308b", r"\u30b3\u30b9\u30c8\s*\u3068\u3057\u3066\s*\u5ba3\u8a00\u3059\u308b"),
    ("\u3092\u652f\u6255\u3046", r"\u3092\u652f\u6255\u3046"),      # を支払う（资源支付）
]
RE_COST_LINE_ZERO = re.compile(r"\[0\]")  # 卡面格式里的「代价 0」行
# 属性代价行：[花][花] / [宙][宙][宙][宙] 单列成行，或正文以属性代价串开头（后面必须跟空格/结尾）
RE_COST_LINE_ATTR = re.compile(r"(?:\[[^\[\]:：]{1,4}\])+\s")
RE_PURE_ATTR = re.compile(r"^(?:\[[^\[\]:：]{1,4}\])+$")

# 可变数量：数量不由文本确定 → 不能算 auto
VAR_TOKENS = [
    ("\u6570\u3060\u3051", r"\u6570\u3060\u3051"),
    ("\u306e\u6570", r"\u306e\u6570"),
    ("\u679a\u6570", r"\u679a\u6570"),
]

# 条件 / 触发：AST v1 没有条件节点（docs/29 §4），一律降级
COND_TOKENS = [
    ("\u5834\u5408", r"\u5834\u5408"),
    ("\u3068\u304d", r"\u3068\u304d"),
    ("\u306a\u3089", r"\u306a\u3089"),
    ("\u305f\u3089", r"\u305f\u3089"),
]

# 具体动作词表：子句必须至少命中一个才算「可枚举的步骤」
ACTION_TERMS = [
        "\u30c9\u30ed\u30fc",       # ドロー
        "\u7834\u68c4",             # 破棄
        "\u767b\u5834",             # 登場
        "\u914d\u7f6e",             # 配置
        "\u79fb\u52d5",             # 移動
        "\u623b\u3059",             # 戻す
        "\u53d6\u308a\u9664",       # 取り除く
        "\u5165\u308c\u308b",       # 入れる
        "\u5f97\u308b",             # 得る
        "\u52a0\u3048\u308b",       # 加える
        "\u306b\u3059\u308b",       # 〜にする（状態変更）
        "\u652f\u6255",             # 支払
        "\u7f6e\u304f",             # 置く
        "\u30b2\u30fc\u30e0\u304b\u3089",
        "\u5931\u308f\u308c\u308b",  # 失われる
        "\u4f7f\u7528\u3059\u308b",  # 使用する
        "\u5ba3\u8a00",             # 宣言
        "\u5f37\u5236",             # 強制
        # 数值修正（本作最高频的具体效果：ＡＰ／ＤＰ／ＳＰ ±N）
        "\uff21\uff30[\uff0b\uff0d\u30fc+\\-]",
        "\uff24\uff30[\uff0b\uff0d\u30fc+\\-]",
        "\uff33\uff30[\uff0b\uff0d\u30fc+\\-]",
        # 状态 / 能力操作
        "\u30c0\u30a6\u30f3",       # ダウン
        "\u516c\u958b",             # 公開
        "\u898b\u308b",             # 見る
        "\u30b7\u30e3\u30c3\u30d5\u30eb",
        "\u5165\u308c\u66ff\u3048",  # 入れ替え
        "\u88c5\u5099",             # 装備
        "\u5931\u3046",             # 失う
        "\u4e2d\u65ad",             # 中断
        "\u6557\u5317",             # 敗北
        "\u4e0a\u304c\u308b",       # 上がる
        "\u4e0b\u304c\u308b",       # 下がる
        "\u306b\u306a\u308b",       # 〜になる（状態変化）
]
ACTION_RE = re.compile("|".join(ACTION_TERMS))

TIER_ORDER = ["auto", "choice", "unknown", "empty"]

# 能力名标题行：卡面把「ブースト」「デッキ・ボーナス」「猫っかぶり」这类能力名单独排成一行。
# 它们不含动作、不含数字、不含括号记号、≤12 字 → 判为标题，不参与子句判据。
# （实测 8180 张非空 CH 里 8119 张含此类行，不排除的话 CH 永远进不了 auto。）
RE_DIGIT = re.compile(r"[0-9０-９]")
BRACKET_CHARS = "[]［］「」〈〉【】：:"


def header_like(seg):
    if len(seg) > 12 or RE_DIGIT.search(seg):
        return False
    if any(ch in BRACKET_CHARS for ch in seg):
        return False
    if ACTION_RE.search(seg):
        return False
    if _first(COST_TOKENS, seg) or _first(CHOICE_TOKENS, seg):
        return False
    return True


def _first(tokens, text):
    for label, pat in tokens:
        if re.search(pat, text):
            return label
    return None


def classify(eff, relax=frozenset()):
    """返回 (tier, why, flags)。relax 用于报告里的「放宽阶梯」，主结果不传。"""
    raw = eff if isinstance(eff, str) else ""
    if not raw.strip():
        return "empty", "empty: no effect text", []

    text = normalize(raw)
    if not text:
        return "unknown", "note-only: 归一化后无正文", ["note-only"]

    flags = []

    segs_all = split_clauses(text)
    if "keep_header" in relax:
        segs = segs_all
    else:
        segs = [s for s in segs_all if not header_like(s)]
        if len(segs) != len(segs_all):
            flags.append("header-line:%d" % (len(segs_all) - len(segs)))
        if not segs:
            return "unknown", "header-only: 只剩能力名标题", flags

    text = " ".join(segs)

    choice_hit = _first(
        [t for t in CHOICE_TOKENS if not ("no_taisho" in relax and t[0] == "\u5bfe\u8c61")],
        text,
    )
    if choice_hit:
        return "choice", "choice: " + choice_hit, ["choice:" + choice_hit]

    cost_hit = _first(COST_TOKENS, text)
    if cost_hit:
        flags.append("cost:" + cost_hit)
        if "cost" not in relax:
            return "unknown", "cost: " + cost_hit, flags

    if RE_COST_LINE_ZERO.search(text):
        flags.append("cost-line:[0]")
        if "zeroline" not in relax:
            return "unknown", "cost-line: [0]", flags

    if RE_COST_LINE_ATTR.match(text) or any(RE_PURE_ATTR.match(s) for s in segs):
        flags.append("cost-line:[attr]")
        if "zeroline" not in relax:
            return "unknown", "cost-line: [attr]", flags

    var_hit = _first(VAR_TOKENS, text)
    if var_hit:
        flags.append("variable:" + var_hit)
        if "var" not in relax:
            return "unknown", "variable: " + var_hit, flags

    cond_hit = _first(COND_TOKENS, text)
    if cond_hit:
        flags.append("cond:" + cond_hit)
        if "cond" not in relax:
            return "unknown", "conditional: " + cond_hit, flags

    noact = [s for s in segs if not ACTION_RE.search(s)]
    if noact:
        head = noact[0][:24]
        return "unknown", "no-action-clause: " + head, flags + ["no-action"]

    return "auto", "auto: %d clause(s), single-path" % len(segs), flags + ["auto"]


# ---------------------------------------------------------------- 主流程

def main():
    with open(SRC, "r", encoding="utf-8") as f:
        pool = json.load(f)
    cards = pool["cards"]

    results = {}
    unclassified = []
    header_cards = 0

    for cid in cards:
        card = cards[cid]
        tier, why, flags = classify(card.get("eff"))
        if tier not in TIER_ORDER:
            unclassified.append(cid)
            continue
        if any(f.startswith("header-line") for f in flags):
            header_cards += 1
        results[cid] = {
            "t": card.get("t"),
            "tier": tier,
            "why": why,
            "flags": flags,
        }

    if unclassified:
        sys.stderr.write("UNCLASSIFIED %d cards, first 20:\n" % len(unclassified))
        for cid in unclassified[:20]:
            sys.stderr.write("  %s\n" % cid)
        sys.exit(1)

    total = len(cards)
    counts = collections.Counter(r["tier"] for r in results.values())
    for t in TIER_ORDER:
        counts.setdefault(t, 0)

    types = sorted({(r["t"] or "?") for r in results.values()})
    by_type = {}
    for ty in types:
        sub = [r for r in results.values() if (r["t"] or "?") == ty]
        row = collections.Counter(s["tier"] for s in sub)
        by_type[ty] = {"total": len(sub), **{t: row.get(t, 0) for t in TIER_ORDER}}

    # why 分布（保留后缀，报告用；受控词表所以取值有限）
    why_hist = collections.Counter(r["why"] for r in results.values())

    # 放宽阶梯：每加一级放宽，auto 会多出多少（第三期投入依据）
    ladder = []
    stages = [
        ("A: keeplines (raw)", frozenset({"keep_header"})),
        ("B: PRIMARY", frozenset()),
        ("C: +ignore cost lines", frozenset({"zeroline"})),
        ("D: +ignore conditional", frozenset({"zeroline", "cond"})),
        ("E: +ignore variable qty", frozenset({"zeroline", "cond", "var"})),
        ("F: +ignore real cost", frozenset({"zeroline", "cond", "var", "cost"})),
    ]
    prev = None
    for name, relax in stages:
        n = sum(1 for cid, card in cards.items()
                if classify(card.get("eff"), relax)[0] == "auto")
        ladder.append({
            "stage": name,
            "auto": n,
            "share_pct": round(100.0 * n / total, 2),
            "delta_vs_prev": None if prev is None else n - prev,
        })
        prev = n

    # 敏感度：若「対象」不算选择词（它也可能只是引用既有对象），choice 档会掉多少
    choice_no_taisho = sum(1 for cid, card in cards.items()
                           if classify(card.get("eff"), frozenset({"no_taisho"}))[0] == "choice")
    sensitivity = {
        "choice_if_taisho_not_choice_token": choice_no_taisho,
        "choice_delta": counts["choice"] - choice_no_taisho,
    }

    # 卡组估算：60 张 × 分档占比（按类型加权，EV 占比做敏感度）
    p = {t: (counts[t] / total) for t in TIER_ORDER}
    p_type = {}
    for ty in types:
        row = by_type[ty]
        p_type[ty] = {t: (row[t] / row["total"] if row["total"] else 0.0) for t in TIER_ORDER}

    # 非 EV 部分按卡池内 CH/IT/AR 的相对份额摊分
    non_ev = [ty for ty in types if ty != "EV"] or types
    non_ev_total = sum(by_type[ty]["total"] for ty in non_ev) or 1
    non_ev_mix = {ty: by_type[ty]["total"] / non_ev_total for ty in non_ev}

    def share_at_ev(e):
        s = 0.0
        for ty in non_ev:
            s += (1.0 - e) * non_ev_mix[ty] * p_type[ty]["auto"]
        if "EV" in p_type:
            s += e * p_type["EV"]["auto"]
        return s

    ev_curve = []
    for e in (0.0, 0.1, 0.2, 0.3, 0.4, 0.5):
        share = share_at_ev(e)
        ev_curve.append({
            "ev_share": e,
            "auto_share_pct": round(100.0 * share, 2),
            "auto_cards_per_60": round(60.0 * share, 2),
        })

    auto_type_shares = {ty: p_type[ty]["auto"] for ty in types}
    est = {
        "deck_size": 60,
        "pool_share_baseline": {
            "auto_share_pct": round(100.0 * p["auto"], 4),
            "auto_cards_per_60": round(60.0 * p["auto"], 2),
        },
        "per_type_auto_share_pct": {ty: round(100.0 * v, 2) for ty, v in auto_type_shares.items()},
        "ev_ratio_curve": ev_curve,
        "bounds_per_60": {
            "min_all_one_type": round(60.0 * min(auto_type_shares.values()), 2),
            "max_all_one_type": round(60.0 * max(auto_type_shares.values()), 2),
        },
    }

    # 分层抽样 30 张（固定 seed，可复现）
    rng = random.Random(SAMPLE_SEED)
    samples = []
    for tier in ("auto", "choice", "unknown"):
        pool_ids = sorted(cid for cid, r in results.items() if r["tier"] == tier)
        take = min(SAMPLE_PER_TIER, len(pool_ids))
        for cid in sorted(rng.sample(pool_ids, take)):
            raw = (cards[cid].get("eff") or "").replace("\r\n", "\n").replace("\n", " / ")
            raw = re.sub(r"\s+", " ", raw).strip()
            samples.append({
                "cid": cid,
                "t": cards[cid].get("t"),
                "tier": tier,
                "why": results[cid]["why"],
                "eff_trunc": raw[:80],
            })
    samples.sort(key=lambda s: (["auto", "choice", "unknown"].index(s["tier"]), s["cid"]))

    doc = {
        "_meta": {
            "task": "T-028",
            "generator": "tools/etl_effects_survey.py",
            "source": "web/cards.json",
            "schema": "{cid: {t, tier, why, flags}}",
            "pool_expected": POOL_EXPECTED,
            "pool_actual": total,
            "unclassified": 0,
            "tier_defs": {
                "auto": "single-path, no choice word, no cost marker, deterministic quantity, every clause has a concrete action",
                "choice": "contains a choice token; never auto-resolved",
                "unknown": "everything else non-empty (cost / variable qty / conditional / descriptive / structural noise)",
                "empty": "effect text empty or missing",
            },
            "tokens": {
                "choice": [lab for lab, _ in CHOICE_TOKENS],
                "cost": [lab for lab, _ in COST_TOKENS] + ["[0] cost line", "[attr] cost line"],
                "variable": [lab for lab, _ in VAR_TOKENS],
                "conditional": [lab for lab, _ in COND_TOKENS],
                "action_lexicon": ACTION_TERMS,
            },
            "normalization": [
                "strip ※... note lines",
                "strip （...） parentheticals (usage limits)",
                "collapse spaces; split clauses on 。 / newline, not inside [] or 「」",
                "drop header-like lines (ability names: no action / no digit / no bracket / <=12 chars)",
            ],
            "header_line_cards": header_cards,
            "counts": {t: counts[t] for t in TIER_ORDER},
            "shares_pct": {t: round(100.0 * counts[t] / total, 4) for t in TIER_ORDER},
            "by_type": by_type,
            "why_hist": dict(sorted(why_hist.items(), key=lambda kv: (-kv[1], kv[0]))),
            "relax_ladder": ladder,
            "sensitivity": sensitivity,
            "deck_estimate": est,
            "sample_seed": SAMPLE_SEED,
            "samples": samples,
            "disclaimer": "本报告是文本特征普查，不是 ast.php 的解析命中率。",
        },
        "cards": results,
    }

    os.makedirs(os.path.dirname(DST), exist_ok=True)
    with open(DST, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write("\n")

    # ---- stdout：纯数字汇总（ASCII 标签，避免 Windows 控制台编码问题）
    print("cards total          : %d (expected %d)" % (total, POOL_EXPECTED))
    print("unclassified         : 0")
    print("")
    print("%-10s %8s %9s" % ("tier", "count", "share%"))
    for t in TIER_ORDER:
        print("%-10s %8d %8.2f%%" % (t, counts[t], 100.0 * counts[t] / total))
    print("")
    print("%-4s %8s %8s %8s %8s %8s" % ("type", "total", "auto", "choice", "unknown", "empty"))
    for ty in types:
        row = by_type[ty]
        print("%-4s %8d %8d %8d %8d %8d" % (ty, row["total"], row["auto"], row["choice"], row["unknown"], row["empty"]))
    print("")
    print("why_hist (ascii keys, detail in json):")
    agg = collections.Counter()
    for k, v in why_hist.items():
        head = k.split(":")[0].strip()
        if head.startswith("no-action-clause"):
            head = "no-action-clause"
        agg[head] += v
    for k, v in sorted(agg.items(), key=lambda kv: -kv[1]):
        print("  %-22s %6d" % (k, v))
    for k in ("cost-line: [0]", "cost-line: [attr]"):
        print("  %-22s %6d" % (k, why_hist.get(k, 0)))
    print("")
    print("relax ladder (auto count):")
    for step in ladder:
        print("  %-24s %6d (%5.2f%%) delta=%s" % (step["stage"], step["auto"], step["share_pct"], step["delta_vs_prev"]))
    print("")
    print("deck estimate (60 cards):")
    print("  pool-share baseline      : %.2f cards (%.2f%%)" % (
        est["pool_share_baseline"]["auto_cards_per_60"], est["pool_share_baseline"]["auto_share_pct"]))
    for row in ev_curve:
        print("  EV ratio %.1f             : %.2f cards (%.2f%%)" % (
            row["ev_share"], row["auto_cards_per_60"], row["auto_share_pct"]))
    print("  bounds (all-one-type)    : %.2f .. %.2f cards" % (
        est["bounds_per_60"]["min_all_one_type"], est["bounds_per_60"]["max_all_one_type"]))
    print("")
    print("wrote %s" % os.path.relpath(DST, ROOT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
