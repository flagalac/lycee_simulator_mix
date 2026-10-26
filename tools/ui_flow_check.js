#!/usr/bin/env node
/**
 * tools/ui_flow_check.js — 点击级 UI 集成测试（Master 反馈「很多功能点不了」专项）
 *
 * 与 e2e_check.js 的分工：
 *   e2e_check.js  = 协议/服务端/信息隐藏（直接驱动 api.php + 少量内部变量）
 *   本脚本        = 真实用户操作路径（dispatch 真实事件点按钮、填表单、读 localStorage）
 *
 * 运行：确保 php -S 127.0.0.1:8642 -t . 已启动
 *   node tools/ui_flow_check.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WEBDIR = path.join(ROOT, 'web');
const WEB = 'http://127.0.0.1:8642/web/';
const API = 'http://127.0.0.1:8642/server/api.php';

/* ────────── jsdom ────────── */
function loadJsdom() {
  const cands = [process.env.LYCEE_JSDOM, 'jsdom',
    path.join(process.env.TEMP || '/tmp', 'lycee_qa', 'node_modules', 'jsdom')];
  for (const c of cands) { if (!c) continue; try { return require(c); } catch (e) { /* next */ } }
  console.error('找不到 jsdom');
  process.exit(2);
}
const { JSDOM, VirtualConsole } = loadJsdom();

const INDEX = fs.readFileSync(path.join(WEBDIR, 'index.html'), 'utf8');
const SRC = {};
for (const f of ['app.js', 'zh.js', 'detail.js', 'rules.js']) SRC[f] = fs.readFileSync(path.join(WEBDIR, f), 'utf8');
let CARDS_TXT = null;

