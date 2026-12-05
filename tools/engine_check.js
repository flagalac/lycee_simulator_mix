#!/usr/bin/env node
/**
 * tools/engine_check.js — 规则引擎契约验收（P3，纯 Node，零依赖）
 *
 * 依据：docs/19-rule-engine-plan.md（v3.0 契约冻结版）
 *   §2.2 坐标系 / §2.3 四种关系 / §2.4 八方向
 *   §2.5 原文四条 NOTES 反验（rule/lycee_verture_rule_text_all.txt 682 / 687 行）
 *   §3.1~§3.4 四个模块接口
 *   §5.1 断言清单 G-01~G-09 / E-01~E-04 / S-01~S-06 / V-01~V-06
 *
 * 本脚本**只读**契约、只 require 实现，不 require jsdom、不起 php、不碰网络。
 *   node tools/engine_check.js
 * 退出码：0 全绿 / 1 有红 / 2 实现文件尚未落地（BLOCKED，不是测试写错）
 *
 * 坐标字母表取自原文 629-638「配置例Ｂ」，以 me='1' 视角：
 *   rr0 Ａ Ｂ Ｃ 相手DF   rr1 Ｄ Ｅ Ｆ 相手AF
 *   rr2 Ｇ Ｈ Ｉ 自分AF   rr3 Ｊ Ｋ Ｌ 自分DF
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.env.LYCEE_ROOT || path.resolve(__dirname, '..');
const ENGINE_DIR = path.join(ROOT, 'web', 'engine');
const CARDS_JSON = path.join(ROOT, 'web', 'cards.json');
const REPORT = path.join(__dirname, 'engine_last_report.json');

/* ─────────── 结果收集（与 e2e_check / ui_flow_check 同风格） ─────────── */
const R = [];
let SEC = '';
function section(n) { SEC = n; console.log('\n===== ' + n + ' ====='); }
function chk(id, desc, expect, actual, ok) {
  const pass = !!ok;
  const msg = pass ? desc : `${desc}（期望 ${expect} 实得 ${actual}）`;
  R.push({ id, ok: pass, msg, sec: SEC });
  console.log(pass ? `✓ ${id} ${desc}` : `✗ ${id} ${msg}`);
}
/** 单条断言包一层 try：实现抛异常要变红，而不是把整个脚本崩掉 */
function test(id, desc, expect, fn) {
  let actual = '<未执行>';
  let ok = false;
  try {
    const r = fn();
    ok = !!(r && r.ok);
    actual = (r && r.actual !== undefined) ? r.actual : '<无 actual>';
  } catch (e) {
    actual = 'THROW: ' + ((e && e.message) || String(e));
    ok = false;
  }
  chk(id, desc, expect, actual, ok);
}

const J = (o) => {
  try { return JSON.stringify(o); } catch (e) { return String(o); }
};
const cut = (s, n) => { s = String(s); return s.length > (n || 180) ? s.slice(0, n) + '…' : s; };

/* ─────────── 模块加载（缺失 → BLOCKED，而不是崩栈） ─────────── */
const NAMES = ['geom', 'effects', 'snapshot', 'validate'];
const MOD = {};
const MISSING = [];
for (const n of NAMES) {
  const p = path.join(ENGINE_DIR, n + '.js');
  if (!fs.existsSync(p)) { MISSING.push('web/engine/' + n + '.js'); continue; }
  try { MOD[n] = require(p); } catch (e) {
    console.log(`\nLOAD-FAIL: web/engine/${n}.js 存在但 require 抛错 → ${(e && e.message) || e}`);
    MOD[n] = null;
    MISSING.push('web/engine/' + n + '.js（加载失败）');
  }
}
const HAVE = (n) => MOD[n] && typeof MOD[n] === 'object';

if (MISSING.length) {
  for (const m of MISSING) console.log('BLOCKED: ' + m + ' 不存在');
  console.log('BLOCKED: 实现尚未落地，本次不判红，退出码 2。');
}

const geom = HAVE('geom') ? MOD.geom : null;
const effects = HAVE('effects') ? MOD.effects : null;
const snapshot = HAVE('snapshot') ? MOD.snapshot : null;
const validate = HAVE('validate') ? MOD.validate : null;

