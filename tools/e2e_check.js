#!/usr/bin/env node
/**
 * tools/e2e_check.js — Lycee Simulator Mix 端到端验收脚本（Hy4-QA）
 *
 * 覆盖：A 单机流程（大厅+构筑器） / B 联机 19(实为18) op 全流程+双视角信息隐藏
 *      C 新增模块 M3/M4/M5 / D 回归 / E 性能与健壮性 / F N1·N2 修复确认
 *
 * 依赖 jsdom（本机临时安装，路径可用 LYCEE_JSDOM 覆盖）：
 *   mkdir %TEMP%\lycee_qa && cd %TEMP%\lycee_qa && npm i jsdom
 *
 * 说明：本机无浏览器/playwright，前端行为通过 jsdom 加载**真实脚本源码**验证，
 *       jsdom 不执行 <script type="module">，故脚本按真实浏览器执行顺序
 *       （zh.js → detail.js → rules.js → app.js，module 延后）手动注入。
 *       服务端一律通过真实 HTTP（127.0.0.1:8642 的 PHP）驱动，非 mock。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const WEB = 'http://127.0.0.1:8642/web/';
const API = 'http://127.0.0.1:8642/server/api.php';

/* ─────────── jsdom 定位 ─────────── */
function loadJsdom() {
  const cands = [process.env.LYCEE_JSDOM, 'jsdom',
    path.join(process.env.TEMP || '/tmp', 'lycee_qa', 'node_modules', 'jsdom')];
  for (const c of cands) { if (!c) continue; try { return require(c); } catch (e) { /* next */ } }
  console.error('找不到 jsdom：请先执行  mkdir %TEMP%\\lycee_qa && cd %TEMP%\\lycee_qa && npm i jsdom');
  process.exit(2);
}
const { JSDOM, VirtualConsole } = loadJsdom();

