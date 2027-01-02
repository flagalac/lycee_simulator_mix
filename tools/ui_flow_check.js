#!/usr/bin/env node
/**
 * tools/ui_flow_check.js — 点击级 UI 集成测试（Master 反馈「很多功能点不了」专项）
 *
 * 与 e2e_check.js 的分工：
 *   e2e_check.js  = 协议/服务端/信息隐藏（直接驱动 api.php + 少量内部变量）
 *   本脚本        = 真实用户操作路径（dispatch 真实事件点按钮、填表单、读 localStorage）
 *
 * 运行：确保 php -S 127.0.0.1:8642 server/router.php 已启动（不可用 -t .，会暴露整个仓库）
 *   node tools/ui_flow_check.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.env.LYCEE_ROOT || path.resolve(__dirname, '..');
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
const STYLE = fs.readFileSync(path.join(WEBDIR, 'style.css'), 'utf8');
const SRC = {};
for (const f of ['app.js', 'zh.js', 'detail.js', 'rules.js', 'gallery.js', 'extras.js', 'auth.js', 'decklib.js', 'decl.js']) SRC[f] = fs.readFileSync(path.join(WEBDIR, f), 'utf8');
let CARDS_TXT = null;

/* ────────── 规则引擎四脚本（docs/19 §3.0）──────────
 * 本文件用 HTML 字符串 + 手动 inject 构造页面：JSDOM 只解析 HTML，**不会**去执行 index.html 里
 * 那些 <script src="engine/*.js">（外链脚本在 runScripts:'dangerously' 下也需 resources 才加载）。
 * 所以引擎默认不在 window 上，测接线时必须显式注入 —— 不然测到的是「降级路径」，属假绿。
 * 注入顺序照抄 index.html：geom → effects → snapshot → validate（后两者加载时抓 geom 引用）。 */
const ENGINE_FILES = ['geom.js', 'effects.js', 'snapshot.js', 'validate.js'];
const ENGINE_SRC = {};
for (const f of ENGINE_FILES) ENGINE_SRC[f] = fs.readFileSync(path.join(WEBDIR, 'engine', f), 'utf8');
function injectEngine(w) {
  for (const f of ENGINE_FILES) {
    const s = w.document.createElement('script');
    s.textContent = ENGINE_SRC[f];
    w.document.body.appendChild(s);
  }
}

/* ────────── 结果收集 ────────── */
const R = [];
let SEC = '';
/* P0-b（docs/32 §2.4）专用替身卡：服务端现在会对「手牌角色 → 自己场地格」判登场制限点阵。
 * 本文件里原本大量用 CH-0003（wRw/RwR）把角色摆到 **G** 格，而 G 对它是白点 —— 服务端会正当拒绝，
 * 表现为「卡没上场 / chain 起不来」，一批断言会以看似无关的方式变红（U-E06 选中数 0、B-U01 chain=null…）。
 * CH-1649 = RRR/RRR（六格皆可登场）、cost 2（仍是有费用角色）、效果文本为空（rels 三类全 false，
 * 所以「不关心任何关系 → 旧行为三类全亮」这个被测前提一字不变）。放在模块作用域：
 * N 段（引擎）与 O 段（落点手势）的块级作用域互相看不见，提到这里两边都能用一份。 */
const RELCH = 'CH-1649';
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
        // docs/32 §2.5：站位限制点阵默认 stub 成**空表** → 前端「缺记录一律放行」。
        // 既有 156 条断言里大量把 CH-0003 拖到 G，而真实点阵 wRw/RwR 的 G 是白点，
        // 不 stub 会把它们全打红；C 段用 o.poslimit 注入点阵测拦截，'real' 才走真实接口。
        if (/[?&]act=poslimit(?:&|$)/.test(u)) {
          if (o.poslimit === 'real') {
            const rp = await nodeFetch(u);
            return { ok: rp.ok, status: rp.status, json: () => rp.json(), text: () => rp.text() };
          }
          const map = (o.poslimit && typeof o.poslimit === 'object') ? o.poslimit : {};
          const body = { ok: true, count: Object.keys(map).length, poslimit: map };
          return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
        }
        const r = await nodeFetch(u, init ? { method: init.method, headers: init.headers, body: init.body } : undefined);
        return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
      };
    },
  });
  const w = dom.window;
  // 方案 A 登录态门控：既有断言测的是「联机 / 构筑」工作区功能，统一注入已登录态；
  // 门控本身由 G 段以 boot({guest:true}) 在未登录的独立实例上专门验证。
  if (!o.guest) w.document.body.dataset.auth = 'in';
  const inject = src => { const s = w.document.createElement('script'); s.textContent = src; w.document.body.appendChild(s); };
  inject(SRC['zh.js']); inject(SRC['detail.js']);
  // docs/19 §4-1：引擎四脚本在真实 index.html 里排在 rules.js **之前**，生产路径就是「引擎在场」。
  // 所以默认注入（o.engine=false 可关，留给「只测降级路径」的用例）；
  // 渲染层已经按「self 不是高亮目标」减掉自己那一格（裁决 A），因此高亮集合与旧实现逐格等价 ——
  // 注入前后 L-U13 一组断言的观测面一致。
  if (o.engine !== false) injectEngine(w);
  inject(SRC['rules.js']);
  // extras.js 在真实 index.html 里是 classic script，排在 module(app.js) 之前执行。
  // 默认不注入（既有用例都是在「没有增强层」的前提下写的断言，贸然全量注入会改变它们的观测面），
  // 只有显式 o.extras 的用例才按真实顺序插在 app.js 之前。
  if (o.extras) inject(SRC['extras.js']);
  /* ⚠️ 注入顺序必须与真实 index.html 的**执行**顺序一致，不是与标签书写顺序一致。
     `index.html` 里 `app.js` 是 `<script type="module">` —— module 脚本**默认 defer**，
     所以它在所有 classic script（zh/detail/engine/rules/extras/gallery/decl/auth/decklib）**之后**才执行。
     旧版这里把 app.js 放在 gallery/decl 之前注入，等于在测一个**生产上不存在**的加载顺序：
     gallery.js / decl.js 先拿到 LyceeApp 再初始化，而生产里它们初始化时 LyceeApp 还不存在。
     每个模块目前都用 `window.LyceeApp && typeof ... === 'function'` 惰性守卫，所以两种顺序都能跑；
     但「能跑」不等于「测的是同一个东西」。改成真实顺序，闸门才对得上生产。 */
  inject(SRC['gallery.js']);
  inject(SRC['decl.js']);
  // docs/14 Phase 1：账号 + 卡组库两个新模块。默认不注入 —— 既有断言观测面是在「没有这两个模块」下写的。
  if (o.auth) { inject(SRC['auth.js']); inject(SRC['decklib.js']); }
  inject(SRC['app.js']);   // module → 最后执行（与 index.html 一致）
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    try { if (w.LyceeApp && Object.keys(w.LyceeApp.getCards()).length > 9000) break; } catch (e) { }
    await sleep(30);
  }
  await sleep(80);
  /* ⚠️ 统一给「move → field」注入 `testNoTurnLimit:1`（测试专用旁路，与 e2e 同一口径）。
     原因：2026-12-09 起服务端实现了**登場ターン制限**（规则 1428-1438：刚登场角色本回合
     不能攻击、不能付 [T]，到自回合开始解除）。本文件里大量用例是「摆一张角色上去，然后
     测 [T] 支付 / 战斗 / 右键菜单」，它们验的是那些功能，不是登场限制。
     不注入的话，这些用例会全部因为「角色刚登场」而红，把真正的断言埋掉。
     真实规则由 e2e 的 `JT-01~04` 专门钉住（那边显式传 testNoTurnLimit:0）。 */
  /* ⚠️ 同时给每条 op 注入 `testAllowAutoSandbox:1`（测试专用旁路，与 e2e 的 op() 同一口径）。
     原因：2027-01-02 A 线 P0 起 `autoModeOpDeny()` 统一拦截 auto 房里的沙盒 op（draw/move/pay…）。
     本文件里既有 AM 段等用例要在 auto 房里用 `LyceeApp.op` 直接造态（init/draw/move），
     不注入会被服务端正当拒绝 → 后续断言假红。真实守门由 e2e 的 `AS-01~AS-09`（rawOp 不注入）钉住；
     本文件需要真守门时也走 `apiPost('op', …)` 直连（不经这个包装）。 */
  try {
    if (w.LyceeApp && typeof w.LyceeApp.op === 'function') {
      const origOp = w.LyceeApp.op;
      w.LyceeApp.op = function (one) {
        let arg = one;
        if (one) {
          const patch = {};
          if (one.op === 'move' && one.zone === 'field' && one.testNoTurnLimit === undefined) patch.testNoTurnLimit = 1;
          if (one.testAllowAutoSandbox === undefined) patch.testAllowAutoSandbox = 1;
          if (Object.keys(patch).length) arg = Object.assign({}, one, patch);
        }
        return origOp.call(w.LyceeApp, arg);
      };
    }
  } catch (e) { }
  return { dom, w, errors, dialogs };
}

/* P2-4.3：app.js 已把原生 confirm/prompt 换成自定义 modal（#modalConfirmYes/#modalPromptInput）。
 * 测试原先靠 stub w.confirm/w.prompt 预设返回值；现在改为点击后调用本助手驱动新弹窗。
 * 只认这些专用 id，不碰业务弹窗（二选一 / 菜单），且等待 req 个宏任务让 Promise.then 跑完。 */
async function solveModalDialog(ctx, kind, value) {
  const d = ctx.w.document, modal = d.querySelector('#modal');
  if (!modal || modal.hasAttribute('hidden')) return false;
  if (kind === 'confirm') {
    const yes = d.querySelector('#modalConfirmYes');
    if (!yes) return false;
    yes.dispatchEvent(new ctx.w.MouseEvent('click', { bubbles: true, cancelable: true, view: ctx.w }));
  } else {
    const inp = d.querySelector('#modalPromptInput'), ok = d.querySelector('#modalPromptOk');
    if (!inp || !ok) return false;
    if (value !== undefined) {
      const setter = Object.getOwnPropertyDescriptor(ctx.w.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, String(value));
      inp.dispatchEvent(new ctx.w.Event('input', { bubbles: true }));
    }
    ok.dispatchEvent(new ctx.w.MouseEvent('click', { bubbles: true, cancelable: true, view: ctx.w }));
  }
  await sleep(60);   // 让 resolve().then(handler) 跑完
  return true;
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

/* ──────── 桌面拖拽工具（格位改造专项）────────
 * jsdom 没有布局：#table 的 getBoundingClientRect 全 0，toTable() 里 scale=r.width/TW=0 会算出 Infinity，
 * 坐标失真到无法做落点判定。这里把 #table 的 rect 打桩成 1600×900 逻辑尺寸（scale=1，视口坐标=桌面坐标），
 * 并补上 jsdom 未实现的 setPointerCapture，才能真实跑完 pointerdown→move→up 的落点分流。 */
function stubTableRect(w) {
  const t = w.document.querySelector('#table');
  if (t) t.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 900, right: 1600, bottom: 900, x: 0, y: 0 });
  if (!w.Element.prototype.setPointerCapture) w.Element.prototype.setPointerCapture = function () { };
  if (!w.Element.prototype.releasePointerCapture) w.Element.prototype.releasePointerCapture = function () { };
}
async function dragCardTo(w, el, x, y) {
  const mk = (type, cx, cy) => new w.MouseEvent(type, { bubbles: true, cancelable: true, view: w, button: 0, clientX: cx, clientY: cy });
  el.dispatchEvent(mk('pointerdown', 60, 700));   // 起点任意，只需与落点距离 >6px 越过拖拽阈值
  await sleep(15);
  el.dispatchEvent(mk('pointermove', x, y));
  await sleep(15);
  el.dispatchEvent(mk('pointerup', x, y));        // 落点判定只看 pointerup 的坐标
  await sleep(150);
}
// 抓取真实发往服务端的 op 报文体（抓 wire 而非包装 op()，避免测到的是桩不是真路径）
function tapOps(w) {
  const sent = [];
  const orig = w.fetch;
  w.fetch = async (url, init) => {
    try {
      if (init && typeof init.body === 'string' && /api\.php/.test(String(url))) {
        const b = JSON.parse(init.body);
        if (b && Array.isArray(b.ops)) sent.push(...b.ops);
      }
    } catch (e) { /* 非 JSON 报文忽略 */ }
    return orig(String(url), init);
  };
  return sent;
}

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
  chk('A-04b', '默认视图 = 极简门户首页（联机/构筑工作区由视图门控收起）', 'data-view=home + 三视图容器齐备',
    `view=${a.w.document.body.dataset.view} ｜ view-home=${!!a.w.document.querySelector('#view-home')} ｜ view-play=${!!a.w.document.querySelector('#view-play')} ｜ view-deck=${!!a.w.document.querySelector('#view-deck')}`,
    a.w.document.body.dataset.view === 'home'
    && !!a.w.document.querySelector('#view-home') && !!a.w.document.querySelector('#view-play') && !!a.w.document.querySelector('#view-deck'));
  {
    // 切到构筑器 → 面板互换；再切回 → 复原（验证 Tab 双向可用，而非单向死锁）
    click(a.w, '#tabBuilder'); await sleep(150);
    const toB = a.w.document.querySelector('#paneBuilder').hidden === false && a.w.document.querySelector('#paneOnline').hidden === true;
    const persisted = a.w.localStorage.getItem('lycee_lobby_tab');
    click(a.w, '#tabOnline'); await sleep(150);
    const backO = a.w.document.querySelector('#paneOnline').hidden === false && a.w.document.querySelector('#paneBuilder').hidden === true;
    chk('A-04c', '大厅 Tab 双向切换并持久化', '切构筑器生效→切回联机生效，localStorage 记录',
      `切构筑器=${toB}，存储=${persisted}，切回联机=${backO}`, toB && backO && persisted === 'builder');
  }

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
  await solveModalDialog(f, 'prompt', '新卡组A');   // P2-4.3：自定义 prompt 弹窗
  await sleep(150);
  chk('F-01', '新建卡组', 'localStorage 含「新卡组A」且为空', JSON.stringify(Object.keys(lsDecks(f.w))), !!lsDecks(f.w)['新卡组A'] && lsDecks(f.w)['新卡组A'].cards.length === 0);
  chk('F-02', '新建后下拉选中新卡组', '#deckSel = 新卡组A', f.w.document.querySelector('#deckSel').value, f.w.document.querySelector('#deckSel').value === '新卡组A');
  chk('F-03', '新建后卡组区清空', 'stats 含 0', txt(f.w, '#stats').slice(0, 60), /0/.test(txt(f.w, '#stats')));
  pick(f.w, '#deckSel', '旧卡组');
  await sleep(120);
  chk('F-04', '切回旧卡组', '1 张', txt(f.w, '#stats').slice(0, 60), /1/.test(txt(f.w, '#stats')));
  click(f.w, '#btnDeckDel');
  await solveModalDialog(f, 'confirm', true);      // P2-4.3：自定义 confirm 弹窗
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
  // 2026-12-10 Master：进房先选卡组、手动装入自己的 P 位；不允许替对手预装
  // （旧版对侧空着时会多出一个「装载到 2P」按钮，等于系统替对手选好卡组）
  chk('H-07b', '装载入口只有自己的座位（不提供替对手装载）', '无 #btnLoadDeck2；按钮文案指向 1P',
    `btn2=${nOf(h1.w, '#btnLoadDeck2')} / ${txt(h1.w, '#btnLoadDeck')}`,
    nOf(h1.w, '#btnLoadDeck2') === 0 && /1P/.test(txt(h1.w, '#btnLoadDeck')));
  pick(h1.w, '#deckSel2', '测试套牌'); await sleep(200);
  const h1DeckLen = (lsDecks(h1.w)['测试套牌'] || {}).cards.length;
  click(h1.w, '#btnLoadDeck'); await sleep(700);
  const st1 = await stateOf(h1.w.LyceeApp.getMe().token);
  const deckCount1 = st1 && st1.zones ? st1.zones['1'].deck.length : -1;
  // init 现在按规则抽起始手牌 7 张（不足全抽）→ 装入 N 张后「牌堆 + 手牌」应仍等于 N，
  // 只判 deck 会永远差 7 张（不是丢失，是移动到了手牌）。
  const sumCount1 = st1 && st1.zones ? st1.zones['1'].deck.length + st1.zones['1'].hand.length : -1;
  chk('H-08', '装入卡组后服务端卡牌总数正确（牌堆 + 起始手牌）', h1DeckLen + ' 张', `deck=${deckCount1} hand=${sumCount1 - deckCount1} 合计=${sumCount1}`, sumCount1 === h1DeckLen);
  chk('H-09', '装入后 overlay 自动关闭', '#creatorOverlay 隐藏', String(h1.w.document.querySelector('#creatorOverlay').hasAttribute('hidden')), h1.w.document.querySelector('#creatorOverlay').hasAttribute('hidden'));

  // 抽牌 + 撤销（顶栏按钮）
  await h1.w.LyceeApp.op({ op: 'draw', n: 2 });
  await sleep(300);
  const st2 = await stateOf(h1.w.LyceeApp.getMe().token);
  const handBefore10 = (st1.zones['1'].hand || []).length;
  // 起始手牌抽 7（不足全抽）后牌堆可能已空 —— 抽 2 张时按「牌堆实际剩余」计，不能写死 +2
  const deckBefore10 = (st1.zones['1'].deck || []).length;
  chk('H-10', '抽 2 张后手牌按牌堆余量增加', `起始 ${handBefore10} + min(2,牌堆${deckBefore10})`,
    ((st2.zones || {})['1'] || {}).hand ? st2.zones['1'].hand.length : -1,
    st2.zones && st2.zones['1'].hand.length === handBefore10 + Math.min(2, deckBefore10));

  /* マリガン（引き直し，规则 934-935）：开局一次性 —— 按钮出现 → 点击 → 消失。
     ⚠️ 本房的卡组只有 5 张且已全进手牌，换牌后还是同样的 5 张（只是顺序/实例不变），
        所以不能拿「手牌内容变了」当判据；能判的是「按钮在/不在」+ 服务端日志。
        这也正是 UI 该负责的部分：服务端语义已由 e2e MU-01~04 钉住。 */
  {
    await sleep(300);
    const mgBtn = h1.w.document.querySelector('#btnMulligan');
    const mgBefore = !!mgBtn;
    if (mgBtn) mgBtn.dispatchEvent(new h1.w.MouseEvent('click', { bubbles: true, view: h1.w }));
    await sleep(700);
    const mgAfter = !!h1.w.document.querySelector('#btnMulligan');
    const stMg = await stateOf(h1.w.LyceeApp.getMe().token);
    const logMg = (stMg.log || []).map(l => l.m || '').join('\n');
    chk('H-11', 'マリガン 按钮：开局且未动过牌时出现，点击后消失（每人 1 次）',
      '点击前存在；点击后不存在；服务端日志含「マリガン」',
      `点击前=${mgBefore}；点击后=${mgAfter}；日志含マリガン=${/マリガン/.test(logMg)}`,
      mgBefore && !mgAfter && /マリガン/.test(logMg),
      '按钮的显示条件必须与服务端 mulliganPrecheck() 完全一致，否则会出现'
      + '「按钮点得下去但被服务端拒绝」——玩家会以为是 bug');
  }

  /* ─────── I. 顶栏按钮（动态追加）─────── */
  section('I · 对局顶栏按钮可用性');
  const topBtns = [...h1.w.document.querySelectorAll('#topbar button')].map(b => b.textContent.trim());
  chk('I-01', '顶栏含掷骰/硬币/撤销/手牌排列', '4 个动态按钮在', JSON.stringify(topBtns), topBtns.some(t => /掷骰/.test(t)) && topBtns.some(t => /硬币/.test(t)) && topBtns.some(t => /撤销/.test(t)) && topBtns.some(t => /手牌/.test(t)));
  const diceBtn = [...h1.w.document.querySelectorAll('#topbar button')].find(b => /掷骰/.test(b.textContent));
  diceBtn && diceBtn.dispatchEvent(new h1.w.MouseEvent('click', { bubbles: true, view: h1.w }));
  await solveModalDialog(h1, 'prompt', '6');   // P2-4.3：自定义 prompt 弹窗（原 w.prompt stub 已失效）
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

  /* ─────── I2. v2.5 顶栏分层与遮罩穿透（docs/18 §7，L-U47~L-U53）───────
   * 复用 I 段的房间 handle（h1）：此时已进桌、顶栏动态按钮齐全，且 I-01~I-05 已把
   * 状态改到「手牌:重叠」—— L-U51 因此用 RegExp 而非全等匹配文案。
   * 不新建房间（避免 server/rooms 垃圾），也不重新 boot（重 boot 会丢 H 段的真实服务端状态）。 */
  section('I2 · v2.5 顶栏分层与遮罩穿透');
  {
    const dI = h1.w.document;
    const topbarEl = dI.querySelector('#topbar');

    /* ── L-U47 顶栏分层结构（容器必须是 #topbar 的直接子元素）── */
    const tbMain = dI.querySelector('#tbMain'), tbMoreMenu = dI.querySelector('#tbMoreMenu');
    const tbMoreBtn = dI.querySelector('#tbMore');
    const topbarKids = topbarEl ? [...topbarEl.children].map(e => '#' + (e.id || e.tagName.toLowerCase())) : [];
    const parentOf = e => (e && e.parentElement ? (e.parentElement.id || e.parentElement.tagName.toLowerCase()) : 'none');
    chk('L-U47', '顶栏分层：#tbMain / #tbMoreMenu 都是 #topbar 的直接子元素，#tbMoreMenu 默认 hidden，#tbMore 带 aria-controls / aria-expanded=false',
      "#tbMain.parentElement===#topbar；#tbMoreMenu.parentElement===#topbar；#tbMoreMenu.hidden===true；"
      + "#tbMore 存在且 aria-controls='tbMoreMenu'、aria-expanded='false'",
      `#topbar 子元素=${JSON.stringify(topbarKids)}；main.parent=${parentOf(tbMain)}；menu.parent=${parentOf(tbMoreMenu)}；`
      + `menu.hidden=${tbMoreMenu ? tbMoreMenu.hidden : 'no-menu'}；`
      + `tbMore.aria-controls=${tbMoreBtn ? tbMoreBtn.getAttribute('aria-controls') : 'no-btn'}`
      + ` aria-expanded=${tbMoreBtn ? tbMoreBtn.getAttribute('aria-expanded') : 'no-btn'}`,
      !!topbarEl && !!tbMain && !!tbMoreMenu && tbMain.parentElement === topbarEl && tbMoreMenu.parentElement === topbarEl
      && tbMoreMenu.hidden === true && !!tbMoreBtn
      && tbMoreBtn.getAttribute('aria-controls') === 'tbMoreMenu'
      && String(tbMoreBtn.getAttribute('aria-expanded')) === 'false',
      'docs/18 §2.3：两层容器必须是 #topbar 的**直接**子元素（嵌套在别的 wrapper 里会让 querySelectorAll("#topbar button") 之外的'
      + '结构断言、以及 #tbMore 的 aria-controls 指向全部落空）；#tbMoreMenu 默认 hidden 是「常驻 17 个控件不全铺开」的前提');

    /* ── L-U48 先攻只出现一次（#firstLabel 已删）──
     * 原判据写「叶子元素（!e.children.length）里 textContent 含先攻的恰好 1 个」，但这条**不可能满足**：
     * #ruleTurn 的 innerHTML 是 `先攻 <b>未定</b> ｜ 当前 <b>P1</b> <span>（点此切换）</span>`，
     * 「先攻」是它自己的**直接文本节点**，而它因为有 <b>/<span> 子元素不是叶子 —— 叶子过滤会一个都找不到。
     * 所以改为按**文本节点**计数（TreeWalker SHOW_TEXT）：文本节点是「先攻」的最小归属单位，
     * 祖先不会重复计入（#topbar / #tbMain 的 textContent 虽含先攻，但它们的文本节点不含），
     * 被 <b> 切碎的句式也不会漏 —— 严格度不低于叶子过滤，只是把过滤单位从「叶子元素」换到「文本节点」。 */
    const firstWalker = topbarEl ? dI.createTreeWalker(topbarEl, 4 /* NodeFilter.SHOW_TEXT */) : null;
    const firstHits = [];
    if (firstWalker) while (firstWalker.nextNode()) {
      const tn = firstWalker.currentNode;
      if (/先攻/.test(tn.nodeValue || '')) firstHits.push(tn.parentElement);
    }
    chk('L-U48', '顶栏「先攻」只出现一次，且唯一出处是 #ruleTurn；#firstLabel 已从 DOM 删除',
      '#topbar 子树里含「先攻」的文本节点恰好 1 个，其 owner 元素 id === "ruleTurn"；#firstLabel 不存在',
      `命中 ${firstHits.length} 个：${JSON.stringify(firstHits.map(e => '#' + (e.id || e.tagName.toLowerCase()) + '(' + (e.textContent || '').trim().slice(0, 24) + ')'))}；`
      + `#firstLabel=${dI.querySelector('#firstLabel') ? '仍存在' : '已删除'}`,
      firstHits.length === 1 && firstHits[0] && firstHits[0].id === 'ruleTurn'
      && dI.querySelector('#firstLabel') === null,
      'docs/18 §5：同屏两处「先攻」（#firstLabel + #ruleTurn）是重复信息；契约要求删 span，先攻只由 #ruleTurn 承载。'
      + '只算文本节点 → 若 app.js 又把先攻追加进 #roomLabel，计数立刻变 2');

    /* ── L-U49 #btnToken 全流程（遮罩穿透）──
     * jsdom 没有布局：#table 的 getBoundingClientRect 全 0，scale=r.width/1600=0，
     * app 的 x = Math.round((clientX-r.left)/scale) 会变成 NaN/Infinity —— 所以先打桩成 1600×900（scale=1）。
     * 这与 S/T/L 段用 stubTableRect() 的理由完全一致，不是为了让断言变松。 */
    stubTableRect(h1.w);
    /* 2027-01-02 A 线 P0：autoModeOpDeny() 起 auto 房拒 token（沙盒 op），且 #btnToken 带 manual-only。
       本条验的是「遮罩穿透 + 坐标反算」全链路，按真实规则先退回手动桌面（本地开关关 → 同步 setMode manual）
       再跑，跑完复原 auto（与紧邻的 L-U51 同一做法）。 */
    const l49WasOn = h1.w.localStorage.getItem('lycee_auto_resolve') !== 'false';
    if (l49WasOn) { click(h1.w, '#btnAutoResolve'); await sleep(450); }
    const tokenBtn = dI.querySelector('#btnToken');
    const tokBefore = (((h1.w.LyceeApp.getState() || {}).tokensUi) || []).length;
    tokenBtn && tokenBtn.dispatchEvent(new h1.w.MouseEvent('click', { bubbles: true, cancelable: true, view: h1.w }));
    // P2-4.3：自定义 prompt；resolve 后 btnToken handler 会再开一次 modal 挂落点 capture 监听。
    await solveModalDialog(h1, 'prompt', '测试标记');
    await sleep(80);
    const modalOpen49 = !dI.querySelector('#modal').hasAttribute('hidden');
    const r49 = dI.querySelector('#table').getBoundingClientRect();
    const cx49 = r49.left + r49.width / 2, cy49 = r49.top + r49.height / 2;
    // jsdom 里 PointerEvent 可能未定义；app 的 onDown 只读 clientX/clientY/target，
    // 事件**类型字符串**必须是 'pointerdown'（监听器按类型绑定），构造器可以退化成 MouseEvent。
    const hasPE = typeof h1.w.PointerEvent === 'function';
    const EvCtor = hasPE ? h1.w.PointerEvent : h1.w.MouseEvent;
    const modalEl49 = dI.querySelector('#modal');
    modalEl49 && modalEl49.dispatchEvent(new EvCtor('pointerdown', {
      bubbles: true, cancelable: true, view: h1.w, clientX: cx49, clientY: cy49, pointerId: 1, button: 0,
    }));
    await sleep(800);
    const st49 = h1.w.LyceeApp.getState() || {};
    const tokList = st49.tokensUi || [];
    const tokGot = tokList[tokList.length - 1] || {};
    const expX49 = Math.round((cx49 - r49.left) / (r49.width / 1600));
    const modalClosed49 = dI.querySelector('#modal').hasAttribute('hidden');
    chk('L-U49', '#btnToken 全流程：点按钮 → #modal 开 → 向遮罩派发 pointerdown → 服务端 tokensUi +1 → #modal 自动关',
      `tokensUi 数量 0→1（本次用「前后差值 === 1」，因为前面的用例可能已放过 token）；`
      + `tokensUi[last].x 与 Math.round((clientX-r.left)/(r.width/1600)) 误差 ≤ 2；派发后 #modal 已关`,
      `按钮=${tokenBtn ? '有' : '缺失'}；modal 打开=${modalOpen49}；数量 ${tokBefore}→${tokList.length}；`
      + `落点=(${tokGot.x},${tokGot.y}) 期望 x=${expX49}（点击 ${cx49},${cy49}）；modal 已关=${modalClosed49}；`
      + `事件构造器=${hasPE ? 'PointerEvent' : 'MouseEvent(降级, pointerId=1)'}`,
      !!tokenBtn && modalOpen49 && tokList.length === tokBefore + 1 && modalClosed49
      && Number.isFinite(tokGot.x) && Math.abs(tokGot.x - expX49) <= 2,
      'docs/18 §3：旧实现挂在 #table.onclick 上，遮罩 z-index:60 挡住 #table，点击只触发 closeModal、标记永远落不下。'
      + '这里必须走「向 #modal 派发 pointerdown」的真实路径，才能覆盖 capture 监听 + stopPropagation 的全链路；'
      + '坐标误差 ≤2 是「坐标没有在遮罩层被丢掉」的证据');
    if (l49WasOn) { click(h1.w, '#btnAutoResolve'); await sleep(500); }   // 复原 auto（服务端 setMode auto 随开关同步）

    /* ── L-U50 手牌旋转衰减（源码断言：jsdom 无布局，读不到 bbox）── */
    const appSrc50 = SRC['app.js'] || '';
    const hasMaxTilt50 = /const\s+maxTilt\s*=/.test(appSrc50);
    const tiltStep50 = /n\s*<=\s*8\s*\?\s*12\s*:\s*n\s*<=\s*12\s*\?\s*10/.test(appSrc50);
    const rotK50 = /rot\s*=\s*off\s*\*\s*rotK/.test(appSrc50);
    const fanGuard50 = /mode\s*===\s*'fan'\s*&&\s*maxTilt\s*>\s*0/.test(appSrc50);
    const oldRot50 = /rot\s*=\s*off\s*\*\s*3(?![\d.])/.test(appSrc50);
    chk('L-U50', '手牌旋转按 n 阶梯衰减：maxTilt 阶梯 + rot = off * rotK，旧的无衰减 rot = off*3 已消失，且 overlap 分支不参与旋转',
      '源码含 maxTilt 阶梯（n<=8→12、n<=12→10）、rot = off * rotK、联合条件 mode==="fan" && maxTilt > 0；不含 rot = off*3',
      `maxTilt=${hasMaxTilt50} 阶梯=${tiltStep50} rotK=${rotK50} fanGuard=${fanGuard50} 旧式rot=off*3=${oldRot50}`,
      hasMaxTilt50 && tiltStep50 && rotK50 && fanGuard50 && !oldRot50,
      'docs/18 §4：n=30 时旧公式 rot=off*3 给出 ±43.5°，84×118 的 bbox 撑到 ~142 宽、越过手牌区。'
      + '衰减的必须是「最大倾斜角」而不是「每张增量系数」；overlap 是叠着摆，本来就不该有倾斜 —— 联合条件少了 maxTilt>0 会让 n>24 仍按 3°/张算');

    /* ── L-U51 顶栏控件无一丢失（防止搬进 #tbMoreMenu 时漏 append）── */
    // P1：h1 是 auto 房（UI 建房带 mode=auto），auto 下 #btnWarmup（抽牌）不渲染；本条的「17 控件」是
    // 手动桌面基线，所以先切手动取清单，再切回 auto 复原。
    const l51WasOn = h1.w.localStorage.getItem('lycee_auto_resolve') !== 'false';
    if (l51WasOn) { click(h1.w, '#btnAutoResolve'); await sleep(350); }
    const topTexts51 = [...dI.querySelectorAll('#topbar button')].map(b => (b.textContent || '').trim());
    const need51 = ['大厅', '离开', '日志', '更多', '整理', '抽牌', '下一阶段', '回合结束', '撤销',
      '猜拳', '重新开局', '标记', '构筑', '观战链接', '掷骰', '硬币', '手牌'];
    const miss51 = need51.filter(kw => !topTexts51.some(t => new RegExp(kw).test(t)));
    chk('L-U51', '顶栏 17 个控件全部仍在 #topbar button 里（搬容器不改 id/文案）',
      `17 项全命中：${need51.join(' / ')}`,
      `${topTexts51.length} 个按钮：${JSON.stringify(topTexts51)}${miss51.length ? '；缺失=' + JSON.stringify(miss51) : '；缺失=无'}`,
      miss51.length === 0,
      'docs/18 §2.2：低频项只是「移容器」到 #tbMoreMenu（仍在 #topbar 内，故 querySelectorAll("#topbar button") 仍命中）。'
      + '这里用 RegExp 逐项匹配是因为 I-05 已把「手牌:扇形」切成「手牌:重叠」—— 判的是控件仍在，不是文案冻结');
    if (l51WasOn) { click(h1.w, '#btnAutoResolve'); await sleep(900); }

    /* ── L-U52 日志收起归还宽度 + [hidden] !important + --tbH（CSS 回归护栏）── */
    const logCssBody52 = ((/#tableScreen:has\(#logPanel\[hidden\]\)\s*#tableWrap\s*\{([^}]*)\}/.exec(STYLE) || [])[1] || '');
    const logW52 = /width\s*:\s*100%/.test(logCssBody52);
    const logPad52 = /padding-right\s*:\s*0/.test(logCssBody52);
    // ⚠️ 必须行首锚定：style.css:121 的注释里也写着 [hidden]{display:none!important} 字面量，
    //    不加 ^/m 时即使删掉 :13 的 !important 也会命中注释 → 护栏自身假绿。
    const hiddenImp52 = /^\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!\s*important\s*\}/m.test(STYLE);
    const logTopVar52 = /#logPanel\s*\{[^}]*top\s*:\s*calc\(var\(--tbH\)/.test(STYLE);
    const logTopPx52 = /#logPanel\s*\{[^}]*\btop\s*:\s*\d+px/.test(STYLE);
    chk('L-U52', '#logPanel 收起时 #tableWrap 归还宽度（width:100% + padding-right:0），并守 [hidden] !important 与 --tbH',
      'style.css 存在 #tableScreen:has(#logPanel[hidden]) #tableWrap{...width:100%...padding-right:0...}；'
      + '且 [hidden]{...display:none!important...}、#logPanel{...top:calc(var(--tbH)...} 存在、#logPanel 不含 top:Npx',
      `${logCssBody52 ? JSON.stringify(logCssBody52.trim()) : '未找到匹配规则'}；hiddenImp=${hiddenImp52} logTopVar=${logTopVar52} logTopPx=${logTopPx52}`,
      logW52 && logPad52 && hiddenImp52 && logTopVar52 && !logTopPx52,
      'docs/18 §1：这条规则是「日志收起不再白占 280px」的唯一实现（实测 tableWrap 1360→1656、padding-right 296→0）。'
      + '删掉它不会报错、只会静默把桌面压窄 —— 所以必须留一条文本护栏。'
      + '同时守 [hidden] !important 与 --tbH：#logPanel 自带 display:flex（ID 1,0,0），普通 [hidden]{display:none}(0,1,0) 会被压过，'
      + '而 :has(#logPanel[hidden]) 因属性仍在照常命中、桌面照常扩到 100%，属静默回归；'
      + 'fixed 浮层 top 不许写死 px，须消费由 syncTopbarH() 实测写回的 --tbH');

    /* ── L-U53 右键空白格菜单（源码 + DOM 双段）── */
    const appSrc53 = SRC['app.js'] || '';
    const defMenu53 = /function\s+emptySlotMenu\s*\(/.test(appSrc53);
    const wireMenu53 = /oncontextmenu\s*=\s*e\s*=>\s*\{[\s\S]{0,900}?emptySlotMenu\(/.test(appSrc53);
    const fieldBox53 = dI.querySelector('#table .zone[data-zone="field"][data-seat="1"]');
    const cellH53 = fieldBox53 ? fieldBox53.querySelector('.slot-cell[data-slot="H"]') : null;
    // jsdom 没有布局：真实的 getBoundingClientRect 全 0，slotAt(0,0) 必然落空、菜单永远不开。
    // 用 app 自己的 slotRect('1','H')（点对称几何）给这个 .slot-cell 打桩 —— 打桩后读到的矩形中心就是该格中心，
    // 后面仍然走 app 真实的 toTable() + slotAt() 命中链路（#table 已在 L-U49 打成 1600×900，scale=1）。
    const hRect53 = JSON.parse(h1.w.eval("JSON.stringify(slotRect('1','H'))"));
    if (cellH53) cellH53.getBoundingClientRect = () => ({
      left: hRect53[0], top: hRect53[1], width: hRect53[2], height: hRect53[3],
      right: hRect53[0] + hRect53[2], bottom: hRect53[1] + hRect53[3], x: hRect53[0], y: hRect53[1],
    });
    const cRect53 = cellH53 ? cellH53.getBoundingClientRect() : null;
    const cx53 = cRect53 ? cRect53.left + cRect53.width / 2 : NaN;
    const cy53 = cRect53 ? cRect53.top + cRect53.height / 2 : NaN;
    // 事件必须派给**场地容器**：.slot-cell 是 pointer-events:none（不挡卡片拖拽），
    // 真实浏览器里右键穿透到容器，app 靠 slotAt(clientX,clientY) 反查是哪个格子。
    fieldBox53 && fieldBox53.dispatchEvent(new h1.w.MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, view: h1.w, clientX: cx53, clientY: cy53,
    }));
    await sleep(400);
    const modalOpen53 = !dI.querySelector('#modal').hasAttribute('hidden');
    const h3_53 = txt(h1.w, '#modalBox h3');
    const btnChar53 = dI.querySelector('#slot-put-char');
    const btnArea53 = dI.querySelector('#slot-put-area');
    chk('L-U53', '右键空白格 H → 弹「空格 H」菜单，含「上角色 / 贴场地卡」两项',
      '源码含 emptySlotMenu 且 oncontextmenu 里调用它；向 1P 场地容器派发 contextmenu（坐标=H 格中心）后 #modal 打开、'
      + '#modalBox h3 含「空格 H」、#slot-put-char 与 #slot-put-area 都存在',
      `源码 def=${defMenu53} wire=${wireMenu53}；格子=${cellH53 ? '有' : '缺失'}；`
      + `派发(${cx53},${cy53})；modal 打开=${modalOpen53}；标题=${JSON.stringify(h3_53)}；`
      + `#slot-put-char=${!!btnChar53} #slot-put-area=${!!btnArea53}`,
      defMenu53 && wireMenu53 && !!cellH53 && modalOpen53 && /空格 H/.test(h3_53)
      && !!btnChar53 && !!btnArea53,
      'docs/09 §4.4 与 docs/18 §1：右键空白格菜单曾标未完成，2026-11-01 复核为已实现（docs/09 进度表已更新），v2.5 起由 L-U53 守源码+DOM 双段 —— 谁把 oncontextmenu 改回 #table.onclick'
      + '（和 #btnToken 同一个陷阱）或删掉 slotAt 反查，这条会立刻红');
    h1.w.eval('closeModal()');
    // P2-4.3：原生 prompt stub 已移除，无需还原
  }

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
  // v0.8：「死按钮」的语义是「用户点得到但没反应」。因此扫描前必须排除用户根本点不到的元素：
  //  ① hidden / display:none（构筑器收进隐藏 Tab 后大量元素属于此类）
  //  ② disabled（观战门禁把玩家专属按钮禁用了，这是**正确**行为，不是死按钮）
  //  ③ 已激活的 Tab（点它本就是幂等操作，无可观测变化属正常）
  const skipNoop = ['tabOnline', 'tabBuilder'];
  for (const b of [...h1.w.document.querySelectorAll('button')]) {
    if (skipTable.includes(b.id)) continue;
    if (skipNoop.includes(b.id)) continue;
    if (b.disabled) continue;
    if (b.hidden) continue;
    if (h1.w.getComputedStyle(b).display === 'none') continue;
    if (b.offsetParent === null) continue;          // 祖先被 hidden 隐藏（构筑器面板内）
    const r = await hasFeedback(h1.w, b, h1, 1500);
    if (!r.ok) dead.push(btnLabel(b));
  }
  chk('J-01', '桌面态所有可点按钮点击均有回执', '无死按钮（已排除 hidden/disabled/Tab 幂等项）', dead.length ? '死按钮: ' + dead.join(', ') : `全部有反应（共 ${h1.w.document.querySelectorAll('button').length} 个，可点者已全部验证）`, dead.length === 0);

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
    if (skipNoop.includes(b.id)) continue;                        // Tab 点击本就幂等
    if (b.disabled || b.hidden) continue;                         // 点不到的不算死按钮
    if (lb.w.getComputedStyle(b).display === 'none') continue;
    if (b.offsetParent === null) continue;                        // 未激活 Tab 面板内的按钮
    const r = await hasFeedback(lb.w, b, lb, 1500);
    if (!r.ok) dead2.push(btnLabel(b));
  }
  chk('J-02', '大厅态所有可点按钮点击均有回执', '无死按钮（已排除 hidden/disabled/Tab 幂等项）', dead2.length ? '死按钮: ' + dead2.join(', ') : `全部有反应（共 ${lb.w.document.querySelectorAll('#lobby button').length} 个，可点者已全部验证）`, dead2.length === 0);

  /* ─────── K. 观战者限制 ─────── */
  section('K · 观战者只读');
  const k3 = await boot({ decks: { '测试套牌': { name: '测试套牌', cards: ['CH-0001'] } } });
  typeIn(k3.w, '#myName', '观众');
  typeIn(k3.w, '#joinRoom', rid);
  typeIn(k3.w, '#joinPass', roomMeta && roomMeta.hasPass ? 'pw123' : '');
  click(k3.w, '#btnJoin'); await sleep(600);
  chk('K-01', '第三人进入为观战', '座位标签含 观战', txt(k3.w, '#seatLabel'), /观战/.test(txt(k3.w, '#seatLabel')));
  // v0.8 交互变更：观战门禁「进桌即生效」——玩家专属按钮进桌就被禁用，
  // 用户不再能点开构筑器、选完卡、点到「装入」才被告知无权限（旧行为见 K-02 旧版）。
  {
    const gateIds = ['btnCreator', 'btnLoadDeck', 'btnJanken', 'btnRestart', 'btnToken', 'btnUndo', 'btnDice', 'btnCoin'];
    const states = gateIds.map(id => { const b = k3.w.document.getElementById(id); return id + '=' + (b ? (b.disabled ? 'disabled' : 'enabled') : 'missing'); });
    const bad = gateIds.filter(id => { const b = k3.w.document.getElementById(id); return !b || !b.disabled; });
    chk('K-01b', '观战者玩家专属按钮进桌即禁用', '8 个按钮全部 disabled',
      states.join(' '), bad.length === 0);
    const badge = k3.w.document.getElementById('watchBadge');
    chk('K-01c', '观战者顶栏显示「观战中」徽章', '徽章可见', `hidden=${badge ? badge.hidden : 'no-badge'}`, !!badge && badge.hidden === false);
  }
  // 按钮已禁用，因此不再有 alert；改为断言「点不动 + 服务端仍拒绝」双保险
  // 注意：jsdom 的 dispatchEvent 会绕过 disabled（真实浏览器不会）——这里要模拟真实语义，
  //       disabled 时按「用户点不到」处理，同时验证 handler 内也有防御（否则程序化调用仍能开）。
  const realClick = (w, sel) => {
    const el = w.document.querySelector(sel);
    if (!el) return false;
    if (el.disabled) return false;            // 真实浏览器：disabled 按钮不派发 click
    el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, view: w }));
    return true;
  };
  const clickedCreator = realClick(k3.w, '#btnCreator');
  await sleep(100);
  const overlayAfter = k3.w.document.querySelector('#creatorOverlay');
  // 强制程序化派发（模拟恶意/脚本绕过 disabled）——handler 必须自己拒绝
  k3.w.document.querySelector('#btnCreator').dispatchEvent(new k3.w.MouseEvent('click', { bubbles: true, view: k3.w }));
  await sleep(100);
  chk('K-02', '观战者装入卡组被禁（disabled + handler 双重防御）', '真实点击不派发，且程序化派发也不打开浮层',
    `真实点击派发=${clickedCreator}，forced 派发后 creatorOverlay.hidden=${overlayAfter ? overlayAfter.hidden : 'n/a'}`,
    clickedCreator === false && (!overlayAfter || overlayAfter.hidden === true));
  const undoBtn3 = [...k3.w.document.querySelectorAll('#topbar button')].find(b => /撤销/.test(b.textContent));
  const undoBefore = k3.dialogs.length;
  // 强制旧式派发，验证 handler 内部防御（不再弹 alert）
  undoBtn3 && undoBtn3.dispatchEvent(new k3.w.MouseEvent('click', { bubbles: true, view: k3.w }));
  await sleep(300);
  chk('K-03', '观战者撤销被静默拦截（handler 内防御，不弹窗）', '不产生任何弹窗', `点后新增弹窗 ${k3.dialogs.length - undoBefore} 个`,
    k3.dialogs.length === undoBefore);
  // K-04：服务端第二道防线——即使绕过 UI 直接发 op，服务端仍拒绝
  {
    const me3 = k3.w.LyceeApp.getMe();
    const r = await (await fetch(API + '?act=op', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: me3.room, token: me3.token, ops: [{ op: 'roll', n: 6 }] })
    })).json();
    chk('K-04', '观战者绕过 UI 直接发 op 仍被服务端拒绝', 'ok=false 且 err 含「观战者不能操作」',
      JSON.stringify(r).slice(0, 120), r && r.ok === false && /观战者不能操作/.test(r.err || ''));
  }
  // K-05：离开房间释放观战身份（act=leave 幂等）
  {
    const me3 = k3.w.LyceeApp.getMe();
    const r = await (await fetch(API + '?act=leave', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: me3.room, token: me3.token })
    })).json();
    chk('K-05', '观战者离开房间（act=leave 幂等）', 'ok=true 且 seat=s',
      JSON.stringify(r), r && r.ok === true && r.seat === 's');
  }

  /* ─────── S. 场地 6 格位渲染与拖拽 ─────── */
  section('S · 场地 6 格位渲染与拖拽（jsdom 真实事件）');
  {
    // 自建房间：H 段的 rid 两座位已满，第三人只能观战（无 op 权限），会污染结果
    const rmU = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI格位测试', name: 'QA-格位UI', pass: '' }),
    })).json();
    roomsCreated[rmU.room] = true;
    const u = await boot({});
    stubTableRect(u.w);
    const sent = tapOps(u.w);
    u.w.eval(`me = {seat:'1', token:'${rmU.token}', room:'${rmU.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1000);
    const rectOf = (seat, slot) => u.w.eval(`slotRect('${seat}','${slot}')`);
    const centerOf = (seat, slot) => { const r = rectOf(seat, slot); return [r[0] + r[2] / 2, r[1] + r[3] / 2]; };

    // S-U01 6 个格子，字母 G~L 齐全（双座位各一套）
    const cells = u.w.document.querySelectorAll('#table .slot-cell[data-slot]');
    const letters = s => Array.from(u.w.document.querySelectorAll(`#table .slot-cell[data-seat="${s}"]`))
      .map(e => e.dataset.slot).sort().join('');
    chk('S-U01', '渲染出 6 个格子，字母 G~L 齐全（双方各一套）', '12 个 [data-slot]，每个座位 GHIJKL',
      `${cells.length} 个：1P=${letters('1')} / 2P=${letters('2')}`,
      cells.length === 12 && letters('1') === 'GHIJKL' && letters('2') === 'GHIJKL');

    // S-U02 点对称镜像：1P 的 G 在左列，2P 的 G 在右列
    const g1 = rectOf('1', 'G'), i1 = rectOf('1', 'I'), g2 = rectOf('2', 'G'), i2 = rectOf('2', 'I');
    chk('S-U02', '1P 的 G 在左列，2P 的 G 在右列（点对称镜像）', '1P.G.x < 1P.I.x；2P.G.x > 2P.I.x；且 1P.G 与 2P.I 同列（同 x）',
      `1P G.x=${g1[0]} I.x=${i1[0]}；2P G.x=${g2[0]} I.x=${i2[0]}`,
      g1[0] < i1[0] && g2[0] > i2[0] && g1[0] === i2[0] && i1[0] === g2[0]);

    // S-U03 格内子行顺序：1P AF 在上 / DF 在下；2P 相反
    const j1 = rectOf('1', 'J'), j2 = rectOf('2', 'J');
    chk('S-U03', '格内子行顺序：1P AF 在上 / DF 在下，2P 相反', '1P.G.y < 1P.J.y；2P.G.y > 2P.J.y',
      `1P G.y=${g1[1]} J.y=${j1[1]}；2P G.y=${g2[1]} J.y=${j2[1]}`,
      g1[1] < j1[1] && g2[1] > j2[1]);

    // S-U04 slotAt() 命中 6 格中心且不误判相邻格（含格间隙必须落空）
    const hitAt = (x, y) => u.w.eval(`JSON.stringify(slotAt(${x},${y}))`);
    let hitOK = 0;
    const miss = [];
    for (const p of ['1', '2']) for (const s of ['G', 'H', 'I', 'J', 'K', 'L']) {
      const [cx, cy] = centerOf(p, s);
      if (hitAt(cx, cy) === JSON.stringify({ seat: p, slot: s })) hitOK++; else miss.push(`${p}.${s}`);
    }
    // 相邻格：G(col0) 与 H(col1) 才是列相邻，G 与 I 中间还隔着 H，不能拿 G/I 算列间隙
    const h1 = rectOf('1', 'H');
    const gapX = (g1[0] + g1[2] + h1[0]) / 2, gapY = (g1[1] + g1[3] + j1[1]) / 2;
    const gapHits = [hitAt(gapX, g1[1] + g1[3] / 2), hitAt(g1[0] + g1[2] / 2, gapY)];
    // 贴邻边 1px 内侧仍须判给 G，不能被吸附到相邻的 H
    const edgeIn = hitAt(g1[0] + g1[2] - 1, g1[1] + g1[3] / 2);
    chk('S-U04', 'slotAt() 命中 6 格中心，且不误判相邻格（格间隙落空、贴边不串格）',
      '12 个中心全部命中自身；相邻列/行间隙返回 null；G 右边缘内 1px 仍判 G',
      `命中 ${hitOK}/12${miss.length ? ' 未命中=' + miss.join(',') : ''}；列间隙(${gapX},…)=${gapHits[0]}；行间隙(…,${gapY})=${gapHits[1]}；G 右边缘内1px=${edgeIn}`,
      hitOK === 12 && gapHits[0] === 'null' && gapHits[1] === 'null'
      && edgeIn === JSON.stringify({ seat: '1', slot: 'G' }));

    // 铺一手牌，供拖拽用例使用
    await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002', 'CH-0003'] });
    await u.w.LyceeApp.op({ op: 'draw', n: 2 });
    await sleep(150);

    /* S-U05 拖拽落到格位 → 发出含 slot 的 move
       ⚠️ v4.0 第三期（docs/31 §1 #3）：自动结算开着时「手牌 → 自己格位」已经是 **declare{slot}**，
       move 只剩**手动桌面**这条路。本条守的正是那条老路（关掉开关后落格仍发 move），
       所以先把开关关掉 —— 测完立刻开回来：后面的 L-U55 依赖「进这一段时是开的，点一次变关」这个初态。
       断言文本与本条要证明的东西一个字没改（拖拽到格位 → 含 slot 的 move）。 */
    click(u.w, '#btnAutoResolve'); await sleep(140);
    sent.length = 0;
    const [hx, hy] = centerOf('1', 'H');
    await dragCardTo(u.w, u.w.document.querySelector('#table .zone[data-zone="hand"][data-seat="1"] .cardimg'), hx, hy);
    const mv1 = sent.filter(o => o.op === 'move' && o.zone === 'field').pop();
    chk('S-U05', '拖拽落到格位 → 发出含 slot 的 move', `move 带 slot='H' 且 dstSeat='1'`,
      JSON.stringify(sent), !!mv1 && mv1.slot === 'H' && mv1.dstSeat === '1' && Array.isArray(mv1.ids) && mv1.ids.length === 1);
    // P2：S-U05 已切到 local=false（房间 manual）。S-U06~T-U04 验的仍是「手动桌面自由 move」，
    // 所以这里**先不切回 auto** —— 保持手动态跑到 T-U04 结束，再在 L 段开头切回 auto（默认开）。
    // （auto 模式下 P2 的 handleAutoModeDrop 会按规则拦截这些自由搬运，那是另一组用例 AM-U05/U08 的事。）

    // S-U06 拖拽落到场地容器空白 → 发出不含 slot 的 move（服务端自动补空）
    // 为什么不再写死 (30,480)：v1.0 改成点对称布局后 1P 场地挪到 [440,470,720,420]，
    // 旧的 (30,480) 落在所有区之外，落点判空、压根不发 move —— 那样测的是「拖到桌外」而不是「区内空白」。
    // 改用 G/H 两列之间的列间隙：S-U04 已证明该点 slotAt() 返回 null，但仍在 field 矩形内。
    sent.length = 0;
    const gapX2 = (g1[0] + g1[2] + h1[0]) / 2, gapY2 = g1[1] + g1[3] / 2;
    const inField = u.w.eval(`JSON.stringify(zoneAt(${gapX2},${gapY2}))`);
    await dragCardTo(u.w, u.w.document.querySelector('#table .zone[data-zone="hand"][data-seat="1"] .cardimg'), gapX2, gapY2);
    const mv2 = sent.filter(o => o.op === 'move' && o.zone === 'field').pop();
    chk('S-U06', '拖拽落到容器空白 → 发出不含 slot 的 move（自动补空）', `落点仍在 field 区内但不在任何格位；move 只带 zone='field'，不带 slot`,
      `落点(${gapX2},${gapY2}) 命中=${inField}；${JSON.stringify(sent)}`,
      !!mv2 && mv2.zone === 'field' && !('slot' in mv2) && inField === JSON.stringify({ seat: '1', zone: 'field' }));

      /* S-U07 同名角色不能二次登场（规则 1406 / 0211），UI 也要拦 —— 不只是引擎和 AI。
     * 对照卡选 CH-5208C / CH-5208K：**同卡名不同编号**（0211「記載が同一 = 同名」），
     * 且两者都不是コンバージョン派生，是最干净的对照组（换装同名另有 V-07b 在 engine 侧守）。
     * 为什么必须从**手牌**拖：同名判定把「被移动的卡自己」也算作己方已有同名，
     * 若对场内换位也生效就会把合法搬运全拦死 —— 那条路径反过来是 S-U08 守的。 */
    await u.w.LyceeApp.op({ op: 'restart' });
    await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-5208C', 'CH-5208K'] });
    await u.w.LyceeApp.op({ op: 'draw', n: 2 });
    const s7hand = JSON.parse(u.w.eval(`JSON.stringify(S.zones['1'].hand.map(c=>({i:c.i,c:c.c})))`));
    const s7A = (s7hand.find(c => c.c === 'CH-5208C') || {}).i;
    await u.w.LyceeApp.op({ op: 'move', ids: [s7A], zone: 'field', slot: 'G' });
    await sleep(120);
    sent.length = 0;
    const [s7kx, s7ky] = centerOf('1', 'K');
    await dragCardTo(u.w, u.w.document.querySelector('#table .zone[data-zone="hand"][data-seat="1"] .cardimg'), s7kx, s7ky);
    const s7mv = sent.filter(o => o.op === 'move' && o.zone === 'field');
    const s7toast = (u.w.document.getElementById('lyceeToast') || {}).textContent || '';
    const s7field = JSON.parse(u.w.eval(`JSON.stringify(S.zones['1'].field.map(c=>c.c))`));
    chk('S-U07', '同名角色（不同编号）从手牌再登场 → 前端直接拦下、不发 move、toast 说明原因',
      `G 已有 CH-5208C 时拖 CH-5208K 到 K：wire 上没有 move→field；toast 含「同名」；场地仍只有 CH-5208C`,
      `手牌=${JSON.stringify(s7hand)}；move→field=${JSON.stringify(s7mv)}；toast="${s7toast}"；场地=${JSON.stringify(s7field)}`,
      s7mv.length === 0 && /同名/.test(s7toast) && s7field.length === 1 && s7field[0] === 'CH-5208C');

    /* S-U08 场内换位不被同名规则误伤（同一张卡从 G 搬到 H 必须照旧发出 move）*/
    sent.length = 0;
    const [s8hx, s8hy] = centerOf('1', 'H');
    // 场地上的卡图挂在 **field 容器** 下，不在 .slot-cell 里（.slot-cell 是 pointer-events:none 的
    // 视觉格线，卡片由 renderField → placeCard 直接 append 到 .zone[data-zone="field"]）；
    // 此时 1P 场上只有 S-U07 放进去的那一张，直接取 field 容器里的 .cardimg。
    await dragCardTo(u.w, u.w.document.querySelector('#table .zone[data-zone="field"][data-seat="1"] .cardimg'), s8hx, s8hy);
    const s8mv = sent.filter(o => o.op === 'move' && o.zone === 'field').pop();
    chk('S-U08', '场内换位不被同名规则误伤：G→H 照旧发出 move（guard 只对「手牌 → 场地」生效）',
      `move 带 slot='H'；无 toast 拦截`,
      `move=${JSON.stringify(s8mv)}；场地=${u.w.eval("JSON.stringify(S.zones['1'].field.map(c=>c.c+'@'+c.slot))")}`,
      !!s8mv && s8mv.slot === 'H' && Array.isArray(s8mv.ids) && s8mv.ids.length === 1);

    /* S-U09 单击墓地 → 直接是卡列表，不再多一层菜单（Master 2026-12-06 反馈 1）
     * 旧行为是 pileMenu('trash') 里再挂一个「查看列表…」按钮，玩家要点两下才看到卡。 */
    const s9idx = JSON.parse(u.w.eval("JSON.stringify(S.zones['1'].field.map(c=>c.i))"))[0];
    await u.w.LyceeApp.op({ op: 'move', ids: [s9idx], zone: 'trash' });
    await sleep(120);
    const s9n = JSON.parse(u.w.eval('S.zones["1"].trash.length'));
    u.w.document.querySelector('#table .zone[data-zone="trash"][data-seat="1"]')
      .dispatchEvent(new u.w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, view: u.w, button: 0 }));
    await sleep(60);
    const s9h3 = (u.w.document.querySelector('#modalBox h3') || {}).textContent || '';
    const s9peek = u.w.document.querySelectorAll('#modalBox .peekcard').length;
    const s9menu = u.w.document.querySelectorAll('#modalBox .mitem').length;
    u.w.eval('closeModal()');
    chk('S-U09', '单击墓地 → 直接弹卡列表（不再先弹一层「查看列表…」菜单）',
      '一次 pointerdown 就出 #modalBox 标题「墓地（N）」+ N 张 .peekcard，且没有 .mitem 菜单',
      `trash=${s9n}；标题="${s9h3}"；peekcard=${s9peek}；mitem=${s9menu}`,
      s9n >= 1 && /^墓地（\d+）$/.test(s9h3) && s9peek === s9n && s9menu === 0);

  /* ─────── T. 横置区渲染与交互 ─────── */
    section('T · 横置区渲染与交互（jsdom 真实事件）');
    // T-U01 横置区按新点对称几何放在个人竖栏内；比较完整矩形，不能只看 y（field 与它纵向重叠但横向分离）。
    const ZR = JSON.parse(u.w.eval('JSON.stringify(ZR)'));
    const overlaps = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2]
      && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
    const clash = [];
    for (const p of ['2', '1']) for (const zn of ['hand', 'deck', 'trash', 'exile', 'decl', 'field'])
      if (overlaps(ZR[p].tapped, ZR[p][zn])) clash.push(`${p}.tapped↔${p}.${zn}`);
    // 坐标写死的必要性不变：v2.3 把横置区挪到左手靠中线与除外并排（docs/16 §2.1），
    // v2.3.1 随左手列 970 平分放大成 470×170；v2.4（docs/17 §2）再把它和除外一起收窄到 130×170
    // （= 一个场地格子），腾出的 650 给宣言区。写死的好处是「谁挪了坐标」会立刻变红，
    // 而不是被一个恒真的重叠检查悄悄放过。
    chk('T-U01', '横置区与其余六区矩形不重叠（v2.4 宣言区布局）',
      '2P tapped=[10,260,130,170]；1P tapped=[10,470,130,170]，与 hand/deck/trash/exile/decl/field 无交叠',
      `2P tapped=${JSON.stringify(ZR['2'].tapped)}；1P tapped=${JSON.stringify(ZR['1'].tapped)}；冲突=${clash.join(',') || '无'}`,
      clash.length === 0 && JSON.stringify(ZR['2'].tapped) === JSON.stringify([10, 260, 130, 170])
      && JSON.stringify(ZR['1'].tapped) === JSON.stringify([10, 470, 130, 170]));

    // init 会重置本座位全部区域，用作干净的横置区用例前置
    await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002'] });
    await u.w.LyceeApp.op({ op: 'draw', n: 2 });
    await sleep(120);
    const chId = (u.w.LyceeApp.getState().zones['1'].hand.find(c => c.c === 'CH-0001') || {}).i;
    await u.w.LyceeApp.op({ op: 'move', ids: [chId], zone: 'field', slot: 'G' });
    // 角色不会因为 [T] 进横置区了（v1.6），进这里只能是「卡效横放」这类手动搬运
    await u.w.LyceeApp.op({ op: 'move', ids: [chId], zone: 'tapped' });
    await sleep(200);
    const tapZone = u.w.document.querySelector('#table .zone[data-zone="tapped"][data-seat="1"]');
    const tapImgs = tapZone ? tapZone.querySelectorAll('.cardimg') : [];
    const tapCount = tapZone ? Number((tapZone.querySelector('.zcount') || {}).textContent || -1) : -1;
    // v2.4（docs/17 §4.2）：横置区收窄到 130×170 后与 deck/trash 同排版 —— 改由 renderPile 统一渲染。
    // 于是三条旧判据一起作废，换成三条新判据（**没有一条是放宽**）：
    //   旧：自绘横排小卡（58×80 + transform:rotate(90deg)）→ 新：只有一个 .pile 容器 + 顶张 84×118
    //   旧：.badge-sideways「横置」角标              → 新：角标必须一个都没有（130 宽里放不下，语义改由区名 + title 承载）
    //   旧：从 .fromslot-badge 里挑角标              → 新：连 .badge-done 也不许出现在这块区（那是 field 的角色状态）
    // jsdom 不做布局：84×118 只能读 style.css 里那条规则 + app.js 写的内联 left/top（23 = (130-84)/2、top:20）。
    const tapPile = !!(tapZone && tapZone.classList.contains('pile') && tapZone.dataset.zone === 'tapped'
      && tapZone.dataset.seat === '1');
    const tapCss = ((/\.pile\[data-zone="tapped"\]\s*img\s*\{([^}]*)\}/.exec(STYLE) || [])[1] || '');
    const tapCssW = parseFloat((/\bwidth\s*:\s*(\d+)px/.exec(tapCss) || [])[1] || 'NaN');
    const tapCssH = parseFloat((/\bheight\s*:\s*(\d+)px/.exec(tapCss) || [])[1] || 'NaN');
    const tapIm0 = tapImgs[0] || null;
    const tapLeft = tapIm0 ? parseFloat(String(tapIm0.style.left || '').replace('px', '')) : NaN;
    const tapTop = tapIm0 ? parseFloat(String(tapIm0.style.top || '').replace('px', '')) : NaN;
    const tapRot = tapIm0 ? /rotate\(90deg\)/.test(String(tapIm0.style.transform || '')) : false;
    const tapSideways = tapZone ? tapZone.querySelectorAll('.badge-sideways').length : -1;
    const tapDoneBadge = tapZone ? tapZone.querySelectorAll('.badge-done').length : -1;
    const tapTip = ((tapZone && tapZone.querySelector('.zlabel')) || {}).title || '';
    chk('T-U02', '横置区改由 renderPile 渲染：.pile 容器 + 顶张 84×118，不再有「横置」角标、也不再旋转',
      '横置区 DOM 带 .pile class 且 data-zone="tapped"；卡图 1 张、zcount 与之相符；'
      + '尺寸为 CSS 的 84×118、内联 left=23（=(130-84)/2）top=20；'
      + '没有 .badge-sideways / .badge-done；卡图不再 transform:rotate(90deg)；区名 title 仍写「与「已行动」无关」',
      `pile=${tapPile}；卡片 ${tapImgs.length} 张 / zcount=${tapCount}；`
      + `CSS 尺寸=${tapCssW}×${tapCssH}；内联 left=${tapLeft} top=${tapTop} rotate=${tapRot}；`
      + `badge-sideways=${tapSideways} 个、badge-done=${tapDoneBadge} 个；title=${JSON.stringify(tapTip.slice(0, 40))}`,
      tapPile && tapImgs.length === 1 && tapCount === 1
      && tapCssW === 84 && tapCssH === 118 && tapLeft === 23 && tapTop === 20 && !tapRot
      // v2.5（docs/18 §5）把 TAPPED_TIP 从「…与「已行动」状态无关（规则 144-145 vs 499-506）」精简为
      // 「…与「已行动」无关（规则 144-145 / 499-506）」：删掉「状态」二字与「vs」，规则号合并成斜杠。
      // 判据仍是**语义**（title 必须说清与已行动无关），不是放宽 —— 「无关」二字必须在。
      && tapSideways === 0 && tapDoneBadge === 0 && /与「已行动」无关/.test(tapTip),
      '130 宽只够一张 84 宽的卡：横排小卡会溢出到隔壁的除外区，而 84 宽的卡图里再挂「横置」角标会盖住整张卡面 ——'
      + '语义改由区名（横置区）+ 区名 title 承载，这条 title 文案是 Master 明确要求保留的');

    // T-U03 横置区卡菜单**没有**「唤醒」：唤醒（990/997）只对 field 上 r=1 的角色成立，
    // 横置区的卡不占格位、也没有来源格，给这一项就是教玩家做错事（v1.6 删除，docs/13 §5）。
    tapImgs[0].dispatchEvent(new u.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: u.w }));
    await sleep(120);
    const menuItems = Array.from(u.w.document.querySelectorAll('#modalBox .mitem')).map(b => b.textContent);
    const menuTitle3 = ((u.w.document.querySelector('#modalBox h3') || {}).textContent || '');
    chk('T-U03', '横置区卡右键：标题写「横置区（卡效横置暂存）」且没有「唤醒」项',
      '标题含「横置区」且含「横置暂存」；菜单里没有任何以「唤醒」开头的项，也没有「归位到」字样',
      `标题=${JSON.stringify(menuTitle3)}｜菜单=${JSON.stringify(menuItems)}`,
      /横置区/.test(menuTitle3) && /横置暂存/.test(menuTitle3)
      && !menuItems.some(t => /^唤醒/.test(t)) && !menuItems.some(t => /归位到/.test(t)));
    u.w.eval('closeModal()');

    // T-U04 从横置区拖回格位 → 发出 zone:'field' + slot（普通搬运，与唤醒无关）
    sent.length = 0;
    const [kx, ky] = centerOf('1', 'K');
    await dragCardTo(u.w, u.w.document.querySelector('#table .zone[data-zone="tapped"][data-seat="1"] .cardimg'), kx, ky);
    const mv3 = sent.filter(o => o.op === 'move' && o.zone === 'field').pop();
    chk('T-U04', '从横置区拖回格位 → 发出 zone:field + slot', `move 带 slot='K'（显式落点优先，横置区不记来源格）`,
      JSON.stringify(sent), !!mv3 && mv3.zone === 'field' && mv3.slot === 'K' && mv3.dstSeat === '1');

    // P2：T-U04 结束，切回 auto（= 默认开）供 L 段（L-U01 auto 快捷条 / L-U02 手动切换 / L-U55）使用。
    click(u.w, '#btnAutoResolve'); await sleep(900);

    /* ─────── L. v1.0 可见入口 / 状态角标 / 构筑器对齐 ─────── */
    section('L · v1.0 快捷条、状态语义与构筑器对齐');

    // 快捷条必须从真实桌面状态渲染，不能只搜源码类名；对手座位也不得误拿到我方专属按钮。
    await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002', 'CH-0003', 'CH-0004'] });
    await sleep(180);
    const ownDeckZone = () => u.w.document.querySelector('#table .zone[data-zone="deck"][data-seat="1"]');
    const pileButtons = () => Array.from((ownDeckZone() || u.w.document).querySelectorAll('.pile-actions .pile-btn'));
    const labels = pileButtons().map(b => b.textContent);
    const oppActions = u.w.document.querySelectorAll('#table .zone[data-zone="deck"][data-seat="2"] .pile-actions').length;
    // P1：auto 模式下牌堆快捷条的手动入口（抽1/抽5/洗/看顶）全部条件隐藏；2P 对手区仍不渲染。
    chk('L-U01', '卡组区渲染常驻快捷条（auto 模式：隐藏全部手动入口，P1 下不留 洗/看顶）', '自己座位没有 .pile-btn（auto 下抽1/抽5/洗/看顶全隐藏），2P 对手区不渲染',
      `1P=${JSON.stringify(labels)}；2P快捷条=${oppActions}`, labels.length === 0 && oppActions === 0);

    // 「抽1」快捷条在手动桌面（关掉自动结算开关）仍可用 → L-U02 先切手动再点，测完留在手动继续 L-U03/L-U04，之后再切回 auto。
    sent.length = 0;
    click(u.w, '#btnAutoResolve'); await sleep(260);
    const beforeDraw = u.w.LyceeApp.getState().zones['1'];
    const beforeDrawCount = [beforeDraw.deck.length, beforeDraw.hand.length];
    const draw1 = pileButtons().find(b => b.textContent === '抽1');
    draw1 && draw1.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, view: u.w }));
    await sleep(220);
    const drawWire = sent.filter(o => o.op === 'draw').pop();
    const afterDraw = u.w.LyceeApp.getState().zones['1'];
    chk('L-U02', '点卡组区「抽1」发送 draw n=1（手动桌面）', 'wire 为 {op:"draw",n:1}，且 deck -1 / hand +1',
      `wire=${JSON.stringify(drawWire)}；deck/hand ${beforeDrawCount.join('/')}→${afterDraw.deck.length}/${afterDraw.hand.length}`,
      !!drawWire && drawWire.op === 'draw' && drawWire.n === 1
      && afterDraw.deck.length === beforeDrawCount[0] - 1 && afterDraw.hand.length === beforeDrawCount[1] + 1);
    // 留在手动桌面：L-U03「洗」/ L-U04 快捷条防冒泡都在手动态验（auto 下 洗 已按 P1 隐藏）；L-U04 后再切回 auto。

    sent.length = 0;
    const shuffle = pileButtons().find(b => b.textContent === '洗');
    shuffle && shuffle.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, view: u.w }));
    await sleep(220);
    const shuffleWire = sent.filter(o => o.op === 'shuffle').pop();
    chk('L-U03', '点卡组区「洗」发送 deck shuffle', 'wire 为 {op:"shuffle",zone:"deck"}',
      JSON.stringify(shuffleWire), !!shuffleWire && shuffleWire.op === 'shuffle' && shuffleWire.zone === 'deck');

    // 只派 click 测不到父级 onpointerdown；这里还原真实 pointerdown→click 序列，区菜单若被冒泡击中会立刻打开 #modal。
    // 为什么不能用「.mitem 数量为 0」判定：closeModal() 只设 hidden、不清 innerHTML，前面 T-U03 开的菜单项仍在 DOM 里，
    // 写死 0 会恒红。改插一个哨兵子节点 —— modal() 是 b.innerHTML = html，一旦菜单被打开哨兵必然被冲掉
    // （哨兵不能挂在 #modalBox 的属性上：innerHTML 只换子节点，属性会残留）。
    u.w.eval('closeModal()');
    const box = u.w.document.querySelector('#modalBox');
    const mark = u.w.document.createElement('i');
    mark.id = 'qa-menu-sentinel';
    box.appendChild(mark);
    const sentinelKept = () => !!box.querySelector('#qa-menu-sentinel');
    const mitemBefore = nOf(u.w, '#modalBox .mitem');
    const modalBefore = u.w.document.querySelector('#modal').hidden;
    const guarded = pileButtons().find(b => b.textContent === '洗');
    if (guarded) {
      guarded.dispatchEvent(new u.w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, view: u.w }));
      guarded.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, view: u.w }));
    }
    await sleep(220);
    const modalAfter = u.w.document.querySelector('#modal').hidden;
    const kept = sentinelKept();
    const mitemAfter = nOf(u.w, '#modalBox .mitem');
    // 正向对照：直接对区容器（不是按钮）派发同一次 pointerdown，区菜单必须打开 —— 否则上面的「没打开」是假阳性
    ownDeckZone().dispatchEvent(new u.w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, view: u.w }));
    await sleep(120);
    const modalCtrl = u.w.document.querySelector('#modal').hidden;
    const keptCtrl = sentinelKept();
    u.w.eval('closeModal()');
    chk('L-U04', '快捷条点击不会触发区菜单', '真实 pointerdown+click 后 #modal 始终 hidden、菜单未重建；对照组直接点区容器则必须开菜单',
      `按钮=${!!guarded}；modal hidden ${modalBefore}→${modalAfter}（对照=${modalCtrl}）；mitem ${mitemBefore}→${mitemAfter}；哨兵保留=${kept}（对照=${keptCtrl}）`,
      !!guarded && modalBefore === true && modalAfter === true && kept && mitemAfter === mitemBefore
      && modalCtrl === false && keptCtrl === false);

    // 复原 auto（默认开）：后续段落（L-U16? 其自身会切手动、L-U55 依赖默认开）依赖这里回到 auto。
    click(u.w, '#btnAutoResolve'); await sleep(900);

    // L-U05 区名口径（v1.6，docs/13）：这块区叫「横置区」，与「已行动」状态无关。
    const zoneLabel5 = txt(u.w, '#table .zone[data-zone="tapped"][data-seat="1"] .zlabel').trim();
    chk('L-U05', 'tapped 区标签叫「横置区」（不再叫已行动）', '标签含「横置区」且不含「已行动」',
      JSON.stringify(zoneLabel5), /横置区/.test(zoneLabel5) && !/已行动/.test(zoneLabel5));

    // L-U06 同屏放一张真正已行动（field 上 r=1）与一张横置区的卡，防止两个概念互相冒充：
    //   已行动 → field 的 .badge-done「已行动」（规则 499-506，**规则状态**）
    //   横置   → v2.4 起横置区只有 130×170 的一个格子，自绘横排卡与 .badge-sideways 角标都已删除，
    //            该改判「这块区是标准 .pile 顶张排版」：.pile + data-zone="tapped" + 卡图 84×118，
    //            且**任何角标都不许出现**（.badge-sideways 已不存在，.badge-done 更不属于这里）。
    await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002'] });
    await u.w.LyceeApp.op({ op: 'draw', n: 2 });
    let semantic = u.w.LyceeApp.getState();
    const doneId = semantic.zones['1'].hand.find(c => c.c === 'CH-0001').i;
    const sideId = semantic.zones['1'].hand.find(c => c.c === 'CH-0002').i;
    await u.w.LyceeApp.op({ op: 'move', ids: [doneId], zone: 'field', slot: 'G' });
    await u.w.LyceeApp.op({ op: 'move', ids: [sideId], zone: 'field', slot: 'H' });
    // rotate 只是把 r 置 1（这里当「已行动」夹具用；服务端拒绝的是 r===1 再 rotate）
    await u.w.LyceeApp.op({ op: 'rotate', ids: [doneId] });
    await u.w.LyceeApp.op({ op: 'move', ids: [sideId], zone: 'tapped' });
    await sleep(180);
    const doneBadge = u.w.document.querySelector('#table .zone[data-zone="field"][data-seat="1"] .badge-done');
    const tapZone06 = u.w.document.querySelector('#table .zone[data-zone="tapped"][data-seat="1"]');
    const sideBadge = tapZone06 ? tapZone06.querySelector('.badge-sideways') : null;
    const tappedDone = tapZone06 ? tapZone06.querySelector('.badge-done') : null;
    const fieldSide = u.w.document.querySelector('#table .zone[data-zone="field"][data-seat="1"] .badge-sideways');
    const tapPile06 = !!(tapZone06 && tapZone06.classList.contains('pile') && tapZone06.dataset.zone === 'tapped');
    const tapCss06 = ((/\.pile\[data-zone="tapped"\]\s*img\s*\{([^}]*)\}/.exec(STYLE) || [])[1] || '');
    const tapW06 = parseFloat((/\bwidth\s*:\s*(\d+)px/.exec(tapCss06) || [])[1] || 'NaN');
    const tapH06 = parseFloat((/\bheight\s*:\s*(\d+)px/.exec(tapCss06) || [])[1] || 'NaN');
    const tapIm06 = tapZone06 ? tapZone06.querySelector('.cardimg') : null;
    chk('L-U06', '已行动与横置各归各位：field 的 r=1 只挂 .badge-done「已行动」；横置区是标准 .pile 顶张（84×118）且无任何角标',
      'field 上 r=1 的角色挂 .badge-done「已行动」并满足定位契约（内联 left + right:auto + translateX(-100%)）；'
      + '横置区带 .pile/data-zone="tapped"、卡图 84×118、**没有** .badge-sideways、也没有 .badge-done；'
      + 'field 区里不出现 .badge-sideways',
      `field.badge-done=${doneBadge ? JSON.stringify(doneBadge.textContent) : '无'}；`
      + `tapped.pile=${tapPile06}、卡图=${tapIm06 ? tapW06 + '×' + tapH06 : '无'}、`
      + `tapped.badge-sideways=${sideBadge ? '有' : '无'}、tapped.badge-done=${tappedDone ? '有' : '无'}、field.badge-sideways=${fieldSide ? '有' : '无'}；`
      + `doneBadge right=${JSON.stringify(doneBadge ? doneBadge.style.right : '')} left=${JSON.stringify(doneBadge ? doneBadge.style.left : '')}`
      + ` transform=${JSON.stringify(doneBadge ? doneBadge.style.transform : '')}`,
      !!doneBadge && doneBadge.textContent === '已行动'
      && tapPile06 && !!tapIm06 && tapW06 === 84 && tapH06 === 118
      && !sideBadge && !tappedDone && !fieldSide
      // 角标几何契约（与 L-U21 同一口径，但这里 .badge-done 确实存在，断言不是空转）
      && !!doneBadge.style.left && doneBadge.style.right === 'auto'
      && /translateX\(-100%\)/.test(doneBadge.style.transform || ''),
      '横置区 130 宽之后角标无处可挂（84 宽的卡上挂一条 60px 的角标会盖住卡面），'
      + '所以「横置」这件事改由区名 + 区名 title 承担；但「已行动」是规则状态，仍必须靠 .badge-done 标在场上那张卡上 —— '
      + '两者一旦混用，玩家会以为横着放的角色就是已行动（规则 144-145 vs 499-506）');

    const grid = await boot({});
    const roleSeq = row => Array.from(row ? row.children : [])
      .filter(el => !el.classList.contains('vindent'))
      .map(el => el.matches('img') ? 'img' : ['cid', 'cname', 'attrs', 'pvp', 'tg', 'cextra'].find(c => el.classList.contains(c)) || el.tagName.toLowerCase());
    const samples = [];
    typeIn(grid.w, '#q', 'CH-4426'); await sleep(160);
    const exp = grid.w.document.querySelector('#cardList .expbtn');
    exp && exp.dispatchEvent(new grid.w.MouseEvent('click', { bubbles: true, cancelable: true, view: grid.w }));
    await sleep(120);
    const mainRow = grid.w.document.querySelector('#cardList .crow:not(.vrow)');
    const variantRow = grid.w.document.querySelector('#cardList .crow.vrow');
    samples.push(['CH主行', roleSeq(mainRow), !!(mainRow && mainRow.querySelector('.pvp'))]);
    samples.push(['CH变体', roleSeq(variantRow), !!(variantRow && variantRow.querySelector('.pvp'))]);
    for (const type of ['EV', 'IT', 'AR']) {
      typeIn(grid.w, '#q', ''); pick(grid.w, '#fType', type); await sleep(130);
      const row = grid.w.document.querySelector('#cardList .crow');
      samples.push([type, roleSeq(row), !!(row && row.querySelector('.pvp.pvp-na'))]);
    }
    const expectedSeq = ['img', 'cid', 'cname', 'attrs', 'pvp', 'tg', 'cextra'];
    const seqOK = samples.every(s => JSON.stringify(s[1]) === JSON.stringify(expectedSeq) && s[2]);
    const crowBlock = (/\.crow\s*\{([^}]*)\}/.exec(STYLE) || [])[1] || '';
    const gridCols = ((/grid-template-columns\s*:\s*([^;]+);/.exec(crowBlock) || [])[1] || '').replace(/\s+/g, ' ').trim();
    const gap = ((/(?:^|;)\s*gap\s*:\s*([^;]+);/.exec(crowBlock) || [])[1] || '').trim();
    const expectedCols = '30px 84px minmax(0,1fr) 44px 96px 44px 88px';
    // 从右边界反推固定列：cextra/tg/pvp/attrs 左沿分别距外框 96/148/252/304px，所有行共享同一轨道。
    const tailOffsets = { cextra: 8 + 88, tg: 8 + 88 + 8 + 44, pvp: 8 + 88 + 8 + 44 + 8 + 96, attrs: 8 + 88 + 8 + 44 + 8 + 96 + 8 + 44 };
    chk('L-U07', '构筑器所有行保持同一 AP/DP/SP DOM 列序列', '主行/变体/EV/IT/AR 均为 7 列；非角色有 pvp-na；CSS Grid 固定轨道与 8px gap 正确',
      `${samples.map(s => `${s[0]}:${s[1].join('>')}:pvp=${s[2]}`).join('；')}；grid=${gridCols}；gap=${gap}；右侧偏移=${JSON.stringify(tailOffsets)}`,
      seqOK && gridCols === expectedCols && gap === '8px'
      && JSON.stringify(tailOffsets) === JSON.stringify({ cextra: 96, tg: 148, pvp: 252, attrs: 304 }));

    const vrowBlock = (/\.crow\.vrow\s*\{([^}]*)\}/.exec(STYLE) || [])[1] || '';
    const vindentBlock = (/\.crow\s+\.vindent\s*\{([^}]*)\}/.exec(STYLE) || [])[1] || '';
    const mainPadding = ((/(?:^|;)\s*padding\s*:\s*([^;}]*)/.exec(crowBlock) || [])[1] || '').trim();
    const variantPaddingLeft = ((/(?:^|;)\s*padding-left\s*:\s*([^;}]*)/.exec(vrowBlock) || [])[1] || '').trim();
    const indentPosition = ((/(?:^|;)\s*position\s*:\s*([^;}]*)/.exec(vindentBlock) || [])[1] || '').trim();
    const firstFlow = row => Array.from(row ? row.children : []).find(el => el.classList.contains('vindent') ? indentPosition !== 'absolute' : true);
    const sameFirstTrack = firstFlow(mainRow)?.tagName === 'IMG' && firstFlow(variantRow)?.tagName === 'IMG';
    chk('L-U08', '变体行与主行首列一致，不再整体偏移 28px', '两行首个流内元素均为 IMG；padding 左边同为 8px；vindent 绝对定位且 CSS 无 28px 缩进',
      `首元素=${firstFlow(mainRow)?.tagName}/${firstFlow(variantRow)?.tagName}；main padding=${mainPadding}；vrow padding-left=${variantPaddingLeft}；vindent position=${indentPosition}`,
      sameFirstTrack && mainPadding === '4px 8px' && variantPaddingLeft === '8px' && indentPosition === 'absolute'
      && !/\.crow\.vrow\s*\{[^}]*padding-left\s*:\s*28px/.test(STYLE));

    // gallery.js 复用隐藏 .crow 的 onclick；切换后必须验证真实点击让卡组张数增长，不能只看 .gcard 是否存在。
    pick(grid.w, '#fType', ''); typeIn(grid.w, '#q', 'CH-0001'); await sleep(150);
    grid.w.eval('setDeck([]); deckChanged();');
    const deckTotal = () => Array.from(grid.w.document.querySelectorAll('#deckList .dcnt'))
      .reduce((n, el) => n + Number((el.textContent.match(/\d+/) || [0])[0]), 0);
    const beforeGallery = deckTotal();
    click(grid.w, '#btnView1'); await sleep(180);
    const gcard = grid.w.document.querySelector('#cardList.gmv .gcard');
    gcard && gcard.dispatchEvent(new grid.w.MouseEvent('click', { bubbles: true, cancelable: true, view: grid.w }));
    await sleep(180);
    const afterGallery = deckTotal();
    chk('L-U09', '瀑布流模式切换后 .gcard 仍可点击加卡', '进入 gallery 模式，有 .gcard，点击后 deck 总数 +1',
      `mode=${grid.w.LyceeGallery && grid.w.LyceeGallery.getMode()}；gcard=${!!gcard}；deck ${beforeGallery}→${afterGallery}`,
      !!grid.w.LyceeGallery && grid.w.LyceeGallery.getMode() === 'gallery' && !!gcard && afterGallery === beforeGallery + 1);
    grid.dom.window.close();

    // L-U10 真实 DOM 里的竖栏构成：不读 ZR 常量，而是读 jsdom 渲染出来的 .zone 内联样式
    // （jsdom 不做布局，getBoundingClientRect 全是 0，只有 style.left/top/width/height 可信），
    // 这样「常量改了但渲染没跟上」也会立刻变红。
    const px = v => parseFloat(String(v || '').replace('px', ''));
    const domRect = (seat, zn) => {
      const el = u.w.document.querySelector(`#table .zone[data-zone="${zn}"][data-seat="${seat}"]`);
      if (!el) return null;
      return { x: px(el.style.left), y: px(el.style.top), w: px(el.style.width), h: px(el.style.height) };
    };
    const domZones = seat => Array.from(u.w.document.querySelectorAll(`#table .zone[data-seat="${seat}"]`))
      .map(el => ({ zn: el.dataset.zone, x: px(el.style.left), y: px(el.style.top), w: px(el.style.width), h: px(el.style.height) }));
    const f1d = domRect('1', 'field'), f2d = domRect('2', 'field');
    const rightEdge1 = f1d ? f1d.x + f1d.w : NaN, leftEdge1 = f1d ? f1d.x : NaN;
    // v2.3（docs/16 §2.1）：两座位的分栏**同侧** —— 卡组列（deck/trash）都在 field 右边界以右，
    // 左手整条（hand 贴外框、tapped/exile/decl 并排靠中线）都在 field 左边界以左。不再有「2P 镜像到另一侧」。
    // v2.4（docs/17 §2）：decl 也落在左手这条带上（x 330..980 < field.x 1010），必须一并纳入，否则会多出一个未归类区。
    const colDom1 = domZones('1').filter(o => o.x >= rightEdge1).map(o => o.zn).sort();
    const sideDom1 = domZones('1').filter(o => o.x + o.w <= leftEdge1).map(o => o.zn).sort();
    const colDom2 = domZones('2').filter(o => o.x >= f2d.x + f2d.w).map(o => o.zn).sort();
    const sideDom2 = domZones('2').filter(o => o.x + o.w <= f2d.x).map(o => o.zn).sort();
    const wantCol = ['deck', 'trash'].sort(), wantSide = ['decl', 'exile', 'hand', 'tapped'].sort();
    const colOK = JSON.stringify(colDom1) === JSON.stringify(wantCol) && JSON.stringify(colDom2) === JSON.stringify(wantCol);
    const sideOK = JSON.stringify(sideDom1) === JSON.stringify(wantSide) && JSON.stringify(sideDom2) === JSON.stringify(wantSide);
    // 上下相邻 = 同 x 同宽，且一格的 bottom ≤ 另一格的 top（两座位上下顺序相反，允许任一方向）
    const stackOK = ['1', '2'].every(p => {
      const d = domRect(p, 'deck'), t = domRect(p, 'trash');
      return !!d && !!t && d.x === t.x && d.w === t.w
        && (d.y + d.h <= t.y || t.y + t.h <= d.y);
    });
    const stackTxt = ['1', '2'].map(p => {
      const d = domRect(p, 'deck'), t = domRect(p, 'trash');
      return `${p}: deck[${d && d.x},${d && d.y},${d && d.w},${d && d.h}] trash[${t && t.x},${t && t.y},${t && t.w},${t && t.h}]`;
    }).join('；');
    chk('L-U10', '渲染出的 DOM：两座位卡组列（deck/trash）都在场地右侧，hand/tapped/exile/decl 都在场地左侧，deck/trash 上下相邻',
      `两座位场地右边界以右恰为 deck/trash；场地左边界以左恰为 hand/tapped/exile/decl（v2.4 新增 decl）；`
      + 'deck 与 trash 同 x 同宽且上下相邻（竖排而非横排）',
      `1P卡组列=${JSON.stringify(colDom1)}；1P左侧=${JSON.stringify(sideDom1)}；2P卡组列=${JSON.stringify(colDom2)}；2P左侧=${JSON.stringify(sideDom2)}；${stackTxt}`,
      colOK && sideOK && stackOK,
      'v2.3 卡组列双方共用右侧（官方实拍图格局），横置区搬到左侧与手牌/除外同列（卡效横放的独立暂存区，规则 144-145）；'
      + 'deck/trash 竖排两格才塞得进 260 宽的一列');

    // L-U11 横置区「一个语义」验收（v1.6，docs/13 §3.2）：不论层的卡，进横置区都只算「横置」。
    // 老口径把这块区当「已行动」用，才会出现「已G/已H」这种来源格角标；现在已行动＝field 上 r=1。
    // v2.4（docs/17 §4.2）收窄到 130×170 后改由 renderPile 渲染：一个格子只画**顶张**，
    // 自绘横排卡与 .badge-sideways 一起删掉了 —— 判据从「两张卡各带一个横置角标」改成「一张顶张 + 零个角标」，
    // 语义强度不降反升（原来只要求 sideways 存在，现在要求任何角标都不许出现）。
    await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'IT-0044'] });
    await u.w.LyceeApp.op({ op: 'draw', n: 2 });
    await sleep(200);
    {
      const st11 = u.w.LyceeApp.getState();
      const idChar11 = (st11.zones['1'].hand.find(c => c.c === 'CH-0001') || {}).i;
      const idItem11 = (st11.zones['1'].hand.find(c => c.c === 'IT-0044') || {}).i;
      // 直接从手牌横放进横置区：不经过 field，避免「角色离场 → 道具跟着破棄」把夹具搞成 1 张卡
      await u.w.LyceeApp.op({ op: 'move', ids: [idChar11], zone: 'tapped' });
      await u.w.LyceeApp.op({ op: 'move', ids: [idItem11], zone: 'tapped' });
      await sleep(250);
      const zone11 = u.w.document.querySelector('#table .zone[data-zone="tapped"][data-seat="1"]');
      const badges11 = Array.from((zone11 || u.w.document).querySelectorAll('.fromslot-badge'));
      const done11 = badges11.filter(x => x.classList.contains('badge-done'));
      const side11 = badges11.filter(x => x.classList.contains('badge-sideways'));
      const imgs11 = (zone11 || u.w.document).querySelectorAll('.cardimg');
      const cnt11 = zone11 ? Number((zone11.querySelector('.zcount') || {}).textContent || -1) : -1;
      const pile11 = !!(zone11 && zone11.classList.contains('pile'));
      const rot11 = imgs11[0] ? /rotate\(90deg\)/.test(String(imgs11[0].style.transform || '')) : null;
      const tapped11 = u.w.LyceeApp.getState().zones['1'].tapped || [];
      const noFromSlot = tapped11.every(c => !('fromSlot' in c));
      chk('L-U11', '横置区只画顶张、零角标（不再有来源格角标，也不再挂「横置」角标）',
        '横置区里有 2 张卡（角色 + 道具）但只渲染 1 张顶张（130 宽只放得下一张）；'
        + '容器带 .pile、zcount=2；.fromslot-badge / .badge-sideways / .badge-done 全为 0 个；'
        + '顶张不再 rotate；落盘数据不含 fromSlot',
        `容器 pile=${pile11}、zcount=${cnt11}、渲染卡图=${imgs11.length} 张（rotate=${rot11}）；`
        + `fromslot-badge=${badges11.length} 个（sideways=${side11.length} / badge-done=${done11.length}）；`
        + `fromSlot 字段=${noFromSlot ? '无' : '仍有'}；`
        + `tapped 实测=${JSON.stringify(tapped11.map(c => ({ c: c.c, layer: c.layer, hasFromSlot: 'fromSlot' in c })))}`,
        pile11 && cnt11 === 2 && imgs11.length === 1 && rot11 === false
        && badges11.length === 0
        && !(zone11 || u.w.document).querySelector('#table .zone[data-zone="tapped"] .badge-sideways')
        && !(zone11 || u.w.document).querySelector('#table .zone[data-zone="tapped"] .badge-done')
        && noFromSlot,
        '横置是任意卡的通用摆放（规则 144-145），与「已行动」状态（499-506）无关；'
        + '来源格角标的唯一数据源 fromSlot 已被 v1.6 契约删除，留着就是编造一个不存在的格位');
    }

    /* DN-01 ダウン 的**写入口**（2026-12-09 补）：界面一直能显示 ダウン（`.dn` 角标），
       却没有任何入口设置/解除它 —— 服务端有 `down` op（mode=mark/clear/resolve），前端从不发送。
       后果：卡池里 113 张「造成ダウン」的卡、以及 FAQ 131-132「ダウン但**不**被破弃、留在场上」
       那个判例，手工桌面表示不出来。
       这里钉两件事：①场地菜单有三项且**标记/解除/兑现分开**（合成一个是替玩家决定「现在就破弃」）
       ②三项各自发对 mode。行为本身由 e2e 的 down 三态负责，这条只管「界面接上了没有」。 */
    {
      const appSrcDN = fs.readFileSync(path.join(WEBDIR, 'app.js'), 'utf8');
      const hasMenu = /标记「ダウン」/.test(appSrcDN) && /解除「ダウン」/.test(appSrcDN) && /兑现ダウン/.test(appSrcDN);
      const hasModes = /op:'down', mode:'mark'/.test(appSrcDN)
        && /op:'down', mode:'clear'/.test(appSrcDN)
        && /op:'down', mode:'resolve'/.test(appSrcDN);
      // 只有角色卡才给这三项（道具/场地卡没有 ダウン 概念）；P1 起还要求非 auto 隐藏态（manualHidden）
      const gatedByChar = /if \(isCharCard\(c\) && !manualHidden\) \{[\s\S]{0,700}?op:'down', mode:'mark'/.test(appSrcDN);


      chk('DN-01', 'ダウン 的界面写入口：菜单三项（标记/解除/兑现）分开，且各自发对 mode',
        '源码含三个标签 + 三个 mode；三项都在 isCharCard 分支内',
        `标签齐=${hasMenu}；mode 齐=${hasModes}；角色卡门控=${gatedByChar}`,
        hasMenu && hasModes && gatedByChar,
        '「标记」与「兑现」必须分开：效果造成的ダウン不一定立刻破弃，那是两个时点；'
        + '合成一个按钮等于替玩家决定了「现在就破弃」。'
        + '⚠️ 本条是**源码级**守门，只管「界面接上了没有」；'
        + 'ダウン 三态的行为正确性由 e2e 的 down 断言负责，op 名合法性由 e2e OPS-01 负责。'
        + '（曾想把右键菜单也纳入 DOM 断言，但本 boot 里造不出稳定的「场上有角色卡」前置，'
        + '硬造会让这条变成偶发假红 —— 宁可缩窄范围，也不写一条会骗人的断言）');
    }


    // 以前只有「已行动角色」给唤醒、横置卡不给 —— 现在两类卡都不给，因为唤醒只作用于 field 上 r=1 的角色。
    // v2.4（docs/17 §4.2）之后 130 宽只画顶张：**非顶张**必须走区上的「列表」快捷条逐张打开，
    // 所以下面按「顶张 = 直接右键卡图 / 其余 = 列表 → 点第 n 项」两条路径取菜单。
    // （旧写法只认 .cardimg，第 2 张永远找不到 → 菜单读到的是上一张的残留内容，等于空转。）
    {
      const tapZone16 = u.w.document.querySelector('#table .zone[data-zone="tapped"][data-seat="1"]');
      const menuOf = async (cid) => {
        const list16 = ((u.w.LyceeApp.getState().zones['1'] || {}).tapped) || [];
        const idx = list16.findIndex(c => c.c === cid);
        u.w.eval('closeModal()');
        await sleep(40);
        const im = Array.from((tapZone16 || u.w.document).querySelectorAll('.cardimg')).find(x => x.dataset.cid === cid);
        if (im) {
          im.dispatchEvent(new u.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: u.w }));
        } else {
          // 非顶张：点「列表」→ 打开第 idx 项（顺序 = cards 数组顺序）
          const btn = Array.from((tapZone16 || u.w.document).querySelectorAll('.pile-actions .pile-btn'))
            .find(b => b.textContent === '列表');
          btn && btn.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, view: u.w }));
          await sleep(160);
          const pick = u.w.document.querySelectorAll('#modalBox .peekcard')[idx];
          pick && pick.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, view: u.w }));
        }
        await sleep(160);
        const items = Array.from(u.w.document.querySelectorAll('#modalBox .mitem')).map(b => b.textContent);
        const title = (u.w.document.querySelector('#modalBox h3') || {}).textContent || '';
        u.w.eval('closeModal()');
        await sleep(60);
        return { items, title, idx, viaList: !im };
      };
      // P1：auto 模式下横置区菜单只剩只读提示；本条验的是手动桌面的普通搬运，先切手动、测完切回 auto。
      if (u.w.localStorage.getItem('lycee_auto_resolve') !== 'false') { click(u.w, '#btnAutoResolve'); await sleep(320); }
      const mChar = await menuOf('CH-0001');
      const mItem = await menuOf('IT-0044');
      // 变量名刻意叫 wakeupIn 而不是 warmupIn：v1.3 之前就是两个术语同名混用才写反的。
      const wakeupIn = m => m.items.some(t => /^唤醒/.test(t));
      const basicMove = m => m.items.some(t => /→ 场上（自动补空格位）/.test(t))
        && m.items.some(t => /→ 手牌/.test(t)) && m.items.some(t => /→ 墓地/.test(t));
      chk('L-U16', '横置区菜单：只有普通搬运，没有「唤醒/归位」',
        '角色与道具的菜单标题都写「横置区（卡效横置暂存）」；两者都不含以「唤醒」开头的项、不含「归位到」；'
        + '都保留「→ 场上（自动补空格位）/ → 手牌 / → 墓地」；「回合结束（重置唤醒计数）」也已移除',
        `角色标题=${JSON.stringify(mChar.title)}｜${JSON.stringify(mChar.items)}（顶张直连=${!mChar.viaList}）；`
        + `道具标题=${JSON.stringify(mItem.title)}｜${JSON.stringify(mItem.items)}（走列表=${mItem.viaList}，idx=${mItem.idx}）`,
        !wakeupIn(mChar) && !wakeupIn(mItem)
        && /横置区/.test(mChar.title) && /横置暂存/.test(mChar.title)
        && /横置区/.test(mItem.title) && /横置暂存/.test(mItem.title)
        && !mChar.items.some(t => /归位到/.test(t)) && !mItem.items.some(t => /归位到/.test(t))
        && basicMove(mChar) && basicMove(mItem)
        && !mChar.items.some(t => /回合结束/.test(t)) && !mItem.items.some(t => /回合结束/.test(t)),
        '唤醒（规则 990/997）的对象是「已行动のキャラ」＝field 上 r=1 的角色；'
        + '横置区的卡不占格位、也没有来源格，给它唤醒入口等于教玩家把一个不在场上的卡「摇回原格」');
      if (u.w.localStorage.getItem('lycee_auto_resolve') === 'false') { click(u.w, '#btnAutoResolve'); await sleep(900); }
    }

    // L-U12 空白格右键菜单（v1.2 S3）。`.slot-cell` 是 pointer-events:none，命中走 slotAt()，
    // 事件挂在**场地容器**上 —— 所以必须给容器派发带 clientX/clientY 的真实 contextmenu，
    // 直接给 .slot-cell 派发是测不到任何东西的（jsdom 也不计算 pointer-events）。
    stubTableRect(u.w);   // renderTable 之后保险起见重新打桩（坐标失真会让 slotAt 落空）
    await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0003', 'AR-0007'] });
    await u.w.LyceeApp.op({ op: 'draw', n: 2 });
    await sleep(200);
    {
      /* ⚠️ 本段测的是**手动桌面**的格子右键菜单（wire 必须是 move）。S-U05 的开关测试把本房间
         切成了 auto（服务端 mode 也随之同步），而 auto 模式下手牌上场必须走宣言（declare）——
         所以先把本地开关关掉，测完再开回来（L-U55 进来时必须仍是开的）。
         这不是放宽断言：本段的主题从头到尾就是「手动桌面这条路没被打断」。 */
      if (u.w.localStorage.getItem('lycee_auto_resolve') !== 'false') { click(u.w, '#btnAutoResolve'); await sleep(200); }
      const fieldZone = () => u.w.document.querySelector('#table .zone[data-zone="field"][data-seat="1"]');
      // 右键某个格位：坐标取格中心（#table rect 已打桩为 1600×900 ⇒ scale=1，视口坐标即桌面坐标）
      const ctxAt = async (slot) => {
        const [cx, cy] = centerOf('1', slot);
        const hit = u.w.eval(`JSON.stringify(slotAt(${cx},${cy}))`);
        fieldZone().dispatchEvent(new u.w.MouseEvent('contextmenu',
          { bubbles: true, cancelable: true, view: u.w, button: 2, clientX: cx, clientY: cy }));
        await sleep(180);
        return { box: u.w.document.querySelector('#modalBox'), hit, at: [cx, cy] };
      };
      // ① 空格右键 → 两个放卡按钮都在，且都可用
      const m1 = await ctxAt('H');
      const putChar1 = m1.box.querySelector('#slot-put-char');
      const putArea1 = m1.box.querySelector('#slot-put-area');
      const bothThere = !!putChar1 && !!putArea1 && !putChar1.disabled && !putArea1.disabled;

      // ② 点手牌里的卡 → 发出的 wire 必须带 slot 与 dstSeat（服务端只按 slot 校验占用）
      sent.length = 0;
      const card1 = m1.box.querySelector('#slotCards .peekcard');
      const cardsN1 = m1.box.querySelectorAll('#slotCards .peekcard').length;
      card1 && card1.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, view: u.w }));
      await sleep(250);
      const wire12 = sent.filter(o => o.op === 'move' && o.zone === 'field').pop();

      // ③ 的前置：确保 H 上真有角色。② 的 wire 已证明「手动菜单发的是 move」；
      // 这里用测试旁路把卡摆上去，避免把「操作是否被服务端接受」混进 ③ 的断言
      // （本段开头虽已切回 manual，但开关的 setMode 是异步 op，可能晚一拍才到达服务端）。
      const h12hand = (((u.w.LyceeApp.getState() || {}).zones || {})['1'] || {}).hand || [];
      const h12 = h12hand.find(c => c.c === 'CH-0003');
      if (h12) await u.w.LyceeApp.op({ op: 'move', ids: [h12.i], zone: 'field', slot: 'H' });
      await sleep(900);

      // ③ 该格已有角色 → 「上角色」必须为 disabled（真实浏览器根本派发不出 click；
      //    jsdom 的 dispatchEvent 会绕过 disabled，所以还要验 handler 自己挡了一道）
      const m2 = await ctxAt('H');
      const putChar2 = m2.box.querySelector('#slot-put-char');
      const snap2 = m2.box.querySelector('#slotCards').innerHTML;
      putChar2 && putChar2.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, view: u.w }));
      await sleep(150);
      const slotCards2 = m2.box.querySelector('#slotCards');
      const handlerSafe = !!putChar2 && slotCards2.innerHTML === snap2;   // 点了也不该切到「上角色」模式

      // ④ 手牌里没有该层的卡 → 给文字说明而不是一个空菜单（玩家右键只见空菜单会以为功能坏了）
      await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0003'] });
      await u.w.LyceeApp.op({ op: 'draw', n: 1 });
      await u.w.LyceeApp.op({ op: 'move', ids: [(u.w.LyceeApp.getState().zones['1'].hand[0] || {}).i], zone: 'field', slot: 'H' });
      await sleep(220);
      const m3 = await ctxAt('H');
      const hint3 = m3.box.querySelector('#slotCards .hint');
      const emptyHand = /手牌里没有这一层的卡/.test(hint3 ? hint3.textContent : '');

      chk('L-U12', '空白格右键菜单：两个放卡入口 + 占用置灰 + wire 带 slot/dstSeat',
        '空格右键出现 #slot-put-char / #slot-put-area；点手牌卡发出 {op:move, slot, dstSeat}；'
        + '该格已有角色时 #slot-put-char 为 disabled 且点了也不切换；手牌无该层卡时给出文字说明',
        `落点=${m1.hit}（${m1.at}）；两个入口=${bothThere}；手牌卡 ${cardsN1} 张，wire=${JSON.stringify(wire12)}；`
        + `已有角色时 put-char disabled=${putChar2 ? putChar2.disabled : 'n/a'}（handler 未切换=${handlerSafe}）；`
        + `空手牌提示=${hint3 ? JSON.stringify(hint3.textContent) : '无'}`,
        bothThere && !!wire12 && wire12.slot === 'H' && wire12.dstSeat === '1'
        && Array.isArray(wire12.ids) && wire12.ids.length === 1
        && !!putChar2 && putChar2.disabled === true && handlerSafe && emptyHand,
        '落点靠 slotAt() 在场地容器上算（.slot-cell 是 pointer-events:none），命中不了就会静默不弹菜单 —— 属旧版反复踩过的静默失效');
      u.w.eval('closeModal()');
      // 开关复原（本段开头关掉的），并等服务端把 room mode 切回 auto
      if (u.w.localStorage.getItem('lycee_auto_resolve') === 'false') { click(u.w, '#btnAutoResolve'); await sleep(200); }
    }

    // L-U13 S2 关系判定：直接问 window.LyceeRules.slotsRelated（纯几何，不依赖渲染）。
    // 判据全部来自官方配置例Ｂ（rule/lycee_verture_rule_text_all.txt 636-687）：
    //   屏幕自上而下 = ＡＢＣ相手DF / ＤＥＦ相手AF / ＧＨＩ自分AF / ＪＫＬ自分DF，ＡＤＧＪ·ＢＥＨＫ·ＣＦＩＬ 各为同列。
    // 口径（v3.0，docs/19 §3.1）：col/order/adj 三个集合**都含自己** —— 原文 643-672 的集合本就是整行/整列。
    //   高亮时剔掉自己那一格是渲染层的事，见 U-E06；这里的期望值写「含自己」的精确集。
    {
      const relOf = (seat, slot) => u.w.LyceeRules.slotsRelated(u.w.LyceeApp.getState(), seat, slot);
      const fmt = a => (a || []).map(x => x.seat + x.slot).join(',');
      const relH = relOf('1', 'H');
      // 相邻反验：我方 AF 中列的正前方是敌方 AF 中列（2H），且**不含任何斜对角**
      const adjHasFoeH = relH.adj.some(x => x.seat === '2' && x.slot === 'H');
      const Diag = ['1J', '1L', '2G', '2I'];      // 以 H 为心的四个斜对角
      const adjNoDiag = !relH.adj.some(x => Diag.includes(x.seat + x.slot));
      // DF 行的后方在桌外：J/K/L 的 adj 里一个敌方格都不能有
      const dfNoFoe = ['J', 'K', 'L'].every(s => relOf('1', s).adj.every(x => x.seat === '1'));
      // 同列 = 纵向 4 格：必须含「自己另一行的同列伙伴」（AF↔DF），只标敌方格会漏掉一半
      const colSelf = ['G', 'H', 'I'].every((s, i) => relOf('1', s).col.some(x => x.seat === '1' && x.slot === ['J', 'K', 'L'][i]));
      // 同序列（几何口径，v3.0）：ＡＢＣ／ＤＥＦ／ＧＨＩ／ＪＫＬ 各为**整行**，含自己 → 3 格。
      // 旧契约（v2）是「同行另两格」= 2 格；docs/19 §3.1 明确 col/order/adj **均含自己**，
      // 几何集合必须完整（集合运算、后来的 dir.*、跨格检索都要用）。减 self 是**渲染层**的事，
      // 由 U-E06 单独守护 —— 两层职责不重叠，所以这里按 v3.0 写精确集，不是放宽判定。
      const orderOK = fmt(relOf('1', 'H').order) === '1G,1H,1I'
        && ['G', 'H', 'I', 'J', 'K', 'L'].every(s => relOf('1', s).order.every(x => x.seat === '1'));
      // 镜像回归护栏：中列 H 的 2-c 与 c 恰好相等（2-1=1），只测 H 抓不出「忘记镜像」的回归。
      // 必须拿**非中列**做精确集断言：我方第 c 列对的是敌方第 2-c 列（我 G↔敌 I、我 I↔敌 G）。
      // 顺序是引擎口径的 rr 升序（相手DF → 自分DF），首项是对方那一格，末项是自己那一格。
      const mirrorOK = fmt(relOf('1', 'G').col) === '2L,2I,1G,1J' && fmt(relOf('1', 'I').col) === '2J,2G,1I,1L'
        && fmt(relOf('1', 'J').col) === '2L,2I,1G,1J' && fmt(relOf('1', 'L').col) === '2J,2G,1I,1L';
      chk('L-U13', 'S2 判定符合官方配置例Ｂ：相邻含正面对位格、不含对角；DF 无对位；同列 4 格含自己'
        + '（几何口径含自己 = v3.0 契约 docs/19 §3.1；渲染层减 self 由 U-E06 守护）',
        'H 的 adj 含 2H 且不含 1J/1L/2G/2I；J/K/L 的 adj 全是己方格；G/H/I 的 col 分别含 1J/1K/1L；'
        + 'H 的 order 精确为 1G,1H,1I（整行含自己）；非中列 col 精确为 2L,2I,1G,1J / 2J,2G,1I,1L（镜像列 + 含自己）',
        `H: adj=${fmt(relH.adj)}｜order=${fmt(relH.order)}｜col=${fmt(relH.col)}；`
        + `J=${fmt(relOf('1', 'J').adj)}｜K=${fmt(relOf('1', 'K').adj)}｜L=${fmt(relOf('1', 'L').adj)}；`
        + `G.col=${fmt(relOf('1', 'G').col)}｜I.col=${fmt(relOf('1', 'I').col)}｜镜像护栏=${mirrorOK}`,
        adjHasFoeH && adjNoDiag && dfNoFoe && colSelf && orderOK && mirrorOK,
        '相邻若漏掉正面对位格，「前后左右 1 格」的官方定义就少了一半；若把对角也算进来，'
        + '「相邻」效果会被错误放大到 8 邻域。⚠️ 本条的 col/order 是**几何查询**的返回值（含自己），'
        + '不等于桌面上点亮几格 —— 高亮少一格 self 是 U-E06 的事，别在这里把含自己改回去/改掉');
    }

    // L-U14 S5：撤销入口常驻 + 观战者只读水印（extras.js 是独立增强层，必须显式注入才在 DOM 里）
    {
      const sp = await boot({ extras: true });
      typeIn(sp.w, '#myName', '观众S5');
      typeIn(sp.w, '#joinRoom', rid);
      typeIn(sp.w, '#joinPass', roomMeta && roomMeta.hasPass ? 'pw123' : '');
      click(sp.w, '#btnJoin');
      await sleep(1000);
      const undo14 = sp.w.document.getElementById('btnUndo');
      const veil14 = sp.w.document.getElementById('specVeil');
      const veilCSS = ((/#specVeil\{([^}]*)\}/.exec(STYLE) || [])[1] || '');
      const veilHost = veil14 ? (veil14.parentElement || {}).id : '';
      chk('L-U14', 'S5：#btnUndo 常驻且带 .extras-undo；观战者 #specVeil 可见且 CSS 为 pointer-events:none',
        '顶栏 #btnUndo 存在、class 含 extras-undo（观战位仍保持 disabled，门禁没被增强层拆掉）；'
        + '观战视角 #specVeil 取消 hidden、含 .spec-tag、挂在 #tableWrap；style.css 的 #specVeil 写 pointer-events:none',
        `座位=${txt(sp.w, '#seatLabel').trim()}；btnUndo=${undo14 ? JSON.stringify(undo14.className) + ' disabled=' + undo14.disabled : 'missing'}；`
        + `specVeil=${veil14 ? `hidden=${veil14.hidden} host=#${veilHost} tag=${!!veil14.querySelector('.spec-tag')}` : 'missing'}；`
        + `CSS=${veilCSS.replace(/\s+/g, ' ').slice(0, 130)}`,
        !!undo14 && undo14.classList.contains('extras-undo') && undo14.disabled === true
        && !!veil14 && veil14.hidden === false && !!veil14.querySelector('.spec-tag') && veilHost === 'tableWrap'
        && /pointer-events\s*:\s*none/.test(veilCSS),
        '水印盖在 #table 之上，一旦能接收事件就会吃掉整片桌面的拖拽与右键 —— jsdom 不计算 pointer-events，'
        + '所以这条只能读 CSS 文本，不能靠 getComputedStyle');
      sp.dom.window.close();
    }

    // L-U15 CSS 三条关系通道互不覆盖：rel-order→border / rel-adj→outline / rel-col→box-shadow。
    // jsdom 不加载外链样式表（且不做布局），因此只能解析 style.css 文本 —— getComputedStyle 在这里恒为假阳性。
    {
      const ruleOf = cls => ((new RegExp('\\.slot-cell\\.' + cls + '\\s*\\{([^}]*)\\}').exec(STYLE) || [])[1] || '');
      const orderCSS = ruleOf('rel-order'), adjCSS = ruleOf('rel-adj'), colCSS = ruleOf('rel-col');
      const okOrder = /border-style\s*:/.test(orderCSS) && /border-color\s*:/.test(orderCSS)
        && !/\boutline/.test(orderCSS) && !/box-shadow/.test(orderCSS);
      const okAdj = /outline-width\s*:/.test(adjCSS) && /outline-style\s*:/.test(adjCSS) && /outline-color\s*:/.test(adjCSS)
        && !/\bborder/.test(adjCSS) && !/box-shadow/.test(adjCSS);
      const okCol = /box-shadow\s*:/.test(colCSS) && /inset/.test(colCSS)
        && !/\bborder/.test(colCSS) && !/\boutline/.test(colCSS);
      const noAutoPE = [orderCSS, adjCSS, colCSS].every(s => !/pointer-events\s*:\s*auto/.test(s));
      chk('L-U15', 'CSS 三条关系通道各占一条属性、互不覆盖，且都不写 pointer-events:auto',
        'rel-order 只动 border-*；rel-adj 只动 outline-*；rel-col 只动 box-shadow（inset）；三条规则都存在且都不含 pointer-events:auto',
        `order=${orderCSS.replace(/\s+/g, ' ').trim() || '（缺失）'}；adj=${adjCSS.replace(/\s+/g, ' ').trim() || '（缺失）'}；`
        + `col=${colCSS.replace(/\s+/g, ' ').trim().slice(0, 60) || '（缺失）'}；无 auto=${noAutoPE}`,
        !!orderCSS && !!adjCSS && !!colCSS && okOrder && okAdj && okCol && noAutoPE,
        '一格常同时命中 2~3 种关系：三者若抢同一条 CSS 属性，后写的会盖掉先写的，叠加后只剩一种高亮；'
        + '而 .slot-cell 一旦写 pointer-events:auto 就会吃掉格内卡片的拖拽');
    }

    /* ── L-U34 几何契约（docs/17 §2 冻结表）──
       期望值**逐字抄自 docs/17 §2**，刻意不读 ZR：读 ZR 就成了「常量等于自己」的恒真式，
       谁改 ZR 这条都绿。容差 ±2px 给 fit() 的缩放留口子；
       jsdom 没有布局引擎（getBoundingClientRect 恒为 0），所以这里读 app.js 写进 .zone 的内联
       left/top/width/height —— 浏览器排版用的就是同一组数字，只是再乘一次统一的 scale。 */
    {
      const EXP = {
        '1': { hand:[10,660,970,230],  tapped:[10,470,130,170],  exile:[170,470,130,170], decl:[330,470,650,170],
               field:[1010,470,420,420], deck:[1450,498,130,170], trash:[1450,692,130,170] },
        '2': { hand:[10,10,970,230],   tapped:[10,260,130,170],  exile:[170,260,130,170], decl:[330,260,650,170],
               field:[1010,10,420,420],  deck:[1450,232,130,170], trash:[1450,38,130,170] },
      };
      const TOL = 2;
      const bad = [];
      for (const p of ['1', '2']) for (const zn of Object.keys(EXP[p])) {
        const r = domRect(p, zn), e = EXP[p][zn];
        if (!r) { bad.push(`${p}.${zn}=缺失`); continue; }
        const got = [r.x, r.y, r.w, r.h];
        if (got.some((v, i) => !(Math.abs(v - e[i]) <= TOL))) bad.push(`${p}.${zn} DOM=${JSON.stringify(got)} ≠ ${JSON.stringify(e)}`);
      }
      chk('L-U34', '几何契约：14 区实地矩形 == docs/17 §2 冻结表（v2.4 横置/除外收窄 + 新增宣言区）',
        '逐项相等、容差 ±2px：hand 970×230（贴自己外框）、tapped/exile 各 130×170 并排靠中线、'
        + 'decl 650×170 紧接除外、field 420×420（列节距 140）且右移到 x=1010、deck/trash 130×170 同在右侧一列 x=1450',
        `不符=${bad.join('；') || '无'}`,
        bad.length === 0,
        'v2.4 把横置/除外从 470 收到 130、腾出的 650 给宣言区（docs/17 §2 的三段横向接力 10+130+30+130+30+650=980）；'
        + '只改常量不改渲染，或只改渲染不改常量，两种走法这里都会红');
    }

    /* ── L-U35 重叠互斥：14 区两两求交，正面积即失败（v2.4 加入 decl）── */
    {
      const keys = ['deck', 'trash', 'tapped', 'field', 'exile', 'hand', 'decl'];
      const all = [];
      for (const p of ['1', '2']) for (const zn of keys) {
        const r = domRect(p, zn);
        if (r) all.push({ k: `${p}.${zn}`, r });
      }
      const clash = [];
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
        const a = all[i].r, b = all[j].r;
        const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (w > 0 && h > 0) clash.push(`${all[i].k}↔${all[j].k} 交叠 ${w}×${h}`);
      }
      chk('L-U35', '重叠互斥：14 个区的 DOM 矩形两两求交，交叠面积必须为 0',
        '任意两区交集宽或高 ≤ 0（贴边不算重叠，正面积才算）',
        `可比矩形=${all.length} 个；交叠=${clash.join('；') || '无'}`,
        all.length === 14 && clash.length === 0,
        'v2.4 在左列塞进 650 宽的宣言区时最容易踩的就是「宣言区压手牌」「除外压横置」——'
        + '这两处恰好是 30px 缝撑出来的余量，肉眼在缩放后的桌面上看不出几像素的穿插');
    }

    /* ── L-U38 区域轴镜像（docs/16 §3.2）：v2.3 起区域层不再是点对称，而是上下轴镜像 ──
       读 DOM 内联样式而非 ZR 常量：只改常量不改渲染、或只改了一个座位，这里都会红。 */
    {
      const axisBad = [];
      for (const zn of ['deck', 'hand', 'trash', 'exile', 'field', 'tapped', 'decl']) {
        const a = domRect('1', zn), b = domRect('2', zn);
        if (!a || !b) { axisBad.push(`${zn}=缺失`); continue; }
        const want = [a.x, 900 - a.y - a.h, a.w, a.h];
        if (b.x !== want[0] || b.y !== want[1] || b.w !== want[2] || b.h !== want[3])
          axisBad.push(`${zn}: 1P=[${a.x},${a.y},${a.w},${a.h}] 2P=[${b.x},${b.y},${b.w},${b.h}] 应为 ${JSON.stringify(want)}`);
      }
      chk('L-U38', '区域轴镜像：七区逐区满足 2P = [x1, 900-y1-h1, w1, h1]（DOM 实测，含 decl）',
        'x 不变；y 为 900 减 1P 的 (y+h)；w/h 与 1P 相同；七区（含宣言区）全过',
        `不符=${axisBad.join('；') || '无'}`,
        axisBad.length === 0,
        'v2.3 把「双方手牌都在左、卡组墓地都在右」定死，横向早已同侧 —— 点对称判据在这里必然为假；'
        + '留着旧判据，改布局的人会以为自己写错了，又把区域摆回对角线');
    }

    /* ── L-U39 格位点对称保持（docs/16 §3.2 第二层）：区域改轴镜像，格位**必须**仍点对称 ── */
    {
      const slotOf = (seat, slot) => u.w.eval(`slotRect('${seat}','${slot}')`);
      const f1r = domRect('1', 'field');
      const fcx = f1r.x + f1r.w / 2;                 // 两座位 field 同 x，故横向也翻得动
      const bad = [];
      for (const s of ['G', 'H', 'I', 'J', 'K', 'L']) {
        const a = slotOf('1', s), b = slotOf('2', s);
        const want = [2 * fcx - a[0] - a[2], 900 - a[1] - a[3], a[2], a[3]];
        if (b[0] !== want[0] || b[1] !== want[1] || b[2] !== want[2] || b[3] !== want[3])
          bad.push(`${s}: 1P=${JSON.stringify([...a])} 2P=${JSON.stringify([...b])} 应为 ${JSON.stringify(want)}`);
      }
      // 语义护栏：中列 H 的 2-1=1 恒等于自己，测不出「忘了翻 colS」——必须拿非中列 G 比大小
      const g1 = slotOf('1', 'G'), g2 = slotOf('2', 'G');
      chk('L-U39', '格位点对称保持：1P 与 2P 同名格关于场地中心点对称（colS 翻转仍在）',
        `每格 slotRect('2',s) === [2*fcx-x1-w, 900-y1-h, w, h]（fcx=${fcx}）；且 1P.G.x < 2P.G.x`,
        `1P.G=${JSON.stringify([...g1])}；2P.G=${JSON.stringify([...g2])}；不符=${bad.join('；') || '无'}`,
        bad.length === 0 && g1[0] < g2[0],
        '区域改成轴镜像后最容易顺手把格位也改成轴镜像 —— 那样 1P 的 A 列会与 2P 的 A 列同侧，'
        + '「同列」「对位」效果全线错位（同列判定直接依赖 colS = seat==="1" ? col : 2-col）');
    }

    /* ── L-U40 手牌容量（docs/16 §9.5 第 10 条）：面积 ≥ 220000，且 n=7/10/20/30 时步长 ≥ 30、总宽 ≤ 970 ── */
    {
      const hr = domRect('1', 'hand');
      const area = hr ? hr.w * hr.h : 0;
      const ids = ['CH-0001', 'CH-0002', 'CH-0003', 'CH-0004', 'CH-0005', 'CH-0006'];
      const rows = [];
      let allOK = true;
      for (const n of [7, 10, 20, 30]) {
        await u.w.LyceeApp.op({ op: 'init', open: 0, cards: Array.from({ length: n }, (_, i) => ids[i % ids.length]) });
        // 服务端 draw 的 n 被钳在 20（server/api.php:741 `min((int)$op['n'], 20)`），
        // 一次发 n=30 只会抽到 20 张 —— 分批发，保证手牌真的到 n 张，否则测的是 20 张的步长。
        for (let left = n; left > 0; left -= 20) await u.w.LyceeApp.op({ op: 'draw', n: Math.min(20, left) });
        await sleep(200);
        const imgs = Array.from(u.w.document.querySelectorAll('#table .zone[data-zone="hand"][data-seat="1"] .cardimg'));
        const boxes = imgs.map(im => ({
          l: parseFloat(String(im.style.left).replace('px', '')),
          w: parseFloat(String(im.style.width).replace('px', '')),
        }));
        const lefts = boxes.map(b => b.l);
        let step = boxes.length > 1 ? Infinity : 0;
        for (let i = 1; i < lefts.length; i++) step = Math.min(step, lefts[i] - lefts[i - 1]);
        const minL = lefts.length ? Math.min(...lefts) : 0;
        const maxR = boxes.length ? Math.max(...boxes.map(b => b.l + b.w)) : 0;
        const totalW = maxR - minL;
        const ok = imgs.length === n && step >= 30 && totalW <= 970 && maxR <= (hr ? hr.w : 970);
        if (!ok) allOK = false;
        rows.push(`n=${n}: 卡${imgs.length}张 步长=${step === Infinity ? '-' : Math.round(step * 10) / 10} 总宽=${Math.round(totalW)} 右缘=${Math.round(maxR)}/${hr && hr.w}`);
      }
      chk('L-U40', '手牌容量：面积 ≥ 220000，且 n=7/10/20/30 时步长 ≥ 30、总宽 ≤ 970',
        'hand.w * hand.h >= 220000；每档 n 下手牌渲染张数正确、相邻卡步长 ≥ 30px、占宽 ≤ 970 且不越出手牌区',
        `手牌区=${JSON.stringify(hr)} 面积=${area}；${rows.join('；')}`,
        area >= 220000 && allOK,
        '手牌 840→970 是把卡组让出的 130 横向预算吃回来（docs/16 §9.1）：步长掉回 30 以下会叠成一坨，'
        + '总宽超 970 又会被区边框裁掉尾巴 —— 两头都得卡住；n=30 正好踩在 step=30 的兜底线上（968 ≤ 970）');
    }

    /* ── L-U41 卡组/墓地尺寸 === 一个场地格子（docs/16 §9.1 / §9.5 第 8 条）──
       Master 原话「卡组墓地宽度跟场面格子一样就行」：130×170 就是 CELL_W×CELL_H。
       只比 deck 自己不够 —— 若有人只改了 deck 忘了 trash，两区高度会错开、竖栏断裂，所以 deck.w === trash.w 也要卡。 */
    {
      const CELL_W = 130, CELL_H = 170;
      const bad = [];
      const txt = [];
      for (const p of ['1', '2']) {
        const d = domRect(p, 'deck'), t = domRect(p, 'trash');
        if (!d || !t) { bad.push(`${p}=缺失`); continue; }
        if (d.w !== CELL_W || d.h !== CELL_H) bad.push(`${p}.deck=${d.w}×${d.h} ≠ ${CELL_W}×${CELL_H}`);
        if (t.w !== CELL_W || t.h !== CELL_H) bad.push(`${p}.trash=${t.w}×${t.h} ≠ ${CELL_W}×${CELL_H}`);
        if (d.w !== t.w) bad.push(`${p} deck.w=${d.w} ≠ trash.w=${t.w}`);
        txt.push(`${p}: deck=${d.w}×${d.h} trash=${t.w}×${t.h}`);
      }
      chk('L-U41', '卡组/墓地尺寸 === 一个场地格子（130×170），且 deck.w === trash.w',
        '两座位 deck.w === 130 && deck.h === 170；trash 同尺寸；deck.w === trash.w',
        `${txt.join('；')}；不符=${bad.join('；') || '无'}`,
        bad.length === 0,
        'v2.3 的 260 宽是两倍格子宽，卡面被拉成扁条、标签与计数挤在一行；'
        + '收窄到 CELL_W 后与场地格同宽，视觉上「卡组就是摞起来的一摞格子」——'
        + '尺寸漂移不会让任何重叠检查变红（130 只会更小），必须单独卡死');
    }

    /* ── L-U42 两座位 deck/trash 仍在 field 右侧（docs/16 §9.3 / §9.5 第 9 条）──
       本作同侧观屏：「各自的右手边」= 屏幕右手边。2P 的卡组不许翻到左边 ——
       翻过去就与 2P 自己 970 宽的手牌抢同一块地方（10 + 970 已到 980，2P 手牌从 x=10 起）。 */
    {
      const bad = [];
      const txt = [];
      for (const p of ['1', '2']) {
        const f = domRect(p, 'field'), d = domRect(p, 'deck'), t = domRect(p, 'trash');
        if (!f || !d || !t) { bad.push(`${p}=缺失`); continue; }
        const edge = f.x + f.w;
        if (!(d.x > edge)) bad.push(`${p}.deck.x=${d.x} ≤ field右界 ${edge}`);
        if (!(t.x > edge)) bad.push(`${p}.trash.x=${t.x} ≤ field右界 ${edge}`);
        txt.push(`${p}: field右界=${edge} deck.x=${d.x} trash.x=${t.x}`);
      }
      chk('L-U42', '两座位 deck/trash 仍在 field 右侧（x > field.x + field.w）',
        '1P 与 2P 的 deck.x、trash.x 均严格大于各自 field.x + field.w',
        `${txt.join('；')}；不符=${bad.join('；') || '无'}`,
        bad.length === 0,
        '区域层是上下轴镜像（x 不翻），照理 deck 天然还在右边；但「顺手把 2P 改成点对称」是这类布局最常见的一步错手 ——'
        + '点对称会把 2P 卡组甩到左上，与 2P 手牌 970 宽正面抢位，而 L-U35 的重叠检查要等两者真重叠才有反应');
    }

    /* ── L-U43 / L-U44 宣言区渲染（docs/17 §4.4，web/decl.js）──
       状态一律走**真实 op** 造（declAdd 造幻影、declCost 挂费用卡）：往内部 S 里塞假数据只能证明
       「渲染函数能画一个对象」，证明不了「服务端吐出来的字段能画出来」—— 而 dq/g/ref 正是服务端给的。
       ⚠️ 槽位数是**恒定 5 条**（650 ÷ 130），不是「几条幻影就几个槽」：空槽也必须画出来，
       否则玩家看不到「这条连锁可以放费用卡」。所以 L-U44 判的是「5 个槽里恰有 2 个带 .has，且编号为 1 和 2」。 */
    {
      await u.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002', 'CH-0003'] });
      await u.w.LyceeApp.op({ op: 'draw', n: 3 });
      await sleep(180);
      const stD = u.w.LyceeApp.getState().zones['1'];
      const idPh = (stD.hand.find(c => c.c === 'CH-0001') || {}).i;
      const idCo = (stD.hand.find(c => c.c === 'CH-0002') || {}).i;
      const idPh2 = (stD.hand.find(c => c.c === 'CH-0003') || {}).i;
      await u.w.LyceeApp.op({ op: 'move', ids: [idPh], zone: 'field', slot: 'G' });
      await u.w.LyceeApp.op({ op: 'declAdd', id: idPh });
      await sleep(200);
      const seqD = (((u.w.LyceeApp.getState().zones['1'] || {}).decl || [])[0] || {}).dq;
      await u.w.LyceeApp.op({ op: 'declCost', seq: seqD, ids: [idCo] });
      await sleep(300);

      const dz = u.w.document.querySelector('#table .zone.decl-zone[data-zone="decl"][data-seat="1"]');
      const dzSlots = dz ? dz.querySelectorAll('.decl-slot') : [];
      const dzHas = dz ? dz.querySelectorAll('.decl-slot.has') : [];
      const dzPh = dz ? dz.querySelectorAll('.decl-phantom') : [];
      const dzCo = dz ? dz.querySelectorAll('.decl-cost') : [];
      // 幻影与费用卡必须落在**同一个** .has 槽里 —— 分到两个槽就说明按 dq 分组错了
      const dzHasSlot = dz ? dz.querySelector('.decl-slot.has') : null;
      const phInSlot = dzHasSlot ? dzHasSlot.querySelectorAll('.decl-phantom').length : -1;
      const coInSlot = dzHasSlot ? dzHasSlot.querySelectorAll('.decl-cost').length : -1;
      const coId = dzCo[0] ? String(dzCo[0].dataset.cardid) : '';
      const phPE = dzPh[0] ? String(dzPh[0].style.pointerEvents || '') : '';
      chk('L-U43', '宣言区渲染：.decl-* 容器存在、有槽；同一条连锁的幻影 + 费用卡落在同一个槽里',
        'declAdd + declCost 之后，桌面出现 .zone.decl-zone[data-zone="decl"][data-seat="1"]；'
        + '槽数 ≥ 1；恰有 1 个 .decl-slot.has；该槽里同时有 1 个 .decl-phantom 与 1 个 .decl-cost；'
        + '费用卡带 data-cardid === 该卡实例 id；幻影 pointer-events:none（不可拖）',
        `容器=${!!dz}；槽 ${dzSlots.length} 个（.has=${dzHas.length}）；幻影 ${dzPh.length} 个、费用卡 ${dzCo.length} 个；`
        + `同槽内=${phInSlot} 幻影 /${coInSlot} 费用卡；费用卡 data-cardid=${JSON.stringify(coId)}（期望 ${idCo}）；`
        + `幻影 pointer-events=${JSON.stringify(phPE)}`,
        !!dz && dz.dataset.seat === '1' && dzSlots.length >= 1 && dzHas.length === 1
        && dzPh.length === 1 && dzCo.length === 1 && phInSlot === 1 && coInSlot === 1
        && coId === String(idCo) && phPE === 'none',
        '幻影 pointer-events:none 是硬要求：它不是真卡，能拖就等于凭空复制一张（服务端会拒，但玩家会以为卡丢了）；'
        + '而费用卡必须可拖（撤回手牌/墓地），所以两者必须靠 class 区分而不是靠位置猜');

      // L-U44：再挂一条连锁（dq=2），验证「编号」与「槽位」对得上
      await u.w.LyceeApp.op({ op: 'move', ids: [idPh2], zone: 'field', slot: 'H' });
      await u.w.LyceeApp.op({ op: 'declAdd', id: idPh2 });
      await sleep(300);
      const dz44 = u.w.document.querySelector('#table .zone.decl-zone[data-zone="decl"][data-seat="1"]');
      const has44 = dz44 ? Array.from(dz44.querySelectorAll('.decl-slot.has')) : [];
      const nums44 = has44.map(sl => {
        const n = sl.querySelector('.decl-num');
        return n ? (String(n.textContent || '').match(/\d+/) || [''])[0] : '';
      });
      const declState44 = ((u.w.LyceeApp.getState().zones['1'] || {}).decl || []).map(c => c.dq);
      // 服务端 decl 此刻 = [幻影 dq1, 费用卡 dq1, 幻影 dq2]，所以比的是**去重后的序号集合**，
      // 不是条数（条数 3 反而说明 declCost 的那张费用卡也落在第 1 条连锁上，是对的）。
      const dqSet44 = [...new Set(declState44)].sort();
      chk('L-U44', '连锁编号：两条幻影（dq=1,2）→ 5 个槽里恰有 2 个 .has，编号分别是 1 与 2',
        '宣言区恒有 5 个 .decl-slot（650÷130，空槽也要画出来才看得见哪条能放费用卡）；'
        + '带 .has 的槽恰 2 个，槽内 .decl-num 文本分别含「1」与「2」；服务端 decl 里出现的 dq 集合为 {1,2}',
        `槽数=${dz44 ? dz44.querySelectorAll('.decl-slot').length : '无'}；.has=${has44.length} 个；`
        + `编号=${JSON.stringify(nums44)}；服务端 dq=${JSON.stringify(declState44)}（去重=${JSON.stringify(dqSet44)}）`,
        !!dz44 && dz44.querySelectorAll('.decl-slot').length === 5 && has44.length === 2
        && JSON.stringify(nums44) === JSON.stringify(['1', '2'])
        && JSON.stringify(dqSet44) === JSON.stringify([1, 2]),
        '连锁编号是玩家自行逆序处理（0602 步骤 7）的唯一依据：本作不做自动排序，'
        + '编号一旦与槽位错开，玩家会按错的顺序结算');
    }

    /* ── L-U55 带「コストとして宣言する」卡面文本的卡拖进宣言区付费位 → 必须先问「使用 / 作为费用支付」（T-023）──
       Master 报告的场景：EV-0656 既能被「使用」（抽 1 张），也能当登场宣言的费用；
       以前拖到槽上被无条件压成 declCost，玩家无从表达意图。
       触发判据是**卡面文本**（`/コスト\s*として宣言する/`），不是卡类型 —— 全库 241 张，
       按层分散 CH 185 / EV 31 / IT 19 / AR 6（角色卡也会命中，这是对的）；而 EV-0292「乱入」原文是
       「コストとして宣言**されている**…」，正则必须以「する」收尾，否则会把它一起误伤。
       ⚠️ 两点不能省：
         1) 状态一律走真实 op；而 init 会整块重装座位 —— L-U43/U44 造的两条连锁会跟着没掉，
            所以这里必须自己用 move + declAdd 重建，否则 hitTest 只返回 seq:null（空槽），
            二选一那条分支根本走不到（= 假绿）。
         2) 手牌顺序会被服务端 shuffle 打乱，不能取「第一张手牌」，要按 dataset.cid 精确取卡。 */
    {
      // 手动模式的路径：自动结算开启时手牌→宣言区走 chain declare，不再有「使用 / 作为费用支付」二选一。
      // v4.0 默认开（AGENTS.md §0），所以本段必须先**显式关掉**再重建它要的那套 decl 连锁
      // ——顺序不能反：下面的 init 会把 decl 清空，关开关必须放在它前面。
      click(u.w, '#btnAutoResolve');
      await sleep(120);
      const EV55 = 'EV-0656';      // 命中：eff 里有「コストとして宣言する」
      const CH55 = 'CH-0003';      // 未命中：干净角色卡，用来自证「不弹窗、直接 declCost」
      await u.w.LyceeApp.op({ op: 'init', open: 0, cards: [EV55, EV55, EV55, 'CH-0001', 'CH-0002', CH55] });
      await u.w.LyceeApp.op({ op: 'draw', n: 6 });
      await sleep(180);
      const st55 = u.w.LyceeApp.getState().zones['1'];
      const idC1 = (st55.hand.find(c => c.c === 'CH-0001') || {}).i;
      const idC2 = (st55.hand.find(c => c.c === 'CH-0002') || {}).i;
      await u.w.LyceeApp.op({ op: 'move', ids: [idC1], zone: 'field', slot: 'G' });
      await u.w.LyceeApp.op({ op: 'declAdd', id: idC1 });
      await u.w.LyceeApp.op({ op: 'move', ids: [idC2], zone: 'field', slot: 'J' });
      await u.w.LyceeApp.op({ op: 'declAdd', id: idC2 });
      await sleep(300);

      // jsdom 无布局：坐标按 ZR['1'].decl = [330,470,650,170] 手算。
      // 槽从 top:18 起、≤5 条时每条固定 130 宽 → 第 k 条槽中心 x = 330 + 130(k-1) + 65
      const slotX55 = k => 330 + 130 * (k - 1) + 65;
      const slotY55 = 470 + 18 + (170 - 18) / 2;
      const handImg55 = cid => u.w.document.querySelector('#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cid="' + cid + '"]');
      const evLeft55 = () => u.w.document.querySelectorAll('#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cid="' + EV55 + '"]').length;
      const items55 = () => Array.from(u.w.document.querySelectorAll('#modalBox .mitem'));
      const modalOpen55 = () => u.w.document.querySelector('#modal').hidden === false;
      const clickBtn55 = re => {
        const b = items55().find(x => re.test(x.textContent));
        if (b) b.dispatchEvent(new u.w.MouseEvent('click', { bubbles: true, cancelable: true, view: u.w }));
        return !!b;
      };

      // ① 命中的卡拖到第 1 条连锁槽（有内容）→ 必须弹二选一
      sent.length = 0;
      const evId1 = handImg55(EV55) ? String(handImg55(EV55).dataset.cardid) : '';
      if (handImg55(EV55)) await dragCardTo(u.w, handImg55(EV55), slotX55(1), slotY55);
      const popShown = modalOpen55();
      const labels55 = items55().map(b => b.textContent);
      const twoChoice = labels55.length >= 2
        && labels55.some(t => /使用这张卡/.test(t)) && labels55.some(t => /作为费用支付/.test(t));

      // ② 点「作为费用支付」→ declCost(seq:1, 同一张卡)，且**此刻不得结算抽 1**
      //    （抽 1 属于「宣言已成立/已支付」的效果，要等「确认支付」才该发生 —— 提前抽等于白送一张）
      const clickedCost = clickBtn55(/作为费用支付/);
      await sleep(300);
      const cost55 = sent.filter(o => o.op === 'declCost').pop();
      const noMoveWithCost = !sent.some(o => o.op === 'move' || o.op === 'draw');
      const costOk = !!cost55 && cost55.seq === 1
        && JSON.stringify(cost55.ids) === JSON.stringify([Number(evId1)]) && noMoveWithCost;

      // ③ 再拖一张命中卡、点「使用」→ wire = move:trash 紧跟 draw:1（EV-0656 的「抽 1」必须自动结算）；
      //    仍不得发 declCost / declAdd（卡不进宣言区、不补幻影）
      const left55 = evLeft55();
      sent.length = 0;
      if (handImg55(EV55)) await dragCardTo(u.w, handImg55(EV55), slotX55(1), slotY55);
      const clickedUse = clickBtn55(/使用这张卡/);
      await sleep(450);
      const wire55 = sent.map(o => o.op + (o.zone ? ':' + o.zone : '') + (o.n ? '×' + o.n : ''));
      const useOk = sent.length === 2
        && sent[0].op === 'move' && sent[0].zone === 'trash'
        && sent[1].op === 'draw' && sent[1].n === 1
        && !sent.some(o => o.op === 'declCost' || o.op === 'declAdd');

      // ④ 空槽（第 5 条，没有连锁）→ 命中卡只给「使用」一项，不给「费用」
      sent.length = 0;
      if (handImg55(EV55)) await dragCardTo(u.w, handImg55(EV55), slotX55(5), slotY55);
      const emptyLabels55 = items55().map(b => b.textContent);
      const emptyOk = modalOpen55() && emptyLabels55.length === 1 && /使用这张卡/.test(emptyLabels55[0] || '');
      clickBtn55(/使用这张卡/);
      await sleep(300);

      // ⑤ 反证：**未命中**的卡（CH-0003）拖到同一个槽 → 不弹窗、直接 declCost（不能把付费流程也拦一道）
      sent.length = 0;
      const chId55 = handImg55(CH55) ? String(handImg55(CH55).dataset.cardid) : '';
      if (handImg55(CH55)) await dragCardTo(u.w, handImg55(CH55), slotX55(1), slotY55);
      const plainNoPop = !modalOpen55();
      const plainCost55 = sent.filter(o => o.op === 'declCost').pop();
      const plainOk = plainNoPop && !!plainCost55 && plainCost55.seq === 1
        && JSON.stringify(plainCost55.ids) === JSON.stringify([Number(chId55)]);

      chk('L-U55', '卡面含「コストとして宣言する」的卡拖进宣言区付费位 → 弹「使用 / 作为费用支付」二选一；未命中的卡不弹窗',
        '拖 EV-0656 到第 1 条连锁槽：① #modal 打开且 .mitem ≥ 2（同时含「使用这张卡」与「作为费用支付」）；'
        + '② 点「作为费用支付」→ wire 有 {op:"declCost", seq:1, ids:[该卡实例]}，且此刻不发 move、也不发 draw（抽 1 要等确认支付）；'
        + '③ 再拖一张点「使用」→ wire = {op:"move", zone:"trash"} 紧跟 {op:"draw", n:1}（EV-0656 的抽 1 自动结算），'
        + '且没有 declCost、没有 declAdd；'
        + '④ 拖到**空槽**（无连锁的第 5 槽）→ 只有 1 个选项（使用），不给「费用」；'
        + '⑤ 反证：未命中的 CH-0003 拖到同一槽 → #modal 不打开、直接发 declCost',
        `重建后手牌命中卡=${left55} 张；①弹窗=${popShown} 选项=${JSON.stringify(labels55)}；`
        + `②点费用=${clickedCost} wire=${JSON.stringify(cost55 || null)} 无 move=${noMoveWithCost}；`
        + `③点使用=${clickedUse} wire=${JSON.stringify(wire55)}；④空槽选项=${JSON.stringify(emptyLabels55)}；`
        + `⑤CH-0003 不弹窗=${plainNoPop} wire=${JSON.stringify(plainCost55 || null)}`,
        popShown && evId1 !== '' && twoChoice && clickedCost && costOk && clickedUse && useOk && emptyOk
        && chId55 !== '' && plainOk,
        '这条卡的是「两种意图不能压成一个动作」：同一张卡拖到付费位既可能是当费用、也可能是使用 —— '
        + '前者停在第 N 条连锁的费用位（decl），后者只进墓地（trash）。'
        + '「使用」若顺手发 declAdd 补幻影，卡在宣言区又「停那儿」了，与「使用」相反；'
        + '若仍发 declCost 则根本没离开费用位。压成一个动作后玩家没法表达意图，错了只能靠 undo，而 undo 只回退一步。'
        + '⑤ 是反向护栏：判据一旦写宽（比如用 /コストとして宣言/ 命中了 EV-0292 乱入那种引用句），'
        + '普通角色卡的每次付费都会被多拦一道，属于「弹窗疲劳」，必须有反证钉住；'
        + '④ 那半条则防「二选一弹窗顺手把只有一条路的情况也拦一下」：空槽挂不上费用，多给一个点不动的按钮等于无意义确认');
    }

    /* ── L-U45 双击名单（docs/17 §4.3）──
       jsdom 派发 dblclick 极不可靠（需要同一元素上两次 click 的时序 + 坐标命中），
       所以直接断言**源码里的白名单常量**：它才是「哪些区双击会开列表」的唯一事实来源。
       deck 必须在名单外 —— 卡组不能随便翻（只留「查看顶 5 张」的私有 peek）。 */
    {
      const appSrc45 = SRC['app.js'] || '';
      const body45 = ((/DBL_LIST_ZONES\s*=\s*\{([^}]*)\}/.exec(appSrc45) || [])[1] || '');
      const keys45 = (body45.match(/([A-Za-z_$][\w$]*)\s*:\s*1/g) || []).map(s => s.split(':')[0].trim()).sort();
      const want45 = ['decl', 'exile', 'tapped', 'trash'];
      chk('L-U45', '双击名单 DBL_LIST_ZONES = trash/exile/tapped/decl，且**不含 deck**',
        `白名单常量恰为 ${JSON.stringify(want45)}；deck 不在其中（卡组只在右键菜单里「查看顶/底」，双击不翻）`,
        `源码片段=${JSON.stringify(body45.trim().slice(0, 80))}；解析出的键=${JSON.stringify(keys45)}`,
        JSON.stringify(keys45) === JSON.stringify(want45) && keys45.indexOf('deck') < 0,
        '卡组是私密区：双击就整摞翻开等于把「只能看顶 5 张」的规则护栏拆了（0603 步骤 / 1180 附近）');
    }

    /* ── L-U46 四区同尺寸 + 宣言区宽度（docs/17 §2 / §6 判据 2-3）──
       直接读 ZR 常量（这里就是要验常量本身，L-U34 已经从 DOM 侧验过一遍渲染结果）。 */
    {
      const ZR46 = JSON.parse(u.w.eval('JSON.stringify(ZR)'));
      const bad46 = [];
      for (const p of ['1', '2']) {
        for (const zn of ['tapped', 'exile', 'deck', 'trash']) {
          const r = ZR46[p][zn];
          if (!r || r[2] !== 130 || r[3] !== 170) bad46.push(`${p}.${zn}=${JSON.stringify(r)}`);
        }
        if (!ZR46[p].decl || ZR46[p].decl[2] !== 650) bad46.push(`${p}.decl 宽=${ZR46[p].decl && ZR46[p].decl[2]} ≠ 650`);
      }
      chk('L-U46', '四区同尺寸：tapped/exile/deck/trash 均为 [*,*,130,170]；宣言区宽 650',
        '两座位的 tapped/exile/deck/trash 宽 130、高 170（= 一个场地格子）；decl 宽恰 650（= 5 × 130 条连锁槽）',
        `尺寸=${['1', '2'].map(p => `${p} ` + ['tapped', 'exile', 'deck', 'trash'].map(zn => `${zn}=${(ZR46[p][zn] || []).slice(2).join('×')}`).join(' ')
          + ` decl=${(ZR46[p].decl || []).slice(2).join('×')}`).join('；')}；不符=${bad46.join('；') || '无'}`,
        bad46.length === 0,
        '650 / 130 = 5：宣言区的宽度**派生自**连锁槽数，两边一旦脱钩（比如宽 640）第五条连锁就会溢出，'
        + '而溢出只会盖住手牌，不会有任何重叠检查报警');
    }
  }

  /* ─────── L-U17~L-U20 · v1.3 回合面包屑 / [T] 支付入口 / 禁止自动抽牌 / 重绘幂等 ───────
     单独开一个块：前半个 L 段（L-U01~L-U16）是 v1.0~v1.2 的存量验收，
     这四条全部是 v1.3 才落地的 P1-A 面包屑与 P1-B 代償入口，合在一起会分不清是哪一轮的需求在红。 */
  {
    // 新开一个房间：前面 L-U11/L-U12 已把 rmU 的桌面改得面目全非，回合流程必须从干净开局跑。
    // 并且必须 boot({extras:true}) —— 真实 index.html 里 extras.js 与 rules.js **同时**在场，
    // 「#turnBar 只有一条」正是在这层叠场景下才会翻车的点。
    const rmV = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UIv13', name: 'QA-v13回合', pass: '' }),
    })).json();
    roomsCreated[rmV.room] = true;
    const v = await boot({ extras: true });
    stubTableRect(v.w);
    const sent = tapOps(v.w);
    v.w.eval(`me = {seat:'1', token:'${rmV.token}', room:'${rmV.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1100);

    // [T] 角标只对「效果文里带 [T] 的角色」画：CH-0004 的 eff 里有 [T]，CH-0001 没有（天然对照组）。
    // ⚠️ init 会洗牌。原写法「8 张抽 6 张」是**反的**：剩 2 张留在牌堆，CH-0004 有 2/8=25% 概率抽不到，
    //    后面角标/菜单/入横置区断言全线落空 —— 这就是 L-U18 偶发假红（4 次跑 2 次红）的根因。
    //    → 抽满 8 张，并把「取不到 idT」做成硬失败，不许静默降级成空断言。
    await v.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0004', 'CH-0001', 'IT-0001', 'CH-0002', 'CH-0003', 'AR-0001', 'CH-0005', 'CH-0006'] });
    await v.w.LyceeApp.op({ op: 'draw', n: 8 });
    await sleep(300);
    const idT = (v.w.LyceeApp.getState().zones['1'].hand.find(c => c.c === 'CH-0004') || {}).i;
    if (!idT) throw new Error('L-U18 前置失败：抽满 8 张后 CH-0004 仍不在手牌（洗牌逻辑变了？）');
    await v.w.LyceeApp.op({ op: 'move', ids: [idT], zone: 'field', slot: 'G' });
    await sleep(400);

    const qa = s => Array.from(v.w.document.querySelectorAll(s));
    const barN = () => v.w.document.querySelectorAll('#turnBar').length;
    const phaseN = () => v.w.document.querySelectorAll('.turn-phase').length;
    const curN = () => v.w.document.querySelectorAll('.turn-phase-cur').length;
    const tpNow = () => (v.w.LyceeApp.getState().turn || {}).tp;
    const seatNow = () => (v.w.LyceeApp.getMe() || {}).seat;
    const passBtn = () => v.w.document.getElementById('btnTurnPass');
    const snapTurn = () => ({
      bar: barN(), phase: phaseN(), cur: curN(), tp: tpNow(), seat: seatNow(),
      dis: (passBtn() || {}).disabled,
    });
    const A = snapTurn();          // TP 视角（新房间默认 tp='1'，me.seat='1'）

    /* ── L-U18 [T] 支付入口两种形态 ── */
    // jsdom 不计算 pointer-events 也不做布局 ⇒ 只能读**内联 style**（rules.js 显式写在元素上的那两个值）
    const badgeOn = qa('#table .pay-t').find(e => !e.classList.contains('pay-t-off'));
    const peOn = badgeOn ? badgeOn.style.pointerEvents : '';
    const curOn = badgeOn ? badgeOn.style.cursor : '';
    const badgeOnCount = qa('#table .pay-t').length;

    // 形态②：右键菜单里的「支付 [T]」（必须在把角色付掉**之前**取：付完这一项会换成「唤醒」）
    // ⚠️ 场地卡图只写 data-cardid（实例 id），**不写** data-cid（卡号）—— 后者只有手牌/横置区的卡图才有。
    //    用卡号去匹配会静默找不到卡 → 菜单为空 → 「菜单里没有 [T] 项」这种假红根本查不出真问题。
    const imgT = qa('#table .zone[data-zone="field"][data-seat="1"] .cardimg').find(x => x.dataset.cardid === String(idT));
    imgT && imgT.dispatchEvent(new v.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(220);
    const menu18 = qa('#modalBox .mitem').map(b => b.textContent);
    const payItem = menu18.find(t => /^支付 \[T\]/.test(t)) || '';
    v.w.eval('closeModal()');
    await sleep(80);

    // 形态①的 handler：点角标必须真的发出 {op:'pay', ids:[...]}
    sent.length = 0;
    badgeOn && badgeOn.dispatchEvent(new v.w.MouseEvent('click', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(900);
    const payWire = sent.filter(o => o.op === 'pay').pop();

    // 支付后的三个观测点（v1.6 契约 docs/13 §3.1）：卡**不出 field**、r=1、卡图 rotate(90deg)、角标变灰
    await sleep(250);
    const st18 = v.w.LyceeApp.getState();
    const field18 = ((st18.zones['1'] || {}).field || []).find(c => c.i === idT) || null;
    const inTapped = !!(st18.zones['1'].tapped || []).find(c => c.i === idT);
    const imgAfter = qa('#table .zone[data-zone="field"][data-seat="1"] .cardimg').find(x => x.dataset.cardid === String(idT));
    const tfAfter = imgAfter ? String(imgAfter.style.transform || '') : '';
    const badgeOff = v.w.document.querySelector('#table .pay-t-off');
    const peOff = badgeOff ? badgeOff.style.pointerEvents : '';
    const offCount = qa('#table .pay-t-off').length;

    chk('L-U18', '[T] 支付＝原地旋转：卡仍在 field、r=1、卡图 rotate(90deg)、角标变 .pay-t-off 不可点',
      '① 场地上带 [T] 的角色有 .pay-t 角标，内联 pointer-events="auto"、cursor="pointer"，'
      + '且点击真的发出 {op:"pay", ids:[卡实例 id]}（不是死按钮）；'
      + '② 同一张卡的右键菜单里有「支付 [T]（使用代价…）」；'
      + '③ 付完之后卡**仍在 field 且 r===1**（不是搬去横置区）、卡图 style.transform 为 rotate(90deg)、'
      + '角标变 .pay-t-off 且内联 pointer-events="none"（规则 1289：已行动的卡不能再付）',
      `①角标：CH-0004 实例 id=${idT}、.pay-t 共 ${badgeOnCount} 个（可点 ${!!badgeOn}）、`
      + `pointer-events=${JSON.stringify(peOn)}、cursor=${JSON.stringify(curOn)}、点击 wire=${JSON.stringify(payWire)}；`
      + `②菜单=${JSON.stringify(menu18)}；`
      + `③仍在field=${!!field18}、r=${field18 ? field18.r : '-'}、进横置区=${inTapped}、`
      + `卡图transform=${JSON.stringify(tfAfter)}、.pay-t-off ${offCount} 个、pointer-events=${JSON.stringify(peOff)}`,
      !!badgeOn && peOn === 'auto' && curOn === 'pointer'
      && !!payWire && Array.isArray(payWire.ids) && payWire.ids.length === 1 && payWire.ids[0] === idT
      && /^支付 \[T\]/.test(payItem)
      && !!field18 && field18.r === 1 && !inTapped
      && /rotate\(90deg\)/.test(tfAfter)
      && !!badgeOff && peOff === 'none',
      'jsdom 不计算 pointer-events，只能读内联 style —— 角标基类 .rule-badge 是 pointer-events:none，'
      + '不显式写 auto 的话玩家点了没反应；而禁用态若漏写 none，角标会吃掉整张卡的拖拽与右键菜单。'
      + '「付完仍在 field」是本轮返工的核心：以前按「卡不在 field 了」判已行动，支付会把角色搬出场地格');

    /* ── L-U23 横置区命名与语义（v1.6 契约 docs/13 §2/§5；v2.4 改渲染后重写第②条）──
       三件事必须同时成立：
         ① 区名 =「横置区」；#table 里出现「横置区」且**不出现**「已行动区」（老名字必须彻底消失）
         ② v2.4：卡被 move 进 tapped 后，区容器是标准 .pile（data-zone="tapped"、顶张 84×118），
            **一个角标都不许有**（.badge-sideways 随自绘横排卡一起删除，.badge-done 属于 field）
         ③ 该卡右键菜单里没有「唤醒」（横置区不是已行动，唤醒只作用于 field 上 r=1 的角色） */
    const zname23 = v.w.eval('ZNAME.tapped');
    const tableTxt23 = (v.w.document.getElementById('table') || {}).textContent || '';
    const id23 = ((v.w.LyceeApp.getState().zones['1'] || {}).hand || []).find(c => c.c === 'CH-0001');
    if (id23) await v.w.LyceeApp.op({ op: 'move', ids: [id23.i], zone: 'tapped', dstSeat: '1' });
    await sleep(300);
    const tapZone23 = v.w.document.querySelector('#table .zone[data-zone="tapped"][data-seat="1"]');
    const badges23 = Array.from((tapZone23 || v.w.document).querySelectorAll('.fromslot-badge'))
      .map(x => ({ cls: x.className || '', txt: x.textContent || '' }));
    const side23 = tapZone23 ? tapZone23.querySelectorAll('.badge-sideways').length : -1;
    const done23 = tapZone23 ? tapZone23.querySelectorAll('.badge-done').length : -1;
    const pile23 = !!(tapZone23 && tapZone23.classList.contains('pile') && tapZone23.dataset.zone === 'tapped');
    // 84×118 来自 style.css（jsdom 不做布局），仍用同一份 CSS 文本判定，尺寸一改立刻红
    const css23 = ((/\.pile\[data-zone="tapped"\]\s*img\s*\{([^}]*)\}/.exec(STYLE) || [])[1] || '');
    const imgW23 = parseFloat((/\bwidth\s*:\s*(\d+)px/.exec(css23) || [])[1] || 'NaN');
    const imgH23 = parseFloat((/\bheight\s*:\s*(\d+)px/.exec(css23) || [])[1] || 'NaN');
    const img23 = Array.from((tapZone23 || v.w.document).querySelectorAll('.cardimg'))
      .find(x => id23 && x.dataset.cardid === String(id23.i));
    img23 && img23.dispatchEvent(new v.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(200);
    const items23 = Array.from(v.w.document.querySelectorAll('#modalBox .mitem')).map(b => b.textContent);
    const title23 = (v.w.document.querySelector('#modalBox h3') || {}).textContent || '';
    v.w.eval('closeModal()');
    await sleep(60);
    chk('L-U23', '横置区命名与语义：区名「横置区」、零角标（标准 .pile 顶张）、菜单没有「唤醒」',
      '① ZNAME.tapped === "横置区"；#table 文本含「横置区」且不含「已行动区」；'
      + '② move→tapped 后该区是 .pile（data-zone="tapped"）且顶张卡图 84×118，'
      + '.fromslot-badge / .badge-sideways / .badge-done 全为 0 个；'
      + '③ 该卡右键菜单没有以「唤醒」开头的项，标题写「横置区（卡效横置暂存）」',
      `①ZNAME.tapped=${JSON.stringify(zname23)}、#table 含横置区=${/横置区/.test(tableTxt23)}、`
      + `含已行动区=${/已行动区/.test(tableTxt23)}；`
      + `②pile=${pile23}、卡图=${imgW23}×${imgH23}、角标=${JSON.stringify(badges23)}、`
      + `sideways=${side23} 个、badge-done=${done23} 个；③标题=${JSON.stringify(title23)}｜菜单=${JSON.stringify(items23)}`,
      zname23 === '横置区'
      && /横置区/.test(tableTxt23) && !/已行动区/.test(tableTxt23)
      && pile23 && imgW23 === 84 && imgH23 === 118
      && badges23.length === 0 && side23 === 0 && done23 === 0
      && !items23.some(t => /^唤醒/.test(t)) && !items23.some(t => /归位到/.test(t))
      && /横置区/.test(title23) && /横置暂存/.test(title23),
      '「横置区」与「已行动」是两件事（规则 144-145 摆放 vs 499-506 状态）；'
      + '老版本把两者塞进同一块区，才会出现「已G」这种来源格角标和「唤醒回原格」菜单 —— '
      + '这些都建立在一个已经不存在的 fromSlot 字段上');

    /* ── L-U24 唤醒走新 op（v1.6）：field 上 r=1 的角色 → {op:'wakeup'}，不是 rotate / move ── */
    // 复用 L-U18 付过 [T] 的 CH-0004（此刻仍在 field、r=1），不另造夹具。
    const img24 = qa('#table .zone[data-zone="field"][data-seat="1"] .cardimg')
      .find(x => x.dataset.cardid === String(idT));
    img24 && img24.dispatchEvent(new v.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(220);
    const items24 = Array.from(v.w.document.querySelectorAll('#modalBox .mitem')).map(b => b.textContent);
    const wakeBtn = Array.from(v.w.document.querySelectorAll('#modalBox .mitem'))
      .find(b => /^唤醒/.test(b.textContent || ''));
    sent.length = 0;
    wakeBtn && wakeBtn.dispatchEvent(new v.w.MouseEvent('click', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(950);
    const wakeWire = sent.filter(o => o.op === 'wakeup').pop();
    const badWire = sent.filter(o => o.op === 'rotate' || o.op === 'move');
    const st24 = v.w.LyceeApp.getState();
    const card24 = ((st24.zones['1'] || {}).field || []).find(c => c.i === idT) || null;
    const img24b = qa('#table .zone[data-zone="field"][data-seat="1"] .cardimg')
      .find(x => x.dataset.cardid === String(idT));
    const rot24 = !!(img24b && img24b.classList.contains('rotated'));
    const tf24 = img24b ? String(img24b.style.transform || '') : '';
    chk('L-U24', '唤醒走新 op：field 上 r=1 的角色右键「唤醒」→ 发 {op:"wakeup"}，r 归 0、卡图不再旋转',
      '① r=1 的角色右键菜单里有「唤醒」项（没有「取消横置」这种 rotate 入口）；'
      + '② 点击后 wire 里出现 {op:"wakeup", ids:[该卡]}，且**没有** rotate / move；'
      + '③ 该卡 r 回到 0、不再带 .rotated、style.transform 不再含 rotate(90deg)',
      `①菜单=${JSON.stringify(items24)}；②wakeup=${JSON.stringify(wakeWire)}、rotate/move=${JSON.stringify(badWire)}；`
      + `③r=${card24 ? card24.r : '-'}、.rotated=${rot24}、transform=${JSON.stringify(tf24)}`,
      items24.some(t => /^唤醒/.test(t)) && !items24.some(t => /取消横置/.test(t))
      && !!wakeWire && Array.isArray(wakeWire.ids) && wakeWire.ids[0] === idT
      && badWire.length === 0
      && !!card24 && !card24.r && !rot24 && !/rotate\(90deg\)/.test(tf24),
      '唤醒（990/994/997）是「已行动→未行动」的状态解除，服务端为此新增了 op:wakeup 并带同回合限一次（997）计数；'
      + '用 rotate 代替只能改物理角度、解不掉规则状态，用 move 代替则会把角色搬出格子（也顺带洗掉已行动证据）');

    /* ── L-U19 禁止自动抽牌（Master 2026-10-30 裁决）── */
    const btnW = v.w.document.getElementById('btnWarmup');
    const wHandler = !!btnW && typeof btnW.onclick === 'function';
    // L-U22 的前置快照：抽牌控件必须只有一枚（见下方 L-U22）
    const barTxtBefore = (v.w.document.getElementById('turnBar') || {}).textContent || '';
    const wDupNodes = Array.from(v.w.document.querySelectorAll('#turnBar #btnWarmup, #turnBar .turn-todo'));
    const wDupCount = wDupNodes.length;
    const wAllBtn = wDupNodes.every(n => n.tagName === 'BUTTON' && n.id === 'btnWarmup');
    const wMention = (barTxtBefore.match(/抽牌/g) || []).length;
    sent.length = 0;
    btnW && btnW.dispatchEvent(new v.w.MouseEvent('click', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(950);
    const warmWire = sent.filter(o => o.op === 'warmup').pop();

    /* ── L-U22 抽牌控件唯一性（Master 2026-10-30 现场反馈）──
       旧版在 #turnBar 里并排放了两枚长得都像按钮的东西：
       实心红 chip「抽牌：从卡组抽 2 枚抽牌（强制）」+ 普通按钮「抽牌（2 枚）」。
       两者说的是同一件事，玩家会以为要先读提示再点按钮 —— Master 判定为功能重复。
       现在只有一枚：红底按钮本身就是那条强制待办；抽完换成灰 chip「本回合已抽牌」。 */
    const doneChip = v.w.document.querySelector('#turnBar .turn-done');
    const btnWAfter = v.w.document.getElementById('btnWarmup');
    const drawnState = !!(v.w.LyceeApp.getState().turn || {}).drawn;
    chk('L-U22', '抽牌控件唯一：开始阶段只有一枚「抽牌（强制）」按钮，抽完换成灰 chip「本回合已抽牌」',
      '① 开始阶段 TP 视角下 #turnBar 里「抽牌」相关节点恰好 1 个，且它就是 <button id="btnWarmup" class="turn-btn turn-todo">'
      + '（不是「提示 chip + 按钮」两枚）；② #turnBar 文本里「抽牌」只出现 1 次；'
      + '③ 点完按钮后 #btnWarmup 消失、出现非按钮的 .turn-done chip 且文案含「已抽牌」，服务端 turn.drawn=true',
      `①节点 ${wDupCount} 个（全是 button#btnWarmup=${wAllBtn}）、文本里「抽牌」×${wMention}；`
      + `②点击 wire=${JSON.stringify(warmWire)}；`
      + `③抽后 btnWarmup=${btnWAfter ? '仍在' : 'null'}、.turn-done=${doneChip ? JSON.stringify(doneChip.textContent) : 'null'}、`
      + `tag=${doneChip ? doneChip.tagName : '-'}、onclick=${doneChip ? typeof doneChip.onclick : '-'}、turn.drawn=${drawnState}`,
      wDupCount === 1 && wAllBtn && wMention === 1
      && !!warmWire
      && !btnWAfter && !!doneChip && /已抽牌/.test(doneChip.textContent || '')
      && doneChip.tagName !== 'BUTTON' && typeof doneChip.onclick !== 'function'
      && drawnState === true,
      '两枚同义控件不是「多一层说明」而是**歧义**：玩家不知道点了提示算不算抽过、会不会抽两次；'
      + '抽完若让控件凭空消失，又会被当成刷新丢状态 —— 故留一枚灰 chip 做「这一步做过」的回执');

    // 点「下一阶段」→ 只许有 phaseNext，不许捎带 warmup
    sent.length = 0;
    const btnNx = v.w.document.getElementById('btnPhaseNext');
    btnNx && btnNx.dispatchEvent(new v.w.MouseEvent('click', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(1150);
    const nxWarm = sent.filter(o => o.op === 'warmup').length;
    const nxSelf = sent.filter(o => o.op === 'phaseNext').length;

    // 点「回合结束（交棒）」→ 只许有 turnPass，不许捎带 warmup
    sent.length = 0;
    const btnPs = passBtn();
    btnPs && btnPs.dispatchEvent(new v.w.MouseEvent('click', { bubbles: true, cancelable: true, view: v.w }));
    await sleep(1150);
    const psWarm = sent.filter(o => o.op === 'warmup').length;
    const psSelf = sent.filter(o => o.op === 'turnPass').length;

    // 静态断言①：api.php 的 case 'phaseNext' 块里不得有任何抽牌动作；
    // case 'turnPass' 块里的抽牌**只许出现在 roomIsAuto() 门控之内**。
    // 🚨 2026-12-24 收窄口径（配套 T-034 / 裁决 3-A，docs/46 §3.4）：原判据是「两块里一处抽牌都不许有」；
    //    但同日的裁决推翻了 2026-10-30 的「抽牌绝不自动」—— auto 模式下回合开始由服务端自动抽
    //    （抽完仍建 pending 响应窗口、**不进 main**，正面回应旧的「自动抽牌会替玩家决定响应窗口」）；
    //    **manual 桌面一字不变**：所以守门改成「抽牌必须被 roomIsAuto() 门控」。
    //    仍然禁止的两件事：① phaseNext 块里顺手抽牌；② turnPass 块里在门控之外抽牌（= manual 也自动抽）。
    const apiSrc = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8').replace(/\r\n/g, '\n');
    const stripPhpComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');
    const caseBlock = (name) => {
      const re = new RegExp("case '" + name + "':\\s*\\{");
      const m = re.exec(apiSrc); if (!m) return null;
      const nxt = apiSrc.indexOf("\n            case '", m.index + m[0].length);
      return apiSrc.slice(m.index, nxt < 0 ? apiSrc.length : nxt);
    };
    const DRAWY = /array_splice|\['hand'\]\s*=|\["hand"\]\s*=|'draw'|"draw"|抽牌|抽牌/;
    const nxBlk = stripPhpComments(caseBlock('phaseNext') || '');
    const psBlk = stripPhpComments(caseBlock('turnPass') || '');
    const drawAt = (blk) => {
      const out = []; const re = new RegExp(DRAWY.source, 'g'); let m;
      while ((m = re.exec(blk))) out.push(m.index);
      return out;
    };
    const nxDraws = drawAt(nxBlk), psDraws = drawAt(psBlk);
    const psGate = psBlk.indexOf('roomIsAuto(');          // 「automatic」的唯一门控
    const phpClean = !!nxBlk && !!psBlk && nxDraws.length === 0
      && psDraws.length > 0 && psGate >= 0 && psDraws.every(i => i > psGate);

    // 静态断言②：前端两个增强层里，任何「自动触发点」附近都不许出现 warmup
    const jsAutoWarm = (src) => {
      const bad = [];
      for (const kw of ['MutationObserver', 'setInterval', 'setTimeout', 'addEventListener']) {
        let i = -1;
        while ((i = src.indexOf(kw, i + 1)) >= 0) {
          if (/warmup/i.test(src.slice(i, i + 800))) bad.push(kw + '@' + i);
        }
      }
      return bad;
    };
    const exBad = jsAutoWarm(SRC['extras.js']);
    const ruBad = jsAutoWarm(SRC['rules.js']);

    chk('L-U19', '禁止自动抽牌（Master 2026-10-30 裁决）：抽牌只能由玩家点按钮触发',
      '① #btnWarmup 存在且带 onclick，点击真的发出 {op:"warmup"}（路径是「点一下才抽」）；'
      + '② 点「下一阶段」后只抓到 phaseNext、点「回合结束（交棒）」后只抓到 turnPass，两次都没有 warmup（前端不代抽）；'
      + '③ api.php：case phaseNext 块（去注释后）**零**抽牌动作；case turnPass 块里的抽牌必须被 roomIsAuto() 门控'
      + '（manual 桌面仍不许自动抽 —— 2026-12-24 裁决只放开了 auto 模式那一档）；'
      + '④ extras.js 与 rules.js 里 MutationObserver / setInterval / setTimeout / addEventListener 之后 800 字内都不出现 warmup',
      `①btnWarmup=${!!btnW}(handler=${wHandler})、wire=${JSON.stringify(warmWire)}；`
      + `②phaseNext：warmup ${nxWarm} 次 / phaseNext ${nxSelf} 次；turnPass：warmup ${psWarm} 次 / turnPass ${psSelf} 次；`
      + `③php 静态=${phpClean}（phaseNext 块 ${nxBlk.length} 字·抽牌点 ${nxDraws.length} 个 / `
      + `turnPass 块 ${psBlk.length} 字·抽牌点 ${psDraws.length} 个·roomIsAuto 门控位置 ${psGate}）；`
      + `④前端自动触发点命中=${JSON.stringify(exBad)}/${JSON.stringify(ruBad)}`,
      !!btnW && wHandler && !!warmWire
      && nxWarm === 0 && nxSelf >= 1 && psWarm === 0 && psSelf >= 1
      && phpClean && exBad.length === 0 && ruBad.length === 0,
      '规则 1007 的「強制」约束的是玩家不能跳过这一步，不是软件必须代劳 —— '
      + '自动抽牌会与誘発効果・対応宣言（0601/0602）的介入时机打架：抽牌本身是一次手順，'
      + '卡効可能在「抽牌したとき」介入，自动执行等于替玩家决定了响应窗口');

    /* ── L-U17 回合面包屑（TP 时可用 / NTP 时置灰）—— 交棒已在 L-U19 里发生，此时 tp='2' ── */
    const B = snapTurn();

    chk('L-U17', '回合面包屑 #turnBar 唯一、阶段 chip 三个且当前阶段带 .turn-phase-cur、非 TP 时交棒按钮 disabled',
      '① #turnBar 在 DOM 里恰好 1 个（rules.js 与 extras.js 双重注入也不许出现两条）；'
      + '② .turn-phase 恰好 3 个，其中恰好 1 个带 .turn-phase-cur；'
      + '③ TP 视角（S.turn.tp === me.seat）时 #btnTurnPass 可用；交棒后 S.turn.tp !== me.seat 时 #btnTurnPass 为 disabled',
      `TP 时：#turnBar×${A.bar}、.turn-phase×${A.phase}、.turn-phase-cur×${A.cur}、tp=${A.tp}/seat=${A.seat}、disabled=${A.dis}；`
      + `交棒后：#turnBar×${B.bar}、.turn-phase×${B.phase}、.turn-phase-cur×${B.cur}、tp=${B.tp}/seat=${B.seat}、disabled=${B.dis}`,
      A.bar === 1 && A.phase === 3 && A.cur === 1 && A.tp === A.seat && A.dis === false
      && B.bar === 1 && B.phase === 3 && B.cur === 1 && B.tp !== B.seat && B.dis === true,
      '#turnBar 若被两层各建一条，玩家会看到两套互相打架的回合条（一套推进了、另一套没动）；'
      + '交棒按钮不置灰的话，NTP 在自己对手的回合里点一下就能强行推进回合（规则 980）');

    /* ── L-U20 重绘幂等：连续 3 次 renderTable 后不重复注入、handler 不失活 ── */
    // pay 统计**必须把禁用态一起算**：L-U24 已把 L-U18 付过的那张角色唤醒（r 回 0），
    // 此刻它又变回 .pay-t（可点），而且它**始终留在 field**——总数恒为 1 才说明「先清后画」真的成立。
    // 只数某一个态的话「数值不变」可能是空转，永远抓不到角标累积（审核代理指出的空断言）。
    const snap20 = () => ({
      bar: v.w.document.querySelectorAll('#turnBar').length,
      phase: v.w.document.querySelectorAll('.turn-phase').length,
      pay: v.w.document.querySelectorAll('#table .pay-t, #table .pay-t-off').length,
      payOn: v.w.document.querySelectorAll('#table .pay-t').length,
      hNext: (() => { const b = v.w.document.getElementById('btnPhaseNext'); return !!(b && typeof b.onclick === 'function'); })(),
      hPass: (() => { const b = v.w.document.getElementById('btnTurnPass'); return !!(b && typeof b.onclick === 'function'); })(),
    });
    const s0 = snap20();
    v.w.eval('renderTable()'); await sleep(320);
    const s1 = snap20();
    v.w.eval('renderTable()'); await sleep(320);
    const s2 = snap20();
    v.w.eval('renderTable()'); await sleep(320);
    const s3 = snap20();
    const key = s => `${s.bar}/${s.phase}/${s.pay}/${s.hNext}/${s.hPass}`;
    chk('L-U20', '重绘幂等：连续 3 次 renderTable() 后 #turnBar 仍 1 个、.turn-phase 仍 3 个、.pay-t 不增长、按钮仍带 handler',
      '四次快照（重绘前 + 每次重绘后）的「#turnBar 数 / .turn-phase 数 / .pay-t 数 / 两个按钮是否仍有 onclick」完全一致，'
      + '且 #turnBar 恒为 1、.turn-phase 恒为 3、两个回合按钮恒带 handler',
      `快照：${key(s0)} → ${key(s1)} → ${key(s2)} → ${key(s3)}；`
      + `基线 #turnBar=${s0.bar}、.turn-phase=${s0.phase}、.pay-t=${s0.pay}、handler=${s0.hNext}/${s0.hPass}`,
      key(s0) === key(s1) && key(s1) === key(s2) && key(s2) === key(s3)
      && s0.bar === 1 && s0.phase === 3 && s0.pay === 1 && s0.hNext && s0.hPass,
      '#turnBar 的 innerHTML 每帧全量重写：容器若在重绘里被再建一次就会一条变两条；'
      + '角标若按「累加」而不是「先清后画」实现，.pay-t 会随轮询次数线性增长，最后满屏都是 [T]');

    /* ── L-U21 角标不许「左右同时钉住」被拉伸（B-1 回归门禁）──
       jsdom 不做布局，量不到 width；但能查内联 style 的契约：
       凡内联写了 left 的角标，必须同时写 right:auto，否则 CSS 的 right:2px 会让盒子
       被两边钉住 + width:auto 而拉伸（实测 [T] 拉成 702px 整行可点长条）。
       v1.6 新增的 .badge-done（field 上 r=1 的角色）走同一套内联定位，必须一起纳入门禁。 */
    {
      const all = Array.from(v.w.document.querySelectorAll(
        '#table .rule-badge, #table .fromslot-badge, #table .badge-done, #table .badge-sideways'));
      const bad21 = all.filter(e => e.style.left && e.style.right !== 'auto')
        .map(e => (e.className || '') + ' left=' + e.style.left + ' right=' + (e.style.right || '（空）'));
      const payT = v.w.document.querySelector('#table .pay-t, #table .pay-t-off');
      const doneB = v.w.document.querySelector('#table .badge-done');
      chk('L-U21', '角标定位契约：内联 left 必须配 right:auto，否则会被 CSS 的 right 拉伸成整行长条',
        '桌面里所有 .rule-badge / .fromslot-badge / .badge-done / .badge-sideways 只要内联写了 left，'
        + '就必须同时是 right:auto；且 [T] 角标与新 .badge-done 都用 translateX(-100%) 贴卡右缘（不写死 width）',
        `角标 ${all.length} 个；违规 ${bad21.length} 个${bad21.length ? '：' + JSON.stringify(bad21.slice(0, 3)) : ''}；`
        + `[T] 角标 transform=${JSON.stringify(payT ? payT.style.transform : '')}、`
        + `.badge-done=${doneB ? JSON.stringify(doneB.textContent) : '本轮无（L-U24 已唤醒）'}`
        + ` transform=${JSON.stringify(doneB ? doneB.style.transform : '')}`,
        all.length >= 1 && bad21.length === 0
        && (!payT || /translateX\(-100%\)/.test(payT.style.transform || ''))
        && (!doneB || /translateX\(-100%\)/.test(doneB.style.transform || '')),
        '这是 Master 肉眼发现的「重叠」同族缺陷：CSS 2.1 §10.3.7 中 absolute 元素 left/right 同时有值且 width:auto '
        + '会被两边钉住而拉伸 —— 当时 [T] 角标宽 702px、正好等于场地行宽，整条可点还会吃掉底下所有拖拽起点');
    }

    /* ── L-U31 #turnBar 幂等：连续渲染两次，childList 变更必须为 0（「每帧闪一下」的可检验形式）──
       已登记缺陷：关掉「规则辅助」后 #turnBar 每帧闪一下。
       机理：rules.js 在辅助关闭时仍把 #turnBar 当自己的容器清空（innerHTML='' + hidden=true），
       而 extras.js 在同一 tick 里往同一个容器塞兜底按钮 —— 「清 → 建 → 再清」，节点 identity
       每帧换一次。所以这条要在**两种归属**下各测一遍：
         A) 辅助开：容器归 rules.js（它按状态签名早退，签名不变 → 零写入）
         B) 辅助关：容器归 extras.js（rules 必须一个节点都不碰）
       统计的是 DOM 层的 childList 变更次数 —— 这是「闪烁」唯一不靠肉眼的可测代理。 */
    {
      const w31 = v.w, doc31 = w31.document;
      const tb31 = doc31.getElementById('turnBar');
      if (!tb31) throw new Error('L-U31 前置失败：#turnBar 不存在（回合条没建出来，后面什么都测不了）');
      let n31 = 0;
      const mo31 = new w31.MutationObserver(recs => {
        for (const r of recs) if (r.type === 'childList') n31++;
      });
      mo31.observe(tb31, { childList: true, subtree: true });
      const flush31 = async () => { await sleep(140); for (const r of mo31.takeRecords()) if (r.type === 'childList') n31++; };

      // A) 规则辅助开启（默认）：两轮「强制重画 + extras 同步」= 两次完整渲染
      const btnA = tb31.querySelector('#btnPhaseNext');
      n31 = 0;
      w31.LyceeRules.forceUpdate();
      w31.LyceeExtras.updateTurnUI();
      w31.LyceeRules.forceUpdate();
      w31.LyceeExtras.updateTurnUI();
      await flush31();
      const nOn = n31;
      const sameBtn = !!btnA && tb31.querySelector('#btnPhaseNext') === btnA;

      // B) 规则辅助关闭：容器移交给 extras（这一步本来就会有变更，属正常交接），交接完再测两轮
      w31.LyceeRules.setEnabled(false);
      w31.LyceeExtras.updateTurnUI();                 // extras 兜底建自己的三枚按钮
      await flush31();
      const fallback31 = Array.from(tb31.querySelectorAll('[data-extras-turn]')).map(b => b.id);
      const kid31 = tb31.firstChild;                  // 交接后的第一个子节点，用来验证 identity 不变
      n31 = 0;
      w31.LyceeRules.forceUpdate();                   // 辅助关闭时 rules 仍会被 poll/onState 打进来
      w31.LyceeExtras.updateTurnUI();
      w31.LyceeRules.forceUpdate();
      w31.LyceeExtras.updateTurnUI();
      await flush31();
      const nOff = n31;
      const kidSame = !!kid31 && tb31.firstChild === kid31;
      const barAlive = tb31.querySelectorAll('.turn-btn').length;
      w31.LyceeRules.setEnabled(true);                // 复原，免得影响后续（虽然本块马上结束）
      await flush31();
      mo31.disconnect();

      chk('L-U31', '#turnBar 结构幂等：连续渲染两次的 childList 变更数必须为 0（辅助开 / 辅助关两种归属各测一次）',
        'A) 辅助开启时两轮强制重画 + extras 同步 → #turnBar 的 childList 变更 0 次，且 #btnPhaseNext 是**同一个节点**；'
        + 'B) 关掉辅助后容器移交 extras（此时出现 3 枚 data-extras-turn 按钮），再两轮 → childList 变更仍为 0 次，'
        + '第一个子节点 identity 不变、容器里仍有 3 枚 .turn-btn',
        `A) childList=${nOn}、#btnPhaseNext identity 不变=${sameBtn}；`
        + `B) 交接后兜底按钮=${JSON.stringify(fallback31)}、childList=${nOff}、首子节点 identity 不变=${kidSame}、`
        + `现存 .turn-btn=${barAlive}`,
        nOn === 0 && sameBtn && fallback31.length === 3 && nOff === 0 && kidSame && barAlive === 3,
        '闪烁的根因是「两个模块同 tick 写同一容器」：rules 清空 → extras 重建 → 下一 tick 再清空，'
        + '节点 identity 每帧换一次。加 opacity 过渡只能把闪烁变成淡入淡出，根因还在；'
        + '这条断言直接盯 DOM 变更次数，修好了才可能为 0');
    }

    v.dom.window.close();
  }

  /* ─────── L-U36 / L-U37 · 遮罩关闭（docs/15 §3）───────
   * 单独开一块：这两条测的是「谁收到事件」，跟回合/表结构没关系，
   * 塞进上面任何一块都会被那一块的房间状态牵连（尤其 drag 的全局残留）。
   * 需要 auth.js + decklib.js 在场才能覆盖三个遮罩，所以 boot({auth:true})。 */
  {
    const rmW = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UIw16', name: 'QA-v22遮罩', pass: '' }),
    })).json();
    roomsCreated[rmW.room] = true;
    const v = await boot({ auth: true });
    const w = v.w;
    stubTableRect(w);
    const d = w.document;
    w.eval(`me = {seat:'1', token:'${rmW.token}', room:'${rmW.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1100);

    // 一张卡上场面：右键它等于「真实用户打开一个菜单」（fieldCardMenu → modal()）
    await w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001'] });
    await w.LyceeApp.op({ op: 'draw', n: 1 });
    await sleep(250);
    const cardId = (w.LyceeApp.getState().zones['1'].hand[0] || {}).i;
    await w.LyceeApp.op({ op: 'move', ids: [cardId], zone: 'field', slot: 'G' });
    await sleep(350);

    const modalEl = () => d.querySelector('#modal');
    const authOv = () => d.querySelector('#authOverlay');
    const libOv = () => d.querySelector('#deckLibOverlay');
    const menuCard = () => d.querySelector('#table .zone[data-zone="field"][data-seat="1"] .cardimg');
    const PD = (t, el) => el.dispatchEvent(new w.MouseEvent(t, { bubbles: true, cancelable: true, view: w, button: 0 }));
    const keyEsc = () => d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const openMenu = async () => {
      const c = menuCard();
      if (!c) throw new Error('L-U36 前置失败：场地 G 格没有卡图（上场面失败）');
      PD('contextmenu', c);
      await sleep(80);
      return c;
    };

    /* ── L-U37 先测（要在菜单开着的前提下量「拖完松手」）──
       为什么会误关：卡被拖到桌面外松手时 pointerup/click 的 target 就是遮罩。
       若监听的是 click，#modal 会把「拖拽结束」读成「点了外面」，玩家眼前的菜单凭空消失。
       pointerdown 只由「按下」触发，而按下发生在卡上 → 不关。 */
    {
      const c = await openMenu();
      const openBefore = modalEl().hidden === false;
      PD('pointerdown', c);              // 按下在卡上（拖拽起手）
      PD('pointerup', modalEl());        // 松开落在遮罩上
      PD('click', modalEl());            // click 的 target 也是遮罩
      await sleep(80);
      const stillOpen = modalEl().hidden === false;
      w.eval('drag = null');             // 清掉拖拽残留，别污染后面的用例
      chk('L-U37', '拖动结束不误关：pointerdown 在卡上、pointerup/click 在遮罩上 → 菜单保持打开',
        '三步事件派发完 #modal 仍可见（关了就说明监听退回了 click）',
        `开菜单=${openBefore}；拖完仍在=${stillOpen}`,
        openBefore && stillOpen,
        '这条守的是 docs/15 §3 选 pointerdown 而不是 click 的理由：click 是 down+up 合成的，'
        + '「拖到边界外松手」在浏览器里就是一个 target=遮罩的 click；改回 click 这条立刻红');
    }

    /* ── L-U36 遮罩立刻关（#modal / auth / decklib）+ Escape 只关最上层 ── */
    {
      // 1) #modal：一次 pointerdown 打在遮罩本身上（不是内容盒）
      const before1 = modalEl().hidden === false;
      PD('pointerdown', modalEl());
      await sleep(50);
      const closedByDown = modalEl().hidden === true;

      // 2) 内容盒内部点击不许关（子按钮没 stopPropagation 时靠 closest('#modalBox') 兜住）
      await openMenu();
      const item = d.querySelector('#modalBox .mitem') || d.querySelector('#modalBox h3');
      if (item) PD('pointerdown', item);
      await sleep(50);
      const insideKeeps = modalEl().hidden === false;

      // 3) Escape：先只关 #modal，压在下面的登录框必须还开着（层序契约）
      //    登录框必须走真实入口打开：auth.js 的 isOpen 标志只在 open() 里置位，直接改 hidden 它不认 Escape
      click(w, '#btnAuthLogin');
      await sleep(60);
      keyEsc();
      await sleep(60);
      const escModal = modalEl().hidden === true, authStill = authOv().hidden === false;
      keyEsc();                          // 第二次 Escape 才轮到登录框
      await sleep(60);
      const escAuth = authOv().hidden === true;

      // 4) 两个 overlay 的点遮罩关闭（它们用 click，docs/15 §3 指定的正确范例，别改成 pointerdown）
      click(w, '#btnAuthLogin');
      await sleep(60);
      PD('pointerdown', authOv()); PD('click', authOv());
      await sleep(50);
      const authClick = authOv().hidden === true;

      libOv().hidden = false;            // 直接点亮：开库要走登录+网络，这里只测「关上」
      keyEsc();
      await sleep(50);
      const libEsc = libOv().hidden === true;
      libOv().hidden = false;
      PD('pointerdown', libOv()); PD('click', libOv());
      await sleep(50);
      const libClick = libOv().hidden === true;

      chk('L-U36', '遮罩立刻关：一处 pointerdown 就关掉 #modal；Escape 只关最上层；两个 overlay 点遮罩 / Escape 都关',
        '#modal 对遮罩 pointerdown 一次即 hidden；点内容盒不关；#modal 与登录框同开时第一次 Escape 只关 #modal、'
        + '第二次关登录框；#authOverlay / #decklibOverlay 点遮罩与 Escape 均关闭',
        `开菜单=${before1}｜pointerdown 后关=${closedByDown}｜点内部不关=${insideKeeps}｜`
        + `Escape 关 modal=${escModal} 登录框仍在=${authStill}｜再 Escape 关登录框=${escAuth}｜`
        + `auth 点遮罩关=${authClick}｜decklib Escape 关=${libEsc} 点遮罩关=${libClick}`,
        before1 && closedByDown && insideKeeps && escModal && authStill && escAuth && authClick && libEsc && libClick,
        '原 bug 是「只有 #modalBox 自己的 padding 能关」：外层遮罩一个监听都没有，玩家点空白处毫无反应，'
        + '只能反复点、偶尔戳中那几像素。这里断言的是「一次事件就够」，不是「关得快」——'
        + '给遮罩加 opacity 过渡只会把不响应包装成动画');

      w.eval('closeModal(); drag = null;');
      await sleep(40);
    }

    v.dom.window.close();
  }

  /* ─────── M. 账号 + 卡组库（docs/14 Phase 1，auth.js / decklib.js）───────
   * 这一节是**真实链路**：jsdom 里的 fetch 被 boot() 代理到真 php 服务，所以注册 / 建组 / 列表
   * 走的是同一套 api.php + store.php。跑完必须把自己建的 store 文件删干净（按 uid/token/deckId 点名删，
   * 绝不按通配删 —— store_data 里可能有真人数据）。 */
  section('M. 账号 + 卡组库（auth.js / decklib.js）');
  {
    const tag = Math.random().toString(36).slice(2, 8);
    const uname = 'ui_' + tag;
    const SU = path.join(ROOT, 'server', 'store_data');
    const cleanup = { uid: '', token: '', decks: [] };
    const apiJson = async (qs, body) => {
      const r = await fetch(API + '?' + qs, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      let j = null; try { j = await r.json(); } catch (e) { j = null; }
      return { status: r.status, j };
    };

    const v = await boot({ auth: true, promptValue: 'UI卡组' });
    const w = v.w, d = w.document;
    const A = w.LyceeAuth;
    const keys = ['token', 'user', 'isLoggedIn', 'open', 'require', 'logout', 'onChange', 'api'];
    const missing = keys.filter(k => !A || typeof A[k] !== 'function');
    chk('L-U25', 'auth.js 对外契约（docs/14 §10.4 冻结的 8 个方法）齐全，且与房间会话互不干扰',
      'window.LyceeAuth 存在且 8 个方法全为 function；初始未登录时 #authState 显示「未登录」、'
      + 'localStorage 里不得出现房间会话键 lycee_mix_session',
      `缺方法=${JSON.stringify(missing)}；#authState=${JSON.stringify(txt(w, '#authState'))}；`
      + `lycee_mix_session=${w.localStorage.getItem('lycee_mix_session') === null ? 'null（正确）' : '存在（错）'}`,
      !!A && missing.length === 0 && /未登录/.test(txt(w, '#authState'))
      && w.localStorage.getItem('lycee_mix_session') === null,
      '登录 token 与房间 seat token 是两套凭证：混用会让「登出」顺手清掉正在进行的对局座位');

    // —— 弹窗：打开 / 切注册 / 昵称行出现 / 关闭 ——
    click(w, '#btnAuthLogin');
    await sleep(60);
    const ovOpen = d.querySelector('#authOverlay').hidden === false;
    click(w, '.auth-tab[data-mode="register"]');
    await sleep(60);
    const nickShown = d.querySelector('#authNickRow').hidden === false;
    const submitText = txt(w, '#btnAuthSubmit').trim();
    click(w, '#btnAuthClose');
    await sleep(60);
    const ovClosed = d.querySelector('#authOverlay').hidden === true;
    chk('L-U26', '账号弹窗：点「登录/注册」打开、切到注册显示昵称框并改按钮文案、点 ✕ 关闭',
      '打开后 #authOverlay 可见；切 register 后 #authNickRow 可见且按钮文案为「注册」；点 ✕ 后隐藏',
      `打开=${ovOpen} 昵称行=${nickShown} 按钮=${JSON.stringify(submitText)} 关闭=${ovClosed}`,
      ovOpen && nickShown && submitText === '注册' && ovClosed);

    // —— 真实注册（走 api.php + store.php）——
    click(w, '#btnAuthLogin'); await sleep(50);
    click(w, '.auth-tab[data-mode="register"]'); await sleep(30);
    typeIn(w, '#authUser', uname);
    typeIn(w, '#authPass', 'pw123456');
    typeIn(w, '#authNick', 'UI甲');
    click(w, '#btnAuthSubmit');
    await sleep(1400);
    let saved = null; try { saved = JSON.parse(w.localStorage.getItem('lycee_mix_user') || 'null'); } catch (e) { }
    cleanup.uid = (saved && saved.uid) || ''; cleanup.token = (saved && saved.token) || '';
    const loggedIn = !!(saved && /^[a-f0-9]{64}$/.test(saved.token || ''));
    const stateTxt = txt(w, '#authState');
    chk('L-U27', '真实注册链路：填表→提交→localStorage 落 token→页头切成「☁ 昵称」',
      'localStorage[lycee_mix_user] 里有 64 位 hex token 与昵称；#authState 含「UI甲」；'
      + '弹窗自动关闭；#btnAuthLogout 可见、#btnAuthLogin 隐藏',
      `token=${loggedIn ? '64hex ✓' : JSON.stringify((saved || {}).token)}；#authState=${JSON.stringify(stateTxt)}；`
      + `弹窗关=${d.querySelector('#authOverlay').hidden === true}；`
      + `登出键可见=${d.querySelector('#btnAuthLogout').hidden === false}`,
      loggedIn && /UI甲/.test(stateTxt)
      && d.querySelector('#authOverlay').hidden === true
      && d.querySelector('#btnAuthLogout').hidden === false
      && d.querySelector('#btnAuthLogin').hidden === true);

    // ── L-U28 联机昵称自动用账号昵称（Master 2026-12-06 反馈：别再手填）──
    // 登录后大厅那一行「昵称」必须消失，且 name() 报的是账号昵称而不是输入框里的残留值。
    // 为什么这两件事要一起断言：只隐藏不接管 ⇒ 房间里的名字还是上次手填的；
    // 只接管不隐藏 ⇒ 玩家看到一个「改了没反应」的输入框，比不填更糟。
    // ⚠️ 必须用 w.document 取节点：本段前面的 d.querySelector('#authOverlay') 之所以能过，
    //    是因为 #authOverlay 在每个 boot 出来的页里都有；而登录只发生在 w 这一页，
    //    拿别的页去问 #myNameRow 会永远得到「没登录」的答案（首版就踩过）。
    const nmRowHidden = w.document.querySelector('#myNameRow').hidden === true;
    const nmVal = (w.document.querySelector('#myName') || {}).value;
    const nmFn = w.eval('typeof name === "function" ? name() : "（name 不可见）"');
    chk('L-U54', '联机昵称自动取账号昵称：登录后「昵称」行自动收起，name() 返回账号昵称',
      '注册登录后 #myNameRow.hidden===true；#myName 被回填为「UI甲」；name() 也返回「UI甲」',
      `行隐藏=${nmRowHidden}；输入框值=${JSON.stringify(nmVal)}；name()=${JSON.stringify(nmFn)}`,
      nmRowHidden && nmVal === 'UI甲' && nmFn === 'UI甲');

    // —— 卡组库：把当前构筑存到服务端 → 列表出现 → 角标正确 ——
    w.LyceeApp.setDeckIntoBuilder(['CH-0001', 'CH-0002', 'CH-0003']);
    await sleep(120);
    click(w, '#btnDeckLib');
    await sleep(900);
    const libOpen = d.querySelector('#deckLibOverlay').hidden === false;
    click(w, '#btnDeckLibSave');
    // P2：decklib.saveCurrent 的卡组名输入已改走 LyceeApp.modalPrompt（原 window.prompt stub 不再触发），
    // 这里显式驱动新弹窗；v 是该场景 boot() 返回的 ctx（含 w）。
    await solveModalDialog(v, 'prompt', 'UI卡组');
    // 固定 sleep(1400) 在服务端被并发压测时会假红：同一构建实测 1/4 次「行数=0」，重跑即绿
    // （create 已落盘，只是 refresh 的回执晚到）。改成「最多 4s、见到行就走」，
    // 断言一个字都没放宽 —— 4s 后仍无行照样红。
    for (let i = 0; i < 40 && !d.querySelectorAll('#deckLibList .dl-row').length; i++) await sleep(100);
    await sleep(120);
    const rows = d.querySelectorAll('#deckLibList .dl-row');
    const firstRow = rows[0] ? rows[0].textContent : '';
    const hasName = /UI卡组/.test(firstRow), hasCount = /3 张/.test(firstRow);
    chk('L-U28', '卡组库：装入构筑器→「把当前构筑存到服务端」→「我的卡组」出现该组（实名 + 张数）',
      '#deckLibOverlay 打开；点保存后列表至少 1 行，行内文本含卡组名「UI卡组」与「3 张」',
      `面板开=${libOpen} 行数=${rows.length} 首行=${JSON.stringify(firstRow.slice(0, 60))}`,
      libOpen && rows.length >= 1 && hasName && hasCount);

    // 记录本轮创建的 deck id，供清理
    {
      const r = await apiJson('act=deck&op=mine', { token: cleanup.token });
      cleanup.decks = (((r.j || {}).decks) || []).map(x => x.id);
    }

    // —— XSS：卡组名是用户输入，列表必须按文本渲染 ——
    {
      const evil = '<img src=x onerror="window.__pwn=1">';
      const rc = await apiJson('act=deck&op=create', { token: cleanup.token, name: evil.slice(0, 24), cards: ['CH-0001'] });
      if (rc.j && rc.j.id) cleanup.decks.push(rc.j.id);
      click(w, '#btnDeckLibReload');
      await sleep(900);
      const imgs = d.querySelectorAll('#deckLibList img').length;
      const lit = /<img/.test(txt(w, '#deckLibList'));
      chk('L-U29', '卡组名 XSS：服务端存下来的恶意名必须在列表里当**文本**显示（不得生成 <img>）',
        '#deckLibList 内 <img> 数量为 0，且列表文本里能看到字面量「<img」；window.__pwn 未被置位',
        `<img> 节点=${imgs} 文本含字面量=${lit} window.__pwn=${w.__pwn === undefined ? 'undefined ✓' : w.__pwn}`,
        imgs === 0 && lit && w.__pwn === undefined,
        '这是本项目踩过的 P0（存储型 XSS）：卡组名来自用户输入，任何 innerHTML 拼接都会在对手浏览公开库时执行');
    }

    /* ── L-U32 卡组库：每行「N 张」+「已用 X / 60 个卡组」配额 ──
       走 mock 而不是真建 60 个组：这条测的是**渲染**（张数角标 / 配额角标的位置与文案），
       不是服务端上限。DECK_MAX_PER_USER=60 在前端只做展示，所以只断言「x / 60」这几个字。 */
    {
      const mk = (id, name, count, extra) => Object.assign({
        id, name, count, cards: new Array(count).fill('CH-0001'),
        visibility: 'private', copy_count: 0, forked_from: null, updated_at: 1, mine: true, owner: 'UI甲',
      }, extra || {});
      const mockDecks = [
        mk('DK_A0001', '甲组', 3),
        mk('DK_A0002', '乙组', 7, { forked_from: 'DK_S0001' }),   // 副本：只带源 id，没有源名
      ];
      const realApi = A.api;
      A.api = async function (act, op, body, query) {
        if (act === 'deck' && op === 'mine') return { ok: true, decks: mockDecks };
        return realApi.call(A, act, op, body, query);
      };
      w.LyceeDeckLib.refresh();
      await sleep(200);
      const rw = Array.from(d.querySelectorAll('#deckLibList .dl-row'));
      const t0 = rw[0] ? rw[0].textContent : '';
      const t1 = rw[1] ? rw[1].textContent : '';
      const quota = txt(w, '#deckLibTitle .dl-quota').trim();
      const fork = rw[1] ? rw[1].querySelector('.dl-fork') : null;
      const cntEls = rw.map(r => (r.querySelector('.dl-count') || {}).textContent || '');
      chk('L-U32', '卡组库张数可见：每行「N 张」，标题旁「已用 X / 60 个卡组」，副本行有「副本」徽标且 title 带源 id',
        '2 行；第 1 行文本含「3 张」、第 2 行含「7 张」（.dl-count 角标）；'
        + '#deckLibTitle .dl-quota 文案是「已用 2 / 60 个卡组」；'
        + '第 2 行（forked_from=DK_S0001）有 .dl-fork 徽标且 title 里带 DK_S0001',
        `行数=${rw.length}、.dl-count=${JSON.stringify(cntEls)}、t0=${JSON.stringify(t0.slice(0, 40))}、`
        + `t1=${JSON.stringify(t1.slice(0, 40))}、配额=${JSON.stringify(quota)}、`
        + `副本徽标=${fork ? JSON.stringify(fork.title) : '无'}`,
        rw.length === 2 && /3 张/.test(t0) && /7 张/.test(t1)
        && /已用 2 \/ 60 个卡组/.test(quota)
        && !!fork && /DK_S0001/.test(fork.title || ''),
        '张数以前埋在「3 张 · 作者 X · 被复制 N 次」那一长串里，扫一眼看不出来；'
        + '副本来源服务端只给 forked_from（id），**没有**源名字段 —— 为了拿名字额外发请求就是 N+1，'
        + '所以只给徽标 + title 里的 id；本轮两张卡组同属一个响应，能本地查到源名时再补一句「源自…」');

      /* ── L-U33 错误态：接口失败必须保留上一次成功的列表 ── */
      A.api = async function (act, op, body, query) {
        if (act === 'deck' && op === 'mine') throw new Error('网络断开（模拟）');
        return realApi.call(A, act, op, body, query);
      };
      w.LyceeDeckLib.refresh();
      await sleep(200);
      const msg33 = txt(w, '#deckLibMsg').trim();
      const rows33 = d.querySelectorAll('#deckLibList .dl-row').length;
      A.api = realApi;                                   // 复原，后面的登出还要用真 api
      chk('L-U33', '卡组库错误态：接口失败 → #deckLibMsg 写 err 文案，且**保留**上一次成功的 2 行列表',
        '#deckLibMsg 文案含「网络断开（模拟）」；#deckLibList 里仍有 2 个 .dl-row（不许清成白板）',
        `msg=${JSON.stringify(msg33)}、.dl-row=${rows33}`,
        /网络断开（模拟）/.test(msg33) && rows33 === 2,
        '失败清空列表是最糟的假象：用户会以为服务端的卡组被删了，然后去重新建一份 —— '
        + '所以这里只写 msg，列表保持原样（换 Tab 时那份陈旧列表才必须丢掉，那是另一回事）');
    }

    // —— 登出 ——
    click(w, '#btnAuthLogout');
    await sleep(700);
    const afterOut = w.localStorage.getItem('lycee_mix_user');
    const stateAfter = txt(w, '#authState');
    const libClosed = d.querySelector('#deckLibOverlay').hidden === true;
    chk('L-U30', '登出：清 token、页头回「未登录」、开着的卡组库自动收起（否则后续每个按钮都是 401）',
      'localStorage 里 lycee_mix_user 被移除；#authState 含「未登录」；#deckLibOverlay 已关闭',
      `localStorage=${afterOut === null ? 'null ✓' : '仍存在'}；#authState=${JSON.stringify(stateAfter)}；卡组库关=${libClosed}`,
      afterOut === null && /未登录/.test(stateAfter) && libClosed);

    // —— 清理：只按本轮拿到的 uid / token / deckId 点名删文件 ——
    let removed = 0;
    const del = p => { try { if (fs.existsSync(p)) { fs.unlinkSync(p); removed++; } } catch (e) { } };
    if (cleanup.uid) del(path.join(SU, 'users', cleanup.uid + '.json'));
    del(path.join(SU, 'users_idx', uname + '.txt'));
    if (cleanup.token) del(path.join(SU, 'sessions', cleanup.token + '.json'));
    for (const id of cleanup.decks) {
      del(path.join(SU, 'decks', id + '.json'));
      del(path.join(SU, 'decks', id + '.json.lock'));
    }
    console.log(`  （清理本轮 store 文件 ${removed} 个：user=${cleanup.uid || '-'} decks=${cleanup.decks.length}）`);
    v.dom.window.close();
  }

  /* ═══════ N · 规则引擎接线（docs/19 §4 P4，U-E01~U-E07）═══════
     engine/*.js 是普通 script，jsdom 用 HTML 字符串构造页面时不会执行它们 ——
     本节所有涉及引擎的用例都显式注入（见文件头 injectEngine），否则测到的只是降级路径。 */
  section('N · 规则引擎接线（docs/19 §4 P4）');
  {
    const ENGINE_SEQ = ['engine/geom.js', 'engine/effects.js', 'engine/snapshot.js', 'engine/validate.js'];

    /* ── U-E01 index.html：四个 <script> 的存在与顺序 ── */
    const tagAttrs = [...INDEX.matchAll(/<script\b([^>]*)>/g)].map(m => m[1]);
    const srcOf = a => (/\bsrc\s*=\s*"([^"]+)"/.exec(a) || [])[1] || '';
    const srcOrder = tagAttrs.map(srcOf).filter(Boolean);
    const posOf = n => srcOrder.indexOf(n);
    const ePos = ENGINE_SEQ.map(posOf), iRules = posOf('rules.js');
    const inOrder = ePos.every(v => v >= 0) && ePos[0] < ePos[1] && ePos[1] < ePos[2]
      && ePos[2] < ePos[3] && ePos[3] < iRules;
    const engTags = tagAttrs.filter(a => ENGINE_SEQ.includes(srcOf(a)));
    const allPlain = engTags.length === 4 && engTags.every(a => !/type\s*=\s*"module"/.test(a));
    chk('U-E01', 'index.html 在 rules.js 之前按 geom→effects→snapshot→validate 引入四个引擎脚本，且都是普通 script',
      '四个 src 全部存在、下标严格递增且都排在 rules.js 之前；四个标签都不带 type="module"',
      `实际顺序=${JSON.stringify(srcOrder.filter(s => /engine\/|^rules\.js$/.test(s)))}；下标=${JSON.stringify(ePos)} rules.js@${iRules}；普通 script=${allPlain}（${engTags.length} 个标签）`,
      inOrder && allPlain,
      '顺序反了 snapshot/validate 加载时就抓不到 geom，会整体静默降级（不报错、功能也不在）—— 最难查的一类；'
      + '写成 module 则普通 script 的 rules.js 执行时引擎还没就位');

    /* ── 裸 window 只注入四个引擎脚本（纯函数，不必为它再拉 9728 张卡）── */
    const ew = new JSDOM('<!DOCTYPE html><html><body></body></html>',
      { url: WEB + 'index.html', runScripts: 'dangerously', pretendToBeVisual: true });
    injectEngine(ew.window);
    const ENG = ew.window.LyceeEngine || {};
    const fmtP = a => (a || []).map(x => x.seat + x.slot).join(',');
    const nsOK = !!(ENG.geom && ENG.effects && ENG.snapshot && ENG.validate);

    /* ── U-E02 geom.relations 的形状（col/order/adj 含自己）── */
    const relK = (ENG.geom && ENG.geom.relations) ? ENG.geom.relations('1', '1', 'K') : null;
    const colK = relK ? fmtP(relK.col) : '';
    chk('U-E02', "geom.relations('1','1','K') 给出含自己的 4 格同列，order 3 格、adj 不含自己",
      'col.length===4 且集合恰为 {2K,2H,1H,1K}（rr 升序）；order.length===3；adj 不含 1K；self.seat/self.slot 正确',
      `namespaces=${nsOK}；K.col=${colK}（${relK ? relK.col.length : 'n/a'} 格）；K.order=${relK ? relK.order.length : 'n/a'} 格；`
      + `K.adj=${relK ? fmtP(relK.adj) : 'n/a'}；self=${relK ? relK.self.seat + relK.self.slot : 'n/a'}`,
      nsOK && !!relK && relK.col.length === 4
      && ['2K', '2H', '1H', '1K'].every(x => colK.split(',').includes(x))
      && relK.order.length === 3 && relK.adj.every(x => !(x.seat === '1' && x.slot === 'K'))
      && !!relK.self && relK.self.seat === '1' && relK.self.slot === 'K',
      'docs/19 §3.1 的口径是 col/order/adj **含自己**（只有 dir.* 不含）。按「不含自己」写断言会把正确的引擎判成错的；'
      + '契约里「col.length===3」的说法与实现不符，先实测再写断言（实测 4）');

    /* ── U-E03 effects.parse 的 rels 口径（契约 §3.2 的锚点卡）── */
    const CJO = JSON.parse(fs.readFileSync(path.join(WEBDIR, 'cards.json'), 'utf8')).cards;
    const relsOf = id => (ENG.effects && CJO[id]) ? ENG.effects.parse(CJO[id]).rels : null;
    const r2199 = relsOf('CH-2199'), r1899 = relsOf('CH-1899'), rI191 = relsOf('IT-0191'), r0202 = relsOf('CH-0202');
    const safeParsed = ENG.effects
      ? [ENG.effects.parse(null), ENG.effects.parse({}), ENG.effects.parse({ eff: null })]
        .every(o => o && o.rels && o.rels.col === false && Array.isArray(o.keys))
      : false;
    chk('U-E03', 'effects.parse 的 rels：CH-2199(オーダーステップ).order=false，CH-1899.col、IT-0191.adj、CH-0202.order；非法输入不抛错',
      'CH-2199 order===false（「オーダー」≠「同オーダー」）；CH-1899 col===true；IT-0191 adj===true；CH-0202 order===true；null/{}/eff:null 返回安全默认值',
      `CH-2199=${JSON.stringify(r2199)}；CH-1899.col=${r1899 && r1899.col}；IT-0191.adj=${rI191 && rI191.adj}；`
      + `CH-0202.order=${r0202 && r0202.order}；安全默认=${safeParsed}`,
      !!r2199 && r2199.order === false && !!r1899 && r1899.col === true
      && !!rI191 && rI191.adj === true && !!r0202 && r0202.order === true && safeParsed,
      'order 若用 /オーダー(?!ステップ|チェンジ)/ 会多命中 37 张（オーダー１つ / チームオーダー / オーダー・ステップ），'
      + '按卡解释就会把不相干的卡点亮成「同序列」');

    /* ── U-E04 按卡解释：只关心同列的 CH-1899 只点亮 rel-col ── */
    const rmE = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI引擎测试', name: 'QA-引擎UI', pass: '' }),
    })).json();
    roomsCreated[rmE.room] = true;
    const ue = await boot({ engine: true });
    stubTableRect(ue.w);
    ue.w.eval(`me = {seat:'1', token:'${rmE.token}', room:'${rmE.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1000);
    await ue.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-1899'] });
    await ue.w.LyceeApp.op({ op: 'draw', n: 1 });
    await sleep(250);
    const handId = (((ue.w.LyceeApp.getState().zones || {})['1'] || {}).hand || [])[0];
    await ue.w.LyceeApp.op({ op: 'move', ids: [handId && handId.i], zone: 'field', slot: 'K' });
    await sleep(600);
    const fid = (((ue.w.LyceeApp.getState().zones || {})['1'] || {}).field || [])[0];
    const fim = ue.w.document.querySelector(`#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="${fid && fid.i}"]`);
    // 真走选中路径：app.js 在 pointerdown 里写 selected，只在 renderTable 时把 .sel 写回 DOM
    if (fim) {
      const pe = (t) => new ue.w.MouseEvent(t, { bubbles: true, cancelable: true, view: ue.w, button: 0, clientX: 1200, clientY: 500 });
      fim.dispatchEvent(pe('pointerdown'));
      await sleep(40);
      fim.dispatchEvent(pe('pointerup'));
      await sleep(80);
    }
    ue.w.eval('renderTable()');
    await sleep(80);
    const selN = ue.w.document.querySelectorAll('#table .cardimg.sel').length;
    ue.w.LyceeRules.forceUpdate();          // 跳过指纹去重，立刻按当前选中重算高亮
    await sleep(150);
    const cnt = cls => ue.w.document.querySelectorAll('#table .slot-cell.' + cls).length;
    const explE = ue.w.document.querySelector('#ruleExpl');
    const explTxt = explE ? (explE.textContent || '') : '';
    const colN = cnt('rel-col'), adjN = cnt('rel-adj'), ordN = cnt('rel-order');
    chk('U-E04', '选中「只关心同列」的 CH-1899 后只点亮 rel-col，rel-adj / rel-order 一格都不亮，顶栏 #ruleExpl 说明关心项',
      '选中 1 张卡（.cardimg.sel=1）；1K 的同列格带 rel-col（≥1）；带 rel-adj / rel-order 的 .slot-cell 数为 0；'
      + '#ruleExpl 可见、文案含「同列」，不含「相邻」「同序列」',
      `选中=${selN}；rel-col=${colN} 格、rel-adj=${adjN} 格、rel-order=${ordN} 格；`
      + `#ruleExpl=${explE ? `hidden=${explE.hidden} ${JSON.stringify(explTxt)}` : 'missing'}`,
      selN === 1 && colN > 0 && adjN === 0 && ordN === 0
      && !!explE && explE.hidden === false && /同列/.test(explTxt)
      && !/相邻/.test(explTxt) && !/同序列/.test(explTxt),
      '旧行为是「选中就三类全亮」，等于把什么都标一遍；按卡解释的意义就是只留这张卡真正用得上的那几类。'
      + 'adj/order 也亮 ⇒ rels 过滤没生效（或 caredKinds 退回 null）');

    /* ── U-E05 引擎缺失 → 静默降级到旧逻辑（三类全亮），不抛错、不 console.error ── */
    const errBefore = ue.errors.length;
    delete ue.w.LyceeEngine;                                  // 模拟 engine/*.js 404 / 老缓存
    if (typeof ue.w.LyceeEngine !== 'undefined') ue.w.LyceeEngine = undefined;
    const lost = !ue.w.LyceeEngine;
    let threw = '';
    try {
      ue.w.LyceeRules.onState(ue.w.LyceeApp.getState(), ue.w.LyceeApp.getMe());
      await sleep(260);
      ue.w.LyceeRules.forceUpdate();
      await sleep(150);
    } catch (e) { threw = String((e && e.message) || e); }
    const colN2 = cnt('rel-col'), adjN2 = cnt('rel-adj'), ordN2 = cnt('rel-order');
    const expl2 = ue.w.document.querySelector('#ruleExpl');
    const errAfter = ue.errors.length;
    chk('U-E05', 'window.LyceeEngine 不存在时 rules.js 仍正常：不抛错、无 console.error，回落旧逻辑（三类全亮）且 #ruleExpl 收起',
      'typeof window.LyceeEngine==="undefined"；onState/forceUpdate 不抛异常、errors 计数不变；'
      + 'rel-col / rel-adj / rel-order 三类都重新亮起（= 旧行为）；#ruleExpl 隐藏',
      `删除生效=${lost}；抛错=${threw || '无'}；errors ${errBefore}→${errAfter}；`
      + `rel-col=${colN2} rel-adj=${adjN2} rel-order=${ordN2}；#ruleExpl hidden=${expl2 ? expl2.hidden : 'missing'}`,
      lost && !threw && errAfter === errBefore && colN2 > 0 && adjN2 > 0 && ordN2 > 0
      && !!expl2 && expl2.hidden === true,
      'jsdom 与老缓存都可能没有 engine 目录：任何「引擎不在就整块功能消失」或 console.error 的写法都会在这里变红');

    ue.dom.window.close();
    ew.window.close();

    /* ════ U-E06 / U-E07：共用一次 boot（同 state、同选中卡，两个断言的观测面必须一致）════
       选 1P 的 G 格（非中列，镜像能看出来）：卡片的 rels 三类全 false → 走「旧行为三类全亮」，
       于是同列的其他 3 格（1J / 2I / 2L）与相邻、同序列都会亮，self 那格必须一个类都没有。
       ⚠️ P0-b（docs/32 §2.4）：服务端现在会对「手牌角色 → 自己场地格」判登场制限点阵。
       原来这里用 CH-0003（wRw/RwR，G 是白点）—— 服务端会正当拒绝这条 move，卡根本不上场，
       后面「选中 1P 的 G 格卡」就选不到任何东西（U-E06/E07/E09 一起红）。
       换成 CH-1649：RRR/RRR（六格皆可登场）、cost 2、效果文本为空 ⇒ rels 三类全 false，
       正好保持「走旧行为三类全亮」这个被测前提不变。断言一个字未改。 */
    const rmG = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI引擎G', name: 'QA-引擎G', pass: '' }),
    })).json();
    roomsCreated[rmG.room] = true;
    const ug = await boot({});                    // 默认注入引擎（裁决 B）
    stubTableRect(ug.w);
    ug.w.eval(`me = {seat:'1', token:'${rmG.token}', room:'${rmG.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1000);
    await ug.w.LyceeApp.op({ op: 'init', open: 0, cards: [RELCH] });
    await ug.w.LyceeApp.op({ op: 'draw', n: 1 });
    await sleep(250);
    const gHand = (((ug.w.LyceeApp.getState().zones || {})['1'] || {}).hand || [])[0];
    await ug.w.LyceeApp.op({ op: 'move', ids: [gHand && gHand.i], zone: 'field', slot: 'G' });
    await sleep(600);
    const gIm = ug.w.document.querySelector('#table .zone[data-zone="field"][data-seat="1"] .cardimg');
    if (gIm) {
      const pe = t => new ug.w.MouseEvent(t, { bubbles: true, cancelable: true, view: ug.w, button: 0, clientX: 1200, clientY: 500 });
      gIm.dispatchEvent(pe('pointerdown')); await sleep(40);
      gIm.dispatchEvent(pe('pointerup')); await sleep(80);
    }
    ug.w.eval('renderTable()');
    await sleep(80);
    const gSelN = ug.w.document.querySelectorAll('#table .cardimg.sel').length;
    ug.w.LyceeRules.forceUpdate();
    await sleep(150);

    const cellAt = (seat, slot) => ug.w.document.querySelector(`#table .slot-cell[data-seat="${seat}"][data-slot="${slot}"]`);
    const kindsAt = (seat, slot) => {
      const c = cellAt(seat, slot);
      return c ? ['order', 'adj', 'col'].filter(k => c.classList.contains('rel-' + k)) : null;
    };
    const selfKinds = kindsAt('1', 'G');
    const selfCell = cellAt('1', 'G');
    const colOthers = [['1', 'J'], ['2', 'I'], ['2', 'L']].map(([s, l]) => `${s}${l}=${(kindsAt(s, l) || []).join('+') || '空'}`);
    const colOthersOK = [['1', 'J'], ['2', 'I'], ['2', 'L']].every(([s, l]) => ((kindsAt(s, l)) || []).includes('col'));
    chk('U-E06', '选中 1P 的 G 格卡后，「自己那格」不带任何 rel-* class；同列其余 3 格带 rel-col',
      '1|G 的 classList 不含 rel-order / rel-adj / rel-col，且无 data-rel；1|J、2|I、2|L 三格都带 rel-col',
      `选中=${gSelN}；1|G class=${selfCell ? JSON.stringify(selfCell.className) : 'missing'} rel=${JSON.stringify(selfKinds)} `
      + `data-rel=${selfCell && selfCell.dataset.rel ? selfCell.dataset.rel : '无'}；同列其余：${colOthers.join('、')}`,
      gSelN === 1 && Array.isArray(selfKinds) && selfKinds.length === 0
      && !(selfCell && selfCell.dataset.rel) && colOthersOK,
      '引擎的 col/order 含自己（几何定义要求），但高亮语义是「哪些**其他**格会被影响」；'
      + '自己那格已有 .cardimg.sel 描边，再叠 rel-col 的 inset 会与选中态打架、并被误读成「本格也是目标」');

    /* ── U-E08 钉住**几何契约本身**（docs/19 §3.1，不是渲染口径）：col/order 含自己，adj 不含 ──
       守卫目的：以后有人「为了视觉好看」把 self 从几何层剔掉（而不是在渲染层剔），这条立刻红。
       与 U-E06 分工：U-E08 = 函数返回值（4 格 / 3 格 / 不含自身），U-E06 = 桌面点亮（不含 self）。 */
    const relKP = ug.w.LyceeRules.slotsRelated(ug.w.LyceeApp.getState(), '1', 'K');
    const hasP = (arr, s, l) => (arr || []).some(x => x.seat === s && x.slot === l);
    const kCol = relKP.col.length, kOrd = relKP.order.length, kAdj = relKP.adj.length;
    chk('U-E08', 'slotsRelated(\'1\',\'K\') 的几何口径：col 4 格含自己、order 3 格含自己、adj 不含自己'
      + '（守 docs/19 §3.1 几何契约，不是渲染口径）',
      "col.length===4 且含 {seat:'1',slot:'K'}；order.length===3 且含自己；adj 不含自己（原文 678「そのフィールドは含みません」）",
      `col=${kCol} 格 ${(relKP.col || []).map(x => x.seat + x.slot).join(',')}（含自己=${hasP(relKP.col, '1', 'K')}）；`
      + `order=${kOrd} 格 ${(relKP.order || []).map(x => x.seat + x.slot).join(',')}（含自己=${hasP(relKP.order, '1', 'K')}）；`
      + `adj=${kAdj} 格 ${(relKP.adj || []).map(x => x.seat + x.slot).join(',')}（含自己=${hasP(relKP.adj, '1', 'K')}）`,
      kCol === 4 && hasP(relKP.col, '1', 'K')
      && kOrd === 3 && hasP(relKP.order, '1', 'K')
      && kAdj > 0 && !hasP(relKP.adj, '1', 'K'),
      '几何集合被「顺手减 self」是最隐蔽的一次回归：渲染看起来一样（都少一格），但所有拿它做集合运算的'
      + '地方（dir.*、跨格检索、将来的卡效自动结算）都会静默少一格');

    // U-E07：同一 state、同一选中卡，引擎在场 vs 删掉 engine 后的 [data-rel] 集合必须逐格相等。
    const snapRel = () => {
      const out = [];
      for (const c of ug.w.document.querySelectorAll('#table .slot-cell[data-rel]'))
        out.push(c.dataset.seat + '|' + c.dataset.slot + ':' + String(c.dataset.rel || '').split(' ').filter(Boolean).sort().join('+'));
      return out.sort();
    };
    const snapEngine = snapRel();
    delete ug.w.LyceeEngine;
    if (typeof ug.w.LyceeEngine !== 'undefined') ug.w.LyceeEngine = undefined;
    ug.w.LyceeRules.onState(ug.w.LyceeApp.getState(), ug.w.LyceeApp.getMe());
    await sleep(260);
    ug.w.LyceeRules.forceUpdate();
    await sleep(150);
    const snapLegacy = snapRel();
    const sameSet = JSON.stringify(snapEngine) === JSON.stringify(snapLegacy);
    const diff = snapEngine.filter(x => !snapLegacy.includes(x)).concat(snapLegacy.filter(x => !snapEngine.includes(x)));
    chk('U-E07', '引擎在场时与删除引擎后的高亮集合逐格相同（engine/geom 与 slotsRelatedLegacy 等价）',
      '两次 [data-rel] 的 (seat|slot:类别) 列表完全相同；集合非空（本例并集恰 5 格：同列3 + 同序列2 与相邻2 去重后）；'
      + '且不含选中格 1|G（self 不是高亮目标）',
      `引擎=${snapEngine.length} 格 ${JSON.stringify(snapEngine)}；降级=${snapLegacy.length} 格 ${JSON.stringify(snapLegacy)}；相等=${sameSet}`
      + (diff.length ? `；差异=${JSON.stringify(diff)}` : ''),
      sameSet && snapEngine.length >= 5 && !snapEngine.some(x => x.startsWith('1|G:'))
      && !snapLegacy.some(x => x.startsWith('1|G:')),
      '这条是「引擎替换旧手拼实现」的等价性护栏：一旦几何口径分叉（镜像轴、列宽、是否含自己），'
      + '这里会立刻列出不一致的格子，而不是让玩家看到差一格的高亮');

    ug.dom.window.close();

    /* ════ U-E09 多选（≥2 张）时 #ruleExpl 必须收起（P1 裁决，依据 docs/19 §1-3）════
       实测过的错配：同时选中 A（关心同列）与 B（不关心任何关系）→ 顶栏写「此卡关心：同列」，
       桌面却因为 B 走「三类全亮」兜底而亮了 adj / order，两处对不上。
       多选时「此卡」这个指代本身不成立 → 一律 hidden。
       ⚠️ 选中态直接往 .cardimg 上写 class：app.js 的选中入口（attachDrag，line 1232）在 ctrlKey 下
       **既不清空也不追加**，根本没有多选路径，而 .cardimg.sel 是 rules.js 唯一的信息源。
       写完之后只能调 forceUpdate()，绝不能再走 renderTable() —— 那会用 app.js 私有的 selected 盖回来。
       同时跑一个单卡对照（去掉 B 的 .sel）：必须重新出现且文案含「同列」，
       否则「永远 hidden」也能骗过这条断言。 */
    const rmM = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI引擎多选', name: 'QA-引擎多选', pass: '' }),
    })).json();
    roomsCreated[rmM.room] = true;
    const um = await boot({});
    stubTableRect(um.w);
    um.w.eval(`me = {seat:'1', token:'${rmM.token}', room:'${rmM.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1000);
    // P0-b：B 那张同样要摆到自己的 G 格。CH-0003 的 G 是白点（服务端会拒），换成六格皆可的 CH-1649；
    // 契约前提「B 不关心任何关系」由它空的效果文本保证（与原来 CH-0003 的 rels 三类全 false 等价）。
    await um.w.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-1899', RELCH] });
    await um.w.LyceeApp.op({ op: 'draw', n: 2 });
    await sleep(250);
    const mHand = (((um.w.LyceeApp.getState().zones || {})['1'] || {}).hand || []);
    const pick = cid => mHand.find(x => x && x.c === cid);
    const hA = pick('CH-1899'), hB = pick(RELCH);            // A=关心同列，B=不关心任何关系
    await um.w.LyceeApp.op({ op: 'move', ids: [hA && hA.i], zone: 'field', slot: 'K' });
    await um.w.LyceeApp.op({ op: 'move', ids: [hB && hB.i], zone: 'field', slot: 'G' });
    await sleep(700);
    const mField = (((um.w.LyceeApp.getState().zones || {})['1'] || {}).field || []);
    const idA = (mField.find(x => x && x.c === 'CH-1899') || {}).i;
    const idB = (mField.find(x => x && x.c === RELCH) || {}).i;
    const imgOf = id => um.w.document.querySelector(`#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="${id}"]`);
    const imA = imgOf(idA), imB = imgOf(idB);
    if (imA) imA.classList.add('sel');
    if (imB) imB.classList.add('sel');
    const mSelN = um.w.document.querySelectorAll('#table .cardimg.sel').length;
    um.w.LyceeRules.forceUpdate();                          // 跳过指纹去重，立刻按当前选中重算
    await sleep(150);
    const mExpl = um.w.document.querySelector('#ruleExpl');
    const mTxt = mExpl ? (mExpl.textContent || '') : '';
    const mTitle = mExpl ? mExpl.getAttribute('title') : null;
    // ⚠️ hidden 必须**当场**取成布尔：mExpl 是活节点，后面单卡对照会把它改回 false，
    //    在 chk() 里再读 mExpl.hidden 拿到的是「对照之后」的值（曾经因此把正确的实现判成红的）。
    const mHidden = mExpl ? mExpl.hidden : null;
    const litKinds = ['rel-col', 'rel-adj', 'rel-order']
      .filter(c => um.w.document.querySelectorAll('#table .slot-cell.' + c).length > 0);
    // 单卡对照：只留 A 的 .sel，必须重新出现
    if (imB) imB.classList.remove('sel');
    um.w.LyceeRules.forceUpdate();
    await sleep(150);
    const oneExpl = um.w.document.querySelector('#ruleExpl');
    const oneTxt = oneExpl ? (oneExpl.textContent || '') : '';
    const oneHidden = oneExpl ? oneExpl.hidden : null;
    chk('U-E09', '同时选中 2 张卡（A 关心同列 / B 不关心任何关系）→ #ruleExpl 为 hidden；退成单选 A 后重新出现且含「同列」',
      '2 张 .sel 时 #ruleExpl.hidden===true 且 textContent 为空；此时桌面仍有 rel-* 亮起（B 走三类全亮兜底，断言非空防「本来就全空」）；'
      + '去掉 B 的 .sel 后 hidden===false 且文案含「同列」',
      `两张 .sel=${mSelN}；多选态：hidden=${mHidden} text=${JSON.stringify(mTxt)} title=${JSON.stringify(mTitle)} 亮起=${JSON.stringify(litKinds)}；`
      + `单卡对照：hidden=${oneHidden} text=${JSON.stringify(oneTxt)}`,
      mSelN === 2 && mHidden === true && mTxt === '' && mTitle === null
      && litKinds.length > 0
      && oneHidden === false && /同列/.test(oneTxt),
      '多选时 cared 是各卡关心项的并集，而高亮是逐卡过滤后再合并 —— 两者必然对不上：'
      + '「此卡关心：同列」旁边亮着相邻/同序列，玩家会以为其中一条是错的。§1-3：无法准确解释时宁可不显示');

    /* ── U-E10 #logPanel 的 top 必须走 --tbH，且 #topbar 的 z-index 要压过窄屏日志 ──
       ⚠️ jsdom 不加载外链样式表、也不做布局（getBoundingClientRect 恒 0），所以这里只能查
       style.css 的**文本**：正则取 #logPanel / #topbar 规则体。真浏览器的排版结果由
       tools/shot.js 的两档截图 + elementFromPoint 验证（脚本里做不了）。
       ⚠️ #logPanel 在 CSS 里有 4 段（旧版 / 生效版 / 两个 @media 只改宽度），不能只取第一条或最后一条：
       断言写成「任意一条含 top:calc(var(--tbH)」+「没有任何一条含 top:52px」。 */
    const logAll = [...STYLE.matchAll(/#logPanel\{([^}]*)\}/g)].map(m => m[1]);
    const tbZ = [...STYLE.matchAll(/#topbar\{([^}]*)\}/g)]
      .map(m => Number((/z-index\s*:\s*(-?\d+)/.exec(m[1]) || [])[1]))
      .filter(n => !Number.isNaN(n));
    const tbZMax = tbZ.length ? Math.max.apply(null, tbZ) : 0;
    const rootBlk = (/:root\{([^}]*)\}/.exec(STYLE) || [])[1] || '';
    const varOK = /--tbH\s*:\s*\d+px/.test(rootBlk);
    const topCalc = logAll.some(b => /top\s*:\s*calc\(var\(--tbH\)/.test(b));
    const noHard52 = !logAll.some(b => /top\s*:\s*52px/.test(b));
    const guard = /if\s*\(\s*h\s*>\s*0\s*\)/.test(SRC['rules.js'] || '');
    chk('U-E10', '#logPanel 的 top = calc(var(--tbH)+4px)（:root 有 --tbH 兜底），#topbar z-index > 56（窄屏日志 56）',
      'style.css 文本：:root 含 --tbH:<n>px；#logPanel 的若干规则体中有 top:calc(var(--tbH) …且**没有任何一条**还是 top:52px；'
      + '#topbar 规则体里的 z-index > 56（且低于 #modal 60）；rules.js 里 syncTopbarH 的 if(h>0) 闸门还在（jsdom 恒 0，去掉会写成 0px）',
      `--tbH 声明=${varOK}；#logPanel 共 ${logAll.length} 段，top=calc=${topCalc} 无硬编码 52px=${noHard52}；`
      + `#topbar z-index=${JSON.stringify(tbZ)}（max=${tbZMax}）；h>0 闸门=${guard}`,
      varOK && topCalc && noHard52 && tbZMax > 56 && tbZMax < 60 && guard,
      'top:52px 是硬编码：≤1100px 时顶栏折成两行、实际高度 >52，日志面板就会盖住整条 #ruleExpl'
      + '（实测 1024×700 下 elementFromPoint 打出来是 logPanel）；而窄屏 logPanel 的 z-index:56 反过来又压住 #topbar:52，'
      + '所以两步都要做 —— 只改高度不改层叠，重叠时仍然是日志赢');

    /* ── U-E11 页面上不许出现「规则 <行号>」这类引用（Master 2026-11-02 要求）──
       玩家看到「规则 640-658」既无从核对、也没有任何用处 —— 规则出处属于开发者信息，
       只该留在代码注释与 docs/ 里。这里扫的是**真实 DOM**（可见文本节点 + 全部 title 属性），
       不是查源码文本：源码注释里写行号是对的，不该被这条打红。
       ⚠️ 必须排除 <script>/<style> 的文本节点（jsdom 不执行外链样式，但也有内联的）。 */
    const RULE_NO = /规则\s*[0-9０-９]/;
    const badText = [], badTitle = [];
    const docN = um.w.document;
    const walker = docN.createTreeWalker(docN.body, 4 /* SHOW_TEXT */, null);
    let tn;
    while ((tn = walker.nextNode())) {
      const p = tn.parentNode;
      const tag = p && p.nodeName ? String(p.nodeName).toLowerCase() : '';
      if (tag === 'script' || tag === 'style') continue;
      const v = tn.nodeValue || '';
      if (RULE_NO.test(v)) badText.push(v.trim().slice(0, 60));
    }
    const titledEls = Array.from(docN.querySelectorAll('[title]'));
    for (const el of titledEls) {
      const t = el.getAttribute('title') || '';
      if (RULE_NO.test(t)) badTitle.push(t.slice(0, 60));
    }
    chk('U-E11', '页面上（可见文本 + 所有 title）不含「规则 <行号>」这类引用',
      '遍历 #table 内外的全部文本节点与 [title]，命中 /规则\\s*[0-9０-９]/ 的必须为 0；'
      + '同时 [title] 元素数 > 3（防止「页面上压根没有 title」把这条测成空绿）',
      `命中文本=${badText.length} 条${badText.length ? '：' + JSON.stringify(badText) : ''}；`
      + `命中 title=${badTitle.length} 条${badTitle.length ? '：' + JSON.stringify(badTitle) : ''}；`
      + `扫描的 [title] 元素=${titledEls.length} 个`,
      badText.length === 0 && badTitle.length === 0 && titledEls.length > 3,
      '规则行号是开发者信息，不该出现在玩家界面：既无法核对，也让提示条变长挤掉真正有用的「几格」。'
      + '要解释判定就写「是什么」（同列 / 相邻 / 同序列 各自的白话），不要写「第几行」。'
      + '源码注释里的行号不受本条约束 —— 那是给下一个改代码的人看的');

    um.dom.window.close();
  }

  /* ─────── N. 自动结算 UI（v4.0 / docs/28 §2；任务卡 T-025 追加段）───────
   * A-U01 开关存在 + 默认开 + 点一次落 localStorage
   * A-U02 关掉时「手牌 → 宣言区」仍是老路径 declCost（手动桌面不许被打断）
   * A-U03 chain 有数据时宣言区显示窗口 / 优先权，且不含规则行号
   * A-U04 window==='response' 且自己是 priority 时「无对应」可见可点，点后 wire 有 {op:'pass'}
   *
   * ⚠️ A-U03 / A-U04 依赖 T-024 的后端 5 个 op。状态一律走**真实 op** 造：
   *    1P 用本页 LyceeApp.op，2P 用真实 token 直接打 api.php —— 往内部 S 里塞假 chain 只能证明
   *    「渲染函数能画一个对象」，证明不了「服务端吐出来的 chain 能画出来」（docs/17 §4.4 的红线）。
   *    后端没就绪时这两条会红，那是**如实反映**，不许放宽断言。 */
  section('N. 自动结算 UI（开关 / 窗口提示 / 无对应）');
  {
    /* ── A-U01 顶栏开关：存在、默认开、点一次变关并落 localStorage ── */
    const n1 = await boot({});
    const btn1 = n1.w.document.querySelector('#btnAutoResolve');
    const press0 = btn1 ? btn1.getAttribute('aria-pressed') : null;
    const ls0 = n1.w.localStorage.getItem('lycee_auto_resolve');
    if (btn1) btn1.dispatchEvent(new n1.w.MouseEvent('click', { bubbles: true, cancelable: true, view: n1.w }));
    await sleep(150);
    const press1 = btn1 ? btn1.getAttribute('aria-pressed') : null;
    const ls1 = n1.w.localStorage.getItem('lycee_auto_resolve');
    chk('A-U01', '顶栏「自动结算」开关 #btnAutoResolve 存在、默认开（aria-pressed=true）；点一次变关且 localStorage 落值',
      '#btnAutoResolve 在 DOM 里；初始 aria-pressed="true" 且 localStorage 里没有 lycee_auto_resolve（= 默认开）；'
      + '点一次后 aria-pressed="false"，localStorage["lycee_auto_resolve"]==="false"',
      `按钮=${!!btn1}；初态 aria-pressed=${JSON.stringify(press0)} localStorage=${JSON.stringify(ls0)}；`
      + `点击后 aria-pressed=${JSON.stringify(press1)} localStorage=${JSON.stringify(ls1)}`,
      !!btn1 && press0 === 'true' && ls0 === null && press1 === 'false' && ls1 === 'false',
      '默认必须开（AGENTS.md §0 的 v4.0 边界反转）：默认关等于把自动结算藏起来，玩家永远看不到这条链路；'
      + '而 aria-pressed 与 localStorage 不一致就是「刷新后开关自己跳回去」，比不能切更糟');
    n1.dom.window.close();

    /* ── A-U02 手动模式：手牌 → 宣言区**仍**是 declCost（老路径一字不变）──
       ⚠️ 用真实点击关开关（不是直接改 localStorage）：判据函数 autoResolveOn() 必须真的被走到。
       卡选 CH-0003：卡面无「コストとして宣言する」⇒ 不弹二选一，直接静默 declCost（L-U55 ⑤ 的反证卡）。 */
    const rm2 = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI自动2', name: 'QA-自动结算手动', pass: '' }),
    })).json();
    roomsCreated[rm2.room] = true;
    const n2 = await boot({});
    stubTableRect(n2.w);
    const w2 = n2.w, sent2 = tapOps(w2);
    w2.eval(`me = {seat:'1', token:'${rm2.token}', room:'${rm2.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1100);
    click(w2, '#btnAutoResolve');                 // → 手动桌面
    await sleep(140);
    const off2 = w2.localStorage.getItem('lycee_auto_resolve');
    const pressOff2 = (w2.document.querySelector('#btnAutoResolve') || {}).getAttribute
      ? w2.document.querySelector('#btnAutoResolve').getAttribute('aria-pressed') : null;
    await w2.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002', 'CH-0003'] });
    await w2.LyceeApp.op({ op: 'draw', n: 3 });
    await sleep(220);
    const st2 = w2.LyceeApp.getState().zones['1'];
    const idPh2 = (st2.hand.find(c => c.c === 'CH-0001') || {}).i;
    const idCo2 = (st2.hand.find(c => c.c === 'CH-0003') || {}).i;
    await w2.LyceeApp.op({ op: 'move', ids: [idPh2], zone: 'field', slot: 'G' });
    await w2.LyceeApp.op({ op: 'declAdd', id: idPh2 });     // 造一条有内容的连锁（seq=1）
    await sleep(320);
    // jsdom 无布局：坐标按 ZR['1'].decl = [330,470,650,170] 手算（同 L-U55）
    const slotX2 = k => 330 + 130 * (k - 1) + 65;
    const slotY2 = 470 + 18 + (170 - 18) / 2;
    const handImg2 = w2.document.querySelector(`#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cardid="${idCo2}"]`);
    sent2.length = 0;
    if (handImg2) await dragCardTo(w2, handImg2, slotX2(1), slotY2);
    const cost2 = sent2.filter(o => o.op === 'declCost').pop();
    const stray2 = sent2.filter(o => o.op === 'declare');
    chk('A-U02', '手动模式（开关关）把手牌拖进宣言区付费位 → wire 上**仍是** {op:"declCost"}，老路径没被打断',
      '点 #btnAutoResolve 关掉后（aria-pressed=false、localStorage="false"）；拖 CH-0003 到第 1 条连锁槽 → '
      + 'wire 里出现且仅出现 {op:"declCost", seq:1, ids:[该卡实例]}，**一个 declare 都没有**，也不弹二选一菜单',
      `开关=${JSON.stringify(off2)} / aria-pressed=${JSON.stringify(pressOff2)}；拖拽=${!!handImg2}；`
      + `wire=${JSON.stringify(sent2.map(o => o.op))}；declCost=${JSON.stringify(cost2 || null)}；declare 次数=${stray2.length}`,
      off2 === 'false' && pressOff2 === 'false' && !!handImg2
      && !!cost2 && cost2.seq === 1 && JSON.stringify(cost2.ids) === JSON.stringify([idCo2])
      && stray2.length === 0,
      '这是整条改造的安全带：手动桌面（关掉自动结算）必须**一字不差**保留原有交互，'
      + '费用位该收卡就收卡。判据一旦散落在多处各判一次，就会出现「开着自动结算也在发 declCost」，'
      + '两条路交叉后服务端的 decl 与 chain 会互相打架（docs/28 §5 风险 1）');

    /* ── A-U03 / A-U04：chain 由真实 op 造（2P 用真 token 宣言 → window=response、priority=1）──
       为什么必须让**对方**先宣言：声明之后优先权交给对手，只有对手宣言完，1P 才是 priority，
       「无对应」按钮才会出现。自己宣言时 priority 是对方 —— 那种状态测不到 A-U04。 */
    const rm3 = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI自动3', name: 'QA-自动结算连锁', pass: '' }),
    })).json();
    roomsCreated[rm3.room] = true;
    const join3 = await (await fetch(API + '?act=join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI自动3b', room: rm3.room, pass: '' }),
    })).json();
    const n3 = await boot({});
    stubTableRect(n3.w);
    const w3 = n3.w, sent3 = tapOps(w3);
    w3.eval(`me = {seat:'1', token:'${rm3.token}', room:'${rm3.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1100);
    const on3 = (w3.LyceeApp.autoResolveOn && typeof w3.LyceeApp.autoResolveOn === 'function')
      ? w3.LyceeApp.autoResolveOn() : null;
    const apiOp3 = (token, ops) => fetch(API + '?act=op', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: rm3.room, pass: '', token, ops }),
    }).then(r => r.json());

    /* ① 1P 走真实 UI 宣言一张（拖手牌进宣言区）：
       2026-12-06 契约：declare 成功 = 卡**立刻离开手牌进 zones.decl（dq=seq）**，
       所以这里同时验「拖拽发了 declare」与「宣言区里真的能看到那张卡」。 */
    await w3.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0003', 'CH-0001', 'CH-0002'] });
    await w3.LyceeApp.op({ op: 'draw', n: 3 });
    await sleep(260);
    const hand1 = (w3.LyceeApp.getState().zones['1'] || {}).hand || [];
    const declCard3 = (hand1.find(c => c.c === 'CH-0003') || {}).i;
    const handBefore3 = hand1.length;
    const slotX3 = k => 330 + 130 * (k - 1) + 65;
    const slotY3 = 470 + 18 + (170 - 18) / 2;
    const hImg3 = w3.document.querySelector(`#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cardid="${declCard3}"]`);
    sent3.length = 0;
    if (hImg3) await dragCardTo(w3, hImg3, slotX3(1), slotY3);
    const decWire3 = sent3.filter(o => o.op === 'declare').pop();
    await sleep(420);
    const st3a = w3.LyceeApp.getState();
    const declNow3 = ((st3a.zones || {})['1'] || {}).decl || [];
    const declEntry3 = declNow3.find(c => c && c.i === declCard3) || null;
    const handAfter3 = (((st3a.zones || {})['1'] || {}).hand || []).length;
    const mineChain3 = st3a.chain || null;

    /* ② 2P 用真 token 宣言一张 → 优先权回到 1P（window=response、priority='1'），
       「无对应」按钮才有出现的时机（自己宣言完时优先权在对方）。 */
    await apiOp3(join3.token, [{ op: 'init', open: 0, cards: ['CH-0002', 'CH-0003'] }, { op: 'draw', n: 2 }]);
    await sleep(260);
    const st2raw = await (await fetch(`${API}?act=state&room=${rm3.room}&pass=&token=${join3.token}&rev=0`)).json();
    const hand2 = ((st2raw.zones || {})['2'] || {}).hand || [];
    const declId3 = (hand2[0] || {}).i;
    const dec3 = declId3 != null ? await apiOp3(join3.token, [{ op: 'declare', ids: [declId3] }]) : null;
    const dec3err = dec3 ? String(dec3.err || '') : '（2P 手牌为空，未发 declare）';
    const chain3 = (dec3 && !dec3.err && dec3.chain) ? dec3.chain : null;
    const seat3 = join3.seat;
    await sleep(1200);                            // 等 700ms 轮询把新 rev 拉回来并重绘
    const bar3 = w3.document.querySelector('#hudActionHost .decl-chain-bar');   // P0-2.1：操作条已迁出宣言区
    const barTxt3 = bar3 ? String(bar3.textContent || '') : '';
    const barTitle3 = bar3 ? String(bar3.getAttribute('title') || '') : '';
    const ruleHit3 = /规则\s*[0-9０-９]/.test(barTxt3 + barTitle3);
    const winTxt3 = /等待对应|结算/.test(barTxt3);
    chk('A-U03', '自动模式：拖手牌进宣言区 = declare，卡进 zones.decl；宣言区顶部显示「当前窗口 / 谁有优先权」，且不写规则行号',
      '① 拖 CH-0003 进宣言区 → wire 有 {op:"declare", ids:[该卡]}；之后 S.zones["1"].decl 里能看到这张卡'
      + '（dq=1、且手牌数 -1）—— 2026-12-06 契约：宣言阶段卡就离开手牌进宣言区；'
      + '② 2P 真 token 再宣言一张后（window=response、priority=1），1P 的 .zone.decl-zone 出现 .decl-chain-bar，'
      + '文本含「等待对应」或「结算」，data-window / data-priority 与 state 一致；文本与 title 都不命中 /规则\\s*[0-9０-９]/',
      `开关=${JSON.stringify(on3)}；①拖拽=${!!hImg3} wire=${JSON.stringify(decWire3 || null)}；`
      + `宣言区条目=${JSON.stringify(declEntry3 && { i: declEntry3.i, dq: declEntry3.dq, g: declEntry3.g })}；`
      + `手牌 ${handBefore3} → ${handAfter3}；自宣言后 chain=${JSON.stringify(mineChain3 ? { window: mineChain3.window, priority: mineChain3.priority } : null)}；`
      + `②2P 座位=${JSON.stringify(seat3)} declare 拒绝文案=${JSON.stringify(dec3err)}；`
      + `chain=${JSON.stringify(chain3 ? { window: chain3.window, priority: chain3.priority, n: (chain3.items || []).length } : null)}；`
      + `提示条=${!!bar3} data-window=${JSON.stringify(bar3 && bar3.dataset.window)} `
      + `data-priority=${JSON.stringify(bar3 && bar3.dataset.priority)} 文本=${JSON.stringify(barTxt3)} 命中规则行号=${ruleHit3}`,
      on3 === true && !!decWire3 && JSON.stringify(decWire3.ids) === JSON.stringify([declCard3])
      && !!declEntry3 && Number(declEntry3.dq) === 1 && handAfter3 === handBefore3 - 1
      && !!chain3 && chain3.window === 'response' && chain3.priority === '1'
      && !!bar3 && bar3.dataset.window === 'response' && bar3.dataset.priority === '1'
      && winTxt3 && !ruleHit3,
      '玩家看不到窗口就不知道该谁动：自动结算把「该谁做」变成状态机，界面必须把这一步说出来，'
      + '否则双方都只会盯着桌面干等。文案不许写规则行号（玩家无法核对，只会挤掉真正有用的那句），'
      + '要解释就写「等待对应 / 结算」这种**是什么**；'
      + '① 那半条守的是「宣言的卡去哪了」：卡留在手牌会让玩家以为宣言没生效、再拖一次就是重复宣言；'
      + '卡进宣言区才是「宣言进入宣言处理区域」的正确表现（decl.js 已在画它，前端不许自己再造一份）');
    if (!chain3 || !decWire3) {
      console.log('  ↳ A-U03 的后端依赖未就绪（declare 被拒或未返回 chain）：等 T-024 合并后复跑，未放宽任何断言');
    }

    /* ── A-U04 「无对应」按钮：window=response 且自己是 priority 时可见可点 → wire={op:'pass'} ── */
    const chNow3 = (w3.LyceeApp.getState() || {}).chain || null;
    const myTurn3 = !!chNow3 && chNow3.window === 'response' && chNow3.priority === '1';
    const nb3 = w3.document.querySelector('#btnNoRespond');
    const nbOk3 = !!nb3 && nb3.hidden !== true && !nb3.disabled && typeof nb3.onclick === 'function';
    sent3.length = 0;
    if (nb3) nb3.dispatchEvent(new w3.MouseEvent('click', { bubbles: true, cancelable: true, view: w3 }));
    await sleep(800);
    const pass3 = sent3.filter(o => o.op === 'pass').pop();
    chk('A-U04', '「无对应」按钮在 window==="response" 且自己是 priority 时可见可点，点后 wire 出现 {op:"pass"}',
      'state.chain.window==="response" 且 chain.priority===me.seat 时 #btnNoRespond 在 DOM 里、hidden!==true、'
      + '没 disabled 且有 onclick；点一次后 wire 里出现 {op:"pass"}',
      `state.chain=${JSON.stringify(chNow3 ? { window: chNow3.window, priority: chNow3.priority } : null)}；`
      + `按钮=${!!nb3} hidden=${nb3 ? nb3.hidden : '-'} disabled=${nb3 ? nb3.disabled : '-'} `
      + `onclick=${nb3 ? typeof nb3.onclick : '-'}；wire=${JSON.stringify(pass3 || null)}`,
      myTurn3 && nbOk3 && !!pass3,
      '「无对应」是这条链唯一的前进方式：没有它，response 窗口只能靠玩家自己编理由跳过，'
      + '链会永远卡在「等待对应」（docs/28 §3.2：双方都 pass 才进结算）；'
      + '按钮只在轮到自己时出现 —— 提前露出会让玩家点了收到一句服务端拒绝的 toast');
    if (!myTurn3 || !nb3) {
      console.log('  ↳ A-U04 的后端依赖未就绪（chain/pass 未返回）：等 T-024 合并后复跑，未放宽任何断言');
    }

    /* ── A-U06 结算窗口：此时「无对应」必须消失、「结算」出现 ──
       后端口径（2026-12-06 返工）：非链主放弃对应 → 立刻 window='resolve'，宣言者不用再点一次。
       旧口径要双方都 pass，所以这里做一次「还不够就补 2P 的 pass」的兜底，两种实现都能测到终态。 */
    let chNow6 = (w3.LyceeApp.getState() || {}).chain || null;
    let pass2err = '';
    if (chNow6 && chNow6.window !== 'resolve') {
      const p2j = await apiOp3(join3.token, [{ op: 'pass' }]);
      pass2err = String((p2j && p2j.err) || '');
      await sleep(1200);
      chNow6 = (w3.LyceeApp.getState() || {}).chain || null;
    }
    const nb6 = w3.document.querySelector('#btnNoRespond');
    const rb6 = w3.document.querySelector('#btnChainResolve');
    chk('A-U06', '结算窗口：window==="resolve" 且 priority 是我时，「无对应」消失、「结算」出现',
      'state.chain.window==="resolve" 且 chain.priority==="1"；此时 #table 里**没有** #btnNoRespond，'
      + '且有 #btnChainResolve（点它应发 {op:"resolve"}）',
      `state.chain=${JSON.stringify(chNow6 ? { window: chNow6.window, priority: chNow6.priority } : null)}；`
      + `2P 补 pass 的拒绝文案=${JSON.stringify(pass2err)}；#btnNoRespond=${!!nb6}、#btnChainResolve=${!!rb6}`,
      !!chNow6 && chNow6.window === 'resolve' && chNow6.priority === '1' && !nb6 && !!rb6,
      '窗口与按钮必须一一对应：进结算了还留着「无对应」，玩家点下去只会收到服务端「现在不是对应窗口」；'
      + '反过来结算按钮不出现，链就永远停在 resolve 窗口没人收尾');

    /* ── A-U05 / A-U07 新开一局：两次连拖都必须是 declare；支付费用的按钮与 wire ──
       为什么用新房间：n3 的链已经进结算窗口，declare 会被后端拒（「连锁已进入结算」），
       测不到「第二张也发 declare」。这里 deliberately 保持默认开（不点开关）。 */
    const rm5 = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI自动5', name: 'QA-自动结算付费', pass: '' }),
    })).json();
    roomsCreated[rm5.room] = true;
    const n5 = await boot({});
    stubTableRect(n5.w);
    const w5 = n5.w, sent5 = tapOps(w5);
    w5.eval(`me = {seat:'1', token:'${rm5.token}', room:'${rm5.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1100);
    // ⚠️ P1 费用属性匹配（docs/32 §3.1）：payCost 现在校验 cost[] 的属性多重集。
    //   原来这里用 CH-0003（cost=[Flower,Flower]）当宣言卡、CH-0001（a=[Star]）当付费卡 ——
    //   A-U07/A-U08 的判据是「**选一张**手牌 → paid===true」，而 CH-0003 需要 2 点花，一张永远付不清，
    //   而且 CH-0001 是无属性卡（规则 283 不能顶替花属性）。两条断言的前提本身与新规则冲突。
    //   换成「cost 恰 1 点 + 同属性支付卡」：CH-4630（cost=[Sun]）配 CH-1424（a=[Sun]，免费卡），
    //   「选 1 张即付清」这个被测语义一字未改。CH-0001/CH-0002 保留作 A-U05「第二次宣言」的第二张。
    await w5.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-4630', 'CH-0001', 'CH-0002', 'CH-1424'] });
    await w5.LyceeApp.op({ op: 'draw', n: 4 });
    await sleep(240);
    const st5 = w5.LyceeApp.getState().zones['1'];
    const idA5 = (st5.hand.find(c => c.c === 'CH-4630') || {}).i;
    const idB5 = (st5.hand.find(c => c.c === 'CH-0001') || {}).i;
    const idPay5 = (st5.hand.find(c => c.c === 'CH-1424') || {}).i;   // P1：a=[Sun] 的付费卡
    const slotX5 = () => 330 + 65;             // 第 1 条槽中心（宣言区恒有 5 条 130 宽槽）
    const slotY5 = 470 + 18 + (170 - 18) / 2;
    const handImg5 = id => w5.document.querySelector(`#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cardid="${id}"]`);
    // 链还没开 → 不该有「支付费用」
    const payBtn0 = w5.document.querySelector('#btnPayCost');
    sent5.length = 0;
    if (handImg5(idA5)) await dragCardTo(w5, handImg5(idA5), slotX5(), slotY5);
    await sleep(420);
    const declA5 = (w5.LyceeApp.getState().zones['1'].decl || []).some(c => c && c.i === idA5);
    /* 第二张落到**另一条空槽**：第 1 条槽现在住着第一条宣言（自己、未付清），拖回去在今天之后
       意味着「支付费用」（A-U08 守的那条手势）；要测「第二次宣言仍是 declare」必须换一个空格。
       这不削弱本条的目的：decl 区此时已经非空，任何「按 decl 非空就回退 declCost」的实现都会在这里露馅。 */
    if (handImg5(idB5)) await dragCardTo(w5, handImg5(idB5), 330 + 130 * 2 + 65, slotY5);
    await sleep(420);
    const declares5 = sent5.filter(o => o.op === 'declare');
    const costs5 = sent5.filter(o => o.op === 'declCost');
    chk('A-U05', '默认开：连拖两张手牌进宣言区 → wire 上是两次 declare（第二张也**不许**掉回 declCost）',
      '第一张 CH-0003 拖入 → wire 有 declare、卡进 zones.decl；紧接着拖第二张 CH-0001 → wire 再出现一次 declare'
      + '（后端可能因「优先权在对方」拒绝，但**前端发出的意图必须是 declare**）；全程 0 次 declCost；'
      + '开局（无链）时没有 #btnPayCost',
      `declare 次数=${declares5.length} ${JSON.stringify(declares5.map(o => o.ids))}；declCost 次数=${costs5.length}；`
      + `第一张进宣言区=${declA5}；开局 #btnPayCost=${payBtn0 ? '有（错）' : '无'}`,
      !!idA5 && !!idB5 && declares5.length === 2 && costs5.length === 0 && declA5 && !payBtn0,
      '这条专门防「按 decl 区是否非空判断走不走新流程」那类优化复活：宣言一次之后 decl 区就非空，'
      + '一旦有人据此回退到旧 declCost，第二张起就会静默走老路 —— 玩家看到的是「卡进错地方」而不是报错');

    /* ── A-U07 支付费用入口：有自己未付清的条目才出现；点完发 payCost{seq, ids}，付清后消失 ── */
    const payBtn5 = w5.document.querySelector('#btnPayCost');
    const st5b = w5.LyceeApp.getState();
    const ownUnpaid5 = ((st5b.chain || {}).items || []).filter(it => it && it.seat === '1' && it.paid !== true);
    sent5.length = 0;
    let payModal5 = false, picked5 = 0;
    if (payBtn5) {
      payBtn5.dispatchEvent(new w5.MouseEvent('click', { bubbles: true, cancelable: true, view: w5 }));
      await sleep(120);
      payModal5 = w5.document.querySelector('#modal').hidden === false;
      const cards5 = Array.from(w5.document.querySelectorAll('#modalBox .peekcard'));
      // P1：必须挑**属性对得上**的那张（Sun 需求 → a=[Sun] 的 CH-1424）。
      // 弹窗按 hand 数组顺序渲染 .peekcard（app.js:1011 的 for (const c of hand)，无 data-cardid），
      // 点第一张可能点到 CH-0001（a=[Star]，规则 283 不能顶替）→ 服务端会正当拒绝。
      // 这里用「hand 里的下标」定位，断言本身一字未改。
      const handNow5 = (((w5.LyceeApp.getState() || {}).zones || {})['1'] || {}).hand || [];
      const idxPay5 = handNow5.findIndex(c => c && c.i === idPay5);
      const payCard5 = cards5[idxPay5 >= 0 ? idxPay5 : 0] || cards5[0];
      if (payCard5) {
        payCard5.dispatchEvent(new w5.MouseEvent('click', { bubbles: true, cancelable: true, view: w5 }));
        picked5 = 1;
      }
      const go5 = w5.document.querySelector('#payCostGo');
      if (go5) go5.dispatchEvent(new w5.MouseEvent('click', { bubbles: true, cancelable: true, view: w5 }));
      await sleep(600);
    }
    const payWire5 = sent5.filter(o => o.op === 'payCost').pop();
    const st5c = w5.LyceeApp.getState();
    const paid5 = (((st5c.chain || {}).items) || []).map(it => ({ seq: it.seq, paid: it.paid }));
    const payBtnAfter5 = w5.document.querySelector('#btnPayCost');
    chk('A-U07', '「支付费用」按钮：有自己未付清的宣言才出现；点击 → 选手牌 → 发 {op:"payCost", seq, ids}；付清后按钮消失',
      'chain 里有 seat==="1" 且 paid!==true 的条目时 #btnPayCost 出现在 .decl-chain-bar；'
      + '点它 → #modal 打开并列出自己手牌（.peekcard）；选一张 → 点「确认支付」→ wire 有 {op:"payCost", seq:该条 seq, ids:[该卡]}；'
      + '返回的 state 里该条 paid===true 且 #btnPayCost 消失',
      `自己未付清条目=${JSON.stringify(ownUnpaid5.map(it => it.seq))}；按钮=${!!payBtn5} 弹窗=${payModal5} 选中=${picked5}；`
      + `wire=${JSON.stringify(payWire5 || null)}；返回 paid=${JSON.stringify(paid5)}；点完按钮=${payBtnAfter5 ? '仍在（错）' : '消失'}`,
      ownUnpaid5.length === 1 && !!payBtn5 && payModal5 && picked5 === 1
      && !!payWire5 && Number(payWire5.seq) === Number(ownUnpaid5[0].seq)
      && Array.isArray(payWire5.ids) && payWire5.ids.length === 1
      && paid5.some(x => Number(x.seq) === Number(ownUnpaid5[0].seq) && x.paid === true)
      && !payBtnAfter5,
      '没有这个入口，链上的宣言永远 paid=false，而 resolve 又不校验 paid —— 费用可以白嫖；'
      + '按钮的显隐必须跟着 paid 走：付清了还留着，玩家会反复点同一笔费用');

    /* ── A-U08 拖卡到「自己那条未付清的宣言槽」= payCost（手势入口，一次发完不许半付）──
       A-U07 测的是「支付费用」按钮，这条测最自然的手势：把手牌直接拖到自己那条还没付清的宣言上。
       后端判「已付清」的标准是**这一次** ids 全部付掉（api.php:1705），所以断言必须是「一条 payCost、
       且 ids 全是自己手牌里的实例 id、发完 chain.items[k].paid === true」——
       拆成两次就永远拿不到 paid=true，玩家会看到按钮赖着不走。 */
    const rm8 = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UI自动8', name: 'QA-自动结算付费手势', pass: '' }),
    })).json();
    roomsCreated[rm8.room] = true;
    const n8 = await boot({});
    stubTableRect(n8.w);
    const w8 = n8.w, sent8 = tapOps(w8);
    w8.eval(`me = {seat:'1', token:'${rm8.token}', room:'${rm8.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1100);
    // P1 费用属性匹配（docs/32 §3.1）：同 A-U07 —— CH-0003 需 2 点花、一张付不清，
    // 且 CH-0001 是无属性卡（规则 283 不能顶替花）。换成「cost 恰 1 点 + 同属性付费卡」：
    // CH-4630（cost=[Sun]）作宣言卡、CH-1424（a=[Sun]，免费）作付费卡，「拖一张即付清」语义不变。
    await w8.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-4630', 'CH-1424'] });
    await w8.LyceeApp.op({ op: 'draw', n: 2 });
    await sleep(260);
    const st8 = w8.LyceeApp.getState().zones['1'];
    const idA8 = (st8.hand.find(c => c.c === 'CH-4630') || {}).i;
    const idB8 = (st8.hand.find(c => c.c === 'CH-1424') || {}).i;
    const handIds8 = (st8.hand || []).map(c => Number(c.i));
    const slotX8 = k => 330 + 130 * (k - 1) + 65;
    const slotY8 = 470 + 18 + (170 - 18) / 2;
    const handImg8 = id => w8.document.querySelector(`#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cardid="${id}"]`);
    sent8.length = 0;
    if (handImg8(idA8)) await dragCardTo(w8, handImg8(idA8), slotX8(1), slotY8);   // ① 宣言 → 自己未付清的 seq
    // T-056：原 sleep(600) < 桌面 700ms 轮询周期，偶发在 pollState 返回前读到 chain===null 假红；改有界等待
    let ch8a = null, own8 = null;
    for (let t = 0; t < 25; t++) {
      ch8a = (w8.LyceeApp.getState() || {}).chain || null;
      own8 = ((ch8a || {}).items || []).find(it => it && it.seat === '1' && it.paid !== true) || null;
      if (own8) break;
      await sleep(100);
    }
    sent8.length = 0;
    // ② 第二张拖到**同一个槽**（= 自己那条未付清的宣言）→ 这次是支付费用，不是新宣言
    if (handImg8(idB8)) await dragCardTo(w8, handImg8(idB8), slotX8(1), slotY8);
    let ch8b = null;
    for (let t = 0; t < 25; t++) {
      ch8b = (w8.LyceeApp.getState() || {}).chain || null;
      if (own8 && ((ch8b || {}).items || []).some(it => it && Number(it.seq) === Number(own8.seq) && it.paid === true)) break;
      await sleep(100);
    }
    const pay8 = sent8.filter(o => o.op === 'payCost');
    const declAgain8 = sent8.filter(o => o.op === 'declare');
    const paid8 = ((ch8b || {}).items || []).map(it => ({ seq: it.seq, paid: it.paid }));
    const payIds8 = (pay8[0] && Array.isArray(pay8[0].ids)) ? pay8[0].ids : [];
    const idsFromHand8 = payIds8.length > 0 && payIds8.every(x => handIds8.includes(Number(x)));
    chk('A-U08', '把手牌拖到「自己那条未付清的宣言槽」→ 只发**一条** {op:"payCost", seq, ids}（ids 全来自自己手牌），发完该条 paid===true',
      '拖 CH-4630（cost=[Sun]）到第 1 条槽 → declare 成功（生成本方未付清条目）；再把 CH-1424（a=[Sun]）拖到同一槽 → '
      + 'wire 里恰有 1 条 payCost、seq=该条 seq、ids=[CH-1424 的实例]（不含任何非手牌 id）；'
      + '不再出现第二个 declare；等 rev 回来 chain.items 里该条 paid===true',
      `第一次 declare 后 chain=${JSON.stringify(ch8a ? { window: ch8a.window, n: (ch8a.items || []).length } : null)}；`
      + `自己未付清条=${JSON.stringify(own8 && { seq: own8.seq, paid: own8.paid })}；`
      + `payCost 次数=${pay8.length} ${JSON.stringify(pay8.map(o => ({ seq: o.seq, ids: o.ids })))}；`
      + `ids 全来自手牌=${idsFromHand8}；第二个 declare 次数=${declAgain8.length}；返回 paid=${JSON.stringify(paid8)}`,
      !!own8 && pay8.length === 1 && Number(pay8[0].seq) === Number(own8.seq)
      && idsFromHand8 && declAgain8.length === 0
      && paid8.some(x => Number(x.seq) === Number(own8.seq) && x.paid === true),
      '费用「支付」在规则上是宣言的一部分，但本作把它做成了玩家动作（docs/17 §5 的粒度延后）：'
      + '没有手势入口时这条链永远 paid=false，而 resolve 不校验 paid —— 等于费用可白嫖。'
      + '为什么必须一条 wire 发完：后端以「这一次 ids 全部付掉」判 paid，拆成多次就永远付不清');

    /* ── A-U09 链卡不许吃旧菜单 ──
       decl 区同时住着旧幻影/费用卡与链上的真卡，旧右键菜单（确认支付 / 移除幻影）会把链卡当成
       老式宣言区条目：点一下就会发 declPay/declClear，把 chain.items 指向的卡搬走。
       判据：卡的实例 id 在 state.chain.items[].i 里 → 只给只读列表，一个旧 op 都不许发。 */
    const dz8 = w8.document.querySelector('#table .zone.decl-zone[data-seat="1"]');
    sent8.length = 0;
    if (dz8) {
      dz8.dispatchEvent(new w8.MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, view: w8, button: 2, clientX: slotX8(1), clientY: slotY8,
      }));
      await sleep(260);
    }
    const menuTxt8 = String(((w8.document.querySelector('#modalBox') || {}).textContent) || '');
    const oldItems8 = ['确认支付', '移除幻影', '撤销'].filter(t => menuTxt8.indexOf(t) >= 0);
    const listShown8 = w8.document.querySelectorAll('#modalBox .peekcard').length;
    await sleep(320);
    const oldOps8 = sent8.filter(o => ['declCost', 'declPay', 'declClear'].indexOf(o.op) >= 0);
    chk('A-U09', '链上的宣言卡不吃旧右键菜单：右键该槽不出现「确认支付 / 移除幻影 / 撤销」，也不发 declCost / declPay / declClear',
      'chain 里有条目时右键那条 dq 的槽：弹窗里**没有**任何一项旧菜单文案；随后 wire 里 0 条 '
      + 'declCost / declPay / declClear（链卡的撤销只能走链的 op）',
      `右键容器=${!!dz8}；旧菜单命中=${JSON.stringify(oldItems8)}；只读列表卡数=${listShown8}；`
      + `旧 op=${JSON.stringify(oldOps8.map(o => o.op))}；wire 全部=${JSON.stringify(sent8.map(o => o.op))}`,
      !!dz8 && oldItems8.length === 0 && oldOps8.length === 0,
      '这些卡的真身在 chain.items 里挂着索引：旧菜单一旦把它们移进墓地或删掉幻影，'
      + 'chain 就会指向一张不存在的卡（结算时闪退式失败，且没有任何报错可查）');

    /* ── HA-01 结束阶段手牌 >7：手牌区整块高亮 + 调整后消失 ──
       服务端拦截已由 e2e AR-03/turnPass 钉住；这里只验「玩家看得见」与「写入口真的把牌弃掉」。
       造状态：auto 房间、P1 抽 9 张、phaseNext 走到 end（P1 结束主阶段 → P2 结束窗口）。 */
    {
      const rmHA = await (await fetch(API + '?act=create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ player: 'UI手牌高亮', name: 'QA-手牌高亮', pass: '', mode: 'auto' }),
      })).json();
      roomsCreated[rmHA.room] = true;
      const jnHA = await (await fetch(API + '?act=join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ player: 'UI手牌高亮2', room: rmHA.room, pass: '' }),
      })).json();
      const nHA = await boot({});
      stubTableRect(nHA.w);
      const wHA = nHA.w;
      wHA.eval(`me = {seat:'1', token:'${rmHA.token}', room:'${rmHA.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
      await sleep(1100);
      await wHA.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002', 'CH-0003', 'CH-0004', 'CH-0005', 'CH-0006', 'CH-0007', 'CH-0008', 'CH-0009'] });
      await wHA.LyceeApp.op({ op: 'draw', n: 9 });
      await sleep(260);
      await wHA.LyceeApp.op({ op: 'phaseNext' });    // start → main
      await wHA.LyceeApp.op({ op: 'phaseNext' });    // main(P1) → NTP 主阶段窗口
      await (await fetch(API + '?act=op', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: rmHA.room, pass: '', token: jnHA.token, ops: [{ op: 'phaseNext' }] }),
      })).json();                                    // NTP 结束 → end
      await sleep(1400);
      const stHA0 = wHA.LyceeApp.getState() || {};
      const phaseHA = (stHA0.turn || {}).phase || null;
      const handNHA = (((stHA0.zones || {})['1'] || {}).hand || []).length;
      const zoneHA = wHA.document.querySelector('#table .zone[data-zone="hand"][data-seat="1"]');
      const btnHA = wHA.document.querySelector('#btnHandAdjust');
      const litHA = !!zoneHA && zoneHA.classList.contains('hand-over') && !!btnHA;
      let adjustOK = false, afterN = -1;
      if (btnHA) {
        btnHA.dispatchEvent(new wHA.MouseEvent('click', { bubbles: true, cancelable: true, view: wHA }));
        await sleep(220);
        const picksHA = Array.from(wHA.document.querySelectorAll('#modalBox .peekcard')).slice(0, 2);
        for (const p of picksHA) p.dispatchEvent(new wHA.MouseEvent('click', { bubbles: true, cancelable: true, view: wHA }));
        const goHA = wHA.document.querySelector('#handAdjustGo');
        if (goHA) goHA.dispatchEvent(new wHA.MouseEvent('click', { bubbles: true, cancelable: true, view: wHA }));
        await sleep(1100);
        const stHA1 = wHA.LyceeApp.getState() || {};
        afterN = (((stHA1.zones || {})['1'] || {}).hand || []).length;
        const zoneHA2 = wHA.document.querySelector('#table .zone[data-zone="hand"][data-seat="1"]');
        adjustOK = afterN === 7 && !!zoneHA2 && !zoneHA2.classList.contains('hand-over');
      }
      chk('HA-01', '结束阶段手牌 >7：手牌区整块高亮 + 手牌调整按钮；按玩家自选弃到 7 张后高亮消失',
        'auto 房间 P1 在 end 阶段、手牌 9 张：.zone[data-zone="hand"][data-seat="1"] 带 hand-over 且 #btnHandAdjust 在 DOM；'
        + '点按钮选 2 张确认后，手牌变 7、hand-over 类被移除',
        `phase=${JSON.stringify(phaseHA)} 手牌=${handNHA}；高亮+按钮=${litHA}；调整后手牌=${afterN} 高亮消失=${adjustOK}`,
        phaseHA === 'end' && handNHA === 9 && litHA && adjustOK,
        '结束阶段手牌超限是交棒的硬前置（服务端 AR-03 已钉住），但按钮只在角落时玩家看不到「为什么交不了棒」；'
        + '高亮只是视觉提示，不替玩家选牌 —— 选牌仍在 #btnHandAdjust 的弹窗里（不猜原则）');
      nHA.dom.window.close();
    }

    /* ── TC-01 能力 cost 含 [T]：auto 下必须弹角色选择并于同一请求带 tapIds ──
       用 CH-0004 的 創作（cost 仅 T）+ アグレッシブ 的 CH-0079 当付款人（登场即不受 jt 限制）。
       ⚠️ 不能用"cost=T+属性"的能力（如 CH-1899 Repeat）：属性代偿也必须同请求带 costIds，
       本用例只测 [T] 选人入口，改用纯 T 能力才不会把"没付属性费用"误判成 UI 缺口。
       先 manual 摆好两张（auto 下 move→field 会被要求走宣言），再 setMode auto 造链。 */
    {
      const rmT = await (await fetch(API + '?act=create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ player: 'UI代偿T', name: 'QA-能力T代偿', pass: '' }),
      })).json();
      roomsCreated[rmT.room] = true;
      const jnT = await (await fetch(API + '?act=join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ player: 'UI代偿T2', room: rmT.room, pass: '' }),
      })).json();
      const nT = await boot({});
      stubTableRect(nT.w);
      const wT = nT.w, sentT = tapOps(wT);
      wT.eval(`me = {seat:'1', token:'${rmT.token}', room:'${rmT.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
      await sleep(1100);
      const opP2T = ops => fetch(API + '?act=op', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: rmT.room, pass: '', token: jnT.token, ops }),
      }).then(r => r.json());
      await wT.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0004', 'CH-0079', 'CH-0001', 'CH-0002', 'CH-0003'] });
      await wT.LyceeApp.op({ op: 'draw', n: 5 });
      await opP2T([{ op: 'init', open: 0, cards: ['EV-9101', 'CH-0001'] }, { op: 'draw', n: 2 }]);
      await sleep(300);
      const stT0 = wT.LyceeApp.getState().zones['1'];
      const mainT = (stT0.hand.find(c => c.c === 'CH-0004') || {}).i;
      const payT = (stT0.hand.find(c => c.c === 'CH-0079') || {}).i;
      await wT.LyceeApp.op({ op: 'move', ids: [mainT], zone: 'field', slot: 'G' });   // CH-0004 白点格在 H，只能放 G/I
      await wT.LyceeApp.op({ op: 'move', ids: [payT], zone: 'field', slot: 'J' });
      await wT.LyceeApp.op({ op: 'setMode', mode: 'auto' });
      await sleep(260);
      await wT.LyceeApp.op({ op: 'phaseNext' });   // start → main
      await wT.LyceeApp.op({ op: 'phaseNext' });   // main(P1) → NTP 主阶段窗口（P2 可宣言）
      await sleep(260);
      const stT2 = await (await fetch(`${API}?act=state&room=${rmT.room}&pass=&token=${jnT.token}&rev=0`)).json();
      const evT = ((stT2.zones || {})['2'] || {}).hand.find(c => c.c === 'EV-9101') || {};
      await opP2T([{ op: 'declare', ids: [evT.i] }]);     // P2 开链 → 优先权回到 P1
      await sleep(1600);                                   // 等轮询 + act=abilities 拉取
      const btnAbT = wT.document.querySelector('#btnUseAbility');
      let tapWire = null, chainN = 0, payR = null, pickCount = 0;
      if (btnAbT) {
        btnAbT.dispatchEvent(new wT.MouseEvent('click', { bubbles: true, cancelable: true, view: wT }));
        await sleep(320);
        const rep = Array.from(wT.document.querySelectorAll('#modalBox .mitem')).find(b => /創作/.test(String(b.textContent || '')));
        if (rep) rep.dispatchEvent(new wT.MouseEvent('click', { bubbles: true, cancelable: true, view: wT }));
        await sleep(260);
        const picksT = Array.from(wT.document.querySelectorAll('#modalBox .peekcard'));
        pickCount = picksT.length;
        // ⚠️ 不能假设「只有 1 个候选」：ui_flow 的 move 注入 testNoTurnLimit 会连 jt 一起清掉，
        // 所以 CH-0004 自己也会出现在候选里。选**付款人 CH-0079**，并断言 wire 带的是它的实例 id。
        const pickPayT = picksT.find(p => p.dataset && p.dataset.cid === 'CH-0079') || null;
        if (pickPayT) pickPayT.dispatchEvent(new wT.MouseEvent('click', { bubbles: true, cancelable: true, view: wT }));
        const goT = wT.document.querySelector('#tapCostGo');
        if (goT) goT.dispatchEvent(new wT.MouseEvent('click', { bubbles: true, cancelable: true, view: wT }));
        await sleep(1200);
        tapWire = sentT.filter(o => o.op === 'respond' && o.ability && Array.isArray(o.tapIds)).pop() || null;
        const stT3 = wT.LyceeApp.getState() || {};
        chainN = (((stT3.chain || {}).items) || []).length;
        payR = (((stT3.zones || {})['1'] || {}).field || []).find(c => c.c === 'CH-0079') || {};
      }
      chk('TC-01', '能力 cost 含 [T]：auto 下点能力对应 → 弹「支付 [T]」选人 → wire 同一请求带 tapIds；服务端当场把付款角色转为已行动',
        'CH-0004（創作，cost 仅 T）在 G、CH-0079（アグレッシブ，未行动）在 J；P2 宣言 EV 开链后点「用能力对应」→ 創作 → '
        + '弹窗列出可支付 [T] 的角色（含 CH-0079）→ 选中 CH-0079 确认后 wire 出现 '
        + '{op:"respond", ability, tapIds:[CH-0079 实例]}；随后 chain.items 长度 2 且 CH-0079.r===1',
        `#btnUseAbility=${!!btnAbT}；候选数=${pickCount}；wire=${JSON.stringify(tapWire && { tapIds: tapWire.tapIds, ability: tapWire.ability })}；`
        + `chain items=${chainN}；CH-0079.r=${JSON.stringify(payR.r)}`,
        !!tapWire && pickCount > 0 && tapWire.tapIds.length === 1 && Number(tapWire.tapIds[0]) === Number(payT)
        && chainN === 2 && Number(payR.r) === 1,
        '服务端在 auto 下要求 [T] 代偿当场指定 1 个角色（chainAtomicCostError）；以前前端不发 tapIds，'
        + '这类能力在 auto 下必被拒且没有入口 —— 这是「界面只读不写」的缺口。'
        + '候选条件与 paySplit 对齐（未行动 / 非刚登场 / 在格位），选谁仍由玩家决定，不替玩家自动挑人');
      nT.dom.window.close();
    }

    n2.dom.window.close();
    n3.dom.window.close();
    n5.dom.window.close();
    n8.dom.window.close();
  }

  /* ─────── O. 第三期落点手势（docs/31 §1 #2~#4 / §2.2 / §2.4；任务卡 T-031）───────
   * B-U01 拖手牌到**格位** = {op:'declare', ids:[i], slot:'G'}（自动结算开，不再走 move）
   * B-U02 角色 + 道具**一次提交**：ids 顺序 [角色, 道具]，全程只有一条 declare
   * B-U03 needsCost=false（免费卡）：不给「支付费用」入口，拖卡到它的槽是**新宣言**而不是 payCost
   * B-U04 任一条未付清 → #btnChainResolve 禁用 + 写明原因，点它不发 resolve
   *
   * 状态一律走真实 op（同 A 段口径）：往内部 S 里塞假 chain 只能证明「渲染函数能画一个对象」，
   * 证明不了「服务端吐出来的 chain 能画出来」。 */
  section('O. 第三期落点手势（slot / 单张 declare / needsCost）');
  {
    /* 建房 + boot + 接管座位：四条用例各占一间房（chain 是共用的一条串，串味就测不清） */
    const mkDesk = async (label, bootOpt) => {
      const rm = await (await fetch(API + '?act=create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ player: label, name: 'QA-' + label, pass: '' }),
      })).json();
      roomsCreated[rm.room] = true;
      const n = await boot(bootOpt || {});
      stubTableRect(n.w);
      n.w.eval(`me = {seat:'1', token:'${rm.token}', room:'${rm.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
      await sleep(1050);
      return { rm, n, w: n.w, sent: tapOps(n.w) };
    };
    // jsdom 无布局：格位中心按 slotRect() 手算（#table rect 已打桩成 1600×900 ⇒ scale=1）
    const slotCenter = (w, seat, slot) => {
      const r = w.eval(`slotRect('${seat}','${slot}')`);
      return [r[0] + r[2] / 2, r[1] + r[3] / 2];
    };
    // 宣言区第 k 条槽中心（ZR['1'].decl = [330,470,650,170]，槽从 top:18 起、固定 130 宽）
    const declSlotXY = k => [330 + 130 * (k - 1) + 65, 470 + 18 + (170 - 18) / 2];
    const handImgAt = (w, id) => w.document.querySelector(
      `#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cardid="${id}"]`);
    const modalShown = w => (w.document.querySelector('#modal') || {}).hidden === false;
    const barOf = w => w.document.querySelector('#hudActionHost .decl-chain-bar');   // P0-2.1：操作条已迁出宣言区

    /* ── B-U01 带 slot 的 declare wire ──
       契约（docs/31 §1 #3）：自动结算开着时「手牌 → 自己格位」= declare{ids, slot}，
       slot 在 declare 时就写进 dst（结算时照着送），**不再走 move**。
       为什么必须钉住它：走 move 的话卡直接落场，链上根本没有这条宣言，对手无从对应 ——
       自动结算整条链路从第一步就断了。 */
    {
      const d1 = await mkDesk('UI三期槽位');
      const w1 = d1.w, sent1 = d1.sent;
      // ⚠️ P0-b（docs/32 §2.4）：服务端现在会对「手牌角色 → 自己场地格」判登场制限点阵。
      // 本条把角色拖到自己的 **G** 格，CH-0003 = wRw/RwR（G 是白点）→ 服务端正当拒绝，chain 起不来。
      // 换成 CH-1649（RRR/RRR 六格皆可、cost 2 ⇒ 仍是有费用角色）：本条测的是 declare 的 wire 形状
      // 与 dst.slot，与卡号无关，断言一字未改。
      await w1.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0002', RELCH] });   // 两张都是角色、都不含 IT
      await w1.LyceeApp.op({ op: 'draw', n: 2 });
      await sleep(240);
      const st1 = w1.LyceeApp.getState().zones['1'];
      const id1 = (st1.hand.find(c => c.c === RELCH) || {}).i;
      const [gx1, gy1] = slotCenter(w1, '1', 'G');
      sent1.length = 0;
      const el1 = handImgAt(w1, id1);
      if (el1) await dragCardTo(w1, el1, gx1, gy1);
      await sleep(450);
      const dec1 = sent1.filter(o => o.op === 'declare').pop();
      const mv1 = sent1.filter(o => o.op === 'move');
      const ch1 = (w1.LyceeApp.getState() || {}).chain || null;
      const it1 = ((ch1 || {}).items || [])[0] || null;
      const declHas1 = ((w1.LyceeApp.getState().zones['1'] || {}).decl || []).some(c => c && c.i === id1);
      chk('B-U01', '自动结算开：拖手牌到**格位** → wire 发 {op:"declare", ids:[该卡], slot:"G"}（不再走 move），chain 的 dst.slot 就是 G',
        '拖 CH-0003 到自己的 G 格：wire 里出现且仅出现 1 条 {op:"declare", ids:[该卡实例], slot:"G"}，'
        + '0 条 move→field；返回的 state 里 chain.items[0].dst = {zone:"field", slot:"G"}，且卡已进 zones.decl（dq=1）',
        `拖拽=${!!el1} 落点=(${gx1},${gy1})；wire=${JSON.stringify(sent1.map(o => o.op))}；`
        + `declare=${JSON.stringify(dec1 || null)}；`
        + `move 次数=${mv1.length}；chain=${JSON.stringify(it1 ? { seq: it1.seq, dst: it1.dst } : null)}；进宣言区=${declHas1}`,
        !!el1 && !!dec1 && JSON.stringify(dec1.ids) === JSON.stringify([id1]) && dec1.slot === 'G'
        && mv1.length === 0 && !!it1 && it1.dst && it1.dst.zone === 'field' && it1.dst.slot === 'G'
        && declHas1,
        '落格意图只能由玩家表达（AGENTS §0 不替玩家猜格位）：拖到哪一格，declare 就该带着哪一格。'
        + '走 move 的话卡会直接落场、链上不留宣言 —— 对手无从对应，结算顺序也无从谈起');
      await sleep(60);
      d1.n.dom.window.close();
    }

    /* ── B-U02 角色宣言绝不顺带道具（规则 0810 / 0814）──
       手牌里有 IT 时拖角色到格位：不能弹「要不要带上道具」的选择器，wire 只发 1 条 declare，
       ids 必须只有那张角色；道具是另一条宣言，目标是已经登场的角色。 */
    {
      const d2 = await mkDesk('UI三期单张宣言');
      const w2b = d2.w, sent2b = d2.sent;
      // P0-b：本条也把角色拖到自己的 G 格 → 用六格皆可的 RELCH 替掉 CH-0003（同样的 cost>0 角色卡）。
      await w2b.LyceeApp.op({ op: 'init', open: 0, cards: [RELCH, 'IT-0191'] });
      await w2b.LyceeApp.op({ op: 'draw', n: 2 });
      await sleep(240);
      let st2b = w2b.LyceeApp.getState().zones['1'];
      const idC2 = (st2b.hand.find(c => c.c === RELCH) || {}).i;
      const idI2 = (st2b.hand.find(c => c.c === 'IT-0191') || {}).i;
      const [gx2, gy2] = slotCenter(w2b, '1', 'G');
      sent2b.length = 0;
      const elC2 = handImgAt(w2b, idC2);
      if (elC2) await dragCardTo(w2b, elC2, gx2, gy2);
      await sleep(400);
      const pickOpen2 = modalShown(w2b);
      const hint2 = String(((w2b.document.querySelector('#modalBox .hint') || {}).textContent) || '');
      const picks2 = Array.from(w2b.document.querySelectorAll('#modalBox .peekcard'));
      const decs2 = sent2b.filter(o => o.op === 'declare');
      const dec2 = decs2[0] || null;
      const ch2 = (w2b.LyceeApp.getState() || {}).chain || null;
      const items2 = (ch2 && Array.isArray(ch2.items)) ? ch2.items : [];
      const cards2 = (items2[0] && Array.isArray(items2[0].cards)) ? items2[0].cards.map(m => m.i) : [];
      st2b = w2b.LyceeApp.getState().zones['1'];
      const itemStillInHand = (st2b.hand || []).some(c => c.i === idI2);
      chk('B-U02', '角色宣言不带道具：手牌有 IT 也不弹选择器，wire 只有 1 条 declare、ids 仅角色',
        '拖 RELCH 到 G（手牌同时有 IT-0191）→ 不弹道具选择器；wire 恰 1 条 declare，'
        + 'ids 恰为 [角色实例]、slot="G"；IT 仍在手牌；chain.items[0].cards 只有角色',
        `选择器=${pickOpen2} hint=${JSON.stringify(hint2.slice(0, 40))} IT 候选=${picks2.length}；`
        + `declare 次数=${decs2.length} ids=${JSON.stringify(dec2 ? dec2.ids : null)} slot=${JSON.stringify(dec2 ? dec2.slot : null)}；`
        + `IT 仍在手=${itemStillInHand}；chain.items=${items2.length} cards=${JSON.stringify(cards2)}`,
        !pickOpen2 && picks2.length === 0 && !/道具会随这次宣言/.test(hint2)
        && decs2.length === 1 && !!dec2 && JSON.stringify(dec2.ids) === JSON.stringify([idC2])
        && dec2.slot === 'G' && itemStillInHand && items2.length === 1
        && JSON.stringify(cards2) === JSON.stringify([idC2]),
        '规则 0810 的角色使用只指定 1 张角色卡，0814 的道具使用目标是**已登场**的角色：'
        + '把两者揉成一次宣言等于凭空造出一条通用异能，卡池里没有任何卡给出这个许可');
      await sleep(60);
      d2.n.dom.window.close();
    }

    /* ── B-U03 needsCost=false 不显示付费（免费卡当场即付清）──
       CH-4028 的卡库 cost 为空（真 0 费；CH-0001 星数补丁后是 1 星费用）⇒ 服务端 declare 时 needsCost=false、paid=true。
       这种条目不该出现「支付费用」按钮，也不该被当成「可付费的槽」把拖进来的手牌吃掉 ——
       拖到它的槽上必须是**新宣言**（后端 payCost 也会拒，前端先拦一道免得白点）。 */
    {
      const d3 = await mkDesk('UI三期免费');
      const w3b = d3.w, sent3b = d3.sent;
      await w3b.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-4028', 'CH-0003'] });
      await w3b.LyceeApp.op({ op: 'draw', n: 2 });
      await sleep(240);
      const st3b = w3b.LyceeApp.getState().zones['1'];
      const idFree3 = (st3b.hand.find(c => c.c === 'CH-4028') || {}).i;
      const idPaid3 = (st3b.hand.find(c => c.c === 'CH-0003') || {}).i;
      const [gx3, gy3] = slotCenter(w3b, '1', 'G');
      sent3b.length = 0;
      const elFree3 = handImgAt(w3b, idFree3);
      if (elFree3) await dragCardTo(w3b, elFree3, gx3, gy3);
      await sleep(550);
      const ch3b = (w3b.LyceeApp.getState() || {}).chain || null;
      const it3 = ((ch3b || {}).items || [])[0] || null;
      const payBtn3 = w3b.document.querySelector('#btnPayCost');
      const barTxt3 = String(((barOf(w3b) || {}).textContent) || '');
      // 再把一张**要钱**的角色拖到这条免费宣言的槽上 → 不许变成 payCost（免费条目没有账要付）
      sent3b.length = 0;
      const [dx3, dy3] = declSlotXY(1);
      const elPaid3 = handImgAt(w3b, idPaid3);
      if (elPaid3) await dragCardTo(w3b, elPaid3, dx3, dy3);
      await sleep(400);
      const pay3 = sent3b.filter(o => o.op === 'payCost');
      const dec3b = sent3b.filter(o => o.op === 'declare').pop();
      chk('B-U03', 'needsCost=false（卡库 cost 为空）的宣言：不显示「支付费用」，拖卡到它的槽 = 新宣言，绝不会发 payCost',
        'CH-4028 宣言后 chain.items[0].needsCost===false 且 paid===true；提示条里**没有** #btnPayCost、文本不含「支付费用」；'
        + '再把 CH-0003 拖到第 1 条槽 → wire 出现 {op:"declare"}、0 条 payCost',
        `needsCost=${JSON.stringify(it3 ? it3.needsCost : null)} paid=${JSON.stringify(it3 ? it3.paid : null)}；`
        + `#btnPayCost=${payBtn3 ? '有（错）' : '无'} 提示条文本=${JSON.stringify(barTxt3.slice(0, 60))}；`
        + `拖到槽后 wire=${JSON.stringify(sent3b.map(o => o.op))} declare=${JSON.stringify(dec3b ? dec3b.ids : null)}`,
        !!it3 && it3.needsCost === false && it3.paid === true && !payBtn3
        && barTxt3.indexOf('支付费用') < 0 && pay3.length === 0 && !!dec3b
        && JSON.stringify(dec3b.ids) === JSON.stringify([idPaid3]),
        '免费卡「当场即付清」是服务端的判据（docs/31 §2.4），前端若照着 paid!==true 与否反着写，'
        + '玩家会对着一条本来就不用付钱的宣言反复找「支付费用」；更糟的是把拖进来的手牌当费用吃掉 —— '
        + '那张卡会进墓地，而链上根本没有它对应得上的账');
      await sleep(60);
      d3.n.dom.window.close();
    }

    /* ── B-U04 未付清时结算按钮禁用 ──
       契约（docs/31 §2.4）：所有条目 paid===true 才允许 resolve。前端不等后端拒绝 ——
       按钮先置灰并写明「还有宣言没付清费用」，点它也不该发出任何 resolve。
       造窗口的办法同 A-U04：对方（非链主）pass 才把链推进 resolve 窗口，优先权回到链主 1P。 */
    {
      const d4 = await mkDesk('UI三期未付清');
      const rm4 = d4.rm, w4 = d4.w, sent4 = d4.sent;
      const join4 = await (await fetch(API + '?act=join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ player: 'UI三期未付清b', room: rm4.room, pass: '' }),
      })).json();
      const apiOp4 = (token, ops) => fetch(API + '?act=op', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: rm4.room, pass: '', token, ops }),
      }).then(r => r.json());
      // P0-b：本条同样拖到自己的 G 格 → 用六格皆可的 RELCH（cost 2 ⇒ 未付清语义不变）。
      await w4.LyceeApp.op({ op: 'init', open: 0, cards: [RELCH, 'CH-0002'] });
      await w4.LyceeApp.op({ op: 'draw', n: 2 });
      await sleep(240);
      const st4 = w4.LyceeApp.getState().zones['1'];
      const id4 = (st4.hand.find(c => c.c === RELCH) || {}).i;   // 要钱的角色（cost 2）
      const [gx4, gy4] = slotCenter(w4, '1', 'G');
      sent4.length = 0;
      const el4 = handImgAt(w4, id4);
      if (el4) await dragCardTo(w4, el4, gx4, gy4);
      await sleep(600);
      const ch4a = (w4.LyceeApp.getState() || {}).chain || null;
      const own4 = ((ch4a || {}).items || []).find(it => it && it.seat === '1') || null;
      const pass4 = own4 ? await apiOp4(join4.token, [{ op: 'pass' }]) : null;
      const passErr4 = String((pass4 && pass4.err) || '');
      await sleep(1300);                                  // 等 700ms 轮询把 resolve 窗口拉回来
      const ch4b = (w4.LyceeApp.getState() || {}).chain || null;
      const rb4 = w4.document.querySelector('#btnChainResolve');
      const barTxt4 = String(((barOf(w4) || {}).textContent) || '');
      sent4.length = 0;
      if (rb4) rb4.dispatchEvent(new w4.MouseEvent('click', { bubbles: true, cancelable: true, view: w4 }));
      await sleep(650);
      const res4 = sent4.filter(o => o.op === 'resolve');
      chk('B-U04', '任一条未付清费用 → #btnChainResolve 禁用并写明原因，点它不发 resolve',
        'CH-0003（cost 非空）宣言后 paid=false；对方 pass 进 resolve 窗口（priority=1）→ '
        + '#btnChainResolve 存在但 disabled===true、title 含「还有宣言没付清费用」，提示条文本也说明差多少；'
        + '派发一次 click → wire 里 0 条 {op:"resolve"}',
        `chain 初态=${JSON.stringify(ch4a ? { window: ch4a.window, n: (ch4a.items || []).length } : null)}；`
        + `自己那条 paid=${JSON.stringify(own4 ? own4.paid : null)} needsCost=${JSON.stringify(own4 ? own4.needsCost : null)}；`
        + `2P pass 拒绝=${JSON.stringify(passErr4)}；结算窗口=${JSON.stringify(ch4b ? { window: ch4b.window, priority: ch4b.priority } : null)}；`
        + `按钮=${!!rb4} disabled=${rb4 ? rb4.disabled : '-'} title=${JSON.stringify(rb4 ? rb4.title : '')}；`
        + `提示条=${JSON.stringify(barTxt4.slice(0, 50))}；wire=${JSON.stringify(sent4.map(o => o.op))}`,
        !!own4 && own4.paid === false && own4.needsCost === true
        && !!ch4b && ch4b.window === 'resolve' && ch4b.priority === '1'
        && !!rb4 && rb4.disabled === true && /还有宣言没付清费用/.test(String(rb4.title || ''))
        && /没付清费用/.test(barTxt4) && res4.length === 0,
        '费用是「能不能结算」的前置（docs/31 §2.4），服务端已经会拒；但让玩家点一下再收一条拒绝提示，'
        + '等于把规则教给玩家之前先罚他一次。按钮置灰 + 写明差什么，玩家才知道该去点「支付费用」');
      await sleep(60);
      d4.n.dom.window.close();
    }

    /* ─────── P. 第四期 P0：真人 UI 站位限制（docs/32 §2）───────
     * C-U01 真实公开接口 / C-U02 AF 拦截 / C-U03 DF 放行 + 场内换位不误伤。
     * ⚠️ 用 boot 注入点阵而非真实数据：真实表里 CH-0003 = "wRw/RwR"（G 是白点），
     *    上面 B-U01/B-U02/B-U04 都把 CH-0003 拖到 G，真实表会把它们全打红。
     *    默认 stub 返回空表 ⇒ 前端「缺记录一律放行」，既有 156 条断言零变化。 */
    {
      const plRaw = await (await fetch(API + '?act=poslimit')).json();
      const plKeys = Object.keys(plRaw || {});
      chk('C-U01', 'GET ?act=poslimit 返回公开站位限制点阵',
        '合法 JSON、无 err、count>=9800，含 CH-0071="www/RRR" 与 CH-0003="wRw/RwR"；顶层不含房间 / token / 账号字段',
        `ok=${JSON.stringify(plRaw && plRaw.ok)} err=${JSON.stringify(plRaw && plRaw.err)} count=${plRaw && plRaw.count}；`
        + `CH-0071=${JSON.stringify(plRaw && plRaw.poslimit && plRaw.poslimit['CH-0071'])} CH-0003=${JSON.stringify(plRaw && plRaw.poslimit && plRaw.poslimit['CH-0003'])}；顶层键=${JSON.stringify(plKeys)}`,
        !!plRaw && !plRaw.err && plRaw.count >= 9800
        && !!plRaw.poslimit && plRaw.poslimit['CH-0071'] === 'www/RRR' && plRaw.poslimit['CH-0003'] === 'wRw/RwR'
        && plKeys.indexOf('token') < 0 && plKeys.indexOf('rooms') < 0,
        'data/ 不在 /web/ 门禁内，只能经 api.php 输出；这是纯公开数据，不需要入座');

      const dc = await mkDesk('UI站位', { poslimit: { 'CH-0071': 'www/RRR', 'CH-0003': 'wRw/RwR' } });
      const wc = dc.w, sentc = dc.sent;
      const plLoaded = wc.eval('typeof POSLIMIT === "object" && POSLIMIT !== null && POSLIMIT["CH-0071"] === "www/RRR"');
      await wc.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0071', 'CH-0003'] });
      await wc.LyceeApp.op({ op: 'draw', n: 2 });
      await sleep(280);
      const handc = (wc.LyceeApp.getState().zones['1'] || {}).hand || [];
      const idDF = (handc.find(c => c.c === 'CH-0071') || {}).i;
      const toastc = () => String((wc.document.getElementById('lyceeToast') || {}).textContent || '');
      const [gx, gy] = slotCenter(wc, '1', 'G');
      const [jx, jy] = slotCenter(wc, '1', 'J');

      /* C-U02：www/RRR（仅 DF）拖到 AF 的 G → 拦下 */
      sentc.length = 0;
      const elDF = handImgAt(wc, idDF);
      if (elDF) await dragCardTo(wc, elDF, gx, gy);
      await sleep(240);
      const wireBad = sentc.filter(o => o.op === 'move' || o.op === 'declare');
      const stillHand = (((wc.LyceeApp.getState().zones['1'] || {}).hand) || []).some(c => c && c.c === 'CH-0071');
      chk('C-U02', '仅 DF 可登场的角色拖到 AF 格 → 前端拦下，wire 上无 move / declare，toast 说明原因',
        '注入 CH-0071="www/RRR"；拖手牌里的 CH-0071 到自己 G 格：0 条 move / declare，toast 含「不能登场」，卡仍在手牌',
        `点阵已加载=${plLoaded}；拖拽=${!!elDF}；wire=${JSON.stringify(sentc.map(o => o.op))}；toast=${JSON.stringify(toastc())}；手牌仍有 CH-0071=${stillHand}`,
        plLoaded && !!elDF && wireBad.length === 0 && /不能登场/.test(toastc()) && stillHand,
        'AF 三格全白点的角色不许落到前卫；提示不带规则行号（AGENTS.md §4）');

      /* C-U03：关自动结算后拖到 DF 的 J 走 move（卡真落场），再从 field 拖到 G 验场内换位不误伤 */
      click(wc, '#btnAutoResolve');
      await sleep(160);
      sentc.length = 0;
      const elDF2 = handImgAt(wc, idDF);
      if (elDF2) await dragCardTo(wc, elDF2, jx, jy);
      await sleep(420);
      const wireGood = sentc.filter(o => o.op === 'move');
      const wireSlot = (wireGood[0] || {}).slot || '';
      const fieldEl = wc.document.querySelector(`#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="${idDF}"]`);
      sentc.length = 0;
      if (fieldEl) await dragCardTo(wc, fieldEl, gx, gy);
      await sleep(240);
      const wireMove = sentc.filter(o => o.op === 'move');
      chk('C-U03', '同一张卡拖到 DF 格正常发 op；场内换位不受点阵影响',
        'CH-0071 拖到 J（DF）：wire 出现 move 且带 slot="J"；把已在场上的卡从 J 拖到 G：仍发出 move，不被站位拦截',
        `DF 拖拽=${!!elDF2}；DF wire=${JSON.stringify(wireGood.map(o => ({ op: o.op, slot: o.slot })))}；`
        + `场内卡=${!!fieldEl}；换位 wire=${JSON.stringify(wireMove.map(o => ({ op: o.op, slot: o.slot })))}`,
        !!elDF2 && wireGood.length >= 1 && wireSlot === 'J' && !!fieldEl && wireMove.length >= 1,
        'docs/32 §2.2：站位只对「手牌 → 场地」生效，场内换位不误伤（与同名拦截同一条纪律）');

      await sleep(60);
      dc.n.dom.window.close();
    }

    /* ─────── BE. 战斗 UI（规则 0850）：战斗状态条 + 防御者入口 ───────
     * 只测**前端能否把服务端状态正确呈现并发出正确的 wire**，
     * 判定本身由 e2e 的 S3-01~03 覆盖 —— 两层各测各的，不重复也不遗漏。 */
    {
      const db = await mkDesk('UI战斗');
      // 摆一个自己 AF 上的角色（CH-4620 = AP7/DP3，六格全可）+ 一个后卫（CH-1342）
      await db.w.eval(`
        me = me || {};
        S.zones = S.zones || {};
      `);
      await sleep(60);
      // 造一个最小 state：不依赖真实房间流程，直接喂给渲染层
      const setup = await db.w.eval(`
        (function(){
          S.zones['1'] = S.zones['1'] || {};
          S.zones['1'].field = [
            { i: 101, c: 'CH-4620', f: true, r: 0, slot: 'G', layer: 'char' },
            { i: 102, c: 'CH-1342', f: true, r: 0, slot: 'J', layer: 'char' }
          ];
          S.zones['1'].hand = []; S.zones['1'].deck = []; S.zones['1'].trash = [];
          S.zones['1'].exile = []; S.zones['1'].decl = []; S.zones['1'].shield = []; S.zones['1'].tapped = [];
          S.zones['2'] = S.zones['2'] || {};
          S.zones['2'].field = []; S.zones['2'].hand = []; S.zones['2'].deck = [];
          S.zones['2'].trash = []; S.zones['2'].exile = []; S.zones['2'].decl = [];
          S.zones['2'].shield = []; S.zones['2'].tapped = [];
          S.turn = { no: 1, tp: '1', phase: 'main', drawn: false };
          S.chain = null;
          S.battle = null;
          renderTable();
          return { ok: true };
        })()
      `);
      await sleep(80);

      // ① 无战斗时不出现战斗条；且攻击者右键菜单里有「攻击」
      const noBar = await db.w.eval(`!!document.querySelector('#battleBar')`);
      // 打开攻击者的场上菜单，确认「⚔ 攻击」出现
      const hasAttackItem = await db.w.eval(`
        (function(){
          fieldCardMenu('1', { i: 101, c: 'CH-4620', f: true, r: 0, slot: 'G', layer: 'char' });
          const btns = Array.from(document.querySelectorAll('#modal button')).map(b => b.textContent || '');
          const hit = btns.some(t => t.indexOf('攻击') >= 0);
          closeModal();
          return hit;
        })()
      `);
      await sleep(60);

      // ② 进入「等待指定防御者」：战斗条 + 「指定防御者」/「不指定」两个出口
      const defendUI = await db.w.eval(`
        (function(){
          S.battle = { a: 101, d: 0, seat: '2', ph: 'defend', pri: '1' };   // 对方攻击、轮到我（1P）表态
          renderTable();
          const bar = document.querySelector('#battleBar');
          const pick = document.querySelector('#btnDefendPick');
          const none = document.querySelector('#btnDefendNone');
          return { hasBar: !!bar, hasPick: !!pick, hasNone: !!none,
                   txt: bar ? bar.textContent : '',
                   phase: bar ? bar.dataset.phase : '', pri: bar ? bar.dataset.priority : '' };
        })()
      `);
      await sleep(60);

      // ③ 点「不指定」→ wire 必须发 {op:'defend', ids:[]}（空 ids 是合法的「不指定」，不是非法输入）
      // ⚠️ 用 mkDesk 返回的 db.sent（tapOps 抓到的 wire 数组），不要引用未定义的全局名 ——
      //    上一版写成 OPW，直接 ReferenceError 把整轮 159 条全崩掉。
      const before = db.sent.length;
      await db.w.eval(`
        (function(){
          const b = document.querySelector('#btnDefendNone');
          if (b) b.click();
        })()
      `);
      await sleep(150);
      const wireNone = db.sent.slice(before);

      // ④ 结算窗口：给「结算战斗」按钮
      const resultUI = await db.w.eval(`
        (function(){
          S.battle = { a: 101, d: 102, seat: '2', ph: 'result', pri: '1' };
          renderTable();
          const btn = document.querySelector('#btnBattleResolve');
          const bar = document.querySelector('#battleBar');
          return { hasResolve: !!btn, phase: bar ? bar.dataset.phase : '',
                   txt: bar ? bar.textContent : '' };
        })()
      `);
      await sleep(60);

      // ⑤ 不是自己表态时不给自己按钮（只在对方那半边画，自己这半边没有按钮）
      const notMyTurn = await db.w.eval(`
        (function(){
          S.battle = { a: 101, d: 0, seat: '2', ph: 'defend', pri: '2' };   // 优先权在对方
          renderTable();
          return { hasPick: !!document.querySelector('#btnDefendPick'),
                   hasNone: !!document.querySelector('#btnDefendNone'),
                   hasBar: !!document.querySelector('#battleBar') };
        })()
      `);

      chk('BE-01', '战斗 UI：无战斗不显示战斗条 / 攻击入口按条件出现 / 状态条随阶段给出正确按钮',        '① battle=null 时 #battleBar 不存在；攻击者在 main+自己回合+AF+未行动时右键菜单出现「攻击」；'
        + '② ph="defend" 且轮到我 → 战斗条存在，且同时有「指定防御者」与「不指定」两个出口'
        + '（不指定是规则允许的操作，不能只给一个按钮）；'
        + '③ 点「不指定」发出 {op:"defend", ids:[]}；'
        + '④ ph="result" 且轮到我 → 出现「结算战斗」；'
        + '⑤ 优先权在对方时，自己这半边不出现任何战斗按钮（但仍能看到战斗条）',
        `无战斗时 bar=${noBar} 菜单含攻击=${hasAttackItem}；`
        + `defend 态 bar=${defendUI.hasBar} pick=${defendUI.hasPick} none=${defendUI.hasNone}`
        + ` phase=${JSON.stringify(defendUI.phase)} pri=${JSON.stringify(defendUI.pri)} txt=${JSON.stringify(String(defendUI.txt).slice(0, 40))}；`
        + `点不指定 wire=${JSON.stringify(wireNone.map(o => ({ op: o.op, ids: o.ids })))}；`
        + `result 态 resolveBtn=${resultUI.hasResolve} phase=${JSON.stringify(resultUI.phase)}；`
        + `非我优先 pick=${notMyTurn.hasPick} none=${notMyTurn.hasNone} bar=${notMyTurn.hasBar}`,
        noBar === false && hasAttackItem === true
        && defendUI.hasBar === true && defendUI.hasPick === true && defendUI.hasNone === true
        && defendUI.phase === 'defend' && defendUI.pri === '1'
        && wireNone.length === 1 && wireNone[0].op === 'defend'
        && Array.isArray(wireNone[0].ids) && wireNone[0].ids.length === 0
        && resultUI.hasResolve === true && resultUI.phase === 'result'
        && notMyTurn.hasPick === false && notMyTurn.hasNone === false && notMyTurn.hasBar === true,
        '规则 0845/1845「防御側プレイヤーは防御の指定を行わないことができます」→ 「不指定」必须是**一等公民按钮**，'
        + '不能藏在角落或干脆不提供；否则玩家会以为非选不可，而服务端 defend 空 ids 本来就是合法的。'
        + '另一方面，优先权不在自己时绝不能给按钮 —— 点了只会收到一条拒绝提示，等于先罚玩家一次');

      // ── SB-01：シールド区数量角标（规则 0450）──
      // 核心是「角标不能变成第八个区」：带了 data-zone 或 .zone 类就会被 L-04 的区统计抓进去。
      const sb0 = await db.w.eval(`
        (function(){
          S.zones['1'].shield = [];
          renderTable();
          return { none: !!document.querySelector('.shield-badge') };
        })()
      `);
      const sb3 = await db.w.eval(`
        (function(){
          S.zones['1'].shield = [
            { i: 201, c: 'CH-0009', f: true, r: 0 },
            { i: 202, c: 'CH-0005', f: true, r: 0 },
            { i: 203, c: 'CH-0011', f: true, r: 0 }
          ];
          renderTable();
          const b = document.querySelector('.shield-badge');
          if(!b) return { found: false };
          const r = b.getBoundingClientRect();
          return {
            found: true,
            text: b.textContent,
            hasZoneClass: b.classList.contains('zone'),
            hasZoneData: b.hasAttribute('data-zone'),
            // 不能吃掉卡组堆的拖拽/右键
            pe: getComputedStyle(b).pointerEvents,
            hasTitle: !!b.title,
            rect: [r.width|0, r.height|0]
          };
        })()
      `);
      await sleep(60);
      // ⚠️ pointer-events 不能用 getComputedStyle 验：jsdom **不加载外部样式表**，
      //    计算值恒为 'auto'，会把这个正确的实现判成红的（实测踩到）。
      //    改为直接读 style.css 里 .shield-badge 规则，确认它声明了 pointer-events:none。
      const cssHasPE = (() => {
        try {
          const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'web', 'style.css'), 'utf8');
          const m = css.match(/\.shield-badge\s*\{[^}]*\}/);
          return !!m && /pointer-events\s*:\s*none/.test(m[0]);
        } catch (e) { return false; }
      })();
      chk('SB-01', 'シールド区数量角标：有盾显示「盾 N」/ 无盾不渲染 / 不成为第八个区（规则 0450）',
        'shield 为空时**不存在** .shield-badge（零值不产生视觉噪音）；有 3 张时角标文本为「盾 3」；'
        + '角标**不带 .zone 类、不带 data-zone** → 不会被 L-04「每座位恰好七个合法区」统计进去；'
        + 'style.css 里 .shield-badge 声明了 pointer-events:none（不吃卡组堆的拖拽与右键）；有 title 说明用途',
        `空时角标=${sb0.none}；有3张时=${JSON.stringify(sb3)}；css 有 pointer-events:none=${cssHasPE}`,
        sb0.none === false
        && sb3.found === true && sb3.text === '盾 3'
        && sb3.hasZoneClass === false && sb3.hasZoneData === false
        && sb3.hasTitle === true && cssHasPE === true,
        '规则 0450「シールドに置かれたカードは表向きで全てのプレイヤーに公開です」。'
        + '**为什么不画成第八个区**：桌面几何已排满，且 L-04/L-09 两条既有断言钉死了「七个合法区 / 卡组列只剩两块」；'
        + '而盾区的实际信息只有一个数字（卡本身公开、点列表可看），不值得占一块地。'
        + '所以做成浮在卡组堆右上角的非区角标 —— 关键是它**必须不带 data-zone**，否则会被区统计算成第八个');

      /* SB-02 受到伤害（含盾代受）的界面入口（2026-12-09 补）。
         服务端 `damage` op 早就实现了「via:'shield' 用盾顶掉这次伤害」与
         「有盾却没表态就停下来问」，但前端从不发送 —— 于是**效果造成的伤害**在界面上无路可走，
         盾代受更是完全用不上。行为正确性由 e2e 的 damage 三条（按卡号 / n 点 / via:shield）负责，
         这条只管「界面接上了没有」+「别又挂到 pointer-events:none 的角标上」。 */
      {
        const appSrcSB2 = (() => {
          try { return require('fs').readFileSync(require('path').join(__dirname, '..', 'web', 'app.js'), 'utf8'); }
          catch (e) { return ''; }
        })();
        const hasNoShield = /受到 1 点伤害（破弃牌库顶 1 张）/.test(appSrcSB2)
          && /op:\s*'damage',\s*n:\s*1\s*\}/.test(appSrcSB2);
        const hasViaShield = /用盾代受 1 点伤害/.test(appSrcSB2)
          && /op:\s*'damage',\s*n:\s*1,\s*via:\s*'shield'/.test(appSrcSB2);
        // 盾代受必须**有盾才给**（没盾时服务端会正当拒绝，摆出来就是骗人）
        const gated = /myShieldCount\(\)\s*>\s*0[\s\S]{0,220}?via:\s*'shield'/.test(appSrcSB2);
        // 角标仍是 pointer-events:none → 不许把伤害入口挂上去（挂了就是死代码）
        const notOnBadge = (() => {
          const i = appSrcSB2.indexOf('function paintShieldBadge');
          if (i < 0) return false;
          const seg = appSrcSB2.slice(i, i + 1800);
          return !/oncontextmenu|onclick/.test(seg);
        })();
        chk('SB-02', '受到伤害的界面入口：卡组堆菜单两条分支（直接受伤 / 用盾代受），且不挂在角标上',
          '源码含两条菜单文案与对应 op（n:1 / n:1+via:shield）；盾代受项被 myShieldCount()>0 门控；'
          + 'paintShieldBadge 内没有 oncontextmenu/onclick（角标是 pointer-events:none，挂了也是死代码）',
          `两条齐全=${hasNoShield && hasViaShield}；有盾才给=${gated}；没挂角标=${notOnBadge}`,
          hasNoShield && hasViaShield && gated && notOnBadge,
          '盾是「可以」用不是「必须」用 → 两条分支都摆出来，软件不替玩家选；'
          + '而挂在 pointer-events:none 的角标上是本项目已记录过的坑（写了等于没写，且不报错）');
      }


      {
        const rulesCss = fs.readFileSync(path.join(__dirname, '..', 'web', 'rules.css'), 'utf8');
        const rbMargin0 = /#ruleBar\s*\{[^}]*margin-left:\s*0/.test(rulesCss);
        const fit40 = await db.w.eval(`
          (() => {
            const bak = JSON.parse(JSON.stringify(S.zones['1'].hand || []));
            const h40 = [];
            for (let k = 0; k < 40; k++) h40.push({ i: 900 + k, c: 'CH-0001', f: true });
            S.zones['1'].hand = h40;
            renderTable();
            const imgs = [...document.querySelectorAll('#table .zone[data-zone="hand"][data-seat="1"] img.cardimg')];
            const last = imgs[imgs.length - 1];
            const rightEdge = last ? (parseFloat(last.style.left) + parseFloat(last.style.width)) : 9999;
            S.zones['1'].hand = bak;
            renderTable();
            return { n: imgs.length, rightEdge };
          })()
        `);
        const appSrcMD = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
        const hasSpUi = /id="mdSpP"/.test(appSrcMD) && /op:'modify',\s*ids:\[c\.i\],\s*ap,\s*dp,\s*sp/.test(appSrcMD);
        chk('L-U56', 'UI 收尾：#ruleBar margin-left:0 去重距 + 手牌 n=40 不溢出 970 + modifyMenu 含 SP',
          'rules.css #ruleBar 含 margin-left:0；n=40 最右卡右缘 <= 970；app.js modifyMenu 含 mdSpP 与 sp 参数',
          `rbMargin0=${rbMargin0}；n=${fit40.n}；rightEdge=${fit40.rightEdge}；hasSpUi=${hasSpUi}`,
          rbMargin0 && fit40.n === 40 && fit40.rightEdge <= 970 && hasSpUi,
          '宽屏 #tbMain gap:8px 与 #ruleBar margin-left:8px 曾叠加成 16px；n>30 固定步长 30 曾让 n=40 溢出 970');
      }

      {
        const floatDom = await db.w.eval(`(() => {
          const hf = document.querySelector('#ruleHintFloat');
          const ids = ['ruleExpl','ruleGeom','rulePos'];
          return {
            host: hf ? (hf.parentElement && hf.parentElement.id) : null,
            inFloat: ids.every(id => !!(hf && hf.querySelector('#' + id))),
            inTopbar: ids.some(id => {
              const e = document.querySelector('#' + id);
              return !!(e && e.closest('#topbar'));
            })
          };
        })()`);
        const rulesSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'rules.js'), 'utf8');
        const floatCss = /#ruleHintFloat\s*\{[^}]*position:\s*absolute[^}]*pointer-events:\s*none/.test(STYLE);
        const clearHidden = /const hf = \$\('#ruleHintFloat'\);\s*if \(hf\) hf\.hidden = true/.test(rulesSrc);
        chk('L-U57', '顶栏防抖：按卡解释/几何/位置提示迁出 #topbar，挂 #tableWrap 右上只读浮层',
          '#ruleHintFloat 挂在 #tableWrap；#ruleExpl/#ruleGeom/#rulePos 全在其内且不在 #topbar；CSS absolute+pointer-events:none；clearAll 隐藏浮层',
          `host=${floatDom.host}；inFloat=${floatDom.inFloat}；inTopbar=${floatDom.inTopbar}；floatCss=${floatCss}；clearHidden=${clearHidden}`,
          floatDom.host === 'tableWrap' && floatDom.inFloat && !floatDom.inTopbar && floatCss && clearHidden,
          'docs/18 §5.3：三项提示曾在 #ruleBar 流式布局里随选中卡牌撑高顶栏，导致 fit() 缩放上下跳动');
      }


      await sleep(60);
      db.n.dom.window.close();
    }
  }

  /* ─────── T-035 · auto 模式隐藏手动入口 + 重置确认（docs/46 §2.4 / §3.4 裁决）───────
     判据只有一处：window.LyceeApp.hideManualEntries() = autoResolveOn() && roomModeAuto()。
     所以**同一间房**就能把两种状态跑完：manual（act=create 不传 mode）→ setMode auto → setMode manual。
     🚨 extras.js 必须在场（boot({extras:true})）：它是 #btnWarmup/#btnPhaseNext/#btnTurnPass 的
        **第二个创建方**（规则辅助被关 / 不在场时它兜底注入）。只改 rules.js 藏不干净。
     🚨 隐藏 = 条件渲染（节点根本不进 DOM），不是 display:none —— 所以断言一律用 getElementById 为 null。 */
  section('T-035 · auto 模式隐藏手动入口 + 重置确认');
  {
    const rm35 = await (await fetch(API + '?act=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'UIt35', name: 'QA-t35隐藏入口', pass: '' }),   // 不传 mode → 服务端 manual
    })).json();
    roomsCreated[rm35.room] = true;
    const c35 = await boot({ extras: true });
    stubTableRect(c35.w);
    const w35 = c35.w, sent35 = tapOps(w35);
    w35.eval(`me = {seat:'1', token:'${rm35.token}', room:'${rm35.room}', pass:''}; $("#lobby").hidden=true; $("#tableScreen").hidden=false; startPolling();`);
    await sleep(1100);

    // 造一个「旧式宣言区条目」（幻影 + 费用卡）给 D 类菜单用：走真实 op（declAdd / declCost），
    // 不往 S 里塞假数据 —— 假数据只能证明「菜单函数能读字段」，证明不了服务端吐出来的字段对得上。
    await w35.LyceeApp.op({ op: 'init', open: 0, cards: ['CH-0001', 'CH-0002', 'CH-0003'] });
    await w35.LyceeApp.op({ op: 'draw', n: 3 });
    await sleep(220);
    const hand35 = w35.LyceeApp.getState().zones['1'].hand;
    const idPh35 = (hand35.find(c => c.c === 'CH-0001') || {}).i;
    const idCo35 = (hand35.find(c => c.c === 'CH-0002') || {}).i;
    await w35.LyceeApp.op({ op: 'move', ids: [idPh35], zone: 'field', slot: 'G' });
    await w35.LyceeApp.op({ op: 'declAdd', id: idPh35 });
    await sleep(200);
    const seq35 = ((w35.LyceeApp.getState().zones['1'].decl || [])[0] || {}).dq;
    await w35.LyceeApp.op({ op: 'declCost', seq: seq35, ids: [idCo35] });
    await sleep(360);

    const ids35 = () => ({
      warm: !!w35.document.getElementById('btnWarmup'),        // 抽牌（A 类，该藏）
      next: !!w35.document.getElementById('btnPhaseNext'),    // 下一阶段（A 类，该藏）
      turnPass: !!w35.document.getElementById('btnTurnPass'),  // 交棒（裁决 2-B：绝不能藏）
    });
    // 右键自己宣言区第 1 条槽 → 取菜单文案（坐标与 A-U08/A-U09 同一套：330+130*0+65 / 470+18+(170-18)/2）
    const declMenu35 = async () => {
      const dz = w35.document.querySelector('#table .zone.decl-zone[data-seat="1"]');
      if (!dz) return { ok: false, items: [] };
      dz.dispatchEvent(new w35.MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, view: w35, button: 2, clientX: 395, clientY: 564,
      }));
      await sleep(240);
      const items = Array.from(w35.document.querySelectorAll('#modalBox .mitem')).map(b => b.textContent);
      w35.eval('closeModal()');
      await sleep(60);
      return { ok: true, items };
    };

    const m35Manual = ids35();
    const menu35Manual = await declMenu35();
    await w35.LyceeApp.op({ op: 'setMode', mode: 'auto' });      // 切成 auto（= 生产里顶栏开关开着建的房）
    await sleep(420);
    const m35Auto = ids35();
    const menu35Auto = await declMenu35();
    await w35.LyceeApp.op({ op: 'setMode', mode: 'manual' });    // 退回 manual（裁决 2-D 回归）
    await sleep(420);
    const m35Back = ids35();
    const autoOn35 = w35.LyceeApp.autoResolveOn() === true;

    /* 🚨 T-035 隐藏规则**最终口径**（任务卡 §0，覆盖裁决 2-A 的粗粒度表述）：
       hideTurnBtn = hideManual() && !!S.turn.pending
         · pending 存在 = 服务端已接管本回合开始阶段（抽牌已自动做掉、等玩家回答重置确认），
           start → main 由 wakeupAll / wakeupSkip / wakeupDone 承担 → 这两枚与自动路径重复，不渲染；
         · **没有 pending 时必须渲染**：#btnPhaseNext 是「主阶段 → 结束阶段」的**唯一**发送路径
           （phaseNext 只有 #btnPhaseNext 的 onclick 在发，服务端不会自动推）—— auto 模式一律藏掉 = 死局。
       所以这里（S.turn.pending 为 null）验的是「该在的在」，pending 的情形由 T35-06 / T35-07 验。 */
    /* P1（P0 后端对齐）：#btnWarmup 在 auto 模式**无条件不渲染**（不再等 pending）；
       #btnPhaseNext 仍只在 pending 存在时隐藏（主阶段→结束阶段的唯一发送路径必须保留）；
       #btnTurnPass 恒在（非 end 阶段置灰由 AM-U03 另测）。 */
    chk('T35-01', 'manual 模式三枚回合按钮都在；auto 模式（无 pending）#btnWarmup 已不渲染（P1 无条件隐藏）、#btnPhaseNext / #btnTurnPass 仍在 DOM；回 manual 后三枚恢复',
      'manual：{#btnWarmup, #btnPhaseNext, #btnTurnPass} 三枚都在；setMode auto 且 S.turn.pending 为 null：'
      + '#btnWarmup 不在、#btnPhaseNext 与 #btnTurnPass 仍在；再 setMode manual 后三枚都在',
      `manual=${JSON.stringify(m35Manual)} → auto（无 pending）=${JSON.stringify(m35Auto)}`
      + ` → 回 manual=${JSON.stringify(m35Back)}（本地自动开关=${autoOn35}）`,
      m35Manual.warm && m35Manual.next && m35Manual.turnPass
      && m35Auto.warm === false && m35Auto.next && m35Auto.turnPass
      && m35Back.warm && m35Back.next && m35Back.turnPass && autoOn35,
      'P1：服务端 auto 模式全量拒绝手动 warmup，按钮不该还挂在桌上（点了必报错）；'
      + 'phaseNext 在前端只有一条发送路径 —— 主阶段是双边流转，服务端不会自动推，pending 为 null 时必须保留 #btnPhaseNext。'
      + 'T-035 原口径「auto 无 pending 时三枚仍全在」中的 #btnWarmup 一项已被 P1 取代');

    chk('T35-02', 'D 类两项（「确认支付（→ 墓地）」=declPay / 「移除幻影」=declClear）在 auto 模式下不 push；manual 模式原样',
      'manual：右键旧式宣言槽的菜单里含「确认支付」「移除幻影」；setMode auto 后同一槽的菜单**两项都不出现**'
      + '（只读的「查看该条费用卡…」仍在，说明菜单本身是弹出来了的）',
      `manual 菜单=${JSON.stringify(menu35Manual.items)}；auto 菜单=${JSON.stringify(menu35Auto.items)}`,
      menu35Manual.ok && menu35Auto.ok
      && menu35Manual.items.some(t => /^确认支付/.test(t)) && menu35Manual.items.some(t => /^移除幻影/.test(t))
      && !menu35Auto.items.some(t => /^确认支付/.test(t)) && !menu35Auto.items.some(t => /^移除幻影/.test(t))
      && menu35Auto.items.some(t => /查看该条费用卡/.test(t)),
      'declPay 会绕过 chain 的 paid 校验直接搬卡（docs/46 §2.3），auto 模式留着它等于给费用开了一个后门；'
      + '但 manual 桌面正是靠这两项在玩，所以只能按模式条件渲染、不能删功能（裁决 2-D）');

    /* ── 重置确认弹窗（T-034 契约 turn.pending；服务端在 auto 模式交棒后产生它）──
       服务端此刻还不一定产生 pending（T-034 并行在做），所以这里**本地注入 pending 再重画**：
       验的是前端判据与三选项的 op 名，不是服务端的状态机（那是 e2e_autoround_check 的活）。
       注入前先 clearInterval(polling) 冻住轮询，否则下一拍 state 回来会把 pending 冲成 null。 */
    w35.eval('clearInterval(polling)');
    await sleep(70);
    const injectPd35 = pd => { w35.eval(`S.turn.pending = ${JSON.stringify(pd)}; renderTable();`); };
    const clickEl35 = el => el && el.dispatchEvent(new w35.MouseEvent('click', { bubbles: true, cancelable: true, view: w35 }));

    /* ── T35-06 · auto 模式 + turn.pending 存在 → 两枚按钮**都不在 DOM**（rules.js 这条创建路径）──
       轮询已冻结，所以 S.mode 可以直接本地置成 auto（等价于这间房本来就跑在 auto 模式）；
       pending 同样是注入的（服务端此刻不一定已经产生它）。判据里的两把锁都要开才隐藏：
       hideManualEntries() = autoResolveOn()（顶栏开关，本用例为默认开）&& roomModeAuto()（S.mode==='auto'）。 */
    w35.eval(`S.mode = 'auto';`);
    injectPd35({ type: 'wakeup', seat: '1', ts: 880 });
    await sleep(220);
    const m35PdAuto = ids35();
    injectPd35(null);                     // 没有 pending 了（= 已进主阶段）→ 两枚必须立刻回来
    await sleep(220);
    const m35PdGone = ids35();

    chk('T35-06', 'auto 模式 + turn.pending 存在 → #btnWarmup / #btnPhaseNext **不进 DOM**（getElementById 为 null，不是 display:none）；pending 清掉（进主阶段）后 #btnPhaseNext 立刻回到 DOM（#btnWarmup 依 P1 仍不渲染）',
      'S.mode="auto" 且 S.turn.pending={type:"wakeup",seat:"1",ts:880} → #btnWarmup 与 #btnPhaseNext 都是 null、'
      + '#btnTurnPass 仍在；把 pending 置回 null 再重画 → #btnPhaseNext 回到 DOM，#btnWarmup 仍 null（P1 无条件隐藏）',
      `auto + pending=${JSON.stringify(m35PdAuto)}；auto + 无 pending=${JSON.stringify(m35PdGone)}`,
      m35PdAuto.warm === false && m35PdAuto.next === false && m35PdAuto.turnPass === true
      && m35PdGone.warm === false && m35PdGone.next === true && m35PdGone.turnPass === true,
      '隐藏只发生在「pending 存在」这一档：那时服务端已经自动抽过牌，start → main 改由 wakeupAll / wakeupDone 推进；'
      + 'pending 一消失（进主阶段）就必须把 #btnPhaseNext 还原 —— 否则主阶段没有出口（服务端不会自动推 phaseNext）= 死局；'
      + '#btnWarmup 则在 auto 下按 P1 始终不渲染（服务端全量拒绝手动 warmup）');

    /* ── T35-07 · 规则辅助关掉（extras.js 兜底建按钮那条路径）+ auto + pending → 同样两枚都不在 DOM ──
       #btnWarmup / #btnPhaseNext / #btnTurnPass 有**两个**创建方：rules.js 与 extras.js（后者带
       data-extras-turn="1"，在规则辅助被关 / rules 缺席时接管）。只改 rules.js 的话，这条路径照样把
       按钮冒出来 —— 所以「藏」必须两只手都做，且判据共用 app.js 导出的同一份 hideManualEntries()。 */
    const fbIds35 = () => {
      const out = {};
      for (const id of ['btnPhaseNext', 'btnWarmup', 'btnTurnPass']) {
        const b = w35.document.getElementById(id);
        out[id] = !b ? null : (b.dataset.extrasTurn === '1' ? 'extras' : 'rules');
      }
      return out;
    };
    w35.LyceeRules.setEnabled(false);
    await sleep(160);
    w35.LyceeExtras.updateTurnUI();       // 兜底注入（此刻无 pending → 三枚全建，且都是 extras 自建）
    await sleep(140);
    const fb35All = fbIds35();
    injectPd35({ type: 'wakeup', seat: '1', ts: 881 });
    w35.LyceeExtras.updateTurnUI();
    await sleep(200);
    const fb35Hide = fbIds35();
    injectPd35(null);
    w35.LyceeExtras.updateTurnUI();
    await sleep(200);
    const fb35Back = fbIds35();
    w35.LyceeRules.setEnabled(true);      // 复原：容器收回 rules.js
    await sleep(180);

    chk('T35-07', 'extras.js 兜底路径（规则辅助关）+ auto + pending → #btnPhaseNext / #btnWarmup 同样不在 DOM；pending 清掉后 #btnPhaseNext 由兜底重建（#btnWarmup 依 P1 恒不建）',
      'LyceeRules.setEnabled(false) 后由 extras 建出兜底按钮（auto 无 pending：只有 #btnPhaseNext/#btnTurnPass，无 #btnWarmup）；注入 turn.pending 再同步 → '
      + '#btnPhaseNext 与 #btnWarmup 为 null，只剩 #btnTurnPass（仍带 data-extras-turn="1"）；'
      + '把 pending 清回 null 再同步 → #btnPhaseNext/#btnTurnPass 都回来，#btnWarmup 仍 null（P1）',
      `无 pending=${JSON.stringify(fb35All)}；auto+pending=${JSON.stringify(fb35Hide)}；清掉 pending=${JSON.stringify(fb35Back)}`,
      fb35All.btnPhaseNext === 'extras' && fb35All.btnWarmup === null && fb35All.btnTurnPass === 'extras'
      && fb35Hide.btnPhaseNext === null && fb35Hide.btnWarmup === null && fb35Hide.btnTurnPass === 'extras'
      && fb35Back.btnPhaseNext === 'extras' && fb35Back.btnWarmup === null && fb35Back.btnTurnPass === 'extras',
      '「同一个容器只能有一个建节点的人」：rules.js 在场且辅助开着时它建，辅助关掉时 extras.js 兜底建。'
      + '隐藏若只做在 rules.js，玩家一关规则辅助，auto 模式下那两枚手动入口就又冒出来了（藏了个寂寞）；'
      + 'P1 起 #btnWarmup 在 auto 两处都不再创建');

    injectPd35({ type: 'wakeup', seat: '1', ts: 901 });
    await sleep(140);
    const mw35 = w35.document.querySelector('#modalBox');
    const mwOpen35 = w35.document.querySelector('#modal').hidden === false;
    const mwTitle35 = ((mw35.querySelector('h3') || {}).textContent || '');
    const mwBtn35 = ['#wakeupAskAll', '#wakeupAskSkip', '#wakeupAskDone']
      .map(s => { const b = mw35.querySelector(s); return b ? b.textContent : null; });
    const mwFocus35 = w35.document.activeElement === mw35.querySelector('#wakeupAskSkip');
    const mwTxt35 = (mw35.textContent || '') + '|'
      + Array.from(mw35.querySelectorAll('[title]')).map(e => e.getAttribute('title') || '').join('|');
    const mwRuleHit35 = /规则\s*[0-9０-９]/.test(mwTxt35);

    chk('T35-03', '重置确认弹窗：开启条件 = S.turn.pending{type:"wakeup"} 且 seat 是自己；三枚选项文案齐全、默认焦点在「部分重置（我自选）」、文案不带规则行号',
      'pending.type="wakeup"、seat="1"（本人）→ #modal 打开，标题含「是否自动重置全部角色」，'
      + '三枚按钮文案分别为「全部重置并进入主要阶段」「部分重置（我自选）」「不重置，直接进入主要阶段」；'
      + 'document.activeElement 是「部分重置（我自选）」；弹窗可见文本与 title 都不含「规则 + 数字」',
      `modal 打开=${mwOpen35}；标题=${JSON.stringify(mwTitle35)}；按钮=${JSON.stringify(mwBtn35)}；`
      + `默认焦点在部分重置=${mwFocus35}；命中规则行号=${mwRuleHit35}`,
      mwOpen35 && /是否自动重置全部角色/.test(mwTitle35)
      && mwBtn35[0] === '全部重置并进入主要阶段'
      && mwBtn35[1] === '部分重置（我自选）'
      && mwBtn35[2] === '不重置，直接进入主要阶段'
      && mwFocus35 && !mwRuleHit35,
      '裁决 3-C：默认选项必须是「否」——「全部唤醒」是有后果的选择（吃过 [T] 的角色会被重置），'
      + '默认焦点落在「全部重置」上等于替玩家按了回车；文案铁律见 AGENTS.md §4');

    // 三枚选项各自发的 op 名（契约冻结：wakeupAll / wakeupSkip / wakeupDone）
    const opOf35 = async (sel, ts) => {
      sent35.length = 0;
      injectPd35({ type: 'wakeup', seat: '1', ts });
      await sleep(120);
      clickEl35(w35.document.querySelector(sel));
      await sleep(280);
      return sent35.map(o => o.op).filter(n => /^wakeup/.test(n));
    };
    const wireAll35 = await opOf35('#wakeupAskAll', 902);
    const wireSkip35 = await opOf35('#wakeupAskSkip', 903);
    const wireDone35 = await opOf35('#wakeupAskDone', 904);
    chk('T35-04', '弹窗三选项各自发出的 op 名：「全部重置并进入主要阶段」→ wakeupAll；「部分重置（我自选）」→ wakeupSkip；「不重置，直接进入主要阶段」→ wakeupDone',
      '依次点三枚按钮，wire 里分别出现且只出现一条 wakeupAll / wakeupSkip / wakeupDone（前端不许自造第四个 op 名）',
      `全部重置=${JSON.stringify(wireAll35)}；部分重置=${JSON.stringify(wireSkip35)}；不重置=${JSON.stringify(wireDone35)}`,
      wireAll35.length === 1 && wireAll35[0] === 'wakeupAll'
      && wireSkip35.length === 1 && wireSkip35[0] === 'wakeupSkip'
      && wireDone35.length === 1 && wireDone35[0] === 'wakeupDone',
      '🚨 契约缺口已登记：「不重置直接进 main」在 T-034 的 op 表里没有专属 op（wakeupDone 的语义是 '
      + '「partial 完毕 → 进 main」），这里按主控指示复用 wakeupDone、不擅自新增 op 名（前端多发一个服务端不认的 op '
      + '会被静默跳过，玩家点完毫无反应）');

    /* ── partial 模式：回合条上的收尾按钮（服务端此时拒绝 phaseNext，没有它就是死局）── */
    injectPd35({ type: 'partial', seat: '1', ts: 905 });
    await sleep(220);
    const bwd35 = w35.document.getElementById('btnWakeupDone');
    const bwdTxt35 = bwd35 ? bwd35.textContent : null;
    const bwdHasHandler35 = !!(bwd35 && typeof bwd35.onclick === 'function');
    sent35.length = 0;
    clickEl35(bwd35);
    await sleep(300);
    const wirePartial35 = sent35.map(o => o.op).filter(n => /^wakeup/.test(n));

    chk('T35-05', 'partial 模式（选了「部分重置」之后）：回合条上出现「重置完毕，进入主要阶段」(#btnWakeupDone)，点它发 {op:"wakeupDone"}',
      'pending.type="partial" 且 seat 是自己 → #btnWakeupDone 在 #turnBar 里、带 onclick；'
      + '点击后 wire 恰有一条 wakeupDone',
      `按钮=${bwd35 ? JSON.stringify(bwdTxt35) : 'null'}、handler=${bwdHasHandler35}；`
      + `wire=${JSON.stringify(wirePartial35)}`,
      !!bwd35 && /重置完毕/.test(bwdTxt35 || '') && bwdHasHandler35
      && wirePartial35.length === 1 && wirePartial35[0] === 'wakeupDone',
      'partial 期间服务端拒绝 phaseNext（T-034 契约），而「下一阶段」按钮又被 auto 模式藏掉了 —— '
      + '没有这枚收尾按钮，玩家选完「部分重置」就再也进不了主要阶段（死局，且不报错）');

    // 复原：清掉注入的 pending + 重新起轮询，别把冻结状态带给后面的用例
    w35.eval('S.turn.pending = null; startPolling();');
    await sleep(200);

    /* ── T35-08：auto 模式右键「唤醒（取消已行动）」仅在己方 start 阶段显示；main 阶段隐藏；manual 模式全阶段保留 ── */
    w35.eval('clearInterval(polling);');
    w35.eval(`
      S.zones['1'].field = [{ i: 9901, c: 'CH-0009', f: true, r: 1, slot: 'G', layer: 'char' }];
      S.mode = 'auto'; S.turn.tp = '1'; S.turn.phase = 'main'; S.turn.pending = null;
      renderTable();
    `);
    await sleep(80);
    const getWakeMenuItems35 = () => {
      const img = w35.document.querySelector('#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="9901"]');
      if (img) img.dispatchEvent(new w35.MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: w35 }));
      const items = Array.from(w35.document.querySelectorAll('#modalBox .mitem')).map(b => b.textContent.trim());
      w35.eval('closeModal && closeModal();');
      return items;
    };
    const itemsAutoMain = getWakeMenuItems35();
    w35.eval(`S.mode = 'auto'; S.turn.tp = '1'; S.turn.phase = 'start'; S.turn.pending = { type: 'partial', seat: '1', ts: 1 }; renderTable();`);
    await sleep(80);
    const itemsAutoStart = getWakeMenuItems35();
    w35.eval(`S.mode = 'manual'; S.turn.tp = '1'; S.turn.phase = 'main'; S.turn.pending = null; renderTable();`);
    await sleep(80);
    const itemsManualMain = getWakeMenuItems35();
    w35.eval(`S.mode = 'auto'; S.turn.phase = 'main'; S.turn.pending = null; S.zones['1'].field = []; startPolling();`);
    await sleep(120);
    chk('T35-08', 'auto 模式右键「唤醒」仅在己方 start 阶段显示：main 阶段隐藏；start(partial) 显示；manual 模式 main 保留',
      'auto+main 不含「唤醒」；auto+start(partial) 含「唤醒（取消已行动）」；manual+main 含「唤醒（取消已行动）」',
      `autoMain=${JSON.stringify(itemsAutoMain.filter(t => /唤醒/.test(t)))} autoStart=${JSON.stringify(itemsAutoStart.filter(t => /唤醒/.test(t)))} manualMain=${JSON.stringify(itemsManualMain.filter(t => /唤醒/.test(t)))}`,
      !itemsAutoMain.some(t => /唤醒/.test(t))
      && itemsAutoStart.some(t => /唤醒（取消已行动）/.test(t))
      && itemsManualMain.some(t => /唤醒（取消已行动）/.test(t)),
      'ウェイクアップ只属于 start 阶段，auto 主阶段隐藏右键自由唤醒入口，避免与卡效立回混淆');

    /* ── SL-01（T-049）：selection.kind='slot'（mode='col'）选列弹窗与 wire ── */
    w35.eval('clearInterval(polling);');
    sent35.length = 0;
    w35.eval(`S.selection = {
      id: 'sel|sl01|1', seat: mySeat(), kind: 'slot', mode: 'col', count: 1,
      prompt: '请选择要作用的一列（左 / 中 / 右）',
      raw: '列１つのキャラ全てはターン終了時までバトル参加キャラに指定できない。',
      candidates: [
        { col: 0, label: '左列', count: 1, anchor: { seat: '1', slot: 'G' } },
        { col: 1, label: '中列', count: 0, anchor: { seat: '1', slot: 'H' } },
        { col: 2, label: '右列', count: 2, anchor: { seat: '1', slot: 'I' } }
      ],
      ctx: { ability: { name: '局地地震', n: 0 } }
    }; renderTable();`);
    await sleep(120);
    const colBtns = Array.from(w35.document.querySelectorAll('.sel-col-btn'));
    const colTexts = colBtns.map(b => b.textContent.trim());
    if (colBtns[2]) colBtns[2].dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    await sleep(250);
    const wireSL = sent35.filter(o => o && o.op === 'selectTarget');
    w35.eval('S.selection = null; startPolling();');
    chk('SL-01', 'T-049 选列弹窗：渲染左/中/右 3 枚 .sel-col-btn（含正面角色数），点击发 {op:"selectTarget",cols:[2]} 且无 ids',
      '3 枚按钮文本含「左列/中列/右列」与计数；点击右列发出 {"op":"selectTarget","cols":[2]}',
      `btns=${JSON.stringify(colTexts)} wire=${JSON.stringify(wireSL)}`,
      colBtns.length === 3
      && colTexts[0].includes('左列') && colTexts[0].includes('1')
      && colTexts[1].includes('中列') && colTexts[1].includes('0')
      && colTexts[2].includes('右列') && colTexts[2].includes('2')
      && wireSL.length === 1 && wireSL[0].op === 'selectTarget'
      && JSON.stringify(wireSL[0].cols) === '[2]' && !('ids' in wireSL[0]),
      'kind=slot 复用 modal 与 shownSelIds 去重，且 wire 互斥传 cols 不传 ids');

    /* ── T66-U01（T-066）：selection.kind='slot'（mode='cell'）选格弹窗与 wire ── */
    sent35.length = 0;
    w35.eval(`S.selection = {
      id: 'sel|t66|1', seat: mySeat(), kind: 'slot', mode: 'cell', count: 1,
      prompt: '能力「ステップ」：请选择要移动到的格位',
      raw: '',
      candidates: [
        { slot: 'I', label: 'I' },
        { slot: 'K', label: 'K' }
      ],
      ctx: { ability: { name: 'ステップ', n: 0 } }
    }; renderTable();`);
    await sleep(120);
    const cellBtns = Array.from(w35.document.querySelectorAll('.sel-cell-btn'));
    const cellTexts = cellBtns.map(b => b.textContent.trim());
    if (cellBtns[1]) cellBtns[1].dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    await sleep(250);
    const wireT66U = sent35.filter(o => o && o.op === 'selectTarget');
    w35.eval('S.selection = null; startPolling();');
    chk('T66-U01', 'T-066 选格弹窗：渲染 2 枚 .sel-cell-btn（含格位与方位标签），点击发 {op:"selectTarget",cells:["K"]} 且无 ids/cols',
      '2 枚按钮文本含 I/K 与 前·右/后·中；点击第二枚发出 {"op":"selectTarget","cells":["K"]}',
      `btns=${JSON.stringify(cellTexts)} wire=${JSON.stringify(wireT66U)}`,
      cellBtns.length === 2
      && cellTexts[0].includes('I') && cellTexts[0].includes('前·右')
      && cellTexts[1].includes('K') && cellTexts[1].includes('后·中')
      && wireT66U.length === 1 && wireT66U[0].op === 'selectTarget'
      && JSON.stringify(wireT66U[0].cells) === '["K"]' && !('ids' in wireT66U[0]) && !('cols' in wireT66U[0]),
      'mode=cell 与 mode=col 共用 modal / shownSelIds 去重；wire 只传 cells，与 ids/cols 互斥');

    /* ── T57-01 ~ T57-04（T-057）：主动能力开链 + 手牌费用 costIds + G1 道具能力 + 基本能力 + fb/gr 状态角标 ── */
    w35.eval('clearInterval(polling);');
    // 先把 rm35 房间本身切到 auto（避免 T57-01 的真实服务端回包把 S.mode 冲回 manual，引发 T57-02 竞态）
    await w35.eval(`(async () => { if ((S && S.mode) !== 'auto') await LyceeApp.op({ op: 'setMode', mode: 'auto' }); })()`);
    await w35.eval(`fetchAbilities(['CH-4231', 'CH-1071', 'IT-0054', 'CH-0067'])`);
    const inject57 = () => w35.eval(`
      S.mode = 'auto'; S.chain = null; S.selection = null;
      S.zones['1'].hand = [{ i: 601, c: 'CH-0404B', f: true }];
      S.zones['1'].field = [
        { i: 501, c: 'CH-4231', f: true, r: 0, slot: 'G', layer: 'char', fb: [{ f: 'noBattle', d: 'turn' }] },
        { i: 502, c: 'IT-0054', f: true, r: 0, slot: 'G', layer: 'item', host: 501 },
        { i: 503, c: 'CH-0067', f: true, r: 0, slot: 'H', layer: 'char' },
        { i: 504, c: 'CH-1071', f: true, r: 0, slot: 'I', layer: 'char' }
      ];
      renderTable();
    `);
    inject57();
    await sleep(120);

    // T57-04：桌面 .badge-status + 菜单 .card-status-hint
    const stBadge = w35.document.querySelector('#table .badge-status');
    const stBadgeTxt = stBadge ? stBadge.textContent.trim() : '';
    w35.eval(`fieldCardMenu('1', S.zones['1'].field[0]);`);
    await sleep(80);
    const stHint = w35.document.querySelector('#modalBox .card-status-hint');
    const stHintTxt = stHint ? stHint.textContent.trim() : '';
    chk('T57-04', 'T-057 状态可视化：fb 角色桌面渲染 .badge-status（禁战），右键菜单显示 .card-status-hint 明细',
      '.badge-status 文本="禁战"；.card-status-hint 含"不能参加战斗"',
      `badge=${JSON.stringify(stBadgeTxt)} hint=${JSON.stringify(stHintTxt)}`,
      stBadgeTxt === '禁战' && stHintTxt.includes('不能参加战斗'),
      '左下角 .badge-status 与现有三枚角标互不重叠且已加入 CARD_DOM_SEL');

    // T57-01：空链右键主动宣言带属性代偿的特殊能力 CH-1071 n=0（精密射撃，cost=[Flower,Flower]）→ 弹选费用卡 → declare 带 costIds
    sent35.length = 0;
    w35.eval(`fieldCardMenu('1', S.zones['1'].field[3]);`);
    await sleep(80);
    const spBtn = w35.document.querySelector('#modalBox button[data-special-ability="0"]');
    if (spBtn) spBtn.dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    await sleep(100);
    const pc1 = w35.document.querySelector('#modalBox .peekcard');
    if (pc1) pc1.dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    const go1 = w35.document.querySelector('#declCostGo');
    if (go1) go1.dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    await sleep(150);
    const w57a = sent35.find(o => o && o.op === 'declare' && o.ability && Number(o.ability.i) === 504 && !o.ability.src);
    chk('T57-01', 'T-057 主动开链宣言特殊能力：右键 CH-1071 点「宣言：精密射撃」→ 选费用卡 → wire 发 declare(ability+costIds)',
      '菜单存在 [data-special-ability="0"]；确认后发出 {op:"declare", ability:{i:504,n:0}, costIds:[601]}',
      `hasBtn=${!!spBtn} wire=${JSON.stringify(w57a || null)}`,
      !!spBtn && !!w57a && Number(w57a.ability.n) === 0 && JSON.stringify(w57a.costIds) === '[601]',
      '补齐「服务端有 declare ability + 前端无主动开链与 costIds 入口」缺口');

    // T57-02：G1 道具授予能力 IT-0054（木登り，src:'item', srcI:502）
    await sleep(250);
    inject57();
    sent35.length = 0;
    w35.eval(`fieldCardMenu('1', S.zones['1'].field[0]);`);
    await sleep(80);
    const itBtn = w35.document.querySelector('#modalBox button[data-item-ability="502"]');
    if (itBtn) itBtn.dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    await sleep(100);
    const pc2 = w35.document.querySelector('#modalBox .peekcard');
    if (pc2) pc2.dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    const go2 = w35.document.querySelector('#declCostGo');
    if (go2) go2.dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    await sleep(150);
    const w57b = sent35.find(o => o && o.op === 'declare' && o.ability && o.ability.src === 'item');
    chk('T57-02', 'T-057 道具授予能力入口：宿主右键展示 IT-0054 木登り → 选费用卡 → wire 发 declare(src:"item", srcI:502, costIds)',
      '菜单存在 [data-item-ability="502"]；发出 ability={i:501,n:0,src:"item",srcI:502} + costIds:[601]',
      `hasBtn=${!!itBtn} wire=${JSON.stringify(w57b || null)}`,
      !!itBtn && !!w57b && Number(w57b.ability.i) === 501 && Number(w57b.ability.srcI) === 502 && JSON.stringify(w57b.costIds) === '[601]',
      'G1 道具授予能力通过 act=abilities itemGrants 下发，前端零硬编码');

    // T57-03：基本能力入口（CH-0067 エスケープ）
    await sleep(250);
    inject57();
    sent35.length = 0;
    w35.eval(`fieldCardMenu('1', S.zones['1'].field[2]);`);
    await sleep(80);
    const bsBtn = w35.document.querySelector('#modalBox button[data-basic-ability="エスケープ"]');
    if (bsBtn) bsBtn.dispatchEvent(new w35.MouseEvent('click', { bubbles: true }));
    await sleep(150);
    const w57c = sent35.find(o => o && o.op === 'ability' && o.name === 'エスケープ');
    chk('T57-03', 'T-057 基本能力入口：CH-0067 右键展示「基本能力：エスケープ」→ 点击发 {op:"ability", ids:[503], name:"エスケープ"}',
      '菜单存在 [data-basic-ability="エスケープ"]；发出 {op:"ability", ids:[503], name:"エスケープ"}',
      `hasBtn=${!!bsBtn} wire=${JSON.stringify(w57c || null)}`,
      !!bsBtn && !!w57c && JSON.stringify(w57c.ids) === '[503]',
      'Q2=A：将基本能力统一接入角色右键菜单');

    w35.eval('startPolling();');

    /* ── TH-01 ~ TH-03：多主题切换底座与红线校验（web/themes.css + web/theme.js）── */
    {
      const thCss = fs.readFileSync(path.join(ROOT, 'web', 'themes.css'), 'utf8');
      const thJs = fs.readFileSync(path.join(ROOT, 'web', 'theme.js'), 'utf8');
      const badProps = [];
      for (const blk of (thCss.match(/html\[data-theme="[^"]+"\]\s*\{[^}]*\}/g) || [])) {
        for (const prop of ['position', 'width', 'height', 'top', 'left', 'right', 'bottom', 'z-index', 'pointer-events', 'transform', '--tbH']) {
          const re = new RegExp('(^|[;\\s])' + prop + '\\s*:', 'm');
          if (re.test(blk)) badProps.push(prop);
        }
      }
      chk('TH-01', 'themes.css 红线守门：4 套主题 Token 齐全且严禁包含任何布局属性或覆盖 --tbH',
        '含 tcg-dark/cyber/tabletop/classic 4 个选择器块；零非法布局属性；theme.js 不含 innerHTML',
        `blocks=${(thCss.match(/html\[data-theme="[^"]+"\]/g) || []).length} badProps=${JSON.stringify(badProps)} hasInnerHTML=${/innerHTML/.test(thJs)}`,
        ['tcg-dark', 'cyber', 'tabletop', 'classic'].every(id => thCss.includes(`data-theme="${id}"`))
        && badProps.length === 0 && !/innerHTML/.test(thJs),
        '49 号方案 §2 红线：主题变量物理隔离布局属性与动态 --tbH，DOM 构造禁用 innerHTML');

      // 在当前页面注入 theme.js 并校验控件与持久化同步
      w35.eval(thJs);
      const apiTh = w35.LyceeTheme;
      const selEl = w35.document.getElementById('themeSel');
      const btnEl = w35.document.getElementById('btnThemeCycle');
      const ids = apiTh ? apiTh.list().map(x => x.id) : [];
      apiTh && apiTh.set('tabletop');
      const afterSet = w35.document.documentElement.dataset.theme;
      const savedSet = w35.localStorage.getItem('lycee_theme');
      const selVal = selEl ? selEl.value : '';
      const btnTxt = btnEl ? btnEl.textContent : '';
      const afterNext = apiTh ? apiTh.next() : '';
      chk('TH-02', 'theme.js 运行期：暴露 LyceeTheme API，#themeSel 与 #btnThemeCycle 挂载并双向同步 localStorage',
        'list 含 4 主题；set("tabletop") 更新 data-theme/localStorage/#themeSel/#btnThemeCycle；next() 切到 "classic"',
        `ids=${JSON.stringify(ids)} afterSet=${afterSet} saved=${savedSet} selVal=${selVal} btnTxt=${JSON.stringify(btnTxt)} afterNext=${afterNext}`,
        JSON.stringify(ids) === '["tcg-dark","cyber","tabletop","classic"]'
        && afterSet === 'tabletop' && savedSet === 'tabletop'
        && selVal === 'tabletop' && btnTxt.includes('实体绒布')
        && afterNext === 'classic',
        '主题切换零重渲染，大厅 #authBar 与桌面 #tbMoreMenu 共用同一状态');

      // 跨标签页 storage 事件同步
      w35.dispatchEvent(new w35.StorageEvent('storage', { key: 'lycee_theme', newValue: 'cyber' }));
      const afterStorage = w35.document.documentElement.dataset.theme;
      const btnTxt2 = btnEl ? btnEl.textContent : '';
      chk('TH-03', 'theme.js 跨标签页同步：收到 storage 事件后自动更新 data-theme 与控件文案',
        'data-theme="cyber" 且 #btnThemeCycle 文案含「战术赛博」',
        `afterStorage=${afterStorage} btnTxt=${JSON.stringify(btnTxt2)}`,
        afterStorage === 'cyber' && btnTxt2.includes('战术赛博'),
        'storage 事件驱动多开标签页主题一致');
    }

    /* ── EX-01 ~ EX-04（T-064）+ BS-01 ~ BS-06（T-065）──────────────────────────
       付费弹窗 EX 实时汇总 · 登场合法空位高亮 · 支援邻接高亮 · 场上有效数值条 · 战斗条预览。
       全部在 w35 里做：先停轮询（否则下一拍 state 回包会把注入的 S 冲掉），每段自己重注入状态再 renderTable()。
       ⚠️ 观测必须与 renderTable() 落在**同一个 eval 内**：renderField 会异步 fetchAbilities → 回来再 renderTable
          一次，跨 await 再读 DOM 会读到被重画后的空结果（自测时 legal 高亮一度因此恒空）。
       ⚠️ 夹具里的 bs 是自己注入的（服务端的 bs 由 sanitize 下发，本文件不依赖它在场：缺 bs 的降级路径由 BS-06 另测）。 */
    w35.eval('clearInterval(polling);');
    await sleep(60);
    {
      const cardDomSel = w35.eval('CARD_DOM_SEL');

      /* EX-01 / EX-02：chainPickCost 的「已选 X 张 · 共 EX K 点 · 需 M 点」实时汇总 + EX=0 置灰 */
      const ex = w35.eval(`(function(){
        S.chain = null; S.battle = null; S.selection = null;
        if (S.turn) S.turn.pending = null;          // 否则 maybeWakeupPrompt 会抢弹 #modal，把费用弹窗盖掉
        S.zones['1'].hand = [
          { i: 701, c: 'CH-0009', f: true },
          { i: 702, c: 'CH-0001', f: true },
          { i: 703, c: 'CH-1299', f: true }
        ];
        window.__exPick = chainPickCost(2, 'EX 汇总探测', 'CH-0009');
        const btn = () => document.querySelector('#declCostGo');
        const cards = () => Array.from(document.querySelectorAll('#modalBox .peekcard'));
        const initTxt = btn() ? btn().textContent : '';
        const initDis = btn() ? btn().disabled : null;
        const info = cards().map(c => ({ cls: c.className || '', txt: c.textContent || '', title: c.title || '' }));
        const pick = k => { const c = cards()[k]; if (c) c.dispatchEvent(new MouseEvent('click', { bubbles: true })); return btn() ? btn().textContent : ''; };
        const t1 = pick(0);   // CH-0009 ex 2 → 共 2
        const t2 = pick(1);   // CH-0001 ex 3 → 共 5
        const t3 = pick(2);   // CH-1299 ex 0 → 仍 5（只提示、不拦点选）
        const t4 = pick(1);   // 取消 CH-0001 → 共 2
        const disAfter = btn() ? btn().disabled : null;
        return { initTxt, initDis, info, t1, t2, t3, t4, disAfter };
      })()`);
      w35.eval('closeModal();');
      await sleep(40);
      chk('EX-01', 'T-064 付费弹窗实时汇总：确认按钮显示「已选 X 张 · 共 EX K 点 · 需 M 点」，K = 已选支付卡 cards.json 的 ex 之和并随点选实时变化（EX=0 不增点数、也不拦点选）',
        '初始「已选 0 张 · 共 EX 0 点 · 需 2 点」且 disabled；选 CH-0009(ex2)→共 EX 2 点；再选 CH-0001(ex3)→共 EX 5 点；'
        + '再选 CH-1299(ex0)→张数 3 但共 EX 仍 5 点；取消 CH-0001→张数 2、共 EX 2 点',
        `init=${JSON.stringify(ex.initTxt)} disabled=${ex.initDis} → ${JSON.stringify([ex.t1, ex.t2, ex.t3, ex.t4])}`,
        ex.initDis === true && /已选 0 张 · 共 EX 0 点 · 需 2 点/.test(ex.initTxt)
        && /已选 1 张 · 共 EX 2 点 · 需 2 点/.test(ex.t1)
        && /已选 2 张 · 共 EX 5 点 · 需 2 点/.test(ex.t2)
        && /已选 3 张 · 共 EX 5 点 · 需 2 点/.test(ex.t3)
        && /已选 2 张 · 共 EX 2 点 · 需 2 点/.test(ex.t4),
        'EX 只是「已选支付卡的 ex 之和」这条提示：够不够付仍由服务端 costMatchError 裁决，'
        + '按钮的 disabled 仍只看「有没有选卡」（前端不写第二份匹配判据、也不替玩家拦）');

      const exInfo = ex.info || [];
      chk('EX-02', 'T-064 EX=0 的手牌在费用弹窗里置灰并带可见标记（class `cost-ex-zero` + 文案「EX 0」+ title），EX>0 的手牌保持原样「EX:N」',
        'CH-1299(ex=0) 的 .peekcard 带 cost-ex-zero、文案含「EX 0 · 不能支付」、有 title；CH-0009 / CH-0001 不带该 class 且分别含 EX:2 / EX:3',
        `${JSON.stringify(exInfo.map(x => x.cls + '｜' + x.txt.slice(-18)))}；title=${JSON.stringify(exInfo[2] ? exInfo[2].title : '')}`,
        exInfo.length === 3
        && /cost-ex-zero/.test(exInfo[2].cls) && /EX 0/.test(exInfo[2].txt) && String(exInfo[2].title || '').length > 0
        && !/cost-ex-zero/.test(exInfo[0].cls) && /EX:2/.test(exInfo[0].txt)
        && !/cost-ex-zero/.test(exInfo[1].cls) && /EX:3/.test(exInfo[1].txt),
        'EX=0 的卡付不出属性费用，摆在那儿而不标记只会让玩家反复点；置灰 + 文案是提示，能否付清仍由服务端判');

      /* EX-03：拖拽手牌角色 → 合法空位高亮（按 posAllowedSlots 夹具） */
      const lg = w35.eval(`(function(){
        POSLIMIT = { 'CH-0003': 'RRR/www' };    // 夹具：CH-0003 仅 G/H/I 可登场；G 已被占 ⇒ 只剩 H/I
        S.chain = null; S.battle = null; S.selection = null;
        S.zones['1'].field = [{ i: 901, c: 'CH-0009', f: true, r: 0, slot: 'G', layer: 'char' }];
        S.zones['1'].hand = [{ i: 801, c: 'CH-0003', f: true }];
        renderTable();
        const im = document.querySelector('#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cardid="801"]');
        if (!im) return { im: false };
        im.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 700 }));
        const on = Array.from(document.querySelectorAll('#table .zone[data-zone="field"] .slot-cell.slot-legal'))
          .map(e => e.dataset.seat + '|' + e.dataset.slot);
        im.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 700 }));
        return {
          im: true, on,
          off: document.querySelectorAll('.slot-cell.slot-legal').length,
          cells: document.querySelectorAll('#table .slot-cell').length,
          otherSlots: Array.from(document.querySelectorAll('#table .zone[data-zone="field"] .slot-cell')).length
        };
      })()`);
      chk('EX-03', 'T-064 登场引导：手牌角色起拖时给「合法且空着」的格位加 `.slot-legal`（判据同 posAllowedSlots），松手即撤；不动格位数量',
        '夹具 POSLIMIT={"CH-0003":"RRR/www"}、自己 G 已被占 → 只亮 1|H 与 1|I（对手格不亮、被占的 G 不亮）；pointerup 后 .slot-legal 归零；仍恰好 12 个 .slot-cell',
        `亮起=${JSON.stringify(lg.on || [])}；松手后残留=${lg.off}；.slot-cell 总数=${lg.cells}；场地格位=${lg.otherSlots}`,
        lg.im === true && JSON.stringify(lg.on) === JSON.stringify(['1|H', '1|I'])
        && lg.off === 0 && lg.cells === 12 && lg.otherSlots === 12,
        '只加 class、不写内联几何 ⇒ L-04（每座位七个合法区）与 L-09（卡组列只剩两块）原样成立；'
        + '判据与 deployBlocked②段 / firstAllowedEmptySlotForMySeat 同源，缺记录（放行）时不亮（没限制可言）');

      /* EX-04：战斗支援（サポーター）邻接可支援友军高亮 */
      const sp = w35.eval(`(function(){
        S.chain = null; S.selection = null;
        S.battle = { a: 901, d: 0, seat: '1', ph: 'battle', pri: '1' };
        S.zones['1'].field = [
          { i: 901, c: 'CH-0009', f: true, r: 1, slot: 'G', layer: 'char' },
          { i: 902, c: 'CH-0003', f: true, r: 0, slot: 'H', layer: 'char' },
          { i: 903, c: 'CH-1649', f: true, r: 1, slot: 'J', layer: 'char' },
          { i: 904, c: 'CH-1071', f: true, r: 0, slot: 'K', layer: 'char' }
        ];
        renderTable();
        const on = Array.from(document.querySelectorAll('#table .zone[data-zone="field"] .cardimg.support-cand')).map(e => e.dataset.cardid);
        S.battle.ph = 'result'; renderTable();
        const inResult = document.querySelectorAll('.cardimg.support-cand').length;
        S.battle = null; renderTable();
        const none = document.querySelectorAll('.cardimg.support-cand').length;
        return { on, inResult, none };
      })()`);
      chk('EX-04', 'T-064 战斗支援高亮：战斗进行中给「与战斗参加角色相邻（同列上下 + 同排左右，6 格曼哈顿 1 邻）且未行动」的自己角色加 `.support-cand`；结算窗口 / 无战斗时不亮',
        '攻方在 1|G：H 相邻未行动 → 亮；J 相邻但已行动 → 不亮；K 不相邻 → 不亮；ph="result" 与 battle=null 时都不亮',
        `亮起=${JSON.stringify(sp.on)}；result=${sp.inResult}；无战斗=${sp.none}`,
        JSON.stringify(sp.on) === JSON.stringify(['902']) && sp.inResult === 0 && sp.none === 0,
        '邻接表与服务端 supportAdjacentSlots() 逐格一致（前端没有第二套几何）；候选复用 supportMainCandidates()，'
        + '与 supportMainCheck 同判据 —— 结算窗口里服务端已拒绝支援，亮着就是骗人');

      /* BS-01 / BS-02：场上正面角色的有效数值条（读 c.bs，与卡面原值不同 ⇒ 变色） */
      const bs = w35.eval(`(function(){
        S.chain = null; S.battle = null; S.selection = null;
        S.zones['1'].field = [
          { i: 901, c: 'CH-0009', f: true, r: 0, slot: 'G', layer: 'char', bs: { ap: 4, dp: 2, sp: 3 } },
          { i: 902, c: 'CH-0003', f: true, r: 0, slot: 'H', layer: 'char' },
          { i: 903, c: 'CH-1649', f: false, r: 0, slot: 'I', layer: 'char', bs: { ap: 9, dp: 9, sp: 9 } }
        ];
        S.zones['2'].field = [
          { i: 951, c: null, f: false, r: 0, slot: 'G', layer: 'char', bs: { ap: 9, dp: 9, sp: 9 } }
        ];
        renderTable();
        const bars = Array.from(document.querySelectorAll('#table .stat-bar'));
        const b0 = bars[0];
        return {
          n: bars.length,
          seat: (b0 && b0.closest('.zone')) ? b0.closest('.zone').dataset.seat : '',
          txt: b0 ? b0.textContent : '',
          mods: b0 ? Array.from(b0.querySelectorAll('.stat-mod')).map(x => x.textContent) : [],
          hit: b0 ? !!b0.closest(${JSON.stringify(cardDomSel)}) : false,
          hasZoneClass: b0 ? !!b0.closest('.zone[data-zone]') && b0.classList.contains('zone') : false
        };
      })()`);
      chk('BS-01', 'T-065 场上正面角色底部叠加有效数值条：读 c.bs 显示 AP/DP/SP，与 cards.json 原值不同的项变色（.stat-mod）；新节点命中 CARD_DOM_SEL',
        'CH-0009(原值 2/2/2) 注入 bs{ap:4,dp:2,sp:3} → 只有一枚 .stat-bar（挂在 1 号座位场地）、文案「AP 4 DP 2 SP 3」、'
        + '.stat-mod 恰为 AP 4 与 SP 3；节点 .closest(CARD_DOM_SEL) 为真（右键不会穿透到空格菜单）',
        `bars=${bs.n} seat=${bs.seat} txt=${JSON.stringify(bs.txt)} mods=${JSON.stringify(bs.mods)} hitCARD_DOM_SEL=${bs.hit}`,
        bs.n === 1 && bs.seat === '1' && /AP 4/.test(bs.txt) && /DP 2/.test(bs.txt) && /SP 3/.test(bs.txt)
        && JSON.stringify(bs.mods) === JSON.stringify(['AP 4', 'SP 3']) && bs.hit === true,
        '只读服务端 battleStat 派生的 bs（md / 常時 / 支援都在里面）—— 前端不重算修正，否则必然与服务端分叉；'
        + 'classList 不带 .zone、不带 data-zone ⇒ 不进 L-04 的区统计；样式走主题变量（--gold）不硬编码主题色');

      chk('BS-02', 'T-065 bs 缺失时的降级：无 bs 的角色 / 盖伏角色（f=false）/ 对手隐藏卡（c=null）都不画数值条，也不报错（原有显示一字不变）',
        '只有带 bs 的正面角色出现 .stat-bar（n=1）；902 无 bs、903 自己盖伏、951 对手隐藏卡虽带 bs 字段 → 一律不画',
        `bars=${bs.n}（期望 1）；txt=${JSON.stringify(bs.txt)}`,
        bs.n === 1 && bs.hasZoneClass === false,
        '「缺 bs 就不画」是最小且不撒谎的降级：没拿到服务端有效值时不拿卡面原值冒充"当前值"；'
        + '同时挡住「盖伏卡 bs 字段泄漏」的显示面（服务端 hideCard 已 unset bs，前端再守一道）');

      /* BS-03：右键不穿透守门（CARD_DOM_SEL 文案 + 行为 + 负向对照） */
      const rc = w35.eval(`(function(){
        const bar = document.querySelector('#table .zone[data-zone="field"] .stat-bar');
        const box = document.querySelector('#modalBox');
        box.innerHTML = '';
        const zone = document.querySelector('#table .zone[data-zone="field"][data-seat="1"]');
        if (!bar || !zone) return { ok: false };
        bar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 0, clientY: 0 }));
        const onBar = Array.from(box.querySelectorAll('.mitem')).map(b => b.textContent);
        const shownOnBar = document.querySelector('#modal').hidden === false;
        // 负向对照：右键落在场地容器本身（不是任何卡的 DOM）→ 空格菜单确实弹得出来，
        // 说明「命中 CARD_DOM_SEL 就 return」这条分流是有效的（否则这个断言是空的）
        box.innerHTML = '';
        const rr = slotRect('1', 'G');
        zone.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: rr[0] + rr[2] / 2, clientY: rr[1] + rr[3] / 2 }));
        const onZone = Array.from(box.querySelectorAll('.mitem')).map(b => b.textContent);
        closeModal();
        return { ok: true, onBar, shownOnBar, onZone };
      })()`);
      chk('BS-03', 'T-065 右键守门：`.stat-bar` 已加入 CARD_DOM_SEL；右键落在数值条上**不会**被当成空白格弹出「上角色/贴场地卡」菜单（对照：右键场地容器本身才弹空格菜单）',
        'CARD_DOM_SEL 含 .stat-bar；在 .stat-bar 上派发 contextmenu → #modalBox 无 .mitem 且 #modal 仍隐藏；'
        + '同样派发在场地容器上 → 弹出空格菜单（含「上角色」）',
        `sel 含 stat-bar=${cardDomSel.indexOf('.stat-bar') >= 0}；条上右键 items=${JSON.stringify(rc.onBar)} shown=${rc.shownOnBar}；`
        + `容器右键 items=${JSON.stringify((rc.onZone || []).slice(0, 3))}`,
        cardDomSel.indexOf('.stat-bar') >= 0 && rc.ok === true
        && rc.shownOnBar === false && (rc.onBar || []).length === 0
        && (rc.onZone || []).some(t => /上角色/.test(t)),
        'cardDOM 约定：**每加一种场上角标都必须进 CARD_DOM_SEL**，否则右键落上去会弹错菜单并把卡自己的菜单盖掉（项目踩过）；'
        + '负向对照证明「不进选择器」时确实会被判成空白格');

      /* BS-04 ~ BS-06：paintBattleBar 内嵌双方实时 AP/DP + 伤害预览 */
      const pv = w35.eval(`(function(){
        S.chain = null; S.selection = null;
        S.zones['1'].field = [
          { i: 601, c: 'CH-1071', f: true, r: 1, slot: 'G', layer: 'char', bs: { ap: 6, dp: 3, sp: 2 } }
        ];
        S.zones['2'].field = [
          { i: 651, c: 'CH-0009', f: true, r: 0, slot: 'G', layer: 'char', bs: { ap: 2, dp: 5, sp: 2 } }
        ];
        S.battle = { a: 601, d: 651, seat: '1', ph: 'battle', pri: '1' };
        renderTable();
        const bar = document.querySelector('#battleBar');
        const p = document.querySelector('#battlePreview');
        const both = { txt: bar ? bar.textContent : '', mods: p ? Array.from(p.querySelectorAll('.bp-mod')).map(x => x.textContent) : [] };
        S.battle = { a: 601, d: 0, seat: '1', ph: 'defend', pri: '2' };
        renderTable();
        const b2 = document.querySelector('#battleBar');
        const none = { txt: b2 ? b2.textContent : '' };
        // 无 bs：回退 cards.json 原值（CH-1071 = AP4 / DP3），且预览仍在
        S.zones['1'].field = [{ i: 601, c: 'CH-1071', f: true, r: 1, slot: 'G', layer: 'char' }];
        S.battle = { a: 601, d: 0, seat: '1', ph: 'battle', pri: '1' };
        renderTable();
        const b3 = document.querySelector('#battleBar');
        const nobs = { txt: b3 ? b3.textContent : '' };
        // 缺 dmg/ap 数据（EV 卡）：不默认 0；battle 为空后预览清除
        ABILITY_CACHE['EV-0639'] = [];
        S.zones['1'].field = [{ i: 601, c: 'EV-0639', f: true, r: 1, slot: 'G', layer: 'char' }];
        renderTable();
        const b4 = document.querySelector('#battleBar');
        const nodmg = { txt: b4 ? b4.textContent : '' };
        S.battle = null; renderTable();
        return { both, none, nobs, nodmg,
          cleared: { bar: !!document.querySelector('#battleBar'), pv: document.querySelectorAll('.battle-preview').length } };
      })()`);
      chk('BS-04', 'T-065 战斗条内嵌双方实时 AP/DP 与伤害预览：攻方读 bs（AP 6）、守方读 bs（DP 5）；伤害预览取攻击者**原始 dmg**（CH-1071 dmg=4，不是被修正后的 AP 6）；被修正的项变色',
        'ph="battle"、a=601(bs.ap=6)/d=651(bs.dp=5) → #battlePreview 文案含「攻方 P1」「AP 6」「守方 P2」「DP 5」「伤害预览：4」，且 .bp-mod 命中 AP 6 与 DP 5',
        `preview=${JSON.stringify(pv.both.txt)}；bp-mod=${JSON.stringify(pv.both.mods)}`,
        /攻方 P1/.test(pv.both.txt) && / AP 6/.test(pv.both.txt) && /守方 P2/.test(pv.both.txt) && / DP 5/.test(pv.both.txt)
        && /伤害预览：4/.test(pv.both.txt)
        && pv.both.mods.some(t => /AP 6/.test(t)) && pv.both.mods.some(t => /DP 5/.test(t)),
        '伤害不吃修正（服务端「伤害用元のＡＰ」），而 AP/DP 判断吃当前值 —— 两者分开显示正是把这条口径摆到玩家眼前，'
        + '不再出现「面板写 AP 6 却只打 4 张」这种看着像 bug 的正常结算');

      chk('BS-05', 'T-065 战斗条预览：守方未指定（battle.d=0）时写明「不指定防御者（伤害直击牌库）」，伤害预览照常显示',
        'ph="defend"、d=0 → 预览含「不指定防御者」与「伤害直击牌库」，且仍显示「伤害预览：4」',
        `preview=${JSON.stringify(pv.none.txt)}`,
        /不指定防御者/.test(pv.none.txt) && /伤害直击牌库/.test(pv.none.txt) && /伤害预览：4/.test(pv.none.txt),
        '与「不指定」按钮、SVG 箭头指向牌库同一套口径：不指定 ≠ 没有战斗，只是伤害走牌库');

      chk('BS-06', 'T-065 预览的降级与清理：无 bs 时回退 cards.json 的 ap/dp（不崩）；攻击者缺 dmg/ap 数据时不写 0 而提示按卡面手动处理；battle 为空时整块预览消失',
        '去掉 bs → 预览显示「 AP 4」「 DP 3」且伤害预览仍为 4；把攻击者换成无 ap/dmg 的 EV-0639 → 「伤害预览：—」且不含「伤害预览：0」；S.battle=null 后 #battleBar 与 .battle-preview 都不存在',
        `无bs=${JSON.stringify(pv.nobs.txt.slice(0, 90))}；缺数据=${JSON.stringify(pv.nodmg.txt.slice(0, 110))}；清理后=${JSON.stringify(pv.cleared)}`,
        / AP 4/.test(pv.nobs.txt) && / DP 3/.test(pv.nobs.txt) && /伤害预览：4/.test(pv.nobs.txt)
        && /伤害预览：—/.test(pv.nodmg.txt) && !/伤害预览：0/.test(pv.nodmg.txt)
        && pv.cleared.bar === false && pv.cleared.pv === 0,
        '缺数据不许默认成 0（0 是一个真伤害值，会静默误导玩家）；预览只在有战斗时存在 —— renderTable 每帧重建 DOM，'
        + '战斗结束自动消失，不需要额外的清理钩子');
    }
    // 复原：别把注入的假状态带回轮询（本窗口随后即关，但留一份干净收尾）
    w35.eval(`POSLIMIT = {}; S.battle = null; S.chain = null;
      S.zones['1'].field = []; S.zones['2'].field = []; S.zones['1'].hand = [];
      renderTable();`);
    await sleep(60);

    c35.dom.window.close();
  }

  /* ─────── G. 门户门控与路由（方案 A）─────── */
  section('G · 门户门控与路由（方案 A）');
  {
    const g = await boot({ guest: true });   // 不注入登录态 → body[data-auth="out"]
    const w = g.w, doc = w.document;
    const guestBtn = !!doc.querySelector('#btn-home-login');
    const authOnlyCount = doc.querySelectorAll('[data-auth-only]').length;
    chk('G-01', '未登录初始态：门户首页 + 工作区由 data-auth-only 标记',
      'data-auth=out、data-view=home、#btn-home-login 存在且 [data-auth-only] 锚点齐备',
      `auth=${doc.body.dataset.auth} view=${doc.body.dataset.view} btn=${guestBtn} authOnly=${authOnlyCount}`,
      doc.body.dataset.auth === 'out' && doc.body.dataset.view === 'home' && guestBtn && authOnlyCount >= 5);

    // 未登录直访受保护视图 → 拦截回首页 + 弹登录框
    w.location.hash = '#play'; await sleep(120);
    const afterPlay = { view: doc.body.dataset.view, hash: w.location.hash, authOv: doc.getElementById('authOverlay').hidden === false };
    chk('G-02', '未登录直访 #play 被拦截回首页并弹登录框',
      'view=home、hash=#home、#authOverlay 可见', JSON.stringify(afterPlay),
      afterPlay.view === 'home' && afterPlay.hash === '#home' && afterPlay.authOv);
    doc.getElementById('authOverlay').hidden = true;

    w.location.hash = '#deck'; await sleep(120);
    const afterDeck = { view: doc.body.dataset.view, hash: w.location.hash, authOv: doc.getElementById('authOverlay').hidden === false };
    chk('G-03', '未登录直访 #deck 被拦截回首页并弹登录框',
      'view=home、hash=#home、#authOverlay 可见', JSON.stringify(afterDeck),
      afterDeck.view === 'home' && afterDeck.hash === '#home' && afterDeck.authOv);
    doc.getElementById('authOverlay').hidden = true;

    // 首页主按钮唤起登录框 + 登录后自动回跳 #play
    click(w, '#btn-home-login'); await sleep(60);
    const ovByBtn = doc.getElementById('authOverlay').hidden === false;
    doc.body.dataset.auth = 'in';
    w.dispatchEvent(new w.CustomEvent('lycee:auth-change', { detail: { isLoggedIn: true, user: { username: 'QA' } } }));
    await sleep(120);
    chk('G-04', '未登录点「登录开始对战」→ 登录后自动回跳 #play',
      '弹登录框；广播登录后 view=play 且 hash=#play',
      `弹窗=${ovByBtn}；view=${doc.body.dataset.view} hash=${w.location.hash}`,
      ovByBtn && doc.body.dataset.view === 'play' && w.location.hash === '#play');

    const navDeck = doc.querySelector('.topbar-nav [data-nav="deck"]');
    navDeck.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, view: w }));
    await sleep(120);
    chk('G-05', '已登录点顶栏「卡组构筑」→ 全宽独立工作区',
      'view=deck、hash=#deck、#paneBuilder.hidden=false',
      `view=${doc.body.dataset.view} hash=${w.location.hash} paneBuilder.hidden=${doc.getElementById('paneBuilder').hidden}`,
      doc.body.dataset.view === 'deck' && w.location.hash === '#deck' && doc.getElementById('paneBuilder').hidden === false);

    // 登出退回首页
    doc.body.dataset.auth = 'out';
    w.dispatchEvent(new w.CustomEvent('lycee:auth-change', { detail: { isLoggedIn: false, user: null } }));
    await sleep(120);
    chk('G-06', '在受保护视图登出 → 自动退回 #home',
      'view=home、hash=#home', `view=${doc.body.dataset.view} hash=${w.location.hash}`,
      doc.body.dataset.view === 'home' && w.location.hash === '#home');

    // 首页统计与 CDN 卡图
    const sc = txt(w, '#statCards'), sw = txt(w, '#statWorks');
    const imgs = [...doc.querySelectorAll('.card-fan img')];
    const cdnOk = imgs.length === 5 && imgs.every(im =>
      /^https:\/\/www\.moetcg\.club\/Public\/lycee-img\/[^"]+_l\.webp$/.test(im.getAttribute('src') || '')
      && im.getAttribute('width') === '200' && im.getAttribute('height') === '280');
    chk('G-07', '首页统计来自卡池实测', '#statCards / #statWorks 非占位且为数字',
      `${sc} 张 / ${sw} 部`, /^[\d,]+$/.test(sc) && /^\d+$/.test(sw) && Number(sc.replace(/,/g, '')) > 9000);
    chk('G-08', '5 张卡扇直连 moetcg.club CDN 且带尺寸防抖动',
      '5 张 https://www.moetcg.club/Public/lycee-img/*_l.webp + width/height',
      `${imgs.length} 张，全 CDN=${cdnOk}`, cdnOk);
    w.close();
  }

  /* ─────── AM · P1+P2 自动模式显隐收敛与拖拽分流（AM-U01~AM-U08）───────
     规格：/p1_p2_frontend_auto_mode_ui_drag_spec.md（§2 P1 显隐 / §3 P2 拖拽分流）。
     房间 A：单座位 auto 房，验模式类 / 快捷条 / 右键菜单 / turnPass 置灰 / 起拖高亮 / 非法拖拽拦截 / 无移动能力拦截。
     房间 B：双座位 auto 房（先 manual 摆好角色与手牌，再 setMode auto），验真实服务端闭环：
              场上角色拖拽 → ability(ステップ) + selectTarget(cells) ；手牌道具直拖角色格 → declare {host}。 */
  section('AM · P1+P2 自动模式显隐收敛与拖拽分流');
  {
    const apiPost = async (act, body) => (await fetch(`${API}?act=${act}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    })).json();
    const amOp = (room, token, ops) => apiPost('op', { room, token, pass: '', ops });
    const amState = async (room, token) => (await fetch(`${API}?act=state&room=${room}&token=${token}&pass=`)).json();
    const slotCenter = (w, seat, slot) => w.eval(`(function(){var r=slotRect('${seat}','${slot}');return [r[0]+r[2]/2,r[1]+r[3]/2];})()`);
    const zoneCenter = (w, seat, zn) => w.eval(`(function(){var r=ZR[slotOf('${seat}')]['${zn}'];return [r[0]+r[2]/2,r[1]+r[3]/2];})()`);
    const dragWithProbe = async (w, el, x, y, postMs) => {
      const mk = (type, cx, cy) => new w.MouseEvent(type, { bubbles: true, cancelable: true, view: w, button: 0, clientX: cx, clientY: cy });
      el.dispatchEvent(mk('pointerdown', 60, 700));
      await sleep(15);
      const hl = Array.from(w.document.querySelectorAll('#table .slot-cell.slot-move-legal'))
        .map(e => e.dataset.seat + '|' + e.dataset.slot).sort();
      el.dispatchEvent(mk('pointermove', x, y));
      await sleep(15);
      el.dispatchEvent(mk('pointerup', x, y));
      await sleep(postMs || 220);
      return hl;
    };

    /* ── 房间 A ── */
    const rmA = await apiPost('create', { player: 'AMUI', name: 'QA-AM-A', pass: '', mode: 'auto' });
    roomsCreated[rmA.room] = true;
    const cA = await boot({});
    const wA = cA.w, sentA = tapOps(wA);
    stubTableRect(wA);
    wA.eval(`me={seat:'1',token:${JSON.stringify(rmA.token)},room:${JSON.stringify(rmA.room)},pass:''}; $('#lobby').hidden=true; $('#tableScreen').hidden=false; startPolling();`);
    await sleep(1100);
    const DECK_AMA = ['CH-1649', 'IT-0191', 'EV-0001', 'AR-0056', 'CH-0009', 'CH-2308D', 'CH-1548F', 'CH-2308D', 'CH-4630'];
    await wA.LyceeApp.op({ op: 'init', open: 0, cards: DECK_AMA, noshuffle: 1 });
    await wA.LyceeApp.op({ op: 'draw', n: 7 });
    await sleep(350);
    const id1548A = ((wA.LyceeApp.getState().zones['1'].hand || []).find(c => c.c === 'CH-1548F') || {}).i;
    await wA.LyceeApp.op({ op: 'move', ids: [id1548A], zone: 'trash' });
    await sleep(550);

    /* AM-U01 根容器模式类切换 + .manual-only 收敛（含 warmup 注入探测） */
    {
      const clsA = () => {
        const e = wA.document.querySelector('#tableScreen');
        return { auto: e.classList.contains('mode-auto'), manual: e.classList.contains('mode-manual') };
      };
      const deckLabelsA = () => Array.from(wA.document.querySelectorAll('#table .zone[data-zone="deck"][data-seat="1"] .pile-actions .pile-btn')).map(b => b.textContent);
      const trashLabelsA = () => Array.from(wA.document.querySelectorAll('#table .zone[data-zone="trash"][data-seat="1"] .pile-actions .pile-btn')).map(b => b.textContent);
      const tokenClsA = () => { const b = wA.document.getElementById('btnToken'); return b ? b.className : null; };
      const cssRuleA = /\.mode-auto\s+\.manual-only\s*\{[^}]*display\s*:\s*none\s*!important/.test(STYLE);
      const c0 = { cls: clsA(), mode: wA.eval('S.mode'), on: wA.eval('autoResolveOn()'), deck: deckLabelsA(), trash: trashLabelsA(), token: tokenClsA() };
      wA.eval(`(function(){
        S.turn = { no: 1, tp: '1', phase: 'start', drawn: false, pending: null, mainPri: '1', mainPass: { '1': false, '2': false } };
        S.mode = 'manual'; renderTable();
      })()`);
      await sleep(220);
      const warmManA = wA.eval(`!!document.getElementById('btnWarmup')`);
      wA.eval(`S.mode = 'auto'; renderTable();`);
      await sleep(220);
      const warmAutA = wA.eval(`!!document.getElementById('btnWarmup')`);
      wA.eval(`S.turn = { no: 1, tp: '1', phase: 'main', drawn: true, pending: null, mainPri: '1', mainPass: { '1': false, '2': false } }; renderTable();`);
      await sleep(160);
      const warmA = { man: warmManA, aut: warmAutA };
      click(wA, '#btnAutoResolve'); await sleep(900);
      const c1 = { cls: clsA(), mode: wA.eval('S.mode'), deck: deckLabelsA(), trash: trashLabelsA() };
      click(wA, '#btnAutoResolve'); await sleep(900);
      const c2 = { cls: clsA(), mode: wA.eval('S.mode'), deck: deckLabelsA(), trash: trashLabelsA() };
      chk('AM-U01', 'P1 根容器模式类 #tableScreen.mode-auto/.mode-manual 随 #btnAutoResolve 实时切换；auto 下 #btnToken.manual-only / #btnWarmup / 卡组 抽1·抽5·洗·看顶 / 墓地 回手·回顶 全部收起，manual 恢复',
        'auto：mode-auto + 无 .pile-btn（卡组）+ 墓地仅「列表」+ #btnToken 带 manual-only + CSS .mode-auto .manual-only display:none!important + #btnWarmup 不在；'
        + '点开关→manual：mode-manual + 卡组 4 键 + 墓地 3 键 + #btnWarmup 在；再点→mode-auto 且卡组按钮再次隐藏',
        `auto=${JSON.stringify(c0)} cssRule=${cssRuleA} warm=${JSON.stringify(warmA)}；manual=${JSON.stringify(c1)}；回auto=${JSON.stringify(c2)}`,
        c0.cls.auto && !c0.cls.manual && c0.mode === 'auto' && c0.on === true
        && c0.deck.length === 0 && JSON.stringify(c0.trash) === JSON.stringify(['列表'])
        && /manual-only/.test(c0.token || '') && cssRuleA
        && warmA.man === true && warmA.aut === false
        && c1.cls.manual && !c1.cls.auto && c1.mode === 'manual'
        && JSON.stringify(c1.deck) === JSON.stringify(['抽1', '抽5', '洗', '看顶'])
        && JSON.stringify(c1.trash) === JSON.stringify(['回手', '回顶', '列表'])
        && c2.cls.auto && !c2.cls.manual && c2.deck.length === 0,
        'P1 用 hideManualEntries() 单一真相源：根容器类只给 CSS 兜底，DOM 层仍按据此条件渲染；'
        + '手动态必须是完整旧桌面（裁决 2-D），auto 态一个手动入口都不许留');
    }

    // 冻结轮询：以下用注入状态验 UI 逻辑，避免 poll 覆盖
    wA.eval('clearInterval(polling)');
    await sleep(80);
    wA.eval(`S.mode = 'auto'; S.chain = null; S.selection = null; S.battle = null;
      S.turn = { no: 1, tp: '1', phase: 'main', drawn: true, pending: null, mainPri: '1', mainPass: { '1': false, '2': false } };`);

    /* AM-U02 fieldCardMenu 自动模式收敛 */
    {
      wA.eval(`S.zones['1'].field = [{ i: 9501, c: 'CH-2308D', f: true, r: 0, slot: 'G', layer: 'char' }]; renderTable();`);
      await wA.eval(`fetchAbilities(['CH-2308D'])`);
      await sleep(300);
      wA.eval(`fieldCardMenu('1', S.zones['1'].field[0]);`);
      await sleep(300);
      const m2 = wA.eval(`(function(){
        var items = Array.from(document.querySelectorAll('#modalBox .mitem')).map(function(b){ return b.textContent.trim(); });
        var groups = Array.from(document.querySelectorAll('#modalBox .menu-group')).map(function(e){ var s=e.querySelector('summary'); return s ? s.textContent.trim() : ''; });
        return { items: items, groups: groups, open: !document.getElementById('modal').hidden };
      })()`);
      wA.eval('closeModal()');
      const forbidden2 = m2.items.filter(t => /移动到其他区域|属性与状态微调|支付 \[T\]|标记「ダウン」|解除「ダウン」|兑现ダウン/.test(t));
      const hasAb2 = m2.items.some(t => /基本能力：ステップ/.test(t));
      const hasAtk2 = m2.items.some(t => /攻击（宣言）/.test(t));
      const badGrp2 = m2.groups.filter(t => /移动到其他区域|属性与状态微调/.test(t));
      chk('AM-U02', 'P1 fieldCardMenu 在 auto 模式收敛：不出现「移动到其他区域…」「属性与状态微调…」「支付 [T]」「标记/解除/兑现ダウン」；保留「能力使用…（基本能力）」与「⚔ 攻击（宣言）」',
        '菜单打开；无任何 移动/微调/支付[T]/ダウン 项；有「基本能力：ステップ」与「攻击（宣言）」；无 moves/fine 分组',
        `open=${m2.open} items=${JSON.stringify(m2.items)} groups=${JSON.stringify(m2.groups)} forbidden=${JSON.stringify(forbidden2)}`,
        m2.open && forbidden2.length === 0 && badGrp2.length === 0 && hasAb2 && hasAtk2,
        'auto 下 moves/fine 整组不挂载（双保险 .manual-only）；quick 区只保留服务端 auto 允许的主动动作');
    }

    /* AM-U03 turnPass 非 end 阶段置灰 */
    {
      // rules.js 的 onState 走 requestAnimationFrame 合并刷新 → 每次状态变更后必须等一拍再读 DOM
      wA.eval(`S.mode = 'auto'; S.turn = { no: 1, tp: '1', phase: 'main', drawn: true, pending: null, mainPri: '1', mainPass: { '1': false, '2': false } }; renderTable();`);
      await sleep(220);
      const m3main = wA.eval(`(function(){ var b = document.getElementById('btnTurnPass'); return { dis: b ? b.disabled : null, tip: b ? b.title : '', warm: !!document.getElementById('btnWarmup') }; })()`);
      wA.eval(`S.turn.phase = 'end'; renderTable();`);
      await sleep(220);
      const m3end = wA.eval(`(function(){ var b = document.getElementById('btnTurnPass'); return { dis: b ? b.disabled : null, tip: b ? b.title : '' }; })()`);
      wA.eval(`S.mode = 'manual'; S.turn.phase = 'main'; renderTable();`);
      await sleep(220);
      const m3man = wA.eval(`(function(){ var b = document.getElementById('btnTurnPass'); return { dis: b ? b.disabled : null }; })()`);
      wA.eval(`S.mode = 'auto'; S.turn.phase = 'main'; renderTable();`);
      await sleep(180);
      const m3 = { main: m3main, end: m3end, man: m3man };
      chk('AM-U03', 'P1 #btnTurnPass 在 auto 模式非 end 阶段置灰（title 写明「自动模式下需先推进至结束阶段再交棒」），进入 end 后可点；manual 主阶段不置灰',
        'auto+main：disabled=true 且 title 含「自动模式下需先推进至结束阶段」与「主要」；auto+end：disabled=false；manual+main：disabled=false；auto 下 #btnWarmup 不在',
        `main=${JSON.stringify(m3.main)} end=${JSON.stringify(m3.end)} manual=${JSON.stringify(m3.man)}`,
        m3.main.dis === true && /自动模式下需先推进至结束阶段/.test(m3.main.tip) && /主要/.test(m3.main.tip) && m3.main.warm === false
        && m3.end.dis === false && !/自动模式下需先推进至结束阶段/.test(m3.end.tip)
        && m3.man.dis === false,
        '与后端 auto 模式 turnPass 必须处于 end 阶段对齐：提前置灰避免点了必被拒；manual 保持旧行为');
    }

    /* AM-U04 起拖四类手牌视觉高亮 */
    {
      const m4 = wA.eval(`(function(){
        S.mode = 'auto';
        S.zones['1'].field = [
          { i: 9511, c: 'CH-0009', f: true, r: 0, slot: 'G', layer: 'char' },
          { i: 9512, c: 'CH-4630', f: true, r: 0, slot: 'H', layer: 'char' },
          { i: 9513, c: 'IT-0191', f: true, r: 0, slot: 'H', layer: 'item', host: 9512 }
        ];
        renderTable();
        function probe(cid) {
          var im = document.querySelector('#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cid="' + cid + '"]');
          if (!im) return { ok: false };
          function snap() {
            return {
              legal: Array.from(document.querySelectorAll('#table .slot-cell.slot-legal')).map(function(e){ return e.dataset.seat + '|' + e.dataset.slot; }).sort(),
              item: Array.from(document.querySelectorAll('#table .slot-cell.slot-item-legal')).map(function(e){ return e.dataset.seat + '|' + e.dataset.slot; }).sort(),
              move: document.querySelectorAll('#table .slot-cell.slot-move-legal').length,
              decl: Array.from(document.querySelectorAll('#table .decl-zone.decl-legal')).map(function(e){ return e.dataset.seat; })
            };
          }
          im.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 700 }));
          var on = snap();
          im.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 700 }));
          var off = snap();
          return { ok: true, on: on, off: off };
        }
        return { ch: probe('CH-1649'), ev: probe('EV-0001'), it: probe('IT-0191'), ar: probe('AR-0056') };
      })()`);
      const eq4 = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const okOff = x => x && x.on && x.off && x.off.legal.length === 0 && x.off.item.length === 0 && x.off.decl.length === 0 && x.off.move === 0;
      chk('AM-U04', 'P2 起拖四类手牌视觉高亮（auto）：CH→己方空位 .slot-legal；EV→仅己方 .decl-legal；IT→仅未装备角色的 .slot-item-legal；AR→己方无领域卡的 .slot-legal；松手全清',
        'CH-1649（角色）：legal=[1|I,1|J,1|K,1|L]（G/H 已占）；EV-0001：decl=[1] 且无 slot-legal；'
        + 'IT-0191：item=[1|G]（H 已装备道具）且无 slot-legal；AR-0056：legal=己方 6 格；四类 move 高亮恒 0，松手后全部归零',
        `ch=${JSON.stringify(m4.ch && m4.ch.on)} ev=${JSON.stringify(m4.ev && m4.ev.on)} it=${JSON.stringify(m4.it && m4.it.on)} ar=${JSON.stringify(m4.ar && m4.ar.on)}；off=${JSON.stringify([m4.ch && m4.ch.off, m4.ev && m4.ev.off, m4.it && m4.it.off, m4.ar && m4.ar.off])}`,
        m4.ch.ok && eq4(m4.ch.on.legal, ['1|I', '1|J', '1|K', '1|L']) && m4.ch.on.item.length === 0 && m4.ch.on.decl.length === 0
        && m4.ev.ok && eq4(m4.ev.on.decl, ['1']) && m4.ev.on.legal.length === 0 && m4.ev.on.item.length === 0
        && m4.it.ok && eq4(m4.it.on.item, ['1|G']) && m4.it.on.legal.length === 0 && m4.it.on.decl.length === 0
        && m4.ar.ok && eq4(m4.ar.on.legal, ['1|G', '1|H', '1|I', '1|J', '1|K', '1|L']) && m4.ar.on.decl.length === 0
        && okOff(m4.ch) && okOff(m4.ev) && okOff(m4.it) && okOff(m4.ar),
        '高亮只做「可能合法」的视觉引导，不代替服务端裁决；手动模式沿用 T-064 原逻辑（见 EX-03 仍绿）');
    }

    /* AM-U05 非法区域拖拽零发包拦截 + toast + 回弹 */
    {
      const probes5 = [];
      const run5 = async (kind, sel, xy, re) => {
        sentA.length = 0;
        const el = wA.document.querySelector(sel);
        if (!el) { probes5.push({ kind, missing: true }); return; }
        const before = { l: el.style.left, t: el.style.top };
        await dragCardTo(wA, el, xy[0], xy[1]);
        const toastTxt = ((wA.document.getElementById('lyceeToast') || {}).textContent || '');
        const moves = sentA.filter(o => o && o.op === 'move').length;
        const anyOp = sentA.length;
        let reverted = false;
        if (kind === 'hand') {
          const el2 = wA.document.querySelector(sel);
          reverted = !!el2 && el2.style.left === before.l && el2.style.top === before.t;
        } else {
          const el2 = wA.document.querySelector(sel);
          reverted = !!el2 && el2.isConnected;
        }
        probes5.push({ kind, moves, anyOp, toast: toastTxt, reOk: re.test(toastTxt), reverted });
      };
      await run5('hand', '#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cid="CH-1649"]', zoneCenter(wA, '1', 'trash'), /禁止手动拖入墓地/);
      await run5('hand', '#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cid="CH-1649"]', slotCenter(wA, '2', 'G'), /不能将手牌直接拖到对手场地/);
      await run5('field', '#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="9511"]', zoneCenter(wA, '1', 'deck'), /禁止手动放回卡组/);
      await run5('field', '#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="9511"]', zoneCenter(wA, '1', 'exile'), /禁止手动移出游戏/);
      const keepSlot5 = wA.eval(`(function(){ var c = (S.zones['1'].field||[]).filter(function(x){return x && x.i===9511;})[0]; return c ? c.slot : null; })()`);
      chk('AM-U05', 'P2 非法区域拖拽零发包拦截（auto）：手牌→墓地 / 手牌→对手场地 / 场上角色→卡组 / 场上角色→除外 均不发 move、弹对应中文 toast、卡牌回弹原位',
        '四发均 anyOp=0 且 moves=0；toast 分别命中 墓地/对手场地/卡组/移出游戏；手牌 inline left/top 复原、场上卡仍在 G 且 DOM 存在',
        `probes=${JSON.stringify(probes5)}；9511仍在格=${keepSlot5}`,
        probes5.length === 4 && probes5.every(p => !p.missing && p.anyOp === 0 && p.moves === 0 && p.reOk && p.reverted)
        && keepSlot5 === 'G',
        '彻底切断「点了没反应但服务端 200」的假成功；renderTable() 重建 DOM 即等价于松手回弹');
    }

    /* AM-U08 无移动能力 / 已行动 / 战斗中角色拖拽拦截 */
    {
      const run8 = async (label8, card8, battle8) => {
        wA.eval(`S.mode='auto'; S.chain=null; S.selection=null; S.battle=${battle8 ? JSON.stringify(battle8) : 'null'};
          S.turn={no:1,tp:'1',phase:'main',drawn:true,pending:null,mainPri:'1',mainPass:{'1':false,'2':false}};
          S.zones['1'].field=[${JSON.stringify(card8)}]; renderTable();`);
        sentA.length = 0;
        const el = wA.document.querySelector(`#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="${card8.i}"]`);
        const j8 = slotCenter(wA, '1', 'J');
        const hl = el ? await dragWithProbe(wA, el, j8[0], j8[1], 260) : null;
        const toastTxt = ((wA.document.getElementById('lyceeToast') || {}).textContent || '');
        const ops = sentA.filter(o => o && (o.op === 'ability' || o.op === 'selectTarget' || o.op === 'move')).map(o => o.op);
        const still = wA.eval(`(function(){ var c=(S.zones['1'].field||[]).filter(function(x){return x && x.i===${card8.i};})[0]; return c ? c.slot : null; })()`);
        return { label: label8, hl: hl || [], toast: toastTxt, ops: ops, still: still, found: !!el };
      };
      const r8a = await run8('无步移能力', { i: 9601, c: 'CH-0009', f: true, r: 0, slot: 'G', layer: 'char' }, null);
      const r8b = await run8('已行动', { i: 9602, c: 'CH-2308D', f: true, r: 1, slot: 'G', layer: 'char' }, null);
      const r8c = await run8('战斗中', { i: 9603, c: 'CH-2308D', f: true, r: 0, slot: 'G', layer: 'char' },
        { a: 9603, d: 0, seat: '1', ph: 'battle', pri: '1' });
      const ok8 = r => r.found && r.hl.length === 0 && r.ops.length === 0 && /无法移动到此格位/.test(r.toast) && r.still === 'G';
      wA.eval(`S.battle = null; renderTable();`);
      chk('AM-U08', 'P2 无移动能力 / 已行动 / 战斗中 角色拖拽拦截：起拖无 .slot-move-legal；松手零发包（无 ability/selectTarget/move）、toast 说明原因、卡牌留在原格',
        'CH-0009（无步移）、CH-2308D(r=1 已行动)、CH-2308D(战中 S.battle 非空) 三例：hl=[]、ops=[]、toast 含「无法移动到此格位」、slot 仍为 G',
        JSON.stringify([r8a, r8b, r8c]),
        ok8(r8a) && ok8(r8b) && ok8(r8c),
        'fieldMoveAbilityMap 与服务端同判据：主阶段 / 非战斗 / 未行动 / 无 noMove / 持有对应步移能力，缺一不可');
    }

    /* AM-U09 ~ AM-U14 · P3 前端收尾（2027-01-02）：双击分化 / 视角切换 / 修正徽标 / 拖拽高亮保活 / tapped 禁拖 / 口径统一
       前五条走房间 A 本地注入态（不依赖服务端模式），AM-U10 认输必须走真实服务端（会结束房间 A，故放最后）。 */
    /* AM-U09 场上卡牌双击分化 */
    {
      const dblCard = async (label, card, mode) => {
        wA.eval(`(function(){
          S.mode=${JSON.stringify(mode)}; S.chain=null; S.selection=null; S.battle=null;
          S.turn={no:1,tp:'1',phase:'main',drawn:true,pending:null,mainPri:'1',mainPass:{'1':false,'2':false}};
          S.zones['1'].field=[${JSON.stringify(card)}]; renderTable();
        })()`);
        await sleep(140);
        const im = wA.document.querySelector(`#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="${card.i}"]`);
        sentA.length = 0;
        if (im) im.dispatchEvent(new wA.MouseEvent('dblclick', { bubbles: true, cancelable: true, view: wA }));
        await sleep(280);
        const r = {
          label, found: !!im,
          sent: sentA.map(o => o && o.op),
          payIds: (sentA.find(o => o && o.op === 'pay') || {}).ids || null,
          wakIds: (sentA.find(o => o && o.op === 'wakeup') || {}).ids || null,
          modalOpen: !wA.document.getElementById('modal').hidden,
          menuItems: Array.from(wA.document.querySelectorAll('#modalBox .mitem')).map(b => b.textContent.trim()),
          toast: ((wA.document.getElementById('lyceeToast') || {}).textContent || ''),
        };
        wA.eval('closeModal()');
        await sleep(40);
        return r;
      };
      const m9pay = await dblCard('manual未行动角色', { i: 9401, c: 'CH-2308D', f: true, r: 0, slot: 'G', layer: 'char' }, 'manual');
      const m9wak = await dblCard('manual已行动角色', { i: 9402, c: 'CH-2308D', f: true, r: 1, slot: 'G', layer: 'char' }, 'manual');
      const m9jt = await dblCard('manual刚登场', { i: 9403, c: 'CH-2308D', f: true, r: 0, jt: true, slot: 'G', layer: 'char' }, 'manual');
      const m9rot = await dblCard('manual非角色', { i: 9404, c: 'IT-0191', f: true, r: 0, slot: 'G', layer: 'item' }, 'manual');
      const m9auto = await dblCard('auto角色', { i: 9405, c: 'CH-2308D', f: true, r: 0, slot: 'G', layer: 'char' }, 'auto');
      const manualOk9 = m9pay.found && JSON.stringify(m9pay.sent) === JSON.stringify(['pay']) && JSON.stringify(m9pay.payIds) === JSON.stringify([9401]) && !m9pay.modalOpen
        && m9wak.found && JSON.stringify(m9wak.sent) === JSON.stringify(['wakeup']) && JSON.stringify(m9wak.wakIds) === JSON.stringify([9402]) && !m9wak.modalOpen
        && m9jt.found && m9jt.sent.length === 0 && !m9jt.modalOpen && /刚登场/.test(m9jt.toast)
        && m9rot.found && JSON.stringify(m9rot.sent) === JSON.stringify(['rotate']) && !m9rot.modalOpen;
      const autoOk9 = m9auto.found && m9auto.modalOpen && m9auto.menuItems.length > 0
        && !m9auto.sent.some(op => ['pay', 'wakeup', 'rotate'].includes(op));
      chk('AM-U09', '场上卡牌双击分化：manual 下双击未行动角色发 pay、已行动角色发 wakeup、刚登场仅 toast、非角色发 rotate；auto 下双击不发 pay/wakeup/rotate，改为弹出 fieldCardMenu 精简菜单',
        'manual：r=0 角色 → 仅 pay{ids:[9401]}；r=1 → 仅 wakeup{ids:[9402]}；jt → 零 op + toast 含「刚登场」；道具 → 仅 rotate。'
        + 'auto：无 pay/wakeup/rotate，modal 打开且 #modalBox .mitem 非空',
        JSON.stringify([m9pay, m9wak, m9jt, m9rot, m9auto]),
        manualOk9 && autoOk9,
        'auto 模式禁止直接改横竖置（autoModeOpDeny 也会拒 pay/wakeup/rotate）→ 改为打开合法操作菜单，与右键 fieldCardMenu 同源');
    }

    /* AM-U11 本地视角切换（只读） */
    {
      wA.eval(`(function(){
        S.mode='auto'; S.chain=null; S.selection=null; S.battle=null;
        S.turn={no:1,tp:'1',phase:'main',drawn:true,pending:null,mainPri:'1',mainPass:{'1':false,'2':false}};
        S.zones['1'].field=[{ i: 9411, c: 'CH-0009', f: true, r: 0, slot: 'G', layer: 'char' }];
        S.zones['2'].field=[{ i: 9412, c: 'CH-0009', f: true, r: 0, slot: 'H', layer: 'char' }];
        S.zones['1'].hand=[{ i: 9413, c: 'CH-1649' }];
        S.zones['2'].hand=[{ i: 9414, c: 'CH-1649' }];
        renderTable();
      })()`);
      await sleep(180);
      const snapV = () => wA.eval(`(function(){
        function vs(seat){ var z=document.querySelector('#table .zone[data-zone="hand"][data-seat="'+seat+'"]'); return z ? z.dataset.vslot : null; }
        var btn=document.getElementById('btnFlipView');
        return { s1: vs('1'), s2: vs('2'),
          flip: (typeof viewFlipped !== 'undefined') ? viewFlipped : null,
          btn: btn ? btn.textContent.trim() : '' };
      })()`);
      sentA.length = 0;
      const v0 = snapV();
      click(wA, '#btnFlipView'); await sleep(240);
      const v1 = snapV();
      const wire1 = sentA.map(o => o && o.op);
      click(wA, '#btnFlipView'); await sleep(240);
      const v2 = snapV();
      const wire2 = sentA.map(o => o && o.op);
      chk('AM-U11', '本地视角切换（只读）：点 #btnFlipView 不发任何网络 op，#tableScreen 内 1P/2P 的 data-vslot 互换、按钮文案变「还原视角」；再点恢复原视角',
        '初始：seat1 vslot=1 / seat2 vslot=2、按钮「切换视角」；一次点击：零 op、seat1 vslot=2 / seat2 vslot=1、flip=true、按钮「还原视角」；'
        + '二次点击：零 op、复原为 1/2、flip=false、按钮「切换视角」',
        `v0=${JSON.stringify(v0)} v1=${JSON.stringify(v1)} wire1=${JSON.stringify(wire1)} v2=${JSON.stringify(v2)} wire2=${JSON.stringify(wire2)}`,
        v0.s1 === '1' && v0.s2 === '2' && v0.flip === false && v0.btn === '切换视角'
        && v1.s1 === '2' && v1.s2 === '1' && v1.flip === true && v1.btn === '还原视角' && wire1.length === 0
        && v2.s1 === '1' && v2.s2 === '2' && v2.flip === false && v2.btn === '切换视角' && wire2.length === 0,
        'viewFlipped 只改 slotOf() 的屏幕映射（建筑几何/旋转/拖拽命中全走 slotOf），真实 seat 与 op 报文不变');
    }

    /* AM-U12 手动 / 裁判修正模式徽标 */
    {
      const badgeAt = (mode, lsVal) => wA.eval(`(function(){
        ${lsVal === null ? "localStorage.removeItem('lycee_auto_resolve');" : "localStorage.setItem('lycee_auto_resolve'," + JSON.stringify(lsVal) + ");"}
        S.mode=${JSON.stringify(mode)}; renderTable();
        var mb=document.getElementById('manualModeBadge');
        return { exists: !!mb, hidden: mb ? mb.hidden : null, text: mb ? mb.textContent.trim() : '',
          cls: mb ? mb.className : '', hme: hideManualEntries(), auto: autoResolveOn() };
      })()`);
      const b12auto = badgeAt('auto', null);
      const b12man = badgeAt('manual', null);
      const b12off = badgeAt('auto', 'false');
      wA.eval(`localStorage.removeItem('lycee_auto_resolve'); S.mode='auto'; renderTable();`);
      const css12 = /\.manual-mode-badge\s*\{[^}]*border-radius\s*:\s*999px/.test(STYLE) && /\.manual-mode-badge\[hidden\]\s*\{[^}]*display\s*:\s*none/.test(STYLE);
      chk('AM-U12', '手动 / 裁判修正模式徽标：#manualModeBadge 在 auto 全开时 hidden=true；切 manual（或本地开关关闭）后 hidden=false 且文案「手动 / 裁判修正中」；CSS 为琥珀胶囊',
        'auto+本地开：hidden=true；manual：hidden=false + text=手动 / 裁判修正中 + class 含 manual-mode-badge；auto+本地关：hidden=false；'
        + 'style.css 含 .manual-mode-badge{border-radius:999px…} 与 [hidden]{display:none}',
        `auto=${JSON.stringify(b12auto)} manual=${JSON.stringify(b12man)} off=${JSON.stringify(b12off)} css=${css12}`,
        b12auto.exists && b12auto.hidden === true && b12auto.hme === true
        && b12man.hidden === false && b12man.text === '手动 / 裁判修正中' && /manual-mode-badge/.test(b12man.cls)
        && b12off.hidden === false && b12off.hme === false && css12,
        '与 syncTableModeClass() / hideManualEntries() 同源：两把锁任一不满足（房间 manual 或本地开关关）即显示，提醒玩家此时沙盒全开');
    }

    /* AM-U13 拖拽中 renderTable() 高亮保活 */
    {
      wA.eval(`(function(){
        drag=null;
        S.mode='auto'; S.chain=null; S.selection=null; S.battle=null;
        S.turn={no:1,tp:'1',phase:'main',drawn:true,pending:null,mainPri:'1',mainPass:{'1':false,'2':false}};
        S.zones['1'].field=[
          { i: 9511, c: 'CH-0009', f: true, r: 0, slot: 'G', layer: 'char' },
          { i: 9512, c: 'CH-4630', f: true, r: 0, slot: 'H', layer: 'char' }
        ];
        S.zones['1'].hand=[{ i: 9520, c: 'CH-1649' }];
        renderTable();
      })()`);
      await sleep(180);
      const p13 = wA.eval(`(function(){
        var im=document.querySelector('#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cid="CH-1649"]');
        if(!im) return { ok:false };
        im.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,cancelable:true,button:0,clientX:60,clientY:700}));
        function legal(){ return Array.from(document.querySelectorAll('#table .slot-cell.slot-legal')).map(function(e){return e.dataset.seat+'|'+e.dataset.slot;}).sort(); }
        var on1=legal(), hadDrag=!!drag;
        renderTable();
        var on2=legal(), stillDrag=!!drag;
        drag=null; paintLegalDropTargets(null);
        return { ok:true, on1:on1, on2:on2, hadDrag:hadDrag, stillDrag:stillDrag, off: legal().length };
      })()`);
      const eq13 = JSON.stringify(p13.on1);
      chk('AM-U13', '拖拽中 renderTable() 高亮保活：起拖手牌角色点亮 .slot-legal 后直接调用 renderTable()，合法空位仍保持 .slot-legal（不被 700ms 轮询重绘冲掉）',
        '起拖前已是合法空位 G/H 被占 → on1=[1|I,1|J,1|K,1|L]；renderTable() 后 on2 与 on1 相同且非空；松手清理后归零',
        JSON.stringify(p13),
        p13.ok && p13.hadDrag && p13.stillDrag && p13.on1.length === 4 && eq13 === JSON.stringify(p13.on2) && eq13 === JSON.stringify(['1|I', '1|J', '1|K', '1|L']) && p13.off === 0,
        'renderTable() 末尾补 paintLegalDropTargets(drag 卡, drag.src)：拖拽状态与高亮生命周期解耦于 DOM 是否重建');
    }

    /* AM-U14 tapped 顶张 auto 禁拖 & emptySlotMenu 口径统一 */
    {
      const t14 = wA.eval(`(function(){
        function probe(mode){
          S.mode=mode; S.chain=null; S.selection=null; S.battle=null;
          S.turn={no:1,tp:'1',phase:'main',drawn:true,pending:null,mainPri:'1',mainPass:{'1':false,'2':false}};
          S.zones['1'].tapped=[{ i: 9701, c: 'CH-1649', f: true }];
          renderTable();
          var im=document.querySelector('#table .zone[data-zone="tapped"][data-seat="1"] .cardimg');
          return { has: !!im, pd: im ? typeof im.onpointerdown : null };
        }
        var a=probe('auto'); var m=probe('manual');
        S.mode='auto'; S.zones['1'].tapped=[]; renderTable();
        return { auto:a, manual:m };
      })()`);
      // 下半：manual 房 + 本地开关开 → 空格菜单选牌仍走 move（不是 declare）
      wA.eval(`(function(){
        localStorage.setItem('lycee_auto_resolve','true');
        S.mode='manual'; S.chain=null; S.selection=null; S.battle=null;
        S.turn={no:1,tp:'1',phase:'main',drawn:true,pending:null,mainPri:'1',mainPass:{'1':false,'2':false}};
        S.zones['1'].field=[]; S.zones['1'].hand=[{ i: 9710, c: 'CH-1649' }];
        renderTable();
        emptySlotMenu('1','G');
      })()`);
      await sleep(200);
      sentA.length = 0;
      const pk14 = wA.document.querySelector('#modalBox .peekcard');
      if (pk14) pk14.dispatchEvent(new wA.MouseEvent('click', { bubbles: true, cancelable: true, view: wA }));
      await sleep(340);
      const wire14 = sentA.map(o => o && o.op);
      const mv14 = sentA.find(o => o && o.op === 'move') || null;
      const modalClosed14 = wA.document.getElementById('modal').hidden;
      wA.eval(`localStorage.removeItem('lycee_auto_resolve'); closeModal(); S.mode='auto';`);
      chk('AM-U14', 'tapped 顶张 auto 下禁拖 & emptySlotMenu 口径统一：auto 时横置区顶张 .cardimg 无 onpointerdown 拖拽绑定（manual 有）；manual 房 + 本地开关开时，空格菜单选牌发 move 不发 declare',
        'auto：横置区 .cardimg 存在且 typeof onpointerdown !== "function"；manual：typeof onpointerdown === "function"；'
        + '空格菜单点手牌角色：wire 仅 move{ids:[9710],zone:"field",slot:"G"}，无 declare，弹窗已关',
        `tapped=${JSON.stringify(t14)} wire=${JSON.stringify(wire14)} move=${JSON.stringify(mv14)} modalClosed=${modalClosed14} pk=${!!pk14}`,
        t14.auto.has && t14.auto.pd !== 'function' && t14.manual.has && t14.manual.pd === 'function'
        && !!pk14 && wire14.length === 1 && wire14[0] === 'move'
        && Number(mv14.ids && mv14.ids[0]) === 9710 && mv14.zone === 'field' && mv14.slot === 'G' && modalClosed14 === true,
        'auto 下 tapped 不可拖（避免给假信号）；hideManualEntries() 两把锁同源，杜绝「本地开、房间 manual」时菜单把上场手势误走 declare');
    }

    /* AM-U10 认输交互与胜负横幅（真实服务端：放最后，会使房间 A 结束） */
    {
      wA.eval(`(function(){
        S.mode='auto'; S.chain=null; S.selection=null; S.battle=null;
        S.turn={no:1,tp:'1',phase:'main',drawn:true,pending:null,mainPri:'1',mainPass:{'1':false,'2':false}};
        renderTable();
      })()`);
      await sleep(160);
      sentA.length = 0;
      click(wA, '#btnSurrender'); await sleep(160);
      const m10open = {
        modalOpen: !wA.document.getElementById('modal').hidden,
        hasYes: !!wA.document.getElementById('btnSurrenderYes'),
        hasNo: !!wA.document.getElementById('btnSurrenderNo'),
        text: (wA.document.getElementById('modalBox') || {}).textContent || '',
      };
      click(wA, '#btnSurrenderNo'); await sleep(160);
      const afterNo = { modalClosed: wA.document.getElementById('modal').hidden, wire: sentA.map(o => o && o.op) };
      click(wA, '#btnSurrender'); await sleep(160);
      click(wA, '#btnSurrenderYes'); await sleep(700);
      const wire10 = sentA.map(o => o && o.op);
      const stA = await amState(rmA.room, rmA.token);
      const banner10 = (wA.document.getElementById('overBanner') || {}).textContent || '';
      const dlg10 = cA.errors.length ? cA.errors.slice(0, 3).join(' | ') : '';
      // 结束后再点认输：toast 提示且不再发包
      sentA.length = 0;
      click(wA, '#btnSurrender'); await sleep(200);
      const again10 = { wire: sentA.map(o => o && o.op), toast: ((wA.document.getElementById('lyceeToast') || {}).textContent || ''),
        modalOpen: !wA.document.getElementById('modal').hidden };
      const lastLog = ((stA.log || []).slice(-1)[0] || {}).m || '';
      chk('AM-U10', '认输交互与胜负横幅：#btnSurrender 弹二次确认框（取消不发包）；确认后发出 {op:"surrender"}，服务端 over={loser:"1",reason:"surrender"}，页面显示认输胜负提示；已结束后再点仅 toast 不再发包',
        '首次点击：弹窗含 #btnSurrenderYes/#btnSurrenderNo 与「确认认输」；点取消：弹窗关、零 op；再点确认：wire 仅 ["surrender"]；'
        + '服务端 over.loser="1"、reason="surrender"，日志含「认输」「P2 获胜」；#overBanner 含「认输」；无 JS 报错；再点 #btnSurrender：零 op + toast 含「对局已经结束」且不弹窗',
        JSON.stringify({ m10open, afterNo, wire10, over: stA.over, lastLog, banner10, again10, err: dlg10 }),
        m10open.modalOpen && m10open.hasYes && m10open.hasNo && /确认认输/.test(m10open.text)
        && afterNo.modalClosed === true && afterNo.wire.length === 0
        && JSON.stringify(wire10) === JSON.stringify(['surrender'])
        && !!stA.over && stA.over.loser === '1' && stA.over.reason === 'surrender'
        && /认输/.test(lastLog) && /P2 获胜/.test(lastLog) && /认输/.test(banner10)
        && again10.wire.length === 0 && /对局已经结束/.test(again10.toast) && again10.modalOpen === false && !dlg10,
        '认输只写服务端 over（与 deck-empty 同源）+ 日志；前端横幅按 reason==="surrender" 分支出认输文案，重新开局由 restart 清 over');
    }

    cA.dom.window.close();

    /* ── 房间 B：真实服务端闭环（AM-U07 位移桥接 + AM-U06 道具直拖装备宣言）── */
    const rmB = await apiPost('create', { player: 'AMB1', name: 'QA-AM-B', pass: '' });
    roomsCreated[rmB.room] = true;
    const jB2 = await apiPost('join', { player: 'AMB2', room: rmB.room, pass: '' });
    const tB1 = rmB.token, tB2 = jB2.token;
    const DECK_AMB = ['CH-0009', 'CH-2308D', 'CH-2308D', 'IT-0191', 'CH-1649', 'CH-1548F', 'CH-4630', 'EV-0001'];
    await amOp(rmB.room, tB1, [{ op: 'init', open: 0, cards: DECK_AMB, noshuffle: 1 }]);
    await amOp(rmB.room, tB2, [{ op: 'init', open: 0, cards: DECK_AMB, noshuffle: 1 }]);
    await amOp(rmB.room, tB1, [{ op: 'draw', n: 4 }]);
    await amOp(rmB.room, tB2, [{ op: 'draw', n: 1 }]);
    await amOp(rmB.room, tB1, [{ op: 'janken', choice: 1 }]);
    await amOp(rmB.room, tB2, [{ op: 'janken', choice: 2 }]);   // P1 胜 = TP
    const sB0 = await amState(rmB.room, tB1);
    if (sB0.turn && sB0.turn.phase === 'start') await amOp(rmB.room, tB1, [{ op: 'phaseNext' }]);
    const sB1 = await amState(rmB.room, tB1);
    const hB = sB1.zones['1'].hand || [];
    const id0009B = (hB.find(c => c.c === 'CH-0009') || {}).i;
    const id2308B = (hB.find(c => c.c === 'CH-2308D') || {}).i;
    const idItemB = (hB.find(c => c.c === 'IT-0191') || {}).i;
    // manual 下摆好角色（auto 下手牌上场必须走宣言，测试准备直接 move 会被正当拒绝）
    await amOp(rmB.room, tB1, [
      { op: 'move', ids: [id0009B], zone: 'field', slot: 'G', testNoTurnLimit: 1 },
      { op: 'move', ids: [id2308B], zone: 'field', slot: 'H', testNoTurnLimit: 1 },
    ]);
    await amOp(rmB.room, tB1, [{ op: 'setMode', mode: 'auto' }]);
    await sleep(120);
    const sB2 = await amState(rmB.room, tB1);
    const cB = await boot({});
    const wB = cB.w, sentB = tapOps(wB);
    stubTableRect(wB);
    wB.eval(`me={seat:'1',token:${JSON.stringify(tB1)},room:${JSON.stringify(rmB.room)},pass:''}; $('#lobby').hidden=true; $('#tableScreen').hidden=false; startPolling();`);
    await sleep(1200);
    await wB.eval(`fetchAbilities(['CH-2308D'])`);
    await sleep(200);

    /* AM-U07 场上角色拖拽桥接 T-066 位移 */
    {
      sentB.length = 0;
      const hc = wB.document.querySelector(`#table .zone[data-zone="field"][data-seat="1"] .cardimg[data-cardid="${id2308B}"]`);
      const iC = slotCenter(wB, '1', 'I');
      const hl7 = hc ? await dragWithProbe(wB, hc, iC[0], iC[1], 1300) : null;
      const wireAb = sentB.filter(o => o && o.op === 'ability');
      const wireSel = sentB.filter(o => o && o.op === 'selectTarget');
      const wireMv = sentB.filter(o => o && o.op === 'move');
      const st7 = await amState(rmB.room, tB1);
      const card7 = (st7.zones['1'].field || []).find(c => c && c.i === id2308B) || null;
      chk('AM-U07', 'P2 场上角色拖拽桥接 T-066：主阶段带「ステップ」的未行动角色起拖亮相邻空位 .slot-move-legal；落到相邻空位 → 自动发 ability(ステップ) 再 selectTarget(cells:[落点])；角色落位且 r=1、selection 清空',
        '起拖高亮（己方格）=[1|I,1|K]（G 已占 CH-0009）；wire 依次 ability{ids:[id],name:"ステップ"} 与 selectTarget{cells:["I"]}，无 move；'
        + '服务端状态：该卡 slot=I、r=1、selection=null',
        `hl=${JSON.stringify(hl7)} ab=${JSON.stringify(wireAb)} sel=${JSON.stringify(wireSel)} mv=${JSON.stringify(wireMv)}；落位=${JSON.stringify(card7 && { slot: card7.slot, r: card7.r })} selState=${JSON.stringify(st7.selection)}；setup=${JSON.stringify({ mode: sB2.mode, phase: sB2.turn && sB2.turn.phase, preField: (sB2.zones['1'].field || []).map(c => c.c + '@' + c.slot) })}`,
        Array.isArray(hl7) && JSON.stringify(hl7) === JSON.stringify(['1|I', '1|K'])
        && wireAb.length === 1 && wireAb[0].name === 'ステップ' && JSON.stringify(wireAb[0].ids) === JSON.stringify([id2308B])
        && wireSel.length === 1 && JSON.stringify(wireSel[0].cells) === JSON.stringify(['I'])
        && wireMv.length === 0
        && !!card7 && card7.slot === 'I' && Number(card7.r) === 1 && st7.selection === null,
        '不猜落点：单能力覆盖直接按玩家拖拽目标提交 selectTarget；多能力覆盖时弹窗选能力（s.triggerFieldMoveAbility 保留玩家选择）');
    }

    /* AM-U06 手牌道具直拖角色格 → 装备宣言 host */
    {
      sentB.length = 0;
      const stBefore6 = await amState(rmB.room, tB1);
      const charG = (stBefore6.zones['1'].field || []).find(c => c && c.c === 'CH-0009') || null;
      // 等服务端状态同步回窗口（上一段移动已 poll 过；再稳一拍）
      await sleep(350);
      const itEl = wB.document.querySelector(`#table .zone[data-zone="hand"][data-seat="1"] .cardimg[data-cardid="${idItemB}"]`);
      const gC = slotCenter(wB, '1', 'G');
      if (itEl) await dragCardTo(wB, itEl, gC[0], gC[1]);
      await sleep(600);
      const wireDecl = sentB.filter(o => o && o.op === 'declare');
      const wireMv6 = sentB.filter(o => o && o.op === 'move');
      const decl6 = wireDecl[0] || null;
      const pickerOpen = !!wB.document.querySelector('#modalBox .peekcard') || !!wB.document.getElementById('declCostGo');
      chk('AM-U06', 'P2 手牌道具直拖己方场上角色格（auto）：不发 move、不弹选人框，直接以该角色为 host 发起 declare（无费用 → 不弹 chainPickCost）',
        'wire 无 move；有且仅有 1 条 declare 且 ids=[道具实例]、host=角色实例；无 host 选择弹窗 / 无费用弹窗',
        `itEl=${!!itEl} charG=${charG && charG.i} wireDecl=${JSON.stringify(wireDecl)} mv=${JSON.stringify(wireMv6)} picker=${pickerOpen}`,
        !!itEl && !!charG && wireMv6.length === 0 && wireDecl.length === 1
        && Number(decl6.host) === Number(charG.i)
        && JSON.stringify(decl6.ids) === JSON.stringify([idItemB]) && pickerOpen === false,
        '规则 0814：道具目标必须是已登场角色；拖到哪个角色格就预选哪个 host，绝不弹「装到哪个角色」再让玩家多点一次；'
        + '付费道具才会进入 chainPickCost（本卡 IT-0191 cost 为空）');
    }
    cB.dom.window.close();
  }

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