/* ─────────── 小工具 ─────────── */
const KEY = (seat, slot) => seat + '|' + slot;
function ks(list) {   // [{seat,slot}] -> ['1|G', ...] 原序
  if (!Array.isArray(list)) return [];
  return list.map(o => (o && o.seat !== undefined && o.slot !== undefined) ? KEY(o.seat, o.slot) : J(o));
}
function sorted(list) { return ks(list).slice().sort(); }
function eqArr(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
const setEq = (a, b) => eqArr(a.slice().sort(), b.slice().sort());
const has = (arr, x) => arr.indexOf(x) >= 0;

/** 原文配置例Ｂ 字母 → 物理格位（me='1' 视角，见文件头注释） */
const LET = {
  A: ['2', 'L'], B: ['2', 'K'], C: ['2', 'J'],
  D: ['2', 'I'], E: ['2', 'H'], F: ['2', 'G'],
  G: ['1', 'G'], H: ['1', 'H'], I: ['1', 'I'],
  J: ['1', 'J'], K: ['1', 'K'], L: ['1', 'L'],
};
const LK = (letters) => letters.split('').map(c => KEY(LET[c][0], LET[c][1]));
const ALL12 = 'ABCDEFGHIJKL'.split('').map(c => ({ seat: LET[c][0], slot: LET[c][1], let: c }));

/* ═══════════════════ G · 几何（契约 §2.5 / §3.1） ═══════════════════ */
if (geom) {
  section('G · 几何 geom.js（契约 §2.5 原文四条 NOTES + §3.1）');

  /* G-01 682 行「Ｋの前方はＢＥＨです」 */
  test('G-01', 'front(K) 物理集合 = ＢＥＨ（原文 682 行）', 'B,H,E → 2|K,1|H,2|H',
    () => {
      const got = sorted(geom.directions('1', '1', 'K').front);
      const exp = LK('BEH').slice().sort();
      return { ok: setEq(got, exp), actual: J(got) };
    });

  /* G-01b 契约 §3.1 directions 每项「按距离升序」：H(1) → E(2) → B(3) */
  test('G-01b', 'front(K) 按距离升序 = ＨＥＢ（契约 §3.1 升序要求）', J(LK('HEB')),
    () => {
      const got = ks(geom.directions('1', '1', 'K').front);
      return { ok: eqArr(got, LK('HEB')), actual: J(got) };
    });

  /* G-02 682 行「Ｊの右方はＫＬです」 */
  test('G-02', 'right(J) = ＫＬ（原文 682 行）', J(LK('KL')),
    () => {
      const got = ks(geom.directions('1', '1', 'J').right);
      return { ok: eqArr(got, LK('KL')), actual: J(got) };
    });

  /* G-03 682 行「Ｉの左前方はＥＡです」 */
  test('G-03', 'fl(I) = ＥＡ（原文 682 行）', J(LK('EA')),
    () => {
      const got = ks(geom.directions('1', '1', 'I').fl);
      return { ok: eqArr(got, LK('EA')), actual: J(got) };
    });

  /* G-04 682 行「Ｉの左後方はＫです」（另一条越界，只剩 1 格） */
  test('G-04', 'bl(I) = Ｋ 且仅 1 格（原文 682 行，另向越界）', J(LK('K')),
    () => {
      const got = ks(geom.directions('1', '1', 'I').bl);
      return { ok: eqArr(got, LK('K')), actual: J(got) };
    });

  /* G-05 687 行「Ｅに隣接したマスはＢＤＦＨです」 */
  test('G-05', 'adj(E) 集合 = ＢＤＦＨ（原文 687 行）', J(LK('BDFH').slice().sort()),
    () => {
      const got = sorted(geom.neighbors('1', '2', 'H'));
      return { ok: setEq(got, LK('BDFH')), actual: J(got) };
    });

  /* G-05b 契约 §3.1：relations() 是四者合集，adj 项必须与 neighbors() 一致 */
  test('G-05b', 'relations(E).adj 与 neighbors(E) 同一集合（契约 §3.1）', J(LK('BDFH').slice().sort()),
    () => {
      const got = sorted(geom.relations('1', '2', 'H').adj);
      return { ok: setEq(got, LK('BDFH')), actual: J(got) };
    });

  /* G-06 687 行「ＡＣＧＩは隣接したマスではありません」 */
  test('G-06', 'adj(E) 不含对角 ＡＣＧＩ（原文 687 行）', '不含 2|L,2|J,1|G,1|I',
    () => {
      const got = sorted(geom.neighbors('1', '2', 'H'));
      const bad = LK('ACGI').filter(k => has(got, k));
      return { ok: bad.length === 0, actual: '误含 ' + J(bad) + ' / 全集 ' + J(got) };
    });

  /* G-07 12 格 × 三种关系的全域性质 */
  test('G-07a', '12 格 sameCol 恒 4 格且含自己（契约 §2.3 / 原文 640-658）', '每格 4 格含自己',
    () => {
      const bad = [];
      for (const c of ALL12) {
        const list = ks(geom.sameCol('1', c.seat, c.slot));
        const self = KEY(c.seat, c.slot);
        if (list.length !== 4 || !has(list, self)) bad.push(c.let + ':n=' + list.length + (has(list, self) ? '' : ' 缺自己'));
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 4)) : '12/12 通过' };
    });

  test('G-07b', '12 格 sameOrder 恒 3 格且含自己（契约 §2.3 / 原文 660-673）', '每格 3 格含自己',
    () => {
      const bad = [];
      for (const c of ALL12) {
        const list = ks(geom.sameOrder('1', c.seat, c.slot));
        const self = KEY(c.seat, c.slot);
        if (list.length !== 3 || !has(list, self)) bad.push(c.let + ':n=' + list.length + (has(list, self) ? '' : ' 缺自己'));
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 4)) : '12/12 通过' };
    });

  test('G-07c', 'adj 互逆：A∈adj(B) ⇒ B∈adj(A)，且无自环、度 2..4（原文 684-687）', '12 格全互逆',
    () => {
      const bad = [];
      for (const c of ALL12) {
        const self = KEY(c.seat, c.slot);
        const mine = ks(geom.neighbors('1', c.seat, c.slot));
        if (mine.length < 2 || mine.length > 4) bad.push(self + ':度 ' + mine.length);
        if (has(mine, self)) bad.push(self + ':自环');
        for (const n of mine) {
          const nb = ks(geom.neighbors('1', n.split('|')[0], n.split('|')[1]));
          if (!has(nb, self)) bad.push(self + '↔' + n + ' 单向');
        }
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 4)) : '12/12 互逆' };
    });

  test('G-07d', 'sameCol 按 rr 升序、sameOrder 按 rxc 升序（契约 §3.1 排序要求）', '两者单调不减',
    () => {
      const bad = [];
      for (const c of ALL12) {
        const col = geom.sameCol('1', c.seat, c.slot) || [];
        const rr = col.map(o => (geom.toRR('1', o.seat, o.slot) || {}).rr);
        for (let i = 1; i < rr.length; i++) if (!(rr[i - 1] <= rr[i])) bad.push('col ' + c.let + ' ' + J(rr));
        const ord = geom.sameOrder('1', c.seat, c.slot) || [];
        const rc = ord.map(o => (geom.toRR('1', o.seat, o.slot) || {}).rxc);
        for (let i = 1; i < rc.length; i++) if (!(rc[i - 1] <= rc[i])) bad.push('ord ' + c.let + ' ' + J(rc));
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 4)) : '12/12 升序' };
    });

  /* G-08 toRR / fromRR 双射：2 个 me × 12 格 */
  test('G-08a', 'me=1 视角 toRR→fromRR 往返恒等（12 格，契约 §3.1）', '12/12 恒等',
    () => {
      const bad = [];
      for (const c of ALL12) {
        const rr = geom.toRR('1', c.seat, c.slot);
        if (!rr) { bad.push(c.let + ':toRR null'); continue; }
        const back = geom.fromRR('1', rr.rr, rr.rxc);
        if (!back || back.seat !== c.seat || back.slot !== c.slot) bad.push(c.let + '→' + J(rr) + '→' + J(back));
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 4)) : '12/12 恒等' };
    });

  test('G-08b', 'me=2 视角 toRR→fromRR 往返恒等（12 格，契约 §3.1）', '12/12 恒等',
    () => {
      const bad = [];
      for (const c of ALL12) {
        const rr = geom.toRR('2', c.seat, c.slot);
        if (!rr) { bad.push(c.let + ':toRR null'); continue; }
        const back = geom.fromRR('2', rr.rr, rr.rxc);
        if (!back || back.seat !== c.seat || back.slot !== c.slot) bad.push(c.let + '→' + J(rr) + '→' + J(back));
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 4)) : '12/12 恒等' };
    });

  /* G-09 两座位视角一致性：物理判定必须与「谁在看」无关（adj / order），方向则互为镜像 */
  test('G-09a', 'adj 物理不变量：12×12 对格子，me=1 与 me=2 判定一致（契约 §5.1 G-09）', '144 对全一致',
    () => {
      const bad = [];
      for (const a of ALL12) for (const b of ALL12) {
        const k = KEY(a.seat, a.slot), n = KEY(b.seat, b.slot);
        const i1 = has(ks(geom.neighbors('1', a.seat, a.slot)), n);
        const i2 = has(ks(geom.neighbors('2', a.seat, a.slot)), n);
        if (i1 !== i2) bad.push(k + '∈adj(' + n + ') me1=' + i1 + ' me2=' + i2);
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 3)) : '144/144 一致' };
    });

  test('G-09b', '同オーダー物理不变量：12×12 对，两视角同一物理集合（原文 660-673）', '144 对全一致',
    () => {
      const bad = [];
      for (const a of ALL12) {
        const s1 = sorted(geom.sameOrder('1', a.seat, a.slot));
        const s2 = sorted(geom.sameOrder('2', a.seat, a.slot));
        if (!eqArr(s1, s2)) bad.push(a.let + ': me1=' + J(s1) + ' me2=' + J(s2));
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 3)) : '12/12 一致' };
    });

  test('G-09c', '方向互为镜像：me1 的 front/left/fl/fr = me2 的 back/right/br/bl（原文 675-682）', '4 组 × 12 格全成立',
    () => {
      const pairs = [['front', 'back'], ['left', 'right'], ['fl', 'br'], ['fr', 'bl']];
      const bad = [];
      for (const c of ALL12) {
        const d1 = geom.directions('1', c.seat, c.slot);
        const d2 = geom.directions('2', c.seat, c.slot);
        for (const [x, y] of pairs) {
          const a = sorted(d1[x]), b = sorted(d2[y]);
          if (!eqArr(a, b)) bad.push(c.let + '.' + x + '/' + y + ': ' + J(a) + ' vs ' + J(b));
        }
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 3)) : '48/48 成立' };
    });
}