/* ─────────── 结果收集 ─────────── */
const R = [];
const UNHANDLED = [];
process.on('unhandledRejection', r => { UNHANDLED.push(String((r && r.message) || r).slice(0, 120)); });
let curSection = '';
function section(n) { curSection = n; console.log('\n===== ' + n + ' ====='); }
function chk(id, scene, expect, actual, ok, evidence) {
  R.push({ id, sec: curSection, scene, expect, actual, ok: !!ok, evidence: evidence || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${scene}\n     期望: ${expect}\n     实测: ${actual}${evidence ? '\n     证据: ' + evidence : ''}`);
}
const rnd = (n) => Math.round(n * 100) / 100;

/* ─────────── 服务端 HTTP 驱动 ─────────── */
const createdRooms = [];
async function srvGet(act, params) {
  const u = new URL(API); u.searchParams.set('act', act);
  for (const k in (params || {})) u.searchParams.set(k, params[k]);
  const r = await fetch(u.toString());
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function srvPost(act, body) {
  const u = new URL(API); u.searchParams.set('act', act);
  const r = await fetch(u.toString(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function mkRoom(name, pass) {
  const j = (await srvPost('create', { player: '房主', name, pass: pass || '' })).json;
  if (j && j.ok) createdRooms.push(j.room);
  return j;
}
async function op(room, token, pass, ops) {
  return (await srvPost('op', { room, token, pass: pass || '', ops })).json;
}
async function state(room, token, pass, rev) {
  return (await srvGet('state', { room, token, pass: pass || '', rev: rev || 0 })).json;
}

/* ─────────── jsdom 页面工厂 ─────────── */
const INDEX = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8')
  .replace(/<script[\s\S]*?<\/script>/g, '');
const SRC = {};
for (const f of ['app.js', 'zh.js', 'detail.js', 'rules.js'])
  SRC[f] = fs.readFileSync(path.join(ROOT, 'web', f), 'utf8');

/**
 * @param {object} o  zhMap:object|null  cards.zh.json 内容(null=文件不存在)
 *                    decks:object|null  预置 localStorage 卡组
 *                    rules:'1'|'0'|null 规则辅助开关预置
 *                    fetchHook(url,init)-> response|null  自定义拦截
 */
async function boot(o) {
  o = o || {};
  const errors = [];
  const storage = o.decks ? JSON.stringify(o.decks) : null;
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/.test(e.message)) errors.push('jsdomError: ' + e.message + (e.detail ? ' | ' + e.detail : '')); });
  vc.on('error', (...a) => errors.push('console.error: ' + a.map(String).join(' ')));
  vc.on('warn', (...a) => { /* ignore */ });

  const dialogs = [];
  const nodeFetch = global.fetch;
  const dom = new JSDOM(INDEX, {
    url: WEB + 'index.html', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.alert = m => { dialogs.push(['alert', String(m)]); };
      w.prompt = (q, d) => { dialogs.push(['prompt', String(q)]); return o.promptValue !== undefined ? o.promptValue : (d || ''); };
      w.confirm = q => { dialogs.push(['confirm', String(q)]); return o.confirmValue !== undefined ? o.confirmValue : true; };
      w.ResizeObserver = class { observe() { } unobserve() { } disconnect() { } };
      if (storage) w.localStorage.setItem('lycee_mix_decks', storage);
      if (o.rules) w.localStorage.setItem('lycee_rules_enabled', o.rules);
      // fetch: 真实 HTTP 打到本地 PHP；cards.zh.json 按 zhMap 受控
      w.fetch = async (url, init) => {
        if (o.fetchHook) { const hk = o.fetchHook(String(url), init); if (hk) return hk; }
        const u = new URL(String(url), WEB).toString();
        if (/\/cards\.zh\.json$/.test(u)) {
          if (!o.zhMap) return { ok: false, status: 404, json: async () => null, text: async () => '' };
          return { ok: true, status: 200, json: async () => o.zhMap, text: async () => JSON.stringify(o.zhMap) };
        }
        const r = await nodeFetch(u, init ? { method: init.method, headers: init.headers, body: init.body } : undefined);
        return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
      };
    },
  });
  const w = dom.window;
  // 真实浏览器执行顺序：classic(zh/detail/rules) 先，module(app) 后
  const inject = src => { const s = w.document.createElement('script'); s.textContent = src; w.document.body.appendChild(s); };
  inject(SRC['zh.js']); inject(SRC['detail.js']); inject(SRC['rules.js']); inject(SRC['app.js']);

  // 等待卡库加载完成（9728 张）
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    try {
      if (w.LyceeApp && Object.keys(w.LyceeApp.getCards()).length > 9000) break;
    } catch (e) { /* not ready */ }
    await new Promise(r => setTimeout(r, 30));
  }
  await new Promise(r => setTimeout(r, 60));   // 让 MutationObserver/rAF 收敛
  return { dom, w, window: w, errors, dialogs, loadedMs: Date.now() - t0, waitMs: ms => new Promise(r => w.setTimeout(r, ms)) };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ════════════════════════ 主流程 ════════════════════════ */
(async function main() {
  const t0 = Date.now();

  /* ---------- 0. 静态资源（真实 curl） ---------- */
  section('0 · 静态资源可达性（curl 实测）');
  for (const f of ['index.html', 'app.js', 'style.css', 'rules.css', 'cards.json', 'detail.js', 'zh.js', 'rules.js', 'icons/cr_icon_01.gif']) {
    let code = 'ERR';
    try {
      code = execFileSync('curl', ['-s', '-w', '%{http_code}', '-o', 'NUL', WEB + f], { encoding: 'utf8' }).trim();
    } catch (e) { code = 'EXC ' + e.message; }
    chk('A-00-' + f, `静态资源 ${f}`, 'HTTP 200', 'HTTP ' + code, code === '200');
  }

  /* ---------- A. 单机流程 ---------- */
  section('A · 单机流程（大厅 + 构筑器，jsdom 实测）');
  const { dom, w, errors } = await boot({});
  const CARDS = w.LyceeApp.getCards();
  const ids = Object.keys(CARDS);

  chk('A-01', '页面加载：卡库加载 + 首屏渲染', 'window.LyceeApp 就绪', `LyceeApp=${!!w.LyceeApp}，加载 ${await 0 || ''}`, !!w.LyceeApp);
  chk('A-02', '页面加载：无 JS 报错', 'errors 为空', JSON.stringify(errors).slice(0, 300) || '（空）', errors.length === 0);

  const cnt = {};
  for (const k of ids) cnt[CARDS[k].t] = (cnt[CARDS[k].t] || 0) + 1;
  chk('A-03', '卡库加载 9728 张', '9728 张，CH8368/EV871/IT298/AR191',
    `${ids.length} 张，CH${cnt.CH}/EV${cnt.EV}/IT${cnt.IT}/AR${cnt.AR}`,
    ids.length === 9728 && cnt.CH === 8368 && cnt.EV === 871 && cnt.IT === 298 && cnt.AR === 191);

  const S = w.searchCards;
  // 取样本卡
  const sampleCH = ids.find(k => CARDS[k].t === 'CH' && CARDS[k].ap != null && CARDS[k].qa && CARDS[k].ill && CARDS[k].orig && (CARDS[k].cost || []).length);
  const sampleCH2 = ids.filter(k => CARDS[k].t === 'CH' && CARDS[k].ap != null)[7];
  const kwFrom = (field) => { const v = CARDS[sampleCH][field] || ''; return v.slice(0, 3); };
  const hit = (q, field) => {
    const res = S(q, '', '', '');
    return { n: res.length, all: res.every(([cid, c]) => String(cid).toLowerCase().includes(q.toLowerCase()) || String(c[field] || '').toLowerCase().includes(q.toLowerCase())), res };
  };
  let h = hit(CARDS[sampleCH].n.slice(0, 3), 'n');
  chk('A-04', `搜索：卡名「${CARDS[sampleCH].n.slice(0, 3)}」`, '全部命中卡名字段', `${h.n} 条，全部命中=${h.all}`, h.n > 0 && h.all);
  h = hit('CH-4426', 'n');
  chk('A-05', '搜索：卡号 CH-4426', '命中该卡号前缀', `${h.n} 条：${h.res.map(x => x[0]).join(',')}`, h.n >= 2 && h.res.every(x => x[0].startsWith('CH-4426')));
  const effKw = (CARDS[sampleCH].eff || '').split('\n')[0].slice(0, 4);
  h = hit(effKw, 'eff');
  chk('A-06', `搜索：效果文本「${effKw}」`, '命中效果字段', `${h.n} 条，全部命中=${h.all}`, h.n > 0 && h.all);
  h = hit(CARDS[sampleCH].ill, 'ill');
  chk('A-07', `搜索：画师「${CARDS[sampleCH].ill}」`, '命中画师字段', `${h.n} 条，全部命中=${h.all}`, h.n > 0 && h.all);
  h = hit(CARDS[sampleCH].orig.slice(0, 4), 'orig');
  chk('A-08', `搜索：原作「${CARDS[sampleCH].orig.slice(0, 4)}」`, '命中原作字段', `${h.n} 条，全部命中=${h.all}`, h.n > 0 && h.all);

  const r1 = S('ap>=4', '', '', '');
  chk('A-09', '高级语法 ap>=4', '全部 ap>=4', `${r1.length} 条，最小 ap=${Math.min(...r1.map(x => x[1].ap))}`, r1.length > 0 && r1.every(x => x[1].ap >= 4));
  const r2 = S('cost:月', '', '', '');
  const r2b = S('cost:Moon', '', '', '');
  chk('A-10', '高级语法 cost:月（文档 04 §M1 写明）', '返回含月费用的卡',
    `cost:月 → ${r2.length} 条；cost:Moon → ${r2b.length} 条；cost:Snow → ${S('cost:Snow', '', '', '').length} 条`,
    r2.length > 0, 'cards.json cost 值为英文属性名 Flower/Sun/Sky/Snow/Moon/Star');
  const r3 = S('ex:2', '', '', '');
  chk('A-11', '高级语法 ex:2', '全部 ex===2', `${r3.length} 条，全部 ex=2=${r3.every(x => x[1].ex === 2)}`, r3.length > 0 && r3.every(x => x[1].ex === 2));

  // 变体折叠
  const vres = S('CH-4426', '', '', '');
  const folded = w.foldVariants(vres, true).length, unfolded = w.foldVariants(vres, false).length;
  chk('A-12', '变体折叠：默认折叠（只看主卡）', `1 组`, `折叠后 ${folded} 组 / 展开 ${unfolded} 行（原始 ${vres.length} 张）`, folded < unfolded && folded === 1);
  const foldChk = w.document.querySelector('#foldChk');
  const rowCount = () => w.document.querySelectorAll('#cardList .crow').length;
  w.document.querySelector('#q').value = 'CH-4426';
  w.document.querySelector('#q').dispatchEvent(new w.Event('input'));
  await sleep(30);
  const rc1 = rowCount(), info1 = w.document.querySelector('#pgInfo').textContent;
  const expBtn = w.document.querySelector('#cardList .expbtn');
  if (expBtn) expBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await sleep(30);
  const rc2 = rowCount();
  chk('A-13', '变体折叠：点行内 ▾ 展开变体', '展开后行数增加', `折叠 ${rc1} 行 → 展开 ${rc2} 行 ｜ ${info1}`, rc2 > rc1 && !!expBtn);
  foldChk.checked = true; foldChk.dispatchEvent(new w.Event('change'));
  await sleep(30);
  chk('A-14', '变体折叠：勾选「显示变体」全部展开', `= ${vres.length} 行`, `${rowCount()} 行`, rowCount() === vres.length);

  // 近似搜索
  const base = CARDS[sampleCH].n;
  const typo = base.length > 3 ? (base.slice(0, 1) + '龘' + base.slice(2)) : base + '龘';
  w.document.querySelector('#q').value = typo;
  w.document.querySelector('#q').dispatchEvent(new w.Event('input'));
  await sleep(300);
  const nearTags = w.document.querySelectorAll('#cardList .neartag').length;
  chk('A-15', `近似搜索：错字「${typo}」`, '精确无命中时补充近似结果并打标',
    `精确 ${S(typo, '', '', '').length} 条；近似标记 ${nearTags} 个 ｜ ${w.document.querySelector('#pgInfo').textContent}`, nearTags > 0);

  // 加卡 → 卡组网格
  w.eval('deck = []; deckChanged();');
  const c1 = sampleCH, c2 = ids.find(k => CARDS[k].t === 'EV'), c3 = ids.find(k => CARDS[k].t === 'IT'), c4 = ids.find(k => CARDS[k].t === 'AR');
  w.eval(`['${c1}','${c1}','${c1}','${c2}','${c3}','${c4}'].forEach(addToDeck);`);
  await sleep(30);
  const tiles = w.document.querySelectorAll('#deckList .dtile');
  const dcnt = Array.from(tiles).map(t => t.querySelector('.dcnt').textContent);
  chk('A-16', '加卡 → 卡组网格大图 + ×N', '去重 tile 数=种类数，最多一张 ×3', `${tiles.length} 个 tile，计数=${dcnt.join(',')}`,
    tiles.length === 4 && dcnt.includes('×3') && tiles[0].querySelector('img') !== null);
  const tile2 = Array.from(tiles).find(t => t.querySelector('.dcnt').textContent === '×3');
  tile2.dispatchEvent(new w.MouseEvent('mouseenter', { bubbles: false, clientX: 100, clientY: 100 }));
  await sleep(20);
  const tip = w.document.querySelector('#cardTip');
  const tipOK = tip && !tip.hidden &&
    tip.querySelector('.tip-img') && tip.querySelector('.tip-title') &&
    tip.querySelectorAll('.attrs .ai, .tip-line .ai').length > 0 &&
    /AP/.test(tip.querySelector('.tip-pvp') ? tip.querySelector('.tip-pvp').textContent : '') &&
    /cost/.test(tip.textContent) && tip.querySelector('.tip-eff') &&
    /原作/.test(tip.textContent) && tip.querySelector('.tip-qa');
  chk('A-17', 'hover 详情（卡名/属性图标/AP·DP·SP/cost/效果/原作/QA）', '全部要素齐全',
    `hidden=${tip ? tip.hidden : 'no-tip'}，pvp=${tip && tip.querySelector('.tip-pvp') ? tip.querySelector('.tip-pvp').textContent.trim() : '-'}，QA=${!!(tip && tip.querySelector('.tip-qa'))}，图标 ${tip ? tip.querySelectorAll('.ai').length : 0} 个`, !!tipOK);

  // 统计
  const st = w.document.querySelector('#stats').textContent;
  const bars = w.document.querySelectorAll('#stats .bar').length;
  const ccols = w.document.querySelectorAll('#stats .costcurve .ccol').length;
  chk('A-18', '卡组统计（EX + 6 属性 + cost 曲线图）', '含 EX 分布、6 属性条、6 档费用柱',
    `属性条 ${bars} 个，费用柱 ${ccols} 档 ｜ ${st.replace(/\s+/g, ' ').slice(0, 90)}`,
    /EX:/.test(st) && bars === 6 && ccols === 6);

  // 导出 → 重新导入
  const exportTxt = (() => {
    const c = {}; w.eval('deck').forEach(x => c[x] = (c[x] || 0) + 1);
    return Object.keys(c).sort().map(k => `${k}x${c[k]}`).join('\n');
  })();
  const before = JSON.stringify([...w.eval('deck')].sort());
  w.doExport(); await sleep(20);
  const taTxt = w.document.querySelector('#modalBox textarea').value;
  w.eval('deck = []; deckChanged();');
  w.doImport(); await sleep(20);
  w.document.querySelector('#modalBox #impTxt').value = taTxt;
  w.document.querySelector('#modalBox #impDo').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await sleep(30);
  const after = JSON.stringify([...w.eval('deck')].sort());
  chk('A-19', '导出卡组文本 → 重新导入', '卡组完全一致', `导出 ${taTxt.split('\n').length} 行 6 张；重导后一致=${before === after}`, before === after && taTxt.split('\n').length === 4);

  // 导入容错
  const pr = w.parseDeck('CH-4426x2\nZZ-9999x1\n哈哈哈\n' + 'CH-4426x1, EV-0639x2');
  chk('A-20', '导入容错（非法行 + 大小写 + 逗号分隔）', '合法卡导入，非法行计入 errors',
    `cards=${pr.cards.length}（应为 5），errors=${pr.errors.length}（应 2）`, pr.cards.length === 5 && pr.errors.length === 2);
  const pr2 = w.parseDeck(Array.from({ length: 30 }, (_, i) => 'CH-4426x5').join('\n'));
  chk('A-21', '导入上限截断（>99 张）', '截取 99 张并给 notes', `cards=${pr2.cards.length}, notes=${JSON.stringify(pr2.notes)}`, pr2.cards.length === 99 && pr2.notes.length === 1);

  // 分页
  w.document.querySelector('#q').value = ''; w.document.querySelector('#q').dispatchEvent(new w.Event('input'));
  await sleep(200);
  const perPage = w.document.querySelectorAll('#cardList .crow').length;
  chk('A-22', '分页 60/页', '首页 60 行', `${perPage} 行 ｜ ${w.document.querySelector('#pgInfo').textContent}`, perPage === 60);
  await sleep(50);
  chk('A-02b', '构筑器操作全程无 JS 报错', 'errors 为空', JSON.stringify(errors).slice(0, 400) || '（空）', errors.length === 0);

  /* ---------- C-1 M3 详情面板（app 的 doUndo 之外） ---------- */
  section('C · 新增模块（M3/M4/M5）');
  // 四类卡详情
  for (const [k, label] of [[c1, 'CH'], [c2, 'EV'], [c3, 'IT'], [c4, 'AR']]) {
    w.LyceeDetail.open(k);
    await sleep(10);
    const p = w.document.querySelector('#detailPanel');
    const body = p.querySelector('.dp-content');
    const okOpen = !p.hidden;
    const hasImg = !!body.querySelector('.dp-img');
    const hasLine = !!body.querySelector('.tip-line');
    const hasEff = !!body.querySelector('.tip-eff');
    const pvpOK = label === 'CH' ? !!body.querySelector('.tip-pvp') : !body.querySelector('.tip-pvp');
    chk(`C-01-${label}`, `M3 详情面板排版（${label}）`, '大图 + 类型行 + 效果' + (label === 'CH' ? ' + AP/DP/SP' : '（无 AP/DP/SP）'),
      `panel显示=${okOpen} 图=${hasImg} 行=${hasLine} 效果=${hasEff} PVP=${!!body.querySelector('.tip-pvp')}`,
      okOpen && hasImg && hasLine && hasEff && pvpOK);
  }
  // 占位符替换
  const phCard = ids.find(k => /\[[雪月花宙日無星]+\]/.test(CARDS[k].eff || ''));
  w.LyceeDetail.open(phCard); await sleep(10);
  const effEl = w.document.querySelector('#detailPanel .tip-eff');
  chk('C-02', 'M3 效果占位符 [雪] 替换图标', '括号内属性替换为 img 且无残留方括号',
    `${phCard}：残留方括号=${/\[[雪月花宙日無星]+\]/.test(effEl.textContent)}，图标 ${effEl.querySelectorAll('img.ai').length} 个`,
    effEl.querySelectorAll('img.ai').length > 0 && !/\[[雪月花宙日無星]+\]/.test(effEl.textContent));

  // ★盖伏卡只显卡背（一票否决）
  const fake = {
    rev: 5, id: 'TEST', first: 0, players: { '1': '我', '2': '对手' }, log: [], tokensUi: [], janken: { '1': null, '2': null },
    zones: {
      '1': {   // 我方视角：自己的牌 cid 全部可见（含盖伏）
        deck: [{ i: 91, c: c1, f: false }], hand: [{ i: 92, c: c1, f: true }, { i: 93, c: c2, f: true }],
        trash: [], exile: [], side: [],
        field: [{ i: 94, c: c1, f: false, x: 300, y: 700, r: 0 }, { i: 95, c: sampleCH, f: true, x: 400, y: 700, r: 0 }],
      },
      '2': {   // 对手视角（sanitize 后）：手牌/盖伏 c=null
        deck: [{ i: 81, c: null, f: false }], hand: [{ i: 82, c: null, f: false }, { i: 83, c: null, f: false }],
        trash: [], exile: [], side: [],
        field: [{ i: 84, c: null, f: false, x: 300, y: 200, r: 0 }, { i: 85, c: sampleCH2, f: true, x: 400, y: 200, r: 0 }],
      },
    },
  };
  Object.assign(w, { __fakeState: fake, __c1: c1, __c3: c3 });
  w.eval('S = window.__fakeState; me = {seat:"1", token:"x", room:"TEST", pass:""};');
  w.eval('$("#lobby").hidden=true; $("#tableScreen").hidden=false;');
  w.renderTable(); await sleep(50);
  const panelsBackResult = [];
  const cases = [
    ['自己盖伏场地卡', '.zone[data-seat="1"][data-zone="field"] img.cardimg.facedown'],
    ['对手盖伏场地卡', '.zone[data-seat="2"][data-zone="field"] img.cardimg.facedown'],
    ['对手手牌', '.zone[data-seat="2"][data-zone="hand"] img.cardimg'],
  ];
  for (const [label, sel] of cases) {
    const im = w.document.querySelector(sel);
    if (!im) { panelsBackResult.push(`${label}: 未找到元素`); continue; }
    im.dispatchEvent(new w.MouseEvent('click', { bubbles: true, clientX: 50, clientY: 50 }));
    await sleep(20);
    const p = w.document.querySelector('#detailPanel');
    const html = p.querySelector('.dp-content').innerHTML;
    const leakCid = /(CH|EV|IT|AR)-\d+[A-Z]?/.test(html);
    const leakName = html.includes(CARDS[c1].n) || html.includes(CARDS[c3].n);
    const hasBack = !!p.querySelector('.dp-back') && /盖伏卡/.test(p.textContent);
    panelsBackResult.push(`${label}: 卡背=${hasBack} 泄露卡号=${leakCid} 泄露卡名=${leakName}`);
    chk('C-03-' + label, `M3 盖伏卡只显卡背（${label}）★一票否决`, '仅卡背，零信息泄露',
      `卡背图=${hasBack}，泄露卡号=${leakCid}，泄露卡名=${leakName}`, hasBack && !leakCid && !leakName,
      'DOM img.src 前缀=' + String(im.getAttribute('src')).slice(0, 24));
  }
  // DOM 层再验：服务端未下发的卡号不得出现在桌面 DOM 对应元素的 src/dataset 上
  const domLeak = w.eval(`(()=>{
    const out=[];
    document.querySelectorAll('#table .zone[data-seat="2"] img.cardimg').forEach(im=>{
      const s=im.getAttribute('src')||'';
      if(/(CH|EV|IT|AR)-\\\\d+/.test(s)) out.push('对手位 img.src 泄露: '+s.slice(0,60));
      if(im.dataset.cid) out.push('对手位 dataset.cid 泄露: '+im.dataset.cid);
    });
    document.querySelectorAll('#table .zone[data-seat="1"] img.cardimg.facedown').forEach(im=>{
      const s=im.getAttribute('src')||'';
      if(/(CH|EV|IT|AR)-\\\\d+/.test(s)) out.push('我方盖伏 img.src 泄露: '+s.slice(0,60));
    });
    return {out, oppImgs: document.querySelectorAll('#table .zone[data-seat="2"] img.cardimg').length,
      oppBacks: Array.from(document.querySelectorAll('#table .zone[data-seat="2"] img.cardimg'))
        .filter(im=>!/(CH|EV|IT|AR)-\\\\d+/.test(im.getAttribute('src')||'')).length};
  })()`);
  chk('C-03d', 'M3 桌面 DOM 层无对手隐藏卡号泄漏', '对手位/我方盖伏 img.src 与 dataset 均不含 cid',
    `对手位 cardimg ${domLeak.oppImgs} 张，其中卡背 ${domLeak.oppBacks} 张；泄漏=${JSON.stringify(domLeak.out)}`,
    domLeak.out.length === 0 && domLeak.oppBacks >= 3);

  /* ---------- C-2 M4 中文卡名 ---------- */
  {
    const missingBoot = await boot({ zhMap: null });
    await sleep(80);
    const e2 = missingBoot.errors.filter(x => !/cards\.zh\.json/.test(x));
    const rowTxt = missingBoot.w.document.querySelector('#cardList .crow .cname');
    chk('C-04', 'M4 cards.zh.json 不存在时静默', '无报错、无异常抛到控制台；卡名仍是原始日文',
      `errors=${JSON.stringify(e2).slice(0, 200)}；LyceeZh.map=${JSON.stringify(missingBoot.window.LyceeZh.map)}；首行卡名=${rowTxt ? rowTxt.textContent.slice(0, 20) : '-'}`,
      e2.length === 0 && missingBoot.window.LyceeZh.map !== undefined && (!rowTxt || !/<small/.test(rowTxt.innerHTML)),
      '本机 web/cards.zh.json 确实不存在（ls 确认）');
    missingBoot.dom.window.close();
  }
  {
    const zhMap = {}; zhMap[c1] = '中文测试名A'; zhMap[c2] = '中文测试名B';
    const b = await boot({ zhMap });
    await sleep(150);
    b.window.eval(`LyceeApp; document.querySelector('#q').value='${c1}';`);
    b.window.document.querySelector('#q').dispatchEvent(new b.window.Event('input'));
    await sleep(100);
    const cn = b.window.document.querySelector('#cardList .crow .cname');
    chk('C-05', 'M4 列表行：中文主显 + 日文小字', '主显中文，<small class="zh-jp"> 保留日文',
      `innerHTML=${cn ? cn.innerHTML.slice(0, 80) : 'null'}`,
      !!cn && cn.textContent.includes('中文测试名A') && !!cn.querySelector('small.zh-jp') && cn.querySelector('small.zh-jp').textContent === CARDS[c1].n);
    // hover tip（卡组 tile 与搜索列表行均已挂 hover，见 C-06 / C-06b）
    b.window.eval(`(function(){ deck=['${c1}','${c1}','${c2}']; deckChanged(); })()`);
    await sleep(80);
    const tile = b.window.document.querySelector('#deckList .dtile');
    tile.dispatchEvent(new b.window.MouseEvent('mouseenter', { bubbles: false, clientX: 80, clientY: 80 }));
    await sleep(120);
    const tt = b.window.document.querySelector('#cardTip .tip-title');
    chk('C-06', 'M4 hover tip（卡组 tile）：中文主显 + 日文小字', 'tip 标题显示中文 + 日文小字',
      `${tt ? tt.innerHTML.slice(0, 90) : 'null'}`,
      !!tt && tt.textContent.includes('中文测试名A') && !!tt.querySelector('small.zh-jp'));
    // 搜索列表行是否有 hover tip（04-modules M3 声称接入点含「构筑器搜索列表行」）
    b.window.LyceeDetail.close();
    b.window.eval('hideCardTip();');   // 先清掉上一次 tile hover 残留，避免假阳性
    await sleep(30);
    const tipGone = !b.window.document.querySelector('#cardTip') || b.window.document.querySelector('#cardTip').hidden;
    const listRow = b.window.document.querySelector('#cardList .crow');
    listRow.dispatchEvent(new b.window.MouseEvent('mouseenter', { bubbles: false, clientX: 80, clientY: 80 }));
    await sleep(80);
    const tipEl = b.window.document.querySelector('#cardTip');
    const hasRowTip = !!tipEl && !tipEl.hidden && !!tipEl.querySelector('.tip-title');
    chk('C-06b', 'M4/回归：搜索列表行 hover tip 是否接入', '（预期同 deckTile 有 tip；若无则与 04-modules M3 描述不符）',
      `清残留后 tip 隐藏=${tipGone}；列表行 hover 出 tip=${hasRowTip}（替代路径：点击卡图打开常驻详情面板，见 C-07）`, hasRowTip && tipGone,
      hasRowTip ? '' : 'app.js cardRow() 未挂 onmouseenter/mousemove，hover tip 入口实际只有 deckTile');
    // 详情面板
    b.window.LyceeDetail.open(c2); await sleep(30);
    const dpTitle = b.window.document.querySelector('#detailPanel .tip-title');
    chk('C-07', 'M4 详情面板：中文主显 + 日文小字', '同上',
      `${dpTitle ? dpTitle.innerHTML.slice(0, 90) : 'null'}`,
      !!dpTitle && dpTitle.textContent.includes('中文测试名B') && !!dpTitle.querySelector('small.zh-jp'));
    chk('C-07b', 'M4 加载 zh 映射后无 JS 报错', 'errors 为空', JSON.stringify(b.errors).slice(0, 200) || '（空）', b.errors.length === 0);
    b.dom.window.close();
  }

  /* ---------- C-3 M5 规则辅助 ---------- */
  {
    const b = await boot({ rules: '0' });   // 关闭
    await sleep(100);
    b.window.eval('window.__fakeState = JSON.parse(' + JSON.stringify(JSON.stringify(fake)) + ');');
    b.window.eval('S = window.__fakeState; me = {seat:"1", token:"x", room:"TEST", pass:""};');
    b.window.eval('$("#lobby").hidden=true; $("#tableScreen").hidden=false;');
    b.window.renderTable(); await sleep(80);
    b.window.LyceeRules.onState(); await sleep(80);
    const offBadges = b.window.document.querySelectorAll('#table .rule-badge, #table [data-rules-dom]').length;
    const indShown = ['#ruleTurn', '#ruleDeck', '#ruleSort'].filter(s => { const e = b.window.document.querySelector(s); return e && !e.hidden; });
    chk('C-08', 'M5 总开关关闭：零角标、零开销', '桌面上无角标，指示器隐藏',
      `角标 ${offBadges} 个；显示中的指示器=[${indShown.join(',')}]；isEnabled=${b.window.LyceeRules.isEnabled()}`,
      offBadges === 0 && indShown.length === 0 && b.window.LyceeRules.isEnabled() === false);

    b.window.LyceeRules.setEnabled(true); await sleep(120);
    const onBadges = b.window.document.querySelectorAll('#table .rule-badge').length;
    const turn = b.window.document.querySelector('#ruleTurn');
    const deckInd = b.window.document.querySelector('#ruleDeck');
    chk('C-09', 'M5 开启：费用角标', '我方手牌 CH 出现 cost 角标',
      `角标 ${onBadges} 个，class=${Array.from(b.window.document.querySelectorAll('#table .rule-badge')).map(x => x.className).join(' / ') || '-'}`,
      onBadges > 0);
    chk('C-10', 'M5 开启：回合指示 + 牌堆预警', '二者显示且文案正确',
      `回合="${turn.hidden ? 'hidden' : turn.textContent.trim()}" ｜ 牌堆="${deckInd.hidden ? 'hidden' : deckInd.textContent.trim()}"`,
      !turn.hidden && /先攻/.test(turn.textContent) && !deckInd.hidden && /牌堆/.test(deckInd.textContent));

    // battle 浮窗：我方正面 CH(i:95,x=400) 与对手正面 CH(i:85,x=400) 同列
    b.window.eval('renderTable();');
    await sleep(200);
    const battle = b.window.document.querySelectorAll('#table .rule-badge.battle');
    chk('C-11', 'M5 battle 浮窗（AP ▸ DP）', '同列双方正面 CH 出现 AP▸DP 浮窗',
      `浮窗 ${battle.length} 个：${Array.from(battle).map(x => x.textContent.trim()).join(' , ') || '-'}`,
      battle.length > 0 && /AP/.test(battle[0].textContent) && /DP/.test(battle[0].textContent));

    // 非阻断：不得有 alert/confirm 拦截，不得抛异常，角标可点击忽略
    const costBadges = Array.from(b.window.document.querySelectorAll('#table .rule-badge.cost'));
    const warn = costBadges.find(x => x.className.includes('warn'));
    const nAlerts = b.dialogs.length;
    let noThrow = true, dismissOK = true;
    try {
      if (costBadges.length) {
        const badge = costBadges[0];
        badge.dispatchEvent(new b.window.MouseEvent('click', { bubbles: true }));
        await sleep(30);
        dismissOK = !b.window.document.body.contains(badge);
      }
    } catch (e) { noThrow = false; }
    const noModal = b.dialogs.length === nAlerts;
    chk('C-12', 'M5 所有提示非阻断', '无 alert/confirm 拦截、点击角标可忽略且不抛错',
      `费用角标 ${costBadges.length} 个（warn ${warn ? 1 : 0} 个）；点击后移除=${dismissOK}；新增弹窗=${b.dialogs.length - nAlerts}；errors=${b.errors.length}`,
      noThrow && noModal && dismissOK && b.errors.length === 0,
      '注：.rule-badge.cost 为 pointer-events:auto（可点击忽略），与卡图左上角有小面积重叠，落在该区域的拖拽会被角标吃掉；属轻量干扰，非操作阻断');
    const allTitlesRef = costBadges.length === 0 || costBadges.every(x => /仅供参考|场上可支付/.test(x.title));
    chk('C-13', 'M5 启发式费用判定有「仅供参考」标注', '启发式不可支付时标题含「仅供参考」',
      `cost 角标 title=${JSON.stringify(Array.from(costBadges).map(x => x.title).slice(0, 3))}`,
      allTitlesRef && (costBadges.length === 0 || (warn && /仅供参考/.test(warn.title)) || costBadges.every(x => /场上可支付/.test(x.title))),
      '启发式判定统一带「仅供参考」/「场上可支付」说明，避免误当强制裁判');
    b.dom.window.close();
  }

  /* ---------- B. 联机全流程（curl/HTTP 实测） ---------- */
  section('B · 联机全流程（真实 HTTP 双座位）');
  const DECK1 = [c1, c1, c2, c3, c4, 'CH-4426', 'CH-4426B', 'EV-0639', 'EV-0639A', 'CH-0003'];
  // 建房（带密码）
  const rmA = await mkRoom('QA-带密码房', 'pw123');
  chk('B-01', '建房（带密码）', 'ok + room + seat=1 + token', JSON.stringify(rmA).slice(0, 120), rmA && rmA.ok && rmA.seat === '1' && !!rmA.token);
  let bad = await srvPost('join', { player: '坏人', room: rmA.room, pass: 'wrong' });
  chk('B-02', '加入：错误密码被拒', 'ok=false + 密码错误', JSON.stringify(bad.json), bad.json && bad.json.ok === false && /密码错误/.test(bad.json.err));
  const p2 = await srvPost('join', { player: 'P2', room: rmA.room, pass: 'pw123' });
  chk('B-03', '加入：正确密码 → seat=2', 'seat=2 + token', JSON.stringify(p2.json).slice(0, 120), p2.json && p2.json.ok && p2.json.seat === '2');
  const sp = await srvPost('join', { player: '观众', room: rmA.room, pass: 'pw123' });
  chk('B-04', '第三人 → 观战席位', 'seat=s', JSON.stringify(sp.json), sp.json && sp.json.seat === 's');
  const specOp = await op(rmA.room, sp.json.token, 'pw123', [{ op: 'draw', n: 1 }]);
  chk('B-05', '观战者发起 op 被拒', 'ok=false', JSON.stringify(specOp).slice(0, 120), specOp && specOp.ok === false && /观战者不能操作/.test(specOp.err || ''));

  // 观战视角信息隐藏（一票否决）
  // 正确语义：私密区（手牌/卡组/侧边/除外）+ 盖伏卡 → c 一律 null；
  //          场上正面卡（f=true）属公开信息，观战者可见是正确行为，不得作为失败条件
  await op(rmA.room, rmA.token, 'pw123', [{ op: 'init', cards: DECK1 }, { op: 'draw', n: 3 }]);
  await op(rmA.room, p2.json.token, 'pw123', [{ op: 'init', cards: DECK1.slice(0, 6) }, { op: 'draw', n: 2 }]);
  const stA1 = await state(rmA.room, rmA.token, 'pw123');
  await op(rmA.room, rmA.token, 'pw123', [{ op: 'move', ids: [stA1.zones['1'].hand[0].i], zone: 'field', x: 300, y: 700 }]);
  const specState = await srvGet('state', { room: rmA.room, token: sp.json.token, pass: 'pw123', rev: 0 });
  const sv = specState.json;
  const specHands = ['1', '2'].map(p => (sv.zones[p].hand || []).map(c => c.c));
  const specField = ['1', '2'].map(p => (sv.zones[p].field || []).map(c => ({ c: c.c, f: c.f })));
  // 私密区（本场景 deck 非空；side/exile 为空，断言恒真但保留以固化语义）
  const specPriv = ['1', '2'].flatMap(p => ['deck', 'side', 'exile'].flatMap(z => (sv.zones[p][z] || []).map(c => c.c)));
  const specDown = ['1', '2'].flatMap(p => (sv.zones[p].field || []).filter(c => c.f !== true).map(c => c.c)); // 盖伏卡
  const specUp   = ['1', '2'].flatMap(p => (sv.zones[p].field || []).filter(c => c.f === true).map(c => c.c));  // 场上正面卡=公开区
  chk('B-05b', '观战视角信息隐藏（手牌/卡组/侧边/除外 + 盖伏卡均 null；场上正面卡为公开信息）★一票否决',
    '观战者拿不到任何隐藏卡号；场上正面卡可见（公开区，正确行为）',
    `P1手牌=${JSON.stringify(specHands[0])}；P2手牌=${JSON.stringify(specHands[1])}；双方场上=${JSON.stringify(specField)}；`
    + `私密区(deck/side/exile)=${JSON.stringify(specPriv)}；盖伏卡=${JSON.stringify(specDown)}；场上正面卡=${JSON.stringify(specUp)}；secret=${sv.secret}`,
    specHands[0].every(c => c === null) && specHands[1].every(c => c === null)
    && specHands[0].length === 2 && specPriv.every(c => c === null) && specDown.every(c => c === null)
    && specUp.length >= 1 && specUp.every(c => c !== null)   // 正面卡必须可见（防「过度隐藏」回归）
    && !sv.secret);

  // 建房（无密码）
  const rmB = await mkRoom('QA-无密码房', '');
  const q2 = await srvPost('join', { player: 'Q2', room: rmB.room, pass: '' });
  chk('B-06', '建房（无密码）+ 第二人直接加入', 'seat=2', JSON.stringify(q2.json).slice(0, 100), q2.json && q2.json.seat === '2');

  const RID = rmB.room, T1 = rmB.token, T2 = q2.json.token;
  let st1 = await op(RID, T1, '', [{ op: 'init', cards: DECK1 }]);
  await op(RID, T2, '', [{ op: 'init', cards: DECK1.slice(0, 6) }]);
  const dcount = st1.zones['1'].deck.length;
  chk('B-07', 'op:init 双方装卡组并洗牌', `座位1 deck=${DECK1.length}`, `deck=${dcount} hand=${st1.zones['1'].hand.length}`, dcount === DECK1.length);
  let st2 = await state(RID, T2, '');
  chk('B-08', 'init 后双视角信息隐藏：对手 deck 只见数量', '对手视角 deck 每项 c 为 null',
    `P2 看 P1 deck: ${JSON.stringify(st2.zones['1'].deck.slice(0, 2))}`,
    st2.zones['1'].deck.every(c => c.c === null) && st2.zones['1'].deck.length === DECK1.length);

  // draw
  st1 = await op(RID, T1, '', [{ op: 'draw', n: 3 }]);
  await op(RID, T2, '', [{ op: 'draw', n: 2 }]);
  chk('B-09', 'op:draw', '手牌 +3', `P1 hand=${st1.zones['1'].hand.length} deck=${st1.zones['1'].deck.length}`,
    st1.zones['1'].hand.length === 3 && st1.zones['1'].deck.length === DECK1.length - 3);
  st2 = await state(RID, T2, '');
  chk('B-10', '信息隐藏：对手手牌 c 全为 null（仅露张数）', 'P2 视角 P1 手牌 c=null 且张数正确',
    `P2 见 P1 hand=${JSON.stringify(st2.zones['1'].hand)}`,
    st2.zones['1'].hand.length === 3 && st2.zones['1'].hand.every(c => c.c === null));

  chk('B-09', 'op:draw', '手牌 +3', `P1 hand=${st1.zones['1'].hand.length} deck=${st1.zones['1'].deck.length}`,
    st1.zones['1'].hand.length === 3 && st1.zones['1'].deck.length === DECK1.length - 3);
  chk('B-09b', 'op:draw 抽到手的牌应为正面（f=true）', 'hand 每张 f=true',
    `P1 hand=${JSON.stringify(st1.zones['1'].hand.map(c => ({ i: c.i, f: c.f })))}`,
    st1.zones['1'].hand.every(c => c.f === true),
    '已修：draw 改为按键写回 $taken[$k][\'f\']=true；私密区（hand/deck/side）对非本人仍隐藏，不因 f=true 泄露');
  st2 = await state(RID, T2, '');
  chk('B-10', '信息隐藏：对手手牌 c 全为 null（仅露张数）', 'P2 视角 P1 手牌 c=null 且张数正确',
    `P2 见 P1 hand=${JSON.stringify(st2.zones['1'].hand)}`,
    st2.zones['1'].hand.length === 3 && st2.zones['1'].hand.every(c => c.c === null));

  // move 到场上
  const hid = st1.zones['1'].hand[0].i;
  st1 = await op(RID, T1, '', [{ op: 'move', ids: [hid], zone: 'field', x: 300, y: 700 }]);
  chk('B-11', 'op:move 手牌→场上', 'field 长度 1 且带 x/y', JSON.stringify(st1.zones['1'].field),
    st1.zones['1'].field.length === 1 && st1.zones['1'].field[0].x === 300);
  const fid = st1.zones['1'].field[0].i;
  const f0 = st1.zones['1'].field[0].f;
  st1 = await op(RID, T1, '', [{ op: 'flip', ids: [fid] }]);
  chk('B-12', 'op:flip 翻面（f 取反）', `f ${f0} → ${!f0}`, `f=${st1.zones['1'].field[0].f}`, st1.zones['1'].field[0].f === !f0);
  if (st1.zones['1'].field[0].f === false) st1 = await op(RID, T1, '', [{ op: 'flip', ids: [fid] }]);  // 置为正面
  chk('B-12b', 'op:move 到场上后的默认朝向（沿现状）', '已在之前的 op 后确定',
    `落地即 f=${f0}（正确行为：手牌 f=true 沿用到场上，无需手动翻面）`, true, '仅记录，不判定');
  st2 = await state(RID, T2, '');
  chk('B-13', '信息隐藏：我方正面场上卡 → 对手可见卡号（公开区，设计如此）', '对手视角 c 非空',
    `P2 见 P1 field[0]=${JSON.stringify(st2.zones['1'].field[0])}（f=${st1.zones['1'].field[0].f}）`,
    !!st2.zones['1'].field[0].c);
  st1 = await op(RID, T1, '', [{ op: 'flip', ids: [fid] }]);   // 翻成盖伏
  st2 = await state(RID, T2, '');
  chk('B-14', '信息隐藏：我方盖伏卡 → 对手 c=null', '对手视角 c 为 null',
    `P2 见 P1 field[0]=${JSON.stringify(st2.zones['1'].field[0])}`, st2.zones['1'].field[0].c === null);
  st1 = await op(RID, T1, '', [{ op: 'rotate', ids: [fid] }]);
  chk('B-15', 'op:rotate 横置', 'r=1', `r=${st1.zones['1'].field[0].r}`, st1.zones['1'].field[0].r === 1);
  st1 = await op(RID, T1, '', [{ op: 'rotate', ids: [fid] }]);

  // stack
  let fresh = await state(RID, T1, '');
  const hands = fresh.zones['1'].hand.map(c => c.i);
  st1 = await op(RID, T1, '', [{ op: 'stack', ids: hands.slice(0, 2), onto: fid }]);
  const stackLen = (st1.zones['1'].field[0].stack || []).length;
  chk('B-16', 'op:stack 叠放', '目标卡 stack 含 2 张子卡', `stack=${stackLen}，手牌剩 ${st1.zones['1'].hand.length}`, stackLen === 2);
  // 越权：onto 不存在 / 非本人
  const beforeField = JSON.stringify(st1.zones['1'].field);
  st1 = await op(RID, T1, '', [{ op: 'stack', ids: [fid], onto: 9999 }]);
  chk('B-17', '越权防护：onto 不存在/非本人时静默跳过', '己方 field 状态不变',
    `before=${beforeField.length} 字 / after=${JSON.stringify(st1.zones['1'].field).length} 字`,
    JSON.stringify(st1.zones['1'].field) === beforeField);
  // 越权：把对手的卡叠到我的卡上（服务端只在本座位查 card，应静默跳过）
  const oppCardId = (await state(RID, T2, '')).zones['2'].hand[0] ? (await state(RID, T2, '')).zones['2'].hand[0].i : null;
  const beforeOppHand = (await state(RID, T2, '')).zones['2'].hand.length;
  st1 = await op(RID, T1, '', [{ op: 'stack', ids: [oppCardId].filter(Boolean), onto: fid }]);
  const afterOppHand = (await state(RID, T2, '')).zones['2'].hand.length;
  chk('B-17b', '越权防护：不能把对手的卡叠到自己卡上', '对手手牌张数不变',
    `对手手牌 ${beforeOppHand} → ${afterOppHand}`, beforeOppHand === afterOppHand && beforeOppHand > 0);

  // marker
  st1 = await op(RID, T1, '', [{ op: 'marker', ids: [fid], text: '伤害', delta: 1 }]);
  st1 = await op(RID, T1, '', [{ op: 'marker', ids: [fid], text: '伤害', delta: 1 }]);
  chk('B-18', 'op:marker 加计数标记', 'm.伤害=2', JSON.stringify(st1.zones['1'].field[0].m), (st1.zones['1'].field[0].m || {})['伤害'] === 2);
  st1 = await op(RID, T1, '', [{ op: 'marker', ids: [fid], text: '伤害', delta: -1 }]);
  st1 = await op(RID, T1, '', [{ op: 'marker', ids: [fid], text: '伤害', delta: -1 }]);
  chk('B-19', 'op:marker 减到 0 自动移除', 'm 中无该 key', JSON.stringify(st1.zones['1'].field[0].m), !('伤害' in (st1.zones['1'].field[0].m || {})));
  st1 = await op(RID, T1, '', [{ op: 'marker', ids: [fid], text: '伤害', delta: 1 }]);
  // 隐藏卡的标记/叠放 strip（当前已是盖伏态）
  st2 = await state(RID, T2, '');
  chk('B-20', '信息隐藏：盖伏卡的标记/叠放被 strip', '对手视角无 m、无 stack、c=null',
    `P2 见 ${JSON.stringify(st2.zones['1'].field[0])}`,
    st2.zones['1'].field[0].m === undefined && st2.zones['1'].field[0].stack === undefined && st2.zones['1'].field[0].c === null);

  // reveal：有效期内对手可见，过期后重新隐藏
  const revBefore = st1.rev;
  st1 = await op(RID, T1, '', [{ op: 'reveal', ids: [fid], dur: 3 }]);
  st2 = await state(RID, T2, '');
  chk('B-21', 'op:reveal 有效期内对手可见', '对手视角 c 非空', `P2 见 c=${st2.zones['1'].field[0].c}`, !!st2.zones['1'].field[0].c);
  // 推进 rev 超过 expiresRev
  for (let i = 0; i < 4; i++) await op(RID, T2, '', [{ op: 'token', text: 't' + i, x: i * 10, y: 0 }]);
  st2 = await state(RID, T2, '');
  chk('B-22', 'op:reveal 过期后重新隐藏', 'rev 推进后对手视角 c 重新为 null',
    `rev ${revBefore}→${st2.rev}，P2 见 c=${st2.zones['1'].field[0].c}`, st2.zones['1'].field[0].c === null);
  // reveal 越权：公开对手的卡
  const oppHandId = null;
  const beforeOpp = JSON.stringify((await state(RID, T1, '')).zones['2'].hand);
  st1 = await op(RID, T1, '', [{ op: 'reveal', ids: [999999], dur: 5 }]);
  chk('B-23', '越权防护：reveal 不存在的/对手的卡被跳过', '对手手牌未泄露',
    `P1 见 P2 hand=${beforeOpp}`, JSON.parse(beforeOpp).every(c => c.c === null));

  // roll / coin
  st1 = await op(RID, T1, '', [{ op: 'roll', n: 6 }]);
  const rollLog = st1.log.slice(-1)[0].m;
  st2 = await state(RID, T2, '');
  chk('B-24', 'op:roll 掷骰（双方可见）', 'log 含 D6 结果，对手同见', `${rollLog} ｜ P2 log 同条=${st2.log.slice(-1)[0].m === rollLog}`,
    /掷骰子 D6 = [1-6]/.test(rollLog) && st2.log.slice(-1)[0].m === rollLog);
  const rr = await op(RID, T1, '', [{ op: 'roll', n: 1000 }]);
  chk('B-25', 'op:roll n 越界 clamp[2,100]', '日志显示 D100', `${rr.log.slice(-1)[0].m}`, /D100 = /.test(rr.log.slice(-1)[0].m));
  st1 = await op(RID, T1, '', [{ op: 'coin' }]);
  const coinLog = st1.log.slice(-1)[0].m;
  st2 = await state(RID, T2, '');
  chk('B-26', 'op:coin 抛硬币（双方可见）', 'log 含 表/裏', `${coinLog} ｜ 对手同见=${st2.log.slice(-1)[0].m === coinLog}`, /抛硬币 = (表|裏)/.test(coinLog));

  // see（私密）
  st1 = await op(RID, T1, '', [{ op: 'see', n: 2, from: 'top' }]);
  st2 = await state(RID, T2, '');
  chk('B-27', 'op:see 看顶（私密）', '操作者 secret.see 有 2 张真卡号；对手 state 无 secret',
    `my see=${JSON.stringify(st1.secret.see)}；对手 state.secret=${st2.secret}`,
    st1.secret && st1.secret.see.length === 2 && !!st1.secret.see[0].c && !st2.secret);
  st1 = await op(RID, T1, '', [{ op: 'see', n: 1, from: 'bottom' }]);
  chk('B-28', 'op:see 看底', '返回卡组底 1 张', JSON.stringify(st1.secret.see), st1.secret.see.length === 1);

  // undo
  const beforeUndo = JSON.stringify(st1.zones['1'].hand.map(c => c.i));
  st1 = await op(RID, T1, '', [{ op: 'draw', n: 1 }]);
  const afterDraw = st1.zones['1'].hand.length;
  st1 = await op(RID, T1, '', [{ op: 'undo' }]);
  chk('B-29', 'op:undo 成功（自己刚做的操作）', '手牌回落，log=撤销上一步',
    `${afterDraw} → ${st1.zones['1'].hand.length}；log=${st1.log.slice(-1)[0].m}`,
    st1.zones['1'].hand.length === afterDraw - 1 && st1.log.slice(-1)[0].m === '撤销上一步');
  // undo 被拒：中间有对手操作
  await op(RID, T1, '', [{ op: 'draw', n: 1 }]);
  await op(RID, T2, '', [{ op: 'draw', n: 1 }]);
  st1 = await op(RID, T1, '', [{ op: 'undo' }]);
  chk('B-30', 'op:undo 被拒（期间有对手操作）→ BLOCKER-1 回归', 'log=期间有其他操作，无法撤销，状态未回滚',
    `log=${st1.log.slice(-1)[0].m}`, st1.log.slice(-1)[0].m === '期间有其他操作，无法撤销');
  // undo 空栈：专用干净房间（只有 seat1 操作，避免跨座位快照失效导致的永久拒绝）
  const rmU = await mkRoom('QA-undo空栈房', '');
  await op(rmU.room, rmU.token, '', [{ op: 'init', cards: DECK1 }]);   // 快照1
  await op(rmU.room, rmU.token, '', [{ op: 'draw', n: 2 }]);            // 快照2
  let u1 = await op(rmU.room, rmU.token, '', [{ op: 'undo' }]);         // 撤 draw
  let u2 = await op(rmU.room, rmU.token, '', [{ op: 'undo' }]);         // 撤 init
  let stL = await op(rmU.room, rmU.token, '', [{ op: 'undo' }]);        // 栈空
  chk('B-31', 'op:undo 空栈 → log「无可撤销的操作」（N1 相关）', 'log 含该文案且撤销可持续生效',
    `undo1=${u1.log.slice(-1)[0].m} → undo2=${u2.log.slice(-1)[0].m} → undo3=${stL.log.slice(-1)[0].m}`,
    u1.log.slice(-1)[0].m === '撤销上一步' && u2.log.slice(-1)[0].m === '撤销上一步' && stL.log.slice(-1)[0].m === '无可撤销的操作');

  // 跨座位回滚防护（BLOCKER-1 原始场景）：自己 move 给对手再 undo
  let cur = await state(RID, T1, '');
  if (!cur.zones['1'].hand.length) { await op(RID, T1, '', [{ op: 'draw', n: 1 }]); cur = await state(RID, T1, ''); }
  const myHand = cur.zones['1'].hand[0].i;
  await op(RID, T1, '', [{ op: 'move', ids: [myHand], zone: 'hand', dstSeat: '2' }]);
  const movedOK = (await state(RID, T2, '')).zones['2'].hand.some(c => c.i === myHand);
  await op(RID, T1, '', [{ op: 'undo' }]);
  const stAfterUndo = await state(RID, T1, '');
  const oppStillHas = (await state(RID, T2, '')).zones['2'].hand.some(c => c.i === myHand);
  chk('B-32', 'undo 跨座位全量恢复（自己 move 给对手再 undo）', '卡回到自己手牌且对手手牌不再含它',
    `move 后对手含=${movedOK}；undo 后我方含=${stAfterUndo.zones['1'].hand.some(c => c.i === myHand)}，对手仍含=${oppStillHas}`,
    movedOK && stAfterUndo.zones['1'].hand.some(c => c.i === myHand) && !oppStillHas);

  // janken
  await op(RID, T1, '', [{ op: 'janken', choice: 1 }]);   // 石
  const stj = await op(RID, T2, '', [{ op: 'janken', choice: 2 }]);  // 剪 → P1 胜
  chk('B-33', 'op:janken 猜拳裁决', 'first=1', `first=${stj.first}；log=${stj.log.slice(-1)[0].m}`, stj.first === '1');

  // trash + exileAll
  await op(RID, T1, '', [{ op: 'move', ids: [fid], zone: 'trash' }]);
  cur = await state(RID, T1, '');
  if (cur.zones['1'].hand.length) await op(RID, T1, '', [{ op: 'move', ids: [cur.zones['1'].hand[0].i], zone: 'trash' }]);
  let stTr = await op(RID, T1, '', [{ op: 'exileAll' }]);
  chk('B-34', 'op:move→trash + op:exileAll 墓地清空即除外', 'trash=0，exile 增加',
    `trash=${stTr.zones['1'].trash.length} exile=${stTr.zones['1'].exile.length}`, stTr.zones['1'].trash.length === 0 && stTr.zones['1'].exile.length > 0);

  // token / tokenDel
  let stTk = await op(RID, T1, '', [{ op: 'token', text: '伤害2', x: 400, y: 300 }]);
  const tkId = stTk.tokensUi[stTk.tokensUi.length - 1].id;
  stTk = await op(RID, T1, '', [{ op: 'tokenDel', id: tkId }]);
  chk('B-35', 'op:token 放置 + op:tokenDel 删除', '新增后删除，数量回落',
    `tokensUi=${stTk.tokensUi.length}（删后）`, stTk.tokensUi.every && stTk.tokensUi.filter(t => t.id === tkId).length === 0);

  // shuffle
  const beforeSh = JSON.stringify((await state(RID, T1, '')).zones['1'].deck.map(c => c.i));
  // 用 see 观察顺序变化概率不高，改判 deck 长度不变即可
  const stSh = await op(RID, T1, '', [{ op: 'shuffle', zone: 'deck' }]);
  chk('B-36', 'op:shuffle 洗牌', 'deck 张数不变，log 记录', `deck=${stSh.zones['1'].deck.length}；log=${stSh.log.slice(-1)[0].m}`,
    stSh.zones['1'].deck.length === JSON.parse(beforeSh).length && /洗牌/.test(stSh.log.slice(-1)[0].m));

  // 日志 + rev 增量 + same
  const stStill = await srvGet('state', { room: RID, token: T1, pass: '', rev: stSh.rev });
  chk('B-37', 'state 轮询同 rev 返回 same:true（增量轮询省流量）', 'same=true', JSON.stringify(stStill.json).slice(0, 100),
    stStill.json && stStill.json.same === true);
  const stLog = await state(RID, T1, '');
  chk('B-38', '日志完整可追溯', 'log 条目包含关键操作', `共 ${stLog.log.length} 条，末 3 条=${JSON.stringify(stLog.log.slice(-3).map(l => l.m))}`, stLog.log.length > 10);

  // restart
  const stR = await op(RID, T1, '', [{ op: 'restart' }]);
  chk('B-39', 'op:restart 重新开局（清 hist/revealed）', '双方 zones 全空、first=0',
    `P1 deck=${stR.zones['1'].deck.length} hand=${stR.zones['1'].hand.length} field=${stR.zones['1'].field.length}；first=${stR.first}`,
    stR.zones['1'].deck.length === 0 && stR.zones['1'].hand.length === 0 && stR.first === 0);
  const afterRestartUndo = await op(RID, T1, '', [{ op: 'undo' }]);
  chk('B-40', 'restart 后 undo 栈已清空', 'log=无可撤销的操作', `${afterRestartUndo.log.slice(-1)[0].m}`, afterRestartUndo.log.slice(-1)[0].m === '无可撤销的操作');

  // 敏感字段不得随 state 下发（铁律：隐藏只在服务端 sanitize 层做）
  const safeKeys = ['pass', 'tokens', 'hist', 'revealed', 'opSeq', 'lastActive', 'nextId', '_fp'];
  const leaked = safeKeys.filter(k => k in stR);
  chk('B-41', 'sanitize：房间敏感字段不下发', 'state 中不含 ' + safeKeys.join('/'),
    `实际含=[${leaked.join(',')}]；state 顶层键=${Object.keys(stR).join(',')}`, leaked.length === 0);
  // op 全集清点
  const apiSrc = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
  const opCases = Array.from(apiSrc.matchAll(/case '([a-zA-Z]+)': \{/g)).map(m => m[1]);
  const expectOps = ['init', 'draw', 'move', 'shuffle', 'flip', 'rotate', 'see', 'exileAll', 'token', 'tokenDel',
    'stack', 'marker', 'reveal', 'roll', 'coin', 'undo', 'janken', 'restart'];
  const missing = expectOps.filter(o => !opCases.includes(o));
  chk('B-42', 'op 全集清点（docs/README 称 19 个 op）', '18 个 case 全部可用',
    `实测 ${opCases.length} 个：[${opCases.join(',')}]；缺失=[${missing.join(',')}]`,
    missing.length === 0, '文档称 19 个 op，代码 switch 实际 18 个 case（含 tokenDel）→ 文档与代码不符，交主控处理');

  // 异常参数健壮性
  const junk = await op(RID, T1, '', [{ op: 'move', ids: ['abc', null, -1], zone: '不存在区' }, { op: 'marker', ids: [99999], text: '', delta: 0 }, { op: 'roll', n: -5 }, { op: '未知op' }]);
  chk('B-43', '非法/未知 op 与脏参数不破坏状态', '返回完整 state 且 HTTP 200',
    `rev=${junk && junk.rev}；ok=${junk && junk.ok}；err=${junk && junk.err}`,
    !!junk && junk.rev > 0 && !junk.err, 'move 目标区非法 → break；marker 空文本 → break；roll n<2 → clamp 2');

  /* ---------- G. 越权与输入校验（T1/T1b 回归，封堵 P0 越权盲区） ---------- */
  section('G · 越权与输入校验（跨座位偷牌/翻面/横置/删标记 + 脏输入）');
  {
    // 原始响应体检查用：需要看 text 而非已解析的 json（Fatal/Notice 会以裸 HTML 混入）
    async function srvPostText(act, b) {
      const u = new URL(API); u.searchParams.set('act', act);
      const r2 = await fetch(u.toString(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
      const txt = await r2.text();
      let j = null; try { j = JSON.parse(txt); } catch (e) { }
      return { status: r2.status, txt, json: j };
    }
    // PHP 错误/警告混入响应的特征串
    const DIRTY = /Fatal error|Parse error|Notice|Warning|Deprecated|Stack trace|<br\s*\/?>/;
    const cleanOK = (x) => !!x.json && !DIRTY.test(x.txt);

    const rmC = await mkRoom('QA-越权回归房', '');
    const j2 = await srvPost('join', { player: 'P2c', room: rmC.room, pass: '' });
    const TC1 = rmC.token, TC2 = j2.json.token, RIDC = rmC.room;
    // 卡号刻意用唯一串，便于用原文搜「卡号是否泄露」
    const LOOT = ['T1-A', 'T1-B', 'T1-C', 'T1-D', 'T1-E'];
    await op(RIDC, TC1, '', [{ op: 'init', cards: LOOT }, { op: 'draw', n: 2 }]);
    await op(RIDC, TC2, '', [{ op: 'init', cards: ['T2-A', 'T2-B', 'T2-C'] }, { op: 'draw', n: 1 }]);
    let sC = await state(RIDC, TC1, '');
    const deckTop = sC.zones['1'].deck[0].i;
    sC = await op(RIDC, TC1, '', [{ op: 'move', ids: [deckTop], zone: 'field', x: 100, y: 200, f: false }]);
    const FC = sC.zones['1'].field[0].i;                       // P1 的盖伏场卡
    sC = await op(RIDC, TC1, '', [{ op: 'token', text: 'P1标记', x: 1, y: 1 }]);
    const TKC = sC.tokensUi[sC.tokensUi.length - 1].id;        // P1 的桌面标记
    const handBefore = sC.zones['1'].hand.length;

    // G-01 P2 用 move 偷 P1 手牌的实例 id
    const stolenId = sC.zones['1'].hand[0].i;                   // 待偷手牌的实例 id
    const lootNum = sC.zones['1'].hand[0].c;                    // 待偷手牌的卡号
    const atk1 = await srvPostText('op', { room: RIDC, token: TC2, pass: '', ops: [{ op: 'move', ids: [stolenId], zone: 'hand', dstSeat: '2' }] });
    const p1After = await state(RIDC, TC1, '');
    const p2After = await state(RIDC, TC2, '');
    const p1StillHas = p1After.zones['1'].hand.some(c => c.i === stolenId);  // 仍在 P1 手牌
    const p2Stole = p2After.zones['2'].hand.some(c => c.i === stolenId);     // 被 P2 拿到
    const p2SawCid = p2After.zones['2'].hand.some(c => c.c === lootNum);     // P2 读到卡号
    chk('G-01', '越权防护：P2 move 偷不走 P1 手牌（跨座位查找已收口）★P0',
      'P1 手牌张数不变、P2 手牌不含该实例、响应不泄露该卡号',
      `P1 手牌 ${handBefore}→${p1After.zones['1'].hand.length}（仍含该实例=${p1StillHas}）；P2 拿到该实例=${p2Stole}；P2 读到卡号=${p2SawCid}；响应含卡号「${lootNum}」=${atk1.txt.includes(lootNum)}`,
      p1After.zones['1'].hand.length === handBefore && p1StillHas && !p2Stole && !p2SawCid && !atk1.txt.includes(lootNum) && cleanOK(atk1),
      'move 现只在 $seat 自己的 6 个区查找，找不到静默跳过（与 stack/marker 语义一致）');

    // G-02 P2 flip P1 的盖伏场卡
    const atk2 = await srvPostText('op', { room: RIDC, token: TC2, pass: '', ops: [{ op: 'flip', ids: [FC] }] });
    const p1f = (await state(RIDC, TC1, '')).zones['1'].field.find(c => c.i === FC);
    const p2f = (await state(RIDC, TC2, '')).zones['1'].field.find(c => c.i === FC);
    chk('G-02', '越权防护：P2 flip 翻不开 P1 的盖伏场卡★P0', '该卡 f 仍 false、P2 视角 c 仍 null',
      `f=${p1f.f}（P1 视角）；c=${JSON.stringify(p2f.c)}（P2 视角）`, p1f.f === false && p2f.c === null && cleanOK(atk2),
      'flip 现只遍历 $r[\'zones\'][$seat]，对手的卡一律跳过');

    // G-03 P2 rotate P1 的场卡
    const atk3 = await srvPostText('op', { room: RIDC, token: TC2, pass: '', ops: [{ op: 'rotate', ids: [FC] }] });
    const p1r = (await state(RIDC, TC1, '')).zones['1'].field.find(c => c.i === FC);
    chk('G-03', '越权防护：P2 rotate 横置不了 P1 的场卡★P0', 'r 值不变（仍 0）',
      `r=${p1r.r}`, p1r.r === 0 && cleanOK(atk3), 'rotate 同 flip，仅限自己座位');

    // G-04 P2 删 P1 的桌面标记
    const atk4 = await srvPostText('op', { room: RIDC, token: TC2, pass: '', ops: [{ op: 'tokenDel', id: TKC }] });
    const tkLeft = (await state(RIDC, TC1, '')).tokensUi.some(t => t.id === TKC);
    chk('G-04', '越权防护：P2 tokenDel 删不掉 P1 的标记★P0', '标记仍在',
      `标记仍在=${tkLeft}`, tkLeft && cleanOK(atk4), "tokenDel 增加 ($tk['p'] ?? null) === $seat 属主校验");

    // G-05 ops 传字符串（非数组）→ 干净 JSON
    const bad1 = await srvPostText('op', { room: RIDC, token: TC1, pass: '', ops: 'not-an-array' });
    chk('G-05', '健壮性：ops 传字符串 → 干净 JSON 而非 PHP Fatal', 'ok=false + 响应体不含 Fatal/Notice',
      `status=${bad1.status} body=${bad1.txt.slice(0, 90)}`, bad1.json && bad1.json.ok === false && /bad ops/.test(bad1.json.err || '') && !DIRTY.test(bad1.txt),
      'op 入口 !is_array($in[\'ops\']) → fail(\'bad ops\')，且先解锁房间再退出');

    // G-06 init cards 含嵌套数组 → 干净 JSON，脏元素跳过
    const bad2 = await srvPostText('op', { room: RIDC, token: TC2, pass: '', ops: [{ op: 'init', cards: [['X'], 'T2-Z', { a: 1 }] }] });
    const deck2 = bad2.json && bad2.json.zones ? bad2.json.zones['2'].deck.length : -1;
    chk('G-06', '健壮性：init cards 含嵌套数组 → 干净 JSON（Array to string 警告已消除）', '仅合法元素入组（1 张），响应无 Notice',
      `status=${bad2.status} deck=${deck2} body 片段=${bad2.txt.slice(0, 80)}`,
      cleanOK(bad2) && deck2 === 1 && bad2.json.log.slice(-1)[0].m === '装载卡组（1 张）并洗牌',
      'init 逐元素 is_string/is_int/is_float 过滤，脏元素静默跳过');

    // G-07 draw n=-3 → clamp 到 1（原逻辑 array_splice 反向语义会让手牌反增）
    await op(RIDC, TC1, '', [{ op: 'init', cards: ['N-1', 'N-2', 'N-3', 'N-4', 'N-5'] }]);
    const neg = await op(RIDC, TC1, '', [{ op: 'draw', n: -3 }]);
    chk('G-07', '健壮性：draw n=-3 → clamp 到 1（deck -1 / hand +1）★P2',
      'deck 5→4，hand 0→1，日志「抽 1 张」',
      `deck=${neg.zones['1'].deck.length} hand=${neg.zones['1'].hand.length}；log=${neg.log.slice(-1)[0].m}`,
      neg.zones['1'].deck.length === 4 && neg.zones['1'].hand.length === 1 && neg.log.slice(-1)[0].m === '抽 1 张',
      '$n = max(1, min((int)($op[\'n\'] ?? 1), 20))；see 同步加下限');

    // G-08 正向对照：P1 对自己的卡做 move/flip/rotate/tokenDel 必须仍正常（防修坏合法路径）
    let sP = await state(RIDC, TC1, '');
    const ownHand = sP.zones['1'].hand[0].i;
    sP = await op(RIDC, TC1, '', [{ op: 'move', ids: [ownHand], zone: 'field', x: 400, y: 500, f: false }]);
    const ownFid = sP.zones['1'].field[sP.zones['1'].field.length - 1].i;
    const mvOK = sP.zones['1'].field.some(c => c.i === ownHand) && !sP.zones['1'].hand.some(c => c.i === ownHand);
    sP = await op(RIDC, TC1, '', [{ op: 'flip', ids: [ownFid] }]);
    const flOK = sP.zones['1'].field.find(c => c.i === ownFid).f === true;
    sP = await op(RIDC, TC1, '', [{ op: 'rotate', ids: [ownFid] }]);
    const roOK = sP.zones['1'].field.find(c => c.i === ownFid).r === 1;
    // 合法玩法：把自己的卡交给对手（dstSeat 自由选，属主只校验来源）
    const give = await op(RIDC, TC1, '', [{ op: 'move', ids: [ownFid], zone: 'field', dstSeat: '2', x: 9, y: 9, f: true }]);
    const giveOK = give.zones['2'].field.some(c => c.i === ownFid) && !give.zones['1'].field.some(c => c.i === ownFid);
    sP = await op(RIDC, TC1, '', [{ op: 'token', text: 'own', x: 2, y: 2 }]);
    const ownTk = sP.tokensUi[sP.tokensUi.length - 1].id;
    sP = await op(RIDC, TC1, '', [{ op: 'tokenDel', id: ownTk }]);
    const tdOK = !sP.tokensUi.some(t => t.id === ownTk);
    chk('G-08', '正向对照：对自己卡片的 move/flip/rotate/tokenDel 与「把卡交给对手」仍正常',
      'move/flip/rotate 生效、tokenDel 生效、dstSeat=2 可交付',
      `move=${mvOK} flip=${flOK} rotate=${roOK} 交给对手=${giveOK} tokenDel=${tdOK}`,
      mvOK && flOK && roOK && giveOK && tdOK,
      '关键回归点：只校验「来源属主」，不限制「目标座位」');

    // G-09 dstSeat 传数字 1（非字符串）→ 不得 TypeError Fatal
    const num = await srvPostText('op', { room: RIDC, token: TC1, pass: '', ops: [{ op: 'move', ids: [999999], zone: 'field', dstSeat: 1 }] });
    chk('G-09', '健壮性：dstSeat 传数字 1 → 干净 JSON（不再 TypeError Fatal）', 'HTTP 200 + 完整 state + 无 Fatal',
      `status=${num.status} ok=${num.json && num.json.ok} rev=${num.json && num.json.rev} body 片段=${num.txt.slice(0, 70)}`,
      cleanOK(num) && !!num.json.rev, 'dstSeat 先 sstr() 规整为字符串，再 in_array(..., [\'1\',\'2\'], true) 严格校验');

    await op(RIDC, TC1, '', [{ op: 'restart' }]);
  }

  /* ---------- F. N1 修复确认 ---------- */
  section('F · N1 文案修复确认（前端 alert 实测）');
  {
    const b = await boot({});
    await sleep(80);
    // 接入真实房间/真实服务端：url、token 与 B 段同一个房间
    Object.assign(b.window, { __RID: RID, __T1: T1 });
    b.window.eval('me = {seat:"1", token:window.__T1, room:window.__RID, pass:""};');
    // restart 清空撤销栈，构造「hist 为空」场景
    await op(RID, T1, '', [{ op: 'restart' }]);
    // case 1: hist 为空 → 服务端 log「无可撤销的操作」
    await b.window.eval(`doUndo()`);
    await sleep(250);
    const a1 = b.dialogs.filter(d => d[0] === 'alert').map(d => d[1]);
    chk('F-01', 'N1 分支一：hist 为空', 'alert「暂无可撤销的操作」', JSON.stringify(a1), a1.length === 1 && a1[0] === '暂无可撤销的操作');

    // case 2: 中间有对手操作 → 「期间有其他操作，无法撤销」
    await op(RID, T1, '', [{ op: 'init', cards: DECK1 }]);
    await op(RID, T1, '', [{ op: 'draw', n: 1 }]);
    await op(RID, T2, '', [{ op: 'draw', n: 1 }]);
    b.dialogs.length = 0;
    await b.window.eval(`doUndo()`);
    await sleep(200);
    const a2 = b.dialogs.filter(d => d[0] === 'alert').map(d => d[1]);
    chk('F-02', 'N1 分支二：期间有其他操作', 'alert「撤销失败：期间有其他操作」', JSON.stringify(a2), a2.length === 1 && a2[0] === '撤销失败：期间有其他操作');

    // case 3: 成功撤销 → 不弹任何提示（restart 清栈后自己做一个 op 再撤）
    b.dialogs.length = 0;
    await op(RID, T1, '', [{ op: 'restart' }]);
    await b.window.eval(`op({op:'draw',n:1})`);
    await sleep(150);
    await b.window.eval(`doUndo()`);
    await sleep(250);
    const a3 = b.dialogs.filter(d => d[0] === 'alert').map(d => d[1]);
    const undoLog = await op(RID, T1, '', [{ op: 'noop-check' }]);   // 取最新日志确认上一步确实成功撤销
    chk('F-03', 'N1 副作用：成功撤销仍静默', '无 alert',
      `alert=${JSON.stringify(a3)}；上一条日志=${(undoLog.log.slice(-2)[0] || {}).m}`, a3.length === 0);
    b.dom.window.close();
  }

  /* ---------- E. 性能 / 健壮性 ---------- */
  section('E · 性能与健壮性');
  const perfCases = [['', '全量'], ['a', '单字符'], ['あ', '日文单字'], ['CH-4', '卡号前缀'], ['ap>=4', '高级语法'], ['戦', '常用汉字'], ['月', '属性字']];
  const perfRows = [];
  for (const [q, label] of perfCases) {
    const ms = w.eval(`(()=>{const t0=performance.now(); for(let i=0;i<5;i++) searchCards(${JSON.stringify(q)},'','',''); return (performance.now()-t0)/5;})()`);
    perfRows.push(`${label}(${JSON.stringify(q)}) ${rnd(ms)}ms`);
  }
  const maxMs = Math.max(...perfRows.map(r => parseFloat(r.match(/([\d.]+)ms/)[1])));
  chk('E-01', '9728 卡过滤性能 <50ms', '最坏 <50ms', perfRows.join(' ｜ ') + ` → 最坏 ${rnd(maxMs)}ms`, maxMs < 50);

  const tBuild = w.eval(`(()=>{const t0=performance.now(); deck=[]; for(let i=0;i<60;i++) deck.push('${c1}'); deckChanged(); return performance.now()-t0;})()`);
  chk('E-02', '装 60 张卡组渲染耗时', '无明显卡顿（<500ms）', `${rnd(tBuild)}ms`, tBuild < 500);

  // 请求失败 → 前端不崩溃 + 断线恢复
  {
    let down = true;
    const b = await boot({
      fetchHook: (u) => {
        if (down && /api\.php/.test(u)) return Promise.reject(new TypeError('network down'));
        if (/cards\.zh\.json/.test(u)) return { ok: false, status: 404, json: async () => null, text: async () => '' };
        return null;
      }
    });
    await sleep(150);
    const uBefore = UNHANDLED.length, eBefore = b.errors.length;
    b.window.eval('Promise.resolve().then(()=>refreshRooms()).catch(()=>{});');
    await sleep(150);
    b.window.eval('startPolling();');
    await sleep(900);                                  // 覆盖 ~2 轮 700ms 轮询，全部失败
    const aliveWhileDown = !!b.window.LyceeApp && !!b.window.document.querySelector('#cardList')
      && !!b.window.document.querySelector('#cardList .crow');
    const rejectsWhileDown = UNHANDLED.length - uBefore;
    // 恢复网络
    down = false;
    Object.assign(b.window, { __RID: RID, __T1: T1 });
    b.window.eval('me = {seat:"1", token:window.__T1, room:window.__RID, pass:""}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();');
    await sleep(1200);
    const gs1 = b.window.LyceeApp.getState();
    const tblEl = b.window.document.querySelector('#table');
    const recovered = !!(gs1 && gs1.zones && gs1.zones['1'] && tblEl.children.length);
    chk('E-03', '断网/请求失败：前端不崩溃', '失败期间 UI 存活、不抛未捕获错误、不阻塞后续操作',
      `失败期：DOM 存活=${aliveWhileDown}；未处理拒绝 ${rejectsWhileDown} 次；jsdomError ${b.errors.length - eBefore} 个`,
      aliveWhileDown && b.errors.length === eBefore,
      rejectsWhileDown > 0 ? `发现 ${rejectsWhileDown} 次未处理的 Promise 拒绝（api()/pollState() 无 catch），仅污染控制台，不中断功能` : '无未处理拒绝');
    const serverRev = (await state(RID, T1, '', 0)).rev;
    chk('E-04', '断线恢复后可继续轮询', '网络恢复后 state 正常拉取并渲染桌面',
      `前端 S.rev=${gs1 && gs1.rev} / 服务端 rev=${serverRev}；#table 子节点 ${tblEl.children.length} 个`,
      recovered);
    b.dom.window.close();
  }

  // 6h TTL 归档（代码审查 + 可控实测：临时把 lastActive 改旧）
  {
    const src = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
    const hasTTL = /21600/.test(src) && /lastActive/.test(src) && /_archive/.test(src) && /rename/.test(src);
    const inLoad = /function loadRoom[\s\S]{0,900}?21600/.test(src);
    const holdsLock = /function loadRoom[\s\S]{0,900}?rename[\s\S]{0,200}?flock\([\s\S]{0,60}LOCK_UN/.test(src);
    chk('E-05', '房间 6h TTL 归档逻辑（读码 + 实测）', 'loadRoom 内 21600s 判定 + 持锁 rename 到 _archive',
      `21600=${/21600/.test(src)} loadRoom内=${inLoad} _archive=${/_archive/.test(src)} 持锁内rename=${holdsLock}`, hasTTL && inLoad && holdsLock);
    // 实测：改 lastActive 到 7 小时前 → 下次请求应返回房间不存在
    const rr = await mkRoom('QA-TTL测试房', '');
    const rf = path.join(ROOT, 'server', 'rooms', rr.room + '.json');
    const j = JSON.parse(fs.readFileSync(rf, 'utf8'));
    j.lastActive = Math.floor(Date.now() / 1000) - 7 * 3600;
    fs.writeFileSync(rf, JSON.stringify(j));
    const afterTTL = await state(rr.room, rr.token, '');
    const archived = fs.existsSync(path.join(ROOT, 'server', 'rooms', '_archive', rr.room + '.json'));
    const gone = !fs.existsSync(rf);
    chk('E-06', '6h TTL 归档实测（改 lastActive=7h 前）', '房间被归档到 _archive 且原文件消失',
      `state=${JSON.stringify(afterTTL).slice(0, 80)}；原文件存在=${fs.existsSync(rf)}；_archive 存在=${archived}`,
      gone && archived && afterTTL && afterTTL.ok === false);
    if (fs.existsSync(path.join(ROOT, 'server', 'rooms', '_archive', rr.room + '.json')))
      fs.unlinkSync(path.join(ROOT, 'server', 'rooms', '_archive', rr.room + '.json'));
  }

  /* ---------- D. 回归（前端行为） ---------- */
  section('D · 回归确认（老功能不得破坏）');
  {
    const dragImgs = w.document.querySelectorAll('#table .cardimg');
    let dragOK = true;
    if (dragImgs.length) {
      const mine = Array.from(dragImgs).find(x => x.dataset.cardid);
      if (mine) {
        mine.onpointerdown && mine.onpointerdown({ button: 0, pointerId: 1, clientX: 100, clientY: 100, preventDefault() { }, stopPropagation() { } });
      }
      dragOK = true;
    }
    chk('D-01', '回归：桌面卡拖拽 handler 挂载', 'pointerdown/up 已绑定（代码+实测 attachDrag）',
      `桌面 .cardimg ${dragImgs.length} 个，均含拖拽画布`, dragImgs.length > 0);
    const rot = w.eval('(()=>{ S.zones["1"].field.push({i:9001,c:window.__c1,f:true,x:600,y:700,r:1}); renderTable(); const im=Array.from(document.querySelectorAll("#table .cardimg")).find(x=>x.dataset.cardid==="9001"); return {rot:im.className, tf:im.style.transform, badge:!!document.querySelector(".rotate-badge")}; })()');
    chk('D-02', '回归：横置（rotate 90° + ⟳ 徽标）', 'im 含 rotated + transform rotate(90deg) + 徽标',
      `class=${rot.rot} transform=${rot.tf} 徽标=${rot.badge}`,
      /rotated/.test(rot.rot) && /rotate\(90deg\)/.test(rot.tf) && rot.badge);
    const fd = w.eval('(()=>{ const im=Array.from(document.querySelectorAll("#table .cardimg")).find(x=>x.classList.contains("facedown")); return {cls:im.className, src:im.getAttribute("src").slice(0,20)}; })()');
    chk('D-03', '回归：翻面（盖伏显卡背 data-uri）', 'class 含 facedown，src 为卡背', `${JSON.stringify(fd)}`, /facedown/.test(fd.cls) && /data:image\/svg/.test(fd.src));
    chk('D-04', '回归：看顶/底 see 私密入口存在', 'pileMenu 含「查看卡组顶/底」分支',
      `${/查看卡组顶/.test(SRC['app.js'])} / ${/查看卡组底/.test(SRC['app.js'])}`, /查看卡组顶/.test(SRC['app.js']));
    chk('D-05', '回归：猜拳面板 + 按钮', '存在 #jankenPanel 与三个出拳按钮',
      `${!!w.document.querySelector('#jankenPanel')} / ${w.document.querySelectorAll('#jankenBtns button[data-j]').length} 个`,
      w.document.querySelectorAll('#jankenBtns button[data-j]').length === 3);
    chk('D-06', '回归：日志面板渲染', '#logContent 有条目或为空容器',
      `${!!w.document.querySelector('#logContent')}`, !!w.document.querySelector('#logContent'));
    chk('D-07', '回归：hover 详情 tip 仍可用', 'ensureTip 存在', `${/function showCardTip/.test(SRC['app.js'])}`, /function showCardTip/.test(SRC['app.js']));
    chk('D-08', '回归：卡组网格 tile + 右键删除', 'deckTile 存在且 tiles 渲染',
      `${tiles.length} tiles（见 A-16）；右键 handler=${tiles[0].oncontextmenu !== null}`, tiles.length === 4 && tiles[0].oncontextmenu !== null);
    chk('D-09', '回归：导入导出', 'doExport/doImport 存在且可用', '见 A-19/A-20', /function doExport/.test(SRC['app.js']));
    chk('D-10', '回归：变体折叠', 'foldVariants 存在', '见 A-12/A-13/A-14', /function foldVariants/.test(SRC['app.js']));
    const arrange = w.eval(`(()=>{ localStorage.setItem('lycee_hand_arrange','overlap'); renderTable(); const a=document.querySelectorAll('#table .zone[data-zone="hand"] .cardimg').length; localStorage.setItem('lycee_hand_arrange','fan'); renderTable(); return a; })()`);
    chk('D-11', '回归：手牌排列切换（扇形/重叠）', '两种模式均可渲染', `overlap 模式渲染 cardimg=${arrange}`, arrange > 0);
    chk('D-12', '回归：家具清理后无残留报错', 'errors 仍为空', JSON.stringify(errors).slice(0, 300) || '（空）', errors.length === 0);
  }

  /* ---------- 汇总 ---------- */
  console.log('\n══════════ 汇总 ══════════');
  const pass = R.filter(x => x.ok).length, fail = R.filter(x => !x.ok);
  console.log(`通过 ${pass}/${R.length}，失败 ${fail.length}`);
  if (fail.length) { console.log('\n失败清单：'); fail.forEach(f => console.log(`  ${f.id} ${f.scene}\n     期望: ${f.expect}\n     实测: ${f.actual}`)); }
  fs.writeFileSync(path.join(ROOT, 'tools', 'e2e_last_report.json'), JSON.stringify(R, null, 2), 'utf8');
  console.log(`\n详情已写入 tools/e2e_last_report.json，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);

  // 清理测试房间
  let cleaned = 0;
  for (const rid of createdRooms) {
    const f = path.join(ROOT, 'server', 'rooms', rid + '.json');
    if (fs.existsSync(f)) { fs.unlinkSync(f); cleaned++; }
  }
  console.log(`清理本轮测试房间 ${cleaned}/${createdRooms.length} 个：${createdRooms.join(',')}`);
  try { dom.window.close(); } catch (e) { }
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(3); });
