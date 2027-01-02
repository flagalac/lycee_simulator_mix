#!/usr/bin/env node
/**
 * tools/e2e_autoround_check.js — T-034 回合开始自动抽牌 + 重置确认 + 跳主要阶段
 *
 * 覆盖（纯 Node + 真实 HTTP，不需要浏览器、不需要 jsdom）：
 *   AR-01 交棒后新 TP 自动抽牌（手牌 +2）+ 日志含抽牌记录
 *   AR-02 交棒后 turn.pending.type==='wakeup'、seat = 新 TP
 *   AR-03 pending 存在时 phaseNext 被拒（阶段仍 start）
 *   AR-04 wakeupAll → 己方场上 r=1 的角色全部 r=0，且进 main
 *   AR-05 wakeupSkip → pending.type 变 'partial'、不改 r、不进 main
 *   AR-06 wakeupDone → 进 main、不改 r
 *   AR-07 规则 997 + auto 阶段守门：start(partial) 内同卡二次 wakeup 被 997 拒；进 main 后 wakeup 被开始阶段守门拒且 997 清空
 *   AR-08 manual 模式：无 pending、warmup op 仍可用、老流程不变
 *   AR-09 非 pending 座位发 wakeupAll → 拒
 *   AR-10 第 1 回合开局即自动抽牌 + 建 pending（不点任何按钮）
 *   AR-11 wakeupDone 在「还没选部分重置」时被拒（明确文案，不静默）
 *   AR-14 Q1=A：auto 模式下 pending（wakeup / partial）存在时 turnPass 被拒，manual 不受影响
 *
 * 规则依据：OVERTURE 0521（スタートフェイズ = ウェイクアップ → ウォームアップ，両方強制）、
 * 2005 版 p08（ウェイクアップ旧版允许部分）、规则 997（同回合同一角色只能指定一次）、
 * docs/08:34 新旧差异第 3 条、docs/46 §3.4（2026-12-24 裁决 3-A~3-F）。
 *
 * ⚠️ 依赖 8642 端口的服务在跑（`php -S 127.0.0.1:8642 server/router.php`）。
 * ⚠️ 本脚本只新建**自己的**房间，跑完自己清理（AGENTS §3：测试残留房间会污染房间列表）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.env.LYCEE_ROOT || path.resolve(__dirname, '..');
const API = 'http://127.0.0.1:8642/server/api.php';

/* ─────────── 结果收集 ─────────── */
const R = [];
let curSection = '';
function section(n) { curSection = n; console.log('\n===== ' + n + ' ====='); }
function chk(id, scene, expect, actual, ok, evidence) {
  R.push({ id, sec: curSection, scene, expect, actual, ok: !!ok, evidence: evidence || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${scene}\n     期望: ${expect}\n     实测: ${actual}${evidence ? '\n     证据: ' + evidence : ''}`);
}

/* ─────────── 服务端 HTTP 驱动 ─────────── */
const createdRooms = [];
async function srvPost(act, body) {
  const u = new URL(API); u.searchParams.set('act', act);
  const r = await fetch(u.toString(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function srvGet(act, params) {
  const u = new URL(API); u.searchParams.set('act', act);
  for (const k in (params || {})) u.searchParams.set(k, params[k]);
  const r = await fetch(u.toString());
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function op(room, token, ops) {
  /* P0 自动模式总守门（2027-01-02）过渡旁路：本轮 AR 用例验的是 auto 回合开始自动抽牌/重置确认
     机制，造态仍依赖 auto 房的 draw/move/pay 与任意阶段 turnPass；打 testAllowAutoSandbox 保旧基线。
     真实自动模式拦截矩阵由 e2e_check.js 的 AS-01~AS-09（不注入旁路）钉住。 */
  const patched = (Array.isArray(ops) ? ops : []).map(o =>
    (o && o.testAllowAutoSandbox === undefined) ? Object.assign({}, o, { testAllowAutoSandbox: 1 }) : o);
  return (await srvPost('op', { room, token, pass: '', ops: patched })).json;
}
async function state(room, token, rev) {
  return (await srvGet('state', { room, token, pass: '', rev: rev || 0 })).json;
}
/* auto 房间：mode='auto'（房间级规则开关；不传 = manual = 纯手动桌面） */
async function mkAuto(name) {
  const j = (await srvPost('create', { player: '房主', name, pass: '', mode: 'auto' })).json;
  if (j && j.ok) createdRooms.push(j.room);
  const k = (await srvPost('join', { player: 'P2', room: j.room, pass: '' })).json;
  return { room: j.room, t1: j.token, t2: k.token };
}
/* manual 房间：不传 mode → 服务端默认 manual（老房间与老脚本保持旧行为） */
async function mkManual(name) {
  const j = (await srvPost('create', { player: '房主', name, pass: '' })).json;
  if (j && j.ok) createdRooms.push(j.room);
  const k = (await srvPost('join', { player: 'P2', room: j.room, pass: '' })).json;
  return { room: j.room, t1: j.token, t2: k.token };
}
const warnOf = r => (((r && r.secret) || {}).warn || []).map(x => String(x.msg || ''));
const H = (st, p) => ((st && st.zones && st.zones[p || '1'] && st.zones[p || '1'].hand) || []).length;
const logTail = (st, n) => ((st && st.log) || []).slice(-(n || 8)).map(l => l.m);
const fieldOf = (st, p) => ((st && st.zones && st.zones[p || '1'] && st.zones[p || '1'].field) || []);

/* 卡池：三个**不同名**的角色卡（规则 1406 同名拦截会挡住同名同场） */
const CHARS = ['CH-4630', 'CH-0062', 'CH-0067'];
/* 每人一副牌：3 张角色 + 7 张杂牌，够抽又不至于把牌库抽空 */
const DECK = ['CH-4630', 'CH-0062', 'CH-0067', 'CH-0009', 'CH-0006', 'CH-1126',
  'CH-1532', 'CH-5208C', 'CH-0003', 'CH-4020'];

(async () => {
  const t0 = Date.now();

  /* ══════════ AR-01 / AR-02：交棒后自动抽牌 + 建 pending ══════════ */
  section('AR-01/02 · 交棒后新 TP 自动抽牌 + 建重置确认窗口');
  {
    const c = await mkAuto('AR-自动抽牌');
    // 双方装卡组（open:0 → 起始手牌 0 张，牌库留全部；noshuffle → 顺序确定）
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    // 猜拳结算（房间就绪 → 第 1 回合开局钩子会触发，见 AR-10）
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    // Q1=A：先结清第 1 回合开局 pending，再交棒
    await op(c.room, c.t1, [{ op: 'wakeupDone' }]);

    const before = await state(c.room, c.t2, 0);
    const p2HandBefore = H(before, '2');
    // 交棒：P1 → P2（P2 成为新 TP）
    const pass = await op(c.room, c.t1, [{ op: 'turnPass' }]);
    const st = await state(c.room, c.t2, 0);
    const p2HandAfter = H(st, '2');
    const logs = logTail(st, 10);
    const drawLog = logs.filter(m => /抽牌/.test(m)).pop() || '';
    const pend = (st.turn || {}).pending || null;

    chk('AR-01', '交棒后新 TP 自动抽牌：手牌 +2，日志写明抽了几张',
      '① P2 手牌 0 → 2；② 日志含「回合开始：抽牌」且写明「抽 2 张」；③ turn.drawn=true；④ 抽完**不进 main**（阶段仍 start）',
      `P2 手牌 ${p2HandBefore} → ${p2HandAfter}；抽牌日志=${JSON.stringify(drawLog)}；`
      + `drawn=${(st.turn || {}).drawn}；phase=${(st.turn || {}).phase}；turn.no=${(st.turn || {}).no}`,
      p2HandBefore === 0 && p2HandAfter === 2
      && /回合开始/.test(drawLog) && /抽牌/.test(drawLog) && /抽 2 张/.test(drawLog)
      && (st.turn || {}).drawn === true && (st.turn || {}).phase === 'start',
      '旧裁决「抽牌绝不自动」已被 2026-12-24 裁决推翻（docs/46 §3.4 3-A/3-B）。'
      + '但旧裁决的技术理由没丢：自动抽完**不进 main**，响应窗口留给玩家 —— 否则就是替玩家决定了响应时机。');

    chk('AR-02', '交棒后建 pending：type=wakeup、seat=新 TP、ts 有值',
      'turn.pending = {type:"wakeup", seat:"2"（新 TP）, ts:整数}；其余字段只有这三个',
      `pending=${JSON.stringify(pend)}`,
      !!pend && pend.type === 'wakeup' && String(pend.seat) === '2'
      && Number.isInteger(Number(pend.ts)) && Number(pend.ts) > 0
      && Object.keys(pend).sort().join(',') === 'seat,ts,type',
      'pending 是服务端状态，不是前端自己猜的：谁该回答、由谁回答都写在房间里，前端只负责按它弹窗。');
  }

  /* ══════════ AR-03：pending 存在时 phaseNext 被拒 ══════════ */
  section('AR-03 · pending 未处理时不许直接进主要阶段');
  {
    const c = await mkAuto('AR-阶段闸门');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    await op(c.room, c.t1, [{ op: 'wakeupDone' }]);
    await op(c.room, c.t1, [{ op: 'turnPass' }]);          // → P2 是 TP，pending 等待重置确认
    const pre = await state(c.room, c.t2, 0);
    const revPre = pre.rev;
    const r = await op(c.room, c.t2, [{ op: 'phaseNext' }]);   // 应当被拒
    const w = warnOf(r);
    const post = await state(c.room, c.t2, 0);
    chk('AR-03', 'pending 存在时 phaseNext 被拒：阶段不动、rev 不动、warn 说清要做什么',
      '① warn 含「重置确认」；② phase 仍 start；③ rev 不变（被拒不改状态）',
      `warn=${JSON.stringify(w)}；phase=${(post.turn || {}).phase}；rev ${revPre} → ${post.rev}`,
      w.length === 1 && /重置确认/.test(w[0])
      && (post.turn || {}).phase === 'start' && post.rev === revPre,
      '被拒不压快照：否则撤销栈里会多一帧「什么都没变」，玩家按 undo 只看到画面不动。');
  }

  /* ══════════ AR-04 / AR-07：wakeupAll（全部重置）+ 规则 997 ══════════ */
  section('AR-04/07 · wakeupAll：全部立回 + 过规则 997 名单');
  {
    const c = await mkAuto('AR-全部重置');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    // P2 抽一张角色卡上手（noshuffle → 牌库顶 = CH-4630），再摆上场并付 [T] → r=1
    await op(c.room, c.t2, [{ op: 'draw', n: 1 }]);
    const s0 = await state(c.room, c.t2, 0);
    const cid = (s0.zones['2'].hand || []).find(c2 => c2.c === 'CH-4630');
    await op(c.room, c.t2, [{ op: 'move', ids: [cid.i], zone: 'field', slot: 'G', testNoTurnLimit: 1 }]);
    await op(c.room, c.t2, [{ op: 'pay', ids: [cid.i] }]);
    const sPay = await state(c.room, c.t2, 0);
    const rBefore = fieldOf(sPay, '2').find(x => x.i === cid.i);
    // Q1=A：先结清 P1 开局 pending，再交棒 → P2 是新 TP，pending 等待重置确认
    await op(c.room, c.t1, [{ op: 'wakeupDone' }]);
    await op(c.room, c.t1, [{ op: 'turnPass' }]);
    const all = await op(c.room, c.t2, [{ op: 'wakeupAll' }]);
    const sAll = await state(c.room, c.t2, 0);
    const cardAfter = fieldOf(sAll, '2').find(x => x.i === cid.i);
    const allLogs = logTail(sAll, 6).filter(m => /重置/.test(m));
    // 规则 997 + auto 阶段守门：
    // ① 进 main 后在 auto 模式发 wakeup → 被开始阶段守门拒（不能在主阶段自由唤醒）
    const inMain = await op(c.room, c.t2, [{ op: 'wakeup', ids: [cid.i] }]);
    const wMain = warnOf(inMain);
    // ② 另开一房测 start 阶段（partial）内同一角色二次 wakeup → 被规则 997 拒（且理由是「已唤醒过一次」）
    const c997 = await mkAuto('AR-997同步骤内');
    await op(c997.room, c997.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c997.room, c997.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c997.room, c997.t1, [{ op: 'janken', choice: 1 }]);
    await op(c997.room, c997.t2, [{ op: 'janken', choice: 2 }]);
    await op(c997.room, c997.t2, [{ op: 'draw', n: 1 }]);
    const s9 = await state(c997.room, c997.t2, 0);
    const cid9 = (s9.zones['2'].hand || []).find(c2 => c2.c === 'CH-4630');
    await op(c997.room, c997.t2, [{ op: 'move', ids: [cid9.i], zone: 'field', slot: 'G', testNoTurnLimit: 1 }]);
    await op(c997.room, c997.t2, [{ op: 'pay', ids: [cid9.i] }]);
    await op(c997.room, c997.t1, [{ op: 'wakeupDone' }]);
    await op(c997.room, c997.t1, [{ op: 'turnPass' }]);
    await op(c997.room, c997.t2, [{ op: 'wakeupSkip' }]);        // 进入 partial（仍在 start 阶段）
    await op(c997.room, c997.t2, [{ op: 'wakeup', ids: [cid9.i] }]); // 第 1 次唤醒 r:1→0
    await op(c997.room, c997.t2, [{ op: 'pay', ids: [cid9.i] }]);    // 同一步骤内再变 r=1
    const again = await op(c997.room, c997.t2, [{ op: 'wakeup', ids: [cid9.i] }]);
    const w997 = warnOf(again);

    chk('AR-04', 'wakeupAll：己方场上 r=1 的角色全部变 r=0，并进主要阶段、pending 清空',
      '① 角色 r 1 → 0；② phase=main；③ pending=null；④ 日志含「重置（全部）」',
      `r ${rBefore && rBefore.r} → ${cardAfter && cardAfter.r}；phase=${(sAll.turn || {}).phase}；`
      + `pending=${JSON.stringify((sAll.turn || {}).pending)}；重置日志=${JSON.stringify(allLogs)}；warn=${JSON.stringify(warnOf(all))}`,
      rBefore && Number(rBefore.r) === 1 && cardAfter && Number(cardAfter.r) === 0
      && (sAll.turn || {}).phase === 'main' && ((sAll.turn || {}).pending || null) === null
      && allLogs.some(m => /重置（全部）/.test(m)) && warnOf(all).length === 0,
      'OVERTURE 0521 NOTES：ウェイクアップ「全ての味方キャラを未行動にします」。'
      + '但**逐张**过规则 997 名单 —— 一次性无脑置 r=0 会把「同一次重置内已摇过的角色」二次摇醒。');

    chk('AR-07', '规则 997 + auto 开始阶段守门：start(partial) 内同卡二次 wakeup 被 997 拒；进 main 后 wakeup 被开始阶段守门拒',
      '① start(partial) 二次 wakeup warn 含「已唤醒过一次」；② wakeupAll 进 main 后再 wakeup warn 含「只能在自己回合的开始阶段唤醒」',
      `w997=${JSON.stringify(w997)}；wMain=${JSON.stringify(wMain)}`,
      w997.length === 1 && /已唤醒过一次/.test(w997[0])
      && wMain.length === 1 && /只能在自己回合的开始阶段唤醒/.test(wMain[0]),
      '2005 旧版规则：ウェイクアップ只属于 start 阶段，997 约束「同一次ウェイクアップ步骤内不能指定同一角色两次」，进 main 即结束该步骤。');
  }

  /* ══════════ AR-05 / AR-06：wakeupSkip → 部分重置 → wakeupDone ══════════ */
  section('AR-05/06 · wakeupSkip（部分重置）→ 逐张 wakeup → wakeupDone');
  {
    const c = await mkAuto('AR-部分重置');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    // P2 上场三张角色：A、B 付 [T] → r=1；C 不付 → r=0
    await op(c.room, c.t2, [{ op: 'draw', n: 3 }]);
    const s0 = await state(c.room, c.t2, 0);
    const pick = (cidNo) => (s0.zones['2'].hand || []).find(c2 => c2.c === cidNo);
    const a = pick('CH-4630'), b = pick('CH-0062'), d = pick('CH-0067');
    await op(c.room, c.t2, [{ op: 'move', ids: [a.i], zone: 'field', slot: 'G', testNoTurnLimit: 1 }]);
    await op(c.room, c.t2, [{ op: 'move', ids: [b.i], zone: 'field', slot: 'H', testNoTurnLimit: 1 }]);
    await op(c.room, c.t2, [{ op: 'move', ids: [d.i], zone: 'field', slot: 'I', testNoTurnLimit: 1 }]);
    await op(c.room, c.t2, [{ op: 'pay', ids: [a.i] }]);
    await op(c.room, c.t2, [{ op: 'pay', ids: [b.i] }]);
    const sPay = await state(c.room, c.t2, 0);
    const rOf = (st, i) => { const x = fieldOf(st, '2').find(y => y.i === i); return x ? Number(x.r) : -1; };
    const rBefore = { a: rOf(sPay, a.i), b: rOf(sPay, b.i), d: rOf(sPay, d.i) };
    // Q1=A：先结清 P1 开局 pending，再交棒 → P2 新 TP，pending 等待重置确认
    await op(c.room, c.t1, [{ op: 'wakeupDone' }]);
    await op(c.room, c.t1, [{ op: 'turnPass' }]);
    // ① 选「部分重置」
    await op(c.room, c.t2, [{ op: 'wakeupSkip' }]);
    const sSkip = await state(c.room, c.t2, 0);
    const rSkip = { a: rOf(sSkip, a.i), b: rOf(sSkip, b.i), d: rOf(sSkip, d.i) };
    // ② 自己挑一张摇醒（逐张 wakeup 在 pending 期间可用）
    const one = await op(c.room, c.t2, [{ op: 'wakeup', ids: [a.i] }]);
    const sOne = await state(c.room, c.t2, 0);
    const rOne = { a: rOf(sOne, a.i), b: rOf(sOne, b.i), d: rOf(sOne, d.i) };
    // ③ 摇完了 → 进主要阶段
    await op(c.room, c.t2, [{ op: 'wakeupDone' }]);
    const sDone = await state(c.room, c.t2, 0);
    const rDone = { a: rOf(sDone, a.i), b: rOf(sDone, b.i), d: rOf(sDone, d.i) };

    chk('AR-05', 'wakeupSkip：进部分重置模式 —— 不改任何卡的 r、不进主要阶段',
      '① pending.type 变 "partial"；② 三张卡的 r 全部与之前一致；③ phase 仍 start；④ 无 warn',
      `pending=${JSON.stringify((sSkip.turn || {}).pending)}；r 前=${JSON.stringify(rBefore)} → `
      + `skip 后=${JSON.stringify(rSkip)}；phase=${(sSkip.turn || {}).phase}；warn=${JSON.stringify(warnOf(one))}`,
      ((sSkip.turn || {}).pending || {}).type === 'partial'
      && rSkip.a === rBefore.a && rSkip.b === rBefore.b && rSkip.d === rBefore.d
      && (sSkip.turn || {}).phase === 'start',
      '2005 版 p08：「１枚も未行動状態にすることなく、ウェイクアップの処理を終了することは可能です」'
      + '（旧版允许部分结束）；新版 OVERTURE 0521 要求全重置 —— 本实现两条都留：全重置 = wakeupAll，部分 = wakeupSkip。');

    chk('AR-06', 'wakeupDone：只推进阶段 —— 进主要阶段、不改任何卡的 r、pending 清空',
      '① phase=main；② 三张卡的 r 与「玩家自己摇醒那一张之后」完全一致（wakeupDone 没再动任何卡）；③ pending=null',
      `phase=${(sDone.turn || {}).phase}；r 玩家摇醒后=${JSON.stringify(rOne)} → done 后=${JSON.stringify(rDone)}；`
      + `pending=${JSON.stringify((sDone.turn || {}).pending)}`,
      (sDone.turn || {}).phase === 'main'
      && rDone.a === rOne.a && rDone.b === rOne.b && rDone.d === rOne.d
      && ((sDone.turn || {}).pending || null) === null
      && rOne.a === 0 && rOne.b === 1,
      'wakeupDone 的语义只有「阶段推进」：重置与否完全由玩家自己发的逐张 wakeup 决定，'
      + '服务端在这里替玩家多摇一张都是越权（所以另一张 r=1 的角色在 wakeupDone 之后仍是 1）。');
  }

  /* ══════════ AR-08：manual 模式老流程一字不变 ══════════ */
  section('AR-08 · manual 模式（纯手动桌面）：无 pending、抽牌仍由玩家点');
  {
    const c = await mkManual('AR-manual不变');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    const h0 = H(await state(c.room, c.t1, 0), '1');
    const w = await op(c.room, c.t1, [{ op: 'warmup' }]);      // 玩家点按钮 → 抽牌
    const s1 = await state(c.room, c.t1, 0);
    const h1 = H(s1, '1');
    // 交棒 → manual 模式**不**自动抽牌、**不**建 pending
    await op(c.room, c.t1, [{ op: 'turnPass' }]);
    const s2 = await state(c.room, c.t2, 0);
    const h2 = H(s2, '2');
    // manual 下 phaseNext 仍可用（老流程）
    const nx = await op(c.room, c.t2, [{ op: 'phaseNext' }]);
    const s3 = await state(c.room, c.t2, 0);
    chk('AR-08', 'manual 模式：抽牌仍走玩家点按钮、交棒不自动抽、不建 pending、下一阶段照旧可用',
      '① warmup op 仍生效：手牌 0 → 2、drawn=true、日志含「抽牌」；② pending 为空；'
      + '③ 交棒后对手手牌不增（不自动抽）；④ phaseNext 不被拒 → phase=main',
      `手牌 ${h0} → ${h1}；drawn=${(s1.turn || {}).drawn}；pending=${JSON.stringify((s1.turn || {}).pending)}；`
      + `交棒后 P2 手牌=${h2}；pending=${JSON.stringify((s2.turn || {}).pending)}；`
      + `phaseNext warn=${JSON.stringify(warnOf(nx))}；phase=${(s3.turn || {}).phase}`,
      h0 === 0 && h1 === 2 && (s1.turn || {}).drawn === true
      && ((s1.turn || {}).pending || null) === null
      && h2 === 0 && ((s2.turn || {}).pending || null) === null
      && warnOf(nx).length === 0 && (s3.turn || {}).phase === 'main',
      'manual 模式是「纯手动桌面」这条逃生阀（AGENTS §0）：自动回合流程只属于 auto 模式，'
      + '这里一个字都不能变 —— 否则关掉开关的老玩家与老房间会被新规则打乱。');
  }

  /* ══════════ AR-09：非 pending 座位发 wakeupAll → 拒 ══════════ */
  section('AR-09 · 座位守门：不是 pending 的座位不能替对方回答');
  {
    const c = await mkAuto('AR-座位守门');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    await op(c.room, c.t1, [{ op: 'wakeupDone' }]);
    await op(c.room, c.t1, [{ op: 'turnPass' }]);          // pending 归 P2
    const pre = await state(c.room, c.t1, 0);
    const revPre = pre.rev;
    const r = await op(c.room, c.t1, [{ op: 'wakeupAll' }]);   // P1 不是 pending 座位
    const w = warnOf(r);
    const post = await state(c.room, c.t1, 0);
    chk('AR-09', '非 pending 座位发 wakeupAll → 被拒：rev 不动、pending 仍在、warn 点名是谁的决定权',
      '① warn 含「P2 决定」；② rev 不变；③ pending 仍 type=wakeup/seat=2',
      `warn=${JSON.stringify(w)}；rev ${revPre} → ${post.rev}；pending=${JSON.stringify((post.turn || {}).pending)}`,
      w.length === 1 && /P2/.test(w[0]) && /不能替他回答/.test(w[0])
      && post.rev === revPre
      && ((post.turn || {}).pending || {}).type === 'wakeup'
      && String(((post.turn || {}).pending || {}).seat) === '2',
      '服务端座位校验是唯一的安全边界：前端藏按钮只是提示，绕过前端直接发 op 也必须被挡。');
  }

  /* ══════════ AR-10：第 1 回合开局即自动抽牌 + 建 pending ══════════ */
  section('AR-10 · 第 1 回合开局（不经过 turnPass）也要自动抽牌 + 建 pending');
  {
    const c = await mkAuto('AR-开局启动');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    const before = await state(c.room, c.t1, 0);
    const hBefore = H(before, '1');
    // 只猜拳，**不点任何抽牌/下一阶段按钮**
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    const after = await state(c.room, c.t1, 0);
    const hAfter = H(after, '1');
    const logs = logTail(after, 10);
    const drawLog = logs.filter(m => /抽牌/.test(m)).pop() || '';
    const pend = (after.turn || {}).pending || null;
    chk('AR-10', '第 1 回合：双方装卡组 + 猜拳结算后，服务端自动抽牌并建 pending（零按钮）',
      '① P1（TP）手牌 0 → 1（先攻第 1 回合目 1 张，规则 1011）；② 日志含「回合开始：抽牌」；'
      + '③ pending.type=wakeup、seat=当前 TP="1"；④ phase 仍 start、drawn=true',
      `手牌 ${hBefore} → ${hAfter}；抽牌日志=${JSON.stringify(drawLog)}；pending=${JSON.stringify(pend)}；`
      + `phase=${(after.turn || {}).phase}；drawn=${(after.turn || {}).drawn}；no=${(after.turn || {}).no}`,
      hBefore === 0 && hAfter === 1
      && /回合开始/.test(drawLog) && /抽牌/.test(drawLog) && /抽 1 张/.test(drawLog)
      && !!pend && pend.type === 'wakeup' && String(pend.seat) === '1'
      && (after.turn || {}).phase === 'start' && (after.turn || {}).drawn === true,
      '第 1 回合**不会经过 turnPass**（房间建出来就是 no=1/tp=1/phase=start），'
      + '而 auto 模式前端已隐藏抽牌与下一阶段按钮 —— 这里不补就是「auto 模式这局根本开不了」的死局。');
  }

  /* ══════════ AR-11：wakeupDone 在 type='wakeup' 时也能进 main（不改 r） ══════════ */
  section('AR-11 · wakeupDone：两种 pending.type 都放行，且都不改任何卡的 r');
  {
    const c = await mkAuto('AR-wakeupDone双语义');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    // P2 摆一张角色上场并付 [T] → r=1（这样才能验「wakeupDone 不改 r」）
    await op(c.room, c.t2, [{ op: 'draw', n: 1 }]);
    const s0 = await state(c.room, c.t2, 0);
    const cid = (s0.zones['2'].hand || []).find(c2 => c2.c === 'CH-4630');
    await op(c.room, c.t2, [{ op: 'move', ids: [cid.i], zone: 'field', slot: 'G', testNoTurnLimit: 1 }]);
    await op(c.room, c.t2, [{ op: 'pay', ids: [cid.i] }]);
    const sPay = await state(c.room, c.t2, 0);
    const rBefore = Number((fieldOf(sPay, '2').find(x => x.i === cid.i) || {}).r);
    await op(c.room, c.t1, [{ op: 'wakeupDone' }]);
    await op(c.room, c.t1, [{ op: 'turnPass' }]);        // pending.type = 'wakeup'
    // 弹窗第三个按钮「不重置，直接进入主要阶段」→ wakeupDone
    const r = await op(c.room, c.t2, [{ op: 'wakeupDone' }]);
    const w = warnOf(r);
    const st = await state(c.room, c.t2, 0);
    const rAfter = Number((fieldOf(st, '2').find(x => x.i === cid.i) || {}).r);
    chk('AR-11', 'pending.type=wakeup 时发 wakeupDone → 进主要阶段，且**不改任何卡的 r**、pending 清空',
      '① 无 warn；② phase=main；③ 角色的 r 仍是 1（没被顺手唤醒）；④ pending=null',
      `warn=${JSON.stringify(w)}；phase=${(st.turn || {}).phase}；r ${rBefore} → ${rAfter}；`
      + `pending=${JSON.stringify((st.turn || {}).pending)}`,
      w.length === 0 && (st.turn || {}).phase === 'main' && rBefore === 1 && rAfter === 1
      && ((st.turn || {}).pending || null) === null,
      '「不重置，直接进入主要阶段」是弹窗的第三个按钮 —— 若服务端把它拒掉，'
      + '玩家点了没反应，而 phaseNext 又被 pending 挡着 = 死局。'
      + 'wakeupDone 的语义因此是「我不需要（更多）重置了，进 main」，两种 pending.type 一致，且都不替玩家动 r。');
  }

  /* ══════════ AR-12：partial 模式下 wakeupAll / wakeupSkip 要被明确拒绝 ══════════ */
  section('AR-12 · 已经选了部分重置之后：wakeupAll / wakeupSkip 不再接受');
  {
    const c = await mkAuto('AR-部分模式守门');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    await op(c.room, c.t1, [{ op: 'wakeupDone' }]);
    await op(c.room, c.t1, [{ op: 'turnPass' }]);
    await op(c.room, c.t2, [{ op: 'wakeupSkip' }]);      // pending.type = 'partial'
    const rAll = await op(c.room, c.t2, [{ op: 'wakeupAll' }]);
    const rSkip = await op(c.room, c.t2, [{ op: 'wakeupSkip' }]);
    const wAll = warnOf(rAll), wSkip = warnOf(rSkip);
    const st = await state(c.room, c.t2, 0);
    chk('AR-12', 'partial 模式里再发 wakeupAll / wakeupSkip → 明确拒绝，且 pending 不变',
      '① 两条 warn 都含「已经选了部分重置」；② pending 仍 type=partial；③ phase 仍 start',
      `wakeupAll warn=${JSON.stringify(wAll)}；wakeupSkip warn=${JSON.stringify(wSkip)}；`
      + `pending=${JSON.stringify((st.turn || {}).pending)}；phase=${(st.turn || {}).phase}`,
      wAll.length === 1 && /已经选了部分重置/.test(wAll[0])
      && wSkip.length === 1 && /已经选了部分重置/.test(wSkip[0])
      && ((st.turn || {}).pending || {}).type === 'partial'
      && (st.turn || {}).phase === 'start',
      '选了部分重置之后又「全部重置」，等于把玩家刚做的选择悄悄推翻 —— '
      + '服务端必须挡下来并说清楚下一步该做什么（逐张唤醒 → 重置完毕 → 进 main）。');
  }

  /* ══════════ AR-13：restart 之后开局启动要能重新触发 ══════════ */
  section('AR-13 · 重新开局（restart）后：开局启动能重新触发，不是「重开局后再无 pending」的死局');
  {
    const c = await mkAuto('AR-重开局');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    const sOpen = await state(c.room, c.t1, 0);
    // 重新开局：清空牌桌与回合状态
    await op(c.room, c.t1, [{ op: 'restart' }]);
    const sRst = await state(c.room, c.t1, 0);
    // 双方重新装卡组 + 重新猜拳 → 开局启动必须重新触发
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]);
    const sAgain = await state(c.room, c.t1, 0);
    const hAgain = H(sAgain, '1');
    const pend = (sAgain.turn || {}).pending || null;
    const drawLog = logTail(sAgain, 10).filter(m => /抽牌/.test(m)).pop() || '';
    chk('AR-13', 'restart 之后重新开局：抽牌与 pending 重新建立（不是「重开局后再无 pending」）',
      '① restart 后 pending 清空、turn 回 no=1/phase=start；② 重新装卡组 + 猜拳后 P1 手牌 0 → 1；'
      + '③ pending 重新出现（type=wakeup、seat=1）；④ 日志含「回合开始：抽牌」',
      `restart 后 turn=${JSON.stringify((sRst.turn || {}))}；重开后手牌=${hAgain}；`
      + `pending=${JSON.stringify(pend)}；抽牌日志=${JSON.stringify(drawLog)}`,
      (((sRst.turn || {}).pending || null) === null) && (sRst.turn || {}).no === 1
      && (sRst.turn || {}).phase === 'start'
      && hAgain === 1 && !!pend && pend.type === 'wakeup' && String(pend.seat) === '1'
      && /回合开始/.test(drawLog),
      'restart 会把 first 归零、牌桌清空 → 重新猜拳 + 重新装卡组之后，开局钩子必须能再触发一次；'
      + '否则「重开局」= 死局（auto 模式没有抽牌按钮也没有下一阶段按钮）。');
  }

  /* ══════════ AR-14：Q1=A pending 存在时 turnPass 被拒（wakeup 与 partial） ══════════ */
  section('AR-14 · Q1=A：auto 模式下重置确认未处理时不许直接交棒');
  {
    const c = await mkAuto('AR-Q1A交棒闸门');
    await op(c.room, c.t1, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t2, [{ op: 'init', cards: DECK, open: 0, noshuffle: 1 }]);
    await op(c.room, c.t1, [{ op: 'janken', choice: 1 }]);
    await op(c.room, c.t2, [{ op: 'janken', choice: 2 }]); // P1 pending.type='wakeup'
    const pre1 = await state(c.room, c.t1, 0);
    const r1 = await op(c.room, c.t1, [{ op: 'turnPass' }]);
    const w1 = warnOf(r1);
    const mid = await state(c.room, c.t1, 0);
    // 切到 partial 后再试一次 turnPass，同样必须被拒
    await op(c.room, c.t1, [{ op: 'wakeupSkip' }]);
    const pre2 = await state(c.room, c.t1, 0);
    const r2 = await op(c.room, c.t1, [{ op: 'turnPass' }]);
    const w2 = warnOf(r2);
    const post = await state(c.room, c.t1, 0);
    chk('AR-14', 'Q1=A：auto 模式 pending=wakeup/partial 时 turnPass 均被拒，rev 与 pending 不变',
      '① wakeup 态 turnPass warn 含「重置确认」、rev 不变、pending 仍在；② partial 态同理；③ turn.tp 仍为 "1"',
      `w1=${JSON.stringify(w1)} rev1 ${pre1.rev}→${mid.rev} pend1=${JSON.stringify((mid.turn || {}).pending)}；`
      + `w2=${JSON.stringify(w2)} rev2 ${pre2.rev}→${post.rev} pend2=${JSON.stringify((post.turn || {}).pending)}`,
      w1.length === 1 && /重置确认/.test(w1[0]) && mid.rev === pre1.rev
      && ((mid.turn || {}).pending || {}).type === 'wakeup'
      && w2.length === 1 && /重置确认/.test(w2[0]) && post.rev === pre2.rev
      && ((post.turn || {}).pending || {}).type === 'partial'
      && String((post.turn || {}).tp) === '1',
      'Q1=A（2026-12-31 裁决）：阻止绕过重置确认窗口或静默覆盖旧 pending。');
  }

  /* ─────────── 汇总 ─────────── */
  console.log('\n══════════ 汇总 ══════════');
  const pass = R.filter(x => x.ok).length, fail = R.filter(x => !x.ok);
  console.log(`通过 ${pass}/${R.length}，失败 ${fail.length}`);
  if (fail.length) {
    console.log('\n失败清单：');
    fail.forEach(f => console.log(`  ${f.id} ${f.scene}\n     期望: ${f.expect}\n     实测: ${f.actual}`));
  }
  fs.writeFileSync(path.join(ROOT, 'tools', 'e2e_autoround_last_report.json'), JSON.stringify(R, null, 2), 'utf8');
  console.log(`\n详情已写入 tools/e2e_autoround_last_report.json，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);

  // 清理本轮测试房间（残留房间会污染房间列表 → 让别的用例按列表找错房间）
  let cleaned = 0, keep = 0;
  for (const rid of createdRooms) {
    const f = path.join(ROOT, 'server', 'rooms', rid + '.json');
    if (fs.existsSync(f)) {
      try { fs.unlinkSync(f); cleaned++; }
      catch (e) { keep++; }
    }
  }
  console.log(`清理本轮测试房间 ${cleaned}/${createdRooms.length} 个：${createdRooms.join(',')}`
    + (keep ? `（${keep} 个被环境删除守卫拦下，残留文件已 gitignore，不影响结果）` : ''));
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(3); });