/* ═══════════════════ E · 卡面解析（契约 §3.2） ═══════════════════ */
if (effects) {
  section('E · 卡面解析 effects.js（契约 §3.2 / §5.1）');

  let CARDS = null;
  if (fs.existsSync(CARDS_JSON)) {
    try { CARDS = JSON.parse(fs.readFileSync(CARDS_JSON, 'utf8')); } catch (e) { CARDS = null; }
  }
  const C = CARDS && CARDS.cards ? CARDS.cards : null;
  const CIDS = C ? Object.keys(C) : [];
  const FIELDS = ['cid', 'type', 'text', 'needsT', 'needsDeclare', 'costIcons', 'rels', 'keys', 'once', 'posSpecs'];

  test('E-01', 'cards.json 9728 张全量 parse() 不抛错（契约 §5.1 E-01）', '9728 张全通',
    () => {
      if (!C) return { ok: false, actual: 'web/cards.json 读不到' };
      const bad = [];
      let n = 0;
      for (const cid of CIDS) {
        try {
          const r = effects.parse(C[cid]);
          if (!r || typeof r !== 'object') bad.push(cid + ': 返回非对象');
          else if (FIELDS.some(f => !(f in r))) bad.push(cid + ': 缺字段 ' + FIELDS.filter(f => !(f in r)).join(','));
        } catch (e) {
          bad.push(cid + ': THROW ' + ((e && e.message) || e));
        }
        n++;
        if (bad.length >= 5) break;
      }
      return { ok: bad.length === 0 && CIDS.length === 9728, actual: bad.length ? J(bad.slice(0, 5)) : (CIDS.length + ' 张全通') };
    });

  test('E-01b', '每个结果 10 字段类型正确（rels{col,adj,order}/keys[]/once{turn,game}/posSpecs[]）（契约 §3.2）', '结构完整',
    () => {
      if (!C) return { ok: false, actual: 'web/cards.json 读不到' };
      const bad = [];
      for (const cid of CIDS) {
        const r = effects.parse(C[cid]) || {};
        const bag = [];
        if (typeof r.type !== 'string') bag.push('type');
        if (typeof r.text !== 'string') bag.push('text');
        if (typeof r.needsT !== 'boolean') bag.push('needsT');
        if (typeof r.needsDeclare !== 'boolean') bag.push('needsDeclare');
        if (!Array.isArray(r.costIcons)) bag.push('costIcons');
        if (!r.rels || ['col', 'adj', 'order'].some(k => typeof r.rels[k] !== 'boolean')) bag.push('rels');
        if (!Array.isArray(r.keys)) bag.push('keys');
        if (!r.once || typeof r.once.turn !== 'boolean' || typeof r.once.game !== 'boolean') bag.push('once');
        if (!Array.isArray(r.posSpecs)) bag.push('posSpecs');
        if (bag.length) bad.push(cid + ':' + bag.join('/'));
        if (bad.length >= 5) break;
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 5)) : '9728 张结构完整' };
    });

  test('E-01c', 'type 与卡 id 前缀一致（CH/EV/AR/IT，其余 ?）（契约 §3.2）', '9728 张一致',
    () => {
      if (!C) return { ok: false, actual: 'web/cards.json 读不到' };
      const bad = [];
      for (const cid of CIDS) {
        const pre = String(cid).slice(0, 2).toUpperCase();
        const exp = ['CH', 'EV', 'AR', 'IT'].indexOf(pre) >= 0 ? pre : '?';
        const got = (effects.parse(C[cid]) || {}).type;
        if (got !== exp) bad.push(cid + ':期望 ' + exp + ' 实得 ' + got);
        if (bad.length >= 5) break;
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad.slice(0, 5)) : '9728 张一致' };
    });

  const one = (id) => (C && C[id]) ? C[id] : null;
  test('E-02a', 'CH-2199（オーダーステップ）rels.order === false（契约 §3.2 陷阱）', 'false',
    () => {
      const c = one('CH-2199');
      if (!c) return { ok: false, actual: '卡不存在' };
      const got = (effects.parse(c).rels || {}).order;
      return { ok: got === false, actual: J(got) };
    });

  test('E-02b', 'CH-1899（含「同列」）rels.col === true（契约 §3.2）', 'true',
    () => {
      const c = one('CH-1899');
      if (!c) return { ok: false, actual: '卡不存在' };
      const got = (effects.parse(c).rels || {}).col;
      return { ok: got === true, actual: J(got) };
    });

  test('E-02c', 'IT-0191（含「隣接」）rels.adj === true（契约 §3.2）', 'true',
    () => {
      const c = one('IT-0191');
      if (!c) return { ok: false, actual: '卡不存在' };
      const got = (effects.parse(c).rels || {}).adj;
      return { ok: got === true, actual: J(got) };
    });

  test('E-02d', 'CH-0202（真·同オーダー文案）rels.order === true（契约 §3.2）', 'true',
    () => {
      const c = one('CH-0202');
      if (!c) return { ok: false, actual: '卡不存在' };
      const got = (effects.parse(c).rels || {}).order;
      return { ok: got === true, actual: J(got) };
    });

  test('E-03', 'needsT 命中数 === 750（容差 0，契约 §3.2 / §5.1）', '750',
    () => {
      if (!C) return { ok: false, actual: 'web/cards.json 读不到' };
      let n = 0;
      for (const cid of CIDS) if ((effects.parse(C[cid]) || {}).needsT === true) n++;
      return { ok: n === 750, actual: n + ' 张' };
    });

  test('E-04', 'parse(null)/parse({})/parse({eff:null})/parse({eff:123}) 不抛错且返回对象（契约 §3.2）', '4/4 安全默认值',
    () => {
      const bad = [];
      const ins = [[null, 'null'], [{}, '{}'], [{ eff: null }, '{eff:null}'], [{ eff: 123 }, '{eff:123}']];
      for (const [v, tag] of ins) {
        try {
          const r = effects.parse(v);
          if (!r || typeof r !== 'object') bad.push(tag + ': 非对象');
          else if (FIELDS.some(f => !(f in r))) bad.push(tag + ': 缺 ' + FIELDS.filter(f => !(f in r)).join(','));
          else if (r.text !== '') bad.push(tag + ': text=' + J(r.text));
        } catch (e) {
          bad.push(tag + ': THROW ' + ((e && e.message) || e));
        }
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad) : '4/4 安全' };
    });

  /* ═════ P · 位置记法结构化解析（T-005 实现 / T-006 冻结契约） ═════
     冻结契约：effects.parsePosSpec(raw) -> {raw, ok, nRows, nCols, rows, cells, validCount, invalidCount}
               effects.parse(card).posGrids 与 .posSpecs 等长同序，逐项 raw 严格相等。
     三种实样取自 web/cards.json（CH-3229 / CH-4626 / CH-3228 系列），字符已核对码点：
       ○=U+25CB  ●=U+25CF  －=U+FF0D  ／=U+FF0F  /=U+002F  [ ]=U+005B/005D
     ⚠ 语义层（图形对应哪 6 格）无权威定义，本组只验语法层形状与计数，不做格位映射。 */
  section('P · 位置记法解析 parsePosSpec / posGrids（T-006 冻结契约）');

  const RAW_A = '[○－○／○－○]';   // CH-3229
  const RAW_B = '[●○●/○●○]';     // CH-4626（半角 / 分隔符）
  const RAW_C = '[○○○／－○－]';   // CH-3228 / 3228K / 3228B
  const rowsEq = (a, b) => J(a) === J(b);

  test('P-01', 'parsePosSpec([○－○／○－○]) → ok / 2×3 / rows 逐格 [[○,－,○],[○,－,○]] / valid4 invalid2',
    'ok=true nRows=2 nCols=3 rows 双行 ○－○ valid=4 invalid=2',
    () => {
      const r = effects.parsePosSpec(RAW_A);
      const exp = [['○', '－', '○'], ['○', '－', '○']];
      const ok = !!(r && r.ok === true && r.nRows === 2 && r.nCols === 3
        && Array.isArray(r.rows) && rowsEq(r.rows, exp)
        && r.validCount === 4 && r.invalidCount === 2
        && Array.isArray(r.cells));
      return { ok, actual: J(r) };
    });

  /* P-02：T-006 建议表写 validCount=5，但按冻结契约 validCount = ○/● 个数，
     实样 CH-4626 为 3●+3○=6 个有效标记、0 个 －（P-01/P-03 的 4+2=6 亦印证），
     故正确值为 6；若 lead 另裁口径，复跑时改。详见交接回报「遗留风险」。 */
  test('P-02', 'parsePosSpec([●○●/○●○]) → 半角 / 分隔符可解析、● 计入 validCount、invalid0',
    '2×3 rows [[●,○,●],[○,●,○]] valid=6 invalid=0',
    () => {
      const r = effects.parsePosSpec(RAW_B);
      const exp = [['●', '○', '●'], ['○', '●', '○']];
      const ok = !!(r && r.ok === true && r.nRows === 2 && r.nCols === 3
        && Array.isArray(r.rows) && rowsEq(r.rows, exp)
        && r.validCount === 6 && r.invalidCount === 0
        && Array.isArray(r.cells));
      return { ok, actual: J(r) };
    });

  test('P-03', 'parsePosSpec([○○○／－○－]) → valid4 invalid2、rows[1]=[－,○,－]',
    '2×3 rows [[○,○,○],[－,○,－]] valid=4 invalid=2',
    () => {
      const r = effects.parsePosSpec(RAW_C);
      const exp = [['○', '○', '○'], ['－', '○', '－']];
      const ok = !!(r && r.ok === true && r.nRows === 2 && r.nCols === 3
        && Array.isArray(r.rows) && rowsEq(r.rows, exp)
        && Array.isArray(r.rows[1]) && rowsEq(r.rows[1], ['－', '○', '－'])
        && r.validCount === 4 && r.invalidCount === 2
        && Array.isArray(r.cells));
      return { ok, actual: J(r) };
    });

  /* P-04 / P-05 复用 E-01 已加载的 C / CIDS，不第二次 readFileSync 5MB cards.json。 */
  test('P-04', 'parse(card).posGrids 与 posSpecs 等长同序、逐项 raw 严格相等（全量 9728 张）',
    '等长同序且 raw 全等',
    () => {
      if (!C) return { ok: false, actual: 'web/cards.json 读不到' };
      const bad = [];
      let withSpec = 0;
      for (const cid of CIDS) {
        try {
          const r = effects.parse(C[cid]);
          const specs = r && Array.isArray(r.posSpecs) ? r.posSpecs : null;
          const grids = r ? r.posGrids : undefined;
          if (!specs) bad.push(cid + ': posSpecs 非数组');
          else if (!Array.isArray(grids)) bad.push(cid + ': posGrids 非数组');
          else if (grids.length !== specs.length) bad.push(cid + ': 长度 ' + grids.length + '≠' + specs.length);
          else {
            if (specs.length) withSpec++;
            for (let i = 0; i < specs.length; i++) {
              const g = grids[i];
              if (!g || typeof g !== 'object') bad.push(cid + '#' + i + ': posGrids[i] 非对象');
              else if (g.raw !== specs[i]) bad.push(cid + '#' + i + ': raw ' + J(g.raw) + '≠' + J(specs[i]));
            }
          }
        } catch (e) { bad.push(cid + ': THROW ' + ((e && e.message) || e)); }
        if (bad.length >= 5) break;
      }
      return { ok: bad.length === 0 && withSpec > 0, actual: bad.length ? J(bad.slice(0, 5)) : ('9728 张全通过 / 含位置记法 ' + withSpec + ' 张') };
    });

  test('P-05', '9728 张卡全量 parse() 不抛错、posGrids 恒为数组（复用 E-01 的 C/CIDS，不重读 5MB 文件）',
    '9728 张全通',
    () => {
      if (!C) return { ok: false, actual: 'web/cards.json 读不到' };
      const bad = [];
      let n = 0;
      for (const cid of CIDS) {
        try {
          const r = effects.parse(C[cid]);
          if (!r || typeof r !== 'object') bad.push(cid + ': 返回非对象');
          else if (!Array.isArray(r.posGrids)) bad.push(cid + ': posGrids 非数组');
        } catch (e) { bad.push(cid + ': THROW ' + ((e && e.message) || e)); }
        n++;
        if (bad.length >= 5) break;
      }
      return { ok: bad.length === 0 && n === 9728 && CIDS.length === 9728, actual: bad.length ? J(bad.slice(0, 5)) : (n + ' 张全通') };
    });

  test('P-06', 'parsePosSpec 非法输入 null / "" / 123 / [＋＋＋] / [○／○○]（行列不齐）→ ok=false 不抛错、rows/cells 空、计数 0',
    '5/5 安全默认值',
    () => {
      const ins = [[null, 'null'], ['', "''"], [123, '123'], ['[＋＋＋]', '[＋＋＋]'], ['[○／○○]', '[○／○○]']];
      const bad = [];
      for (const [v, tag] of ins) {
        try {
          const r = effects.parsePosSpec(v);
          if (!r || typeof r !== 'object') { bad.push(tag + ': 非对象'); continue; }
          if (r.ok !== false) bad.push(tag + ': ok=' + J(r.ok));
          if (!Array.isArray(r.rows) || r.rows.length !== 0) bad.push(tag + ': rows=' + J(r.rows));
          if (!Array.isArray(r.cells) || r.cells.length !== 0) bad.push(tag + ': cells=' + J(r.cells));
          if (r.validCount !== 0) bad.push(tag + ': validCount=' + J(r.validCount));
          if (r.invalidCount !== 0) bad.push(tag + ': invalidCount=' + J(r.invalidCount));
        } catch (e) { bad.push(tag + ': THROW ' + ((e && e.message) || e)); }
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad) : '5/5 安全' };
    });

  /* P-07：blank() 未导出，但 effects.parse(null)/parse({}) 即返回 blank() 的默认对象
     （effects.js parse 开头 var out = blank(); if (!isObj(card)) return out;）。 */
  test('P-07', 'parsePosSpec 返回值每次新建（改一个不影响另一个），blank 默认 posGrids 与各缓存不共享引用',
    '引用互不共享',
    () => {
      const bad = [];
      try {
        const a = effects.parsePosSpec(RAW_A);
        const b = effects.parsePosSpec(RAW_A);
        if (a === b) bad.push('两次 parsePosSpec 同一对象');
        if (a && b) {
          if (a.rows === b.rows) bad.push('rows 共享引用');
          if (a.cells === b.cells) bad.push('cells 共享引用');
          const snap = J(b);
          if (Array.isArray(a.rows) && Array.isArray(a.rows[0])) a.rows[0][0] = 'X';
          a.validCount = 999;
          if (J(b) !== snap) bad.push('改 a 后 b 变化（引用泄漏）');
          if (b.validCount === 999) bad.push('validCount 共享');
        }
        const p1 = effects.parse(null);
        const p2 = effects.parse({});
        if (!p1 || !p2) bad.push('parse(null)/parse({}) 返回空');
        else if (!Array.isArray(p1.posGrids) || !Array.isArray(p2.posGrids)) bad.push('blank posGrids 非数组');
        else {
          if (p1.posGrids === p2.posGrids) bad.push('两次 parse 默认 posGrids 共享引用');
          p1.posGrids.push('X');
          if (p2.posGrids.length !== 0) bad.push('改 p1.posGrids 影响 p2');
          if (a && p1.posGrids === a.rows) bad.push('blank posGrids 与 parsePosSpec.rows 共享');
          if (a && p1.posGrids === a.cells) bad.push('blank posGrids 与 parsePosSpec.cells 共享');
        }
      } catch (e) { bad.push('THROW ' + ((e && e.message) || e)); }
      return { ok: bad.length === 0, actual: bad.length ? J(bad) : '引用隔离全通过' };
    });

  /* ── P-08~P-10 · 契约 v4 语义（Master 2026-11-07 裁决「官方记法不统一」）：
       官方在同一套记法里符号约定不统一 ——
         [○－○／○－○]（CH-3229）、[○○○／－○－]（CH-3228/K/B）：○ 能出、－ 不能出
         [●○●/○●○]（CH-4626）：● 能出、○ 不能出
       引擎规则（覆盖全库 5 张卡 / 3 种片段）：`－` 恒不能出；
       片段含 `●` → `●` 能出、`○` 不能出；片段不含 `●` → `○` 能出。
       ⚠️ 不可全局固定「● 恒能出」——那会让 CH-3229 / CH-3228 系得出「0 格能出」。
       validCount/invalidCount 仍是 v1 纯语法计数，语义一律看三个数组。 ── */
  const sem = (r) => {
    const pick = (arr) => (Array.isArray(arr) ? arr : []).map(x => x.band + ':' + x.col).sort().join(',');
    return { yes: pick(r.placeable), no: pick(r.forbidden), unk: pick(r.unknown) };
  };

  test('P-08', '契约 v4 归类：三种真实片段的 placeable/forbidden 逐格正确（front/back × left/center/right）',
    'A/C ○ 能出 4 格、B ● 能出 3 格',
    () => {
      const a = sem(effects.parsePosSpec(RAW_A));
      const b = sem(effects.parsePosSpec(RAW_B));
      const c = sem(effects.parsePosSpec(RAW_C));
      const ok = !!(a.yes === 'back:left,back:right,front:left,front:right' && a.unk === '' && a.no === 'back:center,front:center'
        && b.unk === '' && b.yes === 'back:center,front:left,front:right'
        && b.no === 'back:left,back:right,front:center'
        && c.yes === 'back:center,front:center,front:left,front:right' && c.unk === '' && c.no === 'back:left,back:right');
      return { ok, actual: J({ A: a, B: b, C: c }) };
    });

  test('P-09', '契约 v4 边界：能出标记只进 placeable、其余只进 forbidden、unknown 恒空；非法输入三数组为空',
    '归类互斥且无遗漏',
    () => {
      const bad = [];
      for (const raw of [RAW_A, RAW_B, RAW_C]) {
        const r = effects.parsePosSpec(raw);
        const n = (r.placeable || []).length + (r.forbidden || []).length;
        if (n !== 6) bad.push(raw + ': 归类总数 ' + n + '≠6');
        if (!Array.isArray(r.unknown) || r.unknown.length !== 0) bad.push(raw + ': unknown 非空');
        for (const p of r.placeable || []) if (!p || !p.band || !p.col) bad.push(raw + ': placeable 缺 band/col');
        for (const p of r.forbidden || []) if (!p || !p.band || !p.col) bad.push(raw + ': forbidden 缺 band/col');
      }
      for (const v of [null, '', 123, '[＋＋＋]', '[○／○○]']) {
        const r = effects.parsePosSpec(v);
        if (!Array.isArray(r.placeable) || r.placeable.length) bad.push('非法输入 placeable 非空');
        if (!Array.isArray(r.forbidden) || r.forbidden.length) bad.push('非法输入 forbidden 非空');
        if (!Array.isArray(r.unknown) || r.unknown.length) bad.push('非法输入 unknown 非空');
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad) : '三片段 6/6 归类 + 5 种非法输入全空' };
    });

  test('P-10', 'validCount 是纯语法计数（○+● 个数），与可出格数 placeable.length 是两回事',
    'B: validCount=6 但 placeable=3；A/C: validCount=4 且 placeable=4（该片段 ○ 恰是能出标记）',
    () => {
      const a = effects.parsePosSpec(RAW_A), b = effects.parsePosSpec(RAW_B), c = effects.parsePosSpec(RAW_C);
      const ok = !!(a.validCount === 4 && a.placeable.length === 4
        && b.validCount === 6 && b.placeable.length === 3
        && c.validCount === 4 && c.placeable.length === 4
        && a.invalidCount === 2 && b.invalidCount === 0 && c.invalidCount === 2);
      return { ok, actual: J({ A: [a.validCount, a.placeable.length], B: [b.validCount, b.placeable.length], C: [c.validCount, c.placeable.length] }) };
    });

  /* P-11 = 契约 v4 加固：钉住 validCount 是纯语法计数（○+● 总数）；
     同时补齐 P-08~P-10 未覆盖的 bands / r,c / cells[].mark 级归类核验。
     P-01~P-10 一字不动（P-08~P-10 已按 v4 口径改写）。 */
  test('P-11', '契约 v4 加固：bands=[front,back]、三数组 band/col/r/c 与 cells[].mark 严格对应（能出标记按片段是否含 ● 定：含→●、不含→○；－ 恒 forbidden），并钉住 validCount = ○+● 总数（纯语法计数）',
    'validCount=○+● 个数；placeable 只数能出标记；forbidden 数其余（含全部 －）',
    () => {
      const cases = [
        [RAW_A, 4, 2, 4, 2],
        [RAW_B, 6, 0, 3, 3],
        [RAW_C, 4, 2, 4, 2],
      ];
      const bad = [];
      for (const [raw, vc, ic, pl, fb] of cases) {
        let r;
        try { r = effects.parsePosSpec(raw); }
        catch (e) { bad.push(J(raw) + ': THROW ' + ((e && e.message) || e)); continue; }
        if (!r || r.ok !== true) { bad.push(J(raw) + ': ok 非 true'); continue; }
        if (r.validCount !== vc || r.invalidCount !== ic)
          bad.push(J(raw) + ': 语法计数 ' + r.validCount + '/' + r.invalidCount + ' 期望 ' + vc + '/' + ic);
        if (!Array.isArray(r.placeable) || r.placeable.length !== pl)
          bad.push(J(raw) + ': placeable.length=' + J(r.placeable && r.placeable.length) + ' 期望 ' + pl);
        if (!Array.isArray(r.forbidden) || r.forbidden.length !== fb)
          bad.push(J(raw) + ': forbidden.length=' + J(r.forbidden && r.forbidden.length) + ' 期望 ' + fb);
        const cells = Array.isArray(r.cells) ? r.cells : [];
        const countMark = (ch) => cells.filter(x => x && x.mark === ch).length;
        if (r.validCount !== countMark('○') + countMark('●'))
          bad.push(J(raw) + ': validCount ≠ ○+● 总数');
        if (r.invalidCount !== countMark('－'))
          bad.push(J(raw) + ': invalidCount ≠ － 个数');
        if (r.forbidden.length < r.invalidCount)
          bad.push(J(raw) + ': forbidden 未包含全部 －（invalidCount=' + r.invalidCount + '）');
        if (r.validCount + r.invalidCount !== r.nRows * r.nCols)
          bad.push(J(raw) + ': 语法计数未覆盖全部格');
        if (!Array.isArray(r.bands) || J(r.bands) !== J(['front', 'back']))
          bad.push(J(raw) + ': bands=' + J(r.bands) + ' 期望 [front,back]');
        const markAt = (e) => {
          for (const x of (Array.isArray(r.cells) ? r.cells : []))
            if (x && x.r === (e && e.r) && x.c === (e && e.c)) return x.mark;
          return '<none>';
        };
        const wantMark = raw.indexOf('●') !== -1 ? '●' : '○';   // 契约 v4：含 ● → ● 能出；否则 ○ 能出
        for (const e of (Array.isArray(r.placeable) ? r.placeable : [])) {
          const m = markAt(e);
          if (m !== wantMark) bad.push(J(raw) + ': placeable 指向 mark=' + J(m) + '（期望 ' + wantMark + '）@' + J(e));
          if (!e || e.band !== (e.r === 0 ? 'front' : 'back') || !['left', 'center', 'right'].includes(e.col) || e.c !== ['left', 'center', 'right'].indexOf(e.col))
            bad.push(J(raw) + ': placeable 的 band/col/r/c 不自洽 @' + J(e));
        }
        for (const e of (Array.isArray(r.forbidden) ? r.forbidden : [])) {
          const m = markAt(e);
          if (m === wantMark) bad.push(J(raw) + ': forbidden 混入了能出标记 mark=' + J(m) + ' @' + J(e));
          if (m !== '○' && m !== '－' && m !== '●') bad.push(J(raw) + ': forbidden 指向未知 mark=' + J(m) + ' @' + J(e));
          if (!e || e.band !== (e.r === 0 ? 'front' : 'back') || !['left', 'center', 'right'].includes(e.col) || e.c !== ['left', 'center', 'right'].indexOf(e.col))
            bad.push(J(raw) + ': forbidden 的 band/col/r/c 不自洽 @' + J(e));
        }
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad) : '3/3 片段语法/语义分离 + band/col/r/c + mark 归类全通过' };
    });

  /* P-12 = 契约 v4 专属：钉住「官方记法不统一」这条规则本身。
     全库只有 3 种真实片段（5 张卡），规则按「片段是否含 ●」自适应；
     本条另加两个构造片段（只有 ○ / 只有 ●），验证规则在未出现过的形状上不退化。 */
  test('P-12', '契约 v4「官方记法不统一」：含 ● 的片段 ● 能出 / ○ 不能；不含 ● 的片段 ○ 能出；－ 恒不能出',
    '3 种真实片段 + 2 个构造片段全覆盖',
    () => {
      const cases = [
        ['[○－○／○－○]', 'circle'],   // CH-3229
        ['[○○○／－○－]', 'circle'],   // CH-3228 系
        ['[●○●/○●○]', 'filled'],     // CH-4626
        ['[○／○]', 'circle'],         // 构造：只有 ○（官方无此例）
        ['[●／●]', 'filled'],         // 构造：只有 ●（官方无此例）
      ];
      const bad = [];
      for (const [raw, mode] of cases) {
        let r;
        try { r = effects.parsePosSpec(raw); }
        catch (e) { bad.push(J(raw) + ': THROW ' + ((e && e.message) || e)); continue; }
        if (!r || r.ok !== true) { bad.push(J(raw) + ': ok 非 true'); continue; }
        const wantMark = mode === 'filled' ? '●' : '○';
        const cells = Array.isArray(r.cells) ? r.cells : [];
        const nWant = cells.filter(x => x && x.mark === wantMark).length;
        if ((r.placeable || []).length !== nWant)
          bad.push(J(raw) + ': placeable.length=' + J(r.placeable && r.placeable.length) + ' 期望 ' + nWant + '（能出标记 ' + wantMark + '）');
        for (const e of (r.placeable || [])) {
          const cell = cells.find(x => x && x.r === e.r && x.c === e.c);
          if (!cell || cell.mark !== wantMark) bad.push(J(raw) + ': placeable 的 mark ≠ ' + wantMark + ' @' + J(e));
        }
        for (const e of (r.forbidden || [])) {
          const cell = cells.find(x => x && x.r === e.r && x.c === e.c);
          if (!cell) { bad.push(J(raw) + ': forbidden 指向不存在的格 @' + J(e)); continue; }
          if (cell.mark === wantMark) bad.push(J(raw) + ': forbidden 混入了能出标记 ' + wantMark + ' @' + J(e));
          if (cell.mark !== '○' && cell.mark !== '－' && cell.mark !== '●') bad.push(J(raw) + ': forbidden 指向未知 mark=' + J(cell.mark));
        }
        for (const cell of cells) {
          if (cell && cell.mark === '－') {
            const inForbidden = (r.forbidden || []).some(e => e.r === cell.r && e.c === cell.c);
            if (!inForbidden) bad.push(J(raw) + ': `－` 未进 forbidden @' + J(cell));
          }
        }
      }
      return { ok: bad.length === 0, actual: bad.length ? J(bad) : '5/5 片段的能出标记判定全对' };
    });
}