/* ────────── 结果收集 ────────── */
const R = [];
let SEC = '';
function section(n) { SEC = n; console.log('\n===== ' + n + ' ====='); }
function chk(id, scene, expect, actual, ok, ev) {
  R.push({ id, sec: SEC, scene, expect, actual, ok: !!ok, ev: ev || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${scene}\n     期望: ${expect}\n     实测: ${actual}${ev ? '\n     证据: ' + ev : ''}`);
}

/* ────────── 页面启动 ────────── */
async function boot(o) {
  o = o || {};
  const errors = [], dialogs = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented|Could not parse CSS/.test(e.message)) errors.push('jsdomError: ' + e.message); });
  vc.on('error', (...a) => errors.push('console.error: ' + a.map(String).join(' ')));
  vc.on('warn', () => { }); vc.on('log', () => { }); vc.on('info', () => { });
  const nodeFetch = global.fetch;
  const dom = new JSDOM(INDEX, {
    url: WEB + 'index.html', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.alert = m => { dialogs.push(['alert', String(m)]); };
      w.prompt = (q, d) => { dialogs.push(['prompt', String(q)]); return o.promptValue !== undefined ? o.promptValue : (d || ''); };
      w.confirm = q => { dialogs.push(['confirm', String(q)]); return o.confirmValue !== undefined ? o.confirmValue : true; };
      w.ResizeObserver = class { observe() { } unobserve() { } disconnect() { } };
      if (o.decks) w.localStorage.setItem('lycee_mix_decks', JSON.stringify(o.decks));
      w.fetch = async (url, init) => {
        const u = new URL(String(url), WEB).toString();
        if (/cards\.json$/.test(u)) {
          if (!CARDS_TXT) CARDS_TXT = fs.readFileSync(path.join(WEBDIR, 'cards.json'), 'utf8');
          return { ok: true, status: 200, json: async () => JSON.parse(CARDS_TXT), text: async () => CARDS_TXT };
        }
        if (/cards\.zh\.json$/.test(u)) return { ok: false, status: 404, json: async () => null, text: async () => '' };
        const r = await nodeFetch(u, init ? { method: init.method, headers: init.headers, body: init.body } : undefined);
        return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
      };
    },
  });
  const w = dom.window;
  const inject = src => { const s = w.document.createElement('script'); s.textContent = src; w.document.body.appendChild(s); };
  inject(SRC['zh.js']); inject(SRC['detail.js']); inject(SRC['rules.js']); inject(SRC['app.js']);
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    try { if (w.LyceeApp && Object.keys(w.LyceeApp.getCards()).length > 9000) break; } catch (e) { }
    await sleep(30);
  }
  await sleep(80);
  return { dom, w, errors, dialogs };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ────────── 真实事件工具 ────────── */
function click(w, sel) {
  const el = w.document.querySelector(sel);
  if (!el) return { found: false };
  el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, view: w }));
  return { found: true, el };
}
function typeIn(w, sel, val) {
  const el = w.document.querySelector(sel);
  if (!el) return false;
  el.value = val;
  el.dispatchEvent(new w.Event('input', { bubbles: true }));
  el.dispatchEvent(new w.Event('change', { bubbles: true }));
  return true;
}
function pick(w, sel, val) {
  const el = w.document.querySelector(sel);
  if (!el) return false;
  el.value = val;
  // 真实浏览器里 <select> 用户选择会先 input 再 change，两个都发，避免误判
  el.dispatchEvent(new w.Event('input', { bubbles: true }));
  el.dispatchEvent(new w.Event('change', { bubbles: true }));
  return true;
}
const txt = (w, sel) => (w.document.querySelector(sel) || {}).textContent || '';
const nOf = (w, sel) => w.document.querySelectorAll(sel).length;
const lsDecks = w => JSON.parse(w.localStorage.getItem('lycee_mix_decks') || '{}');

/* 点击反应探测：DOM 内容变化 / localStorage 变化 / 弹窗 / toast / 报错
 * 注意：必须比较「内容」而非 innerHTML 长度（长度可能恰好相同，例如房间号 4 字符换 4 字符）；
 *      等待需 ≥900ms，覆盖 700ms 轮询周期，否则异步 op 的界面回执会被误判为「没反应」。 */
const bodySig = w => w.document.body.innerHTML;
async function react(w, sel, errors, dialogs, waitMs) {
  const el = w.document.querySelector(sel);
  if (!el) return { found: false };
  const b1 = bodySig(w), l1 = w.localStorage.getItem('lycee_mix_decks') || '';
  const d1 = dialogs.length, e1 = errors.length;
  el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, view: w }));
  await sleep(waitMs || 950);
  const b2 = bodySig(w), l2 = w.localStorage.getItem('lycee_mix_decks') || '';
  return {
    found: true,
    dom: b1 !== b2, ls: l1 !== l2, dlg: dialogs.length > d1, err: errors.length > e1,
    dlgNew: dialogs.slice(d1).map(x => x[0] + ':' + String(x[1]).slice(0, 40)),
  };
}
/* 通用：按钮点击后是否「有回执」（DOM/存储/弹窗/toast 任一变化） */
async function hasFeedback(w, btn, ctx, waitMs) {
  const b1 = bodySig(w), l1 = w.localStorage.getItem('lycee_mix_decks') || '';
  const d1 = ctx.dialogs.length, e1 = ctx.errors.length;
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, view: w }));
  await sleep(waitMs || 1500);
  return {
    ok: bodySig(w) !== b1 || w.localStorage.getItem('lycee_mix_decks') !== l1
      || ctx.dialogs.length > d1 || ctx.errors.length > e1,
    dlg: ctx.dialogs.slice(d1).map(x => x[0] + ':' + String(x[1]).slice(0, 30)),
  };
}
const btnLabel = b => (b.id || '#') + '(' + (b.textContent || '').trim().slice(0, 8) + ')';

/* ══════════════════ 主流程 ══════════════════ */
(async function main() {
  console.log('UI 集成测试 — 目标 ' + WEB);
  const roomsCreated = {};   // 本轮自建房间号 → 收尾统一清理（server/rooms 不留垃圾）

  /* ─────── A. 冷启动 ─────── */
  section('A · 冷启动与卡库');
  const a = await boot({});
  chk('A-01', '页面加载无 JS 报错', 'errors 为空', a.errors.length ? a.errors.slice(0, 3).join(' | ') : '无', a.errors.length === 0);
  chk('A-02', '卡库加载', '>9000 张', Object.keys(a.w.LyceeApp.getCards()).length + ' 张', Object.keys(a.w.LyceeApp.getCards()).length > 9000);
  chk('A-03', '大厅默认渲染出卡列表', '#cardList 有行', nOf(a.w, '#cardList .crow') + ' 行', nOf(a.w, '#cardList .crow') > 0);
  chk('A-04', '卡组下拉初始状态', '（无卡组）占位', txt(a.w, '#deckSel').trim(), /无卡组/.test(txt(a.w, '#deckSel')));

  /* ─────── B. 构筑器点击流 ─────── */
  section('B · 构筑器：搜索 → 加卡');
  typeIn(a.w, '#q', 'CH-0001');
  await sleep(150);
  const rows1 = nOf(a.w, '#cardList .crow');
  chk('B-01', '搜索 CH-0001 出结果', '>0 行', rows1 + ' 行', rows1 > 0);
  const firstRow = a.w.document.querySelector('#cardList .crow');
  firstRow && firstRow.dispatchEvent(new a.w.MouseEvent('click', { bubbles: true, view: a.w }));
  await sleep(60);
  chk('B-02', '点击卡行加入卡组', '#deckList 1 个 tile', nOf(a.w, '#deckList .dtile') + ' 个', nOf(a.w, '#deckList .dtile') === 1);
  firstRow && firstRow.dispatchEvent(new a.w.MouseEvent('click', { bubbles: true, view: a.w }));
  firstRow && firstRow.dispatchEvent(new a.w.MouseEvent('click', { bubbles: true, view: a.w }));
  await sleep(60);
  chk('B-03', '连点 3 次同卡', 'deck 3 张（1 个 tile，角标 3）', nOf(a.w, '#deckList .dtile') + ' tile / ' + txt(a.w, '#stats').slice(0, 60), nOf(a.w, '#deckList .dtile') === 1);
  chk('B-04', '统计区显示总数', '含 3', txt(a.w, '#stats'), /3/.test(txt(a.w, '#stats')));

  /* ─────── C. 卡组保存（Master 反馈重点） ─────── */
  section('C · 卡组保存（重点）');
  typeIn(a.w, '#deckName', '集成测试卡组');
  await sleep(40);
  const c1 = await react(a.w, '#btnDeckSave', a.errors, a.dialogs);
  const savedDecks = lsDecks(a.w);
  chk('C-01', '保存按钮存在且可点击', '按钮在 DOM 中', c1.found ? '存在' : '缺失', c1.found);
  chk('C-02', '点击保存写入 localStorage', '键「集成测试卡组」+ 3 张', JSON.stringify(Object.keys(savedDecks)) + ' / ' + (savedDecks['集成测试卡组'] ? savedDecks['集成测试卡组'].cards.length : -1) + ' 张',
    !!savedDecks['集成测试卡组'] && savedDecks['集成测试卡组'].cards.length === 3);
  chk('C-03', '保存后下拉选中该卡组', '#deckSel = 集成测试卡组', a.w.document.querySelector('#deckSel').value, a.w.document.querySelector('#deckSel').value === '集成测试卡组');
  chk('C-04', '对局内构筑器下拉同步', '#deckSel2 同步', a.w.document.querySelector('#deckSel2').value + ' / 选项 ' + nOf(a.w, '#deckSel2 option'), a.w.document.querySelector('#deckSel2').value === '集成测试卡组');
  chk('C-05', '保存后有可见反馈（提示/toast）', '有 alert/toast/DOM 提示', '弹窗=' + JSON.stringify(c1.dlgNew) + ' DOM变化=' + c1.dom, c1.dlg || c1.dom);
  // 留空保存 = 覆盖当前选中卡组（而非新建默认名），这是 saveCur 的真实语义
  typeIn(a.w, '#deckName', '');
  await sleep(30);
  const c2 = await react(a.w, '#btnDeckSave', a.errors, a.dialogs);
  chk('C-06', '留空名称保存 = 覆盖当前选中卡组（不新建）', '仍只有「集成测试卡组」一个键', JSON.stringify(Object.keys(lsDecks(a.w))),
    Object.keys(lsDecks(a.w)).length === 1 && !!lsDecks(a.w)['集成测试卡组']);
  chk('C-07', '保存回执（toast / DOM 提示）', '点击后出现可见提示', JSON.stringify(c2.dlgNew) + ' DOM变化=' + c2.dom, c2.dlg || c2.dom);
  // 真正「无选中卡组 + 空名」才回退默认名
  const c3b = await boot({});
  const c3r = await react(c3b.w, '#btnDeckSave', c3b.errors, c3b.dialogs);
  chk('C-08', '无选中卡组时空名保存回退「我的卡组」', '键含 我的卡组', JSON.stringify(Object.keys(lsDecks(c3b.w))), !!lsDecks(c3b.w)['我的卡组']);
  chk('C-09', '该次保存同样有回执', '有 toast', JSON.stringify(c3r.dlgNew) + ' DOM变化=' + c3r.dom, c3r.dlg || c3r.dom);

  /* ─────── D. 刷新持久化 ─────── */
  section('D · 刷新后卡组仍在（真实持久化）');
  const d = await boot({ decks: { '集成测试卡组': { name: '集成测试卡组', cards: ['CH-0001', 'CH-0001', 'CH-0001'] } } });
  chk('D-01', '重启后下拉含已存卡组', '选项含 集成测试卡组', txt(d.w, '#deckSel'), /集成测试卡组/.test(txt(d.w, '#deckSel')));
  pick(d.w, '#deckSel', '集成测试卡组');
  await sleep(120);
  chk('D-02', '选择卡组后卡组区恢复 3 张', 'deck 3 张', txt(d.w, '#stats').slice(0, 60), /3/.test(txt(d.w, '#stats')));
  chk('D-03', '卡组区渲染 tile', '>0 tile', nOf(d.w, '#deckList .dtile') + ' 个', nOf(d.w, '#deckList .dtile') > 0);
  chk('D-04', '重启无 JS 报错', 'errors 空', d.errors.length ? d.errors.slice(0, 2).join(' | ') : '无', d.errors.length === 0);

  /* ─────── E. 导入 / 导出 ─────── */
  section('E · 导入 / 导出（点击流）');
  click(d.w, '#btnExport');
  await sleep(150);
  const modalOpen = !d.w.document.querySelector('#modal').hasAttribute('hidden');
  const expTxt = (d.w.document.querySelector('#modal textarea') || {}).value || '';
  chk('E-01', '点导出弹出模态', '#modal 可见', String(modalOpen), modalOpen);
  chk('E-02', '导出文本含卡号与数量', 'CH-0001x3', expTxt.replace(/\n/g, ' / '), /CH-0001x3/.test(expTxt));
  const expClose = d.w.document.querySelector('#expClose');
  expClose && expClose.dispatchEvent(new d.w.MouseEvent('click', { bubbles: true, view: d.w }));
  await sleep(80);
  chk('E-03', '导出模态可关闭', '#modal 隐藏', String(d.w.document.querySelector('#modal').hasAttribute('hidden')), d.w.document.querySelector('#modal').hasAttribute('hidden'));

  click(d.w, '#btnImport');
  await sleep(150);
  const ta = d.w.document.querySelector('#impTxt');
  chk('E-04', '点导入弹出输入框', '#impTxt 存在', ta ? '存在' : '缺失', !!ta);
  if (ta) {
    ta.value = 'CH-0001x2, EV-0001x1, ZZ-9999x1';
    const impDo = d.w.document.querySelector('#impDo');
    impDo && impDo.dispatchEvent(new d.w.MouseEvent('click', { bubbles: true, view: d.w }));
    await sleep(120);
    const msg = txt(d.w, '#impMsg');
    chk('E-05', '导入 2 张合法 + 1 张非法', '提示含「已导入 3 张」并列无效行', msg.slice(0, 120), /已导入\s*3\s*张/.test(msg));
    chk('E-06', '导入后 deck 生效', 'stats 含 3', txt(d.w, '#stats').slice(0, 60), /3/.test(txt(d.w, '#stats')));
    chk('E-07', '非法行有警告', '提示含 ZZ-9999', msg.slice(0, 160), /ZZ-9999/.test(msg));
    const impClose = d.w.document.querySelector('#impClose');
    impClose && impClose.dispatchEvent(new d.w.MouseEvent('click', { bubbles: true, view: d.w }));
  }

  /* ─────── F. 新建 / 删除卡组 ─────── */
  section('F · 新建与删除卡组');
  const f = await boot({ decks: { '旧卡组': { name: '旧卡组', cards: ['CH-0001'] } }, promptValue: '新卡组A', confirmValue: true });
  click(f.w, '#btnDeckNew');
  await sleep(150);
  chk('F-01', '新建卡组', 'localStorage 含「新卡组A」且为空', JSON.stringify(Object.keys(lsDecks(f.w))), !!lsDecks(f.w)['新卡组A'] && lsDecks(f.w)['新卡组A'].cards.length === 0);
  chk('F-02', '新建后下拉选中新卡组', '#deckSel = 新卡组A', f.w.document.querySelector('#deckSel').value, f.w.document.querySelector('#deckSel').value === '新卡组A');
  chk('F-03', '新建后卡组区清空', 'stats 含 0', txt(f.w, '#stats').slice(0, 60), /0/.test(txt(f.w, '#stats')));
  pick(f.w, '#deckSel', '旧卡组');
  await sleep(120);
  chk('F-04', '切回旧卡组', '1 张', txt(f.w, '#stats').slice(0, 60), /1/.test(txt(f.w, '#stats')));
  click(f.w, '#btnDeckDel');
  await sleep(150);
  chk('F-05', '删除当前卡组', '「旧卡组」从 storage 消失', JSON.stringify(Object.keys(lsDecks(f.w))), !lsDecks(f.w)['旧卡组']);

  /* ─────── G. 分页 / 过滤 ─────── */
  section('G · 搜索过滤与分页');
  const g = await boot({});
  typeIn(g.w, '#q', '');
  await sleep(200);
  const info0 = txt(g.w, '#pgInfo');
  click(g.w, '#pgNext'); await sleep(150);
  const info1 = txt(g.w, '#pgInfo');
  chk('G-01', '翻页生效', '页码变化', info0 + ' → ' + info1, info0 !== info1 && /页 2\//.test(info1));
  click(g.w, '#pgPrev'); await sleep(150);
  chk('G-02', '上一页回到第 1 页', '页 1/', txt(g.w, '#pgInfo'), /页 1\//.test(txt(g.w, '#pgInfo')));
  pick(g.w, '#fType', 'EV'); await sleep(250);
  chk('G-03', '类型过滤 EV', '结果数减少且 pgInfo 变化', txt(g.w, '#pgInfo'), /组/.test(txt(g.w, '#pgInfo')));
  typeIn(g.w, '#q', 'cost:月'); await sleep(250);
  chk('G-04', '高级语法 cost:月（日文）', '有结果', txt(g.w, '#pgInfo'), /组/.test(txt(g.w, '#pgInfo')) && !/^\s*0 组/.test(txt(g.w, '#pgInfo')));
  const gRows = nOf(g.w, '#cardList .crow');
  chk('G-05', 'cost:月 结果非空', '>0 行', gRows + ' 行', gRows > 0);

  /* ─────── H. 联机：创建 / 加入 / 上场 ─────── */
  section('H · 联机全流程（双端真实 HTTP）');
  const h1 = await boot({ decks: { '测试套牌': { name: '测试套牌', cards: ['CH-0001', 'CH-0001', 'CH-0002', 'CH-0002', 'EV-0001'] } } });
  typeIn(h1.w, '#myName', '玩家一');
  typeIn(h1.w, '#roomName', '集成测试房');
  typeIn(h1.w, '#roomPass', 'pw123');
  click(h1.w, '#btnCreate'); await sleep(80);
  chk('H-01', '点「创建房间」展开创建框', '#createBox 可见', String(!h1.w.document.querySelector('#createBox').hasAttribute('hidden')), !h1.w.document.querySelector('#createBox').hasAttribute('hidden'));
  click(h1.w, '#btnDoCreate'); await sleep(600);
  const inTable1 = !h1.w.document.querySelector('#tableScreen').hasAttribute('hidden');
  const roomLabel = txt(h1.w, '#roomLabel');
  chk('H-02', '创建后进入桌面', '#tableScreen 可见 + 房间号', inTable1 + ' / ' + roomLabel, inTable1 && /\w{4}/.test(roomLabel));
  const rid = (roomLabel.match(/([A-Z0-9]{4})\s*$/) || [])[1] || roomLabel.replace(/\D/g, '').slice(-4);
  roomsCreated[rid] = true;   // 记下本轮自建房，收尾统一清理（避免 server/rooms 累积垃圾）
  chk('H-03', '座位为 1P', '座位标签含 1P', txt(h1.w, '#seatLabel'), /1P/.test(txt(h1.w, '#seatLabel')));
  // 房间密码是否真的生效
  const listJ = await (await fetch(API + '?act=list')).json();
  const roomMeta = (listJ.rooms || []).find(r => r.id === rid) || (listJ.rooms || [])[0];
  chk('H-04', '创建时填写的 #roomPass 生效', '房间 hasPass=true（用户在建房框里填了 pw123）', JSON.stringify(roomMeta), !!roomMeta && roomMeta.hasPass === true);

  const h2 = await boot({ decks: { '测试套牌': { name: '测试套牌', cards: ['CH-0001', 'CH-0003', 'CH-0003', 'CH-0003', 'EV-0001'] } } });
  typeIn(h2.w, '#myName', '玩家二');
  typeIn(h2.w, '#joinRoom', rid);
  typeIn(h2.w, '#joinPass', roomMeta && roomMeta.hasPass ? 'pw123' : '');
  click(h2.w, '#btnJoin'); await sleep(600);
  chk('H-05', '第二端加入房间', '#tableScreen 可见 + 2P', (!h2.w.document.querySelector('#tableScreen').hasAttribute('hidden')) + ' / ' + txt(h2.w, '#seatLabel'),
    !h2.w.document.querySelector('#tableScreen').hasAttribute('hidden') && /2P/.test(txt(h2.w, '#seatLabel')));
  const RPASS = 'pw123';   // 房间带密码，取 state / 校验一律带上（H-04 已验证密码生效）
  const stateOf = async (tok) => (await fetch(`${API}?act=state&room=${rid}&pass=${RPASS}&token=${tok}`)).json();
  chk('H-06', '加入过程无报错弹窗', '无 alert', JSON.stringify(h2.dialogs.filter(x => x[0] === 'alert')), h2.dialogs.filter(x => x[0] === 'alert').length === 0);

  // 装入卡组并上场
  click(h1.w, '#btnCreator'); await sleep(150);
  chk('H-07', '点「构筑/换卡组」打开 overlay', '#creatorOverlay 可见', String(!h1.w.document.querySelector('#creatorOverlay').hasAttribute('hidden')), !h1.w.document.querySelector('#creatorOverlay').hasAttribute('hidden'));
  pick(h1.w, '#deckSel2', '测试套牌'); await sleep(200);
  const h1DeckLen = (lsDecks(h1.w)['测试套牌'] || {}).cards.length;
  click(h1.w, '#btnLoadDeck'); await sleep(700);
  const st1 = await stateOf(h1.w.LyceeApp.getMe().token);
  const deckCount1 = st1 && st1.zones ? st1.zones['1'].deck.length : -1;
  chk('H-08', '装入卡组后服务端卡组张数正确', h1DeckLen + ' 张', deckCount1 + ' 张', deckCount1 === h1DeckLen);
  chk('H-09', '装入后 overlay 自动关闭', '#creatorOverlay 隐藏', String(h1.w.document.querySelector('#creatorOverlay').hasAttribute('hidden')), h1.w.document.querySelector('#creatorOverlay').hasAttribute('hidden'));

  // 抽牌 + 撤销（顶栏按钮）
  await h1.w.LyceeApp.op({ op: 'draw', n: 2 });
  await sleep(300);
  const st2 = await stateOf(h1.w.LyceeApp.getMe().token);
  chk('H-10', '抽 2 张后手牌 2 张', '2 张', ((st2.zones || {})['1'] || {}).hand ? st2.zones['1'].hand.length : -1, st2.zones && st2.zones['1'].hand.length === 2);

  /* ─────── I. 顶栏按钮（动态追加）─────── */
  section('I · 对局顶栏按钮可用性');
  const topBtns = [...h1.w.document.querySelectorAll('#topbar button')].map(b => b.textContent.trim());
  chk('I-01', '顶栏含掷骰/硬币/撤销/手牌排列', '4 个动态按钮在', JSON.stringify(topBtns), topBtns.some(t => /掷骰/.test(t)) && topBtns.some(t => /硬币/.test(t)) && topBtns.some(t => /撤销/.test(t)) && topBtns.some(t => /手牌/.test(t)));
  const diceBtn = [...h1.w.document.querySelectorAll('#topbar button')].find(b => /掷骰/.test(b.textContent));
  h1.w.prompt = () => '6';
  diceBtn && diceBtn.dispatchEvent(new h1.w.MouseEvent('click', { bubbles: true, view: h1.w }));
  await sleep(500);
  const st3 = await stateOf(h1.w.LyceeApp.getMe().token);
  chk('I-02', '点掷骰写入日志', 'log 含骰', ((st3.log || []).slice(-2).map(l => l.m) || []).join(' | '), (st3.log || []).slice(-2).some(l => /骰/.test(l.m || '')));
  const coinBtn = [...h1.w.document.querySelectorAll('#topbar button')].find(b => /硬币/.test(b.textContent));
  coinBtn && coinBtn.dispatchEvent(new h1.w.MouseEvent('click', { bubbles: true, view: h1.w }));
  await sleep(500);
  const st4 = await stateOf(h1.w.LyceeApp.getMe().token);
  chk('I-03', '点硬币写入日志', 'log 含硬币', ((st4.log || []).slice(-2).map(l => l.m) || []).join(' | '), (st4.log || []).slice(-2).some(l => /硬币|コイン|表|裏/.test(l.m || '')));
  const undoBtn = [...h1.w.document.querySelectorAll('#topbar button')].find(b => /撤销/.test(b.textContent));
  const beforeUndo = (st4.log || []).length;
  undoBtn && undoBtn.dispatchEvent(new h1.w.MouseEvent('click', { bubbles: true, view: h1.w }));
  await sleep(600);
  const st5 = await stateOf(h1.w.LyceeApp.getMe().token);
  chk('I-04', '点撤销生效', 'log 长度减少或出现撤销记录', beforeUndo + ' → ' + (st5.log || []).length + ' | ' + ((st5.log || []).slice(-1)[0] || {}).m, (st5.log || []).length !== beforeUndo || /撤销/.test(((st5.log || []).slice(-1)[0] || {}).m || ''));
  const arrBtn = [...h1.w.document.querySelectorAll('#topbar button')].find(b => /手牌/.test(b.textContent));
  const arrBefore = arrBtn ? arrBtn.textContent : '';
  arrBtn && arrBtn.dispatchEvent(new h1.w.MouseEvent('click', { bubbles: true, view: h1.w }));
  await sleep(200);
  chk('I-05', '手牌排列切换', '按钮文案变化', arrBefore + ' → ' + (arrBtn ? arrBtn.textContent : ''), arrBtn && arrBtn.textContent !== arrBefore);

  /* ─────── J. 死按钮扫描（场景化：先摆好前置状态再点） ─────── */
  section('J · 死按钮扫描（点了完全没反应的按钮）');
  // 桌面态：先打开猜拳面板 / peek 面板 / 翻到第 2 页，让惰性按钮处于「有意义」的状态
  // 前置：让「打开类」按钮面对已关闭面板、「关闭类」按钮面对已打开面板，
  // 否则点击只是把状态设成它已经是的值，天然无可观测变化（属测试设置问题，非产品缺陷）
  h1.w.document.querySelector('#jankenPanel').hidden = true;    // 猜拳按钮负责打开
  h1.w.document.querySelector('#peekPanel').hidden = false;     // peekClose 负责关闭
  click(h1.w, '#pgNext'); click(h1.w, '#pgNext2'); await sleep(200);
  const dead = [];
  const skipTable = ['btnDeckDel', 'btnRestart', 'btnDoCreate', 'btnLobby'];   // 删数据/重开/离开桌面的破坏性按钮跳过
  for (const b of [...h1.w.document.querySelectorAll('button')]) {
    if (skipTable.includes(b.id)) continue;
    const r = await hasFeedback(h1.w, b, h1, 1500);
    if (!r.ok) dead.push(btnLabel(b));
  }
  chk('J-01', '桌面态所有按钮点击均有回执', '无死按钮', dead.length ? '死按钮: ' + dead.join(', ') : `全部有反应（共 ${h1.w.document.querySelectorAll('button').length} 个）`, dead.length === 0);

  // 大厅态：先提供房间号/卡组名，让建房、加入、保存处于可成功状态
  const dead2 = [];
  const lb = await boot({ decks: { '扫描卡组': { name: '扫描卡组', cards: ['CH-0001'] } } });
  typeIn(lb.w, '#myName', '扫描者'); typeIn(lb.w, '#roomName', '扫描房'); typeIn(lb.w, '#roomPass', 'pw');
  typeIn(lb.w, '#joinRoom', rid); typeIn(lb.w, '#joinPass', roomMeta && roomMeta.hasPass ? 'pw123' : '');
  click(lb.w, '#pgNext'); await sleep(200);   // 让 pgPrev 处于可回退状态
  const skipLobby = ['btnDeckDel'];
  for (const b of [...lb.w.document.querySelectorAll('#lobby button')]) {
    if (skipLobby.includes(b.id)) continue;
    if (b.id === 'btnDoCreate' || b.id === 'btnJoin') continue;   // 会真的建房/进桌，单独在 H 段验证
    const r = await hasFeedback(lb.w, b, lb, 1500);
    if (!r.ok) dead2.push(btnLabel(b));
  }
  chk('J-02', '大厅态所有按钮点击均有回执', '无死按钮', dead2.length ? '死按钮: ' + dead2.join(', ') : `全部有反应（共 ${lb.w.document.querySelectorAll('#lobby button').length} 个）`, dead2.length === 0);

  /* ─────── K. 观战者限制 ─────── */
  section('K · 观战者只读');
  const k3 = await boot({ decks: { '测试套牌': { name: '测试套牌', cards: ['CH-0001'] } } });
  typeIn(k3.w, '#myName', '观众');
  typeIn(k3.w, '#joinRoom', rid);
  typeIn(k3.w, '#joinPass', roomMeta && roomMeta.hasPass ? 'pw123' : '');
  click(k3.w, '#btnJoin'); await sleep(600);
  chk('K-01', '第三人进入为观战', '座位标签含 观战', txt(k3.w, '#seatLabel'), /观战/.test(txt(k3.w, '#seatLabel')));
  click(k3.w, '#btnCreator'); await sleep(100);
  click(k3.w, '#btnLoadDeck'); await sleep(300);
  chk('K-02', '观战者装入卡组被拒', '弹出「观战者不能操作」', JSON.stringify(k3.dialogs.filter(x => x[0] === 'alert')), k3.dialogs.some(x => x[0] === 'alert' && /观战/.test(x[1])));
  const undoBtn3 = [...k3.w.document.querySelectorAll('#topbar button')].find(b => /撤销/.test(b.textContent));
  undoBtn3 && undoBtn3.dispatchEvent(new k3.w.MouseEvent('click', { bubbles: true, view: k3.w }));
  await sleep(300);
  chk('K-03', '观战者撤销被拒', '弹出提示', JSON.stringify(k3.dialogs.filter(x => x[0] === 'alert').slice(-2)), k3.dialogs.filter(x => x[0] === 'alert').length >= 2);

  /* ─────── L. 汇总 ─────── */
  const pass = R.filter(r => r.ok), fail = R.filter(r => !r.ok);
  console.log('\n══════════ 汇总 ══════════');
  console.log(`总计 ${R.length} 条：PASS ${pass.length} / FAIL ${fail.length}`);
  if (fail.length) {
    console.log('\n失败清单：');
    for (const f2 of fail) console.log(`  ✗ ${f2.id} ${f2.scene}\n     期望: ${f2.expect}\n     实测: ${f2.actual}`);
  }
  const out = path.join(ROOT, 'tools', 'ui_flow_report.json');
  fs.writeFileSync(out, JSON.stringify({ ts: new Date().toISOString(), total: R.length, pass: pass.length, fail: fail.length, items: R }, null, 2), 'utf8');
  console.log('\n报告: ' + out);

  /* ─────── 清理本轮测试房间（避免 server/rooms 累积垃圾）─────── */
  try {
    const rdir = path.join(ROOT, 'server', 'rooms');
    const mine = new Set(Object.keys(roomsCreated || {}));
    let n = 0;
    for (const f of fs.readdirSync(rdir)) {
      if (!f.endsWith('.json')) continue;
      const rid = f.replace(/\.json$/, '');
      if (!mine.has(rid)) continue;
      try { fs.unlinkSync(path.join(rdir, f)); n++; } catch (e) { /* 已被服务端归档等，忽略 */ }
    }
    if (n) console.log(`清理本轮测试房间 ${n} 个：${[...mine].join(',')}`);
  } catch (e) { console.log('清理测试房间跳过：' + e.message); }

  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error('EXCEPTION', e); process.exit(3); });