/* ═══════════════════ S / V · 假 state 下的快照与校验 ═══════════════════ */
/** 假 state：只给 zones[seat].field，其余空数组（契约 §3.3 取数规则） */
let seq = 0;
function card(cid, layer, slot, r) {
  const o = { i: ++seq, cid: cid, slot: slot, r: r || 0 };
  if (layer !== undefined) o.layer = layer;
  return o;
}
function mkState(f1, f2) {
  return {
    rev: 1, turn: { seat: '1', no: 1, active: '1' },
    zones: {
      '1': { field: f1 || [], hand: [], deck: [], side: [], decl: [], tapped: [] },
      '2': { field: f2 || [], hand: [], deck: [], side: [], decl: [], tapped: [] },
    },
  };
}
const cellOf = (snap, k) => (snap && snap.cells ? snap.cells[k] : undefined);

if (snapshot) {
  section('S · 快照 snapshot.js（契约 §3.3 / §5.1）');

  test('S-01', '空 state → cells 恒 12 项且全部 empty:true（契约 §3.3）', '12 项全空',
    () => {
      const snap = snapshot.build(mkState(), '1');
      const cells = (snap && snap.cells) || {};
      const keys = Object.keys(cells);
      const notEmpty = keys.filter(k => !cells[k] || cells[k].empty !== true);
      return { ok: keys.length === 12 && notEmpty.length === 0, actual: 'keys=' + keys.length + ' 非空=' + J(notEmpty.slice(0, 4)) };
    });

  test('S-02', '一格放角色 → char 非 null / empty:false / acted:false（契约 §3.3）', 'char 就位',
    () => {
      const snap = snapshot.build(mkState([card('CH-0004', 'char', 'G', 0)]), '1');
      const c = cellOf(snap, '1|G') || {};
      const ok = !!c.char && c.empty === false && c.acted === false && c.seat === '1' && c.slot === 'G';
      return { ok, actual: 'char=' + J(c.char) + ' empty=' + J(c.empty) + ' acted=' + J(c.acted) };
    });

  test('S-03', '角色+道具+场地同格 → char/items[1]/area 各就位，all.length===3（契约 §3.3）', 'all=3',
    () => {
      const snap = snapshot.build(mkState([
        card('CH-0004', 'char', 'G', 0),
        card('IT-0191', 'item', 'G', 0),
        card('AR-0001', 'area', 'G', 0),
      ]), '1');
      const c = cellOf(snap, '1|G') || {};
      const ok = !!c.char && Array.isArray(c.items) && c.items.length === 1
        && !!c.area && Array.isArray(c.all) && c.all.length === 3 && c.empty === false;
      return { ok, actual: 'char=' + !!c.char + ' items=' + (c.items ? c.items.length : 'x') + ' area=' + !!c.area + ' all=' + (c.all ? c.all.length : 'x') };
    });

  test('S-04a', '角色 r:1 → acted:true（契約 §3.3，原文 499-506）', 'acted=true',
    () => {
      const snap = snapshot.build(mkState([card('CH-0004', 'char', 'H', 1)]), '1');
      const c = cellOf(snap, '1|H') || {};
      return { ok: c.acted === true, actual: 'acted=' + J(c.acted) + ' hasT=' + J(c.hasT) };
    });

  test('S-04b', 'layer 缺失的卡按角色处理 → char 非 null（契约 §3.3 旧数据）', 'char 非 null',
    () => {
      const snap = snapshot.build(mkState([card('CH-0004', undefined, 'I', 0)]), '1');
      const c = cellOf(snap, '1|I') || {};
      return { ok: !!c.char && c.empty === false, actual: 'char=' + J(c.char) + ' items=' + J(c.items) };
    });

  /* ═══ 盖伏：真实字段是 f（boolean），f===false = 背面/盖伏（契约 §3.3 v3.0.1 纠正）═══
     v3.0 契约写的 `hidden` 字段**不存在**：卡片模型是 {i,c,f,r,layer,slot}，
     server/api.php 的 flip 就是 $c['f'] = !$c['f']；hideCard() 只把 c 置 null。
     故本方看自己的盖伏卡是 f:false 且 c 有值，看对手的是 f:false 且 c:null —— 判据只能是 f。 */
  test('S-05', '盖伏 f:false → char===null、acted===false，但仍占格 all.length===1（契约 §3.3）', 'char=null acted=false all=1',
    () => {
      const snap = snapshot.build(mkState([Object.assign(card('CH-0004', 'char', 'G', 0), { f: false })]), '1');
      const c = cellOf(snap, '1|G') || {};
      return {
        ok: c.char === null && c.acted === false && Array.isArray(c.all) && c.all.length === 1 && c.empty === false,
        actual: 'char=' + J(c.char) + ' acted=' + J(c.acted) + ' all=' + (c.all ? c.all.length : 'x') + ' empty=' + J(c.empty),
      };
    });

  /* 行动状态对观察者不可见：盖伏格的 r 可能已经是 1，acted 仍必须 false
     （否则 UI 会把「盖伏」误画成「已行动」，也会让「已行动」这条信息从盖伏卡上泄漏出去）。 */
  test('S-06', '盖伏 + r:1 → acted 仍为 false（行动状态不可见，契约 §3.3）', 'acted=false',
    () => {
      const snap = snapshot.build(mkState([Object.assign(card('CH-0004', 'char', 'H', 1), { f: false })]), '1');
      const c = cellOf(snap, '1|H') || {};
      return { ok: c.acted === false && c.hasT === false && c.char === null, actual: 'acted=' + J(c.acted) + ' hasT=' + J(c.hasT) + ' char=' + J(c.char) };
    });
}

if (snapshot && validate) {
  section('V · 校验 validate.js（契约 §3.4 / §5.1）');

  const snapOf = (f1) => snapshot.build(mkState(f1), '1');
  // 同名 / コンバージョン 判定需要卡池；与 AI 共用 validate.setCards() 注入口。
  if (validate.setCards) {
    try { validate.setCards(JSON.parse(fs.readFileSync(CARDS_JSON, 'utf8')).cards); }
    catch (e) { /* 卡池缺失时同名检查静默跳过，不让整个校验段崩掉 */ }
  }
  const reasonRule = (r) => {
    const rs = (r && r.reasons) || [];
    return rs.length ? rs.map(x => (x && x.rule) || '').join(' / ') : '';
  };

  test('V-01', 'canPlace 角色 → 该格已有角色 ok:false（上限 1 张，契约 §3.4 / 原文 698）', 'ok=false',
    () => {
      const r = validate.canPlace(snapOf([card('CH-0004', 'char', 'G', 0)]), '1|G', 'char');
      return { ok: r.ok === false && (r.reasons || []).length > 0, actual: J({ ok: r.ok, level: r.level, reasons: r.reasons }) };
    });

  test('V-01b', '上面这条 level===block 且 reasons[].rule 非空（契约 §3.4 可解释）', 'level=block 且 rule 非空',
    () => {
      const r = validate.canPlace(snapOf([card('CH-0004', 'char', 'G', 0)]), '1|G', 'char');
      const rule = reasonRule(r);
      return { ok: r.level === 'block' && rule.trim() !== '', actual: 'level=' + J(r.level) + ' rule=' + J(rule) };
    });

  test('V-02', 'canPlace 道具 → 该格已有 1 张道具 ok:false（上限 1，原文 519-522）', 'ok=false',
    () => {
      const r = validate.canPlace(snapOf([
        card('CH-0004', 'char', 'G', 0), card('IT-0191', 'item', 'G', 0),
      ]), '1|G', 'item');
      return { ok: r.ok === false && reasonRule(r).trim() !== '', actual: J({ ok: r.ok, level: r.level, rule: reasonRule(r) }) };
    });

  /* v3.0.1 裁决（契约 §3.4）：ok 的唯一判据 = (level !== 'block')，warn 一律 ok:true。
     这条专守「同一个 ok 字段两种含义」的漂移 —— 曾出现 canPlace(item→无角色) ok:false+warn
     而 canAct(盖伏) ok:true+warn，调用方没法统一处理。 */
  test('V-03', 'canPlace 道具到无角色格 → level=warn 且 ok:true 且有 reasons（道具必须给角色，原文 0240 519-522）', 'level=warn 且 ok=true 且 rule 非空',
    () => {
      const r = validate.canPlace(snapOf([]), '1|G', 'item');
      const rule = reasonRule(r);
      return { ok: r.level === 'warn' && r.ok === true && rule.trim() !== '', actual: J({ ok: r.ok, level: r.level, rule }) };
    });

  test('V-03b', 'ok 语义不变量：level 非 block ⇒ ok 为 true，level 为 block ⇒ ok 为 false（契约 §3.4 v3.0.1 裁决）', '全部样本一致',
    () => {
      const cases = [
        validate.canPlace(snapOf([card('CH-1', 'char', 'G', 0)]), '1|G', 'char'),
        validate.canPlace(snapOf([]), '1|G', 'item'),
        validate.canPlace(snapOf([card('IT-1', 'item', 'G', 0)]), '1|G', 'item'),
        validate.canPlace(snapOf([card('AR-1', 'area', 'G', 0)]), '1|G', 'area'),
        validate.canPlace(snapOf([]), '1|G', 'char'),
        validate.canAct(snapOf([card('CH-1', 'char', 'G', 1)]), '1|G'),
        validate.canAct(snapOf([]), '1|G'),
        validate.canT(snapOf([card('CH-1', 'char', 'G', 0)]), '1|G'),
        validate.canT(snapOf([card('CH-1', 'char', 'G', 1)]), '1|G'),
        validate.canAct(snapOf([Object.assign(card('CH-1', 'char', 'G', 1), { f: false })]), '1|G')
      ];
      const bad = cases.filter(r => (r.level !== 'block') !== (r.ok === true));
      return { ok: bad.length === 0, actual: '违规 ' + bad.length + ' 条 ' + J(bad.map(r => ({ ok: r.ok, level: r.level }))) };
    });

  test('V-04', 'canPlace 场地 → 该格已有场地 ok:false（场地 1 张，原文 596 / 698）', 'ok=false',
    () => {
      const r = validate.canPlace(snapOf([card('AR-0001', 'area', 'G', 0)]), '1|G', 'area');
      return { ok: r.ok === false && reasonRule(r).trim() !== '', actual: J({ ok: r.ok, level: r.level, rule: reasonRule(r) }) };
    });

  test('V-07a', 'canPlace 同名不同编号角色（CH-5208C / CH-5208K）→ ok:false', 'ok=false 且 code=SAME_NAME',
    () => {
      const snap = snapOf([card('CH-5208C', 'char', 'G', 0)]);
      const r = validate.canPlace(snap, '1|H', 'char', 'CH-5208K');
      const code = ((r.reasons || [])[0] || {}).code;
      return { ok: r.ok === false && code === 'SAME_NAME', actual: J({ ok: r.ok, code, reasons: r.reasons }) };
    });

  test('V-07b', 'canPlace コンバージョン对（リースリット → フィアッカ）→ ok:false', 'ok=false 且 code=SAME_NAME',
    () => {
      const snap = snapOf([card('CH-5153', 'char', 'G', 0)]);
      const r = validate.canPlace(snap, '1|H', 'char', 'CH-1532');
      const code = ((r.reasons || [])[0] || {}).code;
      return { ok: r.ok === false && code === 'SAME_NAME', actual: J({ ok: r.ok, code, reasons: r.reasons }) };
    });

  test('V-07c', 'canPlace 不同名角色仍可登场（CH-0001 / CH-0002）→ ok:true', 'ok=true',
    () => {
      const snap = snapOf([card('CH-0001', 'char', 'G', 0)]);
      const r = validate.canPlace(snap, '1|H', 'char', 'CH-0002');
      return { ok: r.ok === true && r.level === 'ok', actual: J({ ok: r.ok, level: r.level, reasons: r.reasons }) };
    });

  test('V-05a', 'canT → 角色 r:1 已行动 ok:false（原文 1289）', 'ok=false',
    () => {
      const r = validate.canT(snapOf([card('CH-0004', 'char', 'G', 1)]), '1|G');
      return { ok: r.ok === false && reasonRule(r).trim() !== '', actual: J({ ok: r.ok, level: r.level, rule: reasonRule(r) }) };
    });

  test('V-05b', 'canT → 正常角色（r:0）ok:true（原文 1282-1296）', 'ok=true',
    () => {
      const r = validate.canT(snapOf([card('CH-0004', 'char', 'G', 0)]), '1|G');
      return { ok: r.ok === true, actual: J({ ok: r.ok, level: r.level, reasons: r.reasons }) };
    });

  /* V-06 盖伏格的行动校验：看不到身份，也不该替玩家下结论 —— warn + ok:true（契约 §3.4 / §1-2）。
     判据同样只能是 f===false：这里的卡是本方视角，f:false 但 c 有值也照样是盖伏。 */
  test('V-06', 'canAct 对盖伏格 → level=warn、ok=true，msg 含「盖伏」（契约 §3.4）', 'level=warn 且 ok=true 且 msg 含「盖伏」',
    () => {
      const snap = snapOf([Object.assign(card('CH-0004', 'char', 'K', 0), { f: false })]);
      const r = validate.canAct(snap, '1|K');
      const msg = ((r.reasons || [])[0] || {}).msg || '';
      return {
        ok: r.level === 'warn' && r.ok === true && /盖伏/.test(msg),
        actual: J({ ok: r.ok, level: r.level, msg: msg, rule: reasonRule(r) }),
      };
    });
}

/* ═══════════════════ 汇总 ═══════════════════ */
const total = R.length;
const passed = R.filter(x => x.ok).length;
const failed = total - passed;

console.log('\n===== 汇总 =====');
if (failed) {
  console.log('失败编号：' + R.filter(x => !x.ok).map(x => x.id).join(', '));
}
if (MISSING.length) console.log('未落地模块：' + MISSING.join(', '));
console.log(`${passed}/${total} passed`);

let ts = '';
try { ts = new Date().toISOString(); } catch (e) { ts = String(Date.now()); }
const report = {
  ts, total, passed, failed,
  blocked: MISSING,
  items: R.map(x => ({ id: x.id, ok: x.ok, msg: x.msg, sec: x.sec })),
};
try {
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 1), 'utf8');
  console.log('报告：tools/engine_last_report.json');
} catch (e) {
  console.log('报告写入失败：' + ((e && e.message) || e));
}

if (MISSING.length) process.exit(2);
if (failed) process.exit(1);
process.exit(0);
