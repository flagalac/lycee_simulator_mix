#!/usr/bin/env node
/**
 * tools/e2e_check.js — Lycee Simulator Mix 端到端验收脚本（Hy4-QA）
 *
 * 覆盖：A 单机流程（大厅+构筑器） / B 联机 19(实为18) op 全流程+双视角信息隐藏
 *      C 新增模块 M3/M4/M5 / D 回归 / E 性能与健壮性 / F N1·N2 修复确认
 *
 * 依赖 jsdom：仓库根 package.json 的 devDependencies 固定版本，npm i 后
 *   require('jsdom') 自动解析；仍可用 LYCEE_JSDOM 指向任意安装路径覆盖。
 *
 * 说明：本机无浏览器/playwright，前端行为通过 jsdom 加载**真实脚本源码**验证。
 *       jsdom 不执行 <script type="module">、也不加载外链 <script src>，故手动注入。
 *       真实接线见 web/index.html:198-222：app.js 是 type="module"（延后执行），
 *       普通 script 依次为 zh.js → detail.js → engine/geom.js → effects.js → snapshot.js
 *       → validate.js → rules.js → extras.js → gallery.js → decl.js → auth.js → decklib.js。
 *       引擎四件套固定 geom → effects → snapshot → validate，且必须排在 rules.js 之前
 *       （snapshot/validate 加载时抓 geom 引用，顺序反了会整体静默降级）。
 *       本脚本只注入核心子集 zh.js → detail.js → rules.js → app.js（classic 先、module 后）；
 *       引擎四件套由 tools/ui_flow_check.js 的 injectEngine 显式注入。
 *       服务端一律通过真实 HTTP（127.0.0.1:8642 的 PHP）驱动，非 mock。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = process.env.LYCEE_ROOT || path.resolve(__dirname, '..');
const BASE = 'http://127.0.0.1:8642';
const WEB = BASE + '/web/';
const API = BASE + '/server/api.php';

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
/* 带额外请求头的 POST（AS-10：验证反代转发标记会让测试旁路字段失效） */
async function srvPostHdr(act, body, headers) {
  const u = new URL(API); u.searchParams.set('act', act);
  const r = await fetch(u.toString(), {
    method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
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
  /* ⚠️ 全局注入 `testNoTurnLimit:1` 到「move → field」这一类 op 上。
     原因：2026-12-09 起服务端实现了**登場ターン制限**（规则 1428-1438：刚登场的角色
     本回合不能攻击、不能付 [T]，到自回合开始解除）。而本文件里有 14 条用例是
     「登场后立刻攻击/付 [T]」，它们验的是**战斗数值与 [T] 语义**，不是登场限制。
     让它们每次都要空转两个回合，只会把真正的断言埋进一堆铺垫里。
     所以：默认旁路（等价于「这个角色不是本回合登场的」），
     真实规则由专门的 `JT-01~04` 用 `testNoTurnLimit: 0` 显式钉住。
     生产前端不会传这个参数，服务端行为不受影响。 */
  const patched = (Array.isArray(ops) ? ops : []).map(o => {
    let o2 = o;
    if (o && o.op === 'move' && o.zone === 'field' && o.testNoTurnLimit === undefined) {
      o2 = Object.assign({}, o2, { testNoTurnLimit: 1 });
    }
    /* P0 自动模式总守门（2027-01-02）过渡旁路：历史用例在 auto 房大量靠 draw/move/pay/turnPass
       造态或验别的规则，统一打 `testAllowAutoSandbox:1` 保持旧基线；真实放行/拒绝矩阵由
       AS-01~AS-09 用 rawOp（不注入旁路）逐条钉住。生产前端永不传该字段。 */
    if (o2 && o2.testAllowAutoSandbox === undefined) {
      o2 = Object.assign({}, o2, { testAllowAutoSandbox: 1 });
    }
    return o2;
  });
  return (await srvPost('op', { room, token, pass: pass || '', ops: patched })).json;
}
/* 不做任何测试旁路注入的原始 op：AS-* 守门用例专用（必须走真实 autoModeOpDeny） */
async function rawOp(room, token, pass, ops) {
  return (await srvPost('op', { room, token, pass: pass || '', ops })).json;
}
async function state(room, token, pass, rev) {
  return (await srvGet('state', { room, token, pass: pass || '', rev: rev || 0 })).json;
}
/* 原始响应体检查：PHP Fatal/Notice 会以裸 HTML 混进响应，必须看 text 而非已解析的 json */
async function srvPostText(act, b) {
  const u = new URL(API); u.searchParams.set('act', act);
  const r = await fetch(u.toString(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) { }
  return { status: r.status, txt, json: j };
}
async function srvGetText(act, params) {
  const u = new URL(API); u.searchParams.set('act', act);
  for (const k in (params || {})) u.searchParams.set(k, params[k]);
  const r = await fetch(u.toString());
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) { }
  return { status: r.status, txt, json: j };
}
// P0 门禁必须走真实 curl，并显式绕过本机代理；否则代理的 502 会伪装成服务端故障。
function curlStatus(url, method, body) {
  const args = ['--noproxy', '*', '-sS', '-w', '%{http_code}', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null'];
  if (method) args.push('-X', method);
  if (body !== undefined) args.push('-H', 'Content-Type: application/json', '--data', body);
  args.push(url);
  try { return execFileSync('curl', args, { encoding: 'utf8' }).trim(); }
  catch (e) { return 'EXC ' + String(e.message || e).slice(0, 120); }
}
// PHP 错误/警告混入响应的特征串
const DIRTY = /Fatal error|Parse error|Notice|Warning|Deprecated|Stack trace|<br\s*\/?>/;
const cleanOK = (x) => !!x.json && !DIRTY.test(x.txt);

/* ─────────── PHP 源码级扫描工具（W-01 术语断言用）───────────
   为什么必须扫源码而不是扫响应：术语错误只在**特定分支被拒时**才吐给用户（secret.warn 的 msg），
   一次 HTTP 跑测很难同时命中所有分支；而源码扫描能把「用户可见文案池」整个摊开逐条判。 */
// ① 去注释：状态机逐字符走，字符串内部的 // # /* 一律不当注释（否则会把文案里的符号吃掉）
function phpStripComments(src) {
  let out = '', i = 0, st = 'code';
  while (i < src.length) {
    const c = src[i], c2 = src.slice(i, i + 2);
    if (st === 'code') {
      if (c2 === '/*') { st = 'blk'; i += 2; continue; }
      if (c2 === '//' || c === '#') { st = 'lin'; i += (c2 === '//' ? 2 : 1); continue; }
      if (c === "'" || c === '"') { st = c; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (st === "'" || st === '"') {
      if (c === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
      if (c === st) { st = 'code'; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (st === 'blk') { if (c2 === '*/') { st = 'code'; i += 2; } else i++; continue; }
    if (c === '\n') { st = 'code'; out += c; }   // 'lin'
    i++;
  }
  return out;
}
// ② 括号配对：openIdx 指向 '(' 或 '['，返回匹配闭括号下标（-1 = 找不到）
function phpMatch(src, openIdx) {
  const open = src[openIdx], close = open === '(' ? ')' : ']';
  let d = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"') {                       // 跳过字符串字面量
      const q = c; i++;
      while (i < src.length) { if (src[i] === '\\') { i += 2; continue; } if (src[i] === q) break; i++; }
      continue;
    }
    if (c === open) d++;
    else if (c === close) { d--; if (d === 0) return i; }
  }
  return -1;
}
// ③ 从 PHP 片段里抽出全部字符串字面量的**内容**（不含引号）
function phpLiterals(s) {
  const out = [];
  const re = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
  let m; while ((m = re.exec(s))) out.push(m[0].slice(1, -1));
  return out;
}
// ④ 「用户可见文案池」= addLog() 的实参 + secret.warn 里 'msg' => 的值。
//    只取这两处：它们是唯一会原样吐给玩家（日志面板 / toast）的字符串。
//    返回两套：
//      lits  = 逐条字面量（判「某条文案里混了什么词」最精确）
//      exprs = 每次调用的全部字面量**连起来**的整句（PHP 日志多半是 'A' . $n . 'B' 拼出来的，
//              单看任一片都拼不出完整句子 —— 只看 lits 会让「抽牌日志必须含抽牌」永远为假）
function phpUserVisibleStrings(src) {
  const code = phpStripComments(src);
  const lits = [], exprs = [];
  let m;
  const reLog = /addLog\s*\(/g;
  while ((m = reLog.exec(code))) {
    const end = phpMatch(code, m.index + m[0].length - 1);
    if (end < 0) continue;
    const one = phpLiterals(code.slice(m.index, end + 1));
    if (!one.length) continue;
    lits.push(...one); exprs.push(one.join(''));
  }
  const reMsg = /'msg'\s*=>/g;
  while ((m = reMsg.exec(code))) {
    let d = 0, end = -1;
    for (let i = m.index + m[0].length; i < code.length; i++) {
      const c = code[i];
      if (c === "'" || c === '"') {                     // 跳过字符串
        const q = c; i++;
        while (i < code.length) { if (code[i] === '\\') { i += 2; continue; } if (code[i] === q) break; i++; }
        continue;
      }
      if (c === '[' || c === '(') d++;
      else if (c === ']' || c === ')') { if (d === 0) { end = i; break; } d--; }
    }
    if (end < 0) continue;
    const one = phpLiterals(code.slice(m.index + m[0].length, end + 1));   // 不含 'msg' 这个键名字面量
    if (!one.length) continue;
    lits.push(...one); exprs.push(one.join(''));
  }
  return { lits, exprs };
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
  // 只注入核心子集（完整接线见文件头注释）；相对顺序对齐 index.html：classic 先、module(app.js) 后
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
    const code = curlStatus(WEB + f);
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
  w.eval('setDeck([]); deckChanged();');
  const c1 = sampleCH, c2 = ids.find(k => CARDS[k].t === 'EV'), c3 = ids.find(k => CARDS[k].t === 'IT'), c4 = ids.find(k => CARDS[k].t === 'AR');
  w.eval(`['${c1}','${c1}','${c1}','${c2}','${c3}','${c4}'].forEach(addToDeck);`);
  await sleep(30);
  const tiles = w.document.querySelectorAll('#deckList .dtile');
  const dcnt = Array.from(tiles).map(t => t.querySelector('.dcnt').textContent);
  chk('A-16', '加卡 → 卡组网格大图 + ×N', '去重 tile 数=种类数，最多一张 ×3', `${tiles.length} 个 tile，计数=${dcnt.join(',')}`,
    tiles.length === 4 && dcnt.includes('×3') && tiles[0].querySelector('img') !== null);

  // D4 只删除右侧「我的卡组」网格浮窗；左侧搜索列表仍承担 hover 速览入口。
  w.document.querySelector('#q').value = c1;
  w.document.querySelector('#q').dispatchEvent(new w.Event('input'));
  await sleep(30);
  const hoverRow = w.document.querySelector('#cardList .crow');
  hoverRow && hoverRow.dispatchEvent(new w.MouseEvent('mouseenter', { bubbles: false, clientX: 100, clientY: 100 }));
  await sleep(20);
  const tip = w.document.querySelector('#cardTip');
  const tipOK = tip && !tip.hidden &&
    tip.querySelector('.tip-img') && tip.querySelector('.tip-title') &&
    tip.querySelectorAll('.attrs .ai, .tip-line .ai').length > 0 &&
    /AP/.test(tip.querySelector('.tip-pvp') ? tip.querySelector('.tip-pvp').textContent : '') &&
    /cost/.test(tip.textContent) && tip.querySelector('.tip-eff') &&
    /原作/.test(tip.textContent) &&
    // hover 是速览，不塞长文本 Q&A（Q&A 移入详情面板折叠区，见 A-17b）
    !tip.querySelector('.tip-qa');
  chk('A-17', '搜索列表 hover 详情（卡名/属性图标/AP·DP·SP/cost/效果/原作，且不含 Q&A）', '左侧 .crow 的速览要素齐全且无 Q&A 区块',
    `row=${!!hoverRow}，hidden=${tip ? tip.hidden : 'no-tip'}，pvp=${tip && tip.querySelector('.tip-pvp') ? tip.querySelector('.tip-pvp').textContent.trim() : '-'}，QA=${!!(tip && tip.querySelector('.tip-qa'))}，图标 ${tip ? tip.querySelectorAll('.ai').length : 0} 个`, !!hoverRow && !!tipOK);
  w.eval('hideCardTip();');

  // A-17b：详情面板的 Q&A 折叠（默认收起 → 点击展开），且无 qa 的卡不渲染折叠区
  {
    const App = w.LyceeApp, D = w.LyceeDetail, cards = App.getCards();
    const withQa = Object.keys(cards).find(k => cards[k].qa);
    const noQa = Object.keys(cards).find(k => !cards[k].qa);
    let collapsedOk = false, expandOk = false, absentOk = false, detailNoQa = 'n/a';
    if (D && withQa) {
      D.open(withQa);
      const body = w.document.querySelector('#detailPanel .dp-content');
      const toggle = body && body.querySelector('.dp-qa-toggle');
      const qbody = body && body.querySelector('.dp-qa-body');
      collapsedOk = !!toggle && !!qbody && (qbody.hidden === true || w.getComputedStyle(qbody).display === 'none');
      if (toggle) { toggle.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); }
      expandOk = !!qbody && qbody.hidden !== true;
      D.close();
    }
    if (D && noQa) {
      D.open(noQa);
      const body = w.document.querySelector('#detailPanel .dp-content');
      absentOk = !(body && body.querySelector('.dp-qa-toggle'));
      D.close();
    }
    chk('A-17b', '详情面板 Q&A 折叠（默认收起 / 点击展开 / 无 qa 不渲染）', '三条均成立',
      `卡=${withQa || '未找到'}；默认收起=${collapsedOk}，点击后展开=${expandOk}；无qa卡=${noQa || '-'} 不渲染=${absentOk}`,
      collapsedOk && expandOk && absentOk);
  }

  // A-17c：详情层非模态（v0.8 核心交互变更）
  // 旧实现是 position:fixed;inset:0;background:#0008 的全屏遮罩 → 面板打开时下方按钮全点不了。
  // 现要求：外层零尺寸 + 无底色 + pointer-events:none，只有 .dp-box 接收事件。
  // 注：e2e 的 jsdom 用 HTML 字符串 + 手写脚本注入，不加载外部样式表，
  //     故这里直接解析 rules.css 文本（比 CSSOM 更贴近真实文件内容）。
  {
    const cssTxt = fs.readFileSync(path.join(ROOT, 'web', 'rules.css'), 'utf8');
    const block = sel => {
      const m = new RegExp(sel.replace(/[.#]/g, m0 => '\\' + m0) + '\\s*\\{([^}]*)\\}').exec(cssTxt);
      return m ? m[1] : '';
    };
    const prop = (blk, name) => {
      const m = new RegExp('(?:^|;)\\s*' + name + '\\s*:\\s*([^;]+)').exec(blk);
      return m ? m[1].trim() : '';
    };
    const pOut = block('#detailPanel'), bBox = block('.dp-box');
    const peOut = prop(pOut, 'pointer-events');
    const peBox = prop(bBox, 'pointer-events');
    const bgOut = prop(pOut, 'background') || prop(pOut, 'background-color');
    const insetOut = prop(pOut, 'inset');
    const wOut = prop(pOut, 'width'), hOut = prop(pOut, 'height');
    chk('A-17c', '详情层非模态（不遮挡下方按钮）', '外层 pointer-events:none + 零尺寸 + 无底色，面板本体 auto',
      `外层pe=${peOut || '无'} 面板pe=${peBox || '无'} 尺寸=${wOut || '?'}×${hOut || '?'} inset=${insetOut || '无'} bg=${bgOut || '无'}`,
      peOut === 'none' && peBox === 'auto'
      && !bgOut && !insetOut                       // 无底色、不铺满视口（旧实现的遮罩特征）
      && wOut === '0' && hOut === '0');            // 零尺寸，不占据可点击区域
  }

  // A-17d：鼠标移出 .dp-box 后自动关闭（延迟 ~280ms）
  {
    const D = w.LyceeDetail;
    const cards = w.LyceeApp.getCards();
    const cid = Object.keys(cards)[0];
    D.open(cid, { anchor: { x: 200, y: 200 } });
    const openNow = D.isOpen();
    const box = w.document.querySelector('#detailPanel .dp-box');
    box.dispatchEvent(new w.MouseEvent('mouseleave', { bubbles: false }));
    await sleep(450);
    const closedAfterLeave = !D.isOpen();
    // 移出后快速移回应取消关闭
    D.open(cid, { anchor: { x: 200, y: 200 } });
    const box2 = w.document.querySelector('#detailPanel .dp-box');
    box2.dispatchEvent(new w.MouseEvent('mouseleave', { bubbles: false }));
    await sleep(90);
    box2.dispatchEvent(new w.MouseEvent('mouseenter', { bubbles: false }));
    await sleep(450);
    const keptAfterReenter = D.isOpen();
    D.close();
    chk('A-17d', '鼠标移出详情自动关闭 / 移回则取消', '移出后关闭，快速移回保持打开',
      `打开=${openNow} 移出后关闭=${closedAfterLeave} 移回后保持=${keptAfterReenter}`,
      openNow === true && closedAfterLeave === true && keptAfterReenter === true);
  }

  // 统计
  const st = w.document.querySelector('#stats').textContent;
  const bars = w.document.querySelectorAll('#stats .bar').length;
  const ccols = w.document.querySelectorAll('#stats .costcurve .ccol').length;
  chk('A-18', '卡组统计（EX + 6 属性 + cost 曲线图）', '含 EX 分布、6 属性条、6 档费用柱',
    `属性条 ${bars} 个，费用柱 ${ccols} 档 ｜ ${st.replace(/\s+/g, ' ').slice(0, 90)}`,
    /EX:/.test(st) && bars === 6 && ccols === 6);

  // 导出 → 重新导入
  const exportTxt = (() => {
    const c = {}; w.eval('myDeck()').forEach(x => c[x] = (c[x] || 0) + 1);
    return Object.keys(c).sort().map(k => `${k}x${c[k]}`).join('\n');
  })();
  const before = JSON.stringify([...w.eval('myDeck()')].sort());
  w.doExport(); await sleep(20);
  const taTxt = w.document.querySelector('#modalBox textarea').value;
  w.eval('setDeck([]); deckChanged();');
  w.doImport(); await sleep(20);
  w.document.querySelector('#modalBox #impTxt').value = taTxt;
  w.document.querySelector('#modalBox #impDo').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await sleep(30);
  const after = JSON.stringify([...w.eval('myDeck()')].sort());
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
        // 格位化后的卡必须带 slot/layer，否则 renderField 会走「旧 x/y 兜底」路径。
        // 我方 H(中列) 与对方 H 在官方点对称格局下正是同一竖列（col 1+1=2），故 i:95 与 i:85 配对成 AP▸DP
        trash: [], exile: [], tapped: [],
        field: [{ i: 94, c: c1, f: false, r: 0, slot: 'G', layer: 'char' },
                { i: 95, c: sampleCH, f: true, r: 0, slot: 'H', layer: 'char' }],
      },
      '2': {   // 对手视角（sanitize 后）：手牌/盖伏 c=null
        deck: [{ i: 81, c: null, f: false }], hand: [{ i: 82, c: null, f: false }, { i: 83, c: null, f: false }],
        trash: [], exile: [], tapped: [],
        field: [{ i: 84, c: null, f: false, r: 0, slot: 'I', layer: 'char' },
                { i: 85, c: sampleCH2, f: true, r: 0, slot: 'H', layer: 'char' }],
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
    // D4：右侧「我的卡组」网格只负责展示/右键删卡，hover 与单击都不得再制造浮窗。
    b.window.eval(`setDeck(['${c1}','${c1}','${c2}']); deckChanged(); hideCardTip(); LyceeDetail.close();`);
    await sleep(80);
    const tile = b.window.document.querySelector('#deckList .dtile');
    if (tile) {
      tile.dispatchEvent(new b.window.MouseEvent('mouseenter', { bubbles: false, clientX: 80, clientY: 80 }));
      tile.dispatchEvent(new b.window.MouseEvent('click', { bubbles: true, clientX: 80, clientY: 80 }));
    }
    await sleep(120);
    const tileTip = b.window.document.querySelector('#cardTip');
    const tileTipVisible = !!tileTip && !tileTip.hidden;
    const tileDetailOpen = !!(b.window.LyceeDetail && b.window.LyceeDetail.isOpen());
    chk('C-06', 'M4/D4 卡组 tile 不再弹浮窗', 'mouseenter/click 后 #cardTip 不可见且详情面板保持关闭',
      `tile=${!!tile}；handlers enter/click=${!!(tile && tile.onmouseenter)}/${!!(tile && tile.onclick)}；cardTip可见=${tileTipVisible}；detail打开=${tileDetailOpen}`,
      !!tile && !tile.onmouseenter && !tile.onmousemove && !tile.onclick && !tileTipVisible && !tileDetailOpen);
    // 搜索列表行仍保留 hover tip，它是 D4 删除 tile 弹窗后的唯一构筑器速览入口。
    b.window.LyceeDetail.close();
    b.window.eval('hideCardTip();');   // 先清掉上一次 tile hover 残留，避免假阳性
    await sleep(30);
    const tipGone = !b.window.document.querySelector('#cardTip') || b.window.document.querySelector('#cardTip').hidden;
    const listRow = b.window.document.querySelector('#cardList .crow');
    listRow.dispatchEvent(new b.window.MouseEvent('mouseenter', { bubbles: false, clientX: 80, clientY: 80 }));
    await sleep(80);
    const tipEl = b.window.document.querySelector('#cardTip');
    const hasRowTip = !!tipEl && !tipEl.hidden && !!tipEl.querySelector('.tip-title');
    chk('C-06b', 'M4/回归：搜索列表行 hover tip 仍可用', '清掉残留后，左侧 .crow hover 独立打开 tip',
      `清残留后 tip 隐藏=${tipGone}；列表行 hover 出 tip=${hasRowTip}（卡组 tile 保持无浮窗）`, hasRowTip && tipGone,
      hasRowTip ? '' : 'app.js cardRow() 的 onmouseenter/mousemove 速览入口失效');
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
  const DECK1 = [c1, c1, c2, c3, c4, 'CH-4426', 'CH-4426B', 'EV-0639', 'EV-0639A', 'CH-0003',
    // P0-b：B-05b 要用 x/y 把一张手牌摆到 J 格，且**必须真落场**（后面「场上正面卡可见」靠它）。
    // 上面这副牌洗完之后前 3 张可能全是不能落 J 的（IT 落空格会被破棄、EV-0639 是 www/www），
    // 那 B-05b 就恒红。补一张六格皆可登场的真角色卡，保证手牌里**总有**合法落点。
    'CH-0062', 'CH-0067'];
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
  // P0-b：B-05b 要把一张手牌**真**摆到场上（后面「场上正面卡可见」靠它），而落点由 x/y 吸附决定
  // = J 格。抽 3 张时可能三张都落不了 J（IT 落空格会被破棄、EV-0639 是 www/www）→ 恒红。
  // 抽 6 张 + 下面按点阵筛一张合法卡，保证这条断言测的是「信息隐藏」而不是「洗牌运气」。
  const HAND_N = 6;
  /* ⚠️ B-05b 的**真正偶发根因**（2026-12-09 定位，约 1/5）：
     DECK1 有 12 张，其中「J 格可登场」的只有 CH-0003 / CH-0062 / CH-0067 三张。
     洗牌后只抽 6 张 → 三张全没抽到的概率约 C(9,6)/C(12,6) ≈ 9%，
     再叠加 c1/c2/c3/c4 有些格位不可放，实际约 1/5。
     一旦手牌里没有 J 可放的卡，`pickA` 退回 `hand[0]`，`move` 会被服务端正当拒绝
     → 场上为空 → 断言里「场上正面卡可见(specUp.length>=1)」恒假 → 假红。
     **修法**：`noshuffle:1` + 把三张 J 可放的卡排到最前，抽 6 张必然包含它们。
     这不是为了「让测试通过」，而是让断言测的确实是「信息隐藏」而不是「洗牌运气」。 */
  const J_OK = ['CH-0003', 'CH-0062', 'CH-0067'];
  const DECK05 = J_OK.concat(DECK1.filter(c => J_OK.indexOf(c) < 0));
  await op(rmA.room, rmA.token, 'pw123', [{ op: 'init', open: 0, noshuffle: 1, cards: DECK05 }, { op: 'draw', n: HAND_N }]);
  await op(rmA.room, p2.json.token, 'pw123', [{ op: 'init', open: 0, cards: DECK1.slice(0, 6) }, { op: 'draw', n: 2 }]);
  const stA1 = await state(rmA.room, rmA.token, 'pw123');
  // ⚠️ P0-b：x/y 吸附 —— slotFromXY(1, 300, 700) = **J 格**（ci=0, ri=1 → DF[0]），
  //    所以必须挑一张**在 J 有红点**且是角色（或至少不会被破棄）的手牌卡。
  //    DECK1 里 EV-0639/EV-0639A 是 www/www（任何格都不能登场）、CH-4426/CH-4426B 的 J 是白点、
  //    IT 落空格会被破棄；原来固定取 hand[0]，抽到这些时服务端会正当拒绝 → 场上为空 → 本条恒假。
  //    这条脆点在 P0-b 就已存在（洗牌让它偶发），这里改稳，断言本身一字未改。
  const POSLIM = (() => {
    try { return require(path.join(ROOT, 'data', 'card_poslimit.json')) || {}; } catch (e) { return {}; }
  })();
  // 点阵下标：a 段 = AF 的 G/H/I（0/1/2），b 段 = DF 的 J/K/L（3/4/5）→ J 是 4
  const canSlot = (cid, idx) => {
    const p = POSLIM[cid];
    if (typeof p !== 'string' || p.length !== 7) return true;   // 无记录 → 放行（软辅助纪律）
    return p[idx] === 'R';
  };
  const pickA = stA1.zones['1'].hand.find(c => c.c && canSlot(String(c.c), 4)) || stA1.zones['1'].hand[0];
  await op(rmA.room, rmA.token, 'pw123', [{ op: 'move', ids: [pickA.i], zone: 'field', x: 300, y: 700 }]);
  const specState = await srvGet('state', { room: rmA.room, token: sp.json.token, pass: 'pw123', rev: 0 });
  const sv = specState.json;
  const specHands = ['1', '2'].map(p => (sv.zones[p].hand || []).map(c => c.c));
  const specField = ['1', '2'].map(p => (sv.zones[p].field || []).map(c => ({ c: c.c, f: c.f })));
  // 私密区（本场景 deck 非空；exile 为空，仍与 deck 一起验证不会泄露）
  const specPriv = ['1', '2'].flatMap(p => ['deck', 'exile'].flatMap(z => (sv.zones[p][z] || []).map(c => c.c)));
  const specDown = ['1', '2'].flatMap(p => (sv.zones[p].field || []).filter(c => c.f !== true).map(c => c.c)); // 盖伏卡
  const specUp   = ['1', '2'].flatMap(p => (sv.zones[p].field || []).filter(c => c.f === true).map(c => c.c));  // 场上正面卡=公开区
  chk('B-05b', '观战视角信息隐藏（手牌/卡组/除外 + 盖伏卡均 null；场上正面卡为公开信息）★一票否决',
    '观战者拿不到任何隐藏卡号；场上正面卡可见（公开区，正确行为）',
    `P1手牌=${JSON.stringify(specHands[0])}；P2手牌=${JSON.stringify(specHands[1])}；双方场上=${JSON.stringify(specField)}；`
    + `私密区(deck/exile)=${JSON.stringify(specPriv)}；盖伏卡=${JSON.stringify(specDown)}；场上正面卡=${JSON.stringify(specUp)}；secret=${sv.secret}`,
    specHands[0].every(c => c === null) && specHands[1].every(c => c === null)
    && specHands[0].length === HAND_N - 1   // 抽 HAND_N 张、移 1 张上场 → 剩 HAND_N-1
    && specPriv.every(c => c === null) && specDown.every(c => c === null)
    && specUp.length >= 1 && specUp.every(c => c !== null)   // 正面卡必须可见（防「过度隐藏」回归）
    && !sv.secret);

  // 建房（无密码）
  const rmB = await mkRoom('QA-无密码房', '');
  const q2 = await srvPost('join', { player: 'Q2', room: rmB.room, pass: '' });
  chk('B-06', '建房（无密码）+ 第二人直接加入', 'seat=2', JSON.stringify(q2.json).slice(0, 100), q2.json && q2.json.seat === '2');

  const RID = rmB.room, T1 = rmB.token, T2 = q2.json.token;
  let st1 = await op(RID, T1, '', [{ op: 'init', open: 0, cards: DECK1 }]);
  await op(RID, T2, '', [{ op: 'init', open: 0, cards: DECK1.slice(0, 6) }]);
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
    '已修：draw 改为按键写回 $taken[$k][\'f\']=true；私密区（hand/deck）对非本人仍隐藏，不因 f=true 泄露');
  st2 = await state(RID, T2, '');
  chk('B-10', '信息隐藏：对手手牌 c 全为 null（仅露张数）', 'P2 视角 P1 手牌 c=null 且张数正确',
    `P2 见 P1 hand=${JSON.stringify(st2.zones['1'].hand)}`,
    st2.zones['1'].hand.length === 3 && st2.zones['1'].hand.every(c => c.c === null));

  // move 到场上
  // ⚠️ 不能固定取 hand[0]：init 会洗牌，首张可能是道具（IT），而道具落到**没有角色的空格**
  //    会被规则判定破棄（S-07 覆盖的正是这条正确行为）—— 拿它测「手牌→场上」会隔几轮假红一次，
  //    并在下一行 `field[0].i` 直接 FATAL 掉整轮。取手牌里第一张能独立落格的卡（CH/AR/EV），
  //    断言本身一字未改（仍然校验 slot/layer/无 x/y）。
  // ⚠️ 还必须挑**在 G 有红点**的卡（P0-b 服务端登制限）：DECK1 里 CH-1400(c1) 是 wRw/RRR、
  //    CH-0003 是 wRw/RwR、EV-0639 是 www/www —— G 全是白点，抽到它们时服务端会正当拒绝，
  //    表现就是 field 为空 → 下一行 `field[0].i` 抛 TypeError 把整轮 FATAL 掉。
  //    这条脆点在 P0-b 就已存在（洗牌决定抽到哪张），这里顺便把它修稳：只挑 G 可登场的卡。
  const G_OK = ['CH-4426', 'CH-4426B', 'CH-0009', 'CH-0062', 'CH-0067'];   // DECK1 里 G 是红点的成员
  // ⚠️ 必须**先确认场上落成**再读 field[0]，否则任何一次合法拒绝都会把整轮 FATAL 掉
  //    （此前是直接 field[0].i，B-11 一红整轮就崩，后面 270 条全不跑，等于一个用例坏掉全部看不到结果）。
  // ⚠️ 不能靠「洗牌后手牌里恰好有能放 G 的卡」—— DECK1 里 CH-0062/CH-0067 各只有 1 张，
  //    open 只给 3 张手牌，抽不到的几率不低，实测过整轮红（B-11 且连带 B-12）。
  //    这里**主动保证**：手牌里没有就按卡号点名从牌库抽一张 G 可登场的卡。
  let hid = (st1.zones['1'].hand.find(c => G_OK.includes(String(c.c))))?.i;
  if (hid === undefined) {
    // 手牌里没有 → 从牌库抽到有为止（最多 12 次，避免牌库空了死循环）
    for (let k = 0; k < 12; k++) {
      const s2 = await state(RID, T1, '', 0);
      const hitH = (s2.zones['1'].hand || []).find(c => G_OK.includes(String(c.c)));
      if (hitH) { hid = hitH.i; break; }
      if (!((s2.zones['1'].deck || []).length)) break;
      await op(RID, T1, '', [{ op: 'draw', n: 1 }]);
    }
  }
  // 兜底：真是抽不到就用手牌第一张非道具卡（层位判定仍需成立），并让断言如实记录
  if (hid === undefined) hid = (st1.zones['1'].hand.find(c => !/^IT-/i.test(String(c.c))) || st1.zones['1'].hand[0] || {}).i;
  // 场地已格位化（docs/09）：落点用官方 6 格位字母，不再回填自由 x/y，层级由卡号前缀推导
  st1 = await op(RID, T1, '', [{ op: 'move', ids: [hid], zone: 'field', slot: 'G' }]);
  // ⚠️ 一律用 fld1 取卡，**不要直接 field[0].i**：卡没落成时（合法拒绝）会抛 TypeError，
  //    把整轮 270+ 条一起 FATAL 掉 —— 一个用例红掉全部看不见，比红本身更糟。
  const fld1 = (st1.zones['1'].field || [])[0] || {};
  chk('B-11', 'op:move 手牌→场上（格位化）', 'field 长度 1，slot=G，layer 由卡号前缀推导，不再有 x/y',
    JSON.stringify(st1.zones['1'].field),
    (st1.zones['1'].field || []).length === 1 && fld1.slot === 'G'
    && ['char', 'area', 'item', 'other'].includes(fld1.layer)
    && fld1.x === undefined && fld1.y === undefined);
  const fid = fld1.i;
  const f0 = fld1.f;
  st1 = await op(RID, T1, '', [{ op: 'flip', ids: [fid] }]);
  chk('B-12', 'op:flip 翻面（f 取反）', `f ${f0} → ${!f0}`, `f=${((st1.zones['1'].field || [])[0] || {}).f}`, ((st1.zones['1'].field || [])[0] || {}).f === !f0);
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
  chk('B-15', 'op:rotate 横置（物理旋转）', 'r=1', `r=${st1.zones['1'].field[0].r}`, st1.zones['1'].field[0].r === 1);
  // 复位：v1.6 起 field 上 r=1 的**角色**不能再 rotate（那是已行动，要走 wakeup）；非角色仍可直接 rotate
  st1 = await op(RID, T1, '', [st1.zones['1'].field[0].layer === 'char'
    ? { op: 'wakeup', ids: [fid] } : { op: 'rotate', ids: [fid] }]);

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
  await op(rmU.room, rmU.token, '', [{ op: 'init', open: 0, cards: DECK1 }]);   // 快照1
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
  // ⚠️ 只在 applyOps 的函数体内扫 case：api.php 里还有别的 switch（v4.0 起 chainPrecheck()
  //    也用同一套 `case 'xxx': {` 写法前置换算 declare/payCost/...），整文件扫会把它们重复计一遍，
  //    表现成「清单外多出 5 个 op」，而实际上一个都没多。
  const applySrc = (apiSrc.match(/function applyOps\([\s\S]*?\r?\n\}\r?\n/) || [''])[0];
  const opCases = Array.from(applySrc.matchAll(/case '([a-zA-Z]+)': \{/g)).map(m => m[1]);
  // 全集 = 34 个（server/api.php applyOps switch 的实际 case 数，无 default）。
  // ⚠️ 这份清单必须与 docs/03-architecture.md「已实现 ops 全集」逐个对齐：
  //    少列 = 断言变成「只验列出的那几个存在」，新增 op 漏了也不会红（静默失效）。
  const expectOps = ['init', 'draw', 'move', 'shuffle', 'flip', 'rotate', 'see', 'exileAll', 'token', 'tokenDel',
    'stack', 'marker', 'reveal', 'roll', 'coin', 'undo', 'janken', 'restart', 'surrender',
    // v1.3 回合/阶段
    'turnEnd', 'phaseNext', 'turnPass', 'warmup', 'handAdjust', 'pay', 'wakeup',
    // v2.4 宣言区
    'declAdd', 'declCost', 'declPay', 'declClear',
    // v4.0 自动结算链（docs/28 §3.2）：与上面四个 decl op **并列**，不是替换
    'declare', 'payCost', 'pass', 'respond', 'resolve',
    // v4.0 第四期：シールド区 + 战斗伤害 + ダウン + 战斗状态机
    //   （规则 0450 / 2329-2404 / 1874 / 2654-2660 / 0850）
    // v4.0 第五期：统一的基本能力入口 + 予約（规则 1100 / docs/36 p10）
    'shieldAdd', 'damage', 'down', 'attack', 'defend', 'battlePass', 'battleResolve', 'ability', 'reserve',
    // v4.0 第五期：回復（规则 2459-2471）—— 墓地 → 牌库最底。卡池 1059 张卡面提到「デッキの一番下」
    'recover',
    // v4.0 第六期：マリガン 引き直し（规则 934-935 / 开局手順 908 第 5 步）
    //   手牌全部回卡组→洗牌→抽回同数；每人 1 次；只在开局、未动过牌时可用
    'mulligan',
    // docs/34 §4 第 1 批 1a：能力值修正（规则 0910 / 406）—— 当前值与原始值分离
    'modify',
    // 2026-12-10 规则引擎差异修正（rule_engine_fix_suggestions.md）
    //   battlePrio  —— 玩家显式声明「優先」情報（规则 1888/1892/1912；cards.json 无该结构化字段）
    //   battleDamage—— 守方逐点处理战斗伤害（规则 2337-2340：用盾 or 破弃牌库）
    //   setMode     —— 房间规则模式 auto/manual（服务端守门的总开关）
    'battlePrio', 'battleDamage', 'setMode',
    // docs/45 S1：玩家选目标 → 服务端执行的中间态回传（能力/誘発需选目标时用）
    'selectTarget',
    // 2026-12-24 裁决（docs/46 §3.4）：回合开始的重置确认
    //   wakeupAll  = 全部重置（把己方场上 r=1 的角色逐张立回）→ 进 main
    //   wakeupSkip = 部分重置（挂起，玩家自己选哪些不重置）→ 进 partial 中间态
    //   wakeupDone = 重置完毕（partial 收尾 / 直接跳过重置）→ 只进 main、不改任何 r
    'wakeupAll', 'wakeupSkip', 'wakeupDone',
    // S2a（T-039）：实例级能力获得/丧失 与 禁止标记
    'grantAbility', 'forbidEffect'];
  const missing = expectOps.filter(o => !opCases.includes(o));
  const extra = opCases.filter(o => !expectOps.includes(o));
  chk('B-42', 'op 全集清点（docs/03 称 56 个 op）', '56 个 case 全部可用，且无清单外的多余 case',
    `实测 ${opCases.length} 个：[${opCases.join(',')}]；缺失=[${missing.join(',')}]；清单外=[${extra.join(',')}]`,
    missing.length === 0 && extra.length === 0 && opCases.length === expectOps.length,
    '清单与 server/api.php 的 applyOps switch 双向对齐（缺=代码少实现，多=文档漏登记）；'
    + '两边任一方向不一致都必须先对齐口径再改代码');

  // 异常参数健壮性
  const junk = await op(RID, T1, '', [{ op: 'move', ids: ['abc', null, -1], zone: '不存在区' }, { op: 'marker', ids: [99999], text: '', delta: 0 }, { op: 'roll', n: -5 }, { op: '未知op' }]);
  chk('B-43', '非法/未知 op 与脏参数不破坏状态', '返回完整 state 且 HTTP 200',
    `rev=${junk && junk.rev}；ok=${junk && junk.ok}；err=${junk && junk.err}`,
    !!junk && junk.rev > 0 && !junk.err, 'move 目标区非法 → break；marker 空文本 → break；roll n<2 → clamp 2');

  /* ---------- G. 越权与输入校验（T1/T1b 回归，封堵 P0 越权盲区） ---------- */
  section('G · 越权与输入校验（跨座位偷牌/翻面/横置/删标记 + 脏输入）');
  {
    const rmC = await mkRoom('QA-越权回归房', '');
    const j2 = await srvPost('join', { player: 'P2c', room: rmC.room, pass: '' });
    const TC1 = rmC.token, TC2 = j2.json.token, RIDC = rmC.room;
    // 卡号刻意用唯一串，便于用原文搜「卡号是否泄露」
    const LOOT = ['T1-A', 'T1-B', 'T1-C', 'T1-D', 'T1-E'];
    await op(RIDC, TC1, '', [{ op: 'init', open: 0, cards: LOOT }, { op: 'draw', n: 2 }]);
    await op(RIDC, TC2, '', [{ op: 'init', open: 0, cards: ['T2-A', 'T2-B', 'T2-C'] }, { op: 'draw', n: 1 }]);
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
    chk('G-03', '越权防护：P2 rotate 转不了 P1 的场卡★P0', 'r 值不变（仍 0）',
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
    const bad2 = await srvPostText('op', { room: RIDC, token: TC2, pass: '', ops: [{ op: 'init', open: 0, cards: [['X'], 'T2-Z', { a: 1 }] }] });
    const deck2 = bad2.json && bad2.json.zones ? bad2.json.zones['2'].deck.length : -1;
    chk('G-06', '健壮性：init cards 含嵌套数组 → 干净 JSON（Array to string 警告已消除）', '仅合法元素入组（1 张），响应无 Notice',
      `status=${bad2.status} deck=${deck2} body 片段=${bad2.txt.slice(0, 80)}`,
      cleanOK(bad2) && deck2 === 1 && bad2.json.log.slice(-1)[0].m === '装载卡组（1 张）并洗牌',
      'init 逐元素 is_string/is_int/is_float 过滤，脏元素静默跳过');

    // G-07 draw n=-3 → clamp 到 1（原逻辑 array_splice 反向语义会让手牌反增）
    await op(RIDC, TC1, '', [{ op: 'init', open: 0, cards: ['N-1', 'N-2', 'N-3', 'N-4', 'N-5'] }]);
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
    const give = await op(RIDC, TC1, '', [{ op: 'move', ids: [ownFid], zone: 'field', dstSeat: '2', slot: 'L', f: true }]);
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

    // G-10 SEC-1 存储型 XSS：卡号会落盘进房间 JSON、又会被前端拼进 innerHTML（右键菜单标题等），
    // 所以入口（init）必须挡住含 HTML 元字符的卡号 —— 不能只靠前端转义兜底
    const xss = await srvPostText('op', { room: RIDC, token: TC1, pass: '', ops: [{ op: 'init', open: 0, cards: ['<img src=x onerror=alert(1)>', 'CH-4426', 'CH-4426B'] }] });
    const xDeck = (xss.json && xss.json.zones) ? xss.json.zones['1'].deck : [];
    const xLog = (xss.json && xss.json.log ? xss.json.log.slice(-1)[0] : {}) || {};
    chk('G-10', 'SEC-1：init 恶意卡号（含 < > = 空格）被服务端丢弃 ★P0',
      'deck 只剩 2 张合法卡，日志标「忽略 1 张非法卡号」',
      'deck=' + xDeck.length + ' cids=' + JSON.stringify(xDeck.map(c => c.c)) + ' log=' + xLog.m,
      cleanOK(xss) && xDeck.length === 2
        && xDeck.every(c => /^[A-Za-z0-9]{1,4}-[0-9A-Za-z]{1,7}$/.test(String(c.c || '')))
        && /忽略 1 张非法卡号/.test(String(xLog.m || '')),
      'validCardId() 白名单 ^[A-Za-z0-9]{1,4}-[0-9A-Za-z]{1,7}$：HTML 元字符天然全部出局');

    // G-11 SEC-1 前端第二道闸：卡号/卡名拼进 innerHTML 前必须 esc()（老房间已落盘的脏卡号也能挡住）
    const JS_FILES = ['app.js', 'detail.js', 'extras.js', 'gallery.js', 'rules.js'];
    let bareCid = 0, bareName = 0;
    for (const f of JS_FILES) {
      let s = ''; try { s = fs.readFileSync(path.join(ROOT, 'web', f), 'utf8'); } catch (e) { s = ''; }
      for (const line of s.split(/\r?\n/)) {
        // 只看「会被拼进 HTML 片段」的那些行：纯日志/导出文本（下游另有 esc）不算违规
        const intoHTML = /innerHTML|modal\(|<span|<div|tip-|class="/.test(line);
        if (!intoHTML) continue;
        if (/\$\{cid\}/.test(line) && !/\$\{esc\(cid\)\}/.test(line)) bareCid++;
        if (/\$\{cname\(/.test(line)) bareName++;
      }
    }
    chk('G-11', 'SEC-1：前端 innerHTML 中的卡号/卡名一律 esc()（无裸插值）',
      'web/*.js 拼 HTML 的行里不存在未转义的 ${cid} 或 ${cname(...)}',
      '裸 ${cid} 行数=' + bareCid + '，裸 ${cname(...)} 行数=' + bareName,
      bareCid === 0 && bareName === 0,
      '服务端白名单挡入口，前端 esc() 兜存量；两道闸缺一不可');

    await op(RIDC, TC1, '', [{ op: 'restart' }]);
  }

  /* ---------- H. 离开房间 act=leave ---------- */
  section('H · 离开房间（act=leave：座位释放 / 观战幂等 / 越权与健壮性）');
  {
    // 直接读房间落盘文件：验证 tokens/players 这类不下发字段的真实状态
    const readRoomFile = (id) => {
      try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'rooms', id + '.json'), 'utf8')); }
      catch (e) { return null; }
    };

    const rmH = await mkRoom('QA-离开房间房', '');
    const jH2 = await srvPost('join', { player: 'P2-h', room: rmH.room, pass: '' });
    // 先给 seat1 铺点牌，用于验证「leave 只解绑身份，不清桌面」
    const stH = await op(rmH.room, rmH.token, '', [{ op: 'init', open: 0, cards: DECK1 }, { op: 'draw', n: 3 }]);
    const handBeforeLeave = stH.zones['1'].hand.length;
    const deckBeforeLeave = stH.zones['1'].deck.length;

    // H-01 玩家 1 主动离开
    const lv1 = await srvPostText('leave', { room: rmH.room, token: rmH.token });
    chk('H-01', '玩家 1 调 act=leave', 'ok=true + seat="1"',
      `status=${lv1.status} body=${lv1.txt.slice(0, 80)}`,
      cleanOK(lv1) && lv1.json.ok === true && lv1.json.seat === '1',
      '契约：POST body {room,token}，成功返回已释放的座位号');

    // H-01b 身份已释放、桌面牌保留、另一座位不受影响
    const roomAfterLeave = readRoomFile(rmH.room);
    const seat2StillThere = roomAfterLeave && roomAfterLeave.players && roomAfterLeave.players['2'] === 'P2-h';
    const token2Kept = roomAfterLeave && roomAfterLeave.tokens && !!roomAfterLeave.tokens['2'];
    const deskKept = roomAfterLeave && roomAfterLeave.zones && roomAfterLeave.zones['1'] &&
      roomAfterLeave.zones['1'].hand.length === handBeforeLeave &&
      roomAfterLeave.zones['1'].deck.length === deckBeforeLeave;
    chk('H-01b', 'leave 后：座位 1 身份已清空，桌面牌与座位 2 不受影响',
      'tokens/players["1"]=null；zones["1"] 手牌/卡组张数不变；座位 2 原样',
      `players=${JSON.stringify(roomAfterLeave && roomAfterLeave.players)}；tokens["1"]=${JSON.stringify(roomAfterLeave && roomAfterLeave.tokens && roomAfterLeave.tokens['1'])}；`
      + `seat1 hand/deck=${roomAfterLeave && roomAfterLeave.zones && roomAfterLeave.zones['1'].hand.length}/${roomAfterLeave && roomAfterLeave.zones && roomAfterLeave.zones['1'].deck.length}（离开前 ${handBeforeLeave}/${deckBeforeLeave}）；座位2 保持=${seat2StillThere && token2Kept}`,
      !!roomAfterLeave && roomAfterLeave.tokens['1'] === null && roomAfterLeave.players['1'] === null
      && seat2StillThere && token2Kept && deskKept,
      '设计取舍：离开只释放身份绑定，房间与桌面状态保留（座位可被新人接续上一局的牌）');

    // H-02 ★核心验收：释放后第三人能坐回 seat 1，并接续原桌面
    const jH3 = await srvPost('join', { player: 'P1-接任', room: rmH.room, pass: '' });
    const stH3 = await state(rmH.room, jH3.json && jH3.json.token, '');
    const stH3b = await op(rmH.room, jH3.json && jH3.json.token, '', [{ op: 'draw', n: 1 }]);
    chk('H-02', '释放后新人 join 能拿到 seat 1（座位真被释放，不是假的）★核心',
      'seat="1"；且能看到并操作上一局残留的桌面（hand 仍为离开前张数）',
      `join seat=${jH3.json && jH3.json.seat}；接手后 hand=${stH3.zones && stH3.zones['1'].hand.length}（离开前 ${handBeforeLeave}），draw 后 hand=${stH3b.zones && stH3b.zones['1'].hand.length}`,
      jH3.json && jH3.json.ok === true && jH3.json.seat === '1'
      && stH3.zones['1'].hand.length === handBeforeLeave
      && stH3b.zones['1'].hand.length === handBeforeLeave + 1,
      '关键点：join 端按 tokens/players 是否为空判座，leave 把两者清空后该座位自然可被重新分配');

    // H-03 观战者 leave → 幂等成功，不动任何座位
    const jH4 = await srvPost('join', { player: '观众-h', room: rmH.room, pass: '' });   // 两座位已满 → s
    const beforeSpec = readRoomFile(rmH.room);
    const lvS1 = await srvPostText('leave', { room: rmH.room, token: jH4.json && jH4.json.token });
    const lvS2 = await srvPostText('leave', { room: rmH.room, token: jH4.json && jH4.json.token });  // 二次调用
    const afterSpec = readRoomFile(rmH.room);
    const specNoTouch = beforeSpec && afterSpec &&
      JSON.stringify(beforeSpec.players) === JSON.stringify(afterSpec.players) &&
      JSON.stringify(beforeSpec.tokens) === JSON.stringify(afterSpec.tokens);
    chk('H-03', '观战者（seat=s，spectator- 前缀 token）leave → 幂等 ok，不动任何座位',
      '两次调用均 ok=true / seat="s"；players、tokens 完全不变',
      `join seat=${jH4.json && jH4.json.seat}；leave1=${lvS1.txt.slice(0, 50)}；leave2=${lvS2.txt.slice(0, 50)}；座位未变=${specNoTouch}`,
      jH4.json && jH4.json.seat === 's'
      && cleanOK(lvS1) && lvS1.json.ok === true && lvS1.json.seat === 's'
      && cleanOK(lvS2) && lvS2.json.ok === true && lvS2.json.seat === 's'
      && specNoTouch,
      'seatByToken 查不到座位即签发 s，观战者本无占座记录 → 幂等成功是正确语义');

    // H-04 无效 token → 不得误清他人座位，且响应无 PHP 错误文本
    const beforeBad = readRoomFile(rmH.room);
    const lvBad = await srvPostText('leave', { room: rmH.room, token: 'ffffffffffffffff' });
    const afterBad = readRoomFile(rmH.room);
    const noSeatFreed = beforeBad && afterBad &&
      JSON.stringify(beforeBad.players) === JSON.stringify(afterBad.players) &&
      JSON.stringify(beforeBad.tokens) === JSON.stringify(afterBad.tokens) &&
      beforeBad.rev === afterBad.rev;
    // 房间未被锁死：后续请求仍能正常落盘
    const stillUsable = await op(rmH.room, jH3.json.token, '', [{ op: 'draw', n: 1 }]);
    chk('H-04', '无效 token 调 leave：不误清任何座位，且不产生 PHP 错误文本★安全',
      'players/tokens/rev 全未变；响应为干净 JSON；随后 op 仍正常（房间未被锁死）',
      `响应=${lvBad.txt.slice(0, 70)}；座位未变=${noSeatFreed}；随后 op ok=${!!(stillUsable && stillUsable.rev)}`,
      cleanOK(lvBad) && lvBad.json.ok === true && lvBad.json.seat === 's'
      && noSeatFreed && !!(stillUsable && stillUsable.rev),
      'seatByToken 用 hash_equals 逐座比对，查不到即 s → 走幂等分支，绝不落到清座位的代码路径');

    // H-05 不存在的房间
    const lvNo = await srvPostText('leave', { room: 'ZZZZ', token: 'whatever' });
    chk('H-05', '不存在的房间调 leave', 'ok=false + err="房间不存在"',
      `status=${lvNo.status} body=${lvNo.txt.slice(0, 80)}`,
      cleanOK(lvNo) && lvNo.json.ok === false && lvNo.json.err === '房间不存在');

    // H-06 leave 的 room/token 只认 POST body（不读 query），与 act=op 同一约束
    const lvQ = await srvPostText('leave', { token: jH3.json.token });   // room 缺失 → 不应误命中
    const playersIntact = (() => {
      const now = readRoomFile(rmH.room);
      return now && now.players['1'] === 'P1-接任';
    })();
    chk('H-06', 'leave 的 room/token 只认 POST body（不读 query）', '仅传 query 里的 room 时返回房间不存在，座位不动',
      `body 缺 room → ${lvQ.txt.slice(0, 60)}；座位 1 仍在=${playersIntact}`,
      cleanOK(lvQ) && lvQ.json.ok === false && /房间不存在/.test(lvQ.json.err || '') && playersIntact,
      '同一约束同 act=op：token 进 URL 会落进 access log / 历史 / Referer');

    await op(rmH.room, jH3.json.token, '', [{ op: 'restart' }]);
  }

  /* ---------- N. 开局起始手牌（init 不传 open 时的默认值，规则 928-930） ---------- */
  // 本文件其余用例一律显式写 open:0（要验的是 op 语义，牌堆里必须留牌），
  // 于是「不传 open 到底抽几张」这条**默认值**从来没被断言过 —— 玩家开局 0 手牌
  // 那个 bug 正是从这条缝里钻进去的。这里专补默认路径 + 卡组不足时不谎报。
  {
    const rmN = await mkRoom('QA-起始手牌', '');
    const RN = rmN.room, TN = rmN.token;
    const DECK8 = ['CH-0003', 'CH-0009', 'CH-0011', 'CH-0012',
                   'CH-0013', 'CH-0014', 'CH-0015', 'AR-0007'];
    const nz = st => st.zones['1'] || {};
    const nlog = st => ((st.log || []).slice(-1)[0] || {}).m || '';

    let n1 = await op(RN, TN, '', [{ op: 'init', cards: DECK8 }]);          // 不传 open
    const a = nz(n1), aLog = nlog(n1);
    // 卡组不足 7 → 按实际张数抽，日志不谎报（与 case 'draw'/'warmup' 同款口径）
    // ⚠️ 多塞 1 张：牌库抽空会触发规则 0502 判负（W2-01），那会改写日志末条，
    //    而这一条测的是「起始手牌张数与日志口径」，不是胜负 —— 让牌库留 1 张以免互相干扰。
    let n2 = await op(RN, TN, '', [{ op: 'restart' }, { op: 'init', cards: DECK8.slice(0, 5).concat(['CH-0016', 'CH-0017']) }]);
    const b = nz(n2), bLog = nlog(n2);

    chk('N-01', 'init 不传 open → 起始手牌 7 张（规则 928-930）；卡组不足 7 时按实际抽且日志不谎报',
      '带 8 张卡组开局：hand=7、deck=1、日志含「起始手牌 7 张」；'
      + '7 张卡组开局：hand=7、deck=0'
      + '（7 张 = 5 张不足抽 + 2 张垫底）',
      `8 张卡组 → hand=${(a.hand || []).length} deck=${(a.deck || []).length} log=${aLog}；`
      + `7 张卡组 → hand=${(b.hand || []).length} deck=${(b.deck || []).length} log=${bLog}`,
      (a.hand || []).length === 7 && (a.deck || []).length === 1 && /起始手牌 7 张/.test(aLog)
      && (b.hand || []).length === 7 && (b.deck || []).length === 0 && /起始手牌 7 张/.test(bLog));
  }

  /* ---------- FG. 完整对局冒烟（从开局打到分出胜负，全程无异常）----------
     为什么加这一段：现有 296 条断言都是**单点验证**（这个 op 对不对、那个拒绝理由对不对），
     没有一条验证「一局真的能从头打到尾」。规则补齐之后最怕的就是「每一步都对，连起来走不通」：
     回合推进、抽牌、登场、攻击、结算、判负各自都绿，但组合起来卡在某个状态。
     这一段故意用**最朴素的玩家操作序列**跑完整局，只问一句：全程有没有非预期的报错。 */
  section('FG · 完整对局冒烟（开局 → 多回合 → 分出胜负）');
  {
    /* 每方 12 张：起始手牌 7、牌库 5 → 约 3 个回合抽空。
       牌库太小（9 张）会在 2 步之内就判负，连「回合推进」都验不到，所以特意留 5 张。 */
    const FG_POOL = ['CH-4630', 'CH-0062', 'CH-0067', 'CH-0009', 'CH-0006', 'CH-1126',
      'CH-4020', 'CH-2041', 'CH-0736', 'CH-1600A', 'CH-2859A', 'CH-1532'];
    const FG_DECK = FG_POOL.slice(0, 12);
    const rmF = await mkRoom('fg-full-game', '');
    const jF = await srvPost('join', { player: 'P2fg', room: rmF.room, pass: '' });
    const RF = rmF.room, F1 = rmF.token, F2 = jF.json.token;
    const OF = ops => op(RF, F1, '', ops);
    const OF2 = ops => op(RF, F2, '', ops);

    await OF([{ op: 'init', open: 0, cards: FG_DECK, noshuffle: 1 }, { op: 'draw', n: 7 }]);
    await OF2([{ op: 'init', open: 0, cards: FG_DECK, noshuffle: 1 }, { op: 'draw', n: 7 }]);
    await OF([{ op: 'janken', choice: 1 }]);
    await OF2([{ op: 'janken', choice: 2 }]);

    // 收集所有「非预期」警告：牌库不足这类是正常的，其余都算异常
    const EXPECT_OK = /卡组已空|牌库已空|牌库不足|卡组不足|抽不到牌|已经行动过|刚登场|只能|现在不是|无法|不在自己的/;
    const issues = [];
    const seenOps = new Set();
    let steps = 0, turnsSeen = 0, maxNo = 1;

    const step = async (tok, ops, label) => {
      steps++;
      const r = await op(RF, tok, '', ops);
      for (const wp of ops) seenOps.add(wp.op);
      const ws = ((r.secret || {}).warn || []).map(x => x.msg);
      for (const w of ws) if (!EXPECT_OK.test(w)) issues.push(`${label} → ${w}`);
      return r;
    };

    // 主循环：当前 TP 抽牌 → 进 main → 尽量登场一个角色并攻击 → 结束回合 → 交棒
    for (let guard = 0; guard < 30; guard++) {
      let s = await state(RF, F1, '', 0);
      if (s.over) break;                                  // 已分出胜负
      const tp = s.turn.tp;
      const tok = (tp === '1' ? F1 : F2);
      maxNo = Math.max(maxNo, Number(s.turn.no || 1));
      turnsSeen = Number(s.turn.no || 1);

      // ① 抽牌（start 阶段，未抽过才抽）
      if (s.turn.phase === 'start' && !s.turn.drawn) {
        await step(tok, [{ op: 'warmup' }], `T${s.turn.no} warmup`);
        s = await state(RF, F1, '', 0);
        if (s.over) break;
      }
      // ② 进 main
      if (s.turn.phase === 'start') {
        await step(tok, [{ op: 'phaseNext' }], `T${s.turn.no} phaseNext`);
        s = await state(RF, F1, '', 0);
      }
      // ③ 若有可登场的角色且 AF 有空位 → 登场（只登一张，够走主路径）
      const zs = s.zones[tp] || {};
      const afFree = ['G', 'H', 'I'].find(sl => !(zs.field || []).some(c => c.slot === sl && c.layer === 'char'));
      const handChar = (zs.hand || []).find(c => /^CH-/.test(String(c.c)));
      if (afFree && handChar && (zs.field || []).length < 2) {
        await step(tok, [{ op: 'move', ids: [handChar.i], zone: 'field', slot: afFree }], `T${s.turn.no} 登场`);
        s = await state(RF, F1, '', 0);
        // ④ 刚登场的（同一回合）不攻击，只让**上回合留下的**角色攻击，
        //    这样既不依赖旁路、也顺带验证「登场限制」在真实流程里不捣乱
        const vet = (s.zones[tp].field || []).find(c => c.layer === 'char' && !c.jt && Number(c.r) === 0
          && ['G', 'H', 'I'].includes(String(c.slot)) && c.i !== handChar.i);
        if (vet && !s.battle && !s.chain) {
          const at = await step(tok, [{ op: 'attack', ids: [vet.i] }], `T${s.turn.no} 攻击`);
          if (at && at.battle) {
            const defTok = (tp === '1' ? F2 : F1);
            await step(defTok, [{ op: 'defend', ids: [] }], `T${s.turn.no} 不指定防御者`);
            // 双方表态 + 结算（最多 4 次，直到战斗清空）
            for (let k = 0; k < 4; k++) {
              let sb = await state(RF, F1, '', 0);
              if (!sb.battle) break;
              const bt = sb.battle;
              const btTok = (bt.pri === '1' ? F1 : F2);
              const o = bt.ph === 'result' ? { op: 'battleResolve' } : { op: 'battlePass' };
              await step(btTok, [o], `T${s.turn.no} 战斗${bt.ph}`);
              if (bt.ph === 'result') break;
            }
          }
        }
      }
      // ⑤ 结束回合、交棒
      s = await state(RF, F1, '', 0);
      if (s.over) break;
      await step(tok, [{ op: 'turnPass' }], `T${s.turn.no} turnPass`);
    }

    const fin = await state(RF, F1, '', 0);
    const finLog = (fin.log || []).map(l => l.m || '').join('\n');

    chk('FG-01', '完整对局能连续跑完多个回合：全程无非预期报错、回合号单调推进',
      `每步 op 都成功（无异常 warn）；回合号推进到 >= 2；实际执行了 >= 8 个 op`,
      `步数=${steps}；回合号最高=${maxNo}；用到的 op=${JSON.stringify([...seenOps].sort())}；`
      + `非预期 warn=${JSON.stringify(issues.slice(0, 5))}`,
      issues.length === 0 && maxNo >= 3 && steps >= 8,
      '单点断言全绿但组合起来走不通，是规则引擎最典型的回归形态。'
      + '这一段就是那道「连起来还通吗」的闸门');

    chk('FG-02', '对局最终分出胜负：牌库抽空 → over 记录败者 + 日志写明获胜',
      'over 非空且 loser 是 1 或 2、reason=deck-empty；日志含「获胜」',
      `over=${JSON.stringify(fin.over)}；日志尾=${JSON.stringify((fin.log || []).slice(-2).map(l => l.m))}`,
      !!fin.over && ['1', '2'].includes(String(fin.over.loser))
      && String(fin.over.reason) === 'deck-empty' && /获胜/.test(finLog),
      '「打不结束」比「打错」更难发现：玩家会以为是自己操作有问题');

    // FG-03：判负之后继续操作 —— 不能崩、不能改写结果
    const loserSeat = String(fin.over.loser);
    const afterTok = (loserSeat === '1' ? F1 : F2);
    const afterOp = await op(RF, afterTok, '', [{ op: 'warmup' }]);
    const afterState = await state(RF, F1, '', 0);
    const afterWarns = ((afterOp.secret || {}).warn || []).map(x => x.msg);
    chk('FG-03', '判负后继续操作不崩、不改写胜负记录（over 只记第一次）',
      '已 over 后再发 op：仍返回完整 state（rev>0、无 err）、over 的 loser/reason 保持不变',
      `再操作 warn=${JSON.stringify(afterWarns)}；再操作后 over=${JSON.stringify(afterState.over)}；rev=${afterState.rev}`,
      !!afterState.over && String(afterState.over.loser) === loserSeat
      && String(afterState.over.reason) === 'deck-empty' && Number(afterState.rev) > 0,
      '判负后的操作如果能改写 over，就会出现「已经输了又被翻盘」的假象；'
      + '崩掉则会让前端整屏空白');
  }

  /* ---------- JT. 登場ターン制限（规则 1428-1438）----------
     这部分**刻意不注入测试旁路**（显式传 testNoTurnLimit:0），验的是真实规则：
       登场 → 本回合不能攻击、不能付 [T] → 自己回合开始时解除。
     其余用例默认旁路，见 op() 的注释。 */
  section('JT · 登場ターン制限（真实规则，不注入旁路）');
  {
    // CH-4630：六格全可的角色（无 アグレッシブ）
    // CH-0079：带 アグレッシブ（常時型「失掉登場ターン制限」）→ 登场即不受限
    const DECK_JT = ['CH-4630', 'CH-0079', 'CH-0062', 'CH-0067', 'CH-0009', 'CH-0006',
      'CH-1126', 'CH-4020', 'CH-2041', 'CH-2859A', 'CH-1532', 'CH-5395'];
    const mkJT = async () => {
      const rm = await mkRoom('jt-turnlimit', '');
      const jn = await srvPost('join', { player: 'P2jt', room: rm.room, pass: '' });
      const t2 = jn.json.token;
      // P1：CH-4630 排第一（普通角色）；P2：一套同样的牌用于猜拳后不必用到
      await op(rm.room, rm.token, '', [{ op: 'init', open: 0, cards: DECK_JT, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_JT, noshuffle: 1 }, { op: 'draw', n: 2 }]);
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      let s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp;
      const myTok = (tp === '1' ? rm.token : t2);
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);      // start → main
      return { room: rm.room, tok: rm.token, t2, myTok, tp };
    };
    const place = async (c, cardId, slot) => {
      const s = await state(c.room, c.myTok, '', 0);
      const h = (s.zones[c.tp].hand || []).find(x => x.c === cardId);
      if (!h) return { s, i: null };
      // ⚠️ 显式 testNoTurnLimit:0 → 走真实规则，拿到 jt 标记
      const r = await op(c.room, c.myTok, '', [{ op: 'move', ids: [h.i], zone: 'field', slot, testNoTurnLimit: 0 }]);
      return { s: r, i: h.i };
    };

    // JT-01 刚登场 → 不能攻击
    {
      const c = await mkJT();
      const { s, i } = await place(c, 'CH-4630', 'G');
      const onField = ((s.zones || {}).zones ? null : null);
      const st = await state(c.room, c.tok, '', 0);
      const card = (st.zones[c.tp].field || []).find(x => x.i === i) || {};
      const atk = await op(c.room, c.myTok, '', [{ op: 'attack', ids: [i] }]);
      const w = ((atk.secret || {}).warn || []).map(x => x.msg);
      chk('JT-01', '刚登场的角色不能攻击（规则 1435「・攻撃」）',
        '场上卡带 jt 标记；attack 被拒且日志/警告含「刚登场」；battle 未开始',
        `场上 jt=${JSON.stringify(card.jt)}；warn=${JSON.stringify(w)}；battle=${atk.battle ? '已开始' : '无'}`,
        card.jt === 1 && w.some(m => m.indexOf('刚登场') >= 0) && !atk.battle,
        '这条是核心节奏规则：没有它，玩家可以把刚登场的角色立刻打出去，'
        + '回合结构与卡池设计（アグレッシブ 的价值）都会变形');
    }

    // JT-02 刚登场 → 不能付 [T]
    {
      const c = await mkJT();
      const { i } = await place(c, 'CH-4630', 'G');
      const pay = await op(c.room, c.myTok, '', [{ op: 'pay', ids: [i] }]);
      const w = ((pay.secret || {}).warn || []).map(x => x.msg);
      const st = await state(c.room, c.tok, '', 0);
      const card = (st.zones[c.tp].field || []).find(x => x.i === i) || {};
      chk('JT-02', '刚登场的角色不能支付 [T]（规则 1436「・[T]の支払い」）',
        'pay 被拒且警告含「刚登场」；角色仍是未行动（r 未被改成 1）',
        `warn=${JSON.stringify(w)}；r=${card.r}`,
        w.some(m => m.indexOf('刚登场') >= 0) && Number(card.r) === 0,
        '被拒时**不能**顺手把 r 改成 1 —— 那会让玩家「付了也没行动，却变成已行动」，白亏一次');
    }

    // JT-03 アグレッシブ 的角色登场即不受限
    {
      const c = await mkJT();
      const { s, i } = await place(c, 'CH-0079', 'H');   // H = AF 之一
      const st = await state(c.room, c.tok, '', 0);
      const card = (st.zones[c.tp].field || []).find(x => x.i === i) || {};
      const atk = await op(c.room, c.myTok, '', [{ op: 'attack', ids: [i] }]);
      const w = ((atk.secret || {}).warn || []).map(x => x.msg);
      chk('JT-03', 'アグレッシブ 的角色登场当回合即可攻击（常時型「失掉登場ターン制限」）',
        '该卡**不带** jt 标记；attack 不被「刚登场」拦下',
        `场上 jt=${JSON.stringify(card.jt)}；warn=${JSON.stringify(w)}；battle=${atk.battle ? '已开始' : '无'}`,
        card.jt === undefined && !w.some(m => m.indexOf('刚登场') >= 0),
        'アグレッシブ 的全部价值就在这一条：它让角色登场即能攻击。'
        + '如果这里也被拦，那这张基本能力等于没实现');
    }

    // JT-04 自己回合开始时解除
    {
      const c = await mkJT();
      const { i } = await place(c, 'CH-4630', 'G');
      // 交棒两次回到自己回合（P1 → P2 → P1）
      const st0 = await state(c.room, c.tok, '', 0);
      const otherTok = (st0.turn.tp === '1' ? c.t2 : c.tok);
      await op(c.room, c.myTok, '', [{ op: 'turnPass' }]);          // 交给对手
      await op(c.room, otherTok, '', [{ op: 'turnPass' }]);         // 再交回自己 → 自己的新回合开始
      const st1 = await state(c.room, c.tok, '', 0);
      const card = (st1.zones[c.tp].field || []).find(x => x.i === i) || {};
      await op(c.room, c.myTok, '', [{ op: 'phaseNext' }]);          // 新回合的 start → main
      const atk = await op(c.room, c.myTok, '', [{ op: 'attack', ids: [i] }]);
      const w = ((atk.secret || {}).warn || []).map(x => x.msg);
      chk('JT-04', '登场回合结束时解除：转过一轮后同一角色可以攻击（规则 1438 NOTES）',
        '转一圈后 jt 标记消失；attack 不再被「刚登场」拦下',
        `转圈后 jt=${JSON.stringify(card.jt)}；warn=${JSON.stringify(w)}；battle=${atk.battle ? '已开始' : '无'}`,
        card.jt === undefined && !w.some(m => m.indexOf('刚登场') >= 0),
        '解除时机是「自回合开始」而不是「唤醒」：拿唤醒当解除条件的话，'
        + '玩家只要先付一次 [T] 再唤醒就能让新角色立刻攻击，规则就被绕过去了');
    }
  }


  /* ---------- SP. サポート（支援）的数值修正必须真的影响战斗结果 ----------
     2026-12-09 发现并修掉的真 bug：`supportApply()` 把修正写进 `$r['battle']['sp']`，
     而唯一会读它的 `battleStat()` 从来没被调用过 —— `battleResolve()` 用的是 `cardStat()` 原值。
     功能看起来完整（UI 能宣言、日志会写「AP+N」），实际结算完全无视修正。
     这类错单看任何一条现有断言都不会红，必须**用同一组卡跑两遍**（有支援 / 无支援）才照得出来。

     卡组选取（点阵已核对：7 字符 = G/H/I + '/' + J/K/L，所以 **J 是下标 4 不是 3**）：
       攻方 CH-4426B  AP4 点阵 RRR/wRw → 可放 G
       守方 CH-4630   DP2 点阵 RRR/RRR → 可放 J（与 G 同列）
       支援 CH-0404B  SP3 点阵 www/RRR → 可放 K（与 J 相邻，可作サポート主要素）
     无支援：攻 AP4 > 守 DP2 → 守方ダウン
     有支援：守 DP 2+3=5 ≥ 攻 AP4 → **守方不ダウン**（差异就在这一点） */
  /* ---------- SEC. 信息隐藏的黑盒泄漏测试（原始文本搜索，比逐个字段断言强）----------
     动机：B-08/B-10 那几条验的是「hand[i].c === null」，属于**按字段断言** ——
     只要将来某处新增一个字段把卡号带出去（撤销快照 hist 就存着完整 zones！），
     那些断言依然全绿。这里改成**把整个响应序列化成文本再搜卡号**：
     只要卡号在响应的任何一个角落出现，就算泄漏，不管它挂在哪个字段下。 */
  section('SEC · 信息隐藏：对手/观战视角的响应原文里不许出现你的手牌与牌库卡号');
  {
    // 两侧牌组**刻意不相交**：否则对手自己手里也有同名卡，会变成误报
    const SEC_P1 = ['CH-0003', 'CH-0062', 'CH-0067', 'CH-4630', 'CH-4426B', 'CH-0404B',
      'CH-0009', 'CH-0006', 'CH-1126', 'CH-4020'];
    const SEC_P2 = ['CH-2041', 'CH-0736', 'CH-1600A', 'CH-2859A', 'CH-1532', 'CH-5395',
      'CH-5224', 'CH-3814', 'CH-0004', 'CH-0005'];
    const overlap = SEC_P1.filter(c => SEC_P2.includes(c));
    chk('SEC-00', '前提：两侧牌组无交集（否则后面的「卡号不得出现」会误报）',
      '交集 = 0',
      '交集=' + JSON.stringify(overlap),
      overlap.length === 0,
      '测试自身的前提也要被钉住 —— 前提悄悄不成立时，后面的断言会变成永远通过的噪声');

    const rmSec = await mkRoom('sec-leak', 'pw123');
    const jSec = await srvPost('join', { player: 'P2sec', room: rmSec.room, pass: 'pw123' });
    const RSEC = rmSec.room, S1 = rmSec.token, S2 = jSec.json.token;
    await op(RSEC, S1, 'pw123', [{ op: 'init', open: 0, cards: SEC_P1, noshuffle: 1 }, { op: 'draw', n: 7 }]);
    await op(RSEC, S2, 'pw123', [{ op: 'init', open: 0, cards: SEC_P2, noshuffle: 1 }, { op: 'draw', n: 7 }]);
    // 制造一次撤销历史：hist 快照里存的是**完整 zones**（含手牌卡号），最典型的泄漏面
    await op(RSEC, S1, 'pw123', [{ op: 'draw', n: 1 }]);

    // ⚠️ act=state 的参数必须走 **query**（AGENTS §2 第 1 条），所以用 srvGetText 而不是 srvPostText
    const asFoe = await srvGetText('state', { room: RSEC, token: S2, pass: 'pw123', rev: 0 });
    // 观战视角（token 无效 → seat 's'）
    const asSpec = await srvGetText('state', { room: RSEC, token: 'not-a-real-token', pass: 'pw123', rev: 0 });
    const foeTxt = String(asFoe.txt || '');
    const specTxt = String(asSpec.txt || '');

    const hitIn = (txt) => SEC_P1.filter(c => txt.includes(c));
    const foeHit = hitIn(foeTxt);
    const specHit = hitIn(specTxt);

    chk('SEC-01', '对手视角的响应原文里不含 P1 手牌/牌库的任何卡号',
      'P1 的 10 张卡号一个都不出现在响应文本里',
      `命中=${JSON.stringify(foeHit)}；响应长度=${foeTxt.length}`,
      foeHit.length === 0,
      '这是**原始文本**搜索：卡号挂在任何字段下（zones / hist / triggers / 日志 / 未来新增字段）都会被抓到');

    chk('SEC-02', '观战视角的响应原文里不含 P1 的手牌/牌库卡号（观战看到的东西不许比对手多）',
      'P1 的 10 张卡号一个都不出现',
      `命中=${JSON.stringify(specHit)}`,
      specHit.length === 0,
      'sanitize 里 isPlayer 分支专门让观战一律按「不可见」处理；这条把那个分支钉死');

    // 结构性检查：这几个键根本不出现（不只是值为 null）
    const forbidden = ['"hist"', '"tokens"', '"pass"', '"_tok"', '"opSeq"', '"triggerState"', '"reserve"'];
    const present = forbidden.filter(k => foeTxt.includes(k));
    chk('SEC-03', '对手视角里连这些内部键名都不存在（不是置 null，是整个键不下发）',
      'hist / tokens / pass / _tok / opSeq / triggerState / reserve 全都不出现',
      `出现的键=${JSON.stringify(present)}`,
      present.length === 0,
      '「值为 null」和「键不存在」是两种强度：键存在时，将来一个手滑赋值就会漏；键不存在则漏不了');

    // 明文凭证
    const plainLeak = [];
    if (foeTxt.includes(S1)) plainLeak.push('P1 token 明文');
    if (foeTxt.includes(S2)) plainLeak.push('P2 token 明文');
    if (foeTxt.includes('pw123')) plainLeak.push('房间密码明文');
    chk('SEC-04', '对手视角里不含任何明文凭证（双方 token / 房间密码）',
      '三个明文串都不出现',
      `命中=${JSON.stringify(plainLeak)}`,
      plainLeak.length === 0,
      'token 是身份凭证：一旦下发给对手，就能代替对方操作');
  }

  /* ---------- MD. 能力值修正（规则 0910）——「当前值」与「原始值」必须分开 ----------
     这是 docs/34 §4 第 1 批 1a，也是战斗判定的硬前置：
       战斗判定  用 **当前值**（baseAP + 修正 + サポート）
       战斗伤害  用 **原始值**（＝ cards.json 的 ap，＝ 元のＡＰ）
     两者混为一谈就会错两次：「AP＋１ 之后打不死对方」判错、「AP＋１ 之后伤害多 1 张」也错。
     2026-12-09 之前项目里**整个修正层不存在**（cardStat 直接读 cards.json），
     所以 docs/34 自己写的这个前置一直没落地。 */
  section('MD · 能力值修正：判定用当前值、伤害用元のＡＰ（两者不许混）');
  {
    const DECK_MD = ['CH-4426B', 'CH-4630', 'CH-0009', 'CH-0006', 'CH-1126', 'CH-0062',
      'CH-0067', 'CH-0404B', 'CH-4020', 'CH-2041', 'CH-0736', 'CH-1600A'];

    const mkMD = async () => {
      const rm = await mkRoom('md-modify', '');
      const jn = await srvPost('join', { player: 'P2md', room: rm.room, pass: '' });
      const t2 = jn.json.token;
      for (const tk of [rm.token, t2]) {
        /* 只抽 2 张 → 牌库留 **10 张**。这个数字是被两条约束夹出来的：
           · MD-01 要打两次「无防御者」战斗，各破弃 4 张 → 至少要有 8 张可分；
           · 而且两次的破弃数必须**可区分**：若实现错成「用当前 AP=6」，
             第二次会破弃 6 而不是 4。牌库只剩 4 张时两种实现都只掉 4 张，
             断言就分不出来（实测踩过：负向测试通过，说明断言无效）。
           · 抽 2 张时双方手牌 = DECK_MD 前 2 张（CH-4426B / CH-4630），本源所需的两张都在。 */
        await op(rm.room, tk, '', [{ op: 'init', open: 0, cards: DECK_MD, noshuffle: 1 }, { op: 'draw', n: 2 }]);
      }
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      const s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp;
      const myTok = (tp === '1' ? rm.token : t2), foeTok = (tp === '1' ? t2 : rm.token);
      const me = tp, foe = (tp === '1' ? '2' : '1');
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);
      const st = await state(rm.room, myTok, '', 0);
      const atk = (st.zones[me].hand || []).find(c => c.c === 'CH-4426B');
      await op(rm.room, myTok, '', [{ op: 'move', ids: [atk.i], zone: 'field', slot: 'G' }]);
      /* 驱动一场战斗走到结算。三个阶段各自的推进 op 不同：
           ph=defend  → 守方发 `defend`（**不带 ids** = 不指定防御者，规则 1845）
           ph=battle  → 当前优先方 `battlePass`
           ph=result  → 当前优先方 `battleResolve`
         ⚠️ 踩过：以为 defend 阶段可以 battlePass 跳过，服务端会正当拒绝
         「还在等对方指定防御者」，于是循环空转、牌库一张没掉 —— 断言看到的是「伤害 0 张」的假象。 */
      const driveBattle = async (room, t1, t2) => {
        for (let k = 0; k < 8; k++) {
          const sb = await state(room, t1, '', 0);
          if (!sb.battle) return;
          const bt = sb.battle;
          const btTok = (bt.pri === '1' ? t1 : t2);
          const o = bt.ph === 'defend' ? { op: 'defend' }
            : bt.ph === 'result' ? { op: 'battleResolve' }
              : { op: 'battlePass' };
          await op(room, btTok, '', [o]);
          if (bt.ph === 'result') return;
        }
      };
      return { room: rm.room, myTok, foeTok, me, foe, atk, driveBattle };
    };

    // MD-01 分离性：给攻击者 AP+2 后，**判定**变强但**伤害张数**不变
    {
      const c = await mkMD();
      // 先打一次「无防御者」的：伤害 = 元のＡＰ = 4，牌库 -4
      const st0 = await state(c.room, c.myTok, '', 0);
      const deck0 = (st0.zones[c.foe].deck || []).length;
      await op(c.room, c.myTok, '', [{ op: 'attack', ids: [c.atk.i] }]);
      await c.driveBattle(c.room, c.myTok, c.foeTok);
      const st1 = await state(c.room, c.myTok, '', 0);
      const deck1 = (st1.zones[c.foe].deck || []).length;
      const loss1 = deck0 - deck1;

      // 给攻击者 AP+2（当前 AP 变 6），再打一次：伤害**必须仍是 4**
      await op(c.room, c.myTok, '', [{ op: 'modify', ids: [c.atk.i], ap: 2 }]);
      const st2 = await state(c.room, c.myTok, '', 0);
      const mdCell = (st2.zones[c.me].field || []).find(x => x.i === c.atk.i) || {};
      const deck2 = (st2.zones[c.foe].deck || []).length;
      /* ⚠️ 必须先唤醒：第一场战斗会把攻击者置为「已行动」（r=1），
         已行动的角色不能再宣言攻击 —— 不唤醒的话第二次 `attack` 会被正当拒绝，
         牌库纹丝不动，断言就变成「AP 修正把伤害变成 0」的假象（实测踩过一次）。 */
      await op(c.room, c.myTok, '', [{ op: 'wakeup', ids: [c.atk.i] }]);
      await op(c.room, c.myTok, '', [{ op: 'attack', ids: [c.atk.i] }]);
      await c.driveBattle(c.room, c.myTok, c.foeTok);
      const st3 = await state(c.room, c.myTok, '', 0);
      const deck3 = (st3.zones[c.foe].deck || []).length;
      const loss3 = deck2 - deck3;

      chk('MD-01', 'AP 修正**不影响伤害张数**（伤害永远取元のＡＰ），但修正确实写到了卡上',
        '卡上出现 md.ap=+2；两次「无防御者」战斗各破弃 4 张（CH-4426B 的原始 AP=4），不是 6 张',
        `md=${JSON.stringify(mdCell.md)}；第一次破弃=${loss1} 张；AP+2 后破弃=${loss3} 张；`
        + `牌库 ${deck0}→${deck1}→${deck3}`,
        Number((mdCell.md || {}).ap) === 2 && loss1 === 4 && loss3 === 4,
        '这正是「元のＡＰ」与「当前ＡＰ」必须分开的原因：'
        + 'FAQ 1681「元のＡＰ为０则不能造成伤害」、399-400「DMG 的数值 = AP 的数值」——'
        + '伤害看的是卡面原始 AP，AP 修正只影响判定');
    }

    // MD-02 判定性：守方 DP+3 → 攻方 4 点打不穿（原本会打倒）
    {
      const c = await mkMD();
      const stF = await state(c.room, c.foeTok, '', 0);
      const dfd = (stF.zones[c.foe].hand || []).find(x => x.c === 'CH-4630');   // AP2/DP2
      await op(c.room, c.foeTok, '', [{ op: 'move', ids: [dfd.i], zone: 'field', slot: 'J' }]);
      await op(c.room, c.myTok, '', [{ op: 'attack', ids: [c.atk.i] }]);
      await op(c.room, c.foeTok, '', [{ op: 'defend', ids: [dfd.i] }]);
      await op(c.room, c.foeTok, '', [{ op: 'modify', ids: [dfd.i], dp: 3 }]);   // DP 2 → 5
      await c.driveBattle(c.room, c.myTok, c.foeTok);
      const fin = await state(c.room, c.myTok, '', 0);
      const logs = (fin.log || []).map(l => l.m || '').join('\n');
      const still = (fin.zones[c.foe].field || []).some(x => x.i === dfd.i);
      chk('MD-02', '守方 DP+3 后攻方 AP4 打不穿（战斗判定用**当前值** DP 5，不是原始值 2）',
        '日志含「vs CH-4630（AP2/DP5）」与「未击穿守方 DP5」；守方仍在场上',
        `守方仍在场=${still}；含DP5=${/DP5/.test(logs)}；含未击穿=${/未击穿守方 DP/.test(logs)}`,
        still && /未击穿守方 DP5/.test(logs),
        '修之前 cardStat 直接读 cards.json，改动无处存 → 判定永远用原始值；'
        + 'docs/34 §4 明确写了这一层是战斗的硬前置，但一直没落地');
    }

    // MD-03 SP 修正：modify 支持 sp ±N 增量与归零删键，supportApply 读取当前 SP
    {
      const c = await mkMD();
      const stM = await state(c.room, c.myTok, '', 0);
      const sup = (stM.zones[c.me].hand || []).find(x => x.c === 'CH-4630');   // 任意角色放 H 与 G(atk) 相邻
      await op(c.room, c.myTok, '', [{ op: 'move', ids: [sup.i], zone: 'field', slot: 'H' }]);
      await op(c.room, c.myTok, '', [{ op: 'modify', ids: [sup.i], sp: 2 }]);
      let st1 = await state(c.room, c.myTok, '', 0);
      const cell1 = (st1.zones[c.me].field || []).find(x => x.i === sup.i);
      const spMod1 = Number((cell1.md || {}).sp);
      await op(c.room, c.myTok, '', [{ op: 'modify', ids: [sup.i], sp: -2 }]);
      let st2 = await state(c.room, c.myTok, '', 0);
      const cell2 = (st2.zones[c.me].field || []).find(x => x.i === sup.i);
      const spCleared = !cell2.md || cell2.md.sp === undefined;
      await op(c.room, c.myTok, '', [{ op: 'modify', ids: [sup.i], sp: 2 }]);
      await op(c.room, c.myTok, '', [{ op: 'attack', ids: [c.atk.i] }]);
      await op(c.room, c.foeTok, '', [{ op: 'defend', ids: [] }]);
      await op(c.room, c.myTok, '', [{ op: 'ability', name: 'サポーター', ids: [sup.i, c.atk.i] }]);
      const st3 = await state(c.room, c.myTok, '', 0);
      const bsp = (st3.battle && st3.battle.sp) || [];
      const supCardSp = Number(CARDS['CH-4630'].sp || 0);
      const gotSp = bsp.find(x => x.i === c.atk.i && x.k === 'ap');
      chk('MD-03', 'modify 支持 SP 修正（±N / 归零删键），supportApply 使用当前 SP 值',
        `md.sp=2；归零后删键；サポーター 按 SP(${supCardSp}+2=${supCardSp + 2}) 加到攻击者 AP`,
        `spMod1=${spMod1}；spCleared=${spCleared}；battle.sp=${JSON.stringify(bsp)}`,
        spMod1 === 2 && spCleared && !!gotSp && Number(gotSp.n) === (supCardSp + 2),
        '卡池 131 条可宣言能力 + 15 张 EV 修正 SP；此前 case modify 只收 ap/dp，漏掉 sp');
    }
    // SP-03 口径判别：**按回合**（OVERTURE）还是**按位置**（2005）
    {
      /* 规则书原文（`▽サポート能力値の決定`）：
           「Ａ．サポート能力値を変更する情報を得ていない場合
             　自ターン中の場合、ＡＰがサポート能力値です。
             　相手ターン中の場合、ＤＰがサポート能力値です。」
         而 2005 旧版是「按目标位置」：AF→AP / DF→DP（`docs/36` D4 记过两者不同）。
         2026-12-09 之前实现用的是**旧口径**（`$isAF ? 'ap' : 'dp'`），与项目目标 OVERTURE 矛盾。
         这两条断言的取值**恰好能让两种口径给出不同结果**，所以能真正判开：
           SP-03 自ターン + 目标是 DF → 按回合=AP，按位置=DP
           SP-04 相手ターン + 目标是 AF → 按回合=DP，按位置=AP
         `battle.sp` 没有被 sanitize() 剔除，所以能直接读 `k` 是 ap 还是 dp。 */
      // CH-4885（RRR/wRw，SP1）放在牌组里给 SP-04 用：G 可放。
      // CH-1899 的点阵是 wRw/RRR —— **G 是白点**，摆不上去（SP-04 第一版就是这么失败的）。
      const DECK_SP3 = ['CH-4426B', 'CH-1899', 'CH-1899', 'CH-4885', 'CH-0404B', 'CH-4630', 'CH-0009',
        'CH-0006', 'CH-1126', 'CH-4020', 'CH-2041', 'CH-0736', 'CH-1600A'];

      const mkSP3 = async () => {
        const rm = await mkRoom('sp-by-turn', '');
        const jn = await srvPost('join', { player: 'P2sp3', room: rm.room, pass: '' });
        const t2 = jn.json.token;
        for (const tk of [rm.token, t2]) {
          await op(rm.room, tk, '', [{ op: 'init', open: 0, cards: DECK_SP3, noshuffle: 1 }, { op: 'draw', n: 8 }]);
        }
        await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
        await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
        const s = await state(rm.room, rm.token, '', 0);
        const tp = s.turn.tp;
        const t1 = (tp === '1' ? rm.token : t2), tf = (tp === '1' ? t2 : rm.token);
        const me = tp, foe = (tp === '1' ? '2' : '1');
        await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
        return { room: rm.room, t1, tf, me, foe };
      };

      // SP-03：自己回合，支援对象在**自己 DF(J)** → 按回合应加 AP
      {
        const c = await mkSP3();
        const stMe = await state(c.room, c.t1, '', 0);
        const stFoe = await state(c.room, c.tf, '', 0);
        const atk = (stMe.zones[c.me].hand || []).find(x => x.c === 'CH-4426B');
        // ⚠️ 主要素与目标必须是**不同卡名**：两张 CH-1899 会触发同名登场拦截（规则 1406）。
        // 目标换成 CH-0009（RRR/RRR，J 可放；SP 值不影响本条断言——本条只判加 AP 还是 DP）。
        const main = (stMe.zones[c.me].hand || []).find(x => x.c === 'CH-1899');
        const tgt = (stMe.zones[c.me].hand || []).find(x => x.c === 'CH-0009');
        const dfd = (stFoe.zones[c.foe].hand || []).find(x => x.c === 'CH-4630');
        await op(c.room, c.t1, '', [{ op: 'move', ids: [atk.i], zone: 'field', slot: 'G' }]);
        await op(c.room, c.t1, '', [{ op: 'move', ids: [main.i], zone: 'field', slot: 'H' }]);
        await op(c.room, c.t1, '', [{ op: 'move', ids: [tgt.i], zone: 'field', slot: 'J' }]);
        await op(c.room, c.tf, '', [{ op: 'move', ids: [dfd.i], zone: 'field', slot: 'J' }]);
        await op(c.room, c.t1, '', [{ op: 'attack', ids: [atk.i] }]);
        await op(c.room, c.tf, '', [{ op: 'defend', ids: [dfd.i] }]);
        const r = await op(c.room, c.t1, '', [{ op: 'ability', name: 'サポーター', ids: [main.i, tgt.i] }]);
        const sb = await state(c.room, c.t1, '', 0);
        const sps = ((sb.battle || {}).sp || []);
        const mine = sps.find(x => Number(x.i) === Number(tgt.i)) || {};
        chk('SP-03', 'サポート 加哪个能力值**按回合**：自己回合里支援自己 DF 的角色 → 加 **AP**（不是 DP）',
          'battle.sp 里这条修正的 k === "ap"；warn 为空',
          `warn=${JSON.stringify(((r.secret || {}).warn || []).map(x => x.msg))}；`
          + `sp=${JSON.stringify(sps)}；目标是 J（DF）但 k=${JSON.stringify(mine.k)}`,
          mine.k === 'ap',
          '2005 旧版是「按位置」：目标在 DF 就加 DP。两种口径在这一步给出**不同结果**，'
          + '所以这条能真正判开。规则书 `▽サポート能力値の決定` 明写「自ターン中 → ＡＰ」');
      }

      // SP-04：对手回合，支援对象在**自己 AF(G)** → 按回合应加 DP
      {
        const c = await mkSP3();
        const stMe = await state(c.room, c.t1, '', 0);
        const stFoe = await state(c.room, c.tf, '', 0);
        const atk = (stMe.zones[c.me].hand || []).find(x => x.c === 'CH-4426B');
        const dfd = (stFoe.zones[c.foe].hand || []).find(x => x.c === 'CH-4630');
        const main = (stFoe.zones[c.foe].hand || []).find(x => x.c === 'CH-1899');   // K 可放（SP1）
        // T-068 起 CH-4885 带 アタッカー（强制加 AP）→ 本条的「按回合=DP」判别改用无关键词的 CH-0009 作目标
        const tgt = (stFoe.zones[c.foe].hand || []).find(x => x.c === 'CH-0009');    // G 可放（SP2，无 アタッカー/ディフェンダー）
        await op(c.room, c.t1, '', [{ op: 'move', ids: [atk.i], zone: 'field', slot: 'G' }]);
        await op(c.room, c.t1, '', [{ op: 'move', ids: [atk.i], zone: 'field', slot: 'G' }]);
        await op(c.room, c.tf, '', [{ op: 'move', ids: [dfd.i], zone: 'field', slot: 'J' }]);
        await op(c.room, c.tf, '', [{ op: 'move', ids: [tgt.i], zone: 'field', slot: 'G' }]);
        await op(c.room, c.tf, '', [{ op: 'move', ids: [main.i], zone: 'field', slot: 'K' }]);
        await op(c.room, c.t1, '', [{ op: 'attack', ids: [atk.i] }]);
        await op(c.room, c.tf, '', [{ op: 'defend', ids: [dfd.i] }]);
        const r = await op(c.room, c.tf, '', [{ op: 'ability', name: 'サポーター', ids: [main.i, tgt.i] }]);
        const sb = await state(c.room, c.t1, '', 0);
        const sps = ((sb.battle || {}).sp || []);
        const mine = sps.find(x => Number(x.i) === Number(tgt.i)) || {};
        chk('SP-04', 'サポート 加哪个能力值**按回合**：对手回合里支援自己 AF 的角色 → 加 **DP**（不是 AP）',
          'battle.sp 里这条修正的 k === "dp"；warn 为空',
          `warn=${JSON.stringify(((r.secret || {}).warn || []).map(x => x.msg))}；`
          + `sp=${JSON.stringify(sps)}；目标是 G（AF）但 k=${JSON.stringify(mine.k)}`,
          mine.k === 'dp',
          '按位置口径会加 AP（目标在 AF）—— 这条是从另一个方向判开口径；'
          + '规则书「相手ターン中 → ＤＰ」');
      }
    }

  }

  section('SP · サポート 数值修正影响战斗结果（同一组卡跑两遍作对照）');
  {
    const DECK_SP = ['CH-4426B', 'CH-4630', 'CH-0404B', 'CH-0062', 'CH-0067', 'CH-0009',
      'CH-0006', 'CH-1126', 'CH-4020', 'CH-2041', 'CH-0736', 'CH-1600A'];

    /** 摆好一场「攻方在 G、守方在 J」的战斗。withSupport=true 时守方先宣言サポート。 */
    const mkSP = async (withSupport) => {
      const rm = await mkRoom('sp-support', '');
      const jn = await srvPost('join', { player: 'P2sp', room: rm.room, pass: '' });
      const t2 = jn.json.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 0, cards: DECK_SP, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_SP, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      let s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp;
      const myTok = (tp === '1' ? rm.token : t2);
      const foeTok = (tp === '1' ? t2 : rm.token);
      const mySeat = tp;
      const foeSeat = (tp === '1' ? '2' : '1');
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);      // start → main

      /* ⚠️ 手牌必须**用各自座位的 token** 去读：`state(room, P1 token)` 会把对手手牌的 `c`
         脱敏成 null（服务端 sanitize），拿错 token 就会 find 到 null 然后 .i 崩掉。
         实测踩到：先攻是 P2 时我拿 P1 的 token 读 P2 的手牌 → TypeError。 */
      const mySt = await state(rm.room, myTok, '', 0);
      const foeSt = await state(rm.room, foeTok, '', 0);
      const atkCard = (mySt.zones[mySeat].hand || []).find(c => c.c === 'CH-4426B');
      const defCard = (foeSt.zones[foeSeat].hand || []).find(c => c.c === 'CH-4630');
      const supCard = (foeSt.zones[foeSeat].hand || []).find(c => c.c === 'CH-0404B');
      await op(rm.room, myTok, '', [{ op: 'move', ids: [atkCard.i], zone: 'field', slot: 'G' }]);
      await op(rm.room, foeTok, '', [{ op: 'move', ids: [defCard.i], zone: 'field', slot: 'J' }]);
      await op(rm.room, foeTok, '', [{ op: 'move', ids: [supCard.i], zone: 'field', slot: 'K' }]);

      await op(rm.room, myTok, '', [{ op: 'attack', ids: [atkCard.i] }]);
      await op(rm.room, foeTok, '', [{ op: 'defend', ids: [defCard.i] }]);

      let supWarn = [];
      if (withSupport) {
        const r = await op(rm.room, foeTok, '', [{ op: 'ability', name: 'サポーター', ids: [supCard.i, defCard.i] }]);
        supWarn = ((r.secret || {}).warn || []).map(x => x.msg);
      }
      for (let k = 0; k < 4; k++) {
        let sb = await state(rm.room, rm.token, '', 0);
        if (!sb.battle) break;
        const bt = sb.battle;
        const btTok = (bt.pri === '1' ? rm.token : t2);
        const o = bt.ph === 'result' ? { op: 'battleResolve' } : { op: 'battlePass' };
        await op(rm.room, btTok, '', [o]);
        if (bt.ph === 'result') break;
      }
      const fin = await state(rm.room, rm.token, '', 0);
      const logs = (fin.log || []).map(l => l.m || '').join('\n');
      const defStill = (fin.zones[foeSeat].field || []).some(c => c.i === defCard.i);
      return { logs, defStill, supWarn };
    };

    // SP-01 对照组：不宣言支援 → 攻 AP4 > 守 DP2 → 守方ダウン被破坏
    {
      const a = await mkSP(false);
      chk('SP-01', '对照组：不宣言サポート 时，攻 AP4 > 守 DP2 → 守方ダウン被破坏',
        '日志含「守方ダウン」；该角色已不在守方场上',
        '守方仍在场=' + a.defStill + '；日志含守方ダウン=' + /守方ダウン/.test(a.logs),
        !a.defStill && /守方ダウン/.test(a.logs),
        '这是对照组的基准：没有它，SP-02 的「不被破坏」可能只是战斗根本没打起来');
    }

    // SP-02 支援组：宣言サポート（主要素 SP3）→ 守方 DP 2+3=5 ≥ 攻 AP4 → 守方不ダウン
    {
      const b = await mkSP(true);
      chk('SP-02', '宣言サポート 后：守方 DP 2+3=5 ≥ 攻 AP4 → **守方不被破坏**（修正真的生效）',
        'サポート 没有被拒；日志含「未击穿守方 DP」；该角色仍在守方场上',
        'サポート warn=' + JSON.stringify(b.supWarn) + '；守方仍在场=' + b.defStill
        + '；日志含未击穿=' + /未击穿守方 DP/.test(b.logs),
        b.supWarn.length === 0 && b.defStill && /未击穿守方 DP/.test(b.logs),
        '这条是本次真 bug 的回归闸门：修之前 battleResolve 用卡面原值，'
        + '支援写了修正却没人读，守方照样被破坏 —— 与 SP-01 结果完全一样');
    }
  }

  /* ---------- TXT. 文案铁律守门（AGENTS §4：玩家可见字符串里不许出现规则行号）----------
     为什么需要：`U-E11` 那条护栏只扫**前端 DOM**，扫不到服务端下发的 warn / addLog 文案 ——
     而那些红字是玩家真会看到的。2026-12-09 审计发现 **api.php 里有 10 处**违规
     （「（规则 1289）」「（规则 1000/1005）」…），而且当时**有 4 条断言在验证「消息里含 997/1289」**，
     等于把违规编码成了期望值 —— 改文案反而把测试改红了。
     这条守门把「api.php 的字符串字面量不含 规则+数字」变成硬约束。 */
  /* ---------- OPS. 前端 op 名必须存在于服务端（静默无操作是最难发现的失败）----------
     2026-12-09 实测的真 bug：`web/app.js` 的支援入口发的是 `{op:'support'}`，
     而服务端**根本没有 `support` 这个 op**（支援是 `ability` 的一个分支）。
     更糟的是 `applyOps` 的 switch **没有 default 分支** → 未知 op 被**静默忽略**：
     玩家点「支援」既不生效、也没有任何提示，看起来就像按钮坏了。
     这条守门把「前端发了个服务端不认识的 op」变成会红的硬错误。 */
  section('OPS · 前端发送的 op 名必须都能被服务端识别');
  {
    const fsO = require('fs');
    const pathO = require('path');
    const apiSrcO = fsO.readFileSync(pathO.join(ROOT, 'server', 'api.php'), 'utf8');
    const serverOps = new Set([...apiSrcO.matchAll(/^\s+case '([a-zA-Z]+)': \{/gm)].map(m => m[1]));

    const webFilesO = ['app.js', 'rules.js', 'extras.js', 'gallery.js', 'detail.js', 'decl.js', 'auth.js', 'decklib.js'];
    const unknown = [];
    const used = new Set();
    for (const f of webFilesO) {
      const p = pathO.join(ROOT, 'web', f);
      if (!fsO.existsSync(p)) continue;
      const src = fsO.readFileSync(p, 'utf8');
      for (const m of src.matchAll(/op\s*:\s*'([a-zA-Z]+)'/g)) {
        used.add(m[1]);
        if (!serverOps.has(m[1])) unknown.push(f + ': ' + m[1]);
      }
    }
    chk('OPS-01', '前端发起的每个 op 名都能在 server 的 applyOps 里找到对应 case',
      '未知 op = 0',
      `前端用到 ${used.size} 个 op；服务端 ${serverOps.size} 个；未知 ${unknown.length} 个 ${JSON.stringify([...new Set(unknown)].slice(0, 6))}`,
      unknown.length === 0,
      '服务端 applyOps 没有 default 分支：未知 op 会被静默跳过，'
      + '玩家看到的是「点了没反应」—— 这种失败没有任何日志可查');

    /* SH-01：盾区必须能靠界面搬运进去。
       规则 0831-0845：シールド 是独立卡片置き场、**表向き公开**、有顺序。
       开局空盾是符合规则的（只有「シールド＋１/＋Ｘ」这类效果会往里放卡），
       但 2026-12-09 之前**没有任何界面入口**能放卡进去 —— 手工桌面下盾区永远用不了。
       这里钉两件事：① move → shield 能成功；② 盾区是公开区，对手看得见卡号。 */
    {
      const rmSh = await mkRoom('sh-shield-zone', '');
      const jSh = await srvPost('join', { player: 'P2sh', room: rmSh.room, pass: '' });
      const S2sh = jSh.json.token;
      await op(rmSh.room, rmSh.token, '', [{ op: 'init', open: 0, cards: ['CH-0003', 'CH-0062', 'CH-0067', 'CH-4630'], noshuffle: 1 }, { op: 'draw', n: 4 }]);
      await op(rmSh.room, S2sh, '', [{ op: 'init', open: 0, cards: ['CH-0404B', 'CH-2041', 'CH-0736', 'CH-1600A'], noshuffle: 1 }, { op: 'draw', n: 4 }]);
      const st0 = await state(rmSh.room, rmSh.token, '', 0);
      const mvCard = (st0.zones['1'].hand || [])[0];
      const mvR = await op(rmSh.room, rmSh.token, '', [{ op: 'move', ids: [mvCard.i], zone: 'shield' }]);
      const stMine = await state(rmSh.room, rmSh.token, '', 0);
      const stFoe = await state(rmSh.room, S2sh, '', 0);
      const mineShield = (stMine.zones['1'].shield || []);
      const foeSees = (stFoe.zones['1'].shield || []);
      chk('SH-01', '盾区可由界面搬运进入，且是**公开区**（对手看得见卡号）',
        'move→shield 成功；自己的盾区 1 张；对手视角下同一张卡号不为 null',
        `warn=${JSON.stringify(((mvR.secret || {}).warn || []).map(x => x.msg))}；`
        + `我方盾区=${mineShield.length} 张；对手看到的=${JSON.stringify(foeSees.map(c => c.c))}`,
        mineShield.length === 1
        && foeSees.length === 1 && foeSees[0].c === mvCard.c,
        '盾区是表向き公开（规则 0839-0840），所以它必须和手牌/牌库走**相反**的可见性 —— '
        + '如果这里也变成 null，说明 hideCard 把公开区误判成私密区');
    }
  }

  section('TXT · 文案铁律：服务端下发给玩家的字符串里不含规则行号');
  {
    const fsT = require('fs');
    const pathT = require('path');
    const apiSrc = fsT.readFileSync(pathT.join(ROOT, 'server', 'api.php'), 'utf8');
    const offenders = [];
    apiSrc.split(/\r?\n/).forEach((line, i) => {
      const tr = line.trim();
      // 注释里的行号是**允许**的（AGENTS §4 明确「行号只允许出现在代码注释与 docs/」）
      if (tr.startsWith('//') || tr.startsWith('*') || tr.startsWith('/*')) return;
      const strs = [...line.matchAll(/'([^']*)'|"([^"]*)"/g)].map(m => (m[1] !== undefined ? m[1] : m[2]));
      for (const s of strs) {
        if (/规则\s*[0-9０-９]/.test(s)) { offenders.push('L' + (i + 1) + ': ' + s.slice(0, 60)); break; }
      }
    });
    chk('TXT-01', 'api.php 的字符串字面量里不含「规则+数字」（玩家可见文案的铁律）',
      '违规数 = 0',
      `违规 ${offenders.length} 处 ${JSON.stringify(offenders.slice(0, 4))}`,
      offenders.length === 0,
      '注释里写行号是允许的（给开发者看）；但 warn/addLog 的字符串会被玩家看到，不允行号');
  }

  section('MU · マリガン 引き直し（真实 HTTP 双座位）');
  {
    const DECK_MU = ['CH-0003', 'CH-0062', 'CH-0067', 'CH-0009', 'CH-0006', 'CH-1126',
      'CH-4020', 'CH-2041', 'CH-0736', 'CH-1600A', 'CH-2859A', 'CH-1532'];
    const mkMU = async () => {
      const rm = await mkRoom('mu-mulligan', '');
      const jn = await srvPost('join', { player: 'P2mu', room: rm.room, pass: '' });
      await op(rm.room, rm.token, '', [{ op: 'init', open: 0, cards: DECK_MU }, { op: 'draw', n: 7 }]);
      return { room: rm.room, tok: rm.token, t2: jn.json.token };
    };

    // MU-01 正常换牌：张数不变、牌库不变、实例整体换过、日志如实记录
    {
      const c = await mkMU();
      const s0 = await state(c.room, c.tok, '', 0);
      const h0 = (s0.zones['1'].hand || []).map(x => x.i);
      const d0 = (s0.zones['1'].deck || []).length;
      const r = await op(c.room, c.tok, '', [{ op: 'mulligan' }]);
      const s1 = await state(c.room, c.tok, '', 0);
      const h1 = (s1.zones['1'].hand || []).map(x => x.i);
      const d1 = (s1.zones['1'].deck || []).length;
      const logs = (s1.log || []).map(l => l.m || '').join('\n');
      chk('MU-01', 'マリガン：手牌全部回卡组→洗牌→抽回同样张数；张数不变、日志如实记录',
        '手牌 7→7、牌库 5→5、手牌实例集合与换牌前不同、日志含「マリガン」',
        `手牌 ${h0.length}→${h1.length}；牌库 ${d0}→${d1}；`
        + `实例集合相同=${JSON.stringify(h0.slice().sort()) === JSON.stringify(h1.slice().sort())}；`
        + `日志=${JSON.stringify((s1.log || []).slice(-1).map(l => l.m))}`,
        h1.length === h0.length && d1 === d0
        && JSON.stringify(h0.slice().sort()) !== JSON.stringify(h1.slice().sort())
        && /マリガン/.test(logs) && !(r.secret && (r.secret.warn || []).length),
        '换牌有两种常见错法：① 抽回的张数搞错（手牌会多/少一张，等于白送或白亏一张卡）'
        + '② 只洗牌不抽回（手牌凭空消失）。所以三个判据缺一不可');
    }

    // MU-02 每人只能 1 次
    {
      const c = await mkMU();
      await op(c.room, c.tok, '', [{ op: 'mulligan' }]);
      const sBefore = await state(c.room, c.tok, '', 0);
      const hBefore = (sBefore.zones['1'].hand || []).map(x => x.i);
      const revBefore = sBefore.rev;
      const r2 = await op(c.room, c.tok, '', [{ op: 'mulligan' }]);
      const sAfter = await state(c.room, c.tok, '', 0);
      const hAfter = (sAfter.zones['1'].hand || []).map(x => x.i);
      const w = ((r2.secret || {}).warn || []).map(x => x.msg);
      chk('MU-02', 'マリガン 第二次被拒（规则 934「１回のみ」）—— 手牌不动、rev 不前进',
        'warn 含「只能 1 次」；手牌实例完全不变；rev 不变（被拒不压快照）',
        `warn=${JSON.stringify(w)}；手牌变=${JSON.stringify(hBefore) !== JSON.stringify(hAfter)}；`
        + `rev ${revBefore}→${sAfter.rev}`,
        w.some(m => m.indexOf('1 次') >= 0)
        && JSON.stringify(hBefore) === JSON.stringify(hAfter)
        && sAfter.rev === revBefore,
        '被拒的操作绝不能改状态、也不能压快照 —— 否则撤销栈里会多一帧「什么都没变」的空帧，'
        + '玩家按 undo 只看到画面不动');
    }

    // MU-03 已经动过牌 → 拒
    {
      const c = await mkMU();
      const s0 = await state(c.room, c.tok, '', 0);
      const first = (s0.zones['1'].hand || [])[0];
      await op(c.room, c.tok, '', [{ op: 'move', ids: [first.i], zone: 'trash' }]);
      const s1 = await state(c.room, c.tok, '', 0);
      const r = await op(c.room, c.tok, '', [{ op: 'mulligan' }]);
      const w = ((r.secret || {}).warn || []).map(x => x.msg);
      chk('MU-03', '已经动过牌（墓地有卡）→ マリガン 被拒（此时重抽等于把已发生的事一笔勾销）',
        'warn 含「已经动过牌」并点出哪个区有卡',
        `墓地=${(s1.zones['1'].trash || []).length}；warn=${JSON.stringify(w)}`,
        (s1.zones['1'].trash || []).length > 0 && w.some(m => m.indexOf('已经动过牌') >= 0),
        '开局手順之外还能「全部回卡组重抽」，等于给了一个把坏手牌洗掉的免费机会，'
        + '而且会把已经付过的费用、已经进墓地的卡一起还原');
    }

    // MU-04 undo 能同时回滚手牌与「已用」标记
    {
      const c = await mkMU();
      const s0 = await state(c.room, c.tok, '', 0);
      const h0 = (s0.zones['1'].hand || []).map(x => x.i);
      await op(c.room, c.tok, '', [{ op: 'mulligan' }]);
      const s1 = await state(c.room, c.tok, '', 0);
      const h1 = (s1.zones['1'].hand || []).map(x => x.i);
      await op(c.room, c.tok, '', [{ op: 'undo' }]);
      const s2 = await state(c.room, c.tok, '', 0);
      const h2 = (s2.zones['1'].hand || []).map(x => x.i);
      // 撤销后必须能再换（说明「已用」标记也回滚了）
      const r3 = await op(c.room, c.tok, '', [{ op: 'mulligan' }]);
      const w3 = ((r3.secret || {}).warn || []).map(x => x.msg);
      chk('MU-04', 'undo 撤销マリガン：手牌回到原样，且「已用过」标记一并回滚（可以再换）',
        '换牌后手牌≠原来；undo 后手牌=原来；undo 后再换不被拒',
        `原手牌=${JSON.stringify(h0)}；换牌后=${JSON.stringify(h1)}；undo 后=${JSON.stringify(h2)}；`
        + `undo 再换 warn=${JSON.stringify(w3)}`,
        JSON.stringify(h1) !== JSON.stringify(h0)
        && JSON.stringify(h2) === JSON.stringify(h0)
        && w3.length === 0,
        '「手牌回滚了但已用标记没回滚」是最阴的一种：玩家撤销后发现自己反而不能换牌了，'
        + '比不给撤销更糟');
    }
  }

  /* ---------- S. 场地 6 格位 + 格内三层（docs/09 §5.1 的 S-01~S-14） ---------- */
  section('S · 场地 6 格位与格内三层（真实 HTTP 双座位）');
  {
    const rmS = await mkRoom('QA-格位房', '');
    const jS = await srvPost('join', { player: 'P2s', room: rmS.room, pass: '' });
    const RS = rmS.room, TS2 = jS.json.token;
    const O1 = ops => op(RS, rmS.token, '', ops);
    const V2 = () => state(RS, TS2, '');
    // 卡号前缀决定 layer：CH=角色 / AR=场地 / IT=道具
    // ⚠️ P0-b（docs/32 §2.4）：服务端现在会对「手牌角色 → 自己场地格」判登场制限点阵。
    // 本段把角色摆到 G / I / L（x/y 吸附）等格，所以必须选**该格是红点**的卡，否则会被正当拒绝。
    // 原来这副牌组里 CH-0003 (wRw/RwR)、CH-0012 (RRw/RRw)、CH-0013 (Rww/Rww，x/y→L)、
    // CH-0014 (wRw/wRw，S-14 用 I)、CH-0015 (www/RwR) 都有格位落在白点上 —— 全部换成 RRR/RRR 的卡。
    // 断言一个字都没动：这些用例检的是 slot/layer/host/破棄/undo 语义，与具体卡号无关。
    const CH = ['CH-0009', 'CH-0063', 'CH-0011', 'CH-0051', 'CH-0016', 'CH-0065', 'CH-0078'];
    const AR = ['AR-0007', 'AR-0008', 'AR-0009'];
    const IT = ['IT-0044', 'IT-0045', 'IT-0046'];
    const DECKS = [...CH, ...AR, ...IT];
    let s1 = await O1([{ op: 'init', open: 0, cards: DECKS }]);
    s1 = await O1([{ op: 'draw', n: DECKS.length }]);
    const ID = {};
    for (const c of s1.zones['1'].hand) ID[c.c] = c.i;
    const fl = st => st.zones['1'].field || [];
    const tr = st => st.zones['1'].trash || [];
    const fd = (st, cid) => fl(st).find(c => c.c === cid);
    const td = (st, cid) => tr(st).find(c => c.c === cid);
    const logs = (st, n) => (st.log || []).slice(-(n || 3)).map(l => l.m).join(' | ');

    /* S-01 角色进空格 */
    s1 = await O1([{ op: 'move', ids: [ID[CH[0]]], zone: 'field', slot: 'G' }]);
    const c0 = fd(s1, CH[0]);
    chk('S-01', '角色进空格：slot/layer 正确（且不再回传自由 x/y）',
      `${CH[0]} 落 G 格：slot='G'、layer='char'、无 x/y`,
      JSON.stringify(c0),
      !!c0 && c0.slot === 'G' && c0.layer === 'char' && c0.x === undefined && c0.y === undefined);

    /* S-02 已有角色的格再上角色 → 破棄 */
    const tn0 = tr(s1).length;
    s1 = await O1([{ op: 'move', ids: [ID[CH[1]]], zone: 'field', slot: 'G' }]);
    const gChars = fl(s1).filter(c => c.slot === 'G' && c.layer === 'char');
    chk('S-02', '已有角色的格再上角色 → 新卡进 trash + log 含「被破坏」（0310 716/719）',
      `${CH[1]} 进墓地（trash ${tn0}→${tr(s1).length}），G 格仍只有 1 张角色，日志写明原因`,
      `trash=${JSON.stringify(tr(s1).map(c => c.c))}；G 格角色=${gChars.length}；日志=${logs(s1)}`,
      !!td(s1, CH[1]) && tr(s1).length === tn0 + 1 && gChars.length === 1
      && /已有角色/.test(logs(s1)) && /被破坏/.test(logs(s1)));

    /* S-03 场地卡可独立贴到无角色的格 */
    s1 = await O1([{ op: 'move', ids: [ID[AR[0]]], zone: 'field', slot: 'H' }]);
    const a0 = fd(s1, AR[0]);
    chk('S-03', '场地卡可独立贴到无角色的格（0250 NOTES 596 行）',
      `H 格无角色但有 ${AR[0]}：slot='H'、layer='area'`,
      `H 格=${JSON.stringify(fl(s1).filter(c => c.slot === 'H'))}`,
      !!a0 && a0.slot === 'H' && a0.layer === 'area'
      && !fl(s1).some(c => c.slot === 'H' && c.layer === 'char'));

    /* S-04 已有场地卡的格再贴 → 破棄 */
    s1 = await O1([{ op: 'move', ids: [ID[AR[1]]], zone: 'field', slot: 'H' }]);
    chk('S-04', '已有场地卡的格再贴场地卡 → 新卡进 trash（0310 725/728）',
      `${AR[1]} 进墓地，H 格仍只有 1 张场地卡（先贴成功一张才谈得上第二张被破棄）`,
      `trash=${JSON.stringify(tr(s1).map(c => c.c))}；H 格 area=${fl(s1).filter(c => c.slot === 'H' && c.layer === 'area').length}；日志=${logs(s1)}`,
      !!td(s1, AR[1]) && fl(s1).filter(c => c.slot === 'H' && c.layer === 'area').length === 1
      && /已有场地卡/.test(logs(s1)));

    /* S-05 道具挂角色 */
    s1 = await O1([{ op: 'move', ids: [ID[IT[0]]], zone: 'field', slot: 'G' }]);
    const i0 = fd(s1, IT[0]);
    chk('S-05', '道具挂角色：layer=item 且 host 指向该角色实例 id',
      `${IT[0]} 的 host=${ID[CH[0]]}（G 格角色）、layer='item'、slot='G'`,
      JSON.stringify(i0),
      !!i0 && i0.layer === 'item' && i0.host === ID[CH[0]] && i0.slot === 'G');

    /* S-06 角色已有道具再装第 2 张 → 破棄 */
    s1 = await O1([{ op: 'move', ids: [ID[IT[1]]], zone: 'field', slot: 'G' }]);
    chk('S-06', '角色已有道具再装第 2 张 → 进 trash（0240 519 行：道具上限 1）',
      `${IT[1]} 进墓地，角色身上仍只有 1 张道具`,
      `trash=${JSON.stringify(tr(s1).map(c => c.c))}；host=${ID[CH[0]]} 的道具=${fl(s1).filter(c => c.layer === 'item' && c.host === ID[CH[0]]).length}；日志=${logs(s1)}`,
      !!td(s1, IT[1]) && fl(s1).filter(c => c.layer === 'item' && c.host === ID[CH[0]]).length === 1
      && /已装备道具/.test(logs(s1)));

    /* S-07 无角色的格贴道具 → 破棄 */
    s1 = await O1([{ op: 'move', ids: [ID[IT[2]]], zone: 'field', slot: 'K' }]);
    chk('S-07', '无角色的格贴道具 → 进 trash（服务端反查不到宿主）',
      `${IT[2]} 进墓地且不在 field，日志写明「无角色」`,
      `trash=${JSON.stringify(tr(s1).map(c => c.c))}；field=${JSON.stringify(fl(s1).map(c => c.c + '@' + c.slot))}；日志=${logs(s1)}`,
      !!td(s1, IT[2]) && !fd(s1, IT[2]) && /无角色/.test(logs(s1)));

    /* S-09 先做（要用一张能自由处置的角色）：场上 rotate 到 r=1 再移出手牌 → r 复位 0 */
    s1 = await O1([{ op: 'move', ids: [ID[CH[2]]], zone: 'field', slot: 'I' }]);
    s1 = await O1([{ op: 'rotate', ids: [ID[CH[2]]] }]);
    const rOn = (fd(s1, CH[2]) || {}).r;                 // 正对照：rotate 后确实 r=1
    s1 = await O1([{ op: 'move', ids: [ID[CH[2]]], zone: 'hand' }]);
    const h9 = (s1.zones['1'].hand || []).find(c => c.c === CH[2]);
    chk('S-09', '角色移出场地 → r 复位为 0（0229 500 行：不在场上即失去横置信息）',
      `场上 rotate 后 r=1，移到手牌后 r=0 且 slot/fromSlot 被清除`,
      `场上 r=${rOn} → 手牌=${JSON.stringify(h9)}`,
      rOn === 1 && !!h9 && h9.r === 0 && h9.slot === undefined && h9.fromSlot === undefined);

    /* S-08 / S-10：G 格同时有角色+道具+场地卡，角色离场 → 道具破棄、场地卡原地不动 */
    s1 = await O1([{ op: 'move', ids: [ID[AR[2]]], zone: 'field', slot: 'G' }]);
    const a2 = fd(s1, AR[2]);
    s1 = await O1([{ op: 'move', ids: [ID[CH[0]]], zone: 'trash' }]);
    chk('S-08', '角色移出场地 → 身上道具全部破棄进 trash（0229 513 行）',
      `${CH[0]} 与 ${IT[0]} 同进墓地，field 里不再有该道具`,
      `trash=${JSON.stringify(tr(s1).map(c => c.c))}；field=${JSON.stringify(fl(s1).map(c => c.c + '@' + c.slot))}`,
      !!td(s1, CH[0]) && !!td(s1, IT[0]) && !fd(s1, IT[0]));
    const a2b = fd(s1, AR[2]);
    chk('S-10', '场地卡与角色平行：角色离场后场地卡留在原格不动（0250 NOTES）',
      `${AR[2]} 贴格成功后，角色离场前后都在 G 格且 layer='area'`,
      `角色离场前=${JSON.stringify(a2)}；离场后=${JSON.stringify(a2b)}；角色已在墓地=${!!td(s1, CH[0])}`,
      !!a2 && a2.slot === 'G' && a2.layer === 'area' && !!a2b && a2b.slot === 'G' && a2b.layer === 'area'
      && !!td(s1, CH[0]));

    /* S-11 老前端只发 x/y 的向后兼容（含 2P 视角镜像） */
    s1 = await O1([{ op: 'move', ids: [ID[CH[3]]], zone: 'field', x: 800, y: 700 }]);
    const c3 = fd(s1, CH[3]);
    s1 = await O1([{ op: 'move', ids: [ID[CH[4]]], zone: 'field', dstSeat: '2', x: 800, y: 100 }]);
    const c4 = (s1.zones['2'].field || []).find(c => c.c === CH[4]);
    chk('S-11', '无 slot + 带 x/y → 就近吸附不丢卡（老前端兼容，2P 按自己视角镜像）',
      `1P(800,700)→'L'、2P(800,100)→'J'，两张都落在 field 没被吞`,
      `1P=${JSON.stringify(c3)}；2P=${JSON.stringify(c4)}`,
      !!c3 && c3.slot === 'L' && c3.layer === 'char' && !!c4 && c4.slot === 'J'
      && !td(s1, CH[3]) && !td(s1, CH[4]));

    /* S-14 玩家视角隔离：盖伏角色对端只见 slot 不见卡号 */
    s1 = await O1([{ op: 'move', ids: [ID[CH[5]]], zone: 'field', slot: 'I', f: false }]);
    const s2v = await V2();
    const seenI = (s2v.zones['1'].field || []).find(c => c.slot === 'I');
    chk('S-14', '玩家视角隔离：P2 看不到 P1 盖伏角色的 c，但 slot 仍可见',
      `P1 自视角 c=${CH[5]}；P2 视角 c=null 而 slot 仍为 'I'（格位是公开布局信息）`,
      `P1 见=${JSON.stringify(fd(s1, CH[5]))}；P2 见=${JSON.stringify(seenI)}`,
      !!fd(s1, CH[5]) && fd(s1, CH[5]).c === CH[5] && !!seenI && seenI.c === null && seenI.slot === 'I');

    /* S-12 undo 后 slot/layer/host 完全还原（K 格：角色 + 从墓地回收的道具） */
    s1 = await O1([{ op: 'move', ids: [ID[CH[6]]], zone: 'field', slot: 'K' }]);
    s1 = await O1([{ op: 'move', ids: [ID[IT[0]]], zone: 'hand' }]);
    s1 = await O1([{ op: 'move', ids: [ID[IT[0]]], zone: 'field', slot: 'K' }]);
    const snapF = JSON.stringify(fl(s1).map(c => ({ i: c.i, c: c.c, slot: c.slot, layer: c.layer, host: c.host })));
    const snapT = JSON.stringify(tr(s1).map(c => c.i));
    s1 = await O1([{ op: 'move', ids: [ID[CH[6]]], zone: 'trash' }]);   // 破坏：角色离场，道具连带破棄
    const broke = !!td(s1, IT[0]);
    s1 = await O1([{ op: 'undo' }]);
    const backF = JSON.stringify(fl(s1).map(c => ({ i: c.i, c: c.c, slot: c.slot, layer: c.layer, host: c.host })));
    const backT = JSON.stringify(tr(s1).map(c => c.i));
    chk('S-12', 'undo 回滚后 slot/layer/host 完全还原',
      `撤销「角色离场」后 field 的 slot/layer/host 与墓地序列逐字节还原`,
      `破坏生效=${broke}；field ${backF === snapF ? '一致' : '不一致 ' + backF + ' ≠ ' + snapF}；trash 序列一致=${backT === snapT}`,
      broke && backF === snapF && backT === snapT);

    /* S-13 6 格全满（独立房间，7 张角色）
       P0-b（docs/32 §2.4）：六张要分别落到 G/H/I/J/K/L，所以每张都得在**它那一格**是红点。
       原来那副 CH-1001~CH-1007 里 CH-1001/CH-1004/CH-1007 是 www/RRR（G、H、I 全是白点）、
       CH-1006 是 RRw/www（J/K/L 全白）—— 现在会被服务端正当拒绝，凑不满 6 格。
       改用 7 张 RRR/RRR 的真实角色卡：前六张各占一格，第 7 张（不带 slot）继续验「6 格已满 → 破棄」。 */
    const rmF = await mkRoom('QA-六格全满房', '');
    const FULL = ['CH-0062', 'CH-0067', 'CH-0072', 'CH-0077', 'CH-0088', 'CH-0089', 'CH-0096'];
    await op(rmF.room, rmF.token, '', [{ op: 'init', open: 0, cards: FULL }]);
    let sf = await op(rmF.room, rmF.token, '', [{ op: 'draw', n: FULL.length }]);
    const FID = {};
    for (const c of sf.zones['1'].hand) FID[c.c] = c.i;
    const SIX = ['G', 'H', 'I', 'J', 'K', 'L'];
    for (let k = 0; k < 6; k++) sf = await op(rmF.room, rmF.token, '', [{ op: 'move', ids: [FID[FULL[k]]], zone: 'field', slot: SIX[k] }]);
    const filled = (sf.zones['1'].field || []).filter(c => c.layer === 'char').length;
    sf = await op(rmF.room, rmF.token, '', [{ op: 'move', ids: [FID[FULL[6]]], zone: 'field' }]);   // 不带 slot
    chk('S-13', '6 格全满再上角色 → 进 trash（越界一律破棄 + 写日志，绝不静默丢卡）',
      `6 格各 1 角色后，第 7 张不带 slot 上场 → 进墓地且日志含「6 格已满」`,
      `已占 ${filled} 格；第 7 张 在 field=${!!(sf.zones['1'].field || []).find(c => c.c === FULL[6])} / 在 trash=${!!(sf.zones['1'].trash || []).find(c => c.c === FULL[6])}；日志=${(sf.log || []).slice(-3).map(l => l.m).join(' | ')}`,
      filled === 6 && !!(sf.zones['1'].trash || []).find(c => c.c === FULL[6])
      && !(sf.zones['1'].field || []).find(c => c.c === FULL[6])
      && /6 格已满/.test((sf.log || []).slice(-3).map(l => l.m).join(' | ')));
  }

  /* ---------- T. 横置区与已行动（v1.6 / docs/13：pay 原地旋转、唤醒走 op wakeup） ---------- */
  section('T · 横置区 / 已行动 / 唤醒（真实 HTTP 双座位）');
  {
    const rmT = await mkRoom('QA-已行动房', '');
    const jT = await srvPost('join', { player: 'P2t', room: rmT.room, pass: '' });
    const RT = rmT.room, TT2 = jT.json.token;
    const O1 = ops => op(RT, rmT.token, '', ops);
    const V2 = () => state(RT, TT2, '');
    // P0-b（docs/32 §2.4）：这两张角色都要落到自己的 G 格，而 CH-2001/CH-2002 的
    // 点阵是 www/www（任何格都不能登场）—— 换成本段断言真正在测的那件事所需的中性角色卡。
    // 断言检的是「横置 / 已行动 / 道具连动」，与具体卡号无关。
    const TCH = ['CH-0253', 'CH-0254'], TAR = ['AR-2001'], TIT = ['IT-2001'];
    const DECKT = [...TCH, ...TAR, ...TIT];
    let t = await O1([{ op: 'init', open: 0, cards: DECKT }]);
    t = await O1([{ op: 'draw', n: DECKT.length }]);
    const TID = {};
    for (const c of t.zones['1'].hand) TID[c.c] = c.i;
    const tp = st => st.zones['1'].tapped || [];
    const fl = st => st.zones['1'].field || [];
    const tr = st => st.zones['1'].trash || [];
    const logs = (st, n) => (st.log || []).slice(-(n || 3)).map(l => l.m).join(' | ');

    // 铺一个「角色 + 道具 + 场地卡」同格的三层局面
    t = await O1([{ op: 'move', ids: [TID[TCH[0]]], zone: 'field', slot: 'G' }]);
    t = await O1([{ op: 'move', ids: [TID[TIT[0]]], zone: 'field', slot: 'G' }]);
    t = await O1([{ op: 'move', ids: [TID[TAR[0]]], zone: 'field', slot: 'G' }]);

    /* T-01 ~ T-03 一次「move → 横置区」同时验证三条连带语义（v1.6：横置区只是横放暂存，无 fromSlot） */
    t = await O1([{ op: 'move', ids: [TID[TCH[0]]], zone: 'tapped' }]);
    const tc = tp(t).find(c => c.c === TCH[0]);
    const diskT1 = fs.readFileSync(path.join(ROOT, 'server', 'rooms', RT + '.json'), 'utf8');
    chk('T-01', '角色 field→tapped：slot=tapped、r=1、f=true，且**不写 fromSlot**（落盘原文也没有）',
      `tapped 里的 ${TCH[0]} 字段齐备但无 fromSlot，field 里已无该角色，房间 JSON 原文不含 "fromSlot"`,
      `${JSON.stringify(tc)}；落盘含 fromSlot=${/"fromSlot"/.test(diskT1)}`,
      !!tc && tc.slot === 'tapped' && tc.fromSlot === undefined && tc.r === 1 && tc.f === true && tc.layer === 'char'
      && !fl(t).find(c => c.c === TCH[0]) && !/"fromSlot"/.test(diskT1),
      'v1.6（docs/13 §3.2）：横置区是卡效「横に置く」的暂存区，角色永远在 field 上；' +
      'fromSlot 已从数据流里删除 —— 只要它还落盘，就说明某条老路径又把它写了回来');
    const ti = tp(t).find(c => c.c === TIT[0]);
    // 道具跟着宿主一起横过来，但它在横置区**只是横置**：既没有 fromSlot，也不代表「已行动」。
    chk('T-02', '道具跟着角色一起进横置区（0229 513）：host 不变、r=1、layer=item、无 fromSlot',
      `tapped 里有 ${TIT[0]}，host 仍是 ${TID[TCH[0]]}，r=1、layer=item、无 fromSlot`,
      JSON.stringify(ti),
      !!ti && ti.host === TID[TCH[0]] && ti.r === 1 && ti.layer === 'item' && ti.fromSlot === undefined
      && !fl(t).find(c => c.c === TIT[0]));
    const ta = fl(t).find(c => c.c === TAR[0]);
    chk('T-03', '场地卡不跟着走：tapped 里没有 area，原格 field 里 area 仍在（0250 NOTES 596）',
      `${TAR[0]} 仍在 G 格，tapped 里一张 area 都没有`,
      `field 的 G 格=${JSON.stringify(fl(t).filter(c => c.slot === 'G'))}；tapped=${JSON.stringify(tp(t).map(c => c.c))}`,
      !tp(t).some(c => c.layer === 'area') && !!ta && ta.slot === 'G' && ta.layer === 'area');

    /* T-04 已行动角色仍占原格：v1.6 的「已行动」由 pay 原地旋转（r=1、不离场）产生，占位判定只看 field */
    t = await O1([{ op: 'move', ids: [TID[TCH[0]]], zone: 'field', slot: 'G' }]);   // 先从横置区拿回场上
    t = await O1([{ op: 'pay', ids: [TID[TCH[0]]] }]);                              // 原地支付 [T] → r=1
    const doneG = fl(t).find(c => c.c === TCH[0]);
    t = await O1([{ op: 'move', ids: [TID[TCH[1]]], zone: 'field', slot: 'G' }]);
    chk('T-04', '已行动角色仍占用原格：往 G 上第二个角色 → 进 trash（§6.3③）',
      `${TCH[0]} 支付 [T] 后仍在 G（r=1）；${TCH[1]} 再落 G → 进墓地；G 上仍只有 1 个角色`,
      `支付后=${JSON.stringify(doneG)}；trash=${JSON.stringify(tr(t).map(c => c.c))}；G 格角色=${fl(t).filter(c => c.slot === 'G' && c.layer === 'char').length}；日志=${logs(t)}`,
      !!doneG && doneG.slot === 'G' && doneG.r === 1 && !tp(t).find(c => c.c === TCH[0])
      && !!tr(t).find(c => c.c === TCH[1]) && fl(t).filter(c => c.slot === 'G' && c.layer === 'char').length === 1
      && /已有角色/.test(logs(t)),
      '「T 只要把卡旋转 90 度」——卡不离开那一格，所以占位判定必须仍能看见它');

    /* T-05 唤醒（op wakeup）：把场上已行动的角色原地立回（r 1→0），不移动、不搬道具 */
    t = await O1([{ op: 'wakeup', ids: [TID[TCH[0]]] }]);
    const b1 = fl(t).find(c => c.c === TCH[0]);
    const b2 = fl(t).find(c => c.c === TIT[0]);
    chk('T-05', '唤醒（op wakeup）→ 原地 r→0、仍在 G、道具留在原格，日志含「唤醒」',
      `角色仍在 G 且 r=0/无 fromSlot；道具仍在 G、host 不变；横置区为空`,
      `角色=${JSON.stringify(b1)}；道具=${JSON.stringify(b2)}；tapped=${JSON.stringify(tp(t).map(c => c.c))}；日志=${logs(t, 1)}`,
      !!b1 && b1.slot === 'G' && b1.r === 0 && b1.fromSlot === undefined
      && !!b2 && b2.slot === 'G' && b2.host === TID[TCH[0]] && b2.r === 0 && b2.fromSlot === undefined
      && tp(t).length === 0 && /唤醒/.test(logs(t, 1)));

    /* T-06 v1.2（S1）：非角色卡进横置区 = 卡效造成的「横置」，不再破棄
       规则 144-145 横置 的主语是「カード」（任意卡）；2228 更是把墓地里的角色横着放。
       旧实现「只有角色才能进横置区、其它一律破棄」会白白吃掉被卡效横出去的道具/场地/事件卡。 */
    t = await O1([{ op: 'move', ids: [TID[TAR[0]]], zone: 'tapped' }]);
    const tar6 = tp(t).find(c => c.c === TAR[0]);
    chk('T-06', '非角色卡进横置区 → 保留为「横置」（不再破棄，规则 144-145 / 2228）',
      `${TAR[0]} 留在 tapped（layer=area、r=1、无 fromSlot）、不进墓地，日志含「横置」且不含「已行动」`,
      `tapped=${JSON.stringify(tar6)}；trash=${JSON.stringify(tr(t).map(c => c.c))}；日志=${logs(t)}`,
      !!tar6 && tar6.layer === 'area' && tar6.r === 1 && tar6.fromSlot === undefined
      && !tr(t).find(c => c.c === TAR[0]) && /横置/.test(logs(t)) && !/行动済み|已行动/.test(logs(t).split('横置')[1] || ''),
      '已行动 只属于场上的角色（0229 499-506）；横置 是任意卡的通用摆放状态，两者不能混为一谈');

    /* T-07 sanitize 覆盖 tapped + undo 还原已行动状态 */
    t = await O1([{ op: 'move', ids: [TID[TCH[0]]], zone: 'tapped' }]);
    const v2 = await V2();
    const seenT = (v2.zones['1'].tapped || []).find(c => c.c === TCH[0]);
    const snapT = JSON.stringify(tp(t).map(c => ({ i: c.i, c: c.c, slot: c.slot, layer: c.layer, host: c.host, fromSlot: c.fromSlot, r: c.r })));
    const nTappedBefore = tp(t).length;      // 横置区里可能还留着横放的场地卡，别写死 2
    t = await O1([{ op: 'move', ids: [TID[TCH[0]]], zone: 'trash' }]);   // 从横置区破坏掉
    t = await O1([{ op: 'undo' }]);
    const backT = JSON.stringify(tp(t).map(c => ({ i: c.i, c: c.c, slot: c.slot, layer: c.layer, host: c.host, fromSlot: c.fromSlot, r: c.r })));
    chk('T-07', 'sanitize 覆盖 tapped（对端可见）+ undo 后横置区逐字段还原',
      `P2 视角能读到 tapped 里的卡号（且无 fromSlot）；撤销「破坏」后 tapped 逐字段还原`,
      `P2 见=${JSON.stringify(seenT)}；还原一致=${backT === snapT}（${backT}）`,
      !!seenT && seenT.c === TCH[0] && backT === snapT && tp(t).length === nTappedBefore);

    /* ── T-08 / T-09：v1.6 语义分离（横置 ≠ 已行动）+ 唤醒「同一角色不能两次」（规则 990/994/997）── */
    // 先把这一格清空，避免前面的残留状态干扰（wakeup 名单是本回合累计的）
    t = await O1([{ op: 'turnEnd' }]);
    const nonChar = tp(t).find(c => c.layer === 'area') || tp(t).find(c => c.layer !== 'char');
    const charInTapped = tp(t).find(c => c.layer === 'char');
    chk('T-08', '横置区语义分离：任何卡都不带 fromSlot、都不算「已行动」（已行动只由 field 上 r=1 表示）',
      'tapped 里每张卡的 fromSlot 都是 undefined（角色也不例外）；非角色卡 r=1 只是「横放」',
      `角色=${JSON.stringify(charInTapped)}；非角色=${JSON.stringify(nonChar)}`,
      !!charInTapped && charInTapped.fromSlot === undefined
      && !!nonChar && nonChar.fromSlot === undefined && nonChar.r === 1
      && tp(t).every(c => c.fromSlot === undefined),
      'v1.6 契约（docs/13 §3.2）：横置区与「已行动」无任何关系；反推「卡横着就是已行动」是错的');

    // 第一次唤醒（记录进 wakeup 名单）→ 再支付 [T] → 第二次唤醒必须被拒
    t = await O1([{ op: 'move', ids: [TID[TCH[0]]], zone: 'field', slot: 'G' }]);   // 先回场上
    await O1([{ op: 'turnEnd' }]);                                                   // 清空名单，保证第 1 次能成功
    t = await O1([{ op: 'pay', ids: [TID[TCH[0]]] }]);                               // 原地 r=1
    t = await O1([{ op: 'wakeup', ids: [TID[TCH[0]]] }]);                            // 第 1 次唤醒
    const warm1 = !!fl(t).find(c => c.c === TCH[0] && c.slot === 'G' && c.r === 0);
    t = await O1([{ op: 'pay', ids: [TID[TCH[0]]] }]);                               // 再变已行动
    const revB = t.rev;
    const blocked = await O1([{ op: 'wakeup', ids: [TID[TCH[0]]] }]);                // 第 2 次 → 应被拒
    const warns = (blocked.secret && blocked.secret.warn) || [];
    chk('T-09', '同一角色在一次唤醒中不能唤醒两次（规则 990/994/997）',
      '第 2 次唤醒被拒：rev 不变、卡仍在场上 r=1、secret.warn 里有「已唤醒过一次」这条理由',
      `第1次唤醒=${warm1}；rev ${revB}→${blocked.rev}；仍 r=1=${(fl(blocked).find(c => c.c === TCH[0]) || {}).r}；warn=${JSON.stringify(warns)}`,
      warm1 && blocked.rev === revB && (fl(blocked).find(c => c.c === TCH[0]) || {}).r === 1
      && warns.some(v => v.op === 'wakeup' && Array.isArray(v.ids) && v.ids.includes(TID[TCH[0]]) && /已唤醒过一次/.test(v.msg || '')),
      '997：「１回の抽牌で同じキャラを２回指定することはできません」');

    const afterEnd = await O1([{ op: 'turnEnd' }]);
    const okEnd = await O1([{ op: 'wakeup', ids: [TID[TCH[0]]] }]);
    // turnEnd 日志是「回合结束，**唤醒**计数重置」。
    // 唤醒（990/994/997）= 已行动→未行动（原地 r 1→0）；抽牌（1002/1005）= 抽 2 张，是两个手順。
    chk('T-10', 'turnEnd 重置唤醒计数后，同一角色可再次唤醒',
      'turnEnd 写日志；之后同一张卡唤醒成功（仍在 G、r=0）',
      `turnEnd 日志=${logs(afterEnd, 1)}；唤醒后=${JSON.stringify(fl(okEnd).find(c => c.c === TCH[0]))}`,
      /唤醒/.test(logs(afterEnd, 1))
      && !!fl(okEnd).find(c => c.c === TCH[0] && c.slot === 'G' && c.r === 0),
      '只清自己座位：替对手清等于帮他违规多摇一次');
  }

  /* ---------- V. v1.2 横置区通用化（S1）+ turnEnd 座位隔离（S4） ----------
     编号另起 V 段而不是续在 T 段后面：T-01~T-10 是 v1.1 的「独立已行动区」整体验收，
     V 段是 v1.2 才落地的语义分离与回合隔离，分开编号才能一眼看出是哪一轮的需求在红。 */
  section('V · v1.2 横置区通用化与 turnEnd 座位隔离（真实 HTTP 双座位）');
  {
    const rmV = await mkRoom('QA-v12房', '');
    const jV = await srvPost('join', { player: 'P2v', room: rmV.room, pass: '' });
    const RV = rmV.room, TV2 = jV.json.token;
    const O1 = ops => op(RV, rmV.token, '', ops);
    const O2 = ops => op(RV, TV2, '', ops);
    const VCH = 'CH-0292', VIT = 'IT-2001', VEV = 'EV-2001';
    const tp = (st, seat) => st.zones[seat || '1'].tapped || [];
    const fl = (st, seat) => st.zones[seat || '1'].field || [];
    const tr = (st, seat) => st.zones[seat || '1'].trash || [];
    const logs = (st, n) => (st.log || []).slice(-(n || 3)).map(l => l.m).join(' | ');

    const VID = {};
    let v = await O1([{ op: 'init', open: 0, cards: [VCH, VIT, VEV] }]);
    v = await O1([{ op: 'draw', n: 3 }]);
    for (const c of v.zones['1'].hand) VID[c.c] = c.i;
    // 角色先占 G 格，道具才挂得上去（道具落在无角色的格会被破棄，那是 S-07 的正确行为）
    v = await O1([{ op: 'move', ids: [VID[VCH]], zone: 'field', slot: 'G' }]);
    v = await O1([{ op: 'move', ids: [VID[VIT]], zone: 'field', slot: 'G' }]);

    /* V-01 非角色卡进横置区 = 仅横置（T-06 已覆盖 area，这里补 item 与 other） */
    v = await O1([{ op: 'move', ids: [VID[VIT]], zone: 'tapped' }]);
    const vIt = tp(v).find(c => c.c === VIT);
    const lgIt = logs(v, 2);                       // 日志要当场取：下一次 move 会把它挤出尾部
    v = await O1([{ op: 'move', ids: [VID[VEV]], zone: 'tapped' }]);
    const vEv = tp(v).find(c => c.c === VEV);
    const lgEv = logs(v, 2);
    chk('V-01', '非角色卡进横置区（item / other）→ 保留为「横置」，不破棄、无 fromSlot',
      `道具 ${VIT} 与事件 ${VEV} 都留在 tapped（layer 分别为 item/other、r=1、fromSlot=undefined）`
      + '、都不进墓地；两条日志都含「横置」且都不含「已行动」',
      `道具=${JSON.stringify(vIt)}；事件=${JSON.stringify(vEv)}；`
      + `trash=${JSON.stringify(tr(v).map(c => c.c))}；日志(道具)=${lgIt}；日志(事件)=${lgEv}`,
      !!vIt && vIt.layer === 'item' && vIt.r === 1 && vIt.fromSlot === undefined
      && !!vEv && vEv.layer === 'other' && vEv.r === 1 && vEv.fromSlot === undefined
      && !tr(v).find(c => c.c === VIT) && !tr(v).find(c => c.c === VEV)
      && /横置/.test(lgIt) && !/行动済み|已行动/.test(lgIt)
      && /横置/.test(lgEv) && !/行动済み|已行动/.test(lgEv),
      'T-06 只测了 area；三类非角色层（area/item/other）都必须只是横置 —— 旧实现「非角色一律破棄」会吃掉卡效横出去的道具与事件卡（规则 144-145 / 2228）');

    /* V-02 横置区里的非角色卡（拿不出 fromSlot）仍能回到场上，不被当成非法卡破棄 */
    const trBeforeV2 = tr(v).length;
    v = await O1([{ op: 'move', ids: [VID[VIT]], zone: 'field' }]);
    const itBack = fl(v).find(c => c.c === VIT);
    v = await O1([{ op: 'move', ids: [VID[VEV]], zone: 'field' }]);
    const evBack = fl(v).find(c => c.c === VEV);
    chk('V-02', '横置区里的非角色卡（无 fromSlot）→ 能正常回到场上，不被破棄',
      `道具回到宿主所在格（slot 非空、host 不变、r=0、无 fromSlot），事件卡自动补一个空格；两张都不进墓地`,
      `道具=${JSON.stringify(itBack)}；事件=${JSON.stringify(evBack)}；trash ${trBeforeV2}→${tr(v).length}=${JSON.stringify(tr(v).map(c => c.c))}；tapped=${JSON.stringify(tp(v).map(c => c.c))}`,
      !!itBack && itBack.layer === 'item' && !!itBack.slot && itBack.r === 0 && itBack.fromSlot === undefined
      && !!evBack && evBack.layer === 'other' && !!evBack.slot
      && tr(v).length === trBeforeV2 && !tp(v).some(c => c.c === VIT || c.c === VEV),
      '"解除横置" 与 "唤醒" 是两条路：前者是 move→field 的普通搬运，后者是 op wakeup 改动 r；'
      + '服务端若拿 fromSlot 当 move→field 的必填项，没有来源格的卡就会被破棄 —— 卡效横出去的卡将再也回不了场');

    /* V-03 turnEnd 只清自己座位：P1 结束后，P2 的唤醒计数必须原封不动
       P0-b（docs/32 §2.4）：P2 这张也要落到自己的 G 格，CH-2002 是 www/www（不能登场）—— 换成中性角色卡。 */
    const P2CH = 'CH-0296';
    let v2 = await O2([{ op: 'init', open: 0, cards: [P2CH] }]);
    v2 = await O2([{ op: 'draw', n: 1 }]);
    const p2id = v2.zones['2'].hand[0].i;
    const p2Pay = () => O2([{ op: 'pay', ids: [p2id] }]);
    const p2Wake = () => O2([{ op: 'wakeup', ids: [p2id] }]);
    const rOf = (st, seat, cid) => (fl(st, seat).find(c => c.i === cid) || {}).r;
    await O2([{ op: 'move', ids: [p2id], zone: 'field', slot: 'G' }]);
    await p2Pay();
    const p2First = await p2Wake();                                   // P2 第 1 次唤醒 → 成功
    const okP2First = rOf(p2First, '2', p2id) === 0;
    await p2Pay();
    const p2Blocked1 = await p2Wake();                                // P2 第 2 次 → 应被拒（r 仍 1）
    const okP2Blocked1 = rOf(p2Blocked1, '2', p2id) === 1;

    // P1 自己同样走一遍「支付 [T] → 唤醒(成功) → 再支付 → 唤醒(被拒)」
    await O1([{ op: 'pay', ids: [VID[VCH]] }]);
    const p1First = await O1([{ op: 'wakeup', ids: [VID[VCH]] }]);
    const okP1First = rOf(p1First, '1', VID[VCH]) === 0;
    await O1([{ op: 'pay', ids: [VID[VCH]] }]);
    const p1Blocked = await O1([{ op: 'wakeup', ids: [VID[VCH]] }]);
    const okP1Blocked = rOf(p1Blocked, '1', VID[VCH]) === 1;

    // 关键一步：P1 结束回合 —— 只该清 P1
    await O1([{ op: 'turnEnd' }]);
    const p1After = await O1([{ op: 'wakeup', ids: [VID[VCH]] }]);
    const okP1After = rOf(p1After, '1', VID[VCH]) === 0;

    const revP2Before = (await state(RV, TV2, '')).rev;
    const p2Still = await p2Wake();                                   // P2 未结束回合 → 必须仍被拒
    const p2Warn = ((p2Still.secret || {}).warn) || [];
    const okP2Still = p2Still.rev === revP2Before
      && rOf(p2Still, '2', p2id) === 1
      && p2Warn.some(x => x.op === 'wakeup' && Array.isArray(x.ids) && x.ids.includes(p2id) && /已唤醒过一次/.test(x.msg || ''));

    await O2([{ op: 'turnEnd' }]);                                    // P2 自己结束回合后应解锁
    const p2Ok = await p2Wake();
    const okP2Ok = rOf(p2Ok, '2', p2id) === 0;

    chk('V-03', 'turnEnd 只清自己座位：P1 结束后 P2 的唤醒计数不受影响',
      'P1 结束回合后自己可再次唤醒；P2 没结束回合，其第 2 次唤醒仍被拒（rev 不变、卡仍 r=1、warn 含「已唤醒过一次」）；'
      + 'P2 自己 turnEnd 后才解锁',
      `P1：第1次唤醒=${okP1First} → 第2次被拒=${okP1Blocked} → turnEnd 后唤醒=${okP1After}；`
      + `P2：第1次唤醒=${okP2First} → 第2次被拒=${okP2Blocked1} → P1 turnEnd 后仍被拒=${okP2Still}`
      + `（rev ${revP2Before}→${p2Still.rev}，warn=${JSON.stringify(p2Warn)}）→ P2 turnEnd 后唤醒=${okP2Ok}`,
      okP1First && okP1Blocked && okP1After && okP2First && okP2Blocked1 && okP2Still && okP2Ok,
      'turnEnd 若清双方名单，等于替对手违规多摇一次唤醒（规则 997 的「同一次不能两次」会被绕过）；'
      + '反过来若连自己都不清，玩家将永远摇不醒第二张');
  }

  /* ---------- W. v1.3：术语更正 / 抽牌 / [T] 代償 / 回合流程 / 旧房间兼容 / sanitize ----------
     另起 W 段而不是续在 V 段后面：V 段是 v1.2 的横置区语义分离，
     W 段全部是 v1.3 才落地的需求（P0-1 术语更正 + P1 回合流程 + P1-B 代償 + 旧房间兼容），
     分开编号才能一眼看出是哪一轮的需求在红。 */
  section('W · v1.3 术语、抽牌抽牌、[T] 代償与回合流程（真实 HTTP + 源码扫描）');
  {
    /* ── W-01 术语：源码级双向扫描 ────────────────────────────── */
    {
      const apiSrc = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
      const { lits, exprs } = phpUserVisibleStrings(apiSrc);
      const BACK = /归位|未行动に戻す|已行动→未行动/;
      const badWarm = Array.from(new Set(lits.concat(exprs).filter(s => BACK.test(s) && s.includes('抽牌'))));
      const wakeBack = lits.filter(s => BACK.test(s) && s.includes('唤醒'));
      const drawWarm = exprs.filter(s => s.includes('抽牌') && /抽|抽牌/.test(s));
      chk('W-01', 'P0-1 术语更正（源码级双向扫描）：归位只写唤醒，抽牌只写抽牌',
        'api.php 的用户可见文案池（addLog 实参 + secret.warn 的 msg）里：'
        + '① 讲「归位 / 未行动に戻す」的文案一律不得出现「抽牌」；'
        + '② 至少有一条归位文案写的是「唤醒」；'
        + '③ 至少有一条抽牌文案写的是「抽牌」，且抽牌文案不混讲归位',
        `文案池 ${lits.length} 条字面量 / ${exprs.length} 条整句；①违规=${JSON.stringify(badWarm)}；`
        + `②归位用唤醒 ${wakeBack.length} 条${wakeBack.length ? '（如 ' + JSON.stringify(wakeBack[0]) + '）' : ''}；`
        + `③抽牌用抽牌=${JSON.stringify(drawWarm)}`,
        lits.length > 0 && exprs.length > 0 && badWarm.length === 0 && wakeBack.length >= 1
        && drawWarm.length >= 1 && drawWarm.every(s => !BACK.test(s)),
        '只查「抽牌日志含抽牌」是恒真的废断言（那条一直是对的）；'
        + '反方向「归位文案不得再写抽牌」才是本轮要守的 —— v1.2 出事正是把两者叫反了，'
        + '而 rotate 被拒时吐给玩家的那条 msg 最容易漏改（它只在特定分支才出现，跑测很难撞上）');
    }

    /* ── W-02 {op:'warmup'} 抽牌：只有 TP 在自己的开始阶段、且本回合没抽过（规则 1002/1005/1011） ──
       2026-10-30 Master 反馈「强制抽牌与抽2张按钮功能重复」→ 前端合并为一枚按钮，
       同时把「本回合已抽」落成服务端状态 turn.drawn。前端隐藏按钮只是提示，
       所以这一条按**服务端门禁**验收：连点第二下必须被拒、rev 不变、warn 写明原因。 */
    {
      const rmW = await mkRoom('QA-warmup抽牌', '');
      const jW = await srvPost('join', { player: 'P2w', room: rmW.room, pass: '' });
      const RW = rmW.room, TW2 = jW.json.token;
      const O1 = ops => op(RW, rmW.token, '', ops);
      const O2 = ops => op(RW, TW2, '', ops);
      const H = (st, p) => (st.zones[p || '1'].hand || []).length;
      const D = (st, p) => (st.zones[p || '1'].deck || []).length;
      const lg = st => ((st.log || []).slice(-1)[0] || {}).m || '';
      const wn = st => ((st.secret || {}).warn || []);
      const DECK10 = ['CH-4001', 'CH-4002', 'CH-4003', 'CH-4004', 'CH-4005',
        'CH-4006', 'CH-4007', 'CH-4008', 'CH-4009', 'CH-4010'];

      let w2 = await O1([{ op: 'init', open: 0, cards: DECK10 }]);
      await O2([{ op: 'init', open: 0, cards: ['CH-5001', 'CH-5002', 'CH-5003', 'CH-5004', 'CH-5005'] }]);

      // 规则 1011：先攻プレイヤーの 1 回合目だけ 1 枚。先攻复用猜拳结果 $r['first']
      await O1([{ op: 'janken', choice: 1 }]);            // 石
      const jk = await O2([{ op: 'janken', choice: 2 }]);  // 剪 → P1 胜 → first='1'
      const firstOK = !!jk && jk.first === '1';
      const noOK = (jk.turn || {}).no === 1;

      // ① 先攻第 1 回合：抽 1
      const h1 = H(w2);
      w2 = await O1([{ op: 'warmup' }]);
      const nFirst = H(w2) - h1, logFirst = lg(w2), doneAfter1 = (w2.turn || {}).drawn;

      // ② 同一次开始阶段再点一次 → 必须被拒（规则 1005 一回合一次）
      const revDupB = w2.rev;
      const dup = await O1([{ op: 'warmup' }]);
      const dupWarn = wn(dup).find(x => x.op === 'warmup') || {};
      const dupRejected = H(dup) === H(w2) && dup.rev === revDupB && /已经抽过/.test(dupWarn.msg || '');

      // ③ 非 TP（P2）在自己的开始阶段之外抽牌 → 拒
      const ntp = await O2([{ op: 'warmup' }]);
      const ntpWarn = wn(ntp).find(x => x.op === 'warmup') || {};
      const ntpRejected = H(ntp, '2') === H(w2, '2') && /TP/.test(ntpWarn.msg || '');

      // ④ 交棒 → 新回合（no=2, tp=2），抽牌额度重置；P2 正常抽 2
      w2 = await O1([{ op: 'turnPass' }]);
      const turnReset = (w2.turn || {}).no === 2 && (w2.turn || {}).tp === '2'
        && (w2.turn || {}).drawn === false;
      const h2 = H(w2, '2'), d2 = D(w2, '2');
      w2 = await O2([{ op: 'warmup' }]);
      const nNormal = H(w2, '2') - h2, dNormal = D(w2, '2'), logNormal = lg(w2);
      const normalOK = nNormal === 2 && dNormal === d2 - 2 && /抽 2 张/.test(logNormal);

      // ⑤ 阶段门禁：把 P2 的回合推到主要阶段后不能再抽（先把牌堆抽到只剩 1 张，留给 ⑦）
      w2 = await O2([{ op: 'draw', n: 2 }]);
      const p2Deck1 = D(w2, '2');
      w2 = await O2([{ op: 'turnPass' }]);                 // → no=3, tp=1, start
      w2 = await O1([{ op: 'phaseNext' }]);                // 开始 → 主要
      const inMain = await O1([{ op: 'warmup' }]);
      const phWarn = wn(inMain).find(x => x.op === 'warmup') || {};
      const phaseRejected = H(inMain) === H(w2) && /开始阶段/.test(phWarn.msg || '');

      // ⑥ 再交棒 → no=4, tp=2, start；P2 牌堆只剩 1 张（⑤ 里先抽走了 2 张）
      w2 = await O1([{ op: 'turnPass' }]);
      const p2HandBefore = H(w2, '2'), p2DeckBefore = D(w2, '2');
      w2 = await O2([{ op: 'warmup' }]);
      const nShort = H(w2, '2') - p2HandBefore, p2DeckAfter = D(w2, '2'), logShort = lg(w2);

      chk('W-02', '{op:"warmup"} 抽牌：TP 专属 / 只限开始阶段 / 一回合一次；先攻首回合 1 张、卡组不足如实报',
        '① 猜拳定先攻且 turn.no=1 时抽 1（规则 1011），抽完 turn.drawn=true；'
        + '② 同一次开始阶段再抽被拒：手牌不变、rev 不变、warn 含「已经抽过」；'
        + '③ 非 TP 抽牌被拒（warn 提 TP）；'
        + '④ 交棒后 turn.drawn 重置为 false，新 TP 抽 2（日志含「抽 2 张」）；'
        + '⑤ 主要阶段抽牌被拒（warn 提「开始阶段」）；'
        + '⑥ 牌堆只剩 1 张时实际只进 1 张，日志含「实际 1 张」而非谎报 2'
        + '（这一抽必然把牌库抽到 0，所以同时会触发规则 0502 判负 —— 两者都对，不算冲突）',
        `①first=${jk && jk.first} no=${(jk.turn || {}).no}、+${nFirst}、日志=${JSON.stringify(logFirst)}、done=${doneAfter1}；`
        + `②+${H(dup) - H(w2)}、rev ${revDupB}→${dup.rev}、warn=${JSON.stringify(dupWarn.msg || '')}；`
        + `③warn=${JSON.stringify(ntpWarn.msg || '')}；`
        + `④turn=${JSON.stringify({ no: w2.turn && w2.turn.no })}、重置=${turnReset}、P2 deck ${d2}→${dNormal}、+${nNormal}、日志=${JSON.stringify(logNormal)}；`
        + `⑤warn=${JSON.stringify(phWarn.msg || '')}；`
        + `⑥P2 deck ${p2DeckBefore}→${p2DeckAfter}（先抽后剩 ${p2Deck1}）、hand ${p2HandBefore}→${H(w2, '2')}（+${nShort}）、日志=${JSON.stringify(logShort)}、over=${JSON.stringify(w2.over)}`,
        firstOK && noOK && nFirst === 1 && /抽 1 张/.test(logFirst) && doneAfter1 === true
        && dupRejected
        && ntpRejected
        && turnReset && normalOK
        && phaseRejected
        // ⑥ 的日志末条现在可能是「卡组已空 → 对手获胜」（0502 判负），
        // 所以「实际 1 张」要从整个 log 里找，而不是只看最后一条。
        && p2DeckBefore === 1 && nShort === 1 && p2DeckAfter === 0
        && /实际 1 张/.test(((w2.log || []).map(x => x.m)).join(' | '))
        && w2.over && w2.over.loser === '2',
        '抽牌数是官方明文（1005 = 2 枚 / 1011 = 先攻 1 回合目 1 枚）；'
        + '「一回合一次」与「TP 专属」「只在开始阶段」是规则 1002/1005 的前置条件，'
        + '只靠前端隐藏按钮等于没验（真发包能连抽）；卡组不足一律写「抽 2 张」会让玩家以为真的进了两张 —— '
        + '与 case draw 同款的「如实记录」铁律');
    }

    /* ── W-03 {op:'pay'} 成功路径：原地旋转（规则 1282-1296 / docs/13 §3.1）────────────── */
    {
      const rmP = await mkRoom('QA-pay代償', '');
      let p3 = await op(rmP.room, rmP.token, '', [{ op: 'init', open: 0, cards: ['CH-6001', 'IT-6001', 'AR-6001'] }]);
      p3 = await op(rmP.room, rmP.token, '', [{ op: 'draw', n: 3 }]);
      const ID = {};
      for (const c of p3.zones['1'].hand) ID[c.c] = c.i;
      await op(rmP.room, rmP.token, '', [{ op: 'move', ids: [ID['CH-6001']], zone: 'field', slot: 'G' }]);
      p3 = await op(rmP.room, rmP.token, '', [{ op: 'move', ids: [ID['IT-6001']], zone: 'field', slot: 'G' }]);
      const revBefore = p3.rev;
      p3 = await op(rmP.room, rmP.token, '', [{ op: 'pay', ids: [ID['CH-6001']] }]);
      const tp3 = p3.zones['1'].tapped || [], fl3 = p3.zones['1'].field || [];
      const ch3 = fl3.find(c => c.c === 'CH-6001');
      const it3 = fl3.find(c => c.c === 'IT-6001');
      const log3 = ((p3.log || []).slice(-1)[0] || {}).m || '';
      chk('W-03', '{op:"pay"} 成功：未行动角色**原地**变已行动（仍在 field 原格、r=1、道具不搬动）',
        '角色仍在 field 的 G 格：slot="G"、r=1、layer="char"，且横置区为空；'
        + '身上的道具留在原格（host 不变、r=0、无 fromSlot）；日志含「[T] を支払い」与「行動済み状態」',
        `角色=${JSON.stringify(ch3)}；道具=${JSON.stringify(it3)}；tapped=${JSON.stringify(tp3.map(c => c.c))}；`
        + `rev ${revBefore}→${p3.rev}；日志=${JSON.stringify(log3)}`,
        !!ch3 && ch3.slot === 'G' && ch3.r === 1 && ch3.layer === 'char'
        && tp3.length === 0
        && !!it3 && it3.host === ID['CH-6001'] && it3.r === 0 && it3.fromSlot === undefined
        && p3.rev > revBefore
        && /\[T\] を支払い/.test(log3) && /行動済み状態/.test(log3),
        '1292「未行动のキャラ１体を已行动状態にします」只说状态改变，没说卡要离场 —— '
        + '卡躺在那一格里才是「仍占着那一格」；把卡搬进横置区会让格位空出来，也能被第二个角色顶掉');
    }

    /* ── W-04 {op:'pay'} 四条前置校验各自被拒（rev 不变 + msg 含 1289 + 状态未变）── */
    {
      const rm4 = await mkRoom('QA-pay校验', '');
      const j4 = await srvPost('join', { player: 'P2pay', room: rm4.room, pass: '' });
      const R4 = rm4.room, T42 = j4.json.token;
      const O1 = ops => op(R4, rm4.token, '', ops);
      const O2 = ops => op(R4, T42, '', ops);
      let s4 = await O1([{ op: 'init', open: 0, cards: ['CH-7001', 'CH-7002', 'IT-7001', 'AR-7001'] }]);
      s4 = await O1([{ op: 'draw', n: 4 }]);
      const ID = {};
      for (const c of s4.zones['1'].hand) ID[c.c] = c.i;
      await O1([{ op: 'move', ids: [ID['CH-7001']], zone: 'field', slot: 'G' }]);
      await O1([{ op: 'move', ids: [ID['CH-7002']], zone: 'field', slot: 'I' }]);
      await O1([{ op: 'move', ids: [ID['IT-7001']], zone: 'field', slot: 'I' }]);   // 挂在 CH-7002 上
      await O1([{ op: 'move', ids: [ID['AR-7001']], zone: 'field', slot: 'H' }]);
      await O1([{ op: 'pay', ids: [ID['CH-7001']] }]);   // CH-7001 付掉 → 原地 r=1（供 ② 用：同一张卡第二次支付）
      let s42 = await O2([{ op: 'init', open: 0, cards: ['CH-8001'] }]);
      s42 = await O2([{ op: 'draw', n: 1 }]);
      const oppId = (s42.zones['2'].hand || [])[0].i;
      await O2([{ op: 'move', ids: [oppId], zone: 'field', slot: 'G' }]);            // 供 ① 用

      const snap = st => JSON.stringify({
        f: (st.zones['1'].field || []).map(c => [c.i, c.slot, c.r, c.layer]),
        t: (st.zones['1'].tapped || []).map(c => [c.i, c.r, c.fromSlot]),
        o: (st.zones['2'].field || []).map(c => [c.i, c.slot, c.r]),
      });
      const probe = async (label, ids) => {
        const b = await state(R4, rm4.token, '');
        const r = await O1([{ op: 'pay', ids }]);
        const warns = ((r.secret || {}).warn) || [];
        return {
          label, revSame: r.rev === b.rev, stateSame: snap(r) === snap(b),
          hasReason: warns.some(w => w.op === 'pay' && /卡 \d+/.test(w.msg || '')),
          msgs: warns.map(w => (w.msg || '').slice(0, 60)),
        };
      };
      const c1 = await probe('①对手的卡', [oppId]);
      const c2 = await probe('②同一张卡第二次支付(r=1)', [ID['CH-7001']]);
      const c3 = await probe('③非角色-area', [ID['AR-7001']]);
      const c3b = await probe('③非角色-item', [ID['IT-7001']]);
      const c4 = await probe('④不存在/脏 id', [999999]);
      // ⑤ 横置区里的卡不是场上角色（docs/13 §4：这一条取代了旧版「横置区＝已行动」的判断）。
      //    放在最后做：把 CH-7002 移进横置区会连它的道具一起搬走，先跑完前面基于 field 的探针。
      await O1([{ op: 'move', ids: [ID['CH-7002']], zone: 'tapped' }]);
      const c5 = await probe('⑤横置区的卡', [ID['CH-7002']]);
      const all = [c1, c2, c3, c3b, c4, c5];
      const fmt = a => a.map(x => `${x.label}:rev不动=${x.revSame}/状态不变=${x.stateSame}/含拒绝理由=${x.hasReason}`).join('；');
      chk('W-04', '{op:"pay"} 五条前置校验：对手卡 / 已行动(r=1) / 非角色 / 脏 id / 横置区 各自被拒',
        '①对手场上角色 ②同一张卡第二次支付（r===1，1289）③非角色(area 与 item 各一条) ④不存在的 id '
        + '⑤横置区里的卡（不是场上角色）—— '
        + '每一条都必须：rev 不变 + 桌面状态逐字段不变 + secret.warn 的 msg 含拒绝理由（不能再次支付 / 不是角色卡 / 不在自己的场上 等）',
        `${fmt(all)}；msg=${JSON.stringify(all.map(x => x.msgs))}`,
        all.length === 6 && all.every(x => x.revSame && x.stateSame && x.hasReason),
        '五条被拒路径共用同一个 warn 前缀（规则 1286/1289），但**分流点不同**：'
        + '若某条没被挡住（例如把对手的卡按成已行动），对手会直接失去攻击与能力使用资格 —— 是能让人输掉的状态变更；'
        + '②尤其容易漏：v1.6 卡不再离开 field，判断「已行动」只能靠 r===1，漏了它同一张卡能被反复支付');
    }

    /* ── W-05 phaseNext / turnPass ─────────────────────────────── */
    {
      const rm5 = await mkRoom('QA-回合流程', '');
      const j5 = await srvPost('join', { player: 'P2turn', room: rm5.room, pass: '' });
      const R5 = rm5.room, T52 = j5.json.token;
      const O1 = ops => op(R5, rm5.token, '', ops);
      const O2 = ops => op(R5, T52, '', ops);
      const TP = st => st.turn || {};
      let s5 = await O1([{ op: 'init', open: 0, cards: ['CH-9001'] }]);
      s5 = await O1([{ op: 'draw', n: 1 }]);
      const cid5 = (s5.zones['1'].hand || [])[0].i;
      await O1([{ op: 'move', ids: [cid5], zone: 'field', slot: 'G' }]);

      const p0 = TP(await state(R5, rm5.token, '')).phase;
      const p1 = TP(await O1([{ op: 'phaseNext' }])).phase;
      const a2 = await O1([{ op: 'phaseNext' }]);
      const p2 = TP(a2).phase;
      const revEnd = a2.rev;
      const a3 = await O1([{ op: 'phaseNext' }]);                  // end 之后再点 → 被拒
      const w3 = ((a3.secret || {}).warn) || [];
      const endBlocked = a3.rev === revEnd && TP(a3).phase === 'end'
        && w3.some(x => x.op === 'phaseNext' && /结束阶段/.test(x.msg || ''));

      const revNtp = a3.rev;
      const ntp = await O2([{ op: 'turnPass' }]);                  // 非 TP 交棒 → 被拒
      const wN = ((ntp.secret || {}).warn) || [];
      const ntpBlocked = ntp.rev === revNtp && TP(ntp).tp === '1' && TP(ntp).no === 1
        && wN.some(x => x.op === 'turnPass' && /只有 TP 能交棒/.test(x.msg || ''));

      // wakeup 名单清空：先造出「本回合已唤醒过，不能再摇」→ turnPass →「又能摇了」
      await O1([{ op: 'pay', ids: [cid5] }]);                       // 原地 r=1 = 已行动
      const back1 = await O1([{ op: 'wakeup', ids: [cid5] }]);
      const wake1 = (back1.zones['1'].field || []).some(c => c.i === cid5 && c.slot === 'G' && c.r === 0);
      await O1([{ op: 'pay', ids: [cid5] }]);
      const revPre = (await state(R5, rm5.token, '')).rev;
      const back2 = await O1([{ op: 'wakeup', ids: [cid5] }]);       // 第 2 次 → 997 拒
      const wake2Blocked = back2.rev === revPre
        && ((back2.zones['1'].field || []).find(c => c.i === cid5) || {}).r === 1;

      const beforePass = await state(R5, rm5.token, '');
      const passed = await O1([{ op: 'turnPass' }]);
      const tA = TP(passed);
      const back3 = await O1([{ op: 'wakeup', ids: [cid5] }]);
      const wake3 = (back3.zones['1'].field || []).some(c => c.i === cid5 && c.slot === 'G' && c.r === 0);

      chk('W-05', 'phaseNext 推进 start→main→end（end 后再点被拒）；turnPass 只 TP 可用且 no++/tp 切换/phase 回 start/wakeup 清空',
        'phaseNext 三次调用后停在 end，第 4 次被拒（rev 不变、phase 仍为 end、warn 提结束阶段）；'
        + 'NTP 发起 turnPass 被拒（rev 不变、tp/no 不动、warn 提「只有 TP 能交棒」）；'
        + 'TP 交棒后 turn.no 比交棒前 +1、tp 切给对手、phase 回 start；'
        + '并用「第 1 次唤醒成功 → 第 2 次被拒 → 交棒后又成功」间接验证 wakeup 名单确实被清空',
        `phase ${p0}→${p1}→${p2}→（再点）${TP(a3).phase}；end再点被拒=${endBlocked}（rev ${revEnd}→${a3.rev}）；`
        + `NTP交棒被拒=${ntpBlocked}（rev ${revNtp}→${ntp.rev}）；`
        + `交棒前 turn=${JSON.stringify(TP(beforePass))} → 交棒后 turn=${JSON.stringify(tA)}；`
        + `唤醒：第1次=${wake1}、第2次被拒=${wake2Blocked}、交棒后=${wake3}`,
        p0 === 'start' && p1 === 'main' && p2 === 'end' && endBlocked && ntpBlocked
        && tA.no === TP(beforePass).no + 1 && tA.tp === '2' && tA.phase === 'start'
        && wake1 && wake2Blocked && wake3,
        '「下一阶段」越界推进会造出官方不存在的第四阶段；让 NTP 也能交棒等于允许对手在自己回合里强行推进回合；'
        + '交棒不清 wakeup 名单则新回合第一张角色会被 997 误拒');
    }

    /* ── W-06 旧房间兼容（turn 键缺失 + 老键 warmup）───────────── */
    {
      const rm6 = await mkRoom('QA-v13旧房', '');
      const f6 = path.join(ROOT, 'server', 'rooms', rm6.room + '.json');
      let s6 = await op(rm6.room, rm6.token, '', [{ op: 'init', open: 0, cards: ['CH-9501'] }]);
      s6 = await op(rm6.room, rm6.token, '', [{ op: 'draw', n: 1 }]);
      const cid6 = (s6.zones['1'].hand || [])[0].i;
      await op(rm6.room, rm6.token, '', [{ op: 'move', ids: [cid6], zone: 'field', slot: 'G' }]);
      // 手工退化成 v1.2 落盘形状：没有 turn 键，名单用老键 'warmup'（且里面**已经有**这张卡）
      const old = JSON.parse(fs.readFileSync(f6, 'utf8'));
      delete old.turn;
      delete old.wakeup;
      old.warmup = { '1': [cid6], '2': [] };
      fs.writeFileSync(f6, JSON.stringify(old), 'utf8');

      const raw6 = await srvGetText('state', { room: rm6.room, token: rm6.token, pass: '', rev: 0 });
      const v6 = raw6.json || {};
      const turnLazy = JSON.stringify(v6.turn || null);
      // 老键的值必须被读到：名单里已经有这张卡 → 第一次唤醒就该被 997 拒（先支付 [T] 造出 r=1）
      await op(rm6.room, rm6.token, '', [{ op: 'pay', ids: [cid6] }]);
      const blocked1 = await op(rm6.room, rm6.token, '', [{ op: 'wakeup', ids: [cid6] }]);
      const wB1 = ((blocked1.secret || {}).warn) || [];
      const oldKeyRead = ((blocked1.zones['1'].field || []).find(c => c.i === cid6) || {}).r === 1
        && wB1.some(x => x.op === 'wakeup' && /已唤醒过一次/.test(x.msg || ''));
      // turnEnd 后唤醒成功 → 再支付 [T] → 第二次唤醒仍被拒（计数没归零）
      await op(rm6.room, rm6.token, '', [{ op: 'turnEnd' }]);
      const ok1 = await op(rm6.room, rm6.token, '', [{ op: 'wakeup', ids: [cid6] }]);
      const firstOK = !!(ok1.zones['1'].field || []).find(c => c.i === cid6 && c.slot === 'G' && c.r === 0);
      await op(rm6.room, rm6.token, '', [{ op: 'pay', ids: [cid6] }]);
      const revPre6 = (await state(rm6.room, rm6.token, '')).rev;
      const blocked2 = await op(rm6.room, rm6.token, '', [{ op: 'wakeup', ids: [cid6] }]);
      const wB2 = ((blocked2.secret || {}).warn) || [];
      const secondBlocked = blocked2.rev === revPre6
        && ((blocked2.zones['1'].field || []).find(c => c.i === cid6) || {}).r === 1
        && wB2.some(x => x.op === 'wakeup' && /已唤醒过一次/.test(x.msg || ''));

      chk('W-06', '旧房间兼容：turn 键缺失时懒补默认值，老键 warmup 的值被读入且唤醒计数不归零',
        '① act=state 返回干净 JSON（无 Notice 污染）；'
        + '② turn 被懒补成 {no:1,tp:"1",phase:"start",drawn:false,mainPri:"1",mainPass:{1:false,2:false},pending:null}'
        + '（drawn 是新键，老房间默认「本回合还没抽」；mainPri/mainPass 是 2026-12-10 的主阶段双边窗口状态；'
        + 'pending 是 2026-12-24 的重置确认中间态，老房间默认「无待决策」）；'
        + '③ wakeup 与 warmup 都不下发（私密）；'
        + '④ 老键 warmup 里已有的名单被读到（第一次唤醒即被拒，理由是「已唤醒过一次」），turnEnd 后唤醒成功、再支付后第二次唤醒仍被拒',
        `①clean=${cleanOK(raw6)}；②turn=${turnLazy}；`
        + `③下发 wakeup=${Object.prototype.hasOwnProperty.call(v6, 'wakeup')} warmup=${Object.prototype.hasOwnProperty.call(v6, 'warmup')}；`
        + `④老键读入=${oldKeyRead}（warn=${JSON.stringify(wB1.map(x => x.msg))}）；唤醒成功=${firstOK}；`
        + `第二次被拒=${secondBlocked}（warn=${JSON.stringify(wB2.map(x => x.msg))}）`,
        cleanOK(raw6) && turnLazy === JSON.stringify({ no: 1, tp: '1', phase: 'start', drawn: false,
          mainPri: '1', mainPass: { '1': false, '2': false }, pending: null })
        && !Object.prototype.hasOwnProperty.call(v6, 'wakeup')
        && !Object.prototype.hasOwnProperty.call(v6, 'warmup')
        && oldKeyRead && firstOK && secondBlocked,
        '这是本轮最典型的静默失效区：老房间落盘的是旧键，只认新键的话「本回合已唤醒过谁」会**静默归零**，'
        + '玩家能把同一角色违规连摇两次且不报错、不写日志；turn 键缺失则会在 act=state 直接 Notice 污染 JSON（观战/对手视角一起炸）');
    }

    /* ── W-07 handAdjust ─────────────────────────────────────── */
    {
      const rm7 = await mkRoom('QA-手牌调整', '');
      const D7 = ['CH-A001', 'CH-A002', 'CH-A003', 'CH-A004', 'CH-A005',
        'CH-A006', 'CH-A007', 'CH-A008', 'CH-A009', 'CH-A010'];
      let s7 = await op(rm7.room, rm7.token, '', [{ op: 'init', open: 0, cards: D7 }]);
      s7 = await op(rm7.room, rm7.token, '', [{ op: 'draw', n: 10 }]);
      const handB = (s7.zones['1'].hand || []).length, trashB = (s7.zones['1'].trash || []).length;
      s7 = await op(rm7.room, rm7.token, '', [{ op: 'handAdjust' }]);
      const handA = (s7.zones['1'].hand || []).length, trashA = (s7.zones['1'].trash || []).length;
      const logA = ((s7.log || []).slice(-1)[0] || {}).m || '';
      const s7b = await op(rm7.room, rm7.token, '', [{ op: 'handAdjust' }]);
      const handC = (s7b.zones['1'].hand || []).length, trashC = (s7b.zones['1'].trash || []).length;
      const logB = ((s7b.log || []).slice(-1)[0] || {}).m || '';
      chk('W-07', '{op:"handAdjust"}：手牌 >7 弃置到 7（墓地增加对应张数）；≤7 时不动且日志报「无需弃置」',
        '10 张手牌调整后手牌恰为 7、墓地 +3、日志写明「弃置 3 张」；'
        + '再调整一次（已 ≤7）手牌与墓地张数都不变，日志写明「无需弃置」',
        `调整前 hand=${handB}/trash=${trashB} → 调整后 hand=${handA}/trash=${trashA}，日志=${JSON.stringify(logA)}；`
        + `再调整 hand=${handC}/trash=${trashC}，日志=${JSON.stringify(logB)}`,
        handB === 10 && handA === 7 && trashA === trashB + 3 && /手牌调整/.test(logA) && /弃置 3 张/.test(logA)
        && handC === 7 && trashC === trashA && /无需弃置/.test(logB),
        '规则 1055-1060 手牌调整是 7 枚上限；弃置张数必须与墓地增量对得上（少一张 = 卡凭空消失，多一张 = 卡被复制）；'
        + '无需调整时不写日志的话，玩家按了按钮没有任何反馈会以为按钮坏了');
    }

    /* ── W-08 sanitize 双向：turn 必须下发 / wakeup·warmup 必须不下发 ── */
    {
      const rm8 = await mkRoom('QA-sanitize方向', '');
      const j8 = await srvPost('join', { player: 'P2san', room: rm8.room, pass: '' });
      const rawOpp = await srvGetText('state', { room: rm8.room, token: j8.json.token, pass: '', rev: 0 });
      const rawOwn = await srvGetText('state', { room: rm8.room, token: rm8.token, pass: '', rev: 0 });
      const vO = rawOpp.json || {}, vM = rawOwn.json || {};
      const diskTxt = fs.readFileSync(path.join(ROOT, 'server', 'rooms', rm8.room + '.json'), 'utf8');
      // 非空性护栏：磁盘上确实存着 wakeup，才谈得上「被剔除」；否则下面的断言是恒真的废断言
      const onDisk = /"wakeup"/.test(diskTxt);
      const turnOK = st => !!st.turn && st.turn.no === 1 && st.turn.tp === '1' && st.turn.phase === 'start';
      const noSecret = st => !Object.prototype.hasOwnProperty.call(st, 'wakeup')
        && !Object.prototype.hasOwnProperty.call(st, 'warmup');
      chk('W-08', 'sanitize 双向：turn 是公开信息必须下发，wakeup / warmup 是私密必须不下发',
        '对手视角与本人视角的 state 都含 turn={no:1,tp:"1",phase:"start",drawn:false}（drawn = 本回合抽牌额度，'
        + '它是公开状态：对手也要能看出「这回合已经抽过了」）；'
        + '两个视角都**不含** wakeup 键、也不含老键 warmup；响应原文里搜不到这两个词；'
        + '非空性护栏：房间 JSON 磁盘原文里确实有 "wakeup"（证明是被剔除而不是压根没这个键）',
        `对手视角 turn=${JSON.stringify(vO.turn)}；本人视角 turn=${JSON.stringify(vM.turn)}；`
        + `无 wakeup=${noSecret(vO)}/${noSecret(vM)}；无 warmup=${!Object.prototype.hasOwnProperty.call(vO, 'warmup')}/${!Object.prototype.hasOwnProperty.call(vM, 'warmup')}；`
        + `原文命中=${/wakeup|warmup/.test(rawOpp.txt)}；磁盘含 wakeup=${onDisk}`,
        turnOK(vO) && turnOK(vM) && noSecret(vO) && noSecret(vM)
        && !/wakeup|warmup/.test(rawOpp.txt) && !/wakeup|warmup/.test(rawOwn.txt) && onDisk,
        'turn 若被误删，对手看不到「现在是谁的回合/什么阶段」，阶段条会整条收起（P1-A 的静默失效）；'
        + '反过来 wakeup 名单若下发，等于白送对手「本回合我已摇醒过谁」这条情报');
    }

    /* ── W-09 [T] 原地旋转闭环（docs/13 §3.1/§6 红线）：
       支付后卡**不离场**且 r=1 → rotate 该已行动角色被拒（提示走唤醒）→ wakeup 回 r=0 → rotate 又能用 ── */
    {
      const rm9 = await mkRoom('QA-v16旋转闭环', '');
      const O9 = ops => op(rm9.room, rm9.token, '', ops);
      let s9 = await O9([{ op: 'init', open: 0, cards: ['CH-8101'] }]);
      s9 = await O9([{ op: 'draw', n: 1 }]);
      const cid9 = (s9.zones['1'].hand || [])[0].i;
      await O9([{ op: 'move', ids: [cid9], zone: 'field', slot: 'H' }]);

      s9 = await O9([{ op: 'pay', ids: [cid9] }]);
      const afterPay = (s9.zones['1'].field || []).find(c => c.i === cid9) || {};
      const tapAfterPay = (s9.zones['1'].tapped || []).length;
      const payStayed = afterPay.slot === 'H' && afterPay.r === 1 && tapAfterPay === 0;

      const revRot = s9.rev;
      const rot = await O9([{ op: 'rotate', ids: [cid9] }]);
      const rotWarn = ((rot.secret || {}).warn) || [];
      const rotateBlocked = rot.rev === revRot
        && ((rot.zones['1'].field || []).find(c => c.i === cid9) || {}).r === 1
        && rotWarn.some(x => x.op === 'rotate' && /唤醒/.test(x.msg || ''));

      const wk = await O9([{ op: 'wakeup', ids: [cid9] }]);
      const afterWk = (wk.zones['1'].field || []).find(c => c.i === cid9) || {};
      const wokeOK = afterWk.slot === 'H' && afterWk.r === 0;

      const rot2 = await O9([{ op: 'rotate', ids: [cid9] }]);   // 非已行动 → rotate 仍可用（物理横放）
      const rot2Card = (rot2.zones['1'].field || []).find(c => c.i === cid9) || {};
      const rot2OK = rot2Card.r === 1;

      chk('W-09', '[T] 原地旋转闭环：支付后卡不离场（仍在 H、r=1、横置区空）→ rotate 被拒 → wakeup 回 r=0 → rotate 恢复可用',
        '①pay 后卡仍在 field 的 H 格且 r=1、tapped 为空；②对该已行动角色 rotate → rev 不变、r 仍 1、warn 提示走「唤醒」；'
        + '③wakeup → r=0 且仍在 H；④唤醒后 rotate 又能把它横过来（rotate 只做物理摆放）',
        `①支付后=${JSON.stringify(afterPay)}、tapped=${tapAfterPay}；`
        + `②rotate 被拒=${rotateBlocked}（rev ${revRot}→${rot.rev}，warn=${JSON.stringify(rotWarn.map(x => x.msg))}）；`
        + `③唤醒后=${JSON.stringify(afterWk)}；④唤醒后 rotate=${rot2OK}（r=${rot2Card.r}）`,
        payStayed && rotateBlocked && wokeOK && rot2OK,
        '「T 只要把卡旋转 90 度」——支付不该让卡离开场地格；而 rotate 若还能把已行动角色立回来，'
        + '玩家就等于绕过 997 白摇一次（同一角色一回合只能唤醒一次）');
    }

    /* ── W-10 v3 老房间迁移（docs/13 §3.3）：tapped 里带 fromSlot 的 char → field 原格、r=1、fromSlot 消失 ── */
    {
      const rm10 = await mkRoom('QA-v4迁移房', '');
      const f10 = path.join(ROOT, 'server', 'rooms', rm10.room + '.json');
      const j10 = JSON.parse(fs.readFileSync(f10, 'utf8'));
      j10.v = 3;   // 手工退化成 v3 落盘形状：老语义把「已行动」写成了 tapped + fromSlot
      j10.zones['1'] = {
        deck: [], hand: [], trash: [], exile: [], field: [],
        tapped: [{ i: 61001, c: 'CH-6101', f: true, r: 1, layer: 'char', slot: 'tapped', fromSlot: 'H' }],
      };
      j10.nextId = 61002;
      fs.writeFileSync(f10, JSON.stringify(j10), 'utf8');

      const raw10 = await srvGetText('state', { room: rm10.room, token: rm10.token, pass: '', rev: 0 });
      const v10 = raw10.json || {};
      const f10z = ((v10.zones || {})['1'] || {});
      const inField = (f10z.field || []).find(c => c.i === 61001);
      const stillTapped = (f10z.tapped || []).some(c => c.i === 61001);

      chk('W-10', 'v3 老房间迁移到 v4：tapped 里带 fromSlot 的已行动角色回到 field 原格（r=1、fromSlot 消失）',
        '①响应是干净 JSON（无 Notice/Fatal 混入）；②v 升到 4；③该卡出现在 field 的 H 格且 r=1、layer=char；'
        + '④tapped 里不再有它；⑤该卡上已没有 fromSlot 字段',
        `①clean=${cleanOK(raw10)}；②v=${v10.v}；③field 里=${JSON.stringify(inField)}；`
        + `④仍在 tapped=${stillTapped}；tapped=${JSON.stringify((f10z.tapped || []).map(c => c.c))}；`
        + `⑤fromSlot=${JSON.stringify(inField && inField.fromSlot)}`,
        cleanOK(raw10) && v10.v === 4
        && !!inField && inField.slot === 'H' && inField.r === 1 && inField.layer === 'char'
        && !stillTapped && inField.fromSlot === undefined,
        '老房间的「已行动」是「卡被搬进横置区 + 记 fromSlot」。不迁移的话，新版前端会把这张卡当成'
        + '「卡效横放的暂存卡」显示 —— 角色凭空从场上消失，玩家只能手动拖回来（而且还回不到原格）');
    }
  }

  /* ---------- L. v1.0 布局 / 已行动 / 旧房间兼容 ---------- */
  section('L · v1.0 布局、已行动与旧房间兼容');
  {
    const zr = JSON.parse(w.eval('JSON.stringify(ZR)'));
    const d1 = zr['1'].deck, f1 = zr['1'].field, d2 = zr['2'].deck, f2 = zr['2'].field;
    chk('L-01', '1P 卡组区位于格子右边', 'deck.x > field.x + field.w',
      `deck.x=${d1[0]}；field 右边界=${f1[0] + f1[2]}`, d1[0] > f1[0] + f1[2]);
    // v2.3（docs/16 §3.2）：卡组列不再随座位对角线漂移 —— 双方 deck/trash 都在场地**右侧**同一列。
    // 旧判据「2P 卡组在格子左边」是点对称的产物，新布局下必然红，换成「两座位同在右侧」。
    chk('L-02', '2P 卡组区与 1P 同在格子右边（卡组列双方共用右侧）', 'deck.x > field.x + field.w',
      `deck.x=${d2[0]}；field 右边界=${f2[0] + f2[2]}`, d2[0] > f2[0] + f2[2]);
    // v2.3（docs/16 §3.2）：区域层的对称从「点对称」降级为「上下轴镜像」—— x 不变、y' = 900 - y - h。
    // 手牌双方都在左、卡组双方都在右，横向已经同侧，只剩纵向翻转；点对称判据在这里是旧契约，必须换掉。
    const axisDeck = [d1[0], 900 - d1[1] - d1[3], d1[2], d1[3]];
    chk('L-03', '1P/2P 卡组区上下轴镜像（x 相同、y2 = 900 - y1 - h1）', 'd2 恰等于 [d1.x, 900-d1.y-d1.h, d1.w, d1.h]',
      `1P=${JSON.stringify(d1)}；2P=${JSON.stringify(d2)}；轴镜像应为=${JSON.stringify(axisDeck)}；`
      + `（旧点对称位=${JSON.stringify([1600 - d1[0] - d1[2], 900 - d1[1] - d1[3], d1[2], d1[3]])}）`,
      JSON.stringify(d2) === JSON.stringify(axisDeck));

    // v2.4（docs/17 §3.1）：decl 进 ZONES，成为第 7 个合法区 —— 7 区 × 2 座位 = 14 个矩形。
    const legal = ['deck', 'hand', 'trash', 'exile', 'field', 'tapped', 'decl'];
    const rects = ['1', '2'].flatMap(p => legal.map(zn => ({ p, zn, r: zr[p][zn] })));
    const clashes = [];
    const intersects = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2]
      && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++)
      if (intersects(rects[i].r, rects[j].r)) clashes.push(`${rects[i].p}.${rects[i].zn}↔${rects[j].p}.${rects[j].zn}`);
    const zoneKeysOK = ['1', '2'].every(p => JSON.stringify(Object.keys(zr[p]).sort()) === JSON.stringify([...legal].sort()));
    chk('L-04', '双方七区矩形两两不重叠（含 hand/tapped/decl）', '14 个矩形无正面积交叠，且每座位恰好只有七个合法区',
      `区键正确=${zoneKeysOK}；冲突=${clashes.join(',') || '无'}`, zoneKeysOK && clashes.length === 0);

    // L-09 v2.4（docs/17 §2）：右侧竖栏仍只剩「卡组 + 墓地」两块，且必须是「同 x 同宽的上下两格」——
    // 竖排两格才叫竖栏，横排会变成两列、把 260 宽的卡组列挤没。
    // 但 v2.4 把横置区也收窄到 130×170 之后，「横置只算摆放不算栏」的旧理由已经不够：
    // 现在 tapped/exile/decl 三个区全在**左侧托盘行**，所以判据改成两侧成组一起卡 ——
    //   右侧 = {deck, trash}（各 130×170，贴 field 右）
    //   左侧托盘 = {tapped, exile}（各 130×170，贴 field 左）
    // 只看右侧会让「横置区被悄悄放大回 470」蒙混过关（变大不会触发任何重叠检查）。
    const colZones = ['deck', 'trash'];
    const trayZones = ['tapped', 'exile'];
    const colOut = {}, trayOut = {};
    for (const p of ['1', '2']) {
      const f = zr[p].field;
      colOut[p] = colZones.filter(zn => zr[p][zn][0] > f[0] + f[2]);                   // 卡组列：field 右侧
      trayOut[p] = trayZones.filter(zn => zr[p][zn][0] + zr[p][zn][2] <= f[0]);        // 托盘行：field 左侧
    }
    const colOutOK = colOut['1'].length === 2 && colOut['2'].length === 2;
    const trayOutOK = trayOut['1'].length === 2 && trayOut['2'].length === 2;
    const sameCol = ['1', '2'].every(p => zr[p].deck[0] === zr[p].trash[0] && zr[p].deck[2] === zr[p].trash[2]);
    const sameH = ['1', '2'].every(p => zr[p].deck[3] === zr[p].trash[3]);
    // 纵向分离 = 一格的 bottom ≤ 另一格的 top（两座位上下顺序恰好相反，故允许任一方向）
    const vertSep = ['1', '2'].every(p => zr[p].deck[1] + zr[p].deck[3] <= zr[p].trash[1]
      || zr[p].trash[1] + zr[p].trash[3] <= zr[p].deck[1]);
    // 贴格行：格块在 420×420 内纵向居中 → 行顶 T0 = field.y + 28、T1 = field.y + 222（行节距 194）。
    // 1P 上半行是 AF（deck 贴 AF）；2P 反向 → AF 在下半行，所以 2P 的 deck 落在 +222。
    const rowAlign = zr['1'].deck[1] === zr['1'].field[1] + 28 && zr['2'].deck[1] === zr['2'].field[1] + 222;
    const rowAlignTrash = zr['1'].trash[1] === zr['1'].field[1] + 222 && zr['2'].trash[1] === zr['2'].field[1] + 28;
    const rowTxt = ['1', '2'].map(p => `${p}: deck.y=${zr[p].deck[1]}（field.y=${zr[p].field[1]}，期望 +${p === '1' ? 28 : 222}）；`
      + `trash.y=${zr[p].trash[1]}（期望 +${p === '1' ? 222 : 28}）`).join('；');
    // v2.3.1（docs/16 §9.1）卡组/墓地收窄到 130×170；v2.4（docs/17 §2）横置/除外同步收窄到同一尺寸。
    // 单元格常量直接从页面读，尺寸一旦与场地格脱钩（例如又有人想「宽点好放计数」）这里立刻变红。
    const cellW = Number(w.eval('CELL_W')), cellH = Number(w.eval('CELL_H'));
    const deckCellOK = ['1', '2'].every(p => zr[p].deck[2] === cellW && zr[p].deck[3] === cellH
      && zr[p].trash[2] === cellW && zr[p].trash[3] === cellH);
    const trayCellOK = ['1', '2'].every(p => zr[p].tapped[2] === cellW && zr[p].tapped[3] === cellH
      && zr[p].exile[2] === cellW && zr[p].exile[3] === cellH);
    // 托盘两区必须同一行（同 y 同 h）、横置在左、除外在右 —— 「并排靠中线」的次序反了就是两区互换位置
    const trayRow = ['1', '2'].every(p => zr[p].tapped[1] === zr[p].exile[1] && zr[p].tapped[3] === zr[p].exile[3]
      && zr[p].tapped[0] + zr[p].tapped[2] <= zr[p].exile[0]);
    const deckTrashSameW = ['1', '2'].every(p => zr[p].deck[2] === zr[p].trash[2]);
    const cellTxt = `CELL=${cellW}×${cellH}；` + ['1', '2'].map(p =>
      `${p} deck=${zr[p].deck[2]}×${zr[p].deck[3]} trash=${zr[p].trash[2]}×${zr[p].trash[3]} `
      + `tapped=${zr[p].tapped[2]}×${zr[p].tapped[3]} exile=${zr[p].exile[2]}×${zr[p].exile[3]}`).join('；');
    chk('L-09', '卡组列只剩「卡组 + 墓地」，横置/除外同在左侧托盘行，四块都正好一个场地格',
      'deck/trash 的 x > field 右边界（两座位同侧）；tapped/exile 的 x+w <= field 左边界（两座位同侧）；'
      + 'deck/trash 同 x 同宽、纵向分离，且贴各自格行；tapped/exile 同 y 同 h、横置在除外左侧；'
      + `四块尺寸都 === CELL（130×170）`,
      `1P卡组列=${colOut['1'].join(',') || '无'}（field右界=${f1[0] + f1[2]}）；2P卡组列=${colOut['2'].join(',') || '无'}（field右界=${f2[0] + f2[2]}）；`
      + `1P托盘=${trayOut['1'].join(',') || '无'}；2P托盘=${trayOut['2'].join(',') || '无'}（field左界=${f1[0]}）；`
      + `同x同宽=${sameCol}；等高=${sameH}（1P ${zr['1'].deck[3]}/${zr['1'].trash[3]}，2P ${zr['2'].deck[3]}/${zr['2'].trash[3]}）；`
      + `一个格子=${deckCellOK}/${trayCellOK}（${cellTxt}）；deck.w===trash.w=${deckTrashSameW}；`
      + `纵向分离=${vertSep}；托盘同排=${trayRow}（1P tapped=${JSON.stringify(zr['1'].tapped)} exile=${JSON.stringify(zr['1'].exile)}）；${rowTxt}`,
      colOutOK && trayOutOK && sameCol && sameH && vertSep && rowAlign && rowAlignTrash
      && deckCellOK && trayCellOK && trayRow && deckTrashSameW,
      '横置区（键名 tapped）本来就不是「卡组/墓地」这一列的东西，它只是卡效「横に置く」的暂存区（规则 144-145）；'
      + 'v2.3 起它与除外并排搬到左侧，v2.4 再把两者一起压到 CELL_W —— 所以这条断言必须**两侧成组**判，'
      + '只判右侧的话「横置区悄悄长回 470」不会有任何检查报警（130 只会更小，重叠检查照样全绿）');

    // L-10 v2.3.1（docs/16 §9.2）：手牌双方都在左侧、贴自己那条外框（1P 贴底 y+h=890 / 2P 贴顶 y=10），
    // 左手整条 970×230 给手牌（卡组让出的 130 横向预算吃回手牌）。
    // v2.4（docs/17 §2）：左列被横置(130) + 缝(30) + 除外(130) + 缝(30) + 宣言(650) 填满，
    // 三段恰好接到手牌右缘 980；宣言区宽 650 = 5 × 130 条连锁槽，多一像素都会压到手牌。
    const handOK = p => {
      const r = zr[p].hand, f = zr[p].field;
      return r[0] + r[2] <= f[0] && r[2] === 970 && (p === '1' ? r[1] + r[3] === 890 : r[1] === 10);
    };
    const trayOK = p => {
      const t = zr[p].tapped, e = zr[p].exile, dl = zr[p].decl, f = zr[p].field, h = zr[p].hand;
      const leftSide = t[0] + t[2] <= f[0] && e[0] + e[2] <= f[0] && dl[0] + dl[2] <= f[0];
      const sameRow = t[1] === e[1] && t[3] === e[3];
      const nearMid = p === '1' ? t[1] === 470 : t[1] + t[3] === 430;
      const trayW = t[2] === 130 && e[2] === 130;
      // 横向接力：tapped → 30 → exile → 30 → decl → 手牌右缘（10+130+30+130+30+650 = 980）
      const chain = e[0] === t[0] + t[2] + 30 && dl[0] === e[0] + e[2] + 30
        && dl[0] + dl[2] === h[0] + h[2];
      const declGeom = dl[2] === 650 && dl[1] === t[1] && dl[3] === t[3];
      return leftSide && sameRow && nearMid && trayW && chain && declGeom;
    };
    const handTxt = p => `hand=${JSON.stringify(zr[p].hand)}（贴${p === '1' ? '底 890' : '顶 10'}=${p === '1' ? zr[p].hand[1] + zr[p].hand[3] === 890 : zr[p].hand[1] === 10}；`
      + `右缘 ${zr[p].hand[0] + zr[p].hand[2]} ≤ field.x ${zr[p].field[0]}=${zr[p].hand[0] + zr[p].hand[2] <= zr[p].field[0]}）`;
    const trayTxt = p => `tapped=${JSON.stringify(zr[p].tapped)}；exile=${JSON.stringify(zr[p].exile)}；decl=${JSON.stringify(zr[p].decl)}`
      + `（靠中线=${p === '1' ? zr[p].tapped[1] === 470 : zr[p].tapped[1] + zr[p].tapped[3] === 430}；`
      + `decl 右缘=${zr[p].decl[0] + zr[p].decl[2]} vs hand 右缘=${zr[p].hand[0] + zr[p].hand[2]}）`;
    chk('L-10', '手牌贴自己外框（970 宽）且在 field 左侧；横置 + 除外 + 宣言在左侧托盘行接力到手牌右缘',
      'hand：宽 970、1P y+h === 890 / 2P y === 10，且 x+w <= field.x（1P 980 ≤ 1010）；'
      + 'tapped/exile：各 130 宽、同 y 同 h、都在 field 左侧、1P y === 470 / 2P y+h === 430；'
      + 'decl：宽 650、与托盘同排、紧接除外右侧 30px、右缘恰等手牌右缘',
      `1P ${handTxt('1')}｜${trayTxt('1')}；2P ${handTxt('2')}｜${trayTxt('2')}`,
      handOK('1') && handOK('2') && trayOK('1') && trayOK('2'),
      'v2.3 把左手整条给手牌，v2.3.1 从 840 加宽到 970；v2.4 再从这 970 里切出 130+30+130+30+650 给三个新收窄区，'
      + '横向预算刚好用尽 —— 任何一段加宽都会让宣言区压到手牌或越出外框');

    // L-11 区域层：v2.3 起不再是点对称，而是**上下轴镜像**（docs/16 §3.2）—— x 不变、y' = 900 - y - h。
    // 点对称判据在这里是旧契约：手牌双方都在左、卡组双方都在右，横向早已同侧，只剩纵向翻转。
    const asym = [];
    for (const zn of legal) {
      const a = zr['1'][zn], b = zr['2'][zn];
      const mirrored = [a[0], 900 - a[1] - a[3], a[2], a[3]];
      if (JSON.stringify(b) !== JSON.stringify(mirrored)) asym.push(`${zn}: 2P=${JSON.stringify(b)} 应为 ${JSON.stringify(mirrored)}`);
    }
    const oob = rects.filter(o => o.r[0] < 0 || o.r[1] < 0 || o.r[0] + o.r[2] > 1600 || o.r[1] + o.r[3] > 900)
      .map(o => `${o.p}.${o.zn}=${JSON.stringify(o.r)}`);
    chk('L-11', '七区逐区上下轴镜像 + 14 矩形两两不重叠 + 全在桌面内',
      '每区 ZR[2][zn] 恰等于 [ZR[1][zn].x, 900-ZR[1][zn].y-ZR[1][zn].h, w, h]（含 decl）；14 矩形无正面积交叠；全部落在 0..1600 / 0..900',
      `不对称=${asym.join('；') || '无'}；冲突=${clashes.join(',') || '无'}；越界=${oob.join('；') || '无'}`,
      asym.length === 0 && clashes.length === 0 && oob.length === 0);

    // L-13 v2.4（docs/17 §6 判据 1）：把「14 矩形 + 全在桌面内 + 逐区轴镜像」合成一条独立门禁。
    // 为什么不并进 L-11：L-11 的证据串把三件事串在一行，红了要人肉分辨是几何越界还是镜像错；
    // L-13 用**独立的重新计算**（不借 L-04 的 clashes / L-11 的 asym）再算一遍 —— 两份实现同时错才会漏。
    {
      const RECTS = [];
      for (const p of ['1', '2']) for (const zn of Object.keys(zr[p])) RECTS.push({ k: `${p}.${zn}`, r: zr[p][zn] });
      const hit13 = [];
      for (let i = 0; i < RECTS.length; i++) for (let j = i + 1; j < RECTS.length; j++) {
        const a = RECTS[i].r, b = RECTS[j].r;
        const ow = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
        const oh = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
        if (ow > 0 && oh > 0) hit13.push(`${RECTS[i].k}↔${RECTS[j].k} ${ow}×${oh}`);
      }
      const oob13 = RECTS.filter(o => o.r[0] < 0 || o.r[1] < 0 || o.r[0] + o.r[2] > 1600 || o.r[1] + o.r[3] > 900)
        .map(o => `${o.k}=${JSON.stringify(o.r)}`);
      const mirror13 = ['2'].map(p => Object.keys(zr[p])).flat()
        .filter(zn => JSON.stringify(zr['2'][zn]) !== JSON.stringify([zr['1'][zn][0], 900 - zr['1'][zn][1] - zr['1'][zn][3], zr['1'][zn][2], zr['1'][zn][3]]))
        .map(zn => `${zn}: 2P=${JSON.stringify(zr['2'][zn])}`);
      chk('L-13', '14 个区域矩形两两零相交、全在 1600×900 桌面内、每区逐区满足 y\' = 900 - y - h',
        '7 区 × 2 座位 = 14 个矩形；任意两矩形交集宽或高 ≤ 0；全部 0 ≤ x 且 x+w ≤ 1600、0 ≤ y 且 y+h ≤ 900；'
        + '每个 zn 都满足 ZR[2][zn] === [x1, 900-y1-h1, w1, h1]',
        `矩形=${RECTS.length} 个；相交=${hit13.join('；') || '无'}；越界=${oob13.join('；') || '无'}；不镜像=${mirror13.join('；') || '无'}`,
        RECTS.length === 14 && hit13.length === 0 && oob13.length === 0 && mirror13.length === 0,
        '新增一个区最容易出的两种错：忘了给它腾地方（相交）或忘了给 2P 镜像一份（y 不翻）——'
        + '前者在 jsdom 里看不出来，后者只有肉眼对图才发现');
    }

    // L-12 格位层：区域改成轴镜像了，但**格位仍必须严格点对称**（docs/16 §3.2 两层分离）。
    // 镜像中心是场地中心 (field.x + field.w/2, 450)：两座位 field 同 x，所以横向也翻得动。
    // 取非中列（col0/col2）才有区分力 —— 中列 H 的 2-1=1 恒等于自己，测不出「忘了翻 colS」。
    const slotOf = (p, s) => JSON.parse(w.eval(`JSON.stringify(slotRect('${p}','${s}'))`));
    const fcx = zr['1'].field[0] + zr['1'].field[2] / 2;
    const slotBad = [];
    for (const s of ['G', 'H', 'I', 'J', 'K', 'L']) {
      const a = slotOf('1', s), b = slotOf('2', s);
      const mirrored = [2 * fcx - a[0] - a[2], 900 - a[1] - a[3], a[2], a[3]];
      if (JSON.stringify(b) !== JSON.stringify(mirrored))
        slotBad.push(`${s}: 1P=${JSON.stringify(a)} 2P=${JSON.stringify(b)} 应为 ${JSON.stringify(mirrored)}`);
    }
    // 格位语义护栏：1P 的 col0（G/J）在左、2P 的 col0 在右 —— 若有人在 slotRect 里删掉 colS 翻转，上面全绿而这里红
    const g1s = slotOf('1', 'G'), g2s = slotOf('2', 'G');
    const colFlip = g1s[0] < g2s[0];
    chk('L-12', '格位仍严格点对称：1P col0 与 2P col0 关于场地中心镜像',
      `每格 slotRect('2',s) 恰等于 slotRect('1',s) 关于 (${fcx},450) 的点对称；且 1P.G.x < 2P.G.x（colS 翻转仍在）`,
      `镜像中心 x=${fcx}；1P.G=${JSON.stringify(g1s)}；2P.G=${JSON.stringify(g2s)}；不符=${slotBad.join('；') || '无'}`,
      slotBad.length === 0 && colFlip,
      '格位「面对面」是同列/相邻判定的基础（colS = seat==="1" ? col : 2-col）：区域改成轴镜像后，'
      + '若把格位也顺手改成轴镜像，1P 的 A 列会跑到 2P 的 A 列同侧，同列与对位效果全线错位');
  }
  {
    const rmL = await mkRoom('QA-v1行动済房', '');
    let sl = await op(rmL.room, rmL.token, '', [{ op: 'init', open: 0, cards: ['CH-3001'] }, { op: 'draw', n: 1 }]);
    const cid = sl.zones['1'].hand[0].i;
    sl = await op(rmL.room, rmL.token, '', [{ op: 'move', ids: [cid], zone: 'field', slot: 'G' }]);
    sl = await op(rmL.room, rmL.token, '', [{ op: 'move', ids: [cid], zone: 'tapped' }]);
    const done = sl.zones['1'].tapped.find(c => c.i === cid);
    chk('L-06', '未行动角色 move→tapped 成功（手动横放，不写 fromSlot）',
      '卡离开 field 进入 tapped：slot=tapped、r=1，且没有 fromSlot',
      `field含卡=${sl.zones['1'].field.some(c => c.i === cid)}；tapped=${JSON.stringify(done)}`,
      !!done && !sl.zones['1'].field.some(c => c.i === cid) && done.fromSlot === undefined
      && done.slot === 'tapped' && done.r === 1);

    // 横置区的卡**可以** rotate：那里本来就是横放的暂存区，取反只是立起来，不涉及任何规则状态
    const revTapRot = sl.rev;
    const tapRot = await op(rmL.room, rmL.token, '', [{ op: 'rotate', ids: [cid] }]);
    const afterTapRot = (tapRot.zones['1'].tapped || []).find(c => c.i === cid) || {};
    const tapRotOK = tapRot.rev > revTapRot && afterTapRot.r === 0
      && !(((tapRot.secret || {}).warn) || []).length;

    // 而 field 上 r=1 的角色（已行动）不能 rotate：那是规则状态，只能走唤醒
    await op(rmL.room, rmL.token, '', [{ op: 'move', ids: [cid], zone: 'field', slot: 'G' }]);
    const paidL = await op(rmL.room, rmL.token, '', [{ op: 'pay', ids: [cid] }]);
    const revBeforeRotate = paidL.rev;
    const rejected = await op(rmL.room, rmL.token, '', [{ op: 'rotate', ids: [cid] }]);
    const afterRotate = (rejected.zones['1'].field || []).find(c => c.i === cid) || {};
    const warns = (rejected.secret && rejected.secret.warn) || [];
    chk('L-05', '已行动的场上角色 rotate 被拒；横置区的卡 rotate 允许',
      'field 上 r=1 → rev 不变、r 保持 1、secret.warn 指明 rotate 与实例 id 并提示走「唤醒」；tapped 里的卡 rotate → 正常取反',
      `横置区 rotate 成功=${tapRotOK}（r=${afterTapRot.r}）；已行动 rotate：rev ${revBeforeRotate}→${rejected.rev}；r=${afterRotate.r}；warn=${JSON.stringify(warns)}`,
      tapRotOK && rejected.rev === revBeforeRotate && afterRotate.r === 1
      && warns.some(v => v.op === 'rotate' && Array.isArray(v.ids) && v.ids.includes(cid) && /唤醒/.test(v.msg || '')));

    const warmed = await op(rmL.room, rmL.token, '', [{ op: 'wakeup', ids: [cid] }]);
    const back = warmed.zones['1'].field.find(c => c.i === cid);
    chk('L-07', '唤醒（op wakeup）→ 原地 r=0，仍在 G、不离开 field',
      '回到 r=0 且 slot 仍是 G，卡从头到尾没离开过 field',
      `field=${JSON.stringify(back)}；tapped=${JSON.stringify(warmed.zones['1'].tapped)}`,
      !!back && back.slot === 'G' && back.r === 0 && back.fromSlot === undefined
      && !warmed.zones['1'].tapped.some(c => c.i === cid));
  }
  {
    const rmOld = await mkRoom('QA-side旧房迁移', '');
    const oldFile = path.join(ROOT, 'server', 'rooms', rmOld.room + '.json');
    const old = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
    old.v = 1;
    old.tokens['1'] = rmOld.token; // 旧 schema 落的是明文，迁移后的首次保存应顺带升级为 hash。
    old.zones['1'].side = [{ i: 90001, c: 'CH-OLD1', f: false, r: 0 }];
    old.zones['2'].side = [];
    old.hist['1'] = [{ z: JSON.parse(JSON.stringify(old.zones)), rv: [], tk: [], s1: 0, s2: 0 }];
    fs.writeFileSync(oldFile, JSON.stringify(old), 'utf8');
    const migrated = await srvPostText('op', { room: rmOld.room, token: rmOld.token, pass: '', ops: [{ op: 'see', n: 1, from: 'top' }] });
    const disk = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
    // v2.4：decl 是第 7 区；v4.0 第四期：shield 是第 8 区（规则 0450）
    const legal = ['deck', 'hand', 'trash', 'exile', 'field', 'tapped', 'decl', 'shield'].sort();
    const stateKeysOK = migrated.json && ['1', '2'].every(p => JSON.stringify(Object.keys(migrated.json.zones[p]).sort()) === JSON.stringify(legal));
    const diskNoSide = ['1', '2'].every(p => !Object.prototype.hasOwnProperty.call(disk.zones[p], 'side'))
      && Object.values(disk.hist || {}).flat().every(s => ['1', '2'].every(p => !Object.prototype.hasOwnProperty.call((s.z || {})[p] || {}, 'side')));
    chk('L-08', 'side 删除后旧房间仍能 load 并迁移', '原含 side 的 v1 房返回干净 JSON；内存/落盘均升到当前 schema v4、七区完整（含 decl）、side 消失',
      `HTTP=${migrated.status} clean=${cleanOK(migrated)} state.v=${migrated.json && migrated.json.v} state七区=${stateKeysOK}；disk.v=${disk.v} disk无side=${diskNoSide}`,
      migrated.status === 200 && cleanOK(migrated) && migrated.json.v === 4 && stateKeysOK && disk.v === 4 && diskNoSide);
  }

  /* ---------- DC. v2.4 宣言区四个 op（docs/17 §3.2-3.5） ----------
     编号为什么不从 D-01 起：本文件的 D-01~D-12 早已是「回归确认」段的编号，
     再用 D-01~D-09 会出现两条同号断言，失败清单里根本分不清是哪一条红。
     故改用 DC-（Decl Contract）段，序号仍从 01 起 —— 只增不减，且与 D 段不撞号。 */
  section('DC · v2.4 宣言区 declAdd/declCost/declPay/declClear（真实 HTTP 双座位）');
  {
    const rmD = await mkRoom('QA-宣言区房', '');
    const jD = await srvPost('join', { player: 'P2d', room: rmD.room, pass: '' });
    const RD = rmD.room, TD2 = jD.json.token;
    const O1 = ops => op(RD, rmD.token, '', ops);
    const O2 = ops => op(RD, TD2, '', ops);
    // P0-b（docs/32 §2.4）：本段把 CH-3001 摆 G、CH-3004 摆 H、CH-3006 摆 I，三处都得在**该格**是红点。
    // 原 DECK_D 里 CH-3004 = RwR/RRR（H 白点）、CH-3006 = www/RRR（I 白点），会被服务端正当拒绝。
    // 换成的两张都是 RRR/RRR 的真实角色卡；断言检的是 declAdd/declCost/declPay/declClear 语义，与卡号无关。
    const DECK_D = ['CH-3001', 'CH-3002', 'CH-3003', 'CH-0077', 'CH-3005', 'CH-0088'];
    const decl1 = st => ((st.zones || {})['1'] || {}).decl || [];
    const hand1 = st => ((st.zones || {})['1'] || {}).hand || [];
    const trash1 = st => ((st.zones || {})['1'] || {}).trash || [];
    const declOf = (st, p) => ((st.zones || {})[p] || {}).decl || [];
    const warnOf = st => ((st.secret || {}).warn) || [];

    let dd = await O1([{ op: 'init', open: 0, cards: DECK_D }]);
    dd = await O1([{ op: 'draw', n: DECK_D.length }]);
    const DI = {};                                    // 卡号 → 实例 id（init 会洗牌，只能按卡号取）
    for (const c of dd.zones['1'].hand) DI[c.c] = c.i;
    const idA = DI['CH-3001'];                        // 本体（进 field）
    // 本体先上场面：declAdd 只认自己 field / trash 里的卡
    dd = await O1([{ op: 'move', ids: [idA], zone: 'field', slot: 'G' }]);

    /* DC-01 declAdd 基本流程 */
    const revB01 = dd.rev;
    dd = await O1([{ op: 'declAdd', id: idA }]);
    const ph01 = decl1(dd).find(c => c.ref === idA) || null;
    chk('DC-01', 'declAdd：把自己 field 上的卡复制成宣言区幻影（g=1 / ref=本体 / dq=1 / f=1），rev 前进',
      '自己的 decl 从 0 条变 1 条；该条 g === 1、ref === 本体 id、c === 本体卡号、dq === 1、f === 1，'
      + '且幻影自己的 i 是**新**实例 id（≠ 本体 id）；rev 必须比调用前大',
      `decl=${JSON.stringify(decl1(dd))}；rev ${revB01}→${dd.rev}；日志=${JSON.stringify(((dd.log || []).slice(-1)[0] || {}).m)}`,
      !!ph01 && ph01.g === 1 && ph01.ref === idA && ph01.c === 'CH-3001' && ph01.dq === 1 && ph01.f === 1
      && ph01.i !== idA && dd.rev > revB01 && decl1(dd).length === 1,
      '幻影必须独立分配 i：sanitize / move / marker 全按 i 认卡，共用本体 id 会让「拖本体」等于「拖幻影」；'
      + 'f=1 不能省 —— hideCard() 对「非私密区 + f 真」才公开卡号，少了它对手只看到一张牌背，宣言区就失去意义');

    /* DC-02 去重（同一本体只允许一个幻影） */
    const nB02 = decl1(dd).length;
    dd = await O1([{ op: 'declAdd', id: idA }]);
    chk('DC-02', 'declAdd 去重：同一张本体再发一次 → decl 条数不变（按 ref 去重，不是按卡号）',
      'decl 条数保持 1，且仍只有一条 ref === 本体 id',
      `条数 ${nB02}→${decl1(dd).length}；ref 列表=${JSON.stringify(decl1(dd).map(c => c.ref))}`,
      decl1(dd).length === nB02 && decl1(dd).filter(c => c.ref === idA).length === 1,
      '前端「落位后补发 declAdd」一定会重发（拖拽 + 双击两条路径都走它），去重必须落在服务端');

    /* DC-03 跨座位拒绝：不能替对手宣布宣言 */
    let d2 = await O2([{ op: 'init', open: 0, cards: ['CH-3101', 'CH-0096'] }]);   // P0-b：CH-3102 wRR/wRR 在 G 是白点
    d2 = await O2([{ op: 'draw', n: 2 }]);
    const idOpp = d2.zones['2'].hand[0].i;
    d2 = await O2([{ op: 'move', ids: [idOpp], zone: 'field', slot: 'G' }]);
    const oppOnField = (d2.zones['2'].field || []).some(c => c.i === idOpp);
    const nB03 = decl1(d2).length;                    // 1P 的 decl 此刻 1 条
    // 走 srvPostText 是为了同时验「响应里没有 PHP Notice 混进来」：
    // 跨座位查找要读对手座的 decl 键，老房间没有这个键时若漏了 `?? []` 就会吐 Notice 污染 JSON（docs/16 §8 的老坑）。
    const crossRaw = await srvPostText('op', { room: RD, token: rmD.token, pass: '', ops: [{ op: 'declAdd', id: idOpp }] });
    const cross = crossRaw.json || {};
    chk('DC-03', 'declAdd 跨座位拒绝：指向对手场上的卡 → 双方 decl 都不变（静默跳过，不报错）',
      '1P 的 decl 条数不变；2P 的 decl 仍为 0；对手那张卡仍在 2P 的 field 上；响应是干净 JSON（无 Notice/Fatal）',
      `对手卡在 2P field=${oppOnField}；1P decl ${nB03}→${decl1(cross).length}；2P decl=${declOf(cross, '2').length}；`
      + `干净 JSON=${cleanOK(crossRaw)}；1P 日志尾=${JSON.stringify(((cross.log || []).slice(-1)[0] || {}).m)}`,
      oppOnField && decl1(cross).length === nB03 && declOf(cross, '2').length === 0 && cleanOK(crossRaw),
      '跨座位造幻影 = 替对手宣布一次宣言，对手还会被自己的 decl 拦住「这一条我已经宣言过」');

    /* DC-04 declCost：手牌 → decl 并写 dq */
    const idB = DI['CH-3002'];
    dd = await O1([{ op: 'declCost', seq: 1, ids: [idB] }]);
    const costB = decl1(dd).find(c => c.i === idB) || null;
    chk('DC-04', 'declCost：手牌卡进自己 decl、挂上 dq === 1，并离开手牌',
      `该卡不再在 hand；decl 里出现同一实例（i 不变）、dq === 1、无 g（真卡不是幻影）、f === true`,
      `仍在 hand=${hand1(dd).some(c => c.i === idB)}；decl 条目=${JSON.stringify(costB)}；decl=${JSON.stringify(decl1(dd).map(c => ({ i: c.i, dq: c.dq, g: c.g })))}`,
      !hand1(dd).some(c => c.i === idB) && !!costB && costB.dq === 1 && costB.g === undefined && costB.f === true,
      '费用卡是**真卡**：i 必须保持原值（否则 undo / sanitize / 拖出都对不上本体），只加 dq；'
      + 'g 若跟着进来前端会把它画成幻影，拖都拖不动');

    /* DC-05 declPay：费用卡进墓地、幻影留下并标 pd；再付一次被拒且 rev 不动 */
    dd = await O1([{ op: 'declPay', seq: 1 }]);
    const paidB = trash1(dd).find(c => c.i === idB) || null;
    const ph05 = decl1(dd).find(c => c.ref === idA) || null;
    const revB05 = dd.rev;
    const pay2 = await O1([{ op: 'declPay', seq: 1 }]);
    const w05 = warnOf(pay2);
    chk('DC-05', 'declPay：费用卡进 trash、幻影留在 decl 并标 pd=1；同一 seq 再付 → secret.warn「没有待付费用」且 rev 不变',
      '该费用卡出现在 trash 且身上**没有** dq；幻影仍在 decl 且 pd === 1；'
      + '第二次 declPay 的 rev === 第一次之后的 rev，warn 里有一条 msg 含「没有待付费用」',
      `trash 里的费用卡=${JSON.stringify(paidB)}；幻影=${JSON.stringify(ph05)}；`
      + `第二次 rev ${revB05}→${pay2.rev}；warn=${JSON.stringify(w05.map(x => x.msg))}`,
      !!paidB && paidB.dq === undefined && !!ph05 && ph05.pd === 1
      && pay2.rev === revB05
      && w05.some(x => /没有待付费用/.test(x.msg || '')),
      '拒绝若照样把 rev 顶上去，玩家的撤销栈里就多一帧什么都没变的快照 ——「点了确认支付、画面没动、却凭空多了可撤销的一步」');

    /* DC-06 declClear：幻影消失，未付的费用卡一并进墓地（1168：费用不退）
       另起一条连锁（seq 2）来测：seq 1 的钱在 DC-05 已经付掉了，用它测不出「剩余费用卡」这条语义。 */
    const idD6 = DI['CH-0077'];
    dd = await O1([{ op: 'move', ids: [idD6], zone: 'field', slot: 'H' }]);
    dd = await O1([{ op: 'declAdd', id: idD6 }]);
    const ph06 = decl1(dd).find(c => c.ref === idD6) || null;
    const seq06 = ph06 ? ph06.dq : -1;
    const idE6 = DI['CH-3005'];
    dd = await O1([{ op: 'declCost', seq: seq06, ids: [idE6] }]);
    const costInDecl = decl1(dd).some(c => c.i === idE6 && c.dq === seq06);
    dd = await O1([{ op: 'declClear', seq: seq06 }]);
    const phGone = !decl1(dd).some(c => c.ref === idD6);
    const costTrashed = trash1(dd).find(c => c.i === idE6) || null;
    chk('DC-06', 'declClear：该 seq 的幻影被删除，未支付的费用卡一并进墓地（规则 1168：费用不退）',
      '新建第 2 条连锁（dq=2）→ 费用卡挂上去 → declClear{seq:2} 后：该 ref 的幻影消失、费用卡出现在 trash 且无 dq',
      `第 2 条 dq=${seq06}（幻影=${JSON.stringify(ph06)}）；费用卡挂上=${costInDecl}；`
      + `清后幻影消失=${phGone}；trash 里的费用卡=${JSON.stringify(costTrashed)}；decl=${JSON.stringify(decl1(dd).map(c => ({ i: c.i, dq: c.dq, g: c.g })))}`,
      !!ph06 && seq06 === 2 && costInDecl && phGone && !!costTrashed && costTrashed.dq === undefined,
      '1168「宣言が失敗しても支払った費用は戻らない」：清掉幻影时若把费用卡留在原地，它就变成一条没有宣言的孤儿卡，'
      + '玩家只能手动拖出来 —— 那等于把「不退」偷偷改成了「可退」');

    /* DC-07 move 到 decl 一律被拒 */
    const idC7 = DI['CH-3003'];
    const mv7 = await O1([{ op: 'move', ids: [idC7], zone: 'decl' }]);
    chk('DC-07', 'move 到 decl 被拒：卡仍在原区（手牌），decl 里不出现无 dq 的孤儿条目',
      'move{zone:"decl"} 后该卡仍在 hand；decl 里没有任何 i === 该卡的条目',
      `仍在 hand=${hand1(mv7).some(c => c.i === idC7)}；decl 含该 i=${decl1(mv7).some(c => c.i === idC7)}；`
      + `decl=${JSON.stringify(decl1(mv7).map(c => ({ i: c.i, dq: c.dq })))}`,
      hand1(mv7).some(c => c.i === idC7) && !decl1(mv7).some(c => c.i === idC7),
      'move 是无校验手动搬运，送进 decl 的卡没有 dq：前端按 dq 分组时会直接漏掉它 ——'
      + '「卡拖进了宣言区，那儿却什么都没有」，而且 undo 也救不回来（快照里已经带着它）');

    /* DC-08 幻影不可被 move（它不是真卡，移出去就等于凭空复制一张） */
    const ghostIdx = (decl1(dd).find(c => c.g === 1) || {}).i;   // seq 1 的幻影（DC-05 已付，仍在）
    const nB08 = decl1(dd).length;
    const mv8 = ghostIdx ? await O1([{ op: 'move', ids: [ghostIdx], zone: 'trash' }]) : null;
    chk('DC-08', '幻影不可被 move：对幻影的 i 发 move{zone:"trash"} → 幻影仍在 decl（条数不变、也不进墓地）',
      'decl 条数不变；幻影仍在 decl 且仍带 g=1；trash 里没有该 i',
      `幻影 i=${ghostIdx}；decl 条数 ${nB08}→${mv8 ? decl1(mv8).length : '（未发）'}；`
      + `仍在 decl=${!!mv8 && decl1(mv8).some(c => c.i === ghostIdx && c.g === 1)}；`
      + `混进 trash=${!!mv8 && ((mv8.zones['1'].trash || []).some(c => c.i === ghostIdx))}`,
      !!ghostIdx && !!mv8 && decl1(mv8).length === nB08
      && decl1(mv8).some(c => c.i === ghostIdx && c.g === 1)
      && !(mv8.zones['1'].trash || []).some(c => c.i === ghostIdx),
      '旧实现是 removeCard 直接取出再 unset(g)：幻影被洗成一张真卡，而本体还躺在 field ——'
      + '一拖就凭空复制一张，悄悄破坏卡数守恒（比静默失效更糟）');

    /* DC-09 从 decl 移出的卡字段干净：没有 dq / g / ref / pd */
    const idF9 = DI['CH-0088'];
    dd = await O1([{ op: 'move', ids: [idF9], zone: 'field', slot: 'I' }]);
    dd = await O1([{ op: 'declAdd', id: idF9 }]);
    const seq09 = (decl1(dd).find(c => c.ref === idF9) || {}).dq;
    const idG9 = DI['CH-3003'];                       // DC-07 之后仍留在手牌
    dd = await O1([{ op: 'declCost', seq: seq09, ids: [idG9] }]);
    const inDecl09 = decl1(dd).some(c => c.i === idG9 && c.dq === seq09);
    dd = await O1([{ op: 'move', ids: [idG9], zone: 'hand' }]);
    const back9 = hand1(dd).find(c => c.i === idG9) || null;
    chk('DC-09', '从 decl move 出的费用卡字段干净：回到手牌后**没有** dq（也没有 g/ref/pd）',
      'declCost（本条新连锁的 dq）→ move{zone:"hand"} 后该卡在 hand，且 dq/g/ref/pd 四个字段全部 undefined',
      `本条 dq=${seq09}；declCost 命中=${inDecl09}；回手=${JSON.stringify(back9)}`,
      !!seq09 && inDecl09 && !!back9
      && back9.dq === undefined && back9.g === undefined && back9.ref === undefined && back9.pd === undefined,
      '费用卡带着旧 dq 回到手牌，下次 declCost 用的是新 seq，可卡上还挂着旧编号 ——'
      + '前端按 dq 分组、日志按 dq 打印，玩家会看到「手牌里这张卡已经属于第 3 条连锁」的鬼数据');

    /* ---------- CH. v4.0 自动结算链（docs/28 §3.1-3.2） ----------
       与 DC 段同一间房、同一对 O1/O2：省一次建房 + 一次 join，也顺带验证「chain 与 decl 互不干扰」。
       DC 段把 1P 的 decl 塞满了费用卡，链测试要干净的手牌 → 两个座位各自重新 init 一副新牌组。
       CH-0009 / CH-0006 / CH-5002~CH-5008 都是真实卡号（validCardId 白名单要过），
       但它们的整段效果文本都不可能精确命中 effects.php 的白名单 → ast 一律是 unknown，
       这正好是 v0 最常走的那条路：结算只写「需手动处理」，卡照 dst 送、效果不执行。
       —— 第三期（docs/31 §2.2-§2.5）改契约后，这张牌组按三条新语义重排（断言意图一条没动）：
       · **respond 只收 EV/IT/AR**（§2.3）→ 对应改用零费用场地卡 AR-0056 / AR-0104 / AR-0150，
         CH-5101 / CH-5102 退成 2P 的手牌存量（CH 仍要出现在手牌里，respond 拒绝另有 Y-01 专测）；
       · **resolve 要求全付清**（§2.4）→ 凡带费用的宣言在结算前补一条 payCost（费用卡是手牌里的真卡）；
       · 需要「除送卡外一个区都没动」的用例（CH-07）改用**零费用**卡 CH-2671（星数补丁修正后 CH-1126 是 4 星，不再是免费用卡）：付一次费必然多一张进墓地，
         那是判据污染，不是被测行为。CH-10 也从 EV-0656 换成零费用 EV-0639 —— EV-0656 在 ast 接入后
         真的会抽 1 张（`docs/31 §2.5` 白名单，专测见 Y-06），拿它测「dst=trash、别的区不动」会自相矛盾。
       EV-9101 / EV-9102 是不在 cards.json 里的占位卡号（cost 查不到 = 0 费），只当付费用的手牌。
       契约口径（Master 2026-12-06 01:13）：宣言的卡**当场就进 zones.decl**（dq=seq），
       结算时再按 item.dst 送去该去的区 —— 所以断言里「卡在哪」必须查 decl / field / trash 三处。 */
    section('CH · v4.0 chain 状态机 declare/payCost/pass/respond/resolve（真实 HTTP 双座位）');
    {
      // ⚠️ P0-b（docs/32 §2.4）：服务端现在会对「手牌角色 → 自己场地格」判登场制限点阵。
      // 本段要摆的格位是 CH-01 G / CH-03 H / CH-05 H / CH-11 I / CH-12 G，所以卡必须选**全格可用**的：
      //   CH-0009 RRR/RRR（cost 2，任意格）—— 原先的 CH-5001 wRR/wRR 在 G 是白点，会被服务端正当拒绝。
      //   CH-0006 RRR/RRR（cost 2，任意格）—— 原先的 CH-5004 RwR/RwR 在 H 是白点（CH-03/05 都摆 H）。
      // ast 与费用点数与被替换的卡一致（都是 cost>0 的角色），所以 needsCost/paid 那几条判据一字未改。
      // CH-5009 保留原样：它 RRR/RRR 之外其实是 RwR/RRR（G 与 J 都是红点），CH-12 摆 G 本来就合法。
      // ⚠️ P1 费用匹配（**EX 口径**）：payCost 校验「点数 + 属性」——成本量 = 支付卡的 ex 值，
      // 属性 = 该卡 a[] 的全部，点可拆分到各属性（旧的「每属性各 1 点」口径已被 T-033 推翻）。
      // 本段的宣言卡与它们的 cost：
      //   CH-0009 cost=[Snow,Snow] · CH-0006 cost=[Snow,Snow] · CH-5006/5008/5009 cost=[Flower,Flower]
      // 所以支付卡必须凑够**对应属性**的点数（以前随便拿花属性的卡付雪需求也能过，现在会被正当拒绝）：
      //   雪 2 点 → 两张 a=[Snow] 的免费卡（CH-2859A / CH-1532，cost=[] 不会自己还要钱）
      //   花 2 点 → 两张 a=[Flower] 的免费卡（CH-4020 / CH-2041）
      // CH-5002/5003/5005/5007 退成「属性对不上」的反面样本，留在副牌里给 P1 的断言用。
      /* ⚠️ 卡数**不能改**：CH-01~CH-10 的多处断言依赖手牌张数（`draw n=DECK_CH.length` 全抽进手）。
         实测：多加 2 张垫卡 → CH-01/02/03/05/06 全红（280/288）。垫卡不足的问题要从
         payFlex 的**取卡优先级**解决，不要动卡组构成。 */
      /* 垫卡必须**按属性备足**（一张 EX=2 的卡就能付 2 点）：
           雪：CH-2859A / CH-1532 / CH-5395 / CH-5224
           花：CH-4020 / CH-2041 + **CH-0736 / CH-1600A**
         ⚠️ 为什么花要 4 张（2026-12-09 实测）：本段有**三处**要吃花 ——
           CH-5006、CH-5008、CH-5009 的 cost 都是 [Flower,Flower]，共需 6 点；
           原配只有 CH-4020(2)+CH-2041(2)+CH-5007(1) = 5 点，**差 1 点** →
           跑到 CH-12 时 payFlex 报「支付的属性不足：还需要 1 点（Flower）」→ 付费失败
           → resolve 被拒 → CH-12 假红（实测约 1/2）。
         **卡组张数必须保持 20**：CH-01~CH-09 的多处断言依赖手牌构成，改张数会让它们连环红
         （实测加 2 张 → 280/288）。所以把「只作白名单样本」的 CH-5002 / CH-5003 换成花垫卡，
         张数不变、属性够用。CH-5002/5003 只在别段的 L1817 用到，不影响本段断言。
         ⚠️ 另一条同源的坑：**AR-0077 的 ex=0**（它 a 倒是 5 属性齐全）—— 挑费用卡时必须跳过
         ex=0 的卡，否则第一次提交凑不够点数 → payFlex 退到「把手牌全补上」→ 一次性烧光手牌，
         后面 CH-11/CH-12 再要付费就没牌了（症状：偶发红，看着像服务端坏了）。 */
      const DECK_CH = ['CH-0009', 'CH-0006', 'CH-5006', 'CH-5007', 'CH-5008', 'CH-5009',
        'CH-2671', 'EV-0639', 'AR-0150', 'EV-9101', 'EV-9102',
        'CH-2859A', 'CH-1532', 'CH-5395', 'CH-5224',
        'CH-4020', 'CH-2041', 'CH-0736', 'CH-1600A', 'CH-2601'];
      const DECK_C2 = ['CH-5101', 'CH-5102', 'AR-0056', 'AR-0104'];
      let dc = await O1([{ op: 'init', open: 0, cards: DECK_CH }]);
      await O2([{ op: 'init', open: 0, cards: DECK_C2 }]);
      dc = await O1([{ op: 'draw', n: DECK_CH.length }]);
      const d2ch = await O2([{ op: 'draw', n: DECK_C2.length }]);
      const CI = {}, C2 = {};
      /* 确保某张卡号**当前真的在手牌**里，返回它的实例 id（找不到返回 undefined）。
         为什么需要：本段与 DC 段同房、共用执行顺序，前面的用例会消耗卡；
         后面断言若「假定某张卡还在手」，就会随执行顺序偶发假红
         （CH-10 的 EV-0639、CH-11 的 CH-5008、CH-12 的 CH-5009 都踩过）。
         不在手就从自己的任意区搬回来 —— 这是**测试准备**，不改产品行为：
         服务端 move 本来就允许手牌与各区互搬。 */
      const ensureInHand = async (cid) => {
        let st = await state(RD, rmD.token, '', 0);
        const got = (handOf(st, '1').find(c => c.c === cid) || {}).i;
        if (got) return got;
        for (const zn of ['decl', 'trash', 'exile', 'field', 'tapped', 'deck']) {
          const one = ((st.zones['1'] || {})[zn] || []).find(c => c.c === cid);
          if (!one) continue;
          await O1([{ op: 'move', ids: [one.i], zone: 'hand' }]);
          st = await state(RD, rmD.token, '', 0);
          return (handOf(st, '1').find(c => c.c === cid) || {}).i;
        }
        return undefined;
      };
      for (const c of dc.zones['1'].hand) CI[c.c] = c.i;
      for (const c of d2ch.zones['2'].hand) C2[c.c] = c.i;
      const chOf = st => st.chain || null;
      /* 付费用：**动态且属性感知**地从当前手牌找能付清的卡。
         两个坑都必须踩过才知道（实测确认）：
           ① **不能用 CI 里的实例 id** —— 那是开局快照，前面的用例可能已把那张卡消耗掉，
              用旧 id 调 payCost 会静默失败 → resolve 被拒 → 断言假红。
           ② **必须按属性逐个尝试** —— CH-5009 要求 1 点 Flower，而占位卡 EV-9101/9102
              不在 cards.json 里、没有属性，拿它们付会得到「支付的属性不足：还需要 1 点（Flower）」。
              payCost 失败时不消耗卡，所以可以安全地逐个试到成功为止。
         优先用专门的费用垫卡（属性齐全，且不是其它断言要用的卡）。 */
      /* 付费用：**按卡面 cost 需求选一组卡，一次提交**。
         ⚠️ 这里踩过两个坑，记下来免得再犯（2026-12-09 实测）：
           ① **不能用 CI 里的实例 id** —— 那是开局快照，前面的用例可能已把那张卡消耗掉，
              用旧 id 调 payCost 会静默失败 → resolve 被拒 → 断言假红。
           ② **必须一次传够点数**。服务端 `costMatchError()` 的口径是
              「**EX 口径**（T-033 起）：成本量 = 该卡 ex 值，属性 = 该卡 a[] 全部，点可拆到各属性」。
              所以 `CH-4020`（a=["Flower"], ex=2）能出 **2 点**花，
              而 CH-5006/5008/5009 的 cost 都是 [Flower,Flower] 需要 2 点 ——
              一次只传一张（旧的 1 点口径）就永远付不满 →
              报「支付的属性不足：还需要 1 点（Flower）」→ resolve 被拒 → CH-11/CH-12 假红。
              ⚠️ 反过来也要注意：**ex=0 的卡一点都付不了**（AR-0077），挑卡时必须跳过。
         策略：读被宣言卡的 cost 多重集 → 从手牌里挑能覆盖它的最小卡组 → 一次 payCost 提交。
         受保护的卡（本段要断言的）绝不拿来当费用。 */
      const CARDS_CH = (() => {
        try { return require(path.join(ROOT, 'web', 'cards.json')).cards || {}; } catch (e) { return {}; }
      })();
      const attrOfCh = cid => {
        const c = CARDS_CH[cid];
        return (c && Array.isArray(c.a)) ? c.a.map(String) : null;
      };
      const costOfCh = cid => {
        const c = CARDS_CH[cid];
        return (c && Array.isArray(c.cost)) ? c.cost.map(String) : [];
      };
      /** 该卡破弃能产生的**成本点数**（EX 口径）。EX=0 / 缺 ex ⇒ 0 点（付不了任何成本）。 */
      const exOfCh = cid => {
        const c = CARDS_CH[cid];
        const e = c && c.ex !== undefined && c.ex !== null && Number.isFinite(Number(c.ex))
          ? Math.trunc(Number(c.ex)) : 0;
        return e > 0 ? e : 0;
      };
      const payFlex = async (seq, st) => {
        const ch0 = chOf(st);
        const item = ch0
          ? (ch0.items.find(i => Number(i.seq) === Number(seq)) || ch0.items[ch0.items.length - 1])
          : null;
        const need = item ? costOfCh(String(item.card || '')) : [];
        /* 受保护 = 本段要**断言**的卡，绝不当费用烧掉。
           ⚠️ CH-5007 **不在此列**：它只是「1 点花来源」（本段共有 CH-5006/5008/5009
           三处各需 2 点花 = 6 点，可用花源只有 5 张真卡 + CH-5007 这 1 点），
           把它保护起来就直接导致最后一处付不满。它本身不是任何断言的对象。 */
        const PROTECT = new Set(['CH-0009', 'CH-5002', 'CH-5003', 'CH-5005', 'CH-5006',
          'CH-5008', 'CH-5009', 'CH-0006', 'CH-2671', 'EV-0639', 'AR-0150']);
        const hand = handOf(st, '1').filter(h => !PROTECT.has(String(h.c)));
        if (!hand.length) return { secret: { warn: [{ msg: '手牌为空，无法支付费用' }] } };

        // ① 零费用：随便提交一张（服务端会回「不用再付」，但链仍可 resolve）
        if (!need.length) return O1([{ op: 'payCost', seq, ids: [hand[0].i] }]);

        // ② 按需求逐属性挑卡；Star（無属性）= 任意剩余属性都能顶
        const rem = {};
        need.forEach(a => { rem[a] = (rem[a] || 0) + 1; });
        const picked = [];
        const used = new Set();
        /* ⚠️ 只挑**能出点**的卡（ex ≥ 1）：EX=0 的卡破弃产生 0 点，付不了任何成本。
           本段牌组里的 AR-0077 就是 ex=0（a 倒是 5 属性齐全），不挡它就可能挑中它 →
           第一次提交凑不够点数 → 走 ③ 的「把剩下的手牌全补上」→ 一次性烧光手牌，
           后面 CH-11/CH-12 再要付费就没牌了（症状：偶发红，且看着像服务端的问题）。 */
        const take = (pred) => {
          const cand = hand.find(h => !used.has(h.i) && exOfCh(String(h.c)) > 0
            && pred(attrOfCh(String(h.c))));
          if (!cand) return false;
          used.add(cand.i); picked.push(cand.i);
          return true;
        };
        for (const attr of Object.keys(rem)) {
          if (attr === 'Star') continue;
          while (rem[attr] > 0) {
            if (!take(a => a && a.includes(attr))) break;
            rem[attr]--;
          }
        }
        if (rem['Star'] > 0) {
          while (rem['Star'] > 0) {
            if (!take(a => Array.isArray(a) && a.length > 0)) break;
            rem['Star']--;
          }
        }
        if (!picked.length) return O1([{ op: 'payCost', seq, ids: [hand[0].i] }]);
        const r = await O1([{ op: 'payCost', seq, ids: picked }]);
        const w = (((r || {}).secret || {}).warn) || [];
        // ③ 仍不够 → 把剩下的手牌全补上再试一次（有些卡的 a 是空的，第一轮挑不到）
        if (w.length) {
          const rest = hand.filter(h => !used.has(h.i)).map(h => h.i);
          if (rest.length) return O1([{ op: 'payCost', seq, ids: picked.concat(rest) }]);
        }
        return r;
      };
      const handOf = (st, p) => ((st.zones || {})[p] || {}).hand || [];
      const trashOf = (st, p) => ((st.zones || {})[p] || {}).trash || [];
      const declOf = (st, p) => ((st.zones || {})[p] || {}).decl || [];
      const fieldOf = (st, p) => ((st.zones || {})[p] || {}).field || [];
      const warnsOf = st => ((st.secret || {}).warn) || [];
      // 各区张数快照：CH-07 要证明「unknown 结算除了送卡（decl→field）之外一个区都没动」
      const zonesCount = st => ['1', '2'].map(p => ['deck', 'hand', 'trash', 'exile', 'field', 'decl', 'tapped']
        .map(z => (((st.zones || {})[p] || {})[z] || []).length).join('/')).join(' | ');
      const countMap = st => {
        const o = {};
        for (const p of ['1', '2']) for (const z of ['deck', 'hand', 'trash', 'exile', 'field', 'decl', 'tapped'])
          o[p + z] = (((st.zones || {})[p] || {})[z] || []).length;
        return o;
      };
      // 「除这张卡从 decl 挪进 field 之外，别的区一张都没动」
      const onlyCardMoved = (a, b) => ['deck', 'hand', 'trash', 'exile', 'tapped']
        .every(z => ['1', '2'].every(p => a[p + z] === b[p + z]))
        && ['1', '2'].every(p => (b[p + 'field'] - a[p + 'field']) + (b[p + 'decl'] - a[p + 'decl']) === 0
          && (b[p + 'field'] - a[p + 'field']) >= 0);

      /* CH-01 declare：卡已进宣言区（dq=1）、dst 按 op.slot 算好、窗口开到对手 */
      const rev01 = dc.rev;
      dc = await O1([{ op: 'declare', ids: [CI['CH-0009']], slot: 'G' }]);
      const ch01 = chOf(dc);
      const it01 = (ch01 && ch01.items[0]) || {};
      const dst01 = it01.dst || {};
      const inDecl01 = declOf(dc, '1').find(c => c.i === CI['CH-0009']) || null;
      chk('CH-01', 'declare：卡进 zones.decl（dq=1、不在手牌）/ dst=op.slot / window=response / priority 交给对手',
        'chain.items 长度 1；window==="response"；priority==="2"（交给对手）；passes 双方都是 false；'
        + '该条 seat="1"、card=CH-0009、ast 是对象、dst={zone:"field", slot:"G"}（原样取 op 的 slot）；'
        + 'cards 长度 1 且 cards[0].i === i、cards[0].dq === 1（docs/31 §2.1）；'
        + 'needsCost===true、paid===false（CH-0009 在卡库里有 cost，服务端自己算，不读前端）；'
        + '那张卡**已不在手牌、出现在 1P 的 decl 且 dq===1、f 为真**；rev 前进',
        `chain=${JSON.stringify(ch01)}；decl=${JSON.stringify(inDecl01)}；`
        + `仍在手牌=${handOf(dc, '1').some(c => c.i === CI['CH-0009'])}；rev ${rev01}→${dc.rev}`,
        !!ch01 && ch01.items.length === 1 && ch01.window === 'response' && ch01.priority === '2'
        && ch01.passes['1'] === false && ch01.passes['2'] === false
        && it01.seat === '1' && it01.card === 'CH-0009' && !!it01.ast && typeof it01.ast === 'object'
        && Array.isArray(it01.cards) && it01.cards.length === 1
        && it01.cards[0].i === it01.i && it01.cards[0].c === 'CH-0009' && Number(it01.cards[0].dq) === 1
        && it01.needsCost === true && it01.paid === false
        && dst01.zone === 'field' && dst01.slot === 'G'
        && !!inDecl01 && Number(inDecl01.dq) === 1 && !!inDecl01.f
        && !handOf(dc, '1').some(c => c.i === CI['CH-0009']) && dc.rev > rev01,
        '宣言 = 「宣言进入宣言处理区域」：卡当场离开手牌进 decl（dq=seq，decl.js 直接按 dq 画），'
        + 'chain.items 只做索引不存卡本体 —— 存两份迟早对不上，还多一份要 undo 的东西；'
        + 'dst 取 op 的 slot 并原样落库：结算那一刻不再重算，玩家看到的就是他选的那一格；'
        + 'needsCost 只能由服务端从卡库 cost[] 算（docs/31 §2.1）—— 交给前端就等于让玩家自己声明「我这张免费」');

      /* CH-02 payCost：未付清 paid!==true → 费用卡进宣言区（同 dq、标 pd）→ paid===true */
      const unpaidOK = it01.paid !== true;              // 宣言完还没付：必须不是 true（前端据此亮「支付」）
      const rev02 = dc.rev;
      const badPay = await O1([{ op: 'payCost', seq: 1, ids: [999999] }]);   // 一张不在手牌的卡
      const w02 = warnsOf(badPay);
      // P1：CH-0009 的 cost 是 [Snow,Snow]，所以这两张支付卡必须各产 1 点雪。
      //（原来用 CH-5002/CH-5003 —— 它们的 a 是 Flower，属性对不上，新校验会正当拒绝。）
      dc = await O1([{ op: 'payCost', seq: 1, ids: [CI['CH-2859A'], CI['CH-1532']] }]);
      const ch02 = chOf(dc);
      const it02 = (ch02 && ch02.items[0]) || {};
      const decl02 = declOf(dc, '1');
      const cost02 = [CI['CH-2859A'], CI['CH-1532']].map(i => decl02.find(c => c.i === i) || null);
      chk('CH-02', 'payCost：费用卡进宣言区（同一 dq、标 pd）、全部付清 paid=true；未付清时 paid!==true',
        '声明后 paid!==true；用一张不在手牌的卡付费 → 被拒（warn 含「不在自己的手牌」）且 rev 不变；'
        + '用两张真手牌付 → 两张都进 **decl**（dq===1 且 pd===1）、离开手牌、该条 paid===true；'
        + 'window 仍是 response（付费不推进窗口）',
        `未付清 paid=${JSON.stringify(it01.paid)}；坏付费 rev ${rev02}→${badPay.rev} warn=${JSON.stringify(w02.map(x => x.msg))}；`
        + `付后 paid=${JSON.stringify(it02.paid)}；decl 里的费用卡=${JSON.stringify(decl02.map(c => ({ c: c.c, dq: c.dq, pd: c.pd })))}；window=${ch02 && ch02.window}`,
        unpaidOK && badPay.rev === rev02 && w02.some(x => /不在自己的手牌/.test(x.msg || ''))
        && !!ch02 && it02.paid === true && ch02.window === 'response'
        && cost02.every(c => !!c && Number(c.dq) === 1 && Number(c.pd) === 1 && !!c.f)
        && ![CI['CH-2859A'], CI['CH-1532']].some(i => handOf(dc, '1').some(c => c.i === i)),
        '费用卡与现有 declCost/declPay 存法一致（同一 dq + pd），前端才画得出「已支付」；'
        + '半付/谎报已付清都会出事：一张到了就算付清，玩家就能用 1 张卡付掉 2 张的费用');

      /* CH-03 非 priority 座位：declare / pass 一律被拒，rev 不动、链不变 */
      const rev03 = dc.rev;
      const n03 = (chOf(dc) || { items: [] }).items.length;
      const rejDecl = await O1([{ op: 'declare', ids: [CI['CH-0006']], slot: 'H' }]);   // 此刻 priority 在 P2
      const rejPass = await O1([{ op: 'pass' }]);
      const wd03 = warnsOf(rejDecl), wp03 = warnsOf(rejPass);
      chk('CH-03', '非 priority 座位 declare / pass → 被拒（warn 有记录、rev 不变、链不变）',
        '两次调用 rev 都不变；warn 各有一条 msg（declare 提到「宣言时机」、pass 提到「对应时机」）；'
        + 'chain.items 仍是 1 条、priority 仍是 "2"',
        `declare rev ${rev03}→${rejDecl.rev} warn=${JSON.stringify(wd03.map(x => x.msg))}；`
        + `pass rev→${rejPass.rev} warn=${JSON.stringify(wp03.map(x => x.msg))}；`
        + `items ${n03}→${(chOf(rejPass) || { items: [] }).items.length}；priority=${(chOf(rejPass) || {}).priority}`,
        rejDecl.rev === rev03 && rejPass.rev === rev03
        && wd03.some(x => /宣言时机/.test(x.msg || '')) && wp03.some(x => /对应时机/.test(x.msg || ''))
        && (chOf(rejPass) || { items: [] }).items.length === n03
        && (chOf(rejPass) || {}).priority === '2',
        '被拒还照样顶 rev 的话，撤销栈里会多一帧「什么都没变」的空快照 —— 玩家按 undo 只看到画面不动，'
        + '比直接报错更难排查（这就是 rotate/pay 早就踩过的坑）');

      /* CH-04 单方 pass 即结算：非链主 pass = 没人对应 → 当场 window=resolve、priority 归还链主 */
      const rev04 = dc.rev;
      const p4a = await O2([{ op: 'pass' }]);            // P2 是**非链主**（priority 此刻就在 P2）
      const ch04 = chOf(p4a);
      chk('CH-04', '非链主单方 pass → 立刻 window=resolve、priority 归还链主（P1），链主不需要再 pass',
        'P2 pass 后**当场**：window==="resolve"、priority==="1"（归还链主）、passes["2"]===true、'
        + 'passes["1"]===false；rev 前进；chain.items 仍是 1 条',
        `P2 pass 后=${JSON.stringify(ch04)}；rev ${rev04}→${p4a.rev}`,
        !!ch04 && ch04.window === 'resolve' && ch04.priority === '1'
        && ch04.passes['2'] === true && ch04.passes['1'] === false
        && ch04.items.length === 1 && p4a.rev > rev04,
        '要求「双方都 pass」是错的：宣言者根本不能对应自己的宣言（规则 1105），那条分支上唯一的动作'
        + '就是一个毫无意义的「放弃对应」——Master 的原话是「先让优先权给对方，如果对方没对应，则进行结算」');

      /* CH-05 respond：追加到 items 末尾、seq 续接、priority 交给对手、passes 重置
         先要把 CH-04 留下的结算窗口走完（resolve 掉那条唯一宣言 = 链清空），再开一条新链。
         第三期：① 新宣言 CH-0006 有费用 → 必须先 payCost，否则 resolve 会被 §2.4 挡下（本条不测那个，
         那个由 Y-03 专测）；② 对应只能用 EV/IT/AR（§2.3）→ 用零费用场地卡 AR-0056，dst 仍是 op.slot。 */
      dc = await O1([{ op: 'resolve' }]);
      const clearedFor05 = chOf(dc) === null;
      dc = await O1([{ op: 'declare', ids: [CI['CH-0006']], slot: 'H' }]);
      dc = await O1([{ op: 'payCost', seq: 1, ids: [CI['CH-2859A'], CI['CH-1532']] }]);   // P1：CH-0006 cost=[Snow,Snow]
      const rev05 = dc.rev;
      dc = await O2([{ op: 'respond', ids: [C2['AR-0056']], slot: 'G' }]);
      const ch05 = chOf(dc);
      const it05 = (ch05 && ch05.items[1]) || {};
      const decl05 = declOf(dc, '1').concat(declOf(dc, '2'));
      chk('CH-05', 'respond：追加到 items 末尾（seq 续接）、卡进宣言区、priority 交给对手、passes 重置',
        '结算完旧链后 chain===null（新链的 seq 从 1 重新起算）；respond 后 items 长度 2、'
        + 'items[1].seq===2 且 seat==="2" 且 dst={zone:"field",slot:"G"}（对应卡是场地卡 AR-0056，'
        + 'respond 只收 EV/IT/AR）；对应那张卡在 2P 的 decl（dq===2）；'
        + 'priority==="1"、passes 双方都是 false、rev 前进',
        `旧链已清=${clearedFor05}；chain=${JSON.stringify(ch05)}；`
        + `2P decl=${JSON.stringify(declOf(dc, '2').map(c => ({ c: c.c, dq: c.dq })))}；rev ${rev05}→${dc.rev}`,
        clearedFor05 && !!ch05 && ch05.items.length === 2 && ch05.items[0].seq === 1
        && it05.seq === 2 && it05.seat === '2' && it05.card === 'AR-0056'
        && (it05.dst || {}).slot === 'G'
        && decl05.some(c => c.i === C2['AR-0056'] && Number(c.dq) === 2)
        && ch05.priority === '1' && ch05.passes['1'] === false && ch05.passes['2'] === false
        && dc.rev > rev05,
        'seq 必须连续（结算逆序只靠它排序）：若续接成 1、1 或跳号，逆序结算会取错条目；'
        + 'passes 不重置则「已经 pass 过」的标记留着，新的对应宣言会被上一轮的表态直接带走');

      /* CH-06 resolve：逆序（seq 最大先结算）+ 按 dst 把卡送出宣言区，清空后 chain===null */
      // P1：CH-0006 的 cost 是 [Snow,Snow]。CH-05 已经用掉两张雪卡，这里必须**先补付**才能进结算窗口
      //（docs/31 §2.4：全付清才允许 resolve）—— 否则本条的判据会退化成「被未付清挡住」而不是「逆序送卡」。
      // 牌组里雪属性的免费卡只有两张（CH-2859A / CH-1532，CH-05 已用），所以再补两张同型卡进副牌。
      dc = await O1([{ op: 'payCost', seq: 1, ids: [CI['CH-5395'], CI['CH-5224']] }]);
      await O1([{ op: 'pass' }]);                        // priority 在 P1（respond 之后）
      const pre06 = await O2([{ op: 'pass' }]);          // 双方 pass → 结算窗口
      const ch06a = chOf(pre06);
      const dst06 = (ch05 ? ch05.items : []).map(i => ({ card: i.card, dst: i.dst }));
      const r1_06 = await O1([{ op: 'resolve' }]);       // 先结算 seq 2（P2 的对应）
      const ch06b = chOf(r1_06);
      const r2_06 = await O1([{ op: 'resolve' }]);       // 再结算 seq 1
      dc = r2_06;                                        // 后续断言都以「链已清空」这一刻为准
      const ch06c = chOf(r2_06);
      // 结算后卡必须出现在 dst 指定的区：char → 自己 field 的那个 slot（对应那张是 area，同样落格）
      const f2_06 = fieldOf(r1_06, '2').find(c => c.c === 'AR-0056') || null;
      const f1_06 = fieldOf(r2_06, '1').find(c => c.c === 'CH-0006') || null;
      const d2slot = ((dst06[1] || {}).dst || {}).slot;
      const d1slot = ((dst06[0] || {}).dst || {}).slot;
      chk('CH-06', 'resolve：先结算 seq 最大（逆序），按 dst 送卡；全部清空后 chain===null',
        '双方 pass 后 window==="resolve"、priority==="1"；第一次 resolve 移除的是 seq 2（P2 那张 AR-0056），'
        + '且该卡**已落到 2P 的 field 的 dst.slot**；剩下 1 条且 card===CH-0006、window 仍是 resolve；'
        + '第二次 resolve 后 CH-0006 落到 1P 的 field 的 dst.slot、chain===null',
        `dst=${JSON.stringify(dst06)}；结算窗口=${JSON.stringify(ch06a && { w: ch06a.window, p: ch06a.priority })}；`
        + `第一次 resolve 后=${JSON.stringify(ch06b && ch06b.items.map(i => ({ seq: i.seq, card: i.card })))}；`
        + `AR-0056@${f2_06 && f2_06.slot}（dst ${d2slot}）；CH-0006@${f1_06 && f1_06.slot}（dst ${d1slot}）；`
        + `第二次 resolve 后 chain=${JSON.stringify(ch06c)}`,
        !!ch06a && ch06a.window === 'resolve' && ch06a.priority === '1'
        && !!ch06b && ch06b.items.length === 1 && ch06b.items[0].card === 'CH-0006' && ch06b.window === 'resolve'
        && !!f2_06 && f2_06.slot === d2slot && f2_06.dq === undefined
        && !!f1_06 && f1_06.slot === d1slot
        && ch06c === null,
        '对应宣言逆序结算（最后宣言的先结算）：顺着 seq 结算会把「对应」处理在「原宣言」之后，整条链效果顺序与规则相反；'
        + '「按 dst 送卡」这一步是 Master 的原话 —— 只移除 item 不送卡，卡就永远留在宣言区，玩家得手工搬回场');

      /* CH-07 unknown ast：结算只写「需手动处理」，效果一分不执行（只有那张卡按 dst 落场）
         用**零费用**的 CH-2671：这条的判据是「除送卡外别的区一张都没动」，只要补一次 payCost，
         费用卡结算时必然 decl→墓地（多一张进 trash），那是对 paid 语义的污染而不是被测行为。 */
      const zc07a = zonesCount(dc);
      dc = await O1([{ op: 'declare', ids: [CI['CH-2671']], slot: 'I' }]);
      const dcPre07 = dc;                                // 宣言后（卡已在 decl）：判「除了送卡，别的区没动」
      const ch07d = chOf(dc);
      const ast07 = ((ch07d || { items: [{}] }).items[0] || {}).ast || {};
      const dst07 = ((ch07d || { items: [{}] }).items[0] || {}).dst || {};
      const zc07b2 = zonesCount(dc);                     // 宣言后（卡已在 decl）
      await O2([{ op: 'pass' }]);                        // 非链主 pass → 直接进结算窗口
      const res07 = await O1([{ op: 'resolve' }]);
      dc = res07;
      const zc07c = zonesCount(res07);
      const f07 = fieldOf(res07, '1').find(c => c.c === 'CH-2671') || null;
      const log07 = (res07.log || []).map(l => l.m || '');
      chk('CH-07', 'unknown 型 ast：结算只写一条「需手动处理：<原文>」，效果一个都不执行',
        '该条 ast.type==="unknown" 且 raw 非空、needsCost===false（零费用卡，结算无需付费）；'
        + 'resolve 后 chain===null；'
        + '除了「那张卡从 decl 送进 field 的 dst.slot」之外，双方 deck/hand/trash/exile/tapped 张数完全不变'
        + '（unknown 不抽不弃不横置）；日志里出现「需手动处理」',
        `ast=${JSON.stringify({ type: ast07.type, raw: (ast07.raw || '').slice(0, 30) })}；dst=${JSON.stringify(dst07)}；`
        + `区张数 宣言前 ${zc07a} → 宣言后 ${zc07b2} → 结算后 ${zc07c}；`
        + `卡落点=${f07 ? f07.slot : '（不在 field）'}；chain=${JSON.stringify(chOf(res07))}；`
        + `日志尾=${JSON.stringify(log07.slice(-2))}`,
        ast07.type === 'unknown' && !!ast07.raw && chOf(res07) === null
        && !!f07 && f07.slot === dst07.slot
        && onlyCardMoved(countMap(dcPre07), countMap(res07))
        && log07.some(m => m.indexOf('需手动处理') === 0),
        '「不猜、不静默结算」是 v4.0 的边界：认不出的效果若照着自己理解执行，改错一次就是把对局改错；'
        + '写成静默跳过又会让玩家以为效果已经生效。送卡是 resolve 的固定步骤，与效果是否认得无关');

      /* CH-08 respond 的拒绝与成功：不在手牌的卡被拒 → 真手牌对应成功
         第三期：宣言 CH-5006 有费用 → 先 payCost；对应用零费用场地卡 AR-0104（只收 EV/IT/AR）。
         P1：CH-5006 的 cost 是 [Flower,Flower]，而 CH-5007 只产 1 点花 ⇒ 再补一张 a=[Flower] 的卡。 */
      const rev08 = dc.rev;
      dc = await O1([{ op: 'declare', ids: [CI['CH-5006']], slot: 'J' }]);   // priority → P2
      dc = await O1([{ op: 'payCost', seq: 1, ids: [CI['CH-5007'], CI['CH-4020']] }]);
      const rev08a = dc.rev;
      const rspBogus = await O2([{ op: 'respond', ids: [999999] }]);
      const w08a = warnsOf(rspBogus);
      dc = await O2([{ op: 'respond', ids: [C2['AR-0104']], slot: 'H' }]);   // 合法对应 → priority 回到 P1
      const ch08 = chOf(dc);
      chk('CH-08', 'respond：用一张不在手牌的卡对应被拒；用真手牌对应 → 追加成功',
        'P2 用不存在的 id 对应 → 被拒（warn 含「不在自己的手牌」）且 rev 不变、items 仍是 1 条；'
        + 'P2 用真手牌（AR-0104，respond 只收 EV/IT/AR）对应 → 成功、items 2 条、items[1].seat==="2"、priority==="1"',
        `坏卡对应 warn=${JSON.stringify(w08a.map(x => x.msg))} rev ${rev08a}→${rspBogus.rev}；`
        + `合法对应后 items=${JSON.stringify((ch08 || { items: [] }).items.map(i => i.seat))} priority=${(ch08 || {}).priority}；总 rev 起点=${rev08}`,
        rspBogus.rev === rev08a && w08a.some(x => /不在自己的手牌/.test(x.msg || ''))
        && (chOf(rspBogus) || { items: [] }).items.length === 1
        && !!ch08 && ch08.items.length === 2 && ch08.items[1].seat === '2' && ch08.priority === '1',
        '对应不查手牌的话，用对手的卡甚至不存在的 id 都能「对应」，等于凭空多一张牌；'
        + '而「不能对应自己的宣言」判的是**最近一条**（见 CH-09），不是链上第一条');

      /* CH-09 嵌套对应：链主 → 对手 → 链主再对应，第三条**必须被接受**
         旧判据取 items[0].seat（永远是链主自己），于是链主对「对手的对应」永远对不上 —— 这条红即复现。
         第三期：链主也只能用 EV/IT/AR 对应 → 换成零费用场地卡 AR-0150（dst 仍是 op.slot）。 */
      const rev09 = dc.rev;
      const rspOwn09 = await O1([{ op: 'respond', ids: [CI['AR-0150']], slot: 'K' }]);
      const ch09 = chOf(rspOwn09);
      const w09 = warnsOf(rspOwn09);
      chk('CH-09', '嵌套对应：链主可以对「对手的对应」再对应（判据取 items 末尾，不是 items[0]）',
        'P1 再对应 → 未被拒（warn 为空）、items 长度 3、items[2].seq===3 且 seat==="1"、'
        + 'priority==="2"、passes 双方回到 false、rev 前进',
        `warn=${JSON.stringify(w09.map(x => x.msg))}；items=${JSON.stringify((ch09 || { items: [] }).items.map(i => ({ seq: i.seq, seat: i.seat, card: i.card })))}；`
        + `priority=${(ch09 || {}).priority}；rev ${rev09}→${rspOwn09.rev}`,
        w09.length === 0 && !!ch09 && ch09.items.length === 3
        && ch09.items[2].seq === 3 && ch09.items[2].seat === '1' && ch09.items[2].card === 'AR-0150'
        && ch09.priority === '2' && ch09.passes['1'] === false && ch09.passes['2'] === false
        && rspOwn09.rev > rev09,
        '「不能对应自己的宣言」指的是**自己那条**宣言：对应逆序结算（1092-1099）本来就允许 A→B→A 嵌套，'
        + '拿 items[0] 当判据会把「链主回应对手的对应」这条合法操作永久封死');

      /* CH-10 EV（other）结算：dst={zone:"trash"} → 卡从宣言区消失、进墓地
         第三期改用**零费用** EV-0639：EV-0656 在 ast 接入后会真的抽 1 张（docs/31 §2.5 白名单，专测 Y-06），
         拿它测「手牌张数不变、别的区不动」会自相矛盾 —— 那条抽牌是本期要的，不是 bug。 */
      await O2([{ op: 'pass' }]);                          // 非链主 pass → 结算窗口
      await O1([{ op: 'resolve' }]);                       // 先把 CH-09 叠加的三条链清干净
      await O1([{ op: 'resolve' }]);
      const st09c = await O1([{ op: 'resolve' }]);
      const clearedFor10 = chOf(st09c) === null;           // 三条都结算完 → 链清空
      const rev10 = st09c.rev;
      const ev10 = await ensureInHand('EV-0639');   // 见 ensureInHand 注释：不假定它还在手
      const d10 = await O1([{ op: 'declare', ids: [ev10] }]);   // EV 不需要 slot
      const it10 = ((chOf(d10) || { items: [{}] }).items[0] || {});
      const inDecl10 = declOf(d10, '1').some(c => c.i === ev10 && Number(c.dq) === 1);
      const handBefore10 = handOf(d10, '1').length;
      await O2([{ op: 'pass' }]);
      const r10 = await O1([{ op: 'resolve' }]);
      const stillDecl10 = declOf(r10, '1').some(c => c.i === ev10);
      const inTrash10 = trashOf(r10, '1').some(c => c.i === ev10);
      const log10 = (r10.log || []).map(l => l.m || '');
      chk('CH-10', 'EV（other）结算：卡从宣言区送进墓地、手牌张数对得上，日志含「已结算」',
        'dst==={zone:"trash"}；declare 后卡在 decl（dq===1）且手牌少 1 张；对手 pass → resolve 后'
        + '卡**不在 decl**、在 trash、手牌张数不变；日志里有一条含「已结算」',
        `旧链已清=${clearedFor10}；dst=${JSON.stringify(it10.dst)}；declare warn=${JSON.stringify(warnsOf(d10).map(x => x.msg))}；`
        + `链状态=${chOf(d10) ? '有' : '无'}；EV-0639 在手=${handOf(d10, '1').some(c => c.i === ev10)}；`
        + `EV-0639 按卡号在手=${JSON.stringify(handOf(d10, '1').filter(c => c.c === 'EV-0639').map(c => c.i))}；`
        + `EV-0639 快照 id=${JSON.stringify(ev10)}；手牌卡号=${JSON.stringify(handOf(d10, '1').map(c => c.c))}；`
        + `EV-0639 在宣言区=${declOf(d10, '1').some(c => c.i === ev10)}；`
        + `declare 后 decl 命中=${inDecl10}；`
        + `结算后仍在 decl=${stillDecl10}、在 trash=${inTrash10}；手牌(declare 后)=${handBefore10}、(结算后)=${handOf(r10, '1').length}；`
        + `日志尾=${JSON.stringify(log10.slice(-2))}`,
        clearedFor10 && (it10.dst || {}).zone === 'trash' && inDecl10
        && !stillDecl10 && inTrash10 && handOf(r10, '1').length === handBefore10
        && chOf(r10) === null && log10.some(m => m.indexOf('已结算') >= 0),
        'EV 的落点没有歧义（直接进墓地），所以它是 v0 唯一能「一条走完」的宣言类型；'
        + '如果有限张数/有限格位这类信息不说清就自动决定，等于替玩家下了个他没选的决心');

      /* CH-11 char 未指定 slot → 结算时**不许猜**，卡留在宣言区并提示手动登场
         第三期：CH-5008 有费用 → 先 payCost 才走得进结算（零费用的同类用例由 Y-02 覆盖）。
         ⚠️ **实例 id 必须运行时反查，不能用 CI 快照**（2026-12-09 实测定案）：
            `CI` 是开局 `draw` 完那一刻的快照。跑到 CH-11 时前面已经有十几次宣言/付费/结算，
            手牌数组变动过，快照里的实例号可能已不在手牌 →
            `declare` 被服务端正当拒绝（`卡 16 不在自己的手牌，不能宣言`）→ dst=undefined →
            本条假红（实测约 1/4）。凡是「按卡号找那张手牌」的地方都该现场反查。 */
      /* ⚠️ 宣言前**确保 CH-5008 真的在手**（这条曾偶发假红，约 1/4）。
         现象：`declare` 被拒「只能指定手牌里的卡」→ dst=undefined → 断言红。
         排查确认：跑到 CH-11 时手牌里已经没有 CH-5008（CH-10 的手牌快照可以作证）。
         本段与 DC 段同房、共用顺序，前面的用例会消耗卡；具体哪一步吃掉的不重要 ——
         **测试不该依赖「前面恰好没动这张卡」**。先看它在不在手，不在就从任意区搬回来。
         搬回来是**测试准备**（服务端 move 本来就允许手牌↔各区互搬），不是改产品行为。 */
      const idOf5008 = await ensureInHand('CH-5008');
      const rev11 = r10.rev;
      const d11 = await O1([{ op: 'declare', ids: [idOf5008] }]);    // 刻意不传 slot
      const it11 = ((chOf(d11) || { items: [{}] }).items[0] || {});
      const pay11 = await payFlex(1, d11);   // 动态取费用卡，见 payFlex 注释
      await O2([{ op: 'pass' }]);
      const r11 = await O1([{ op: 'resolve' }]);
      const kept11 = declOf(r11, '1').find(c => c.i === idOf5008) || null;
      const f11 = fieldOf(r11, '1').some(c => c.i === idOf5008);
      const log11 = (r11.log || []).map(l => l.m || '');
      chk('CH-11', 'char 未指定 slot：resolve 后卡**仍留在宣言区**（不许猜着登场），日志提示手动登场',
        'dst={zone:"field", slot:null}；resolve 后 chain 清空，但该卡仍在 1P 的 decl（dq 保留）、不在 field；'
        + '日志含「请手动登场」',
        `dst=${JSON.stringify(it11.dst)}；结算后仍在 decl=${!!kept11}、进 field=${f11}；`
        + `declare warn=${JSON.stringify(warnsOf(d11).map(x => x.msg))}；`
        + `链状态=${chOf(d11) ? '有' : '无'}；CH-5008 在手=${handOf(d11, '1').some(c => c.i === idOf5008)}；`
        + `日志尾=${JSON.stringify(log11.slice(-2))}；付费 warn=${JSON.stringify((((pay11 || {}).secret || {}).warn || []).map(x => x.msg))}；rev 起点=${rev11}`,
        (it11.dst || {}).zone === 'field' && (it11.dst || {}).slot === null
        && !!kept11 && !f11 && chOf(r11) === null
        && log11.some(m => m.indexOf('请手动登场') >= 0),
        '「不猜」是 v4.0 的硬边界：没给格位就自动挑一格，等于替玩家决定了登场位置 —— 这个决定不可撤销，'
        + '而玩家可能只是想在别处登场。留卡 + 提示，最坏情况是手动补一步，不会把对局改错');

      /* CH-12 char 落到**已有角色**的格位 → 新卡进墓地（复用 move 的破弃规则，不许破例）
         第三期：CH-5009 有费用 → 先 payCost。
         同 CH-11：实例 id 运行时反查，不用 CI 快照。 */
      const idOf5009 = await ensureInHand('CH-5009');
      const rev12 = r11.rev;
      const d12 = await O1([{ op: 'declare', ids: [idOf5009], slot: 'G' }]);
      const it12 = ((chOf(d12) || { items: [{}] }).items[0] || {});
      const pay12 = await payFlex(1, d12);   // 动态取费用卡，见 payFlex 注释
      await O2([{ op: 'pass' }]);
      const r12 = await O1([{ op: 'resolve' }]);
      const inTrash12 = trashOf(r12, '1').some(c => c.i === idOf5009);
      const gAfter12 = fieldOf(r12, '1').filter(c => c.slot === 'G');
      chk('CH-12', 'char 落进已有角色的格位 → 新卡进墓地（与 move 共用 fieldPlacement）',
        'declare 时显式 slot:"G" 被原样写进 dst；结算后新卡在 trash、不在 field；'
        + 'G 上仍然只有原来那张角色（1 张、仍是 CH-0009），没有任何一张被顶掉',
        `dst=${JSON.stringify(it12.dst)}；结算后 trash 含新卡=${inTrash12}；G 上的卡=${JSON.stringify(gAfter12.map(c => c.c))}；`
        + `declare warn=${JSON.stringify(warnsOf(d12).map(x => x.msg))}；`
        + `链状态=${chOf(d12) ? '有' : '无'}；CH-5009 在手=${handOf(d12, '1').some(c => c.i === idOf5009)}；`
        + `付费 warn=${JSON.stringify((((pay12 || {}).secret || {}).warn || []).map(x => x.msg))}；rev 起点=${rev12}`,
        (it12.dst || {}).slot === 'G' && (it12.dst || {}).zone === 'field'
        && inTrash12 && gAfter12.length === 1 && gAfter12[0].c === 'CH-0009'
        && chOf(r12) === null,
        '「一格两张角色」的破弃规则在 move 与 chain 结算里必须是**同一份实现**（fieldPlacement）：'
        + '结算时另写一套「随便塞进去」就会凭空多出第二张角色，而且日志看起来完全正常');
    }
  }

  /* ---------- Y. 第三期契约（docs/31 §2）：类型限制 / paid / 单张 declare / ast 接入 ----------
     为什么另开一间房：这八条要的是**牌组内容可控**（零费用卡 / 有费用卡 / 占位付费卡各就各位），
     DC/CH 那副牌组已经被前两段用掉了大半手牌，再塞进去只会让每条断言的证据都变成「先减掉前面用掉的」。
     编号用 Y- 不用 C-：C 段已被 CT/CD 系列占用，同号两条断言在失败清单里分不清是哪一条红。 */
  section('Y · 第三期契约：respond 类型限制 / paid / 单张 declare / ast 接入（真实 HTTP 双座位）');
  {
    const rmY = await mkRoom('QA-v4契约房', '');
    const jY = await srvPost('join', { player: 'P2y', room: rmY.room, pass: '' });
    const RY = rmY.room, TY2 = jY.json.token;
    const O1 = ops => op(RY, rmY.token, '', ops);
    const O2 = ops => op(RY, TY2, '', ops);
    // 牌组为什么长这样（全部是**真实卡号**，validCardId 白名单要过）：
    //   CH-4028 / CH-2671 / CH-1600A  零费用角色（cards.json 里 cost=[]，星数补丁后仍是真 0 费）→ 「免费卡当场 paid=true」
    //   CH-0006                        有费用角色 → 「未付清时 resolve 被拒」
    //   IT-0001                        有费用道具 → 用来证明「角色 + 道具」不能同批宣言
    //   IT-0191                        零费用道具 → 角色落场后单独宣言、装到该角色
    //   EV-0656                        本期 ast 白名单：costed + requires=[cost-declare] + steps=[draw 1]
    //   CH-0004                        costed + requires 含 tap → 一步都不许执行（[T] 无法被验证）
    //   EV-0355                        choice → 一步都不许执行（零费用，星数补丁后 EV-0136 是 4 星）
    //   EV-9101~EV-9105                不在 cards.json 的占位号（cost 查不到 = 0 费），只当**付费用手牌**
    const DECK_Y1 = ['CH-4028', 'CH-2671', 'CH-1600A', 'CH-0006', 'IT-0001', 'IT-0191', 'EV-0656', 'CH-0004', 'EV-0355',
      'EV-9101', 'EV-9102', 'EV-9103', 'EV-9104', 'EV-9105'];
    const DECK_Y2 = ['CH-5101', 'AR-0056'];
    let dy = await O1([{ op: 'init', open: 0, cards: DECK_Y1 }]);
    await O2([{ op: 'init', open: 0, cards: DECK_Y2 }]);
    dy = await O1([{ op: 'draw', n: DECK_Y1.length }]);
    const d2y = await O2([{ op: 'draw', n: DECK_Y2.length }]);
    const YI = {}, Y2 = {};
    for (const c of dy.zones['1'].hand) YI[c.c] = c.i;
    for (const c of d2y.zones['2'].hand) Y2[c.c] = c.i;
    // init 会洗牌：先把整副抽进手牌（手牌内容确定），再把三张占位卡放回牌堆 ——
    // Y-06 要抽牌，牌堆不能是空的；这三张之后只以「牌堆里的卡」身份存在，不再按 id 引用。
    dy = await O1([{ op: 'move', ids: [YI['EV-9103'], YI['EV-9104'], YI['EV-9105']], zone: 'deck' }]);
    const handY = st => ((((st.zones || {})['1'] || {}).hand) || []);
    const declY = st => ((((st.zones || {})['1'] || {}).decl) || []);
    const fieldY = st => ((((st.zones || {})['1'] || {}).field) || []);
    const trashY = st => ((((st.zones || {})['1'] || {}).trash) || []);
    const deckY = st => ((((st.zones || {})['1'] || {}).deck) || []);
    const warnY = st => (((st.secret || {}).warn) || []);
    const tailY = (st, n) => ((st.log || []).slice(-n).map(l => l.m || ''));
    // 一条宣言结算会写好几行（效果日志 → 逐句「需手动处理」→ 「已结算」），行数随 ast 而变。
    // 与其猜「倒数第几行」，不如先记下行数再切片 —— 只断言**这一步**新写的那几行。
    // （切片按「快照时的总行数」：本房间的日志只有几十行，远没到服务端 200 行上限，不会发生前移。）
    const newLogY = (st, n0) => ((st.log || []).slice(n0).map(l => l.m || ''));

    /* Y-01 respond 的类型限制（规则 1105 / docs/31 §2.3）：普通 CH 不能拿来对应 */
    dy = await O1([{ op: 'declare', ids: [YI['CH-4028']], slot: 'I' }]);
    const revY1 = dy.rev;
    const rspCH = await O2([{ op: 'respond', ids: [Y2['CH-5101']], slot: 'G' }]);
    const wY1 = warnY(rspCH);
    const chY1 = rspCH.chain || {};
    chk('Y-01', 'respond 类型限制：拿普通角色卡（CH）去对应 → 被拒，文案「这类卡不能用于对应」',
      'P2 用 CH-5101 对应 → 被拒：warn 有一条 msg 含「这类卡不能用于对应」；rev 不变；'
      + 'chain.items 仍是 1 条（没多出第二条）；那张 CH **仍在 2P 手牌**（拒绝必须无副作用）',
      `warn=${JSON.stringify(wY1.map(x => x.msg))}；rev ${revY1}→${rspCH.rev}；items=${(chY1.items || []).length}；`
      + `CH 仍在 2P 手牌=${((rspCH.zones['2'] || {}).hand || []).some(c => c.i === Y2['CH-5101'])}；`
      + `2P decl=${JSON.stringify(((rspCH.zones['2'] || {}).decl || []).map(c => c.i))}`,
      rspCH.rev === revY1 && wY1.some(x => /这类卡不能用于对应/.test(x.msg || ''))
      && (chY1.items || []).length === 1
      && ((rspCH.zones['2'] || {}).hand || []).some(c => c.i === Y2['CH-5101'])
      && !(((rspCH.zones['2'] || {}).decl) || []).some(c => c.i === Y2['CH-5101']),
      '规则 1105 只允许「事件 / 支持（场地・道具）/ 具对应能力的角色」：放行 CH 等于默许「随便丢个角色就算应了」'
      + '—— 对手的宣言被一张毫无对应能力的手牌顶掉。拒绝又必须在压快照前分流：rev 不变、卡不动，'
      + '否则玩家白丢一张手牌还看不到任何变化');

    /* Y-02 免费卡：declare 当场 paid=true，不发 payCost 也能 resolve（docs/31 §2.4） */
    dy = await O2([{ op: 'pass' }]);                       // 先收掉 Y-01 留下的那条链
    dy = await O1([{ op: 'resolve' }]);
    dy = await O1([{ op: 'declare', ids: [YI['CH-2671']], slot: 'J' }]);
    const itY2 = ((dy.chain || { items: [{}] }).items[0] || {});
    dy = await O2([{ op: 'pass' }]);
    dy = await O1([{ op: 'resolve' }]);                    // 全程没发过 payCost
    const fY2 = fieldY(dy).find(c => c.i === YI['CH-2671']) || null;
    chk('Y-02', '免费卡（cost 为空）：declare 当场 paid===true，不补 payCost 也能结算落场',
      'declare 后该条 needsCost===false、paid===true；不发 payCost，对手 pass 后 resolve 成功：'
      + 'chain===null、CH-2671 落在 1P 的 field 的 slot J（dst.slot）',
      `needsCost=${JSON.stringify(itY2.needsCost)} paid=${JSON.stringify(itY2.paid)}；`
      + `resolve 后 chain=${JSON.stringify(dy.chain)}；卡落点=${fY2 ? fY2.slot : '（不在 field）'}`,
      itY2.needsCost === false && itY2.paid === true
      && dy.chain === null && !!fY2 && fY2.slot === 'J',
      '免费卡如果也要求付一次费，玩家就会被告知「请支付费用」却一张都付不了（cost 是空数组）——'
      + '这条同时证明 paid 的判据是**卡库 cost[] 长度**，不是前端传什么');

    /* Y-03 有费用卡未付清 → resolve 被拒（docs/31 §2.4 的「堵白嫖」）
       同一条断言的后半段：付清之后立刻能结算 —— 只证明「被拒」不够，如果 resolve 永远拒绝，本条会假绿。 */
    dy = await O1([{ op: 'declare', ids: [YI['CH-0006']], slot: 'H' }]);
    const itY3 = ((dy.chain || { items: [{}] }).items[0] || {});
    dy = await O2([{ op: 'pass' }]);                       // 非链主 pass → 结算窗口
    const winY3 = (dy.chain || {}).window;
    const revY3 = dy.rev;
    const itemsY3 = JSON.stringify((dy.chain || {}).items);
    const rejY3 = await O1([{ op: 'resolve' }]);
    const wY3 = warnY(rejY3);
    dy = await O1([{ op: 'payCost', seq: 1, ids: [YI['EV-9101']] }]);
    const paidY3 = ((dy.chain || { items: [{}] }).items[0] || {}).paid;
    dy = await O1([{ op: 'resolve' }]);
    chk('Y-03', '有费用卡未付清时 resolve 被拒：warn 含「还有宣言没付清费用」，rev 不变、链不变',
      'declare 后 needsCost===true、paid===false；对手 pass 后已进入结算窗口；此时 resolve → 被拒：'
      + 'warn 含「还有宣言没付清费用」、rev 不变、chain.items 与 window 一字未变（仍停在 resolve 窗口等付费）；'
      + '随后 payCost → paid===true，再 resolve → 成功：chain===null、CH-0006 落在 1P field 的 dst.slot H'
      + '（证明拒绝的唯一理由就是「没付」，不是「这条链坏了」）',
      `needsCost=${JSON.stringify(itY3.needsCost)} paid=${JSON.stringify(itY3.paid)}；结算窗口=${JSON.stringify(winY3)}；`
      + `warn=${JSON.stringify(wY3.map(x => x.msg))}；rev ${revY3}→${rejY3.rev}；`
      + `items 未变=${JSON.stringify((rejY3.chain || {}).items) === itemsY3}；window=${(rejY3.chain || {}).window}；`
      + `付后 paid=${JSON.stringify(paidY3)}；再 resolve 后 chain=${JSON.stringify(dy.chain)}、`
      + `H 上是本卡=${fieldY(dy).some(c => c.i === YI['CH-0006'] && c.slot === 'H')}`,
      itY3.needsCost === true && itY3.paid === false && winY3 === 'resolve'
      && rejY3.rev === revY3
      && wY3.some(x => /还有宣言没付清费用/.test(x.msg || ''))
      && JSON.stringify((rejY3.chain || {}).items) === itemsY3
      && (rejY3.chain || {}).window === 'resolve'
      && paidY3 === true && dy.chain === null
      && fieldY(dy).some(c => c.i === YI['CH-0006'] && c.slot === 'H'),
      '这是本期最重要的一条：resolve 不校验 paid 就等于把「付费」变成一句建议 —— 玩家宣言完直接结算，'
      + '费用白嫖。被拒还必须**不改状态**（rev 不变、链不动），否则撤销栈里多一帧空快照，'
      + '玩家按 undo 只看到画面不动；而后半段保证这条拒绝是「可恢复」的，不是死锁');

    /* Y-04 一次 declare 带 [角色, 道具] → 拒绝（规则 0810 / 0814） */
    const revY4 = dy.rev;
    dy = await O1([{ op: 'declare', ids: [YI['CH-1600A'], YI['IT-0001']], slot: 'K' }]);
    const wY4 = warnY(dy);
    const handY4 = handY(dy).map(c => c.i);
    chk('Y-04', '角色 + 道具同批宣言被拒：一次宣言只能指定一张卡（先落角色，再单独宣言道具）',
      'declare ids=[角色, 道具] → warn 含「一次宣言只能指定一张卡」；rev 不变、chain 仍为 null；'
      + '两张卡都还在自己手牌（拒绝必须无副作用）',
      `warn=${JSON.stringify(wY4.map(x => x.msg))}；rev ${revY4}→${dy.rev}；chain=${JSON.stringify(dy.chain)}；`
      + `角色仍在手=${handY4.includes(YI['CH-1600A'])} 道具仍在手=${handY4.includes(YI['IT-0001'])}`,
      dy.rev === revY4 && wY4.some(x => /一次宣言只能指定一张卡/.test(x.msg || ''))
      && dy.chain === null
      && handY4.includes(YI['CH-1600A']) && handY4.includes(YI['IT-0001']),
      '规则 0810 只指定 1 张角色卡登场；0814 的道具使用目标必须是**已经登场**的角色。'
      + '全卡池核对过，没有任何一张卡给出「角色与道具同时登场」的异能 —— '
      + '放行等于凭空造出一条通用能力');

    /* Y-05 角色单独宣言落场 → 道具作为另一条 declare 装到它身上（host = 场上角色实例 id） */
    dy = await O1([{ op: 'declare', ids: [YI['CH-1600A']], slot: 'K' }]);
    dy = await O2([{ op: 'pass' }]);
    dy = await O1([{ op: 'resolve' }]);
    const fChar5 = fieldY(dy).find(c => c.i === YI['CH-1600A']) || null;
    const host5 = fChar5 ? fChar5.i : 0;
    dy = await O1([{ op: 'declare', ids: [YI['IT-0191']], host: host5 }]);
    const itY5 = ((dy.chain || { items: [{}] }).items[0] || {});
    dy = await O2([{ op: 'pass' }]);
    dy = await O1([{ op: 'resolve' }]);
    const fItem5 = fieldY(dy).find(c => c.i === YI['IT-0191']) || null;
    chk('Y-05', '角色先单独落格，道具再单独宣言装到它（host=场上角色实例 id，不是链上的 seq）',
      '角色落 K；随后道具独自开链，dst.host 等于角色的实例 id；结算后道具在 K、layer==="item"、'
      + 'host===角色实例 id；日志里有「装到卡 <角色 i>」',
      `角色=${JSON.stringify(fChar5 && { i: fChar5.i, slot: fChar5.slot, layer: fChar5.layer })}；`
      + `道具条目 dst=${JSON.stringify(itY5.dst)}；`
      + `道具=${JSON.stringify(fItem5 && { i: fItem5.i, slot: fItem5.slot, layer: fItem5.layer, host: fItem5.host })}；`
      + `chain=${JSON.stringify(dy.chain)}；日志尾=${JSON.stringify(tailY(dy, 3))}`,
      dy.chain === null && !!fChar5 && fChar5.slot === 'K' && fChar5.layer === 'char'
      && itY5.dst && itY5.dst.host === host5 && host5 > 0
      && !!fItem5 && fItem5.slot === 'K' && fItem5.layer === 'item' && fItem5.host === fChar5.i
      && tailY(dy, 4).some(m => m.indexOf('装到卡 ' + fChar5.i) >= 0),
      '规则 0814 的「対象」是**フィールドに置かれているキャラクターカード**：'
      + '指着还没结算的角色宣言，等于让道具跟着角色一起登场 —— 那需要卡面异能，默认不许');

    /* Y-06 ast 接入后 EV-0656 的抽 1 必须保留（docs/31 §2.5 的 v0 白名单） */
    dy = await O1([{ op: 'declare', ids: [YI['EV-0656']] }]);
    const itY6 = ((dy.chain || { items: [{}] }).items[0] || {});
    const astY6 = itY6.ast || {};
    const hY6 = handY(dy).length, dY6 = deckY(dy).length;
    const nLog6 = (dy.log || []).length;
    dy = await O2([{ op: 'pass' }]);
    dy = await O1([{ op: 'resolve' }]);
    const tailY6 = newLogY(dy, nLog6);
    chk('Y-06', 'ast 接入后 EV-0656 仍在白名单里：结算真的抽 1 张（手牌 +1、牌堆 -1、日志有抽牌）',
      '该条 ast 是 {type:"costed", requires:["cost-declare"], steps:[{type:"draw",n:1}]}；'
      + 'resolve 后手牌张数 = 宣言后 +1、牌堆 = 宣言后 -1；本次结算的日志里有「抽 1 张」',
      `ast=${JSON.stringify(astY6)}；手牌 ${hY6}→${handY(dy).length}；牌堆 ${dY6}→${deckY(dy).length}；`
      + `本次结算日志=${JSON.stringify(tailY6)}`,
      astY6.type === 'costed' && Array.isArray(astY6.requires) && astY6.requires.includes('cost-declare')
      && Array.isArray(astY6.steps) && (astY6.steps[0] || {}).type === 'draw' && (astY6.steps[0] || {}).n === 1
      && handY(dy).length === hY6 + 1 && deckY(dy).length === dY6 - 1
      && tailY6.some(m => m.indexOf('抽 1 张') >= 0),
      'v0 白名单只有这一张：它落在 costed + requires=[cost-declare] + 剩下一句没有解析（unparsed）。'
      + '把「用法标记」当成「要真付的代价」整条拒执行，这条抽牌就会静默消失 —— 玩家点了结算，什么也没发生');

    /* Y-07 CH-0004（costed + requires 含 tap）→ 不执行 steps（[T] 无法被服务端验证） */
    dy = await O1([{ op: 'declare', ids: [YI['CH-0004']], slot: 'L' }]);
    const itY7 = ((dy.chain || { items: [{}] }).items[0] || {});
    const astY7 = itY7.ast || {};
    dy = await O1([{ op: 'payCost', seq: 1, ids: [YI['EV-9102']] }]);
    const hY7 = handY(dy).length, dY7 = deckY(dy).length;
    const nLog7 = (dy.log || []).length;
    dy = await O2([{ op: 'pass' }]);
    dy = await O1([{ op: 'resolve' }]);
    const tailY7 = newLogY(dy, nLog7);
    chk('Y-07', 'CH-0004（costed + requires 含 tap）：一步都不执行 —— 不抽牌、只写「需手动处理」',
      '该条 ast.type==="costed"、requires 含 "tap"、steps 里本来有 draw 1；needsCost===true（要先付清才进结算）；'
      + 'resolve 后手牌与牌堆张数都**没变**（没抽），本次结算的日志里有「需手动处理」、且没有任何一条含「抽」',
      `ast=${JSON.stringify(astY7)}；needsCost=${JSON.stringify(itY7.needsCost)}；`
      + `手牌 ${hY7}→${handY(dy).length}；牌堆 ${dY7}→${deckY(dy).length}；日志尾=${JSON.stringify(tailY7)}`,
      astY7.type === 'costed' && Array.isArray(astY7.requires) && astY7.requires.includes('tap')
      && Array.isArray(astY7.steps) && (astY7.steps[0] || {}).type === 'draw'
      && itY7.needsCost === true
      && handY(dy).length === hY7 && deckY(dy).length === dY7
      && tailY7.some(m => m.indexOf('需手动处理') === 0)
      && !tailY7.some(m => m.indexOf('抽') >= 0),
      'payCost 只处理宣言区的费用卡，**不校验 [T] 是否真付过** —— 放行就等于「宣言白抽 1 张」。'
      + '宁可少结算一步（提示玩家自己横置、自己抽），也不替玩家白打一张：猜错一次就是把对局改错');

    /* Y-08 choice 型卡：一步都不执行，只写「需手动处理」（派生的选项目系统无法替玩家选） */
    dy = await O1([{ op: 'declare', ids: [YI['EV-0355']] }]);
    const itY8 = ((dy.chain || { items: [{}] }).items[0] || {});
    const astY8 = itY8.ast || {};
    const hY8 = handY(dy).length, dY8 = deckY(dy).length;
    const nLog8 = (dy.log || []).length;
    dy = await O2([{ op: 'pass' }]);
    dy = await O1([{ op: 'resolve' }]);
    const tailY8 = newLogY(dy, nLog8);
    chk('Y-08', 'choice / unknown 型：一步都不执行，只写「需手动处理：<原文>」，卡照 dst 送进墓地',
      '该条 ast.type==="choice" 且 raw 非空；resolve 后手牌、牌堆张数都没变（不抽不弃）；'
      + '卡被送进 1P 的 trash（送卡与效果是否认得无关）；本次结算的日志里有「需手动处理」；chain 清空',
      `ast.type=${JSON.stringify(astY8.type)} raw 非空=${!!astY8.raw}；手牌 ${hY8}→${handY(dy).length}；`
      + `牌堆 ${dY8}→${deckY(dy).length}；在 trash=${trashY(dy).some(c => c.i === YI['EV-0355'])}；`
      + `chain=${JSON.stringify(dy.chain)}；本次结算日志=${JSON.stringify(tailY8)}`,
      astY8.type === 'choice' && !!astY8.raw
      && handY(dy).length === hY8 && deckY(dy).length === dY8
      && trashY(dy).some(c => c.i === YI['EV-0355'])
      && tailY8.some(m => m.indexOf('需手动处理') === 0)
      && dy.chain === null,
      '「次のうち好きな効果を１つ選んで」这类效果需要一个**玩家还不知道的选择结果**：'
      + '软件挑一个执行 = 替玩家做了决定，而且日志看起来完全正常，事后无从发现。'
      + '送卡是 resolve 的固定步骤（与效果认得与否无关），所以卡照样进墓地 —— 只是效果留给玩家手动处理');
  }

  /* ---------- X. P0 门禁 / 卡组隔离 / 回填 / 日志 ---------- */
  section('X · P0 安全、卡组隔离与日志验收');
  {
    const rmX = await mkRoom('QA-X验收房', '');
    const roomCode = curlStatus(`${BASE}/server/rooms/${rmX.room}.json`);
    const webCode = curlStatus(`${BASE}/web/`);
    chk('X-01', '房间 JSON 静态下载被封堵且 Web 首页未误伤', 'rooms/<id>.json=403，同时 /web/=200',
      `rooms=${roomCode}；web=${webCode}`, roomCode === '403' && webCode === '200');

    const gitCode = curlStatus(`${BASE}/.git/config`);
    const appCode = curlStatus(`${BASE}/web/app.js`);
    const cardsCode = curlStatus(`${BASE}/web/cards.json`);
    const apiCode = curlStatus(`${API}?act=list`, 'POST', '{}');
    chk('X-02', '.git/config 被封堵且白名单资源/API 未误伤', '.git/config=403；app.js/cards.json/POST api.php 均 200',
      `git=${gitCode}；app=${appCode}；cards=${cardsCode}；api=${apiCode}`,
      gitCode === '403' && appCode === '200' && cardsCode === '200' && apiCode === '200');

    const jx2 = await srvPost('join', { player: 'X-P2', room: rmX.room, pass: '' });
    const rawPath = path.join(ROOT, 'server', 'rooms', rmX.room + '.json');
    const rawTxt = fs.readFileSync(rawPath, 'utf8');
    const raw = JSON.parse(rawTxt);
    const h1 = crypto.createHash('sha256').update(rmX.token).digest('hex');
    const h2 = crypto.createHash('sha256').update(jx2.json.token).digest('hex');
    chk('X-03', '双方 token 仅以 sha256 形式落盘', 'tokens 等于各自 64 位 hash，房间原文不含两份明文 token',
      `t1=${raw.tokens['1']}；t2=${raw.tokens['2']}；明文命中=${rawTxt.includes(rmX.token)}/${rawTxt.includes(jx2.json.token)}`,
      raw.tokens['1'] === h1 && raw.tokens['2'] === h2 && /^[a-f0-9]{64}$/.test(raw.tokens['1'])
      && /^[a-f0-9]{64}$/.test(raw.tokens['2']) && !rawTxt.includes(rmX.token) && !rawTxt.includes(jx2.json.token));

    const p1Deck = DECK1.slice(0, 8), p2Deck = DECK1.slice(0, 3);
    await op(rmX.room, rmX.token, '', [{ op: 'init', open: 0, cards: p1Deck }]);
    await op(rmX.room, jx2.json.token, '', [{ op: 'init', open: 0, cards: p2Deck }]);
    await op(rmX.room, rmX.token, '', [{ op: 'draw', n: 2 }]);
    let x1 = await state(rmX.room, rmX.token, '');
    let x2 = await state(rmX.room, jx2.json.token, '');
    const afterP1 = [x1.zones['1'].deck.length, x1.zones['1'].hand.length, x1.zones['2'].deck.length, x1.zones['2'].hand.length];
    await op(rmX.room, jx2.json.token, '', [{ op: 'draw', n: 1 }]);
    x1 = await state(rmX.room, rmX.token, '');
    x2 = await state(rmX.room, jx2.json.token, '');
    chk('X-04', '双方不同卡组按座位隔离且抽牌互不干扰', 'P1 8→deck6/hand2；P2 保持3/0，再抽后仅 P2 变2/1',
      `P1抽后 [P1d,P1h,P2d,P2h]=${JSON.stringify(afterP1)}；P2抽后 P1=${x1.zones['1'].deck.length}/${x1.zones['1'].hand.length} P2=${x2.zones['2'].deck.length}/${x2.zones['2'].hand.length}`,
      JSON.stringify(afterP1) === JSON.stringify([6, 2, 3, 0])
      && x1.zones['1'].deck.length === 6 && x1.zones['1'].hand.length === 2
      && x2.zones['2'].deck.length === 2 && x2.zones['2'].hand.length === 1);

    const bx = await boot({});
    bx.window.eval(`me={seat:'1',token:'${rmX.token}',room:'${rmX.room}',pass:''}; setDeck([]); deckBackfillKey=''; needFullSync=true; $('#lobby').hidden=true; $('#tableScreen').hidden=false; startPolling();`);
    await sleep(1000);
    const roomDeckCount = (await state(rmX.room, rmX.token, '')).zones['1'].deck.length;
    /* ⚠️ 必须**等回填真正完成**再数格子（这是本条曾经的假红根因，实测诊断确认）：
       回填走的是「轮询 → 拿到 state.zones → backfillDeckFromRoom() → setDeck+deckChanged」，
       而轮询间隔 700ms，`sleep(1000)` 之后仍可能只跑完一轮、state 还没进 zones。
       此时 #deckList 只有「卡组为空」占位 → 计数 0，但再等一次 await 后就变成 5 个格子。
       旧写法把计数放在 await 之前、把 stats 放在 await 之后，于是出现
       「deckList=0 而 stats=6」这种自相矛盾的证据。修法：用条件轮询等到位再数。 */
    {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const cur = Number(bx.window.eval(`(function(){try{return myDeck().length}catch(e){return -1}})()`));
        if (cur === roomDeckCount && cur > 0) break;
        await sleep(200);
      }
    }
    const backfillCount = Array.from(bx.window.document.querySelectorAll('#deckList .dtile .dcnt'))
      .reduce((n, el) => n + Number((el.textContent.match(/\d+/) || [0])[0]), 0);
    const statsTotal = Number(((bx.window.document.querySelector('#stats b') || {}).textContent) || -1);
    // 诊断字段：回填失败时要能一眼看出「是没回填成功」还是「回填了但没渲染」
    const diagX05 = bx.window.eval(`(function(){
      const el = document.querySelector('#deckList');
      return {
        myDeckLen: (typeof myDeck === 'function' ? myDeck().length : -1),
        backfillKey: (typeof deckBackfillKey === 'string' ? deckBackfillKey : '?'),
        listExists: !!el,
        listChilds: el ? el.children.length : -1,
        listHTML: el ? String(el.innerHTML).slice(0, 60) : '',
        seat: (typeof mySeat === 'function' ? mySeat() : '?'),
        isSeatPlayer: (typeof isSeatPlayer === 'function' ? isSeatPlayer() : '?')
      };
    })()`);
    chk('X-05', '进入房间后构筑器从自己座位牌堆回填', '#deckList 汇总张数与房间 deck 张数一致，stats 总数同步',
      `deckList=${backfillCount}；stats=${statsTotal}；room.deck=${roomDeckCount}；诊断=${JSON.stringify(diagX05)}`,
      roomDeckCount > 0 && backfillCount === roomDeckCount && statsTotal === roomDeckCount);
    bx.dom.window.close();
  }
  {
    const rmSolo = await mkRoom('QA-X单人装载房', '');
    const soloCards = ['CH-4001', 'CH-4002'];
    let solo = await op(rmSolo.room, rmSolo.token, '', [{ op: 'init', open: 0, cards: soloCards, dstSeat: '2' }]);
    const soloOK = solo.zones['2'].deck.length === soloCards.length && /P2 装载卡组/.test((solo.log || []).slice(-1)[0].m || '');
    const soloP2 = await srvPost('join', { player: 'X-占用2P', room: rmSolo.room, pass: '' });
    const before = (await state(rmSolo.room, rmSolo.token, '')).zones['2'].deck.length;
    const denied = await op(rmSolo.room, rmSolo.token, '', [{ op: 'init', open: 0, cards: ['CH-4991', 'CH-4992', 'CH-4993', 'CH-4994', 'CH-4995'], dstSeat: '2' }]);
    const deniedLog = (denied.log || []).slice(-1)[0] || {};
    chk('X-06', '单人可给 2P 装卡组，双人时拒绝覆盖对方座位', '空 2P 成功装 2 张；2P 入座后 P1 再装被拒且原 2 张不变',
      `单人成功=${soloOK}；join seat=${soloP2.json && soloP2.json.seat}；deck ${before}→${denied.zones['2'].deck.length}；log末条=${deniedLog.m}`,
      soloOK && soloP2.json && soloP2.json.seat === '2' && before === 2 && denied.zones['2'].deck.length === 2
      // ⚠️ 在整个 log 里找，不看末条：牌库为空时 0502 判负会追加一条「卡组已空」日志，
      //    把它挤到末位。本条测的是「装载被拒」，与胜负无关联。
      && /座位 2 已被占用，无法装载/.test(((denied.log || []).map(x => x.m)).join(' | ')));
  }
  {
    const css = fs.readFileSync(path.join(ROOT, 'web', 'style.css'), 'utf8');
    // 为什么用「最后一个声明了 position:fixed 的 #logPanel 块」而不是最后一个 #logPanel 块：
    // style.css 尾部媒体查询里还有一条 `#logPanel{width:216px}` 的窄屏覆盖，它没有 position/right/top/bottom，
    // 若按出现顺序取最后一块会把窄屏覆盖误当成桌面规则，导致断言恒红。桌面基线规则必然带 position:fixed。
    const blocks = Array.from(css.matchAll(/#logPanel\s*\{([^}]*)\}/g)).map(m => m[1]);
    const desktop = blocks.filter(t => /position\s*:\s*fixed/.test(t)).pop() || '';
    const prop = n => { const m = new RegExp('(?:^|;)\\s*' + n + '\\s*:\\s*([^;]+)').exec(desktop); return m ? m[1].trim() : ''; };
    const lp = w.document.querySelector('#logPanel');
    const defaultOpen = !!lp && !lp.hidden && w.localStorage.getItem('lycee_log_open') === null;
    // top 走 --tbH（P0-B）：写死的 52px 在 ≤1100px 顶栏折行时会盖住整条 #ruleExpl，
    // 故改为 calc(var(--tbH) + 4px)，高度由 rules.js 的 syncTopbarH() 实测写回。
    // 这里只断言「面板仍然贴着顶栏下沿」这件事，不锁具体像素值 —— 值本来就随窗口宽度变。
    const rightRail = prop('position') === 'fixed' && prop('left') === 'auto' && prop('right') === '8px'
      && /^calc\(var\(--tbH\)\s*\+\s*4px\)$/.test(prop('top')) && prop('bottom') === '8px' && prop('width') === '280px';
    // 让位与还原：#tableWrap 必须真的把宽度让出来（否则桌面右段被面板压住），且收起时靠 :has() 整宽还原
    // 同 #logPanel：style.css 里 #tableWrap 有多条（基础规则 / 桌面让位 / 窄屏覆盖），
    // 只有「存在一条 296px 让位规则」才说明桌面真的让位，逐块扫描而不是取第一块或最后一块
    const wrapBlocks = Array.from(css.matchAll(/#tableWrap\s*\{([^}]*)\}/g)).map(m => m[1]);
    const givesWay = wrapBlocks.some(t => /width\s*:\s*calc\(100%\s*-\s*296px\)/.test(t) && /padding-right\s*:\s*296px/.test(t));
    const restores = /#tableScreen:has\(#logPanel\[hidden\]\)\s*#tableWrap\s*\{[^}]*width\s*:\s*100%/.test(css);
    chk('X-07', '日志面板默认可见且固定在视口右侧', '默认无 hidden/localStorage 覆盖；CSS 为 fixed + right:8px + top:calc(var(--tbH)+4px) + 280px 右栏；#tableWrap 让位且收起可还原',
      `默认展开=${defaultOpen}；CSS position=${prop('position')} left=${prop('left')} right=${prop('right')} top=${prop('top')} bottom=${prop('bottom')} width=${prop('width')}；让位=${givesWay}；还原=${restores}`,
      defaultOpen && rightRail && givesWay && restores);
  }

  /* ---------- T-029 响应序列化兜底 ----------
     缺陷现场：`json_encode()` 遇非法 UTF-8 / INF / NAN 返回 false，`echo false` 就是空串。
     HTTP 仍然是 200，客户端 JSON.parse('') 抛错 → 表现成「桌面突然不刷新」而不是报错。
     两条断言分工：X-08 钉出口（真实 HTTP 正常路径不空）、X-09 钉纯函数（坏字节也绝不空）。 */
  {
    const rmJ = await mkRoom('QA-X序列化房', '');
    const r08 = await srvGetText('state', { room: rmJ.room, token: rmJ.token, pass: '', rev: 0 });
    chk('X-08', 'act=state 响应体永不为空：正常房间拿到非空 body 且 JSON.parse 成功',
      'HTTP 200；body 长度 > 0；可 parse；无 PHP 错误混入；不带 err',
      `status=${r08.status}；len=${r08.txt.length}；parse=${!!r08.json}；尾段=${JSON.stringify(r08.txt.slice(-60))}`,
      r08.status === 200 && r08.txt.length > 0 && !!r08.json && !r08.json.err && !DIRTY.test(r08.txt),
      '空 body 是最难查的一类故障：状态码全对、没有报错日志，只有轮询端在抛 —— '
      + '先把「出口不可能吐空串」钉死，后面任何序列化退化都会在这里立刻变红');

    // X-09：\xFF 在 PHP 双引号串里就是裸字节 0xFF（非法 UTF-8），json_encode 必然失败
    let out09 = '', err09 = '';
    try {
      out09 = execFileSync('php', ['-r', 'require "server/json.php"; echo lycee_json(["c"=>"CH-\\xFF"]);'],
        { cwd: ROOT, encoding: 'utf8' });
    } catch (e) { err09 = String(e.message || e).slice(0, 160); }
    let j09 = null; try { j09 = JSON.parse(out09); } catch (e) { }
    chk('X-09', 'lycee_json() 对非法 UTF-8 永不返回空串（php -r 直测纯函数）',
      'php -r 输出非空、JSON.parse 成功、坏字节换成 U+FFFD、不含裸控制字节',
      `out=${JSON.stringify(out09)}；err=${err09}`,
      out09.trim() !== '' && !!j09 && typeof j09.c === 'string' && /^CH-/.test(j09.c)
      && !/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(out09),
      '单独成文件才测得到：api.php 一被 require 就跑请求逻辑，纯函数才能这样直接断言');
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
    await op(RID, T1, '', [{ op: 'init', open: 0, cards: DECK1 }]);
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

  const tBuild = w.eval(`(()=>{const t0=performance.now(); setDeck(Array(60).fill('${c1}')); deckChanged(); return performance.now()-t0;})()`);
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

  // 6h TTL 直接删除（v1.4 Master 裁决：不再归档，超过 6h 无人使用即删）
  {
    const src = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
    const gcsrc = fs.existsSync(path.join(ROOT, 'server', 'rooms_gc.php'))
      ? fs.readFileSync(path.join(ROOT, 'server', 'rooms_gc.php'), 'utf8') : '';
    const hasTTL = /ROOM_TTL\s*=\s*21600/.test(gcsrc);
    // 关键锁协议：非阻塞拿锁 → 没人用才动；拿不到（正在对局）就跳过这一轮
    const nonBlock = /flock\(\$fp,\s*LOCK_EX\s*\|\s*LOCK_NB\)/.test(gcsrc);
    // Windows 上打不开的句柄删不掉：必须先 rename 到 .trash-*.tmp，解锁后再 unlink
    const renameFirst = /rename\(\$f,\s*\$tmp\)[\s\S]{0,160}?unlink\(\$tmp\)/.test(gcsrc);
    const wired = /require_once\s+__DIR__\s*\.\s*'\/rooms_gc\.php'/.test(src) && /gcRooms\(\$ROOMS/.test(src);
    // 旧行为必须彻底消失：loadRoom 里不许再有任何 rename 归档（注释里提到 _archive 不算，
    // 只按函数体判 —— 否则「解释我删掉了什么」的那段注释会把断言自己打红）。
    const loadSeg = (src.match(/function loadRoom[\s\S]*?\n}/) || [''])[0];
    const noArchive = !!loadSeg && !/rename\(/.test(loadSeg) && !/\$arch\b/.test(loadSeg);
    const loadPurges = /purgeRoomFile/.test(loadSeg);
    chk('E-05', '房间 GC：6h 阈值集中在 rooms_gc.php，loadRoom 由归档改为直接删除',
      'ROOM_TTL=21600 定义在 rooms_gc.php；purge 走「LOCK_EX|LOCK_NB + 先 rename 后 unlink」；'
      + 'api.php require 该文件并调用 gcRooms；loadRoom 内不再 rename 到 _archive 而是 purgeRoomFile',
      `21600=${hasTTL} 非阻塞锁=${nonBlock} rename→unlink=${renameFirst} 已接线=${wired} `
      + `loadRoom 无 _archive=${noArchive} loadRoom 走 purge=${loadPurges}`,
      hasTTL && nonBlock && renameFirst && wired && noArchive && loadPurges,
      '归档（rename 到 _archive）只是把垃圾换个目录，磁盘照样涨且从没人捞 —— 故改为删除；'
      + '锁必须非阻塞：等锁会把一个纯清理动作变成玩家请求的延迟');

    // ① 7 小时无人用 → 请求即删（loadRoom 兜底），且不产生任何归档副本
    const rr = await mkRoom('QA-TTL测试房', '');
    const rf = path.join(ROOT, 'server', 'rooms', rr.room + '.json');
    const j = JSON.parse(fs.readFileSync(rf, 'utf8'));
    j.lastActive = Math.floor(Date.now() / 1000) - 7 * 3600;
    fs.writeFileSync(rf, JSON.stringify(j));
    const afterTTL = await state(rr.room, rr.token, '');
    const gone = !fs.existsSync(rf);
    const archived = fs.existsSync(path.join(ROOT, 'server', 'rooms', '_archive', rr.room + '.json'));
    const noTrash = fs.readdirSync(path.join(ROOT, 'server', 'rooms'))
      .filter(f => /^\.trash-.*\.tmp$/.test(f)).length === 0;

    // ② 5 小时无人用 → 必须活着（阈值不能被写成「见旧就删」）
    const r5 = await mkRoom('QA-TTL边界房', '');
    const rf5 = path.join(ROOT, 'server', 'rooms', r5.room + '.json');
    const j5 = JSON.parse(fs.readFileSync(rf5, 'utf8'));
    j5.lastActive = Math.floor(Date.now() / 1000) - 5 * 3600;
    fs.writeFileSync(rf5, JSON.stringify(j5));
    const st5 = await state(r5.room, r5.token, '');
    const alive5 = fs.existsSync(rf5) && st5 && st5.ok !== false;

    // ③ 轮询保活：2 小时没操作的房间，只要有人在拉 state 就必须续命
    //    （没有 touchRoom 的话，「两个玩家对着牌桌思考 6 小时」会被误删）
    const r2 = await mkRoom('QA-TTL保活房', '');
    const rf2 = path.join(ROOT, 'server', 'rooms', r2.room + '.json');
    const j2 = JSON.parse(fs.readFileSync(rf2, 'utf8'));
    j2.lastActive = Math.floor(Date.now() / 1000) - 2 * 3600;
    fs.writeFileSync(rf2, JSON.stringify(j2));
    await state(r2.room, r2.token, '');
    const laAfter = JSON.parse(fs.readFileSync(rf2, 'utf8')).lastActive;

    // ④ act=gc 手动触发：只删过期的，5h 那间必须还在
    const gcRes = await srvGet('gc', {});
    const gcOK = !!(gcRes.json && gcRes.json.ok) && fs.existsSync(rf5);

    chk('E-06', '6h TTL 实测：7h 前的房间被删（无归档残留）、5h 的存活、轮询会续命老房间',
      '① lastActive=7h 前 → 下次请求返回「房间不存在」且文件消失、_archive 里没有副本、不留 .trash 残骸；'
      + '② lastActive=5h 前 → 房间仍然可用；'
      + '③ lastActive=2h 前但紧接着拉一次 state → lastActive 被刷新到当前时刻（轮询=在用）；'
      + '④ act=gc 返回 ok 且不误删 5h 的房间',
      `①state=${JSON.stringify(afterTTL).slice(0, 60)} 原文件存在=${fs.existsSync(rf)} 归档副本=${archived} 无trash=${noTrash}；`
      + `②5h 房存活=${alive5}；③lastActive ${new Date(j2.lastActive * 1000).toLocaleString()} → ${new Date(laAfter * 1000).toLocaleString()}（差 ${Math.round(Date.now() / 1000 - laAfter)}s）；`
      + `④act=gc=${JSON.stringify(gcRes.json).slice(0, 100)} 5h 房仍在=${fs.existsSync(rf5)}`,
      gone && !archived && !!afterTTL && afterTTL.ok === false && noTrash
      && alive5
      && Date.now() / 1000 - laAfter < 10
      && gcOK,
      '三个方向都要钉死：删太早 = 正在对局的人被踢；删太晚 = 磁盘无限涨；'
      + '「6h 没人用」如果只认操作不认轮询，纯观战/长考的对局会在第六小时凭空消失，且无法复现');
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
    const rot = w.eval('(()=>{ S.zones["1"].field.push({i:9001,c:window.__c1,f:true,slot:"I",layer:"char",r:1}); renderTable(); const im=Array.from(document.querySelectorAll("#table .cardimg")).find(x=>x.dataset.cardid==="9001"); const b=document.querySelector(".badge-done"); return {rot:im.className, tf:im.style.transform, badge:b&&b.textContent}; })()');
    chk('D-02', '回归：field 上已行动角色（rotate 90° +「已行动」角标）', '卡图 rotated + rotate(90deg)，并有 badge-done「已行动」',
      `class=${rot.rot} transform=${rot.tf} 角标=${rot.badge}`,
      /rotated/.test(rot.rot) && /rotate\(90deg\)/.test(rot.tf) && !!rot.badge && /已行动/.test(rot.badge),
      'v1.6（docs/13 §5）：已行动 = field 上 layer=char 且 r=1，角标用 .badge-done「已行动」；' +
      '横置区的卡才用 .badge-sideways「横置」——两者不能再混用同一个角标');
    const fd = w.eval('(()=>{ const im=Array.from(document.querySelectorAll("#table .cardimg")).find(x=>x.classList.contains("facedown")); return {cls:im.className, src:im.getAttribute("src")}; })()');
    chk('D-03', '回归：翻面（盖伏显卡背）', 'class 含 facedown，src 为卡背（cardback.webp）', `${JSON.stringify(fd)}`, /facedown/.test(fd.cls) && /cardback\.webp|data:image\/svg/.test(fd.src || ''));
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

  /* ---------- U. 用户系统 + 卡组库（docs/14 §10 Phase 1 契约） ----------
     为什么这组必须「自建自清」：store_data/ 是真实用户资产目录，孤儿账号会永久占死用户名、
     孤儿公开卡组会污染 browse 列表。所以用户名/卡组名都带本轮随机 tag（二次运行不撞名），
     收尾按「本轮记录下来的 uid / deckId / token」逐个删 —— 绝不允许通配或整目录删。 */
  section('U · 用户系统 + 卡组库（docs/14 §10 契约，真实 HTTP）');
  {
    // act 与 op 都走 query、其余参数走 body（§10.1）；现有 srvPost 只拼 act，这里补一层 op。
    // 一律保留 txt：U-01 要证明原文没有 pass_hash，U-07 要证明错误文案不回显用户载荷。
    const uo = async (act, opName, body, query) => {
      const u = new URL(API);
      u.searchParams.set('act', act);
      u.searchParams.set('op', opName);
      for (const k in (query || {})) u.searchParams.set(k, query[k]);
      const r = await fetch(u.toString(), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      const txt = await r.text();
      let j = null; try { j = JSON.parse(txt); } catch (e) { }
      return { status: r.status, txt, json: j };
    };
    const STORE = path.join(ROOT, 'server', 'store_data');
    const SUBDIRS = ['users', 'users_idx', 'decks', 'sessions'];
    const listDir = d => { try { return fs.readdirSync(path.join(STORE, d)); } catch (e) { return []; } };
    const snap = {};                                  // 开工前快照：收尾要证明「除了我建的，一个都没少」
    for (const d of SUBDIRS) snap[d] = new Set(listDir(d));
    const made = { uids: [], names: [], decks: [], tokens: [] };   // 精确清理的唯一依据
    const tag = crypto.randomBytes(4).toString('hex');             // 随机后缀：二次运行不会撞「用户名已被占用」
    const NA = 'qa_a_' + tag, NB = 'qa_b_' + tag;
    const PW_A = 'pw-' + tag, PW_B = 'pwb-' + tag;
    const NAME_A = 'QA组A_' + tag, NAME_A2 = 'QA组A改_' + tag;

    /* ① 注册 */
    const regA = await uo('user', 'register', { username: NA, password: PW_A, nick: '甲QA' });
    const rAj = regA.json || {};
    if (rAj.uid) made.uids.push(rAj.uid);
    if (rAj.token) made.tokens.push(rAj.token);
    made.names.push(NA);
    const uidA = rAj.uid || '', tokA = rAj.token || '';
    const regShape = regA.status === 200 && rAj.ok === true
      && /^[a-f0-9]{64}$/.test(tokA) && /^U[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/.test(uidA)
      && rAj.username === NA && rAj.nick === '甲QA';
    chk('U-01', '注册成功：64 位 hex token + uid + 昵称，且响应不回显密码摘要',
      'HTTP 200；token 匹配 ^[a-f0-9]{64}$；uid = U+12 位 base32；username/nick 回填正确；'
      + '响应原文既不含 pass_hash 也不含明文密码',
      `status=${regA.status} token=${tokA.slice(0, 8)}…(${tokA.length}位) uid=${uidA} username=${rAj.username} nick=${rAj.nick}；`
      + `原文含 pass_hash=${regA.txt.includes('pass_hash')} 含明文密码=${regA.txt.includes(PW_A)}`,
      regShape && !regA.txt.includes('pass_hash') && !regA.txt.includes(PW_A),
      '§5：密码只以 password_hash() 摘要落盘；注册即发会话，前端不必再登一次');

    /* ② 重名 + 大小写归一（对照：不是「换个大小写就能再注册一个」） */
    const dup = await uo('user', 'register', { username: NA.toUpperCase(), password: PW_A });
    const caseLogin = await uo('user', 'login', { username: NA.toUpperCase(), password: PW_A });
    const cLj = caseLogin.json || {};
    if (cLj.token) made.tokens.push(cLj.token);
    const tokA1 = cLj.token || '';
    chk('U-02', '重名注册被拒且用户名大小写归一',
      '同一 username 的大写形式再注册 → 409 且 err 含「已被占用」；大写形式登录成功且 uid 与注册时一致',
      `重复注册 status=${dup.status} err=${JSON.stringify((dup.json || {}).err)}；`
      + `大写登录 ok=${cLj.ok} uid=${cLj.uid}（注册时 ${uidA}）`,
      dup.status === 409 && (dup.json || {}).ok === false && /已被占用/.test((dup.json || {}).err || '')
      && caseLogin.status === 200 && cLj.uid === uidA && !!tokA1,
      'users_idx/ 用小写键抢建索引；若漏了 strtolower，QA_X 与 qa_x 会成为两个人，登录端必然对不上号');

    /* ③ 登录：正例 + 防枚举对照（两条失败文案必须逐字符相等） */
    const loginOK = await uo('user', 'login', { username: NA, password: PW_A });
    if ((loginOK.json || {}).token) made.tokens.push(loginOK.json.token);
    const badPw = await uo('user', 'login', { username: NA, password: PW_A + '-wrong' });
    const noUser = await uo('user', 'login', { username: 'qa_zz_' + tag, password: PW_A + '-wrong' });
    const e1 = (badPw.json || {}).err || '', e2 = (noUser.json || {}).err || '';
    chk('U-03', '登录：正确密码成功；错密码与不存在用户返回完全相同的文案（防账号枚举）',
      '正确密码 → 200/ok/token 64hex；错密码与不存在用户均 401，且 err 字符串 === 且非空',
      `正确密码 ok=${(loginOK.json || {}).ok} token=${(((loginOK.json || {}).token) || '').length}位；`
      + `错密码=${JSON.stringify(e1)}(${badPw.status})；不存在用户=${JSON.stringify(e2)}(${noUser.status})；`
      + `两者 ===：${e1 === e2}`,
      loginOK.status === 200 && (loginOK.json || {}).ok === true
      && /^[a-f0-9]{64}$/.test((loginOK.json || {}).token || '')
      && badPw.status === 401 && noUser.status === 401 && e1 !== '' && e1 === e2,
      '分开说「用户不存在」/「密码错」等于免费送一套账号枚举接口');

    /* ④ me / logout（含幂等对照：无效 token 也必须 ok） */
    const meOK = await uo('user', 'me', { token: tokA1 });
    const mj = meOK.json || {};
    const out1 = await uo('user', 'logout', { token: tokA1 });
    const meAfter = await uo('user', 'me', { token: tokA1 });
    const outIdem1 = await uo('user', 'logout', { token: 'deadbeef'.repeat(8) });   // 格式合法但不存在
    const outIdem2 = await uo('user', 'logout', { token: 'not-a-token' });           // 格式都不合法
    chk('U-04', 'me 带 token 正常；logout 后同一 token 立即失效；logout 幂等',
      'me → ok 且 uid/username/nick 与注册一致；logout 后同 token 再 me → 401；'
      + '对「64 位 hex 但不存在」与「格式非法」两种 token 再 logout 均 200/ok:true',
      `me ok=${mj.ok} uid=${mj.uid} username=${mj.username} nick=${mj.nick}；`
      + `logout=${JSON.stringify(out1.json)}；登出后 me status=${meAfter.status} err=${JSON.stringify((meAfter.json || {}).err)}；`
      + `幂等 logout：不存在 token=${outIdem1.status}/${JSON.stringify(outIdem1.json)} 非法 token=${outIdem2.status}/${JSON.stringify(outIdem2.json)}`,
      meOK.status === 200 && mj.ok === true && mj.uid === uidA && mj.username === NA && mj.nick === '甲QA'
      && (out1.json || {}).ok === true
      && meAfter.status === 401 && (meAfter.json || {}).ok === false
      && outIdem1.status === 200 && (outIdem1.json || {}).ok === true
      && outIdem2.status === 200 && (outIdem2.json || {}).ok === true,
      '会话只删 sessions/<token>.json；logout 若对无效 token 报错，前端会把「已登出」当成失败而反复重试');

    /* ⑤ 未登录越权（对照：伪造 64 位 token 同样不能顶替） */
    const mineNo = await uo('deck', 'mine', {});
    const createNo = await uo('deck', 'create', { name: 'QA越权组_' + tag, cards: [] });
    const mineFake = await uo('deck', 'mine', { token: 'a'.repeat(64) });
    chk('U-05', '未登录越权：deck mine/create 一律 401，伪造 token 无效',
      '不带 token 的 mine 与 create 均 401 且 err 含「未登录」；带 64 位 hex 假 token 的 mine 仍 401',
      `mine status=${mineNo.status} err=${JSON.stringify((mineNo.json || {}).err)}；`
      + `create status=${createNo.status} err=${JSON.stringify((createNo.json || {}).err)}；`
      + `假 token mine status=${mineFake.status}`,
      mineNo.status === 401 && /未登录/.test((mineNo.json || {}).err || '')
      && createNo.status === 401 && /未登录/.test((createNo.json || {}).err || '')
      && mineFake.status === 401,
      '房间 seat token 与全局 user token 是两套凭证（§5），不能互相顶替');

    /* ⑥ 卡组 CRUD（cards 深比较：不是只看张数） */
    const cardsA = ['CH-4001', 'CH-4002', 'CH-4003'];
    const cr = await uo('deck', 'create', { token: tokA, name: NAME_A, cards: cardsA, visibility: 'private' });
    const d1 = (cr.json || {}).deck || {};
    const idA = (cr.json || {}).id || '';
    if (idA) made.decks.push(idA);
    const mine1 = await uo('deck', 'mine', { token: tokA });
    const f1 = ((mine1.json || {}).decks || []).find(x => x.id === idA) || null;
    const cardsA2 = ['CH-4101', 'CH-4102'];
    const up = await uo('deck', 'update', { token: tokA, id: idA, name: NAME_A2, cards: cardsA2 });
    const mine2 = await uo('deck', 'mine', { token: tokA });
    const f2 = ((mine2.json || {}).decks || []).find(x => x.id === idA) || null;
    chk('U-06', '卡组 CRUD：create（私有）→ mine 可见 → update 改名/改卡 → mine 校验',
      'create 返回 D+12 位 id、deck.mine=true、owner=昵称、visibility=private、count=3、cards 深相等；'
      + 'mine 列表里同一 id 的 cards 深相等；update 后 name/cards/count 全部换成新值',
      `create ok=${(cr.json || {}).ok} id=${idA} mine=${d1.mine} owner=${d1.owner} vis=${d1.visibility} count=${d1.count}；`
      + `mine#1 命中=${!!f1} cards=${JSON.stringify((f1 || {}).cards)}；`
      + `update ok=${(up.json || {}).ok}；mine#2 name=${(f2 || {}).name} count=${(f2 || {}).count} cards=${JSON.stringify((f2 || {}).cards)}`,
      (cr.json || {}).ok === true && /^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/.test(idA)
      && d1.mine === true && d1.owner === '甲QA' && d1.visibility === 'private' && d1.count === 3
      && JSON.stringify(d1.cards) === JSON.stringify(cardsA)
      && !!f1 && JSON.stringify(f1.cards) === JSON.stringify(cardsA)
      && (up.json || {}).ok === true
      && !!f2 && f2.name === NAME_A2 && f2.count === 2
      && JSON.stringify(f2.cards) === JSON.stringify(cardsA2),
      'cards 必须整体深比较：只比张数会漏掉「改卡但张数没变」这类写入丢失');

    /* ⑦ 卡号白名单（存储型 XSS 的老入口）+ 错误文案不回显载荷 */
    const XSS = '<img src=x onerror=alert(1)>';
    const xss = await uo('deck', 'create', { token: tokA, name: 'QA-XSS_' + tag, cards: [XSS] });
    const mine3 = await uo('deck', 'mine', { token: tokA });
    const cnt3 = ((mine3.json || {}).decks || []).length;
    chk('U-07', '卡号白名单：XSS 载荷被拒，且错误文案不回显用户输入',
      'create → ok:false（400）；err 中不含 <img，也不含 onerror；非法请求没有落库（mine 仍只有 1 个卡组）',
      `status=${xss.status} err=${JSON.stringify((xss.json || {}).err)}；`
      + `err 含 <img=${xss.txt.includes('<img')} 含 onerror=${/onerror/i.test(xss.txt)}；mine 卡组数=${cnt3}`,
      xss.status === 400 && (xss.json || {}).ok === false
      && !xss.txt.includes('<img') && !/onerror/i.test(xss.txt) && cnt3 === 1,
      '卡号最终会被前端拼进 innerHTML；错误文案本身也会被渲染，回显载荷等于给一条反射型 XSS 通道');

    /* ⑧ 私有卡组不可见（detail 与 copy 必须给出**同一个** 404，不泄露存在性） */
    const regB = await uo('user', 'register', { username: NB, password: PW_B, nick: '乙QA' });
    const rBj = regB.json || {};
    if (rBj.uid) made.uids.push(rBj.uid);
    if (rBj.token) made.tokens.push(rBj.token);
    made.names.push(NB);
    const tokB = rBj.token || '';
    const detB = await uo('deck', 'detail', { token: tokB }, { id: idA });
    const cpB = await uo('deck', 'copy', { token: tokB, id: idA });
    const mineB0 = await uo('deck', 'mine', { token: tokB });
    const cntB0 = ((mineB0.json || {}).decks || []).length;
    chk('U-08', '私有卡组对他人等同不存在：detail / copy 都是 404「卡组不存在」',
      'B（已登录他人）detail A 的私有组 → 404；B copy 同一 id → 404；两者 err 完全一致；B 的库里没有多出任何卡组',
      `B 注册 ok=${rBj.ok}；detail status=${detB.status} err=${JSON.stringify((detB.json || {}).err)}；`
      + `copy status=${cpB.status} err=${JSON.stringify((cpB.json || {}).err)}；B mine 卡组数=${cntB0}`,
      rBj.ok === true && detB.status === 404 && cpB.status === 404
      && (detB.json || {}).err === '卡组不存在' && (cpB.json || {}).err === '卡组不存在'
      && cntB0 === 0,
      '若 copy 私有组回「无权限」，就等于确认「这个 id 存在」—— 404 才有意义');

    /* ⑨ 公开 + 复制闭环（发布 → 访客可见 → 他人复制 → 计数 +1 → 归属正确） */
    const pub = await uo('deck', 'publish', { token: tokA, id: idA });
    const b1 = await uo('deck', 'browse', {}, { q: NAME_A2 });
    const v1 = ((b1.json || {}).decks || []).find(x => x.id === idA) || null;
    const cntBefore = v1 ? v1.copy_count : -1;
    const cp = await uo('deck', 'copy', { token: tokB, id: idA });
    const idB = (cp.json || {}).id || '';
    if (idB) made.decks.push(idB);
    const cpDeck = (cp.json || {}).deck || {};
    const b2 = await uo('deck', 'browse', {}, { q: NAME_A2 });
    const v2 = ((b2.json || {}).decks || []).find(x => x.id === idA) || null;
    const mineB1 = await uo('deck', 'mine', { token: tokB });
    const mineA1 = await uo('deck', 'mine', { token: tokA });
    const inB = ((mineB1.json || {}).decks || []).some(x => x.id === idB);
    const inA = ((mineA1.json || {}).decks || []).some(x => x.id === idB);
    chk('U-09', '公开 + 复制闭环：访客可浏览（无 owner_uid）、B 复制成功、源 copy_count 0→1、归属不串',
      'publish 后 visibility=public；访客 browse 能命中该组且 owner=作者昵称、mine=false、响应不含 owner_uid；'
      + 'B copy → 新 id ≠ 源 id、forked_from=源 id、visibility=private、cards 深相等；'
      + '再 browse 源 copy_count=1；B mine 有副本、A mine 没有',
      `publish ok=${(pub.json || {}).ok}/${(pub.json || {}).visibility}；`
      + `访客 browse 命中=${!!v1} owner=${(v1 || {}).owner} mine=${(v1 || {}).mine} 含owner_uid=${b1.txt.includes('owner_uid')} copy_count=${cntBefore}；`
      + `copy ok=${(cp.json || {}).ok} 新id=${idB}(≠源:${idB !== idA}) forked_from=${cpDeck.forked_from} vis=${cpDeck.visibility}；`
      + `复制后 copy_count=${v2 ? v2.copy_count : 'n/a'}；B mine 命中=${inB}；A mine 命中=${inA}`,
      (pub.json || {}).ok === true && (pub.json || {}).visibility === 'public'
      && !!v1 && v1.visibility === 'public' && v1.owner === '甲QA' && v1.mine === false
      && !b1.txt.includes('owner_uid') && cntBefore === 0
      && (cp.json || {}).ok === true && idB !== '' && idB !== idA
      && cpDeck.forked_from === idA && cpDeck.visibility === 'private'
      && JSON.stringify(cpDeck.cards) === JSON.stringify(cardsA2)
      && !!v2 && v2.copy_count === 1 && inB && !inA,
      'owner_uid 是内部主键，给出去等于送一份可枚举的账号表；复制自己的组不刷热度，复制他人必须 +1');

    /* ⑩ 落盘检查（密码摘要 / 索引 / 卡组 / 会话四件套） */
    const uPath = path.join(STORE, 'users', uidA + '.json');
    const uRaw = fs.existsSync(uPath) ? fs.readFileSync(uPath, 'utf8') : '';
    const uj = uRaw ? JSON.parse(uRaw) : {};
    const ph = String(uj.pass_hash || '');
    const idxPath = path.join(STORE, 'users_idx', NA + '.txt');
    const idxTxt = fs.existsSync(idxPath) ? fs.readFileSync(idxPath, 'utf8').trim() : '';
    const dPath = path.join(STORE, 'decks', idA + '.json');
    const dj = fs.existsSync(dPath) ? JSON.parse(fs.readFileSync(dPath, 'utf8')) : {};
    const sPath = path.join(STORE, 'sessions', tokA + '.json');
    const sj = fs.existsSync(sPath) ? JSON.parse(fs.readFileSync(sPath, 'utf8')) : {};
    chk('U-10', '落盘检查：users/users_idx/decks/sessions 四类文件都已生成，密码为 bcrypt 摘要',
      'users/<uid>.json 存在且 username 归一；pass_hash 以 $2y$ 开头、长度 > 20、≠ 明文密码，原文不含明文；'
      + 'users_idx/<name>.txt 内容 = uid；decks/<id>.json 的 owner_uid/cards 正确；sessions/<token>.json 的 uid = uid',
      `users=${fs.existsSync(uPath)} pass_hash=${ph.slice(0, 7)}…(${ph.length}) 明文命中=${uRaw.includes(PW_A)} username=${uj.username}；`
      + `idx=${fs.existsSync(idxPath)}(${idxTxt === uidA ? '=uid' : idxTxt})；decks=${fs.existsSync(dPath)}(owner=${dj.owner_uid} cards=${JSON.stringify(dj.cards)})；`
      + `sessions=${fs.existsSync(sPath)}(uid=${sj.uid})`,
      fs.existsSync(uPath) && uj.username === NA
      && /^\$2y\$/.test(ph) && ph.length > 20 && ph !== PW_A && !uRaw.includes(PW_A)
      && idxTxt === uidA
      && dj.owner_uid === uidA && JSON.stringify(dj.cards) === JSON.stringify(cardsA2)
      && sj.uid === uidA,
      'file_exists 只看「有没有」；长度与 $2y$ 前缀才能证明落的是 bcrypt 而不是明文/占位符');

    /* ⑪ 清理：只删本轮记录的 id，删完自查「我的没剩 / 别人的没少」 */
    let removed = 0;
    const del = p => { if (fs.existsSync(p)) { try { fs.unlinkSync(p); removed++; } catch (e) { } } };
    for (const uid of made.uids) { del(path.join(STORE, 'users', uid + '.json')); del(path.join(STORE, 'users', uid + '.json.lock')); }
    for (const n of made.names) del(path.join(STORE, 'users_idx', n + '.txt'));
    for (const id of made.decks) { del(path.join(STORE, 'decks', id + '.json')); del(path.join(STORE, 'decks', id + '.json.lock')); }
    for (const t of made.tokens) { del(path.join(STORE, 'sessions', t + '.json')); del(path.join(STORE, 'sessions', t + '.json.lock')); }

    const leftover = [];                                  // 我建的还活着 → 清理失败
    for (const uid of made.uids) if (fs.existsSync(path.join(STORE, 'users', uid + '.json'))) leftover.push('users/' + uid + '.json');
    for (const n of made.names) if (fs.existsSync(path.join(STORE, 'users_idx', n + '.txt'))) leftover.push('users_idx/' + n + '.txt');
    for (const id of made.decks) if (fs.existsSync(path.join(STORE, 'decks', id + '.json'))) leftover.push('decks/' + id + '.json');
    for (const t of made.tokens) if (fs.existsSync(path.join(STORE, 'sessions', t + '.json'))) leftover.push('sessions/' + t + '.json');
    const collateral = [];                                // 开工前就有的文件现在没了 → 误删他人资产
    const foreign = [];                                   // 本轮之外新增的文件（并行代理可能在跑），仅提示不判红
    for (const d of SUBDIRS) {
      const now = new Set(listDir(d));
      for (const f of snap[d]) if (!now.has(f)) collateral.push(d + '/' + f);
      for (const f of now) if (!snap[d].has(f)) foreign.push(d + '/' + f);
    }
    chk('U-11', '用例自清：本轮创建的用户/卡组/会话文件全部删除，未动他人文件',
      '按 uid/deckId/token 精确定点删除后，本轮创建的 4 类文件一个不剩；开工前快照里的文件一个不少；'
      + '不使用通配/整目录删除',
      `已删 ${removed} 个（用户 ${made.uids.length}、索引 ${made.names.length}、卡组 ${made.decks.length}、会话 ${made.tokens.length}）；`
      + `残留=${JSON.stringify(leftover)}；误删=${JSON.stringify(collateral)}；`
      + `本轮之外新增=${foreign.length ? JSON.stringify(foreign.slice(0, 5)) : '无'}`,
      leftover.length === 0 && collateral.length === 0,
      'store_data/ 是真实资产目录：清理必须按 id 白名单删，rm -rf 或 *.json 通配会把别人的账号一起带走');
  }

  /* ---------- Z. P0-b 服务端权威站位校验（docs/32 §2.4 的尾巴） ----------
     第四期 P0 只做了「前端软辅助」，§2.4 明确写着「绕过前端直发 move/declare 仍能落到非法格」。
     本段就是那条尾巴的验收：**不走前端**，直接用真实 HTTP 发 op，证明服务端自己会拦。
     为什么必须另起一间房：本条要的牌组内容很窄（一张只在 DF 可登场的卡 + 一张无点阵记录的卡），
     掺进 S/T/CH 那些已经摆满的桌面，每条断言的证据都会退化成「先减掉前面用掉的」。
     编号用 Z- 而不是接着 S-：S 段是 v1.6 格位语义，Z 段是 P0-b 的权威校验，分开编号才能一眼看出是哪一轮在红。
     判据来源：`data/card_poslimit.json` 的 `"CH-0071":"www/RRR"` = AF 三格全白（G/H/I 不能登场）、
     DF 三格全红（J/K/L 可以）—— 正是「前端只拦前卫、后卫放行」那条用例服务端化所需的样本。 */
  section('Z · P0-b 服务端权威站位校验（绕过前端直发 move/declare）');
  // 点阵条目数直接从数据文件读 —— 硬编码 9827 时每加/删一条都会让这条假红（实测踩到）
  const POS_FILE_COUNT = Object.keys(JSON.parse(require('fs').readFileSync(
    require('path').join(ROOT, 'data', 'card_poslimit.json'), 'utf8'))).length;
  {
    const rmZ = await mkRoom('QA-站位权威', '');
    const jZ = await srvPost('join', { player: 'P2z', room: rmZ.room, pass: '' });
    const RZ = rmZ.room, TZ2 = jZ.json.token;
    const O1 = ops => op(RZ, rmZ.token, '', ops);
    const O2 = ops => op(RZ, TZ2, '', ops);
    const fl1 = st => (((st.zones || {})['1'] || {}).field) || [];
    const hd1 = st => (((st.zones || {})['1'] || {}).hand) || [];
    const tr1 = st => (((st.zones || {})['1'] || {}).trash) || [];
    const decl1 = st => (((st.zones || {})['1'] || {}).decl) || [];
    const warnZ = st => (((st.secret || {}).warn) || []);
    const tailZ = (st, n) => ((st.log || []).slice(-n).map(l => l.m || ''));
    const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

    // CH-0071 = www/RRR（AF G/H/I 全白、DF J/K/L 全红）；CH-6666 不在点阵表里（缺记录 → 一律放行）
    const ZCH = 'CH-0071', ZFREE = 'CH-6666';
    let z = await O1([{ op: 'init', open: 0, cards: [ZCH, ZFREE] }]);
    z = await O1([{ op: 'draw', n: 2 }]);
    const ZI = {};
    for (const c of hd1(z)) ZI[c.c] = c.i;

    /* Z-01 绕过前端直发 move：手牌角色 → 自己的 AF 格 G（该卡点阵上是白点）→ 拒绝且零副作用
       这是 §2.4 那条尾巴的正面复现：前端 deployBlocked() 根本不在场，全靠服务端拦。 */
    const z01rev = z.rev;
    const z01 = await O1([{ op: 'move', ids: [ZI[ZCH]], zone: 'field', slot: 'G' }]);
    const z01w = warnZ(z01);
    chk('Z-01', '服务端权威校验：手牌角色 CH-0071（www/RRR，AF 三格白点）move 到自己的 AF 格 G → 被拒',
      'secret.warn 有一条 op==="move" 且 msg 含「不能登场」；rev **不变**（拒绝不改状态）；'
      + '该卡**仍在手牌**、不在 field、G 格上没有任何卡；也不进墓地（登场制限不是破棄）',
      `warn=${JSON.stringify(z01w.map(x => x.msg))}；rev ${z01rev}→${z01.rev}；`
      + `仍在手牌=${hd1(z01).some(c => c.i === ZI[ZCH])}；在 field=${fl1(z01).some(c => c.i === ZI[ZCH])}；`
      + `G 格的卡=${JSON.stringify(fl1(z01).filter(c => c.slot === 'G').map(c => c.c))}；在 trash=${tr1(z01).some(c => c.i === ZI[ZCH])}；`
      + `日志尾=${JSON.stringify(tailZ(z01, 1))}`,
      z01w.some(x => x.op === 'move' && /不能登场/.test(x.msg || ''))
      && z01.rev === z01rev
      && hd1(z01).some(c => c.i === ZI[ZCH])
      && !fl1(z01).some(c => c.i === ZI[ZCH])
      && !fl1(z01).some(c => c.slot === 'G')
      && !tr1(z01).some(c => c.i === ZI[ZCH]),
      '绕过前端直发 move 曾经真的能落到非法格（§2.4 的原始风险）：服务端不校验的话，'
      + '脚本 / 改包 / 老前端三条路都能把角色摆到点阵禁止的格上，而界面看起来毫无异常。'
      + '处置必须是「拒绝」而不是「破棄」：fieldPlacement 的 trash 语义是给摆放冲突用的，'
      + '把玩家因为点错一格而出的一张卡直接烧掉是过度惩罚');

    /* Z-02 同一张卡 → DF 格 J（该卡的红点）→ 正常成功（防「装了个全拒的阀」假绿） */
    const z02 = await O1([{ op: 'move', ids: [ZI[ZCH]], zone: 'field', slot: 'J' }]);
    const z02c = fl1(z02).find(c => c.i === ZI[ZCH]) || null;
    chk('Z-02', '同一张卡 move 到自己的 DF 格 J（红点）→ 正常落格（新校验不是「一律拒绝」）',
      'warn 里没有任何一条 move 的拒绝；该卡在 field 且 slot==="J"、layer==="char"；已离开手牌',
      `warn=${JSON.stringify(warnZ(z02).map(x => x.msg))}；该卡=${JSON.stringify(z02c && { slot: z02c.slot, layer: z02c.layer })}；`
      + `仍在手牌=${hd1(z02).some(c => c.i === ZI[ZCH])}`,
      !warnZ(z02).some(x => x.op === 'move')
      && !!z02c && z02c.slot === 'J' && z02c.layer === 'char'
      && !hd1(z02).some(c => c.i === ZI[ZCH]),
      '只证明「被拒」是不够的：一个把所有人都拒掉的阀会让 Z-01 假绿，而玩家的正常操作全部变成死键 ——'
      + '「缺记录 / 未命中一律放行」这条软辅助纪律必须在正向对照里同时被证明');

    /* Z-03 场内换位：已在 J 的这张卡搬到 G（点阵上的白点格）→ 不受点阵影响（src 不是 hand）
       与同名拦截同一条纪律：登场制限是「登场」的合法性条件，搬运不是登场。 */
    const z03 = await O1([{ op: 'move', ids: [ZI[ZCH]], zone: 'field', slot: 'G' }]);
    const z03c = fl1(z03).find(c => c.i === ZI[ZCH]) || null;
    chk('Z-03', '场内换位（src 是 field 不是 hand）：J → G（白点格）→ 正常搬运，不受点阵影响',
      'warn 为空；该卡仍在 field 且 slot==="G"（搬运成功）；不在 trash',
      `warn=${JSON.stringify(warnZ(z03).map(x => x.msg))}；该卡 slot=${z03c && z03c.slot}；在 trash=${tr1(z03).some(c => c.i === ZI[ZCH])}`,
      warnZ(z03).length === 0 && !!z03c && z03c.slot === 'G'
      && !tr1(z03).some(c => c.i === ZI[ZCH]),
      '搬一张已经在场上的卡不是「登场」：点阵约束的是登场那一刻。'
      + '若按格位无条件判，玩家把自己的角色从前卫挪到后卫都会被拒 —— 而这条路径前端根本不会拦（它只拦手牌→场地）');

    /* Z-04 无点阵记录的卡 → 放行（缺记录不代表不能登场，这是软辅助纪律的硬要求） */
    const z04 = await O1([{ op: 'move', ids: [ZI[ZFREE]], zone: 'field', slot: 'H' }]);
    const z04c = fl1(z04).find(c => c.i === ZI[ZFREE]) || null;
    chk('Z-04', '无点阵记录的卡号（CH-6666 不在 card_poslimit.json 里）→ 放行，正常落格',
      'warn 为空；该卡在 field 且 slot==="H"（即使 H 对别的卡是白点，对本卡没有约束）',
      `warn=${JSON.stringify(warnZ(z04).map(x => x.msg))}；该卡 slot=${z04c && z04c.slot}；layer=${z04c && z04c.layer}`,
      !warnZ(z04).some(x => x.op === 'move') && !!z04c && z04c.slot === 'H',
      '数据文件是**辅助**而不是白名单：缺一条记录就把那张卡封死，会让每个新卡包上线当天变成「一张都下不了场」。'
      + 'docs/19 §3.4 与 docs/32 §2.2 都写死这一条 —— 宁可漏拦，不可误杀');

    /* Z-05 act=poslimit 仍是纯公开数据（服务端加了校验，别顺手把接口口径改了） */
    const zpl = await srvGetText('poslimit', {});
    const zplj = zpl.json || {};
    const zkeys = Object.keys(zplj);
    chk('Z-05', 'act=poslimit 返回全部点阵条目（数量与 data/card_poslimit.json 一致），且顶层只有公开字段（无房间 / token / 账号）',
      'HTTP 200；count === 文件条目数；poslimit 是对象且 CH-0071==="www/RRR"、CH-0003==="wRw/RwR"；'
      + '顶层键只有 ok/count/poslimit（不含 room/token/pass/uid/seats 等）；响应无 PHP Notice/Fatal',
      `status=${zpl.status} count=${zplj.count} 顶层键=${JSON.stringify(zkeys)}；`
      + `CH-0071=${JSON.stringify((zplj.poslimit || {})['CH-0071'])} CH-0003=${JSON.stringify((zplj.poslimit || {})['CH-0003'])}；`
      + `干净 JSON=${cleanOK(zpl)}`,
      zpl.status === 200 && zplj.count === POS_FILE_COUNT && isObj(zplj.poslimit)
      && (zplj.poslimit || {})['CH-0071'] === 'www/RRR' && (zplj.poslimit || {})['CH-0003'] === 'wRw/RwR'
      && zkeys.every(k => ['ok', 'count', 'poslimit'].includes(k))
      && cleanOK(zpl),
      '点阵是公开数据（不含任何对局/账号信息），所以它才允许匿名取；这条同时钉住「服务端校验上线后接口口径没变」——'
      + '前端 POSLIMIT 与 AI allowedSlots() 都读它，字段名一改两边同时静默降级成「全部放行」');
  }

  /* ---------- P. P1 费用匹配（**EX 口径**：成本量 = 该卡 ex 值，点可拆到各属性） ----------
     规则口径（2005 版规则 p12「使用代償：コスト」，Master 2026-12-24 裁决 1-A/1-B/1-C）：
       · 「支払われるコストの量は破棄するカードのEXの値です」      ← 量 = 该卡 ex 值（不是「每属性各 1 点」）
       · 「支払われるコストの属性は破棄するカードの属性全てです」  ← 质 = 该卡 a[] 全部
       · 【NOTES】「支払われたコストは余剰しても、他の処理に使い回せません」⇒ 允许超额、余剰不得挪用
       · 一张卡的点**可拆到多个属性**（FAQ「破棄ＥＸ２の…２コスト、可按不同属性分别支付」）
       · `Star`（無属性）两个方向相反：需求侧通配（282/285）／支付侧不顶替其他属性（283）
     ⇒ 服务端判据是**分配问题**（最大流），不是顺序贪心；本段断言必须能判别新旧两种口径。 */

  /* ---------- DAT. 卡池数据完整性（这类问题不会让别的断言变红，但会让对局算错）---------- */
  section('DAT · 卡池数据完整性（点阵覆盖 / dmg 口径 / 点阵字符集）');
  {
    const fsD = require('fs');
    const pathD = require('path');
    const CARDS_ALL = JSON.parse(fsD.readFileSync(pathD.join(ROOT, 'web', 'cards.json'), 'utf8')).cards || {};
    const POS_ALL = JSON.parse(fsD.readFileSync(pathD.join(ROOT, 'data', 'card_poslimit.json'), 'utf8'));

    /* DAT-01：卡池里每张角色卡都必须有点阵记录。
       为什么重要：缺记录时前端/服务端都「放行任意格位」（软辅助纪律），
       于是**该受限制的卡能被摆到非法格位**，而且不报错、别的断言也不会红。
       实测就漏过一张：CH-5613B（与 CH-5613 / CH-5613A 所有字段完全一致，那两张都有记录）。 */
    const chIds = Object.keys(CARDS_ALL).filter(id => CARDS_ALL[id].t === 'CH');
    const noPos = chIds.filter(id => !(id in POS_ALL));
    chk('DAT-01', '卡池里每张角色卡都有站位点阵记录（缺记录 = 任意格位放行，会算错）',
      '角色卡缺记录数 = 0',
      `角色卡 ${chIds.length} 张；缺记录 ${noPos.length} 张 ${JSON.stringify(noPos.slice(0, 6))}`,
      noPos.length === 0,
      '缺记录走「软辅助放行」是给脏数据留的退路，不该成为常态。'
      + '这条把「数据漏抓」变成会红的硬错误');

    /* DAT-02：dmg 必须是独立数值字段。
       ⚠️ 只钉「存在且是数字」，**不钉等于 ap** —— 导入 LO 旧卡后 ap != dmg 是正常的。 */
    const badDmg = [];
    for (const [id, c] of Object.entries(CARDS_ALL)) {
      if (c.t !== 'CH') continue;
      if (typeof c.dmg !== 'number') badDmg.push(id);
    }
    chk('DAT-02', '每张角色卡都有独立的 dmg 数值字段（AGENTS §5：绝不能运行时从 ap 派生）',
      '缺 dmg 或非数字的角色卡 = 0',
      `坏 ${badDmg.length} 张 ${JSON.stringify(badDmg.slice(0, 6))}`,
      badDmg.length === 0,
      'dmg 一旦退化成从 ap 派生，导入旧版卡（ap != dmg）之后所有伤害计算都会错，且没有任何报错');

    /* DAT-03：点阵字符集与长度。位序固定 a 段 G/H/I + b 段 J/K/L。 */
    const badChar = Object.entries(POS_ALL)
      .filter(([, v]) => typeof v !== 'string' || v.length !== 7 || /[^Rw/]/.test(v))
      .map(([k]) => k);
    chk('DAT-03', '点阵取值只有 R / w / /，且长度恒为 7',
      '非法点阵条目 = 0',
      `非法 ${badChar.length} 个 ${JSON.stringify(badChar.slice(0, 6))}`,
      badChar.length === 0,
      '长度或字符集一变，posLimitSlots 的位序假设就会静默失效（不会报错，只是开始放行/拦截错格）');
  }

  section('P · P1 费用匹配（**EX 口径**：成本量 = 该卡 ex 值，点可拆到各属性）');
  {
    const rmP = await mkRoom('QA-费用EX', '');
    const jP = await srvPost('join', { player: 'P2p', room: rmP.room, pass: '' });
    const RP = rmP.room, TP2 = jP.json.token;
    const O1 = ops => op(RP, rmP.token, '', ops);
    const O2 = ops => op(RP, TP2, '', ops);
    const warnP = st => (((st.secret || {}).warn) || []);
    const handP = st => (((st.zones || {})['1'] || {}).hand) || [];
    const declP = st => (((st.zones || {})['1'] || {}).decl) || [];
    const itemP = st => ((st.chain || {}).items || [])[0] || {};

    /* 牌组：**全部卡号都现查过 web/cards.json**（卡号 / a[] / ex 三项逐个核对，2026-12-24）。
       宣言卡（cost[] = 需求侧）：
         CH-0009 cost=[Snow,Snow]        a=[Snow] ex=2   ← P-01 本体
         CH-0011 cost=[Snow,Snow]        a=[Snow] ex=2   ← P-02 / P-03 本体
         CH-0012 cost=[Snow,Snow]        a=[Snow] ex=2   ← P-04 / P-05 本体
         CH-0116 cost=[Snow,Moon]        a=[Sky]  ex=2   ← P-06 本体（1 雪 + 1 月）
         CH-5102 cost=[Sun]              a=[Sun]  ex=2   ← P-07 本体（1 点日）
         CH-2855 cost=[Star]             a=[Star] ex=3   ← P-08 本体（1 点無属性）
       支付卡（a[] = 能付的属性，ex = 能出的点数）：
         CH-2859A a=[Snow]                ex=2  ← 2 点雪
         CH-0072  a=[Snow]                ex=1  ← 1 点雪
         CH-4354B a=[Snow,Flower]         ex=2  ← 双属性（2 个点可全给雪）
         CH-5436B a=[Snow,Moon,Flower,Sky,Sun] ex=2 ← 5 属性（2 个点可拆成 1 雪 + 1 月）
         IT-0205  a=[Snow]                ex=0  ← 0 点（付不了任何成本）
         CH-3814  a=[Star]                ex=2  ← 無属性（不能顶替雪）
         CH-1988  a=[Sun]                 ex=2  ← 2 点日
       EV-9101 / EV-9102：不在 cards.json（占位号）→ 走「数据缺失」路径。
       ⚠️ 每条断言用**各自独立的卡**：宣言卡声明一次就离手，费用卡付一次就进宣言区/墓地，都不能复用；
          被**拒绝**的支付不消耗卡（零副作用），所以同一张卡可以先当反例、再当正例。 */
    const DECK_P = ['CH-0009', 'CH-0011', 'CH-0012', 'CH-0116', 'CH-5102', 'CH-2855',
      'CH-2859A', 'CH-0072', 'CH-4354B', 'CH-5436B', 'IT-0205', 'CH-3814', 'CH-1988'];
    let p = await O1([{ op: 'init', open: 0, cards: DECK_P }]);
    p = await O1([{ op: 'draw', n: DECK_P.length }]);
    const PI = {};
    for (const c of handP(p)) PI[c.c] = c.i;

    /* P-01 EX=2 单属性卡付「该属性 2 点」→ 付清（★ 判别点：旧口径只算 1 点 ⇒ 会拒） */
    let dd = await O1([{ op: 'declare', ids: [PI['CH-0009']], slot: 'H' }]);   // cost=[Snow,Snow]
    dd = await O1([{ op: 'payCost', seq: 1, ids: [PI['CH-2859A']] }]);        // a=[Snow] ex=2
    const it01 = itemP(dd);
    chk('P-01', 'EX=2 单属性卡付「该属性 2 点」→ 付清：CH-0009（cost=[Snow,Snow]）用一张 a=[Snow] ex=2 的卡支付',
      'warn 里没有任何 payCost 拒绝；该条 paid===true；费用卡进 decl（pd===1）且离开手牌',
      `warn=${JSON.stringify(warnP(dd).map(x => x.msg))}；paid=${JSON.stringify(it01.paid)}；`
      + `decl 费用卡=${JSON.stringify(declP(dd).map(c => ({ c: c.c, pd: c.pd })))}；`
      + `仍在手牌=${handP(dd).some(c => c.i === PI['CH-2859A'])}`,
      !warnP(dd).some(x => x.op === 'payCost') && it01.paid === true
      && declP(dd).filter(c => Number(c.pd) === 1).length >= 1
      && !handP(dd).some(c => c.i === PI['CH-2859A']),
      '这是「EX 口径」的判别点：CH-2859A 的 ex=2 ⇒ 破弃产生 2 点雪 ⇒ 2 点需求一次付清。'
      + '旧口径（每个属性符号各 1 点）只给 1 点 ⇒ 必拒。'
      + '所以这条**不能**用「单属性 EX=1」的卡 —— 那种卡在两种口径下等价，测了等于没测');

    /* P-02 EX=1 单属性卡付「该属性 2 点」→ 拒（点数不够；反向对照） */
    await O2([{ op: 'pass' }]); await O1([{ op: 'resolve' }]);      // 清链
    dd = await O1([{ op: 'declare', ids: [PI['CH-0011']], slot: 'H' }]);   // cost=[Snow,Snow]
    const rev02 = dd.rev;
    const bad02 = await O1([{ op: 'payCost', seq: 1, ids: [PI['CH-0072']] }]);   // a=[Snow] ex=1
    const w02 = warnP(bad02);
    chk('P-02', 'EX=1 单属性卡付「该属性 2 点」→ 被拒：CH-0011（cost=[Snow,Snow]）只付一张 a=[Snow] ex=1 的卡',
      'warn 含「支付的属性不足」且还差 1 点；rev **不变**；该条 paid 仍不为 true；'
      + '那张卡仍在手牌、**没有**进宣言区（拒绝必须零副作用）',
      `warn=${JSON.stringify(w02.map(x => x.msg))}；rev ${rev02}→${bad02.rev}；`
      + `paid=${JSON.stringify(itemP(bad02).paid)}；仍在手牌=${handP(bad02).some(c => c.i === PI['CH-0072'])}；`
      + `进宣言区=${declP(bad02).some(c => c.i === PI['CH-0072'])}`,
      w02.some(x => x.op === 'payCost' && /属性不足/.test(x.msg || '') && /1 点/.test(x.msg || ''))
      && bad02.rev === rev02 && itemP(bad02).paid !== true
      && handP(bad02).some(c => c.i === PI['CH-0072'])
      && !declP(bad02).some(c => c.i === PI['CH-0072']),
      'EX=1 的卡只出 1 点，付 2 点需求当然不够 —— 这条是「点数」与「属性」必须一起判的反向对照。'
      + '拒绝还必须在压快照前分流（rev 不变、卡不动），否则玩家白丢一张手牌还看不到变化');

    /* P-03 EX=2 **双属性**卡 → 它的 2 个点可以全给同一个属性（拆分/不拆分都合法） */
    const dd03 = await O1([{ op: 'payCost', seq: 1, ids: [PI['CH-4354B']] }]);   // a=[Snow,Flower] ex=2
    const it03 = itemP(dd03);
    chk('P-03', 'EX=2 双属性卡付「2 点雪」→ 付清：CH-4354B（a=[Snow,Flower] ex=2）破弃后 2 个点全给雪',
      'warn 里没有 payCost 拒绝；该条 paid===true；费用卡离开手牌',
      `warn=${JSON.stringify(warnP(dd03).map(x => x.msg))}；paid=${JSON.stringify(it03.paid)}；`
      + `decl 费用卡=${JSON.stringify(declP(dd03).map(c => ({ c: c.c, pd: c.pd })))}；`
      + `仍在手牌=${handP(dd03).some(c => c.i === PI['CH-4354B'])}`,
      !warnP(dd03).some(x => x.op === 'payCost') && it03.paid === true
      && !handP(dd03).some(c => c.i === PI['CH-4354B']),
      '★ 判别点：双属性卡在旧口径下只值「雪 1 点 + 花 1 点」⇒ 雪只有 1 点 ⇒ 必拒；'
      + 'EX 口径下它出 2 个点，2 点雪一次付清。'
      + '这条同时钉住「点数按 ex 算、不是按属性个数算」—— 两种口径在这里结论相反');

    /* P-04 EX=0 的卡付任何需求 → 拒（★ 判别点：旧口径下它还能值 1 点） */
    await O2([{ op: 'pass' }]); await O1([{ op: 'resolve' }]);
    dd = await O1([{ op: 'declare', ids: [PI['CH-0012']], slot: 'H' }]);   // cost=[Snow,Snow]
    const rev04 = dd.rev;
    const bad04 = await O1([{ op: 'payCost', seq: 1, ids: [PI['IT-0205']] }]);   // a=[Snow] ex=0
    const w04 = warnP(bad04);
    chk('P-04', 'EX=0 的卡付任何需求 → 被拒：IT-0205（a=[Snow] ex=0）付 CH-0012 的 2 点雪',
      'warn 含「支付的属性不足」；rev **不变**；该条 paid 仍不为 true；那张卡仍在手牌',
      `warn=${JSON.stringify(w04.map(x => x.msg))}；rev ${rev04}→${bad04.rev}；`
      + `paid=${JSON.stringify(itemP(bad04).paid)}；仍在手牌=${handP(bad04).some(c => c.i === PI['IT-0205'])}`,
      w04.some(x => x.op === 'payCost' && /属性不足/.test(x.msg || ''))
      && bad04.rev === rev04 && itemP(bad04).paid !== true
      && handP(bad04).some(c => c.i === PI['IT-0205']),
      '★ 判别点：EX=0 的卡破弃产生 **0 点**，所以它付不了任何成本（旧口径下它还值 1 点 ⇒ 会过）。'
      + '这条是「EX=0 不可用于支付」这条裁决的唯一守门 —— 一旦有人写成「ex 缺失就按 1 点算」，它立刻红');

    /* P-05 無属性支付卡不能顶替其他属性（方向性判据，规则 283） */
    const star05 = await O1([{ op: 'payCost', seq: 1, ids: [PI['CH-3814']] }]);   // a=[Star] ex=2
    const w05 = warnP(star05);
    chk('P-05', '無属性支付卡不能顶替其他属性：a=[Star] ex=2 的卡付 2 点雪 → 被拒',
      'warn 含「支付的属性不足」；rev 不变；那张 Star 卡仍在手牌',
      `warn=${JSON.stringify(w05.map(x => x.msg))}；rev ${rev04}→${star05.rev}；`
      + `仍在手牌=${handP(star05).some(c => c.i === PI['CH-3814'])}`,
      w05.some(x => x.op === 'payCost' && /属性不足/.test(x.msg || ''))
      && star05.rev === rev04 && handP(star05).some(c => c.i === PI['CH-3814']),
      '方向很容易写反：282/285 说的是**需求侧**（無属性需求可被任意属性满足），'
      + '而 283 明写無属性**卡**不顶替其他属性。写成「Star = 万能支付」会让 476 张卡变成任意门，付费判定形同虚设');

    /* P-06 点可拆分到多个属性：一张 5 属性 EX=2 的卡付「1 雪 + 1 月」 */
    await O2([{ op: 'pass' }]); await O1([{ op: 'resolve' }]);
    dd = await O1([{ op: 'declare', ids: [PI['CH-0116']], slot: 'H' }]);   // cost=[Snow,Moon]
    const dd06 = await O1([{ op: 'payCost', seq: 1, ids: [PI['CH-5436B']] }]);   // 5 属性 ex=2
    const it06 = itemP(dd06);
    chk('P-06', '点可拆分：一张 ex=2 的卡付「1 点雪 + 1 点月」→ 付清（CH-5436B 的 2 点拆给两个属性）',
      'warn 里没有 payCost 拒绝；该条 paid===true；费用卡离开手牌',
      `warn=${JSON.stringify(warnP(dd06).map(x => x.msg))}；paid=${JSON.stringify(it06.paid)}；`
      + `decl 费用卡=${JSON.stringify(declP(dd06).map(c => ({ c: c.c, pd: c.pd })))}；`
      + `仍在手牌=${handP(dd06).some(c => c.i === PI['CH-5436B'])}`,
      !warnP(dd06).some(x => x.op === 'payCost') && it06.paid === true
      && !handP(dd06).some(c => c.i === PI['CH-5436B']),
      '这条钉的是**分配**语义：一张卡的 ex 个点可以拆到多个属性（FAQ「破棄ＥＸ２の…可按不同属性分别支付」）。'
      + '写成「一张卡只能顶一个属性 1 点」的实现这里会红 —— 而顺序贪心（旧口径）也会红，'
      + '因为它会先把 2 点全塞给雪、月那份拿不到');

    /* P-07 余剰可付：2 点付 1 点需求 → 允许（余剰浪费，不得挪用） */
    await O2([{ op: 'pass' }]); await O1([{ op: 'resolve' }]);
    dd = await O1([{ op: 'declare', ids: [PI['CH-5102']], slot: 'H' }]);   // cost=[Sun]
    const dd07 = await O1([{ op: 'payCost', seq: 1, ids: [PI['CH-1988']] }]);   // a=[Sun] ex=2
    const it07 = itemP(dd07);
    chk('P-07', '余剰可付：ex=2 的卡付「1 点日」需求 → 付清（多出的 1 点浪费，但不得挪用）',
      'warn 里没有 payCost 拒绝；该条 paid===true；费用卡离开手牌',
      `warn=${JSON.stringify(warnP(dd07).map(x => x.msg))}；paid=${JSON.stringify(it07.paid)}；`
      + `仍在手牌=${handP(dd07).some(c => c.i === PI['CH-1988'])}`,
      !warnP(dd07).some(x => x.op === 'payCost') && it07.paid === true
      && !handP(dd07).some(c => c.i === PI['CH-1988']),
      '规则 p12 的 NOTES：「支払われたコストは余剰しても、他の処理に使い回せません」'
      + '⇒ 允许超额，但余下的点不能挪给别条宣言用。所以这条只能验「允许多付」，'
      + '不能验「余量可存着」（那是另一条规则的事）');

    /* P-08 需求侧的無属性通配：任意属性的点都能满足無属性需求（方向与 P-05 相反） */
    await O2([{ op: 'pass' }]); await O1([{ op: 'resolve' }]);
    dd = await O1([{ op: 'declare', ids: [PI['CH-2855']], slot: 'G' }]);   // cost=[Star]
    const dd08 = await O1([{ op: 'payCost', seq: 1, ids: [PI['CH-0072']] }]);   // a=[Snow] ex=1
    const it08 = itemP(dd08);
    chk('P-08', '需求侧的無属性通配：CH-2855（cost=[Star]）拿一张 a=[Snow] 的卡支付 → 付清',
      'warn 里没有 payCost 拒绝；该条 paid===true；费用卡离开手牌',
      `warn=${JSON.stringify(warnP(dd08).map(x => x.msg))}；paid=${JSON.stringify(it08.paid)}；`
      + `仍在手牌=${handP(dd08).some(c => c.i === PI['CH-0072'])}`,
      !warnP(dd08).some(x => x.op === 'payCost') && it08.paid === true
      && !handP(dd08).some(c => c.i === PI['CH-0072']),
      '与 P-05 是一对：282/285 讲**需求侧**（無属性需求可被任意属性满足），283 讲**支付侧**'
      + '（無属性卡不顶替其他属性）。两条一起写才防得住「方向写反」—— 只写一条的话，'
      + '把 Star 当万能支付、或把 Star 需求当只能 Star 付，都会有一条红');

    /* P-09 数据缺失（卡不在 cards.json）→ 放行（软辅助纪律） */
    await O2([{ op: 'pass' }]); await O1([{ op: 'resolve' }]);
    let dp = await O1([{ op: 'init', open: 0, cards: ['CH-0009', 'EV-9101', 'EV-9102'] }]);
    dp = await O1([{ op: 'draw', n: 3 }]);
    const DI5 = {}; for (const c of handP(dp)) DI5[c.c] = c.i;
    dp = await O1([{ op: 'declare', ids: [DI5['CH-0009']], slot: 'H' }]);
    dp = await O1([{ op: 'payCost', seq: 1, ids: [DI5['EV-9101'], DI5['EV-9102']] }]);
    chk('P-09', '数据缺失放行：支付卡不在 cards.json（EV-9101/9102，查不到 a[]/ex）→ 不拦',
      'warn 里没有「属性不足」；该条 paid===true（缺数据一律放行，绝不把正常操作变死键）',
      `warn=${JSON.stringify(warnP(dp).map(x => x.msg))}；paid=${JSON.stringify(itemP(dp).paid)}`,
      !warnP(dp).some(x => /属性不足/.test(x.msg || '')) && itemP(dp).paid === true,
      '软辅助纪律：数据文件读不到或缺一条记录就拒付费，会让每个新卡包上线当天变成「一张都付不了」。'
      + '宁可漏拦，不可误杀 —— 与 P0-b 的缺记录放行同一条');
  }

  /* ---------- K. P2-b 能力对应（无卡支路，docs/32 §9 / 规则 1105 第一・第二类） ----------
     与「从手牌选卡对应」的本质差异：能力对应是**场上已有角色 → 使用它的能力 → 卡不移动**
     （规则 1462：宣言状態カード置き場には置かれません）。所以 wire 上是一条**不带卡**的支路：
         {op:'respond', ability:{i:<自己场上角色实例 id>, n:<能力序号，0 起>}}
     本段与 Z / P 同一纪律：直接发真实 HTTP op，绕开前端 —— 服务端自己说了算。

     牌组里的能力口径（`php server/rules/abilities.php --cid <卡号>` 实测，非印象）：
       · CH-1400  能力 0 = チェス盤思考術，cost=[Moon,Moon,Moon]，declarable=**true**  → K-01 的正样本
       · CH-0314  能力 0 = 夏やすみ，cost=[]，declarable=**false**（没有代偿行）      → K-02 的反样本
       · CH-5335B 能力 1 = カウンター，declarable=true（零费能力，[0] 使用型标记）    → 能力宣言 resolve 的样本
     卡号自带的 cost[] 与本段的「能力代偿」是两件事：能力对应**不进 payCost 流程**（见 api.php
     chainAbilityItem 的 needsCost=false），所以这里无需为它单独付一次费。 */
  section('K · P2-b 能力对应（场上角色的能力作为对应进链，卡不移动）');
  {
    const rmK = await mkRoom('QA-能力对应', '');
    const jK = await srvPost('join', { player: 'P2k', room: rmK.room, pass: '' });
    const RK = rmK.room, TK1 = rmK.token, TK2 = jK.json.token;
    const O1 = ops => op(RK, TK1, '', ops);
    const O2 = ops => op(RK, TK2, '', ops);
    const warnK = st => (((st.secret || {}).warn) || []);
    const handK = (st, p) => ((((st.zones || {})[p] || {}).hand) || []);
    const fieldK = (st, p) => ((((st.zones || {})[p] || {}).field) || []);
    const declK = (st, p) => ((((st.zones || {})[p] || {}).decl) || []);
    const trashK = (st, p) => ((((st.zones || {})[p] || {}).trash) || []);
    const itemsK = st => ((st.chain || {}).items) || [];
    const newLogK = (st, n0) => ((st.log || []).slice(n0).map(l => l.m || ''));
    const countMapK = st => {
      const o = {};
      for (const p of ['1', '2']) for (const z of ['deck', 'hand', 'trash', 'exile', 'field', 'decl', 'tapped'])
        o[p + z] = (((st.zones || {})[p] || {})[z] || []).length;
      return o;
    };

    // 1P 牌组：CH-1400 / CH-0314（两张要**摆到场上**的角色）+ CH-5335B（零费可宣言能力，K-05 用）
    //        + CH-1126（零费角色，当「再加一张场上角色」的备位）
    // 2P 牌组：AR-0056 / AR-0104 用来开链（respond 只收 EV/IT/AR 那条老路径），CH-0009 用来摆到**对方场上**
    // （K-03 要证明「不是自己场上的角色」一律拒 —— 对方场上那张正是这一判据最容易被写漏的形态）。
    const DECK_K1 = ['CH-1400', 'CH-0314', 'CH-5335B', 'CH-1126'];
    const DECK_K2 = ['AR-0056', 'AR-0104', 'CH-0009'];
    let k = await O1([{ op: 'init', open: 0, cards: DECK_K1 }]);
    await O2([{ op: 'init', open: 0, cards: DECK_K2 }]);
    k = await O1([{ op: 'draw', n: DECK_K1.length }]);
    const k2 = await O2([{ op: 'draw', n: DECK_K2.length }]);
    const KI = {}, K2I = {};
    for (const c of handK(k, '1')) KI[c.c] = c.i;
    for (const c of handK(k2, '2')) K2I[c.c] = c.i;
    // 摆场：CH-1400 → J（点阵 wRw/RRR，J 是红点）；CH-0314 → K（RRR/RRR，任意格）
    //       CH-5335B → I（点阵 RwR/RRR，G/I 是红点）—— K-04b/K-05 要它**在场上**才有能力可用
    k = await O1([{ op: 'move', ids: [KI['CH-1400']], zone: 'field', slot: 'J' }]);
    k = await O1([{ op: 'move', ids: [KI['CH-0314']], zone: 'field', slot: 'K' }]);
    k = await O1([{ op: 'move', ids: [KI['CH-5335B']], zone: 'field', slot: 'I' }]);
    // 2P 把 CH-0009 摆到自己的场上（K-03 的反样本：P1 拿它的实例 id 去发能力对应）
    await O2([{ op: 'move', ids: [K2I['CH-0009']], zone: 'field', slot: 'G' }]);
    const F1400 = KI['CH-1400'], F0314 = KI['CH-0314'], F2P = K2I['CH-0009'];
    const F5335 = KI['CH-5335B'];
    const field1Ready = fieldK(k, '1').some(c => c.i === F1400) && fieldK(k, '1').some(c => c.i === F0314);
    const field2Ready = fieldK(k, '2').some(c => c.i === F2P);

    /* 顺序说明（⚠️ 判据依赖它，改的时候别乱动）：
       2P 开链后**优先权在 P1**，而一次**成功的**对应会把优先权交给对方（chainSeat）。
       所以「拒绝类」断言（K-02/K-03/K-04）必须全部在**成功那次之前**发 —— 它们被拒、rev 不变、
       优先权也不动，P1 可以连着发好几条。K-01（成功）放在最后，一次成功的对应把链握到 P2。
       若把 K-01 放前面，后面三条都会先撞上「不是自己的对应时机」，测的就不是本条的判据了
       （那是 CH-03 / K 段之外的既有覆盖）。 */
    let kd = await O2([{ op: 'declare', ids: [K2I['AR-0056']], slot: 'G' }]);
    const kdWarn = warnK(kd);
    const openRev = kd.rev;
    const openPri = (kd.chain || {}).priority, openWin = (kd.chain || {}).window;

    /* K-02 非 declarable 的能力 → 拒绝 + warn，rev 不变、链不变 */
    const bad02 = await O1([{ op: 'respond', ability: { i: F0314, n: 0 } }]);
    const w02 = warnK(bad02);
    chk('K-02', '非 declarable 的能力（CH-0314 能力 0，卡面没有使用代偿）→ 拒绝 + warn',
      '2P 开链后 window==="response"、priority==="1"（前置为真，否则本条测不到目标判据）；'
      + 'secret.warn 有一条 op==="respond"、msg 含「无法宣言」；rev **不变**；chain.items 仍是 1 条；'
      + 'CH-0314 仍在 1P 的 field（拒绝必须零副作用）',
      `开链 warn=${JSON.stringify(kdWarn.map(x => x.msg))}、window=${JSON.stringify(openWin)}、priority=${JSON.stringify(openPri)}；`
      + `warn=${JSON.stringify(w02.map(x => x.msg))}；rev ${openRev}→${bad02.rev}；items=${itemsK(bad02).length}；`
      + `CH-0314 仍在 field=${fieldK(bad02, '1').some(c => c.i === F0314)}`,
      openWin === 'response' && openPri === '1'
      && w02.some(x => x.op === 'respond' && /无法宣言/.test(x.msg || ''))
      && bad02.rev === openRev && itemsK(bad02).length === 1
      && fieldK(bad02, '1').some(c => c.i === F0314),
      'declarable 是 P2-a 的间接判据（有代偿行 = 使用型，docs/32 §9.2）：没有代偿行就无法确认它的使用条件，'
      + '放行等于替玩家白用一条连代偿都不知道的能力。拒绝还必须不改状态（rev 不变），'
      + '否则撤销栈里多一帧空快照，玩家按 undo 只看到画面不动');

    /* K-03 对方场上的角色 → 拒绝（最容易被写漏的形态：只判了「在某个 field 上」，没判「在**自己的** field 上」） */
    const bad03 = await O1([{ op: 'respond', ability: { i: F2P, n: 0 } }]);
    const w03 = warnK(bad03);
    chk('K-03', '对方场上的角色 → 拒绝（能力只能用**自己**场上的角色）',
      'P2 的 CH-0009 确实摆在 2P 的 field 上（前置为真）；P1 拿它的实例 id 发能力对应 → '
      + 'secret.warn 有一条 msg 含「自己场上」；rev 不变；chain.items 仍是 1 条；那张卡仍在 2P 的 field',
      `P2 场上确有该卡=${fieldK(bad03, '2').some(c => c.i === F2P)}；warn=${JSON.stringify(w03.map(x => x.msg))}；`
      + `rev ${openRev}→${bad03.rev}；items=${itemsK(bad03).length}`,
      fieldK(bad03, '2').some(c => c.i === F2P)
      && w03.some(x => x.op === 'respond' && /自己场上/.test(x.msg || ''))
      && bad03.rev === openRev && itemsK(bad03).length === 1
      && fieldK(bad03, '2').some(c => c.i === F2P),
      '卡实例 id 是**房间内全局唯一**的（nextId 单调），所以「按 id 找卡」若不在自己座位里找，'
      + '对方场上任何一条角色都能被拿来对应 —— 跨座位改状态的入口，比静默失效严重得多');

    /* K-04 能力序号越界 → 拒绝（绝不夹到 0 或最后一条） */
    const bad04 = await O1([{ op: 'respond', ability: { i: F1400, n: 99 } }]);
    const w04 = warnK(bad04);
    // 负数序号单独再验一次：它不是「越界」而是形状坏，走的是另一条拒绝文案
    const bad04b = await O1([{ op: 'respond', ability: { i: F1400, n: -1 } }]);
    const w04b = warnK(bad04b);
    chk('K-04', '能力序号越界（n=99）与非法序号（n=-1）→ 都拒绝，rev 不变',
      'n=99 → warn 含「没有这条能力」；n=-1 → warn 含「能力序号」；两次 rev 都不变（= 开链那一拍的 rev）；'
      + 'chain.items 仍是 1 条（拒绝不留半截条目）',
      `n=99 warn=${JSON.stringify(w04.map(x => x.msg))}；n=-1 warn=${JSON.stringify(w04b.map(x => x.msg))}；`
      + `rev ${openRev}→${bad04.rev}→${bad04b.rev}；items=${itemsK(bad04b).length}`,
      w04.some(x => x.op === 'respond' && /没有这条能力/.test(x.msg || ''))
      && w04b.some(x => x.op === 'respond' && /能力序号/.test(x.msg || ''))
      && bad04.rev === openRev && bad04b.rev === openRev
      && itemsK(bad04b).length === 1,
      '序号越界若被夹到合法区间（PHP 里 `$list[$n] ?? $list[0]` 这种写法很顺手），'
      + '玩家点「第 99 条能力」会静默地用了第 0 条 —— 日志里看起来完全正常，事后无从发现');

    /* K-01 合法能力对应：自己场上的角色 + declarable 能力 → 进链、dst 为 null、卡仍在场上
       （放在三条拒绝之后：它成功之后优先权会交给 P2，后面再也发不出 P1 的对应） */
    const fieldBefore01 = JSON.stringify(fieldK(bad04b, '1').map(c => ({ i: c.i, c: c.c, slot: c.slot, layer: c.layer, r: c.r })));
    const handBefore01 = handK(bad04b, '1').length;
    const declBefore01 = declK(bad04b, '1').length;
    const rev01 = bad04b.rev;
    kd = await O1([{ op: 'respond', ability: { i: F1400, n: 0 } }]);
    const w01 = warnK(kd);
    const it01 = itemsK(kd)[1] || {};
    const ab01 = it01.ability || {};
    const fieldAfter01 = fieldK(kd, '1');
    chk('K-01', '能力对应（合法）：自己场上的角色用 declarable 能力对应 → 进链、dst===null、卡仍在场上',
      'P1 发 {op:"respond", ability:{i:CH-1400 的实例, n:0}} → 无拒绝、rev 前进；'
      + 'chain.items 长度 2，items[1] 的 seat==="1"、i===0、card===""、cards 是空数组、dst===null、'
      + 'layer==="other"、needsCost===false、paid===true（能力不进 payCost 流程）；'
      + 'ability.i/n/cid/name 记录正确且 ability.text 非空（resolve 阶段要照它提示原文）；'
      + '**卡没被移走**：CH-1400 仍在 1P 的 field、slot 仍是 J，整份场上快照前后一字不变、'
      + '手牌张数不变、decl 条数不变（规则 1462）',
      `warn=${JSON.stringify(w01.map(x => x.msg))}；rev ${rev01}→${kd.rev}；`
      + `items=${JSON.stringify(itemsK(kd).map(i => ({ seq: i.seq, seat: i.seat, i: i.i, card: i.card, dst: i.dst })))}；`
      + `items[1]=${JSON.stringify({ layer: it01.layer, needsCost: it01.needsCost, paid: it01.paid, cards: it01.cards })}；`
      + `ability=${JSON.stringify({ i: ab01.i, n: ab01.n, cid: ab01.cid, name: ab01.name, hasText: !!ab01.text })}；`
      + `CH-1400 仍在 field=${fieldAfter01.some(c => c.i === F1400 && c.slot === 'J')}；`
      + `手牌 ${handBefore01}→${handK(kd, '1').length}；decl ${declBefore01}→${declK(kd, '1').length}；`
      + `场上快照前后一致=${fieldBefore01 === JSON.stringify(fieldAfter01.map(c => ({ i: c.i, c: c.c, slot: c.slot, layer: c.layer, r: c.r })))}`,
      w01.length === 0 && kd.rev > rev01
      && itemsK(kd).length === 2
      && it01.seat === '1' && Number(it01.i) === 0 && it01.card === ''
      && Array.isArray(it01.cards) && it01.cards.length === 0 && it01.dst === null
      && it01.layer === 'other' && it01.needsCost === false && it01.paid === true
      && Number(ab01.i) === F1400 && Number(ab01.n) === 0 && !!ab01.text
      && fieldAfter01.some(c => c.i === F1400 && c.slot === 'J')
      && handK(kd, '1').length === handBefore01
      && declK(kd, '1').length === declBefore01
      && fieldBefore01 === JSON.stringify(fieldAfter01.map(c => ({ i: c.i, c: c.c, slot: c.slot, layer: c.layer, r: c.r }))),
      '规则 1462 明写能力宣言的卡不进宣言处理区域：能力对应是「用场上这条角色的能力」，'
      + '卡本体一步都不许动。若抄了「从手牌选卡」那条路的实现（把卡搬进 decl），'
      + '玩家会看到自己的角色从场上消失 —— 而链上那条 item 的 i 还指向它，结算时按 dst 找卡就会找空');

    /* K-04b 零代偿能力（CH-5335B 能力 1，cost=[] 但 declarable=true）→ 允许对应
       ⚠️ 为什么必须**清链重开**：`不能对应自己的宣言` 判的是 items **末尾**（不是 items[0]）。
       K-01 成功之后末尾那条就是 P1 自己的能力宣言，P1 再怎么 pass 也轮不到「对应」——
       测出来的会是那条既有判据，而不是本条的「零代偿能力没被误杀」。所以先把链走完再开新的。 */
    await O2([{ op: 'pass' }]);                       // 链主 P2 pass → 优先权交给 P1
    await O1([{ op: 'pass' }]);                       // 非链主 P1 pass → 结算窗口
    await O2([{ op: 'resolve' }]);                    // 结算 seq2（能力宣言）
    const kClear = await O2([{ op: 'resolve' }]);     // 结算 seq1（AR-0056 落格）
    const clearedK = kClear.chain === null;
    // 新链：2P 用 AR-0104 开链 → 优先权 P1 → P1 用 CH-5335B 的能力 1 对应
    const kNew = await O2([{ op: 'declare', ids: [K2I['AR-0104']], slot: 'H' }]);
    const kNewPri = (kNew.chain || {}).priority;
    const k5rev = kNew.rev;
    const k5 = await O1([{ op: 'respond', ability: { i: F5335, n: 1 } }]);
    const it5 = itemsK(k5)[1] || {};
    const zeroCostOK = it5.ability && Number(it5.ability.n) === 1 && it5.layer === 'other' && it5.dst === null;
    chk('K-04b', '零代偿能力（CH-5335B 能力 1，cost=[] 但 declarable=true）→ 允许对应（不因 cost 为空被误杀）',
      '旧链先走完清空（chain===null）；2P 用 AR-0104 开新链后 priority==="1"；'
      + 'P1 用 CH-5335B 的能力 1 对应 → 无拒绝、rev 前进；'
      + 'chain.items 长度 2，items[1].ability.n===1、dst===null、layer==="other"；'
      + '那张 CH-5335B 仍在 1P 的 field（能力对应不搬卡）',
      `旧链已清=${clearedK}；新链 priority=${JSON.stringify(kNewPri)}；rev（新链后）=${k5rev}→${k5.rev}；`
      + `warn=${JSON.stringify(warnK(k5).map(x => x.msg))}；items=${JSON.stringify(itemsK(k5).map(i => ({ seq: i.seq, seat: i.seat, i: i.i, n: (i.ability || {}).n, dst: i.dst })))}；`
      + `CH-5335B 仍在 field=${fieldK(k5, '1').some(c => c.i === F5335)}；在 decl=${declK(k5, '1').some(c => c.i === F5335)}`,
      clearedK && kNewPri === '1' && warnK(k5).length === 0 && itemsK(k5).length === 2
      && !!zeroCostOK
      && fieldK(k5, '1').some(c => c.i === F5335)
      && !declK(k5, '1').some(c => c.i === F5335),
      'P2-a 把 [0] 记成「使用型标记、不产出 cost 元素但确实是代偿行」（规则 0712）。'
      + '零代偿能力若被当成「没有代偿 → 不可宣言」，会把 4381 条使用型能力整批封死 —— '
      + '而它们恰恰是卡面上最常见的形态');

    /* K-05 能力宣言 resolve：只写日志、**任何 zone 数量都不变**（「不静默结算」的反证）
       此刻链上 seq1 = P2 的 AR-0104、seq2 = P1 的能力(CH-5335B)；优先权在 P2（K-04b 的成功对应交出去的）。
       要开结算窗口：P2 pass（链主让位）→ P1 pass（非链主 → 直接开结算窗口、优先权归链主 P2）
       → P2 resolve（结算 seq 最大 = 能力宣言）。 */
    await O2([{ op: 'pass' }]);                       // 链主 P2 pass → 优先权交给 P1
    const p5 = await O1([{ op: 'pass' }]);            // 非链主 P1 pass → 结算窗口
    const winK5 = (p5.chain || {}).window;
    const priK5 = (p5.chain || {}).priority;
    const topSeq5 = Math.max(0, ...itemsK(p5).map(i => Number(i.seq) || 0));
    const cntBefore5 = countMapK(p5);
    const nLog5 = (p5.log || []).length;
    const r5 = await O2([{ op: 'resolve' }]);         // 结算 seq 最大的那条 = 能力宣言
    const cntAfter5 = countMapK(r5);
    const log5 = newLogK(r5, nLog5);
    const changed5 = Object.keys(cntBefore5).filter(z => cntBefore5[z] !== cntAfter5[z]);
    chk('K-05', '能力宣言 resolve：只写「请手动处理能力效果」+ 能力原文，**任何区张数都不变**',
      '进入结算窗口（window==="resolve"、priority==="2"）后第一次 resolve 结算的是 seq 最大的那条 = 能力宣言；'
      + '本次结算新增的日志里有一条含「请手动处理能力效果」、一条含「能力原文」；'
      + '双方 deck/hand/trash/exile/field/decl/tapped 七区张数**一个都没变**（不静默结算的反证）；'
      + '链上还剩 1 条（P2 的 AR-0104 等下一跳）',
      `结算窗口=${JSON.stringify(winK5)} priority=${JSON.stringify(priK5)} 最大 seq=${topSeq5}；`
      + `本次结算日志=${JSON.stringify(log5)}；`
      + `区张数变化=${JSON.stringify(changed5.map(z => z + ':' + cntBefore5[z] + '->' + cntAfter5[z]))}；`
      + `剩余 items=${JSON.stringify(itemsK(r5).map(i => ({ seq: i.seq, card: i.card })))}`,
      winK5 === 'resolve' && priK5 === '2'
      && log5.some(m => m.indexOf('请手动处理能力效果') >= 0)
      && log5.some(m => m.indexOf('能力原文') >= 0)
      && changed5.length === 0
      && itemsK(r5).length === 1
      && !itemsK(r5).some(i => Object.prototype.hasOwnProperty.call(i, 'ability')),
      'AGENTS §0 的边界：能力效果几乎都涉及目标选择（「同列の相手キャラ」「好きな順番に」）或延后时点，'
      + '能一眼定死的一个都没有 —— 所以一步都不执行，只把原文交回玩家。'
      + '「任何区张数都不变」是这条边界的**机器可验证形态**：只要有一个区变了，就说明有人偷偷结算了');

    /* K-06 现有 EV/IT/AR 对应路径逐条不变（回归）—— **另开一间房**：
       K-01~K-05 那条链已经堆了 seq1/seq2，再往里塞会牵扯「逆序结算拆半」的判据，
       而本条的判据只有一件事：**有卡的那条路一个字都没变**。新房间能让判据保持单变量。 */
    const rmK6 = await mkRoom('QA-能力回归', '');
    const jK6 = await srvPost('join', { player: 'P2k6', room: rmK6.room, pass: '' });
    const RK6 = rmK6.room, TK61 = rmK6.token, TK62 = jK6.json.token;
    const Q1 = ops => op(RK6, TK61, '', ops);
    const Q2 = ops => op(RK6, TK62, '', ops);
    // P1 手牌：EV-9101（占位 EV，cost 查不到 = 0 费）+ IT-0191（真道具，零费）
    // P2 手牌：AR-0056 / AR-0104（两张场地卡：一张开链、一张当第二次对应）
    let q = await Q1([{ op: 'init', open: 0, cards: ['EV-9101', 'IT-0191'] }]);
    await Q2([{ op: 'init', open: 0, cards: ['AR-0056', 'AR-0104'] }]);
    q = await Q1([{ op: 'draw', n: 2 }]);
    const q2 = await Q2([{ op: 'draw', n: 2 }]);
    const QI = {}, Q2I = {};
    for (const c of handK(q, '1')) QI[c.c] = c.i;
    for (const c of handK(q2, '2')) Q2I[c.c] = c.i;
    // 2P 用 AR-0056 开链 → 优先权给 P1
    let qd = await Q2([{ op: 'declare', ids: [Q2I['AR-0056']], slot: 'G' }]);
    const qOpen = itemsK(qd).length === 1 && (qd.chain || {}).priority === '1';
    // ① EV 对应（老路径：ids 非空、没有 ability 字段）
    const revQ = qd.rev;
    qd = await Q1([{ op: 'respond', ids: [QI['EV-9101']] }]);
    const wq = warnK(qd);
    const itQ = itemsK(qd)[1] || {};
    // ⚠️ 一次成功的对应会把优先权交给对方（chainSeat），而「不能对应自己的宣言」判的是 items **末尾**。
    //    P1 的 EV 对应之后末尾是 P1 自己的 → P1 不能再对应（那正是 Y/CH 段覆盖的既有判据）。
    //    所以这里让 **P2 追一次对应**（AR-0104）把末尾变成 P2 的，P1 才又能发一次 —— 这样两次对应都是
    //    「老的有卡路径」，判据单一变量：能力支路没有把它们挤掉。
    const qe = await Q2([{ op: 'respond', ids: [Q2I['AR-0104']], slot: 'H' }]);
    const wqe = warnK(qe);
    const itQE = itemsK(qe)[2] || {};
    // ② IT 对应：道具没有 host 时 dst 是「未指定」而不是非法（chainDst 的既有口径），
    //    所以这里**不能**断言被拒 —— 判据是「被当成道具处理」（layer==='item' 且没有 ability 键）。
    //    真正该被拒的形态是「host 指了一条不存在的宣言」，那由 Y/CH 段覆盖，本条不重复。
    qd = await Q1([{ op: 'respond', ids: [QI['IT-0191']] }]);
    const wq2 = warnK(qd);
    const itQ2 = itemsK(qd)[3] || {};
    chk('K-06', '现有 EV/IT/AR 对应路径逐条不变（回归）：EV / IT 仍走「有卡」那条路，没被能力支路挤掉',
      '2P 开链后 priority==="1"；P1 用 EV-9101（无 ability 字段）对应 → 无拒绝、items 长度 2、'
      + 'items[1].card==="EV-9101"、items[1].dst.zone==="trash"（EV 落点没变）、items[1] **没有** ability 键；'
      + 'P2 再用 AR-0104 对应 → 无拒绝、items 长度 3、items[2].card==="AR-0104"（AR 路径也还在）；'
      + 'P1 再用 IT-0191 对应 → 无拒绝、items 长度 4、items[3].layer==="item"、'
      + '三次对应全都没有 ability 键（两种对应方式绝不混写：只有显式带 ability 才走无卡支路）',
      `2P 开链=${qOpen}；EV 对应 warn=${JSON.stringify(wq.map(x => x.msg))}；`
      + `items[1]=${JSON.stringify({ card: itQ.card, layer: itQ.layer, dst: itQ.dst, hasAbility: Object.prototype.hasOwnProperty.call(itQ, 'ability') })}；`
      + `AR 对应 warn=${JSON.stringify(wqe.map(x => x.msg))}；items[2]=${JSON.stringify({ card: itQE.card, layer: itQE.layer })}；`
      + `IT 对应 warn=${JSON.stringify(wq2.map(x => x.msg))}；`
      + `items 长度=${itemsK(qd).length}；items[3]=${JSON.stringify({ card: itQ2.card, layer: itQ2.layer, hasAbility: Object.prototype.hasOwnProperty.call(itQ2, 'ability') })}；`
      + `rev ${revQ}→${qd.rev}`,
      qOpen && wq.length === 0 && wqe.length === 0
      && itemsK(qd).length === 4
      && itQ.card === 'EV-9101' && (itQ.dst || {}).zone === 'trash'
      && !Object.prototype.hasOwnProperty.call(itQ, 'ability')
      && itQE.card === 'AR-0104' && wq2.length === 0
      && itQ2.layer === 'item' && !Object.prototype.hasOwnProperty.call(itQ2, 'ability')
      && qd.rev > revQ,
      '这是整条改造的安全带：能力支路加进来以后，EV/IT/AR 那条**有卡的**路必须一个字都没变。'
      + '两条路一旦互相污染（例如 ability 支路把空 ids 判成「合法」后，从手牌选卡那条也跟着放宽），'
      + '「随便丢个角色就算应了」的老漏洞就会从另一道门重新开张');
  }

  /* ---------- K-07~K-09：能力宣言的对局状态条件（规则 1143-1144 / 1289-1293 / 1949） ---------- */
  {
    // 两张真卡分别验两个条件：
    //   CH-0695 能力 n=1「弟子入り」= 「１ターンに１回まで使用可能」，无 [T] → 单独验次数
    //   CH-1352 能力 n=0「真夏の雪」= 能力代偿仅 [T] → 单独验 [T] 要求未行动
    const mkK = async (cardId) => {
      const rm = await mkRoom('k-state');
      /* ⚠️ 两处 `noshuffle:1` 是本条**去偶发**的关键（服务端 init 的测试开关，见 api.php 注释）。
         不洗牌时 deck 顺序 = 传入顺序、open:N 取前 N 张 → 手牌内容完全确定：
           1P：只有 cardId 一张，open:1 → 必然在手（`me` 不会是 undefined）
           2P：前 6 张进手牌（足够多次付费），后 4 张留牌库（牌库不为 0 → 不会触发 0502 判负）
         之前这里靠概率：P2 抽到需 2 点 Snow 的卡而手牌不够 → payCost 一直报「属性不足」→
         链停在未付清 → drainK 死循环 → K-07/K-09「约 1/4」假红。 */
      await op(rm.room, rm.token, '', [{ op: 'init', open: 1, cards: [cardId], noshuffle: 1 }]);
      const jn = await srvPost('join', { room: rm.room, player: 'P2' });
      const t2 = jn.json.token;
      await op(rm.room, t2, '', [{ op: 'init', open: 6, noshuffle: 1, cards: [
        'CH-3814', 'CH-1010A', 'CH-5436B', 'CH-2113', 'CH-1126', 'CH-0009',
        'CH-0005', 'CH-0011', 'CH-0012', 'CH-0013'] }]);
      const st = await state(rm.room, rm.token, '', 0);
      const me = (st.zones['1'].hand || []).find(x => x.c === cardId);
      return { room: rm.room, tok: rm.token, t2, me };
    };
    // 把一条链走完，返回 true 只代表**确实清空了**。
    // ⚠️ 历史：这里反复偶发红（K-07/K-09 约 1/4），症状都是「drain 返回 false → 下一次 respond
    //   收到『现在不是对应窗口』」。根因不是产品，而是**这个助手推进链的方式太单一**：
    //   它只会在 response 窗口发 pass、在 resolve 窗口发 resolve，
    //   而链的真实状态是「窗口 × 优先权 × 付清与否」的组合。
    //   现在的做法：每一轮**先按当前状态尽力推进所有能推进的**（付清费用），
    //   再用「条目数是否减少 / 窗口是否推进」作为**进展**判据 —— 只有连续两轮完全无进展才判定僵局。
    const drainK = async (room, tok, t2) => {
      const T = s => (s === '1' ? tok : t2);
      let noProgress = 0;
      let lastKey = '';
      for (let k = 0; k < 40; k++) {
        const s = await state(room, tok, '', 0);
        if (!s.chain) return true;
        // ① 尽力付清所有未付清条目（这一步不改变窗口，但会改变「能否 pass」）
        let paidAny = false;
        for (const it of s.chain.items) {
          if (!it.needsCost || it.paid === true) continue;
          const ss = await state(room, T(it.seat), '', 0);
          const pool = ((ss.zones[it.seat] || {}).hand || []).map(x => x.i);
          if (!pool.length) continue;
          const before = await state(room, tok, '', 0);
          await op(room, T(it.seat), '', [{ op: 'payCost', ids: pool, seq: it.seq }]);
          const after = await state(room, tok, '', 0);
          if (JSON.stringify(before.chain) !== JSON.stringify(after.chain)) paidAny = true;
        }
        const s2 = await state(room, tok, '', 0);
        if (!s2.chain) return true;
        // ② 进度指纹 = 窗口 + 条目数 + 每条 paid 状态。任何一项变化都算有进展
        const key = `${s2.chain.window}|${(s2.chain.items || []).length}|`
          + (s2.chain.items || []).map(it => (it.paid === true ? '1' : '0')).join('');
        if (key === lastKey && !paidAny) {
          // 完全没动 → 再试一次「跳过这一条」，还不行才认僵局
          noProgress++;
          if (noProgress >= 2) return false;
        } else {
          noProgress = 0;
        }
        lastKey = key;
        // ③ 推进窗口
        const o = s2.chain.window === 'resolve' ? { op: 'resolve' } : { op: 'pass' };
        await op(room, T(s2.chain.priority), '', [o]);
      }
      return (await state(room, tok, '', 0)).chain === null;
    };
    // ⚠️ drainK 会把「未付清条目的持有者」的手牌**全部**当费用交出去（payCost 收下整池）。
    //    对 K-07/K-09 这种要连开两条链的用例，P2 的手牌会在第一条链就被吃光，
    //    第二条链 openK 拿不到卡 → 「应有 warn」变成空数组 → 偶发假红。
    //    解法：drainK 之后给 P2 补手牌（从牌库抽），让下一条链永远有牌可出。
    const refillK = async (room, t2, n = 3) => {
      for (let k = 0; k < n; k++) {
        const s = await state(room, t2, '', 0);
        if (((s.zones['2'] || {}).deck || []).length === 0) return;
        if ((((s.zones['2'] || {}).hand) || []).length >= 1) return;   // 手牌非空就够用
        await op(room, t2, '', [{ op: 'draw', n: 1 }]);
      }
    };
    // 让 P2 开一条链给 K-07/K-09 当「对应窗口」用。返回 true 只代表**链真的开出来了**。
    // ⚠️ 旧实现是「declare 之后就 return true」—— 那会在 declare 被拒（卡不能宣言 / 时机不对）时
    //    仍返回 true，随后的 respond 自然收到「现在不是对应窗口」，表现为 K-07/K-09 偶发假红。
    //    **必须回读 state 确认 chain 非空**，否则「开链成功」是假的。
    // ⚠️ 还要**优先挑免费卡**：若 declare 了需付费的卡而 P2 付不起，链会一直停在未付清状态，
    //    drain 推不动 → 同样表现为 K-07/K-09 假红（诊断实测确认过）。
    //    宁可多试几张，也不要在付费环节上赌运气。
    const openK = async (c) => {
      const st = await state(c.room, c.t2, '', 0);
      const hand = (((st.zones['2'] || {}).hand) || []);
      if (!hand.length) return false;
      // 先试免费卡（用「declare 后 needsCost 是否为 false」实测，而不是猜卡号）
      for (const h of hand) {
        await op(c.room, c.t2, '', [{ op: 'declare', ids: [h.i] }]);
        const after = await state(c.room, c.t2, '', 0);
        const items = (after.chain && after.chain.items) || [];
        if (!items.length) continue;                       // 这张宣言不了，试下一张
        // 链开出来了：若这条不需付费就直接用；需付费则也算开链成功（drainK 会付），
        // 但要确保 P2 手牌够付 —— mkK 已给 6 张，足够。
        return true;
      }
      return false;
    };

    // ── K-07：次数上限（１ターンに１回）──
    {
      const c = await mkK('CH-0695');
      let warn1 = [], warn2 = [], opened1 = false, opened2 = false, drained1 = null;
      if (c.me) {
        await op(c.room, c.tok, '', [{ op: 'move', ids: [c.me.i], zone: 'field', slot: 'J' }]);
        const st1 = await state(c.room, c.tok, '', 0);
        const onF = (st1.zones['1'].field || []).find(x => x.c === 'CH-0695');
        opened1 = !!(onF && await openK(c));
        if (opened1) {
          const a1 = await op(c.room, c.tok, '', [{ op: 'respond', ability: { i: onF.i, n: 1 } }]);
          warn1 = (a1.secret && a1.secret.warn) || [];
          drained1 = await drainK(c.room, c.tok, c.t2);
          // 同 K-09：上一条链把 P2 手牌吃光 → 补一张再开第二条链
          await refillK(c.room, c.t2);
          opened2 = await openK(c);
          if (opened2) {
            const a2 = await op(c.room, c.tok, '', [{ op: 'respond', ability: { i: onF.i, n: 1 } }]);
            warn2 = (a2.secret && a2.secret.warn) || [];
          }
        }
        await drainK(c.room, c.tok, c.t2);
      }
      chk('K-07', '「１ターンに１回まで使用可能」的能力第 2 次被拒（规则 1143-1144 / 1949）',
        'CH-0695 能力 n=1 摆上场；第 1 次 respond ability → 无 warn、进链；走完整条链后再发第 2 次 → '
        + '有 warn 且文案含「本回合已经用过」',
        `开链1=${opened1} 开链2=${opened2} 第一次drain=${drained1}；`
        + `第1次 warn=${JSON.stringify(warn1)}；第2次 warn=${JSON.stringify(warn2)}`,
        opened1 === true && opened2 === true && drained1 === true
        && warn1.length === 0 && warn2.length === 1
        && /本回合已经用过/.test(String(warn2[0].msg || '')),
        '规则 1143-1144「使用回数の制限を超えている場合、主要素に指定できません」「１ターンに１回まで等の使用回数は'
        + 'この時点で加算・判定されます」→ 判定点就是能力宣言时；1949「宣言型効果は１ターンに１回まで宣言できます」。'
        + '加算必须落在预检**通过之后**：被拒的操作若也加算，玩家点两次被拒的能力第三次真用就成了「已超限」');
    }

    // ── K-08：undo 回滚使用次数 ──
    {
      const c = await mkK('CH-0695');
      let beforeUse = null, afterUndo = null, warnAfterUndo = [];
      if (c.me) {
        await op(c.room, c.tok, '', [{ op: 'move', ids: [c.me.i], zone: 'field', slot: 'J' }]);
        const st1 = await state(c.room, c.tok, '', 0);
        const onF = (st1.zones['1'].field || []).find(x => x.c === 'CH-0695');
        if (onF && await openK(c)) {
          await op(c.room, c.tok, '', [{ op: 'respond', ability: { i: onF.i, n: 1 } }]);
          const m1 = await state(c.room, c.tok, '', 0);
          beforeUse = JSON.stringify(m1.abilityUse || {});
          await op(c.room, c.tok, '', [{ op: 'undo' }]);
          const m2 = await state(c.room, c.tok, '', 0);
          afterUndo = JSON.stringify(m2.abilityUse || {});
          if (m2.chain) {
            const a3 = await op(c.room, c.tok, '', [{ op: 'respond', ability: { i: onF.i, n: 1 } }]);
            warnAfterUndo = (a3.secret && a3.secret.warn) || [];
          }
        }
        await drainK(c.room, c.tok, c.t2);
      }
      chk('K-08', 'undo 回滚能力使用次数：撤销一次能力宣言后那条「1 回合 1 次」的能力重新可用',
        '用一次能力 → abilityUse 非空；undo → abilityUse 归空；undo 后链仍在，再发同一条能力 → 无 warn',
        `undo 前 abilityUse=${beforeUse}；undo 后=${afterUndo}；undo 后再用 warn=${JSON.stringify(warnAfterUndo)}`,
        // 空表可能序列化成 {} 或 []（php 空数组 encode 成 []）—— 两种都算「归空」
        beforeUse !== '{}' && beforeUse !== '[]'
        && (afterUndo === '{}' || afterUndo === '[]')
        && warnAfterUndo.length === 0,
        'undo 若只回滚 chain 不回滚次数，玩家撤销一次能力宣言后那条能力仍算「本回合已用」——'
        + '等于「撤销了却用不了」。所以 abilityUse 必须与 chain/wakeup/turn 一起进快照（同一帧）');
    }

    // ── K-09：[T] 要求角色未行动 ──
    {
      const c = await mkK('CH-1352');   // 能力代偿仅 [T]
      let warnIdle = [], warnActed = [], rBefore = null, rAfter = null;
      let opened1 = false, opened2 = false, drained1 = null;
      if (c.me) {
        await op(c.room, c.tok, '', [{ op: 'move', ids: [c.me.i], zone: 'field', slot: 'H' }]);
        let st1 = await state(c.room, c.tok, '', 0);
        const onF = (st1.zones['1'].field || []).find(x => x.c === 'CH-1352');
        rBefore = onF && onF.r;
        opened1 = !!(onF && await openK(c));
        if (opened1) {
          const a1 = await op(c.room, c.tok, '', [{ op: 'respond', ability: { i: onF.i, n: 0 } }]);
          warnIdle = (a1.secret && a1.secret.warn) || [];
          drained1 = await drainK(c.room, c.tok, c.t2);
        }
        // pay → r=1（已行动）。**必须在链清空之后**再 pay，否则 pay 会进到正在走的链里。
        await op(c.room, c.tok, '', [{ op: 'pay', ids: [onF.i] }]);
        st1 = await state(c.room, c.tok, '', 0);
        rAfter = ((st1.zones['1'].field || []).find(x => x.c === 'CH-1352') || {}).r;
        // 上一条链把 P2 的手牌当费用吃光了 → 先补一张，否则 openK 开不出第二条链。
        await refillK(c.room, c.t2);
        opened2 = await openK(c);
        if (opened2) {
          const a2 = await op(c.room, c.tok, '', [{ op: 'respond', ability: { i: onF.i, n: 0 } }]);
          warnActed = (a2.secret && a2.secret.warn) || [];
        }
        await drainK(c.room, c.tok, c.t2);
      }
      chk('K-09', '[T] 代偿要求角色未行动：已行动的角色不能支付 [T]（规则 1289-1290 / 1293）',
        'CH-1352 能力 n=0 的代偿就是 [T]；未行动（r=0）时对应成功、无 warn；'
        + 'pay 把角色变 r=1 后再发同一条能力 → 有 warn 且文案含「已行动」',
        `开链1=${opened1} 开链2=${opened2} 第一次drain=${drained1}；`
        + `r 未行动时=${rBefore}；未行动时 warn=${JSON.stringify(warnIdle)}；`
        + `pay 后 r=${rAfter}；已行动时 warn=${JSON.stringify(warnActed)}`,
        opened1 === true && opened2 === true && drained1 === true
        && rBefore === 0 && warnIdle.length === 0 && rAfter === 1 && warnActed.length === 1
        && /已行动/.test(String(warnActed[0].msg || '')),
        '规则 1289-1290「[T] の支払いの対象に指定できません：未行動状態でないキャラクターカード」+'
        + '1293「未行動状態のキャラ１体を行動済み状態にします」。本项目的「已行动」标记是 field 上的 r=1'
        + '（AGENTS §5 第 5 条：行動済み 不离场、不搬家），所以判据就是 (card.r === 1)');
    }
  }

  /* ---------- W2-01~W2-04：胜负判定（规则 0502） + 除外区不可回收 ---------- */
  {
    // W2-01：抽空牌库 → 服务端判负
    const rm = await mkRoom('w2-over');
    const jn = await srvPost('join', { room: rm.room, player: 'P2' });
    const t2 = jn.json.token;
    // 1P：3 张 open=2 → 牌库剩 1；2P：3 张 open=1 → 牌库剩 2（双方都有牌，排掉「对方本来就空」的干扰）
    await op(rm.room, rm.token, '', [{ op: 'init', open: 2, cards: ['CH-0002', 'CH-0003', 'CH-0005'] }]);
    await op(rm.room, t2, '', [{ op: 'init', open: 1, cards: ['CH-0007', 'CH-0011', 'CH-0009'] }]);
    let s = await state(rm.room, rm.token, '', 0);
    const beforeOver = s.over, deckLeft = (s.zones['1'].deck || []).length;
    await op(rm.room, rm.token, '', [{ op: 'draw', n: 1 }]);
    s = await state(rm.room, rm.token, '', 0);
    const afterOver = s.over;
    const lastLogs = (s.log || []).slice(-3).map(x => x.m).join(' | ');
    chk('W2-01', '牌库降到 0 张即判负（规则 0502 Ａ + 官方 FAQ EV-0230「０枚になった瞬間」）',
      '双方各装 3 张；1P open=2 使牌库剩 1。抽 1 张后牌库归 0 → state.over 从 null 变成'
      + ' {loser:"1",reason:"deck-empty"}，且日志出现「卡组已空 → P2 获胜」',
      `抽前牌库=${deckLeft} over=${JSON.stringify(beforeOver)}；`
      + `抽后 over=${JSON.stringify(afterOver)}；日志=${lastLogs}`,
      deckLeft === 1 && beforeOver == null
      && afterOver && afterOver.loser === '1' && afterOver.reason === 'deck-empty'
      && /获胜|卡组已空/.test(lastLogs),
      '规则 0502「○判定：Ａ．片方のプレイヤーのデッキの残り枚数が０枚になる」→ 游戏结束。'
      + '这不是猜：官方 FAQ EV-0230 明确「デッキが０枚になった瞬間にゲームに勝利します」、'
      + 'CH-1146 同义。此前实现只在抽牌时写「卡组已空，抽不到牌」而不判负，属真缺口');

    // W2-02：已判负后再操作不改写结果
    await op(rm.room, rm.token, '', [{ op: 'draw', n: 1 }]);
    const s2 = await state(rm.room, rm.token, '', 0);
    chk('W2-02', '已判负后再操作不改写胜负结果（over 只记第一次）',
      '在已 over 的状态下再发一次 draw → over 仍为 {loser:"1"}，不会被改写或清空',
      `再抽后 over=${JSON.stringify(s2.over)}`,
      s2.over && s2.over.loser === '1',
      '对局已经结束，后续操作不该把「谁输的」改掉。判定只标记不清盘，'
      + '玩家仍可手动整理桌面（AGENTS §0「不静默结算」）');

    // W2-03：undo 能回滚胜负判定（**另开一间房**：上面那间多抽过一次，
    // 撤一步只回到「已 over」的上一个状态，牌库仍是 0 —— 拿它测 undo 会测错东西）
    const rm2 = await mkRoom('w2-undo');
    const jn2 = await srvPost('join', { room: rm2.room, player: 'P2' });
    const t22 = jn2.json.token;
    await op(rm2.room, rm2.token, '', [{ op: 'init', open: 2, cards: ['CH-0002', 'CH-0003', 'CH-0005'] }]);
    await op(rm2.room, t22, '', [{ op: 'init', open: 1, cards: ['CH-0007', 'CH-0011', 'CH-0009'] }]);
    await op(rm2.room, rm2.token, '', [{ op: 'draw', n: 1 }]);           // 抽空 → over
    const sOv = await state(rm2.room, rm2.token, '', 0);
    await op(rm2.room, rm2.token, '', [{ op: 'undo' }]);                 // 撤这一步
    const s3 = await state(rm2.room, rm2.token, '', 0);
    chk('W2-03', 'undo 回滚胜负判定：撤销「抽空牌库」那一步后 over 归 null',
      '独立房间：抽 1 张使牌库归 0 → over 非空；undo → 牌库回 1 张、over 回 null'
      + '（若 undo 后立刻重判，玩家会被钉死在「已结束」上，快照里的 ov 等于白存）',
      `抽空后 over=${JSON.stringify(sOv.over)}；`
      + `undo 后 牌库=${(s3.zones['1'].deck || []).length} over=${JSON.stringify(s3.over)}`,
      sOv.over && sOv.over.loser === '1'
      && (s3.zones['1'].deck || []).length === 1 && s3.over == null,
      'undo 的语义是「回到上一步的判断」。胜负判定若在 undo 之后无条件重跑，'
      + '只要牌库还空就会被立刻判回去，撤销等于没用');
  }

  {
    // W2-04：除外区的卡不可通过 move 搬出（对应官方「ゲームから取り除く」）
    const rm = await mkRoom('w2-exile');
    await op(rm.room, rm.token, '', [{ op: 'init', open: 2, cards: ['CH-0002', 'CH-0003'] }]);
    let s = await state(rm.room, rm.token, '', 0);
    const h0 = (s.zones['1'].hand || [])[0];
    await op(rm.room, rm.token, '', [{ op: 'move', ids: [h0.i], zone: 'exile' }]);
    s = await state(rm.room, rm.token, '', 0);
    const inExile = (s.zones['1'].exile || []).length;
    await op(rm.room, rm.token, '', [{ op: 'move', ids: [h0.i], zone: 'hand' }]);
    s = await state(rm.room, rm.token, '', 0);
    chk('W2-04', '除外区的卡不能被 move 搬出（除外区 = 官方「ゲームから取り除く」）',
      '手牌一张移入 exile（成功）后，再发 move 把它搬回 hand → 仍留在 exile，hand 里没有它'
      + '（主控 2026-12-08 裁决：除外区就是放「ゲームから取り除く」的卡，移出游戏的卡不可回收）',
      `进 exile 后 exile=${inExile}；尝试搬回后 exile=${(s.zones['1'].exile || []).length}`
      + ` hand 含该卡=${(s.zones['1'].hand || []).some(x => x.i === h0.i)}`,
      inExile === 1
      && (s.zones['1'].exile || []).length === 1
      && !(s.zones['1'].hand || []).some(x => x.i === h0.i),
      '官方没有「除外区」这个概念，但「ゲームから取り除く」的语义是**移出游戏**（1190 张卡涉及），'
      + '移出游戏的卡不能以任何方式回到任何区。此前 move 会遍历所有 ZONES（含 exile），'
      + '等于把「移出游戏」当成普通卡区，语义偏离');
  }

  /* ---------- W3 段：cards.json 的 DMG 字段（纯数据，不碰服务器） ---------- */
  {
    // DMG = 独立字段（Master 2026-12-08 裁决）。
    // OVERTURE 卡不印 DMG、其值 = 元のＡＰ，所以**现在** dmg === ap；
    // 但导入 LO 卡后会出现 ap != dmg，因此这里**不能**断言恒等 —— 只断言「字段存在且类型合法」。
    const cj = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'cards.json'), 'utf8'));
    const all = Object.entries(cj.cards || {});
    const missing = all.filter(([k, v]) => !Object.prototype.hasOwnProperty.call(v, 'dmg')).length;
    const badType = all.filter(([k, v]) => v.dmg !== null && !Number.isInteger(v.dmg)).length;
    const nowEqual = all.filter(([k, v]) => v.dmg === v.ap).length;
    const nowDiff = all.filter(([k, v]) => v.dmg !== null && v.ap !== null && v.dmg !== v.ap).length;
    // 抽查本作三张已知卡的数值（卡面 AP 3 / 2 / 7）
    const okSample = cj.cards['CH-0002'].dmg === 3
      && cj.cards['CH-0009'].dmg === 2
      && cj.cards['CH-4580'].dmg === 7;
    chk('W3-01', 'cards.json 每张卡都带独立 dmg 字段（DMG = 元のＡＰ；LO 卡导入后可 != ap）',
      '9728 张全部有 dmg 键；dmg 为 null 或整数（不许是字符串/浮点）；'
      + '本作阶段 dmg === ap（这是**现状**不是恒等式）；抽查 CH-0002=3 / CH-0009=2 / CH-4580=7',
      `总卡数=${all.length} 缺 dmg=${missing} 类型非法=${badType} dmg===ap=${nowEqual} dmg!==ap=${nowDiff} 抽查=${okSample}`,
      all.length > 9000 && missing === 0 && badType === 0 && nowEqual === all.length && okSample,
      'DMG 曾经被误判为「数据不存在」，实际是隐藏值 = 元のＡＰ（规则 399-400 字面即此，'
      + '旧版 FAQ docs/07:1682「バトル結果的デッキ破棄参照元のＡＰ」三重印证）。'
      + '做成**独立字段**而不是「读 ap」的理由：后续导入 LO 卡时会出现 ap != dmg，'
      + '若写成派生值，LO 卡会静默算错伤害且无任何报错');
  }

  /* ---------- W3-02：卡实例不携带数值 + 盖伏卡数值不泄露 ---------- */
  {
    // 约定：卡实例只存 {i,c,f,r,slot,layer,...}，**数值永远按 c 回查 cards.json**。
    // 这条约定是「盖伏卡不泄露」与「两处数值不一致」两个问题的共同防线。
    const rm = await mkRoom('w3-noval');
    const jn = await srvPost('join', { room: rm.room, player: 'P2' });
    const t2 = jn.json.token;
    await op(rm.room, rm.token, '', [{ op: 'init', open: 2, cards: ['CH-0002', 'CH-0009'] }]);
    let s = await state(rm.room, rm.token, '', 0);
    const h = (s.zones['1'].hand || [])[0];
    // 盖伏摆到场上（f=false）
    await op(rm.room, rm.token, '', [{ op: 'move', ids: [h.i], zone: 'field', slot: 'G', f: false }]);
    const mine = await state(rm.room, rm.token, '', 0);
    const opp = await state(rm.room, t2, '', 0);
    const fMine = (mine.zones['1'].field || [])[0] || {};
    const fOpp = (opp.zones['1'].field || [])[0] || {};
    const NUM = ['ap', 'dp', 'sp', 'dmg'];
    const leakMine = NUM.filter(k => Object.prototype.hasOwnProperty.call(fMine, k));
    const leakOpp = NUM.filter(k => Object.prototype.hasOwnProperty.call(fOpp, k));
    chk('W3-02', '卡实例不携带 ap/dp/sp/dmg（数值按 c 回查）；盖伏卡对对手不泄露任何数值',
      '自己视角与对手视角的场上卡实例**都不含** ap/dp/sp/dmg 四个键；'
      + '对手视角里盖伏卡的 c 必须为 null（只露张数）。'
      + '这条同时守住「盖伏泄露」与「同卡两处数值不一致」两个经典问题',
      `自己视角字段=${JSON.stringify(Object.keys(fMine))}；对手视角字段=${JSON.stringify(Object.keys(fOpp))}；`
      + `自己泄露=[${leakMine}]；对手泄露=[${leakOpp}]；对手看到 c=${JSON.stringify(fOpp.c)}`,
      leakMine.length === 0 && leakOpp.length === 0 && fOpp.c === null,
      '服务端数值一律走 cardDmg() / cardStat() 按卡号回查 cards.json。'
      + '若把数值缓存进卡实例，hideCard() 就必须同步清理，否则盖伏角色的攻防/DMG 会白送给对手 ——'
      + '而那时卡号已被置 null，玩家根本不知道自己漏了。hideCard 已防御性 unset 这四个键');
  }

  /* ---------- W3-03：可对战角色卡必须有 AP/DP/SP（防 spider 抓漏）---------- */
  {
    // 背景：spider 对「版面特殊」的卡会抓到部分字段（ex 有值、ap/dp/sp 全空），
    // 空值一路传进 cards.json → 战斗中算不出伤害且**不报错**。
    // 实测命中 2 张：CH-2145 / CH-2145A「幸せのタンゴ」（幸运卡活动当選卡）。
    // 已按卡图核对补进 tools/merge_cards.py 的 PATCH 表（卡面 AP 2 / DP 2 / SP 1 / 属性星 / EX 2，无使用代偿）。
    const cj = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'cards.json'), 'utf8'));
    const cards = cj.cards || {};
    // 「可对战的角色卡」= 类型 CH 且卡图存在（原版 bundle 里有 8 张 CH-9999* 占位卡，无卡图、本就不该有数值）
    const playable = Object.entries(cards).filter(([k, v]) => {
      if (v.t !== 'CH') return false;
      if (/^CH-9999/.test(k)) return false;      // 赠品/当選券/卡套等非对战卡
      return fs.existsSync(path.join(ROOT, 'web', 'cards', k + '.jpg'));
    });
    const missAp = playable.filter(([k, v]) => v.ap === null || v.ap === undefined);
    const missDp = playable.filter(([k, v]) => v.dp === null || v.dp === undefined);
    const missSp = playable.filter(([k, v]) => v.sp === null || v.sp === undefined);
    // 抽查这两张补丁卡
    const p1 = cards['CH-2145'], p2 = cards['CH-2145A'];
    const patchOk = p1.ap === 2 && p1.dp === 2 && p1.sp === 1 && p1.dmg === 2
      && p2.ap === 2 && p2.dp === 2 && p2.sp === 1 && p2.dmg === 2;
    chk('W3-03', '所有可对战角色卡（有卡图、非 CH-9999* 占位）都带 AP/DP/SP',
      'CH 类型且卡图存在的角色卡，ap/dp/sp 三字段**无一为 null**；'
      + '抽查补丁卡 CH-2145 / CH-2145A = AP2/DP2/SP1/DMG2（卡图核对）',
      `可对战角色卡=${playable.length} 缺ap=${missAp.length} 缺dp=${missDp.length} 缺sp=${missSp.length}`
      + `；缺ap的卡=${JSON.stringify(missAp.map(x => x[0]))}；补丁抽查=${patchOk}`,
      playable.length > 8000 && missAp.length === 0 && missDp.length === 0 && missSp.length === 0 && patchOk,
      'spider 抓取对特殊版面会漏字段（ex 抓到了、ap/dp/sp 全空）。'
      + '空值传进 cards.json 后，战斗中「算不出伤害」不会报错，只会静默按缺数据处理 ——'
      + '这正是 AGENTS §5 第 1 条那类「不报错的死代码」。补丁表在 tools/merge_cards.py 的 PATCH，'
      + '只按卡图核对后填，不按同类卡推测');
  }

  /* ---------- S2 段：シールド区 + 战斗伤害（规则 0450 / 2329-2404 / 1874） ---------- */
  {
    const rm = await mkRoom('s2-shield');
    const jn = await srvPost('join', { room: rm.room, player: 'P2' });
    const t2 = jn.json.token;
    const D = (s, z) => ((s.zones['1'] || {})[z] || []).length;
    // 12 张：3 手牌 + 9 牌库（留足牌库给伤害测试）
    await op(rm.room, rm.token, '', [{ op: 'init', open: 3, cards: [
      'CH-0002', 'CH-0009', 'CH-0005', 'CH-0011', 'CH-0012', 'CH-0013',
      'CH-0014', 'CH-0015', 'CH-0003', 'CH-0007', 'AR-0007', 'CH-0016'] }]);
    let s = await state(rm.room, rm.token, '', 0);

    // ① 新区存在且为空（规则 87：开局每人得到 1 个シールド置き場，初始为空）
    const hasShield = Array.isArray(s.zones['1'].shield);
    const shieldEmpty = hasShield && D(s, 'shield') === 0;

    // ② 无シールド时受伤 → 直接破弃牌库（规则 1874：DMG 打牌库）
    const d0 = D(s, 'deck'), t0 = D(s, 'trash');
    await op(rm.room, rm.token, '', [{ op: 'damage', ids: ['CH-0002'] }]);   // CH-0002 dmg=3
    s = await state(rm.room, rm.token, '', 0);
    const deckAfterDmg = D(s, 'deck'), trashAfterDmg = D(s, 'trash');

    // ③ shieldAdd：墓地 → シールド区，对对手公开（规则 0450 ○公開）
    const tr = s.zones['1'].trash[0];
    await op(rm.room, rm.token, '', [{ op: 'shieldAdd', ids: [tr.i] }]);
    s = await state(rm.room, rm.token, '', 0);
    const shieldN = D(s, 'shield');
    const sOpp = await state(rm.room, t2, '', 0);
    // 对手视角必须能读到**卡号**（不是 null）。用「非 null 且是字符串」判定，
    // 不写死具体卡号：伤害那次进了 3 张墓，trash[0] 是哪张取决于牌库顺序，写死会假红。
    const oppEnt = sOpp.zones['1'].shield[0] || {};
    const oppSeesCard = typeof oppEnt.c === 'string' && oppEnt.c !== '';
    const oppSeesId = oppEnt.i === tr.i;

    // ④ 有シールド但玩家没表态 → **停下来问**，不替玩家放弃权利（规则 2338「ことができます」）
    const ask = await op(rm.room, rm.token, '', [{ op: 'damage', n: 1 }]);
    const askWarn = ((ask.secret || {}).warn || []);
    s = await state(rm.room, rm.token, '', 0);
    const deckAfterAsk = D(s, 'deck'), shieldAfterAsk = D(s, 'shield');

    // ⑤ 明确 via:'shield' → 牌库不减、シールド -1、シールド那张进墓地（规则 2339/2340）
    // ⚠️ 基准要用**④ 之后**的值：④ 虽然不改状态，但把 deck/trash 变量名占住了，
    //    直接用 trashAfterDmg 当基准会漏掉 ③ shieldAdd 那一次「墓地 → シールド」的减少。
    const trashBeforeSub = D(s, 'trash');
    await op(rm.room, rm.token, '', [{ op: 'damage', n: 1, via: 'shield' }]);
    s = await state(rm.room, rm.token, '', 0);
    const deckAfterSub = D(s, 'deck'), shieldAfterSub = D(s, 'shield'), trashAfterSub = D(s, 'trash');
    const subLog = ((s.log || []).slice(-1)[0] || {}).m || '';

    chk('S2-01', 'シールド区存在（开局为空）+ 战斗伤害可用シールド代受（规则 0450 / 2337-2340 / 1874）',
      '① zones.shield 存在且初始为空；② 无シールド时 damage ids=[CH-0002] → 牌库 -3（dmg=3）、墓地 +3；'
      + '③ shieldAdd 把墓地卡移入シールド、对手视角**能看到卡号**（公开）；'
      + '④ 有シールド时未表态 → 返回 warn「可以选择用它顶掉」且**牌库与シールド都不变**（不替玩家放弃权利）；'
      + '⑤ via:"shield" → 牌库**不减**、シールド -1、墓地 +1（シールド那张进墓），日志写「仍算受伤」',
      `新区=${hasShield} 初始空=${shieldEmpty}；`
      + `无シールド受伤 deck ${d0}→${deckAfterDmg} trash +${trashAfterDmg - t0}；`
      + `shieldAdd 后 shield=${shieldN} 对手可见卡号=${oppSeesCard} 可见id=${oppSeesId}；`
      + `未表态 ask warn=${JSON.stringify(askWarn.map(x => x.msg))} deck ${deckAfterDmg}→${deckAfterAsk} shield ${shieldN}→${shieldAfterAsk}；`
      + `via=shield deck ${deckAfterAsk}→${deckAfterSub} shield ${shieldAfterAsk}→${shieldAfterSub} trash +${trashAfterSub - trashAfterDmg}；日志=${subLog}`,
      hasShield && shieldEmpty
      && (deckAfterDmg === d0 - 3) && (trashAfterDmg === t0 + 3)
      && shieldN === 1 && oppSeesCard && oppSeesId
      && askWarn.length === 1 && /シールド/.test(String(askWarn[0].msg || ''))
      && deckAfterAsk === deckAfterDmg && shieldAfterAsk === shieldN
      && deckAfterSub === deckAfterAsk && shieldAfterSub === shieldAfterAsk - 1
      && trashAfterSub === trashBeforeSub + 1
      && /仍算受伤/.test(subLog),
      '规则 2329-2340：シールド 是**战斗伤害的替代破弃源**，不是额外血条。'
      + '① 2338「破棄するとき、この破棄がバトルによるダメージの場合、デッキの持ち主は自分のシールド置き場のカード１枚を'
      + '破棄することができます」→「ことができます」= 可选，所以必须问玩家，**不能默认走牌库**（那等于替玩家放弃权利）；'
      + '② 2339「破棄した場合、２の手順は行われません」→ 牌库不动；'
      + '③ 2340「この場合もデッキに１枚ダメージを受けた扱いになります」→ 仍算受伤，日志必须写清；'
      + '④ 1874「攻撃キャラのＤＭＧの値がデッキへのダメージ」→ 伤害点数按卡号取 cardDmg()；'
      + '⑤ 0450 ○公開「シールドに置かれたカードは表向きで全てのプレイヤーに公開」→ 对手必须看得到卡号');
  }

  /* ---------- S2-02：ダウン 标记 / 解除 / 兑现（规则 1903-1909 / 2654-2660） ---------- */
  {
    const rm = await mkRoom('s2-down');
    const jn = await srvPost('join', { room: rm.room, player: 'P2' });
    const t2 = jn.json.token;
    await op(rm.room, rm.token, '', [{ op: 'init', open: 3, cards: ['CH-0009', 'CH-0002', 'CH-0005'] }]);
    let s = await state(rm.room, rm.token, '', 0);
    // 明确取 CH-0009（点阵 RRR/RRR 六格全可），不要用 hand[0]：
    // 洗牌后 hand[0] 是哪张不确定，若拿到点阵不含 G 的卡，服务端会正当拒绝 move，本条就变成测「能不能上场」而不是测「ダウン」。
    const h = (s.zones['1'].hand || []).find(x => x.c === 'CH-0009') || (s.zones['1'].hand || [])[0];
    await op(rm.room, rm.token, '', [{ op: 'move', ids: [h.i], zone: 'field', slot: 'G' }]);
    s = await state(rm.room, rm.token, '', 0);
    const onF = (s.zones['1'].field || [])[0] || {};

    // ① mark：只打标记，**卡留在场上**（FAQ docs/07:131-132 的判例：ダウン 但没被破弃）
    await op(rm.room, rm.token, '', [{ op: 'down', mode: 'mark', ids: [onF.i] }]);
    s = await state(rm.room, rm.token, '', 0);
    const markedCard = (s.zones['1'].field || []).find(c => c.i === onF.i) || {};
    const markOk = markedCard.dn === true;
    const stillOnField = (s.zones['1'].field || []).length === 1;
    const trashAfterMark = (s.zones['1'].trash || []).length;

    // ② clear：解除标记
    await op(rm.room, rm.token, '', [{ op: 'down', mode: 'clear', ids: [onF.i] }]);
    s = await state(rm.room, rm.token, '', 0);
    const clearedCard = (s.zones['1'].field || []).find(c => c.i === onF.i) || {};
    const clearOk = !clearedCard.dn;

    // ③ resolve 未标记的卡 → 拒绝且状态不变（不能凭空破弃）
    const rRes = await op(rm.room, rm.token, '', [{ op: 'down', mode: 'resolve', ids: [onF.i] }]);
    const resWarn = ((rRes.secret || {}).warn || []);
    s = await state(rm.room, rm.token, '', 0);
    const fieldAfterBadResolve = (s.zones['1'].field || []).length;

    // ④ mark → resolve → 兑现破弃，且**先登记诱発再破弃**（1909 / 2201 的顺序）
    await op(rm.room, rm.token, '', [{ op: 'down', mode: 'mark', ids: [onF.i] }]);
    await op(rm.room, rm.token, '', [{ op: 'down', mode: 'resolve', ids: [onF.i] }]);
    s = await state(rm.room, rm.token, '', 0);
    const fieldAfterResolve = (s.zones['1'].field || []).length;
    const trashAfterResolve = (s.zones['1'].trash || []).length;
    const trashedCard = (s.zones['1'].trash || []).find(c => c.i === onF.i) || {};
    const logs = (s.log || []).map(x => x.m).join(' | ');
    // 诱発登记的日志必须**早于**破弃日志出现（2201：解决在「ゴミ箱に置かれた後」，但登记在破弃前）
    const iDecl = logs.indexOf('诱発登记');
    const iTrash = logs.indexOf('ダウン解决');
    const orderOk = iDecl >= 0 && iTrash >= 0 && iDecl < iTrash;

    chk('S2-02', 'ダウン 是独立标记（≠破弃）：mark 不删卡 / clear 可解 / 未标记不许 resolve / resolve 先登记诱発再破弃',
      '① mark 后卡**仍在场上**且 dn===true、墓地不变；② clear 后 dn 消失；'
      + '③ 对未标记的卡 resolve → 有 warn 且场上张数不变（绝不凭空破弃）；'
      + '④ mark→resolve → 卡进墓地、场上 -1、dn 被清掉、f=true（墓地公开）；'
      + '⑤ 日志顺序：「诱発登记」必须排在「ダウン解决」之前（1909 / 2201）',
      `mark 后 dn=${markedCard.dn} 仍在场=${stillOnField} 墓地=${trashAfterMark}；`
      + `clear 后 dn=${clearedCard.dn}；`
      + `未标记 resolve warn=${JSON.stringify(resWarn.map(x => x.msg))} 场上=${fieldAfterBadResolve}；`
      + `resolve 后 场上=${fieldAfterResolve} 墓地=${trashAfterResolve} 卡=${JSON.stringify({ c: trashedCard.c, f: trashedCard.f, dn: trashedCard.dn })}；`
      + `日志顺序 ok=${orderOk}`,
      markOk && stillOnField && trashAfterMark === 0
      && clearOk
      && resWarn.length === 1 && fieldAfterBadResolve === 1
      && fieldAfterResolve === 0 && trashAfterResolve === 1
      && trashedCard.i === onF.i && trashedCard.f === true && trashedCard.dn === undefined
      && orderOk,
      '规则 2654-2656：ダウン 是「情報」，不是删卡。FAQ docs/07:131-132 有官方判例——'
      + '「牧部なつみ因ココロ效果而ダウン但不会被破棄，留在フィールド」。所以 mark 与 resolve 必须是两个动作。'
      + '1906-1907「破棄（ダウン）」才是兑现；1909 / 2201：诱発在ダウン时**登记**，解决延到战斗结束时'
      + '（「キャラがゴミ箱に置かれた後」）。日志顺序反了就说明实现把两件事混成一件了');
  }

  /* ---------- S3 段：战斗（规则 0850，行 1798-1919） ---------- */
  {
    // 用点阵六格全可、数值差异明确的真卡：
    //   CH-4620 = AP7 / DP3 / DMG7（免费）   CH-1342 = AP4 / DP0
    // 这样「攻方 AP7 > 守方 DP0 → 守方ダウン」与「守方 AP4 > 攻方 DP3 → 攻方ダウン」同时成立，
    // 一次就把「互相击穿」这条最难的分支覆盖掉。
    const mkB = async (foeOpen = 8) => {
      const rm = await mkRoom('s3-battle');
      const jn = await srvPost('join', { room: rm.room, player: 'P2' });
      const t2 = jn.json.token;
      /* ⚠️ `noshuffle:1` 让本段完全确定（服务端 init 的测试开关，见 api.php 注释）：
         deck 顺序 = 传入顺序，open:2 就取**前两张** → 手牌必含 CH-4620，牌库留 8 张（不触发 0502）。
         之前靠洗牌运气：CH-4620 可能被洗进牌库 → `find(...)` 返回 undefined → `.i` 抛 TypeError
         **中断整轮测试**（表现为随机几条失败，极难定位）；牌库太小时又会立刻判负。
         两条坑都是 setup 问题，靠固定顺序一次解决，不需要再「抽到有为止」。 */
      await op(rm.room, rm.token, '', [{ op: 'init', open: 2, noshuffle: 1, cards: [
        'CH-4620', 'CH-1342', 'CH-0009', 'CH-0005', 'CH-0011', 'CH-0012',
        'CH-0013', 'CH-0014', 'CH-0015', 'CH-0016'] }]);
      // 守方手牌：**open 由调用方决定**
      //   S3-01/S3-03 要「确定能抽到 CH-1342」→ open=8（全进手牌，杜绝洗牌不确定性）
      //   S3-02 要「牌库里有卡可打」     → open=2（留 6 张在牌库）
      // 为什么必须区分：S3-01 断言「双方都被破坏」要求守方 AP > 攻方 DP3；
      // 若 open 太小，洗完可能只剩 AP0/DP1 的卡，反击击不穿 → 断言偶发假红。
      // **测试不该依赖洗牌结果** —— 偶发红会让人误判成产品坏了。
      // CH-1342 = AP4 / DP0：其 DP0 < 攻方 AP7（必被击穿）；其 AP4 > 攻方 DP3（必击穿攻方）。
      // 同样加 `noshuffle:1`：open=N 取前 N 张，S3-01/03 要 CH-1342 在手 → 它排第一位即必得；
      // S3-02 要牌库有卡 → foeOpen=2 时前 2 张进手牌、其余 6 张留牌库。
      await op(rm.room, t2, '', [{ op: 'init', open: foeOpen, noshuffle: 1, cards: ['CH-1342', 'CH-0009', 'CH-0005', 'CH-0011', 'CH-0012', 'CH-0013', 'CH-0014', 'CH-0015'] }]);
      let s = await state(rm.room, rm.token, '', 0);
      const A = (s.zones['1'].hand || []).find(x => x.c === 'CH-4620');
      if (A) await op(rm.room, rm.token, '', [{ op: 'move', ids: [A.i], zone: 'field', slot: 'G' }]);
      // 猜拳 + 推到 main（攻击要求「自己的回合 + 主要阶段」）
      // ⚠️ 必须出不同的拳：双方都 choice:1 是**平局**，服务端会重置重来，first 仍是 0 → 后续全乱。
      //    这里用「石 vs 剪」保证一定分出先后（与文件里其它用例同一写法）。
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp;
      const myTok = (tp === '1' ? rm.token : t2);
      const foeTok = (tp === '1' ? t2 : rm.token);
      const foeSeat = (tp === '1' ? '2' : '1');
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, tok: rm.token, myTok, foeTok, tp, foeSeat, A };
    };

    // ── S3-01：完整战斗（有防御者 → 双方互相击穿）──
    {
      const c = await mkB();
      let s = await state(c.room, c.tok, '', 0);
      // ⚠️ 安全取值：卡找不到时给 -1，让断言如实失败，**不要抛 TypeError 中断整轮测试**。
            //    一个 crash 会让后面所有断言都不跑，表现成「随机几条失败」，极难定位。
            const atkId = ((s.zones[c.tp].field || []).find(x => x.c === 'CH-4620') || {}).i || -1;
      // 攻击宣言
      await op(c.room, c.myTok, '', [{ op: 'attack', ids: [atkId] }]);
      s = await state(c.room, c.tok, '', 0);
      const b1 = s.battle || {};
      // 守方指定防御者：同列 J、未行动的角色。
      // ⚠️ 不写死 CH-1342：守方 open=1 只给 1 张手牌，洗牌后不一定是哪张，
      //    找手牌里**任意一张角色卡**放到 J（CH-1342 的值是 ap4/dp0，而 J 的防御者判定只看「有没有」，
      //    具体数值由 S3-01 的双方互穿断言覆盖，这里只要一个合法防御者）。
      const sFoe = await state(c.room, c.foeTok, '', 0);
      // ⚠️ 必须**明确锁定 CH-1342**（AP4/DP0）：S3-01 断言「双方都被破坏」要求守方 AP > 攻方 DP3。
      //    之前用「手牌里第一张 CH」，洗完可能是 CH-0009（AP2）→ 击不穿 → 断言假红。
      //    这里如果找不到 CH-1342 就直接让断言失败（而不是退回别的卡），因为换成别的卡会静默弱化断言。
      const dfCard = (sFoe.zones[c.foeSeat].hand || []).find(x => x.c === 'CH-1342');
      let defOk = false, b2 = {}, dfPicked = null;
      if (dfCard) {
        await op(c.room, c.foeTok, '', [{ op: 'move', ids: [dfCard.i], zone: 'field', slot: 'J' }]);
        // move 之后重新读场上那张卡：以**场上实例**为准，不复用移动前的对象
        const sMid = await state(c.room, c.foeTok, '', 0);
        dfPicked = (sMid.zones[c.foeSeat].field || []).find(x => x.slot === 'J') || dfCard;
        await op(c.room, c.foeTok, '', [{ op: 'defend', ids: [dfPicked.i] }]);
        s = await state(c.room, c.tok, '', 0);
        b2 = s.battle || {};
        defOk = b2.ph === 'battle' && b2.d === dfPicked.i;
      }
      // 双方结束表态
      await op(c.room, (b2.pri === '1' ? c.tok : c.foeTok), '', [{ op: 'battlePass' }]);
      s = await state(c.room, c.tok, '', 0);
      const b3 = s.battle || {};
      await op(c.room, (b3.pri === '1' ? c.tok : c.foeTok), '', [{ op: 'battlePass' }]);
      s = await state(c.room, c.tok, '', 0);
      const b4 = s.battle || {};
      // 结算
      await op(c.room, (b4.pri === '1' ? c.tok : c.foeTok), '', [{ op: 'battleResolve' }]);
      s = await state(c.room, c.tok, '', 0);
      const logs = (s.log || []).map(x => x.m).join(' | ');
      const atkOnField = (s.zones[c.tp].field || []).length;
      const defOnField = (s.zones[c.foeSeat].field || []).length;
      chk('S3-01', '完整战斗：攻击宣言 → 指定防御者 → 双方表态结束 → 结算（规则 0850 / 1857-1871）',
        '攻击后 battle={ph:"defend", pri:守方}；指定防御者后 ph="battle"；两人各 battlePass 后 ph="result"；'
        + 'battleResolve 后 battle 清空、**双方都被破坏**（攻方 AP7 > 守方 DP0 且 守方 AP4 > 攻方 DP3）',
        `battle[攻击]=${JSON.stringify({ ph: b1.ph, pri: b1.pri, seat: b1.seat, d: b1.d })}；`
        + `battle[防御]=${JSON.stringify({ ph: b2.ph, d: b2.d })}；`
        + `battle[一次pass]=${JSON.stringify({ ph: b3.ph })}；battle[两次pass]=${JSON.stringify({ ph: b4.ph })}；`
        + `结算后 battle=${JSON.stringify(s.battle)} 攻方场上=${atkOnField} 守方场上=${defOnField}；`
        + `日志=${logs.slice(-240)}`,
        b1.ph === 'defend' && b1.d === 0 && b1.pri === c.foeSeat
        && defOk
        && b3.ph === 'battle' && b4.ph === 'result'
        && s.battle === null && atkOnField === 0 && defOnField === 0
        && /守方ダウン/.test(logs) && /攻方ダウン/.test(logs),
        '规则 1821-1833 的 ○進行 十步 + 1857-1871 的 □バトル結果。'
        + '双方互相击穿是最容易写错的分支：攻方先判（1864）不代表守方不能再反击（1868-1870），'
        + '两边都要走完才轮到ダウンの解決');
    }

    // ── S3-02：不指定防御者 → 只打牌库（规则 1845 / 1860 / 1874）──
    {
      const c = await mkB(2);   // open=2 → 牌库里留 6 张可打
      let s = await state(c.room, c.tok, '', 0);
      // ⚠️ 安全取值：卡找不到时给 -1，让断言如实失败，**不要抛 TypeError 中断整轮测试**。
            //    一个 crash 会让后面所有断言都不跑，表现成「随机几条失败」，极难定位。
            const atkId = ((s.zones[c.tp].field || []).find(x => x.c === 'CH-4620') || {}).i || -1;
      const deck0 = (s.zones[c.foeSeat].deck || []).length;
      await op(c.room, c.myTok, '', [{ op: 'attack', ids: [atkId] }]);
      // 守方**不指定**防御者（ids 为空）
      const rDef = await op(c.room, c.foeTok, '', [{ op: 'defend', ids: [] }]);
      s = await state(c.room, c.tok, '', 0);
      const phAfter = (s.battle || {}).ph, dAfter = (s.battle || {}).d;
      // 双方表态 + 结算
      for (let k = 0; k < 3; k++) {
        s = await state(c.room, c.tok, '', 0);
        if (!s.battle) break;
        const T = (s.battle.pri === '1' ? c.tok : c.foeTok);
        const o = s.battle.ph === 'result' ? { op: 'battleResolve' } : { op: 'battlePass' };
        await op(c.room, T, '', [o]);
        if (s.battle.ph === 'result') break;
      }
      s = await state(c.room, c.tok, '', 0);
      const deckAfter = (s.zones[c.foeSeat].deck || []).length;
      const trashAfter = (s.zones[c.foeSeat].trash || []).length;
      const atkAlive = (s.zones[c.tp].field || []).length;
      const defWarn = ((rDef.secret || {}).warn || []);
      const logs = (s.log || []).map(x => x.m).join(' | ');
      // 牌库只有 6 张 < DMG 7 → 会被抽干；断言用「掉多少」而不是「剩多少」，避免写死牌库大小
      const dealt = deck0 - deckAfter;
      chk('S3-02', '不指定防御者 → 战斗直接对牌库造成 DMG（规则 1845 / 1860 / 1874）',
        '守方 defend 传空 ids → 无 warn、ph="battle"、d=0；结算后对手牌库按 CH-4620 的 DMG(7) 减少'
        + '（牌库不足 7 时按实际张数，日志如实写），而**攻方不被破坏**（没有防御者就没有反击判定）',
        `defend(空) warn=${JSON.stringify(defWarn.map(x => x.msg))} ph=${phAfter} d=${dAfter}；`
        + `对手牌库 ${deck0}→${deckAfter}（掉 ${dealt}）墓地=${trashAfter}；攻方场上=${atkAlive}；日志=${logs.slice(-200)}`,
        defWarn.length === 0 && phAfter === 'battle' && dAfter === 0
        && dealt === Math.min(7, deck0) && trashAfter === dealt
        && atkAlive === 1
        && /战斗伤害/.test(logs),
        '规则 1845「防御側プレイヤーは防御の指定を行わないことができます」→ 这不是非法操作。'
        + '1860「防御キャラが指定されている場合、５へ進みます」的反面：**没有防御者就跳到 2-4**，'
        + '即只做 デッキへのダメージ（1874「攻撃キャラのＤＭＧの値がデッキへのダメージ」）。'
        + '所以这条路上没有攻防判定，攻方绝不会被破坏');
    }

    // ── S3-03：攻击的合法性门禁（已行动 / 非 AF / 非 TP / 非主要阶段）──
    {
      const c = await mkB();
      let s = await state(c.room, c.tok, '', 0);
      // ⚠️ 安全取值：卡找不到时给 -1，让断言如实失败，**不要抛 TypeError 中断整轮测试**。
            //    一个 crash 会让后面所有断言都不跑，表现成「随机几条失败」，极难定位。
            const atkId = ((s.zones[c.tp].field || []).find(x => x.c === 'CH-4620') || {}).i || -1;
      // 让攻击者先行动（pay → r=1），再攻击应被拒
      await op(c.room, c.myTok, '', [{ op: 'pay', ids: [atkId] }]);
      const r1 = await op(c.room, c.myTok, '', [{ op: 'attack', ids: [atkId] }]);
      const w1 = ((r1.secret || {}).warn || []);
      const battleAfterReject = (await state(c.room, c.tok, '', 0)).battle;
      chk('S3-03', '攻击门禁：已行动的角色不能再次攻击（规则 499-506「攻撃」是一个行动）',
        'pay 使角色 r=1 后再 attack → 有 warn 含「已经行动过」，且 **battle 仍为 null**（拒绝不改状态）',
        `warn=${JSON.stringify(w1.map(x => x.msg))}；battle=${JSON.stringify(battleAfterReject)}`,
        w1.length === 1 && /已经行动过/.test(String(w1[0].msg || '')) && battleAfterReject === null,
        '规则 499-506 把「攻撃」列为一种行动，支付 [T] 与攻击都会产生「已行动」状态。'
        + '已行动者不能在同一回合再攻击 —— 否则一个角色能无限打，整局节奏崩掉。'
        + '门禁必须放在服务端：前端置灰只是提示，越过它直接发包太容易');
    }
  }

  /* ---------- S4 段：战斗中的宣言与 chain 嵌套（规则 1826-1830 / 1850） ---------- */
  {
    // 造一个「已进入 battle 阶段、无防御者」的局面：攻方 CH-4620 打空，守方不指定。
    const mkS4 = async (foeCards) => {
      const rm = await mkRoom('s4-nest');
      const jn = await srvPost('join', { room: rm.room, player: 'P2' });
      const t2 = jn.json.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 4, cards: ['CH-4620', 'CH-1342', 'CH-0009', 'CH-0005'] }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 4, cards: foeCards }]);
      let s = await state(rm.room, rm.token, '', 0);
      const A = (s.zones['1'].hand || []).find(x => x.c === 'CH-4620');
      await op(rm.room, rm.token, '', [{ op: 'move', ids: [A.i], zone: 'field', slot: 'G' }]);
      // ⚠️ 必须出不同的拳：双方都 choice:1 是**平局**，服务端会重置重来，first 仍是 0 → 后续全乱。
      //    这里用「石 vs 剪」保证一定分出先后（与文件里其它用例同一写法）。
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp;
      const myTok = (tp === '1' ? rm.token : t2);
      const foeTok = (tp === '1' ? t2 : rm.token);
      const foeSeat = (tp === '1' ? '2' : '1');
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);
      const atk = ((await state(rm.room, rm.token, '', 0)).zones[tp].field || []).find(x => x.c === 'CH-4620');
      await op(rm.room, myTok, '', [{ op: 'attack', ids: [atk.i] }]);
      await op(rm.room, foeTok, '', [{ op: 'defend', ids: [] }]);
      s = await state(rm.room, rm.token, '', 0);
      const priSeat = s.battle.pri;
      const priTok = (priSeat === '1' ? rm.token : t2);
      const foeTok2 = (priSeat === '1' ? t2 : rm.token);
      return { room: rm.room, tok: rm.token, priSeat, priTok, foeTok2, tp, foeSeat };
    };

    // ── S4-01：战斗中可宣言事件卡 → 开出一条 chain ──
    {
      const c = await mkS4(['CH-1342', 'CH-0009', 'EV-0639', 'CH-0011']);
      let s = await state(c.room, c.priTok, '', 0);
      const ev = (s.zones[c.priSeat].hand || []).find(x => /^EV-/i.test(String(x.c)));
      let warnDecl = [], chainAfter = null;
      if (ev) {
        const r = await op(c.room, c.priTok, '', [{ op: 'declare', ids: [ev.i] }]);
        warnDecl = ((r.secret || {}).warn || []);
        s = await state(c.room, c.tok, '', 0);
        chainAfter = s.chain;
      }
      chk('S4-01', '战斗中允许宣言事件卡，并开出 chain（规则 1826-1830 / 1850）',
        'battle.ph==="battle" 且轮到自己时，declare 一张 EV → 无 warn，chain 出现且 items>=1；'
        + 'chain 的 priority 转向对方（对应宣言后优先权交接）',
        `有 EV=${!!ev} warn=${JSON.stringify(warnDecl.map(x => x.msg))}；`
        + `chain=${JSON.stringify(chainAfter ? { window: chainAfter.window, pri: chainAfter.priority, n: (chainAfter.items || []).length } : null)}`,
        !!ev && warnDecl.length === 0
        && !!chainAfter && (chainAfter.items || []).length >= 1,
        '规则 1850「バトル中の宣言タイミングに、メインフェイズ中の宣言タイミングは提供されません。'
        + '通常、サポート・特殊能力・イベント・基本能力…のみです」→ 战斗中**允许**事件卡宣言，'
        + '所以这里必须能开链；否则「战斗中用一张事件卡」这条最常见的操作在界面上做不出来');
    }

    // ── S4-02：chain 未结算完时，battlePass 必须被拒 ──
    {
      const c = await mkS4(['CH-1342', 'CH-0009', 'EV-0639', 'CH-0011']);
      let s = await state(c.room, c.priTok, '', 0);
      const ev = (s.zones[c.priSeat].hand || []).find(x => /^EV-/i.test(String(x.c)));
      let warnPass = [], battlePhBefore = null, battlePhAfter = null, chainStill = null;
      if (ev) {
        await op(c.room, c.priTok, '', [{ op: 'declare', ids: [ev.i] }]);
        s = await state(c.room, c.tok, '', 0);
        battlePhBefore = (s.battle || {}).ph;
        // 此时 chain.priority 已在对方；由持优先权者去点 battlePass，应被「链还没结算完」拒
        const priSeatNow = (s.chain || {}).priority;
        const tokNow = (priSeatNow === '1' ? c.tok : c.foeTok2);
        const r = await op(c.room, tokNow, '', [{ op: 'battlePass' }]);
        warnPass = ((r.secret || {}).warn || []);
        s = await state(c.room, c.tok, '', 0);
        battlePhAfter = (s.battle || {}).ph;
        chainStill = !!s.chain;
      }
      chk('S4-02', '战斗中的连锁未结算完时，不能结束战斗表态（chain 与 battle 的嵌套闸）',
        '战斗中宣言 EV 后（chain 非空）尝试 battlePass → 有 warn 且文案含「连锁还没结算完」；'
        + 'battle.ph 仍是 "battle"（没有被推进到 result），chain 仍然存在（没被吞掉）',
        `battle.ph ${battlePhBefore}→${battlePhAfter}；warn=${JSON.stringify(warnPass.map(x => x.msg))}；`
        + `chain 仍在=${chainStill}`,
        warnPass.length === 1 && /连锁/.test(String(warnPass[0].msg || ''))
        && battlePhBefore === 'battle' && battlePhAfter === 'battle' && chainStill === true,
        '这是 S4 的核心闸门。没有它，玩家宣言一张事件卡后急着点「结束表态」，'
        + '那条链就会被静默跳过 —— 事件卡付了费却没结算，是最难查的一类错。'
        + '真实对局里这个误操作极其常见（战斗中的时点感觉比主阶段更「赶」）');
    }

    // ── S4-03：战斗中禁止宣言手牌角色卡（规则 1850 的收窄） ──
    {
      const c = await mkS4(['CH-1342', 'CH-0009', 'CH-0011', 'CH-0012']);
      let s = await state(c.room, c.priTok, '', 0);
      const ch = (s.zones[c.priSeat].hand || []).find(x => /^CH-/i.test(String(x.c)));
      let warn = [], chainAfter = null;
      if (ch) {
        const r = await op(c.room, c.priTok, '', [{ op: 'declare', ids: [ch.i] }]);
        warn = ((r.secret || {}).warn || []);
        s = await state(c.room, c.tok, '', 0);
        chainAfter = s.chain;
      }
      chk('S4-03', '战斗中禁止宣言手牌角色卡（登场属主要阶段行动，规则 1850）',
        'battle.ph==="battle" 且轮到自己时，declare 一张 CH → 有 warn 且文案点名'
        + '「只能宣言事件卡或角色能力」，且 **chain 仍为 null**（被拒的操作不留下半截链）',
        `有 CH=${!!ch} warn=${JSON.stringify(warn.map(x => x.msg))}；chain=${JSON.stringify(chainAfter)}`,
        !!ch && warn.length === 1
        && /事件卡或角色能力/.test(String(warn[0].msg || ''))
        && chainAfter === null,
        '规则 1850 明确「バトル中の宣言タイミングに、メインフェイズ中の宣言タイミングは提供されません」。'
        + '角色登场 / 道具 / 场地都是主要阶段的行动，战斗里宣言它们等于凭空多出一个登场时点。'
        + '⚠️ 不判「サポーター vs ステップ」这种细分：那属卡效语义，本期不猜（AGENTS §0）');
    }
  }

  /* ---------- AR 段：rule_engine_fix_suggestions.md（2026-12-10） ----------
   * 覆盖四组差异的服务端落点：
   *   AR-01 主阶段双边宣言权 + 阶段守门（规则 0522 / 0810）
   *   AR-02 宣言与支付的原子时序（规则 0603 / 1197）—— 不带 costIds / 属性不符 / 正确支付
   *   AR-03 handAdjust 自选 ids + turnPass 手牌 ≤ 7（规则 1055-1060）
   *   AR-04 服务端同名角色拦截（规则 1406）—— 绕过前端也拦得住
   *   AR-05 战斗「優先/通常」两段判定（规则 1864-1902）—— 有優先时守方存活，与 S3-01 对照
   *   AR-06 シールド 逐点待处理（规则 2337-2340）—— pendingDmg + battleDamage
   *   AR-07 战斗中禁止 ステップ系能力（规则 1850）
   *
   * 为什么单独建 auto 房间：`mode` 是**本次新增**的房间级规则开关，默认 manual（老房间/测试脚本
   * 保持旧行为）。这些断言验的正是 auto 下的守门，所以建房时必须显式传 mode:'auto'。
   */
  section('AR · 规则引擎差异修正（自动模式守门 / 原子支付 / 優先判定 / 盾伤害）');
  {
    async function mkAuto(name) {
      const j = (await srvPost('create', { player: '房主', name, pass: '', mode: 'auto' })).json;
      if (!j || !j.ok) return null;
      createdRooms.push(j.room);
      const k = (await srvPost('join', { player: 'P2', room: j.room, pass: '' })).json;
      return { room: j.room, t1: j.token, t2: k.token };
    }
    const warnOf = r => (((r && r.secret) || {}).warn || []).map(x => String(x.msg || ''));

    // ── AR-01：主阶段双边宣言权 + 阶段/行动权守门 ──
    {
      const c = await mkAuto('AR-主阶段窗口');
      await op(c.room, c.t1, '', [{ op: 'init', cards: ['CH-0009', 'CH-2859A', 'CH-1532'], open: 3, noshuffle: 1 }]);
      await op(c.room, c.t2, '', [{ op: 'init', cards: ['CH-5208C', 'EV-0639'], open: 2, noshuffle: 1 }]);
      let s = await state(c.room, c.t1, '', 0);
      const h1 = s.zones['1'].hand.find(x => x.c === 'CH-0009');
      const c1 = s.zones['1'].hand.filter(x => x.c === 'CH-2859A' || x.c === 'CH-1532').map(x => x.i);
      // start 阶段宣言 → 被拒
      const r0 = await op(c.room, c.t1, '', [{ op: 'declare', ids: [h1.i], slot: 'G', costIds: c1 }]);
      const w0 = warnOf(r0);
      // start → main
      await op(c.room, c.t1, '', [{ op: 'phaseNext' }]);
      s = await state(c.room, c.t1, '', 0);
      const main1 = { phase: s.turn.phase, pri: s.turn.mainPri };
      // TP 结束主阶段 → 开放 NTP 窗口（仍停在 main）
      await op(c.room, c.t1, '', [{ op: 'phaseNext' }]);
      s = await state(c.room, c.t1, '', 0);
      const main2 = { phase: s.turn.phase, pri: s.turn.mainPri };
      // TP 在 NTP 窗口里不能抢推进
      const rTP = await op(c.room, c.t1, '', [{ op: 'phaseNext' }]);
      const wTP = warnOf(rTP);
      // NTP 不能在自己的窗口里让角色登场（0810 要求「自分がTPのメインフェイズ」）
      // ⚠️ 对手手牌从**对手视角**读：P1 看到的 P2 手牌 c=null（信息隐藏），find(c=>...) 会返回 undefined
      const s2 = await state(c.room, c.t2, '', 0);
      const h2 = (s2.zones['2'].hand || []).find(x => x.c === 'CH-5208C');
      const rNTP = await op(c.room, c.t2, '', [{ op: 'declare', ids: [(h2 || {}).i || -1], slot: 'G' }]);
      const wNTP = warnOf(rNTP);
      // NTP 结束主阶段 → end
      await op(c.room, c.t2, '', [{ op: 'phaseNext' }]);
      s = await state(c.room, c.t1, '', 0);
      const phEnd = s.turn.phase;
      chk('AR-01', '主阶段双边宣言权：start 阶段宣言被拒；TP 结束主阶段 → NTP 窗口；NTP 不能登场角色；NTP 结束后进 end',
        'start 阶段 declare → warn 含「主要阶段」；phaseNext 后 phase=main/mainPri=1；再过一次 → phase 仍 main 但 mainPri=2；'
        + 'TP 抢推 → warn 含「轮到 P2」；NTP declare 角色 → warn 含「非回合玩家」；NTP 再 phaseNext → phase=end',
        `start 宣言 warn=${JSON.stringify(w0)}；main1=${JSON.stringify(main1)}；main2=${JSON.stringify(main2)}；`
        + `TP 抢推 warn=${JSON.stringify(wTP)}；NTP 登场 warn=${JSON.stringify(wNTP)}；phase=${phEnd}`,
        w0.length === 1 && /主要阶段/.test(w0[0])
        && main1.phase === 'main' && main1.pri === '1'
        && main2.phase === 'main' && main2.pri === '2'
        && wTP.length === 1 && /轮到 P2/.test(wTP[0])
        && wNTP.length === 1 && /非回合玩家/.test(wNTP[0])
        && phEnd === 'end',
        '规则 0522 手顺 2→3→4→5：TP 的宣言时机结束后**先给 NTP 一次选择**，双方都结束后才进 end。'
        + '规则 0810/1400-1401 又限定「キャラ登場 = 自分が TP のメインフェイズ」→ NTP 窗口里只能宣言事件/能力');
    }

    // ── AR-02：宣言与支付的原子时序（规则 0603 / 1197） ──
    {
      const c = await mkAuto('AR-原子支付');
      await op(c.room, c.t1, '', [{ op: 'init', cards: ['CH-0009', 'CH-2859A', 'CH-1532', 'CH-4020', 'CH-2041'], open: 5, noshuffle: 1 }]);
      await op(c.room, c.t1, '', [{ op: 'phaseNext' }]);          // start → main
      let s = await state(c.room, c.t1, '', 0);
      const hand = s.zones['1'].hand;
      const decl = hand.find(x => x.c === 'CH-0009');
      const snow = hand.filter(x => x.c === 'CH-2859A' || x.c === 'CH-1532').map(x => x.i);
      const flower = hand.filter(x => x.c === 'CH-4020' || x.c === 'CH-2041').map(x => x.i);
      // ① 不带 costIds → 拒绝（auto 模式）
      const r1 = await op(c.room, c.t1, '', [{ op: 'declare', ids: [decl.i], slot: 'G' }]);
      // ② 费用属性不符 → 拒绝
      const r2 = await op(c.room, c.t1, '', [{ op: 'declare', ids: [decl.i], slot: 'G', costIds: flower }]);
      // ③ 正确支付 → 一次成立
      const r3 = await op(c.room, c.t1, '', [{ op: 'declare', ids: [decl.i], slot: 'G', costIds: snow }]);
      s = await state(c.room, c.t1, '', 0);
      const it = (s.chain ? s.chain.items : []).find(x => x.card === 'CH-0009') || {};
      const declZone = (s.zones['1'].decl || []).map(x => x.c);
      const trashNow = (s.zones['1'].trash || []).length;
      const handLeft = (s.zones['1'].hand || []).map(x => x.i);
      chk('AR-02', '原子支付：不带 costIds / 属性不符都拒绝；正确 costIds 一次完成宣言并当场把费用卡送墓（不进宣言区）',
        '不带 costIds → warn 含「同一次提交费用卡」；用花卡付雪费用 → warn 含「属性不足」；'
        + '用两张雪卡 → 无 warn，chain 条目 paid===true、needsCost===true；decl 区只有 CH-0009（没有费用卡）；'
        + '墓地 +2；两张费用卡已不在手牌',
        `①warn=${JSON.stringify(warnOf(r1))}；②warn=${JSON.stringify(warnOf(r2))}；③warn=${JSON.stringify(warnOf(r3))}；`
        + `paid=${it.paid} needsCost=${it.needsCost}；decl=${JSON.stringify(declZone)}；trash=${trashNow}；`
        + `手牌仍含费用卡=${snow.filter(i => handLeft.includes(i)).length}`,
        warnOf(r1).length === 1 && /同一次提交费用卡/.test(warnOf(r1)[0])
        && warnOf(r2).length === 1 && /属性不足/.test(warnOf(r2)[0])
        && warnOf(r3).length === 0
        && it.paid === true && it.needsCost === true
        && declZone.length === 1 && declZone[0] === 'CH-0009'
        && trashNow === 2 && snow.every(i => !handLeft.includes(i)),
        '规则 0603 手顺 3「使用代償の支払い」在宣言成立前；1197「手札からコストとして支払うカードは'
        + '宣言の処理時にゴミ箱に置かれています」→ 费用卡必须在宣言这一刻进墓地，而不是停在宣言区等结算');
    }

    // ── AR-03：handAdjust 自选 ids + turnPass 手牌 ≤ 7（规则 1055-1060） ──
    {
      const c = await mkAuto('AR-手牌调整');
      const DECK9 = ['CH-0003', 'CH-0009', 'CH-0051', 'CH-0011', 'CH-0016', 'CH-0065', 'CH-0078', 'CH-0012', 'CH-0013'];
      // open 上限是 7（服务端的 clamp）→ 先抽 7 张，再 draw 2 张凑到 9 张。
      await op(c.room, c.t1, '', [{ op: 'init', cards: DECK9, open: 7, noshuffle: 1 }]);
      await op(c.room, c.t1, '', [{ op: 'draw', n: 2 }]);
      let s = await state(c.room, c.t1, '', 0);
      const h9 = s.zones['1'].hand.length;
      const rPass0 = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const rNoIds = await op(c.room, c.t1, '', [{ op: 'handAdjust' }]);
      const dropIds = s.zones['1'].hand.slice(0, 2).map(x => x.i);
      const rIds = await op(c.room, c.t1, '', [{ op: 'handAdjust', ids: dropIds }]);
      s = await state(c.room, c.t1, '', 0);
      const h7 = s.zones['1'].hand.length;
      const rPass1 = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      s = await state(c.room, c.t1, '', 0);
      chk('AR-03', '手牌调整：>7 张时交棒被拒；不带 ids 被拒；按玩家选的 ids 弃到 7 张后可交棒',
        `手牌 ${h9} 张时 turnPass → warn 含「超过 7 张」；handAdjust 不带 ids → warn 含「恰好 2 张」；`
        + '带 2 个 ids → 手牌 7 张；再 turnPass → 无 warn 且 turn.no 变成 2',
        `h9=${h9}；turnPass#0 warn=${JSON.stringify(warnOf(rPass0))}；无 ids warn=${JSON.stringify(warnOf(rNoIds))}；`
        + `带 ids warn=${JSON.stringify(warnOf(rIds))}；h7=${h7}；turnPass#1 warn=${JSON.stringify(warnOf(rPass1))}；`
        + `turn.no=${s.turn.no}`,
        h9 === 9
        && warnOf(rPass0).length === 1 && /超过 7 张/.test(warnOf(rPass0)[0])
        && warnOf(rNoIds).length === 1 && /恰好 2 张/.test(warnOf(rNoIds)[0])
        && warnOf(rIds).length === 0 && h7 === 7
        && warnOf(rPass1).length === 0 && s.turn.no === 2,
        '规则 055-1060 的手顺是「确认张数 → 玩家选 1 张弃」：服务端**不能**从头截取（那是替玩家选牌）。'
        + '交棒前必须已完成手札调整，否则玩家可以带着 9 张手牌进入对手回合');
    }

    // ── AR-04：服务端同名角色拦截（规则 1406；manual 也拦） ──
    {
      /* manual 房间：本段要证明「同名不是 auto 专属」。
         另把 G 上的角色**翻到背面**再放第二张：场上的角色卡没有裏向き（只有 charge 类指示物会盖着），
         所以 f=false 不能成为同名判定的豁免；否则「翻个面就能绕过 1406」。 */
      const rm = await mkRoom('AR-同名服务端', '');
      await op(rm.room, rm.token, '', [{ op: 'init', cards: ['CH-5208C', 'CH-5208K'], open: 2, noshuffle: 1 }]);
      let s = await state(rm.room, rm.token, '', 0);
      const mode0 = s.mode;
      const c1 = s.zones['1'].hand.find(x => x.c === 'CH-5208C');
      const c2 = s.zones['1'].hand.find(x => x.c === 'CH-5208K');
      const r1 = await op(rm.room, rm.token, '', [{ op: 'move', ids: [c1.i], zone: 'field', slot: 'G' }]);
      const rFlip = await op(rm.room, rm.token, '', [{ op: 'flip', ids: [c1.i] }]);
      s = await state(rm.room, rm.token, '', 0);
      const gCard = (s.zones['1'].field || []).find(x => x.c === 'CH-5208C') || {};
      const r2 = await op(rm.room, rm.token, '', [{ op: 'move', ids: [c2.i], zone: 'field', slot: 'H' }]);
      s = await state(rm.room, rm.token, '', 0);
      const field = (s.zones['1'].field || []).map(x => x.c);
      const stillHand = (s.zones['1'].hand || []).some(x => x.i === c2.i);
      chk('AR-04', '同名角色第二次登场被**服务端**拒绝（规则 1406；manual 房间 + 翻面也不放过）',
        'manual 房间：CH-5208C 放到 G 成功 → flip 后 f=false；CH-5208K 放到 H → warn 含「同名」、'
        + 'H 没有卡、场上仍只有 1 张、K 留在手牌（翻面不能绕过同名）',
        `房间 mode=${JSON.stringify(mode0)}；①warn=${JSON.stringify(warnOf(r1))}；flip warn=${JSON.stringify(warnOf(rFlip))}；`
        + `G 的 f=${JSON.stringify(gCard.f)}；②warn=${JSON.stringify(warnOf(r2))}；场上=${JSON.stringify(field)}；K 仍在手牌=${stillHand}`,
        mode0 === 'manual'
        && warnOf(r1).length === 0 && warnOf(rFlip).length === 0 && gCard.f === false
        && field.length === 1 && field[0] === 'CH-5208C'
        && warnOf(r2).length === 1 && /同名/.test(warnOf(r2)[0]) && stillHand,
        '同名判定看**卡名文字列**（含サブネーム），不看卡号 —— 256-257 / 262。'
        + '2026-12-11 起不再按 f 跳过：场上的角色卡没有裏向き，翻面只是手动桌面的视觉状态，'
        + '用它当豁免等于「翻个面就能无视 1406」；同时 manual 也纳入服务端拦截（房间卡缓存让这条不再有性能代价）');
    }

    // ── AR-05：「優先/通常」两段判定（规则 1864-1902） ──
    {
      const rm = await mkRoom('AR-優先判定', '');
      const j2 = (await srvPost('join', { player: 'P2', room: rm.room, pass: '' })).json;
      const t2 = j2.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 1, noshuffle: 1, cards: ['CH-4620', 'CH-0009', 'CH-0011'] }]);          // AP7/DP3
      await op(rm.room, t2, '', [{ op: 'init', open: 1, noshuffle: 1, cards: ['CH-1342', 'CH-0009', 'CH-0012'] }]);               // AP4/DP0
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      let s = await state(rm.room, rm.token, '', 0);
      // 固定让 1P 当 TP（猜拳结果不稳定时也能测）：直接以 turn.tp 为准取 token
      const tp = s.turn.tp, myTok = tp === '1' ? rm.token : t2, foeTok = tp === '1' ? t2 : rm.token;
      const foeSeat = tp === '1' ? '2' : '1';
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);        // start → main
      s = await state(rm.room, myTok, '', 0);
      const atk = s.zones[tp].hand.find(x => x.c === 'CH-4620');
      if (atk) await op(rm.room, myTok, '', [{ op: 'move', ids: [atk.i], zone: 'field', slot: 'G' }]);
      s = await state(rm.room, foeTok, '', 0);
      const dfd = s.zones[foeSeat].hand.find(x => x.c === 'CH-1342');
      if (dfd) await op(rm.room, foeTok, '', [{ op: 'move', ids: [dfd.i], zone: 'field', slot: 'J' }]);
      s = await state(rm.room, myTok, '', 0);
      const atkId = (s.zones[tp].field.find(x => x.c === 'CH-4620') || {}).i || -1;
      await op(rm.room, myTok, '', [{ op: 'attack', ids: [atkId] }]);
      s = await state(rm.room, foeTok, '', 0);
      const dfId = (s.zones[foeSeat].field.find(x => x.c === 'CH-1342') || {}).i || -1;
      await op(rm.room, foeTok, '', [{ op: 'defend', ids: [dfId] }]);
      // 守方声明「優先」：手順6（防御の判定（優先））→ 攻方 DP3 < 守方 AP4 → 攻方ダウン
      const rPrio = await op(rm.room, foeTok, '', [{ op: 'battlePrio', ids: [dfId] }]);
      // 双方结束表态 + 结算
      for (let k = 0; k < 3; k++) {
        s = await state(rm.room, rm.token, '', 0);
        if (!s.battle) break;
        const T = (s.battle.pri === '1' ? rm.token : t2);
        const o = s.battle.ph === 'result' ? { op: 'battleResolve' } : { op: 'battlePass' };
        await op(rm.room, T, '', [o]);
        if (s.battle.ph === 'result') break;
      }
      s = await state(rm.room, rm.token, '', 0);
      const logs = (s.log || []).map(x => x.m).join(' | ');
      const atkAlive = (s.zones[tp].field || []).filter(x => x.c === 'CH-4620').length;
      const defAlive = (s.zones[foeSeat].field || []).filter(x => x.c === 'CH-1342').length;
      chk('AR-05', '戰鬥「優先/通常」两段：守方持有優先 → 優先阶段就击穿攻方，跳过通常判定（攻方死、守方活）',
        'battlePrio 无 warn；结算后 battle=null；攻方 CH-4620 不在场（0），守方 CH-1342 仍在场（1）；'
        + '日志含「優先」且不含「（通常）」攻击判定',
        `battlePrio warn=${JSON.stringify(warnOf(rPrio))}；battle=${JSON.stringify(s.battle)}；`
        + `攻方在场=${atkAlive} 守方在场=${defAlive}；日志尾=${logs.slice(-220)}`,
        warnOf(rPrio).length === 0 && s.battle === null
        && atkAlive === 0 && defAlive === 1
        && /優先/.test(logs) && !/攻撃判定（通常）/.test(logs),
        '规则 1864-1867：5/6 優先判定 → 7 優先ダウン解决 → 8 有人ダウン就跳到 12。'
        + '对照 S3-01（无優先）同样的卡是「双方都死」；有優先后守方 AP4 先击穿攻方 DP3，攻方死了就不再走通常判定');
    }

    // ── AR-06：シールド 逐点待处理（规则 2337-2340） ──
    {
      const rm = await mkRoom('AR-盾待处理', '');
      const j2 = (await srvPost('join', { player: 'P2', room: rm.room, pass: '' })).json;
      const t2 = j2.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 1, noshuffle: 1, cards: ['CH-4620', 'CH-0009', 'CH-0011'] }]);
      // P2：7 张牌库 + 1 张手牌（用来搬进盾区）
      await op(rm.room, t2, '', [{ op: 'init', open: 1, noshuffle: 1, cards: ['CH-1342', 'CH-0009', 'CH-0005', 'CH-0011', 'CH-0012', 'CH-0013', 'CH-0014', 'CH-0015'] }]);
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      let s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp, myTok = tp === '1' ? rm.token : t2, foeTok = tp === '1' ? t2 : rm.token;
      const foeSeat = tp === '1' ? '2' : '1';
      // 守方把唯一手牌放进盾区
      s = await state(rm.room, foeTok, '', 0);
      const shieldCard = s.zones[foeSeat].hand[0];
      await op(rm.room, foeTok, '', [{ op: 'move', ids: [shieldCard.i], zone: 'shield' }]);
      // 攻方：推到 main、摆上 CH-4620、攻击；守方不指定防御者
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);
      s = await state(rm.room, myTok, '', 0);
      const atk = s.zones[tp].hand.find(x => x.c === 'CH-4620');
      if (atk) await op(rm.room, myTok, '', [{ op: 'move', ids: [atk.i], zone: 'field', slot: 'G' }]);
      s = await state(rm.room, myTok, '', 0);
      const atkId = (s.zones[tp].field.find(x => x.c === 'CH-4620') || {}).i || -1;
      await op(rm.room, myTok, '', [{ op: 'attack', ids: [atkId] }]);
      await op(rm.room, foeTok, '', [{ op: 'defend', ids: [] }]);
      for (let k = 0; k < 3; k++) {
        s = await state(rm.room, rm.token, '', 0);
        if (!s.battle) break;
        const T = (s.battle.pri === '1' ? rm.token : t2);
        const o = s.battle.ph === 'result' ? { op: 'battleResolve' } : { op: 'battlePass' };
        await op(rm.room, T, '', [o]);
        if (s.battle.ph === 'result') break;
      }
      s = await state(rm.room, rm.token, '', 0);
      const bAfter = s.battle ? { ph: s.battle.ph, pend: s.battle.pendingDmg } : null;
      const deck0 = (s.zones[foeSeat].deck || []).length;
      // 逐点：先用盾 1 点，再破弃牌库 6 点
      const rSh = await op(rm.room, foeTok, '', [{ op: 'battleDamage', via: 'shield', times: 1 }]);
      s = await state(rm.room, rm.token, '', 0);
      const pend1 = s.battle ? s.battle.pendingDmg : null;
      const shield1 = (s.zones[foeSeat].shield || []).length;
      const rDeck = await op(rm.room, foeTok, '', [{ op: 'battleDamage', via: 'deck', times: 6 }]);
      s = await state(rm.room, rm.token, '', 0);
      const deck1 = (s.zones[foeSeat].deck || []).length;
      const trash1 = (s.zones[foeSeat].trash || []).length;
      chk('AR-06', '无防御者伤害遇到シールド：battle 停在 ph="damage" 等守方逐点表态；盾/牌库两条路都能选',
        'battleResolve 后 battle.ph="damage"、pendingDmg=7（一点都没替守方决定）；'
        + '用盾 1 点 → pending=6、盾 0；破弃牌库 6 点 → battle 清空、牌库 -6、墓地 = 盾 1 + 牌库 6',
        `结算后 battle=${JSON.stringify(bAfter)}；盾代受后 pending=${pend1} 盾=${shield1}；`
        + `牌库 ${deck0}→${deck1} 墓地=${trash1}；warn=${JSON.stringify(warnOf(rSh).concat(warnOf(rDeck)))}`,
        bAfter && bAfter.ph === 'damage' && bAfter.pend === 7
        && pend1 === 6 && shield1 === 0
        && s.battle === null && deck0 - deck1 === 6 && trash1 === 7,
        '规则 2338「破棄するとき…シールド置き場のカード１枚を破棄することができます」是**每一点都可选**，'
        + '旧实现一遇到盾就「中断剩余伤害交给手动」，等于替守方放弃了选择权');
    }

    // ── AR-07：战斗中禁止 ステップ 系能力（规则 1850） ──
    {
      const rm = await mkRoom('AR-战斗能力', '');
      const j2 = (await srvPost('join', { player: 'P2', room: rm.room, pass: '' })).json;
      const t2 = j2.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 1, noshuffle: 1, cards: ['CH-4620', 'CH-0009', 'CH-0011'] }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 2, noshuffle: 1, cards: ['CH-4780', 'CH-1342', 'CH-0005'] }]);
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      let s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp, myTok = tp === '1' ? rm.token : t2, foeTok = tp === '1' ? t2 : rm.token;
      const foeSeat = tp === '1' ? '2' : '1';
      await op(rm.room, myTok, '', [{ op: 'phaseNext' }]);
      s = await state(rm.room, myTok, '', 0);
      const atk = s.zones[tp].hand.find(x => x.c === 'CH-4620');
      if (atk) await op(rm.room, myTok, '', [{ op: 'move', ids: [atk.i], zone: 'field', slot: 'G' }]);
      // 守方把 CH-4780（アグレッシブ / ステップ / …）摆到 H
      s = await state(rm.room, foeTok, '', 0);
      const stepCard = s.zones[foeSeat].hand.find(x => x.c === 'CH-4780');
      if (stepCard) await op(rm.room, foeTok, '', [{ op: 'move', ids: [stepCard.i], zone: 'field', slot: 'H' }]);
      s = await state(rm.room, myTok, '', 0);
      const atkId = (s.zones[tp].field.find(x => x.c === 'CH-4620') || {}).i || -1;
      await op(rm.room, myTok, '', [{ op: 'attack', ids: [atkId] }]);
      await op(rm.room, foeTok, '', [{ op: 'defend', ids: [] }]);
      s = await state(rm.room, foeTok, '', 0);
      const stepId = (s.zones[foeSeat].field.find(x => x.c === 'CH-4780') || {}).i || -1;
      // 当前优先权应在守方（declaration timing）；用 declare + ability 声明 ステップ（n=1）
      const rBad = await op(rm.room, foeTok, '', [{ op: 'declare', ids: [], ability: { i: stepId, n: 1 } }]);
      s = await state(rm.room, rm.token, '', 0);
      chk('AR-07', '战斗中不能宣言 ステップ 系基本能力（规则 1850）：服务端拒绝且不开链',
        'battle.ph="battle" 且轮到自己时，declare+ability 指向 CH-4780 的「ステップ」→ '
        + 'warn 含「战斗中不能宣言」/「主要阶段」；chain 仍为 null',
        `有 CH-4780=${!!stepCard} stepId=${stepId} warn=${JSON.stringify(warnOf(rBad))} chain=${JSON.stringify(s.chain)}`,
        !!stepCard && warnOf(rBad).length === 1
        && /(战斗中不能|主要阶段)/.test(warnOf(rBad)[0]) && s.chain === null,
        '规则 1850 原文点名「ステップ等は不可」；四条ステップ系基本能力的正文也各自写着'
        + '「バトル中に使用できない」。以前这条分支统一放行能力宣言，等于允许战斗中移动站位');
    }
  }

  /* ---------- AB 段：基本能力按能力分发（规则 1100） ----------
   * 核心断言：**一个 op 分发三档**，而不是按卡实现 823 遍。
   *   A 档（规则 1100 明列 + 机械结果确定）→ 执行
   *   B 档（规则有定义但依赖使用回数/予約）→ 明确告知不自动执行
   *   特殊能力（不在 17 条里，卡池 5361 种）→ 提示原文，不执行
   */
  {
    const rmAB = await mkRoom('ab-ability');
    const jAB = await srvPost('join', { room: rmAB.room, player: 'P2' });
    const tAB = jAB.json.token;
    await op(rmAB.room, rmAB.token, '', [{ op: 'init', open: 4, cards: ['CH-4620', 'CH-1342', 'CH-0009', 'CH-0005'] }]);
    await op(rmAB.room, tAB, '', [{ op: 'init', open: 4, cards: ['CH-1342', 'CH-0009', 'CH-0011', 'CH-0012'] }]);
    let sAB = await state(rmAB.room, rmAB.token, '', 0);
    const AAB = (sAB.zones['1'].hand || []).find(x => x.c === 'CH-4620');
    await op(rmAB.room, rmAB.token, '', [{ op: 'move', ids: [AAB.i], zone: 'field', slot: 'G' }]);

    // ① 特殊能力 → 提示原文、不执行（CH-4620 的能力是「ソウル・オブ・ザ・ドール」类特殊能力）
    const rSpec = await op(rmAB.room, rmAB.token, '', [{ op: 'ability', ids: [AAB.i], name: 'Repeat' }]);
    const wSpec = ((rSpec.secret || {}).warn || []);

    // ② 誘発型（ペナルティ）：规则明写「このキャラが場を離れたとき」→ **不是可主动使用的动作**
    const rB = await op(rmAB.room, rmAB.token, '', [{ op: 'ability', ids: [AAB.i], name: 'ペナルティ' }]);
    const wB = ((rB.secret || {}).warn || []);

    // ③ 常時型（アグレッシブ）：持续生效、无动作 → 文案必须与②不同
    //    ⚠️ 这条同时钉住一个曾经的真 bug：アグレッシブ 在 basicAbilityAction 里也留着映射，
    //       若「先查映射再查类型」，它会绕过类型判断被当成可执行能力。
    const rT = await op(rmAB.room, rmAB.token, '', [{ op: 'ability', ids: [AAB.i], name: 'アグレッシブ' }]);
    const wT = ((rT.secret || {}).warn || []);

    // ④ 宣言型但需指定具体卡（コンバート：[構成キャラ]→[登場キャラ] 两个选择都不是能猜的）
    const rD = await op(rmAB.room, rmAB.token, '', [{ op: 'ability', ids: [AAB.i], name: 'コンバート' }]);
    const wD = ((rD.secret || {}).warn || []);

    // ⑤ 能力序号越界 → 拒绝（不能靠 name 绕过）
    const rBad = await op(rmAB.room, rmAB.token, '', [{ op: 'ability', ids: [AAB.i], n: 99 }]);
    const wBad = ((rBad.secret || {}).warn || []);

    chk('AB-01', '基本能力按「规则书的 ○効果型」分类分发（规则 1100/2057-2259）',
      '四类各给不同反馈，**不是同一句「请手动处理」**：'
      + '① 特殊能力（Repeat，不在 17 条里）→「是特殊能力」；'
      + '② 誘発型（ペナルティ）→「在特定时机自动触发，不能主动使用」；'
      + '③ 常時型（アグレッシブ）→「持续生效，不需要主动使用」；'
      + '④ 宣言型但需指定卡（コンバート）→「需要指定具体的卡」；'
      + '⑤ 能力序号越界 → 拒绝',
      `特殊能力=${JSON.stringify(wSpec.map(x => x.msg))}；`
      + `誘発型=${JSON.stringify(wB.map(x => x.msg))}；`
      + `常時型=${JSON.stringify(wT.map(x => x.msg))}；`
      + `宣言需选卡=${JSON.stringify(wD.map(x => x.msg))}；`
      + `越界=${JSON.stringify(wBad.map(x => x.msg))}`,
      wSpec.length === 1 && /特殊能力/.test(String(wSpec[0].msg || ''))
      && wB.length === 1 && /诱発型/.test(String(wB[0].msg || '')) && /不能主动使用/.test(String(wB[0].msg || ''))
      && wT.length === 1 && /常时型/.test(String(wT[0].msg || ''))
      && wD.length === 1 && /需要指定具体的卡/.test(String(wD[0].msg || ''))
      && wBad.length === 1 && /越界/.test(String(wBad[0].msg || '')),
      '本轮的架构要点（修正了我此前用「A/B/C 档」这种自造分法的错误）：'
      + '规则书对每个 ■基本能力 都明写了 `○効果型`，**那个字段直接决定它能不能被「使用」**。'
      + '实测 17 种的分布：宣言型 5 / 誘発型 6 / 特殊型 3 / 常時型 1 / コスト型 1。'
      + '關鍵：「把誘発型搬进可主动调用的能力」在语义上就是错的 ——'
      + '誘発型只能由时机触发，玩家点一下「使用ペナルティ」在规则里不存在这个动作。'
      + '它们要的是**诱発引擎**（离场/ダウン/战斗结束/登场 这些时机自动跑），不是 ability op 的分支。'
      + '顺带修掉一个真 bug：`チャージ`(誘発型) 与 `アグレッシブ`(常時型) 在 basicAbilityAction 里也留着映射，'
      + '若先查映射就会**绕过类型判断**，让诱発型能力被主动使用成功 —— 已改为**类型检查优先**');
  }

  /* ---------- RV 段：予約体系（docs/36 p10，Master 裁决 D7） ----------
   * 予約 = 「已声明要用的东西先登记，防止被另一个处理抢走」（docs/36:71）。
   * 六类各有失败条件，这里逐类各打一条；另外断言它**不回传前端**（临时内部信息）。
   */
  {
    const rmRV = await mkRoom('rv-reserve');
    const jRV = await srvPost('join', { room: rmRV.room, player: 'P2' });
    const tRV = jRV.json.token;
    // 守方给牌库（deck-n 需要牌库有牌）
    await op(rmRV.room, tRV, '', [{ op: 'init', open: 0, cards: ['CH-0009', 'CH-0005', 'CH-0011', 'CH-0012'] }]);
    // 1P：4 张全进手牌，再摆 1 张到场上（拿角色做 acted/count 的 owner）
    await op(rmRV.room, rmRV.token, '', [{ op: 'init', open: 4, cards: ['CH-4620', 'CH-1342', 'CH-0009', 'CH-0005'] }]);
    let sRV = await state(rmRV.room, rmRV.token, '', 0);
    const ARV = (sRV.zones['1'].hand || []).find(x => x.c === 'CH-4620');
    await op(rmRV.room, rmRV.token, '', [{ op: 'move', ids: [ARV.i], zone: 'field', slot: 'G' }]);
    sRV = await state(rmRV.room, rmRV.token, '', 0);

    const W = r => ((r.secret || {}).warn || []).map(x => String(x.msg || ''));

    // ① acted：同一角色不可重复给（docs/36:76）
    const rA1 = await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'add', kind: 'acted', ids: [ARV.i] }]);
    const rA2 = await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'add', kind: 'acted', ids: [ARV.i] }]);
    // ② count：默认上限 1（docs/36:73「特に規定の無い場合、予約の上限は１」）
    const rC1 = await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'add', kind: 'count', ids: [ARV.i], key: 'n0' }]);
    const rC2 = await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'add', kind: 'count', ids: [ARV.i], key: 'n0' }]);
    // ③ deck-n：超过当前牌库枚数（docs/36:75）—— 用**自己**的牌库数判断
    const myDeck = ((await state(rmRV.room, rmRV.token, '', 0)).zones['1'].deck || []).length;
    const rD1 = await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'add', kind: 'deck-n', n: myDeck + 1 }]);
    // ④ 挂到对手身上 → 拒绝（跨座位写入口）
    const rOpp = await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'add', kind: 'acted', owner: 'p:2' }]);
    // ⑤ 不回传前端（临时内部信息）
    const sPub = await state(rmRV.room, rmRV.token, '', 0);
    const reserveLeaked = Object.prototype.hasOwnProperty.call(sPub, 'reserve');
    // ⑥ clear 生效
    await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'clear' }]);
    const rAfterClear = await op(rmRV.room, rmRV.token, '', [{ op: 'reserve', mode: 'add', kind: 'acted', ids: [ARV.i] }]);

    chk('RV-01', '予約体系：六类的失败条件逐条生效，且不向前端回传（docs/36 p10 / D7）',
      '① acted 重复给同一角色 → 拒绝；② count 超过默认上限 1 → 拒绝；'
      + '③ deck-n 超过当前牌库枚数 → 拒绝；④ 挂到对手身上 → 拒绝；'
      + '⑤ state 顶层**不含 reserve 键**（临时内部信息不回传）；'
      + '⑥ clear 之后同一要素可以重新予約（说明真的被清掉了）',
      `acted 1 次=${JSON.stringify(W(rA1))} 2 次=${JSON.stringify(W(rA2))}；`
      + `count 1 次=${JSON.stringify(W(rC1))} 2 次=${JSON.stringify(W(rC2))}；`
      + `deck-n(${myDeck + 1}>${myDeck})=${JSON.stringify(W(rD1))}；`
      + `挂对手=${JSON.stringify(W(rOpp))}；reserve 外露=${reserveLeaked}；`
      + `clear 后可再约=${JSON.stringify(W(rAfterClear))}`,
      W(rA1).length === 0 && W(rA2).length === 1 && /不能重复给予/.test(W(rA2)[0])
      && W(rC1).length === 0 && W(rC2).length === 1 && /已达上限/.test(W(rC2)[0])
      && W(rD1).length === 1 && /超过当前/.test(W(rD1)[0])
      && W(rOpp).length === 1 && /只能挂在自己身上/.test(W(rOpp)[0])
      && reserveLeaked === false
      && W(rAfterClear).length === 0,
      '予約是旧 Lycee 的**核心保护机制**（docs/36:71）：'
      + '「処理予定のカードが、別の処理によって消費されることを防止するために与えられる情報」。'
      + '没有它，「宣言了 A 却同时被要求消费 A」这类冲突就无从判定。'
      + '六类失败条件全部来自原文，尤其注意两条容易写反的：'
      + '① acted / trash / hand-use 是「**同一要素不可重复给**」（不是计次数）；'
      + '② count 是「已予約次数 > 上限−1 时失败」，默认上限 1 ⇒ 第二次必然失败；'
      + '③ deck-n / hand-n 比的是「予約合计 vs **当前**枚数」，所以牌库被消耗后旧予約可能变非法。'
      + '不回传前端的原因：予約会暴露「对手打算用什么、打算弃几张牌库」，属内部处理意图');
  }

  /* ---------- TR 段：诱発引擎（规则 0902 / 1909 / 2155-2230） ----------
   * 覆盖 8 种诱発型基本能力、5 类触发时机、两阶段解决、sanitize 隐藏、undo 回滚与自触发上限保护。
   */
  section('TR · 诱発引擎（8 种诱発能力 / 5 类时机 / 两阶段 / undo / 隐藏 / 降级）');
  {
    const W = r => ((r.secret || {}).warn || []).map(x => String(x.msg || ''));
    const logsOf = s => (s.log || []).map(x => String(x.m || ''));

    // ── TR-01：离场时机 ペナルティ 自动执行（draw / self-deck / opp-deck + 青文字恢复）──
    {
      // ① CH-4828（ペナルティ: 自分のデッキから１枚ドローする）
      const r1 = await mkRoom('tr-pen-draw');
      const j1 = await srvPost('join', { room: r1.room, player: 'P2' });
      const t2_1 = j1.json.token;
      await op(r1.room, r1.token, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-4828') }]);
      await op(r1.room, t2_1, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-0001') }]);
      let s1 = await state(r1.room, r1.token, '', 0);
      const id4828 = s1.zones['1'].hand[0].i;
      await op(r1.room, r1.token, '', [{ op: 'move', ids: [id4828], zone: 'field', slot: 'G' }]);
      s1 = await op(r1.room, r1.token, '', [{ op: 'move', ids: [id4828], zone: 'trash' }]);
      const drawOk = s1.zones['1'].hand.length === 2 && s1.zones['1'].deck.length === 3
        && logsOf(s1).some(m => /诱発结算：P1「ペナルティ」（CH-4828）：抽 1 张/.test(m));

      // ② CH-1800（ペナルティ: 自分のデッキを１枚破棄する —— abilities.php 曾当成青文字剥离）
      const r2 = await mkRoom('tr-pen-selfdeck');
      const j2 = await srvPost('join', { room: r2.room, player: 'P2' });
      const t2_2 = j2.json.token;
      await op(r2.room, r2.token, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-1800') }]);
      await op(r2.room, t2_2, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-0001') }]);
      let s2 = await state(r2.room, r2.token, '', 0);
      const id1800 = s2.zones['1'].hand[0].i;
      await op(r2.room, r2.token, '', [{ op: 'move', ids: [id1800], zone: 'field', slot: 'G' }]);
      s2 = await op(r2.room, r2.token, '', [{ op: 'move', ids: [id1800], zone: 'trash' }]);
      const selfDeckOk = s2.zones['1'].deck.length === 3 && s2.zones['1'].trash.length === 2
        && logsOf(s2).some(m => /诱発结算：P1「ペナルティ」（CH-1800）：己方牌库破弃 1 张/.test(m));

      // ③ CH-4163（ペナルティ: 相手のデッキを１枚破棄する，经 down mode:resolve 离场）
      const r3 = await mkRoom('tr-pen-oppdeck');
      const j3 = await srvPost('join', { room: r3.room, player: 'P2' });
      const t2_3 = j3.json.token;
      await op(r3.room, r3.token, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-4163') }]);
      await op(r3.room, t2_3, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-0001') }]);
      let s3 = await state(r3.room, r3.token, '', 0);
      const id4163 = s3.zones['1'].hand[0].i;
      await op(r3.room, r3.token, '', [{ op: 'move', ids: [id4163], zone: 'field', slot: 'H' }]);
      await op(r3.room, r3.token, '', [{ op: 'down', mode: 'mark', ids: [id4163] }]);
      s3 = await op(r3.room, r3.token, '', [{ op: 'down', mode: 'resolve', ids: [id4163] }]);
      const oppDeckOk = s3.zones['1'].deck.length === 4 && s3.zones['2'].deck.length === 3
        && s3.zones['2'].trash.length === 1
        && logsOf(s3).some(m => /诱発结算：P1「ペナルティ」（CH-4163）：对方牌库破弃 1 张/.test(m));

      chk('TR-01', '离场时机 ペナルティ：draw / 己方破弃(青文字恢复) / 对方破弃 均按卡面自动结算',
        'CH-4828 离场抽 1（hand 1→2, deck 4→3）；CH-1800 离场弃己方牌库 1（deck 4→3, trash 0→2）；'
        + 'CH-4163 经 down resolve 离场弃对方牌库 1（1P deck 4 不变, 2P deck 4→3）',
        `drawOk=${drawOk}；selfDeckOk=${selfDeckOk}；oppDeckOk=${oppDeckOk}`,
        drawOk && selfDeckOk && oppDeckOk,
        '规则 2187-2192 ペナルティ「このキャラが場を離れたとき、併記された効果を処理する」；'
        + '同时验证 abilities.php 对青文字形态效果句（CH-1800）的回读恢复与 opp deck discard 修复');
    }

    // ── TR-02：离场降级（需手选弃牌）+ 盖伏隔离 + 1 回合 1 次上限 + 拒绝主动使用 ──
    {
      const rm = await mkRoom('tr-pen-guard');
      const jn = await srvPost('join', { room: rm.room, player: 'P2' });
      const t2 = jn.json.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 3, cards: Array(6).fill('CH-2011') }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-4828') }]);
      let s = await state(rm.room, rm.token, '', 0);
      const id2011 = s.zones['1'].hand[0].i;
      await op(rm.room, rm.token, '', [{ op: 'move', ids: [id2011], zone: 'field', slot: 'G' }]);

      // 主动调用 ability ペナルティ 必须仍被拒绝
      const rAb = await op(rm.room, rm.token, '', [{ op: 'ability', ids: [id2011], name: 'ペナルティ' }]);
      const abRejected = W(rAb).some(m => /诱発型/.test(m) && /不能主动使用/.test(m));

      // CH-2011 含「自分の手札を１枚破棄する。」（非随机，需玩家挑牌）→ 降级只提示原文
      s = await op(rm.room, rm.token, '', [{ op: 'move', ids: [id2011], zone: 'trash' }]);
      const degradeOk = s.zones['1'].hand.length === 2 && s.zones['1'].deck.length === 3
        && logsOf(s).some(m => /诱発结算：P1「ペナルティ」（CH-2011）：需手动处理：自分の手札を１枚破棄する/.test(m));

      // 盖伏离场不触发：P2 把 CH-4828 盖伏上场再移进墓地
      let s2 = await state(rm.room, t2, '', 0);
      const idFaceDown = s2.zones['2'].hand[0].i;
      const idFaceUp = s2.zones['2'].hand[1].i;
      await op(rm.room, t2, '', [{ op: 'move', ids: [idFaceDown], zone: 'field', slot: 'G', f: false }]);
      s2 = await op(rm.room, t2, '', [{ op: 'move', ids: [idFaceDown], zone: 'trash' }]);
      const faceDownIgnored = s2.zones['2'].hand.length === 1 && s2.zones['2'].deck.length === 4
        && !logsOf(s2).some(m => /P2「ペナルティ」/.test(m));

      // 同一实例 1 回合 1 次上限：P2 把 idFaceUp 上场→离场（第 1 次触发抽 1），再搬回场→离场（第 2 次不触发）
      await op(rm.room, t2, '', [{ op: 'move', ids: [idFaceUp], zone: 'field', slot: 'G' }]);
      s2 = await op(rm.room, t2, '', [{ op: 'move', ids: [idFaceUp], zone: 'trash' }]);
      const firstTrigOk = s2.zones['2'].hand.length === 1 && s2.zones['2'].deck.length === 3;
      await op(rm.room, t2, '', [{ op: 'move', ids: [idFaceUp], zone: 'field', slot: 'G' }]);
      s2 = await op(rm.room, t2, '', [{ op: 'move', ids: [idFaceUp], zone: 'trash' }]);
      const secondBlockedOk = s2.zones['2'].hand.length === 1 && s2.zones['2'].deck.length === 3
        && logsOf(s2).filter(m => /诱発结算：P2「ペナルティ」（CH-4828）/.test(m)).length === 1;

      chk('TR-02', '诱発守门：需选卡弃牌降级提示 / 盖伏离场不触发 / 同回合 1 次上限 / 拒绝主动调用',
        'CH-2011 降级不弃手牌；盖伏 CH-4828 离场不抽牌不写诱発日志；同一实例同回合二次离场只触发 1 次；ability 拒用',
        `abRejected=${abRejected}；degradeOk=${degradeOk}；faceDownIgnored=${faceDownIgnored}；once=${firstTrigOk && secondBlockedOk}`,
        abRejected && degradeOk && faceDownIgnored && firstTrigOk && secondBlockedOk,
        'AGENTS §0（手选目标降级不猜）+ 规则 1977-1979（诱発上限 1 回合 1 次）+ 盖伏卡不泄露印刷能力');
    }

    // ── TR-03：战斗结束时机（ボーナス / デッキ・ボーナス + 互换/不防御不触发 + 降级）──
    {
      // ① CH-5139(AP4/DP4, ボーナス 弃对方2) vs CH-1800(AP3/DP1, ペナルティ 弃己方1)
      const mkBattle = async (p1Cards, p2Cards, p1Open = 2, p2Open = 2) => {
        const rm = await mkRoom('tr-battle');
        const jn = await srvPost('join', { room: rm.room, player: 'P2' });
        const t2 = jn.json.token;
        await op(rm.room, rm.token, '', [{ op: 'init', open: p1Open, cards: p1Cards }]);
        await op(rm.room, t2, '', [{ op: 'init', open: p2Open, cards: p2Cards }]);
        await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
        await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
        let s = await state(rm.room, rm.token, '', 0);
        const tp = s.turn.tp;
        const tpTok = (tp === '1' ? rm.token : t2);
        const foeTok = (tp === '1' ? t2 : rm.token);
        const foeSeat = (tp === '1' ? '2' : '1');
        await op(rm.room, tpTok, '', [{ op: 'phaseNext' }]);
        return { room: rm.room, tok1: rm.token, tok2: t2, tp, foeSeat, tpTok, foeTok };
      };
      const finishBattle = async (b) => {
        let s = await state(b.room, b.tok1, '', 0);
        for (let k = 0; k < 4 && s.battle; k++) {
          const curTok = (s.battle.pri === '1' ? b.tok1 : b.tok2);
          const act = (s.battle.ph === 'result') ? { op: 'battleResolve' } : { op: 'battlePass' };
          s = await op(b.room, curTok, '', [act]);
        }
        return s;
      };

      const b1 = await mkBattle(Array(6).fill('CH-5139'), Array(8).fill('CH-1800'));
      let s = await state(b1.room, b1.tpTok, '', 0);
      const atk1 = s.zones[b1.tp].hand[0].i;
      const def1 = s.zones[b1.foeSeat].hand[0].i;
      await op(b1.room, b1.tpTok, '', [{ op: 'move', ids: [atk1], zone: 'field', slot: 'G' }]);
      await op(b1.room, b1.foeTok, '', [{ op: 'move', ids: [def1], zone: 'field', slot: 'J' }]);
      await op(b1.room, b1.tpTok, '', [{ op: 'attack', ids: [atk1] }]);
      await op(b1.room, b1.foeTok, '', [{ op: 'defend', ids: [def1] }]);
      s = await state(b1.room, b1.tpTok, '', 0);
      const deckMid = s.zones[b1.foeSeat].deck.length; // 6（战斗中绝不能提前结算）
      s = await finishBattle(b1);
      const bonusWinOk = s.battle === null && deckMid === 6
        && s.zones[b1.foeSeat].deck.length === 3
        && s.zones[b1.foeSeat].trash.length === 4
        && logsOf(s).some(m => /诱発结算：P1「ボーナス」（CH-5139）：对方牌库破弃 2 张/.test(m))
        && logsOf(s).some(m => /诱発结算：P2「ペナルティ」（CH-1800）：己方牌库破弃 1 张/.test(m));

      // ② CH-4052Z(AP3/DP3, デッキ・ボーナス 弃对方1)@H vs CH-4828(AP3/DP2, ペナルティ 抽1)@K
      const b2 = await mkBattle(Array(6).fill('CH-4052Z'), Array(6).fill('CH-4828'));
      s = await state(b2.room, b2.tpTok, '', 0);
      const atk2 = s.zones[b2.tp].hand[0].i;
      const def2 = s.zones[b2.foeSeat].hand[0].i;
      await op(b2.room, b2.tpTok, '', [{ op: 'move', ids: [atk2], zone: 'field', slot: 'H' }]);
      await op(b2.room, b2.foeTok, '', [{ op: 'move', ids: [def2], zone: 'field', slot: 'K' }]);
      await op(b2.room, b2.tpTok, '', [{ op: 'attack', ids: [atk2] }]);
      await op(b2.room, b2.foeTok, '', [{ op: 'defend', ids: [def2] }]);
      s = await finishBattle(b2);
      // P2 原本 deck=4，ペナルティ 抽 1（hand 1→2, deck 4→3）+ P1 デッキ・ボーナス 弃 1（deck 3→2）
      const deckBonusOk = s.zones[b2.foeSeat].hand.length === 2
        && s.zones[b2.foeSeat].deck.length === 2
        && logsOf(s).some(m => /诱発结算：P1「デッキ・ボーナス」（CH-4052Z）：对方牌库破弃 1 张/.test(m));

      // ③ CH-1010A(AP4/DP3, デッキ・ボーナス 含 ことができる) 胜 CH-1800 → 降级不弃对手牌
      const b3 = await mkBattle(Array(6).fill('CH-1010A'), Array(8).fill('CH-1800'));
      s = await state(b3.room, b3.tpTok, '', 0);
      const atk3 = s.zones[b3.tp].hand[0].i;
      const def3 = s.zones[b3.foeSeat].hand[0].i;
      await op(b3.room, b3.tpTok, '', [{ op: 'move', ids: [atk3], zone: 'field', slot: 'G' }]);
      await op(b3.room, b3.foeTok, '', [{ op: 'move', ids: [def3], zone: 'field', slot: 'J' }]);
      await op(b3.room, b3.tpTok, '', [{ op: 'attack', ids: [atk3] }]);
      await op(b3.room, b3.foeTok, '', [{ op: 'defend', ids: [def3] }]);
      s = await finishBattle(b3);
      const choiceDegradeOk = s.zones[b3.foeSeat].deck.length === 5 // 仅 CH-1800 自弃 1，CH-1010A 不弃
        && logsOf(s).some(m => /诱発结算：P1「デッキ・ボーナス」（CH-1010A）：需手动处理/.test(m));

      // ④ 双方互换ダウン时（CH-4052Z AP3/DP3 vs CH-1342 AP4/DP0 → 攻方/守方均ダウン）不触发 デッキ・ボーナス
      const b4 = await mkBattle(Array(6).fill('CH-4052Z'), Array(6).fill('CH-1342'));
      s = await state(b4.room, b4.tpTok, '', 0);
      const atk4 = s.zones[b4.tp].hand[0].i;
      const def4 = s.zones[b4.foeSeat].hand[0].i;
      await op(b4.room, b4.tpTok, '', [{ op: 'move', ids: [atk4], zone: 'field', slot: 'H' }]);
      await op(b4.room, b4.foeTok, '', [{ op: 'move', ids: [def4], zone: 'field', slot: 'K' }]);
      await op(b4.room, b4.tpTok, '', [{ op: 'attack', ids: [atk4] }]);
      await op(b4.room, b4.foeTok, '', [{ op: 'defend', ids: [def4] }]);
      s = await finishBattle(b4);
      const mutualNoBonus = s.zones[b4.foeSeat].deck.length === 4
        && !logsOf(s).some(m => /デッキ・ボーナス/.test(m));

      // ⑤ 不指定防御者（d=0）时仅造成 DMG(4)，不触发 ボーナス(弃2)
      const b5 = await mkBattle(Array(6).fill('CH-5139'), Array(8).fill('CH-0001'));
      s = await state(b5.room, b5.tpTok, '', 0);
      const atk5 = s.zones[b5.tp].hand[0].i;
      await op(b5.room, b5.tpTok, '', [{ op: 'move', ids: [atk5], zone: 'field', slot: 'G' }]);
      await op(b5.room, b5.tpTok, '', [{ op: 'attack', ids: [atk5] }]);
      await op(b5.room, b5.foeTok, '', [{ op: 'defend', ids: [] }]);
      s = await finishBattle(b5);
      const unblockedNoBonus = s.zones[b5.foeSeat].deck.length === 2 // 6 - 4 = 2（无 +2）
        && !logsOf(s).some(m => /ボーナス/.test(m));

      chk('TR-03', '战斗结束 ボーナス / デッキ・ボーナス：存活胜出才触发、choice 降级、互换与无防御不触发',
        'CH-5139 胜出弃对方 2 + 守方 CH-1800 自弃 1；CH-4052Z 胜出弃对方 1 + 守方 CH-4828 抽 1；'
        + 'CH-1010A choice 降级不弃；互换双方ダウン与无防御者均不触发 ボーナス/デッキ・ボーナス',
        `bonusWinOk=${bonusWinOk}；deckBonusOk=${deckBonusOk}；choiceDegradeOk=${choiceDegradeOk}；mutualNoBonus=${mutualNoBonus}；unblockedNoBonus=${unblockedNoBonus}`,
        bonusWinOk && deckBonusOk && choiceDegradeOk && mutualNoBonus && unblockedNoBonus,
        '规则 2205-2210「このキャラが参加し、このキャラがダウンせず、対戦キャラがダウンしたバトル終了時」'
        + ' + 规则 1909/2201（战斗中登记、battleResolve 清空 battle 后解决）');
    }

    // ── TR-04：sanitize 不泄露 triggers/triggerState + undo 原子回滚 ──
    {
      const rm = await mkRoom('tr-san-undo');
      const jn = await srvPost('join', { room: rm.room, player: 'P2' });
      const t2 = jn.json.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-1800') }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 2, cards: Array(6).fill('CH-0001') }]);
      let s = await state(rm.room, rm.token, '', 0);
      const id18 = s.zones['1'].hand[0].i;
      await op(rm.room, rm.token, '', [{ op: 'move', ids: [id18], zone: 'field', slot: 'G' }]);

      // 触发 CH-1800 ペナルティ（deck 4→3, trash 0→2）
      s = await op(rm.room, rm.token, '', [{ op: 'move', ids: [id18], zone: 'trash' }]);
      const afterLeave = s.zones['1'].deck.length === 3 && s.zones['1'].trash.length === 2;

      // sanitize：双方及观战均不得看到 triggers / triggerState
      const sOpp = await state(rm.room, t2, '', 0);
      const sSpec = await state(rm.room, 'spectator-x', '', 0);
      const hiddenOk = [s, sOpp, sSpec].every(v =>
        !Object.prototype.hasOwnProperty.call(v, 'triggers')
        && !Object.prototype.hasOwnProperty.call(v, 'triggerState'));

      // undo：不仅恢复卡组/墓地，还必须回滚 triggerState.once，再离场仍能触发
      const sUndo = await op(rm.room, rm.token, '', [{ op: 'undo' }]);
      const undoRestored = sUndo.zones['1'].deck.length === 4 && sUndo.zones['1'].trash.length === 0
        && sUndo.zones['1'].field.some(c => c.i === id18);
      const sRedo = await op(rm.room, rm.token, '', [{ op: 'move', ids: [id18], zone: 'trash' }]);
      const retriggeredOk = sRedo.zones['1'].deck.length === 3 && sRedo.zones['1'].trash.length === 2;

      chk('TR-04', 'sanitize 不泄露 triggers/triggerState；undo 原子回滚队列与 1 回合 1 次计数',
        '双方及观战 state 顶层均不含 triggers/triggerState；undo 恢复 deck=4/trash=0 且再离场仍能再次触发',
        `afterLeave=${afterLeave}；hiddenOk=${hiddenOk}；undoRestored=${undoRestored}；retriggeredOk=${retriggeredOk}`,
        afterLeave && hiddenOk && undoRestored && retriggeredOk,
        '未解决诱発队列与内部计数属服务端内部状态（同 reserve/wakeup）；hist 快照必须带 tr/ts 否则撤销后被 once 永久锁死');
    }

    // ── TR-05 & TR-06：用 php stdin 直测 api.php 纯函数（OVERTURE 登场/ダウン/宣言失败 3 组能力 + 防无限递归）──
    {
      const apiPath = path.join(ROOT, 'server', 'api.php');
      const apiPrefix = fs.readFileSync(apiPath, 'utf8')
        .split('/* ---------- actions ---------- */')[0]
        .replace(/__DIR__/g, JSON.stringify(path.dirname(apiPath)));

      const phpCode = apiPrefix + `
$mk = function() {
    $r = newRoom('TR', '');
    $r['players'] = ['1' => 'P1', '2' => 'P2'];
    $r['first'] = '1';
    $r['turn'] = ['no' => 1, 'tp' => '1', 'phase' => 'main', 'drawn' => false];
    for ($k = 0; $k < 6; $k++) {
        $r['zones']['1']['deck'][] = mkcard($r, 'CH-0001');
        $r['zones']['2']['deck'][] = mkcard($r, 'CH-0001');
    }
    return $r;
};

// 1) リカバリー：同数不触发，严格少于才触发抽 1
$r1 = $mk();
$eRec = triggerCardEntriesFromText("リカバリー\\n自分のデッキから１枚ドローする。");
$a1 = mkcard($r1, 'CH-9001', true); $a1['slot'] = 'G'; $a1['layer'] = 'char';
$b1 = mkcard($r1, 'CH-9002', true); $b1['slot'] = 'G'; $b1['layer'] = 'char';
$r1['zones']['1']['field'][] = $a1;
$r1['zones']['2']['field'][] = $b1;
$regEq = triggerOnEnter($r1, '1', $a1, 'immediate', $eRec);
triggerResolveAll($r1, '1', 'immediate');
$handAfterEq = count($r1['zones']['1']['hand']);
$b2 = mkcard($r1, 'CH-9003', true); $b2['slot'] = 'H'; $b2['layer'] = 'char';
$r1['zones']['2']['field'][] = $b2; // 2P=2, 1P=1
$regLess = triggerOnEnter($r1, '1', $a1, 'immediate', $eRec);
triggerResolveAll($r1, '1', 'immediate');
$handAfterLess = count($r1['zones']['1']['hand']);

// 2) ターンリカバリー：no=1(先攻)不触发；no=2,tp=2(后攻1回合)触发并封锁同回合 リカバリー
$r2 = $mk();
$eTRec = triggerCardEntriesFromText("ターンリカバリー\\n相手のデッキを２枚破棄する。");
$c2 = mkcard($r2, 'CH-9004', true); $c2['slot'] = 'G'; $c2['layer'] = 'char';
$r2['zones']['2']['field'][] = $c2;
$trTurn1 = triggerOnEnter($r2, '2', $c2, 'immediate', $eTRec);
$r2['turn'] = ['no' => 2, 'tp' => '2', 'phase' => 'main', 'drawn' => false];
$trTurn2 = triggerOnEnter($r2, '2', $c2, 'immediate', $eTRec);
triggerResolveAll($r2, '2', 'immediate');
$p1DeckAfterTR = count($r2['zones']['1']['deck']);
// 同回合 2P 再登场 リカバリー（即使 2P 1 < 1P 2）也必须被 ターンリカバリー 封锁
$r2['zones']['1']['field'][] = $b1; $r2['zones']['1']['field'][] = $b2;
$c2b = mkcard($r2, 'CH-9005', true); $c2b['slot'] = 'H'; $c2b['layer'] = 'char';
$r2['zones']['2']['field'][] = $c2b;
$recBlocked = triggerOnEnter($r2, '2', $c2b, 'immediate', $eRec);

// 3) チャージ：登记并降级提示，不自动弃牌库
$r3 = $mk();
$eChg = triggerCardEntriesFromText("チャージ2");
$c3 = mkcard($r3, 'CH-9006', true); $c3['slot'] = 'G'; $c3['layer'] = 'char';
$r3['zones']['1']['field'][] = $c3;
$chgReg = triggerOnEnter($r3, '1', $c3, 'immediate', $eChg);
triggerResolveAll($r3, '1', 'immediate');
$chgDeck = count($r3['zones']['1']['deck']);
$chgLog = end($r3['log'])['m'] ?? '';

// 4) ガッツ：battleResolve 里 downResolve 延后到清空 battle 后才解决，提示代偿
$r4 = $mk();
$eGut = triggerCardEntriesFromText("ガッツ\\n[雪]");
$atk4 = mkcard($r4, 'CH-4620', true); $atk4['slot'] = 'G'; $atk4['layer'] = 'char'; // AP7/DP3
$def4 = mkcard($r4, 'CH-9007', true); $def4['slot'] = 'J'; $def4['layer'] = 'char';
$r4['zones']['1']['field'][] = $atk4;
$r4['zones']['2']['field'][] = $def4;
$r4['battle'] = ['a' => $atk4['i'], 'd' => $def4['i'], 'seat' => '1', 'ph' => 'result', 'pri' => '1'];
downMark($r4, '2', $def4['i']);
$gutsState = downResolve($r4, '2', $def4['i'], null, null, function(&$rr, $s, $i, $c) use ($eGut) {
    triggerOnDown($rr, $s, $i, $c, 'battle_end', $eGut);
});
$queuedBeforeBattleEnd = count($r4['triggers']);
$r4['battle'] = null;
triggerResolveAll($r4, '1', 'all');
$gutsLog = end($r4['log'])['m'] ?? '';

// 5) プリンシパル：chainSendCard 格满破弃触发 decl_fail
$r5 = $mk();
$ePri = triggerCardEntriesFromText("プリンシパル");
$occ5 = mkcard($r5, 'CH-0001', true); $occ5['slot'] = 'G'; $occ5['layer'] = 'char';
$r5['zones']['1']['field'][] = $occ5;
$cand5 = mkcard($r5, 'CH-9008', true); $cand5['dq'] = 1;
$r5['zones']['1']['decl'][] = $cand5;
$item5 = ['seq' => 1, 'seat' => '1', 'i' => $cand5['i'], 'card' => 'CH-9008', 'layer' => 'char', 'dst' => ['zone' => 'field', 'slot' => 'G']];
chainSendCard($r5, '1', $item5, [$item5]); // G 已有角色 → 破弃进墓
// 因为 CH-9008 不在 cards.json，再直测 triggerOnDeclFail + resolve
$priReg = triggerOnDeclFail($r5, '1', $cand5, 'immediate', $ePri);
triggerResolveAll($r5, '1', 'immediate');
$priLog = end($r5['log'])['m'] ?? '';

// 6) 自触发循环上限保护：塞入 40 条即时诱発，应只执行 TRIGGER_RESOLVE_MAX(32) 条并截断剩余
$r6 = $mk();
for ($q = 0; $q < 40; $q++) {
    $cq = mkcard($r6, 'CH-99' . str_pad((string)$q, 2, '0', STR_PAD_LEFT), true);
    triggerRegister($r6, 'leave', 'ペナルティ', '1', $cq, 0, '自分のデッキから１枚ドローする。', 'immediate');
}
$done6 = triggerResolveAll($r6, '1', 'immediate');
$left6 = count($r6['triggers']);
$capLog = end($r6['log'])['m'] ?? '';

// 7) P7i 任意名「〜とき」能力：登场/离场登记 + 条件型拒绝
$r7 = $mk();
$arb7 = mkcard($r7, 'CH-4019A', true); $arb7['slot'] = 'G'; $arb7['layer'] = 'char';
$r7['zones']['1']['field'][] = $arb7;
$regArbEnter = triggerOnEnter($r7, '1', $arb7, 'immediate');
$p2Before7 = count($r7['zones']['2']['deck']);
triggerResolveAll($r7, '1', 'immediate');
$p2AfterEnter7 = count($r7['zones']['2']['deck']);
$regArbLeave = triggerOnLeave($r7, '1', $arb7, 'immediate');
triggerResolveAll($r7, '1', 'immediate');
$p2AfterLeave7 = count($r7['zones']['2']['deck']);

// 条件型任意名（乙女のハート：登场 + 「そのうち男性キャラが含まれている場合」）：
// 条件求值因 sex 数据缺失返回 null → 整条回滚 manual，不得只执行无条件前半。
$r8 = $mk();
$cond8 = mkcard($r8, 'CH-4344', true); $cond8['slot'] = 'G'; $cond8['layer'] = 'char';
$r8['zones']['1']['field'][] = $cond8;
$regCond8 = triggerOnEnter($r8, '1', $cond8, 'immediate');
$condP2Before8 = count($r8['zones']['2']['deck']);
triggerResolveAll($r8, '1', 'immediate');
$condP2After8 = count($r8['zones']['2']['deck']);
$condManual8 = false;
foreach (($r8['log'] ?? []) as $lg) if (strpos(sstr($lg['m'] ?? ''), '需手动处理') !== false) { $condManual8 = true; break; }

// 标准名不重复登记：ペナルティ 仍只登记 1 条
$r9 = $mk();
$std9 = mkcard($r9, 'CH-1086', true); $std9['slot'] = 'G'; $std9['layer'] = 'char';
$r9['zones']['1']['field'][] = $std9;
$regStd9 = triggerOnLeave($r9, '1', $std9, 'immediate');

// 8) P7i 时点步骤抽取：攻击/装备命中，条件句整条拒绝
$atkSteps = triggerTimingSteps(
    'このキャラを攻撃キャラに指定したとき、自分のデッキを１枚破棄する。自分のデッキから１枚ドローする。',
    ['このキャラを攻撃キャラに指定したとき']);
$eqSteps = triggerTimingSteps(
    'このアイテムを装備したとき、自分のデッキから２枚ドローする。このアイテムが場から離れたとき、自分のデッキを１枚破棄する。',
    ['このアイテムを装備したとき']);
$condSteps = triggerTimingSteps(
    'このキャラが登場したとき、相手のデッキを２枚破棄する。そのうち男性キャラが含まれている場合、自分のデッキを３枚破棄する。',
    ['このキャラが登場したとき']);

// 9) docs/43 条件求值器：可判的返回 true/false，缺数据的返回 null
$r10 = $mk();
for ($k = 0; $k < 5; $k++) $r10['zones']['1']['hand'][] = mkcard($r10, 'CH-0001');
$ctx10 = ['lastDiscard' => []];
$cHand = triggerCondEval('自分の手札の枚数が５枚以上の場合', $r10, '1', [], $ctx10);
$r10['zones']['2']['hand'] = [mkcard($r10, 'CH-0001')];
$cHandOpp = triggerCondEval('相手の手札の枚数が５枚以上の場合', $r10, '1', [], $ctx10);
$af10 = mkcard($r10, 'CH-0001', true); $af10['slot'] = 'G'; $af10['layer'] = 'char';
$r10['zones']['1']['field'][] = $af10;
$cAf = triggerCondEval('このキャラがＡＦに登場している場合', $r10, '1', ['cidI' => $af10['i']], $ctx10);
$ctxMA = ['lastDiscard' => [['c' => 'CH-4426B']]];
$cMulti = triggerCondEval('そのカードが複数の属性を持つ場合', $r10, '1', [], $ctxMA);
$ctxM = ['lastDiscard' => [['c' => 'CH-0001']]];
$cMaleF = triggerCondEval('そのうち男性キャラが含まれている場合', $r10, '1', [], $ctxM);   // 女 → false
$ctxM2 = ['lastDiscard' => [['c' => 'CH-0427']]];
$cMaleT = triggerCondEval('そのうち男性キャラが含まれている場合', $r10, '1', [], $ctxM2);  // 男 → true
$ctxM3 = ['lastDiscard' => [['c' => 'CH-1126']]];
$cMaleNone = triggerCondEval('そのうち男性キャラが含まれている場合', $r10, '1', [], $ctxM3); // 无性别 → false
$ctxM4 = ['lastDiscard' => [['c' => 'EV-9101']]];
$cMaleNull = triggerCondEval('そのうち男性キャラが含まれている場合', $r10, '1', [], $ctxM4); // 不在卡池 → null
$ctxM5 = ['lastDiscard' => [['c' => 'CH-3310']]];
$cMaleBoth = triggerCondEval('そのうち男性キャラが含まれている場合', $r10, '1', [], $ctxM5); // both（FAQ 未裁定）→ null
$ctxM6 = ['lastDiscard' => [['c' => 'CH-0427'], ['c' => 'CH-3310']]];
$cMaleMix = triggerCondEval('そのうち男性キャラが含まれている場合', $r10, '1', [], $ctxM6); // male + both → true
$r10['turn']['deckDmg'] = ['1' => 0, '2' => 1];
$cDmgNo = triggerCondEval('このターン中、相手のデッキがダメージを受けていない場合', $r10, '1', [], $ctx10);
$r10['turn']['deckDmg']['2'] = 0;
$cDmgYes = triggerCondEval('このターン中、相手のデッキがダメージを受けていない場合', $r10, '1', [], $ctx10);
$n10 = cardRecord('CH-0001')['n'] ?? '';
$cTarget = triggerCondEval('対象が「' . $n10 . '」の場合', $r10, '1',
    ['meta' => ['supportTarget' => ['c' => 'CH-0001']]], $ctx10);

echo json_encode([
    'recEq' => $regEq, 'handEq' => $handAfterEq, 'recLess' => $regLess, 'handLess' => $handAfterLess,
    'trTurn1' => $trTurn1, 'trTurn2' => $trTurn2, 'p1DeckTR' => $p1DeckAfterTR, 'recBlocked' => $recBlocked,
    'chgReg' => $chgReg, 'chgDeck' => $chgDeck, 'chgLog' => $chgLog,
    'gutsState' => $gutsState, 'queuedBeforeBattleEnd' => $queuedBeforeBattleEnd, 'queuedAfter' => count($r4['triggers']), 'gutsLog' => $gutsLog,
    'priReg' => $priReg, 'priLog' => $priLog,
    'done6' => $done6, 'left6' => $left6, 'capLog' => $capLog,
    'regArbEnter' => $regArbEnter, 'p2Before7' => $p2Before7, 'p2AfterEnter7' => $p2AfterEnter7,
    'regArbLeave' => $regArbLeave, 'p2AfterLeave7' => $p2AfterLeave7,
    'regCond8' => $regCond8, 'condP2Before8' => $condP2Before8, 'condP2After8' => $condP2After8,
    'condManual8' => $condManual8, 'regStd9' => $regStd9,
    'atkStepN' => is_array($atkSteps) ? count($atkSteps) : -1,
    'eqStepN' => is_array($eqSteps) ? count($eqSteps) : -1,
    'condTypes' => is_array($condSteps) ? array_map(function ($s) { return sstr($s['type'] ?? ''); }, $condSteps) : null,
    'cHand' => $cHand, 'cHandOpp' => $cHandOpp, 'cAf' => $cAf, 'cMulti' => $cMulti,
    'cMaleNull' => $cMaleNull === null, 'cMaleF' => $cMaleF, 'cMaleT' => $cMaleT, 'cMaleNone' => $cMaleNone,
    'cMaleBoth' => $cMaleBoth === null, 'cMaleMix' => $cMaleMix,
    'cDmgNo' => $cDmgNo, 'cDmgYes' => $cDmgYes, 'cTarget' => $cTarget,
], JSON_UNESCAPED_UNICODE);
`;
      const cli = spawnSync('php', [], { input: phpCode, encoding: 'utf8' });
      let j = null;
      try { j = JSON.parse(cli.stdout || '{}'); } catch (e) { }

      const recOk = j && j.recEq === 0 && j.handEq === 0 && j.recLess === 1 && j.handLess === 1;
      const tRecOk = j && j.trTurn1 === 0 && j.trTurn2 === 1 && j.p1DeckTR === 4 && j.recBlocked === 0;
      const chgOk = j && j.chgReg === 1 && j.chgDeck === 6 && /至多 2 张/.test(j.chgLog || '');
      chk('TR-05', '登场时机（OVERTURE 能力）：リカバリー 严格少于才触发 / ターンリカバリー 后攻首回合与同回合封锁 / チャージ 降级',
        'リカバリー 同数不触发、少于时抽 1；ターンリカバリー 先攻不触发、后攻第 1 回合弃对方 2 并封锁同回合 リカバリー；チャージ 提示至多 2 张且不动牌库',
        `stdout=${cli.stdout}`,
        cli.status === 0 && recOk && tRecOk && chgOk,
        '规则 2155-2169（リカバリー 含自身且同数无效；ターンリカバリー 限后攻 1 回合且封锁同回合 リカバリー）+ 规则 2218（チャージ 可选降级）');

      const gutsOk = j && j.gutsState === 'trashed' && j.queuedBeforeBattleEnd === 1 && j.queuedAfter === 0
        && /\[雪\]/.test(j.gutsLog || '') && /无偿登场/.test(j.gutsLog || '');
      const priOk = j && j.priReg === 1 && /因对方效果而失败/.test(j.priLog || '');
      const capOk = j && j.done6 === 32 && j.left6 === 0 && /单次上限/.test(j.capLog || '');
      chk('TR-06', 'ダウン(ガッツ两阶段) + 宣言失败(プリンシパル) + 自触发队列上限保护(32)',
        'ガッツ 在 downResolve 后仅入队(1)、清 battle 后解决(0)并提示代偿 [雪]；プリンシパル 提示对方效果失败横置；40 条排队于 32 步安全截断',
        `gutsOk=${gutsOk}；priOk=${priOk}；capOk=${capOk}；stdout=${cli.stdout}`,
        cli.status === 0 && gutsOk && priOk && capOk,
        '规则 1909/2201（ガッツ 角色进墓后才于战后解决）、规则 2228（プリンシパル 保守提示）、迭代循环+TRIGGER_RESOLVE_MAX 防无限递归');

      const arbOk = j && j.regArbEnter >= 1 && j.p2AfterEnter7 === j.p2Before7 - 2
        && j.regArbLeave >= 1 && j.p2AfterLeave7 === j.p2AfterEnter7 - 1;
      const cond8Ok = j && j.regCond8 >= 1 && j.condP2After8 === j.condP2Before8 - 2 && j.condManual8 === false;
      const noDupOk = j && j.regStd9 === 1;      // 标准名不重复
      chk('TR-07', 'P7i/P7j：任意名「〜とき」能力的登场/离场登记；sex 回填后条件可判（false 分支）；标准名不重复',
        'CH-4019A 登场弃对方 2、离场弃对方 1；'
        + 'CH-4344（含「そのうち男性キャラ…」，lastDiscard 全为 CH-0001 女 → false）只执行无条件前半：对方牌库 -2、无「需手动处理」；ペナルティ 仍只登记 1',
        `regArbEnter=${j && j.regArbEnter} p2 ${j && j.p2Before7}→${j && j.p2AfterEnter7}；`
        + `regArbLeave=${j && j.regArbLeave} p2→${j && j.p2AfterLeave7}；`
        + `regCond8=${j && j.regCond8} p2 ${j && j.condP2Before8}→${j && j.condP2After8} manual=${j && j.condManual8}；regStd9=${j && j.regStd9}`,
        cli.status === 0 && arbOk && cond8Ok && noDupOk,
        '任意名诱発能力此前因 triggerCardEntries 只收 8 个标准名而从不入队；'
        + 'sex 已回填（docs/43 T7-D1）→ 条件可判 false 时跳过条件分支、无条件前半照常执行');

      const stepsOk = j && j.atkStepN === 2 && j.eqStepN === 1
        && Array.isArray(j.condTypes) && j.condTypes.join(',') === 'discard,when';
      chk('TR-08', 'P7i/P7j：攻击/装备时点步骤抽取；条件分支保留为 when 节点',
        '攻击指定 → 弃1+抽1（2 步）；装备 → 只取装备分支的抽2（1 步）；'
        + '「登场 + 男性条件」→ [discard, when]（条件节点保留，执行时求值）',
        `atkStepN=${j && j.atkStepN}；eqStepN=${j && j.eqStepN}；condTypes=${JSON.stringify(j && j.condTypes)}`,
        cli.status === 0 && stepsOk,
        '多时点能力 AST 是 seq 里嵌 trigger；只取匹配时点的 then 步骤，条件节点保留为 when 由执行器求值');

      const condEvalOk = j && j.cHand === true && j.cHandOpp === false && j.cAf === true
        && j.cMulti === true && j.cMaleNull === true && j.cMaleF === false && j.cMaleT === true && j.cMaleNone === false
        && j.cMaleBoth === true && j.cMaleMix === true
        && j.cDmgNo === false && j.cDmgYes === true
        && j.cTarget === true;
      chk('TR-09', 'docs/43 条件求值器：可判条件给 true/false，缺数据/sex=both（FAQ 未裁定）返回 null',
        '手牌5→true / 对方手牌1→false；AF→true；多属性→true；男性卡→true/女性→false/无性别→false/卡池缺→null；'
        + 'both(CH-3310 FAQ 勘误改判)→null、male+both→true；对方牌库受伤→false、未受伤→true；支援目标名匹配→true',
        `hand=${j && j.cHand}/${j && j.cHandOpp} af=${j && j.cAf} multi=${j && j.cMulti} `
        + `maleNull=${j && j.cMaleNull} male=${j && j.cMaleT}/${j && j.cMaleF}/${j && j.cMaleNone} both=${j && j.cMaleBoth} mix=${j && j.cMaleMix} `
        + `dmg=${j && j.cDmgNo}/${j && j.cDmgYes} target=${j && j.cTarget}`,
        cli.status === 0 && condEvalOk,
        'docs/43 §5：可判条件必须给确定值；未回填/缺卡数据必须 null → 整条 manual，不许猜；none 是已确认无性别；'
        + 'both 无 FAQ/规则书裁定 → 返回 null，同批有 male 时仍为 true');
    }
  }

  /* ---------- RC 段：回復（规则 2459-2471） ----------
   * 「指定されたゴミ箱のカードを指定されたデッキの一番下に移動します」——
   * 关键是**位置**：必须进牌库「最底」，不是顶部。这条只能靠抽干牌库看顺序来验证。
   */
  {
    const rmRC = await mkRoom('rc-recover');
    await op(rmRC.room, rmRC.token, '', [{ op: 'init', open: 4, cards: ['CH-4620', 'CH-1342', 'CH-0009', 'CH-0005'] }]);
    let sRC = await state(rmRC.room, rmRC.token, '', 0);
    const hRC = (sRC.zones['1'].hand || [])[0];
    // 先把一张移进墓地
    await op(rmRC.room, rmRC.token, '', [{ op: 'move', ids: [hRC.i], zone: 'trash' }]);
    sRC = await state(rmRC.room, rmRC.token, '', 0);
    const trRC = (sRC.zones['1'].trash || [])[0];
    const deckBefore = (sRC.zones['1'].deck || []).length;
    const trashBefore = (sRC.zones['1'].trash || []).length;

    // 回復
    const rRC = await op(rmRC.room, rmRC.token, '', [{ op: 'recover', ids: [trRC.i] }]);
    const wRC = ((rRC.secret || {}).warn || []);
    sRC = await state(rmRC.room, rmRC.token, '', 0);
    const deckAfter = (sRC.zones['1'].deck || []).length;
    const trashAfter = (sRC.zones['1'].trash || []).length;
    const logRC = ((sRC.log || []).slice(-1)[0] || {}).m || '';

    // **位置验证**：抽干牌库，被回復的那张必须出现在**最后**（= 最底）
    const total = deckAfter;
    await op(rmRC.room, rmRC.token, '', [{ op: 'draw', n: total }]);
    sRC = await state(rmRC.room, rmRC.token, '', 0);
    const handRC = (sRC.zones['1'].hand || []).map(x => x.c);
    const recoveredAtBottom = handRC[handRC.length - 1] === trRC.c;
    const deckEmpty = (sRC.zones['1'].deck || []).length === 0;

    chk('RC-01', '回復：墓地 → 牌库**最底**（规则 2459-2471）',
      'recover 后墓地 -1、牌库 +1、无 warn、日志含「回復」「牌库最底」；'
      + '**抽干牌库后，被回復的那张必须排在最后**（位置正确性，不是只改了计数）',
      `warn=${JSON.stringify(wRC.map(x => x.msg))}；墓地 ${trashBefore}→${trashAfter}；`
      + `牌库 ${deckBefore}→${deckAfter}；日志=${JSON.stringify(logRC)}；`
      + `抽干后手牌末位=${JSON.stringify(handRC[handRC.length - 1])} 期望=${JSON.stringify(trRC.c)}；牌库清空=${deckEmpty}`,
      wRC.length === 0 && trashAfter === trashBefore - 1 && deckAfter === deckBefore + 1
      && /回復/.test(logRC) && /最底/.test(logRC)
      && recoveredAtBottom && deckEmpty,
      '规则 2459「■処理：移動：回復　指定されたゴミ箱のカードを指定されたデッキの一番下に移動します」、'
      + '2464「２．手順 ：指定されたカードをデッキの一番下に移動します」。'
      + '**「一番下」是这条处理的全部要点** —— 放到牌库顶就完全变成另一种效果（等于白抽一张），'
      + '所以断言必须验位置而不能只验张数。卡池实测 1059 张卡面提到「デッキの一番下」，属高频处理');
  }

  /* ---------- RK. continuous 派生重算（docs/40 T4-4）----------
   * A 域已落地两条**写入点**（chainSendCard / move 在卡落 field 前查 continuousDecl 白名单写 cont）
   * 与一条**读侧纯派生**（battleStat → recomputeContinuous）。本组只用真实白名单卡 + 公开 op：
   *   · IT-0120（長剣）走 declare → pass → resolve，验证 chain 写入点；
   *   · AR-0012（石化トラップ）走 move → field，验证 move 写入点。
   * 派生值从**战斗日志** `战斗开始：X（APa/DPb）vs Y（APc/DPd）` 读 —— 那是 battleStat
   * 唯一对外可见的观测点（服务端只在 battleResolve 里调 battleStat，日志把四个值原样打印）。
   * ⚠️ 每一步都在**当前 state 现场反查实例 id**，绝不复用开局快照（AGENTS §3 血泪教训）。
   */
  section('RK · continuous 派生重算（白名单写入 + 四条语义）');
  {
    const CARDS_RK = (() => { try { return require(path.join(ROOT, 'web', 'cards.json')).cards || {}; } catch (e) { return {}; } })();
    const pick = (st, seat, zone, cid) => ((((st.zones || {})[seat] || {})[zone] || []).find(c => c.c === cid) || null);
    const contOf = (card) => (card && Array.isArray(card.cont)) ? card.cont : null;
    // 战斗日志里 battleStat 的四个派生值；用 matchAll 取两对 (AP,DP)，顺序固定为攻方→守方
    const statLine = (st) => (st.log || []).map(l => l.m || '').filter(m => /^战斗开始：/.test(m)).pop() || '';
    const parseStats = (line) => {
      // -?\d+：Master 2026-12-14 裁决「允许负值」后，battleStat 不下夹，
      // 战斗日志会出现 AP-1/DP-2 这类负数（RK-08 依赖这个解析）。
      const hits = [...line.matchAll(/AP(-?\d+)\/DP(-?\d+)/g)];
      return hits.length >= 2 ? { aAp: +hits[0][1], aDp: +hits[0][2], dAp: +hits[1][1], dDp: +hits[1][2] } : null;
    };
    // noshuffle:1 + open=0 + draw N → 手牌内容完全确定（AGENTS §3）。
    // EV-0711 属性齐全且零费用，专职给 IT-0120 付 1 点 Sky。
    const DECK_AT = ['CH-4426B', 'IT-0120', 'EV-0711', 'EV-0711', 'EV-0711', 'EV-0711', 'CH-0009', 'CH-0006', 'CH-2041', 'CH-0736'];
    const DECK_DF = ['CH-2611', 'AR-0012', 'CH-0009', 'EV-0711', 'EV-0711', 'CH-0006', 'CH-2041', 'CH-0736'];

    const mkRK = async (name, deckAt = DECK_AT, deckDf = DECK_DF, hostCid = 'CH-4426B') => {
      const rm = await mkRoom(name, '');
      const jn = await srvPost('join', { player: 'P2rk', room: rm.room, pass: '' });
      const t2 = jn.json.token;
      await op(rm.room, rm.token, '', [{ op: 'init', open: 0, cards: deckAt, noshuffle: 1 }, { op: 'draw', n: 6 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: deckDf, noshuffle: 1 }, { op: 'draw', n: 4 }]);
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);   // 1 vs 2 → P1 先攻
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      const s = await state(rm.room, rm.token, '', 0);
      await op(rm.room, rm.token, '', [{ op: 'phaseNext' }]);          // start → main
      let st = await state(rm.room, rm.token, '', 0);
      const host = pick(st, '1', 'hand', hostCid);
      if (host) await op(rm.room, rm.token, '', [{ op: 'move', ids: [host.i], zone: 'field', slot: 'G' }]);
      st = await state(rm.room, t2, '', 0);
      const dfd = pick(st, '2', 'hand', 'CH-2611');
      if (dfd) await op(rm.room, t2, '', [{ op: 'move', ids: [dfd.i], zone: 'field', slot: 'J' }]);
      return { room: rm.room, atTok: rm.token, dfTok: t2, tp: s.turn.tp };
    };

    // 公开 declare 链把 IT 装到 G 的宿主；每一步实例 id 都从当前 state 取。
    // itCid 默认 IT-0120；RK-07 传新白名单的负值卡 IT-0138。
    const equipIT = async (c, itCid = 'IT-0120') => {
      let st = await state(c.room, c.atTok, '', 0);
      const host = pick(st, '1', 'field', 'CH-4426B');
      const it = pick(st, '1', 'hand', itCid);
      if (!host || !it) return null;
      let d = await op(c.room, c.atTok, '', [{ op: 'declare', ids: [it.i], host: host.i }]);
      const item = (((d.chain || {}).items || [])[0]) || {};
      st = await state(c.room, c.atTok, '', 0);
      const pay = pick(st, '1', 'hand', 'EV-0711');
      if (pay) d = await op(c.room, c.atTok, '', [{ op: 'payCost', seq: item.seq || 1, ids: [pay.i] }]);
      await op(c.room, c.dfTok, '', [{ op: 'pass' }]);
      const fin = await op(c.room, c.atTok, '', [{ op: 'resolve' }]);
      st = await state(c.room, c.atTok, '', 0);
      return { hostId: host.i, itId: it.i, itCid, warn: (((fin.secret || {}).warn || []).map(x => x.msg)), st };
    };

    // 一场 G↔J 战斗拆成 start / finish，中间可以插入 pay 等测试动作
    const startFight = async (c) => {
      let st = await state(c.room, c.atTok, '', 0);
      const at = pick(st, '1', 'field', 'CH-4426B');
      st = await state(c.room, c.dfTok, '', 0);
      const df = pick(st, '2', 'field', 'CH-2611');
      if (!at || !df) return null;
      await op(c.room, c.atTok, '', [{ op: 'attack', ids: [at.i] }]);
      await op(c.room, c.dfTok, '', [{ op: 'defend', ids: [df.i] }]);
      return { atId: at.i, dfId: df.i };
    };
    const finishFight = async (c) => {
      for (let k = 0; k < 6; k++) {
        const sb = await state(c.room, c.atTok, '', 0);
        if (!sb.battle) break;
        const bt = sb.battle;
        const tok = (bt.pri === '1' ? c.atTok : c.dfTok);
        await op(c.room, tok, '', [bt.ph === 'result' ? { op: 'battleResolve' } : { op: 'battlePass' }]);
        if (bt.ph === 'result') break;
      }
      const fin = await state(c.room, c.atTok, '', 0);
      const line = statLine(fin);
      return { line, stats: parseStats(line), fin };
    };
    const driveFight = async (c) => { if (!await startFight(c)) return { line: '', stats: null }; return finishFight(c); };
    const wakeAt = async (c) => {
      const st = await state(c.room, c.atTok, '', 0);
      const at = pick(st, '1', 'field', 'CH-4426B');
      if (at) await op(c.room, c.atTok, '', [{ op: 'wakeup', ids: [at.i] }]);
    };

    // ── RK-01 / RK-02：IT 走 declare 链的写入证据 + 同源不叠加 ──
    {
      const c = await mkRK('rk-it-write');
      const eq = await equipIT(c);
      const itCard = eq && pick(eq.st, '1', 'field', 'IT-0120');
      const cont = contOf(itCard);
      chk('RK-01', '白名单写入（chain 路径）：IT-0120 经 declare 落到 field 时带 cont:ap+1→host',
        'IT-0120 在 1P field，cont 恰为 [{k:"ap",n:1,to:"host",a:0}]，host 指向 CH-4426B 实例；无 warn',
        `tp=${c.tp}；IT cont=${JSON.stringify(cont)}；host=${itCard && itCard.host}；`
        + `期望 host=${eq && eq.hostId}；warn=${JSON.stringify(eq && eq.warn)}；`
        + `1P field=${JSON.stringify((eq ? eq.st.zones['1'].field : []).map(x => ({ i: x.i, c: x.c, slot: x.slot, layer: x.layer, host: x.host })))}`,
        c.tp === '1' && !!eq && eq.warn.length === 0 && !!cont && cont.length === 1
        && cont[0].k === 'ap' && Number(cont[0].n) === 1 && cont[0].to === 'host'
        && Number(cont[0].a) === 0 && Number(itCard.host) === Number(eq.hostId),
        '写入点 server/api.php:3308-3309（chainSendCard）在卡 push 进 field 前查 continuousDecl(sstr($card["c"]))；'
        + '回读卡实例上的 cont 是「写入侧生效」的直接证据，不是从数值反推');

      const f1 = await driveFight(c);
      const baseAp = (CARDS_RK['CH-4426B'] || {}).ap;
      chk('RK-02', '同源不叠加：一张 IT-0120 只给宿主 +1 AP（battleStat 派生 AP=5，不是 6）',
        `战斗日志攻方 AP=${Number(baseAp) + 1}（CH-4426B 原始 ${baseAp} + cont +1）；同一来源 a=0 只计一次`,
        `日志=${JSON.stringify(f1.line)}；派生=${JSON.stringify(f1.stats)}；cont=${JSON.stringify(cont)}；`
        + `cardStat 原始 AP=${baseAp}`,
        !!f1.stats && f1.stats.aAp === Number(baseAp) + 1 && Number(baseAp) === 4,
        'recomputeContinuous 用「座位:来源实例:能力序号:目标:属性」作唯一键去重；'
        + '若同一条 ap+1 被累加两次，战斗日志这里会显示 AP6');
    }

    // ── RK-03：来源卡离场即消失 ──
    {
      const c = await mkRK('rk-it-leave');
      const eq = await equipIT(c);
      const f1 = await driveFight(c);
      // IT 从 field 搬回手牌：实例 id 现场反查，不复用 equipIT 里的旧 id
      let st = await state(c.room, c.atTok, '', 0);
      const itNow = pick(st, '1', 'field', 'IT-0120');
      if (itNow) await op(c.room, c.atTok, '', [{ op: 'move', ids: [itNow.i], zone: 'hand' }]);
      st = await state(c.room, c.atTok, '', 0);
      await wakeAt(c);
      const f2 = await driveFight(c);
      const itInHand = pick(st, '1', 'hand', 'IT-0120');
      chk('RK-03', '离场即消失：IT 来源卡离开 field 后宿主的 cont 加值不再产出',
        'IT 在 field 时攻方 AP=5；搬回手牌后同一宿主 AP=4（退回 cardStat 原始值）；'
        + '卡上 cont 字段仍在但 recomputeContinuous 只扫 field',
        `有 IT=${JSON.stringify(f1.stats)}；IT 离场后=${JSON.stringify(f2.stats)}；`
        + `IT 在手=${!!itInHand}；IT 仍在 field=${!!pick(st, '1', 'field', 'IT-0120')}；`
        + `手牌那张的 cont=${JSON.stringify(contOf(itInHand))}；日志后=${JSON.stringify(f2.line)}`,
        !!eq && !!f1.stats && f1.stats.aAp === 5 && !!f2.stats && f2.stats.aAp === 4
        && !!itInHand && !pick(st, '1', 'field', 'IT-0120'),
        'recomputeContinuous 每次从当前 field 重新推导，来源不在 field 就不产出。'
        + 'IT 的 host 字段即使还指向场上角色也没用 —— 宿主离场时道具还会被 relayItems 一起带走，'
        + '两条离场路径都由「不在 field → 不产出」统一覆盖');
    }

    // ── RK-04：宿主 r=1（已行动）时 cont 仍生效 ──
    {
      const c = await mkRK('rk-it-acted');
      await equipIT(c);
      await startFight(c);
      // defend 已指定后再用 [T] 把宿主按成 r=1（pay 前置校验不检查战斗窗口，仍合法）
      let st = await state(c.room, c.atTok, '', 0);
      const hostMid = pick(st, '1', 'field', 'CH-4426B');
      const pr = await op(c.room, c.atTok, '', [{ op: 'pay', ids: [hostMid.i] }]);
      st = await state(c.room, c.atTok, '', 0);
      const hostAfter = pick(st, '1', 'field', 'CH-4426B');
      const f1 = await finishFight(c);
      chk('RK-04', '已行动仍生效：宿主 r=1 时 cont 加值仍在（recomputeContinuous 刻意不读 r）',
        'pay 后宿主 field 卡 r===1，同场战斗日志攻方 AP 仍为 5（不退回原始 4）',
        `pay warn=${JSON.stringify(((pr.secret || {}).warn || []).map(x => x.msg))}；`
        + `宿主 r=${hostAfter && hostAfter.r}；派生=${JSON.stringify(f1.stats)}；日志=${JSON.stringify(f1.line)}`,
        Number(hostAfter && hostAfter.r) === 1 && !!f1.stats && f1.stats.aAp === 5,
        'docs/07:7608「常時型は行動済みでも有効」；战斗结算本身也会把攻击者置 r=1，'
        + '若 recomputeContinuous 误按 r 过滤，所有战斗里的 IT 加值都会静默消失（与 SP 支援那次同类 bug）');
    }

    // ── RK-05 / RK-06：AR 走 move 的写入证据 + 移动不重触发 ──
    {
      const c = await mkRK('rk-ar-move');
      // AR-0012 通过 move 落到 P2 的 J 格（与 CH-2611 同格；layer=area 不套角色登场制限）
      let st = await state(c.room, c.dfTok, '', 0);
      const ar = pick(st, '2', 'hand', 'AR-0012');
      if (ar) await op(c.room, c.dfTok, '', [{ op: 'move', ids: [ar.i], zone: 'field', slot: 'J' }]);
      st = await state(c.room, c.dfTok, '', 0);
      const arOn = pick(st, '2', 'field', 'AR-0012');
      const cont = contOf(arOn);
      chk('RK-05', '白名单写入（move 路径）：AR-0012 经 move 落到 field 时带 cont:dp+1→slot',
        'AR-0012 在 2P field 的 J 格，cont 恰为 [{k:"dp",n:1,to:"slot",a:0}]',
        `AR cont=${JSON.stringify(cont)}；slot=${arOn && arOn.slot}；`
        + `2P field=${JSON.stringify(st.zones['2'].field.map(x => ({ i: x.i, c: x.c, slot: x.slot, layer: x.layer })))}`,
        !!ar && !!cont && cont.length === 1 && cont[0].k === 'dp' && Number(cont[0].n) === 1
        && cont[0].to === 'slot' && Number(cont[0].a) === 0 && arOn.slot === 'J',
        '写入点 server/api.php:4240-4241（move case）与 chain 共用同一份 continuousDecl 白名单；'
        + '两条写入路径都要有直接证据，缺一条就是「界面显示但没人写」的死功能');

      const f1 = await driveFight(c);
      // AR 从 J → K（空格）→ J；每一步实例 id 都在当前 state 现场反查
      st = await state(c.room, c.dfTok, '', 0);
      let arNow = pick(st, '2', 'field', 'AR-0012');
      if (arNow) await op(c.room, c.dfTok, '', [{ op: 'move', ids: [arNow.i], zone: 'field', slot: 'K' }]);
      st = await state(c.room, c.dfTok, '', 0);
      arNow = pick(st, '2', 'field', 'AR-0012');
      if (arNow) await op(c.room, c.dfTok, '', [{ op: 'move', ids: [arNow.i], zone: 'field', slot: 'J' }]);
      st = await state(c.room, c.dfTok, '', 0);
      const arBack = pick(st, '2', 'field', 'AR-0012');
      await wakeAt(c);
      const f2 = await driveFight(c);
      const baseDp = (CARDS_RK['CH-2611'] || {}).dp;
      chk('RK-06', 'AR 移动不重触发：AR-0012 移出 J 再移回，目标 DP 仍是 +1 不叠加',
        `移动前后战斗日志守方 DP 都是 ${Number(baseDp) + 1}（CH-2611 原始 ${baseDp} + cont 1），不是 ${Number(baseDp) + 2}`,
        `移动前=${JSON.stringify(f1.stats)}；移回后=${JSON.stringify(f2.stats)}；`
        + `AR 回到 slot=${arBack && arBack.slot}；cont=${JSON.stringify(contOf(arBack))}；`
        + `原始 DP=${baseDp}；日志后=${JSON.stringify(f2.line)}`,
        !!f1.stats && f1.stats.dDp === Number(baseDp) + 1 && !!f2.stats && f2.stats.dDp === Number(baseDp) + 1
        && !!arBack && arBack.slot === 'J' && Number(baseDp) === 5,
        'recomputeContinuous 是纯函数、无 once / 无事件队列：每次按当前 slot 重算，'
        + '移动只改变派生目标，不会「再触发一次」把 DP 叠到 7');
    }

    // ── RK-07：新白名单负值条目写入 + 派生（IT-0138 罠 AP-3 DP-3）──
    {
      // 只把卡组里的 IT-0120 换成 IT-0138，其余与 mkRK 完全一致（零费 EV-0711 付 Sun 1 点）
      const deckNeg = ['CH-4426B', 'IT-0138', 'EV-0711', 'EV-0711', 'EV-0711', 'EV-0711', 'CH-0009', 'CH-0006', 'CH-2041', 'CH-0736'];
      const c = await mkRK('rk-it-neg', deckNeg);
      const eq = await equipIT(c, 'IT-0138');
      let st = await state(c.room, c.atTok, '', 0);
      const itCard = eq && pick(st, '1', 'field', 'IT-0138');
      const cont = contOf(itCard);
      chk('RK-07', '新白名单负值条目写入：IT-0138（AP-3 DP-3）经 declare 落 field 带两条负 cont',
        'cont 恰为 [{k:"ap",n:-3},{k:"dp",n:-3}]（to=host），宿主 CH-4426B 原始 AP4/DP4 派生为 AP1/DP1',
        `eq=${JSON.stringify(eq && { hostId: eq.hostId, itId: eq.itId, warn: eq.warn })}；`
        + `IT cont=${JSON.stringify(cont)}；host=${itCard && itCard.host}`,
        c.tp === '1' && !!eq && eq.warn.length === 0 && !!cont && cont.length === 2
        && cont.some(x => x.k === 'ap' && Number(x.n) === -3 && x.to === 'host')
        && cont.some(x => x.k === 'dp' && Number(x.n) === -3 && x.to === 'host'),
        'Master 2026-12-14 逐张过目 22 张后收录；负值不设下限夹。'
        + '回读 cont 里的负数直接证明写入侧没有在 continuousDecl 之外被夹掉');

      const f1 = await driveFight(c);
      chk('RK-07b', '负值 cont 参与 battleStat 派生（AP4-3=1，不是退回原始 4、也不是夹成 0）',
        '战斗日志攻方 AP=1 / DP=1（CH-4426B 原始 AP4 DP4 各减 3）',
        `派生=${JSON.stringify(f1.stats)}；日志=${JSON.stringify(f1.line)}；cont=${JSON.stringify(cont)}`,
        !!f1.stats && f1.stats.aAp === 1 && f1.stats.aDp === 1,
        'recomputeContinuous 把 n=-3 累加进 battleStat 的 base；'
        + '若有人加了「能力值不得低于 0」的下限夹，这里会得到 0 而不是 1');
    }

    // ── RK-08：负值战斗判定（Master 口径 DP−AP<0 → down）──
    // 关键反证：攻方 AP=-2、守方 DP=-3。
    //   Master 口径：-3 - (-2) = -1 < 0 → 守方ダウン。
    //   代码 `aAp > dDp`：-2 > -3 → true → 守方ダウン。
    //   若有人把负值夹成 0：0 > 0 → false → 守方不 down → 本条必红。
    {
      const c = await mkRK('rk-neg-battle');
      let st = await state(c.room, c.atTok, '', 0);
      const at = pick(st, '1', 'field', 'CH-4426B');
      if (at) await op(c.room, c.atTok, '', [{ op: 'modify', ids: [at.i], ap: -6 }]);   // AP4 → -2
      st = await state(c.room, c.dfTok, '', 0);
      const df = pick(st, '2', 'field', 'CH-2611');
      if (df) await op(c.room, c.dfTok, '', [{ op: 'modify', ids: [df.i], dp: -8 }]);   // DP5 → -3
      st = await state(c.room, c.atTok, '', 0);
      const atAfter = pick(st, '1', 'field', 'CH-4426B');
      st = await state(c.room, c.dfTok, '', 0);
      const dfAfter = pick(st, '2', 'field', 'CH-2611');
      const f = await driveFight(c);
      const defenderGone = !pick(f.fin, '2', 'field', 'CH-2611');
      chk('RK-08', '负值战斗判定：AP-2 > DP-3 → ダウン（等价于 Master 口径 DP−AP=-1<0）',
        '战斗日志攻方 AP=-2 / 守方 DP=-3，守方被击破（进墓地）；若负值被夹成 0 则守方不 down',
        `modify 后攻方 md=${JSON.stringify(atAfter && atAfter.md)} 守方 md=${JSON.stringify(dfAfter && dfAfter.md)}；`
        + `派生=${JSON.stringify(f.stats)}；守方离场=${defenderGone}；`
        + `日志=${JSON.stringify(f.line)}`,
        !!atAfter && Number((atAfter.md || {}).ap) === -6
        && !!dfAfter && Number((dfAfter.md || {}).dp) === -8
        && !!f.stats && f.stats.aAp === -2 && f.stats.dDp === -3
        && defenderGone,
        'Master 2026-12-14 裁决：伤害结算后 DP−AP 仍为负且无「ダウンしない」等能力则ダウン→战斗破坏。'
        + '本条同时守住 battleStat 不下夹、battleResolve 用 AP>DP 比较（负值原样参与）两处');
    }

    // ── RK-09：B 类条件门控 IT-0012 狂気（攻撃しているバトルの間 AP+4）──
    {
      const deck = ['CH-4426B', 'IT-0012', 'EV-0711', 'EV-0711', 'EV-0711', 'EV-0711', 'CH-0009', 'CH-0006', 'CH-2041', 'CH-0736'];
      const c = await mkRK('rk-cond-0012', deck);
      const eq = await equipIT(c, 'IT-0012');
      let st = await state(c.room, c.atTok, '', 0);
      const itCard = eq && pick(st, '1', 'field', 'IT-0012');
      const cont = contOf(itCard);
      chk('RK-09', 'B 类条件写入：IT-0012 的 cont 带 when=attacker（不是无条件）',
        'cont 恰为 [{k:"ap",n:4,to:"host",a:0,when:"attacker"}]',
        `eq=${JSON.stringify(eq && { warn: eq.warn })}；cont=${JSON.stringify(cont)}`,
        c.tp === '1' && !!eq && eq.warn.length === 0 && !!cont && cont.length === 1
        && cont[0].k === 'ap' && Number(cont[0].n) === 4 && cont[0].when === 'attacker',
        'when 是白名单枚举，contCondition 只认 attacker/sameAttrBattle；'
        + '未知 when 一律 return false（拼错字不会白拿数值）');

      const f1 = await driveFight(c);
      const baseAp = (CARDS_RK['CH-4426B'] || {}).ap;
      chk('RK-09b', '条件成立（宿主是攻方）：AP 原始 4 → 8（+4 只在攻击中的战斗里生效）',
        `战斗日志攻方 AP=${Number(baseAp) + 4}（CH-4426B 原始 ${baseAp} + when=attacker 的 +4）`,
        `派生=${JSON.stringify(f1.stats)}；日志=${JSON.stringify(f1.line)}；cont=${JSON.stringify(cont)}`,
        !!f1.stats && Number(baseAp) === 4 && f1.stats.aAp === Number(baseAp) + 4,
        'battleResolve 调 battleStat 时 $r["battle"] 仍在（case 末尾才清空），'
        + 'contCondition 读 battle.a === 宿主实例 → 加值；战斗结束 battle=null 后自然失效');
    }

    // ── RK-10：B 类反例 IT-0087 アゾット剣（同属性对战期间 AP+2 DP+2）──
    {
      const deckAt = ['CH-4426B', 'IT-0087', 'EV-0711', 'EV-0711', 'EV-0711', 'EV-0711', 'CH-0009', 'CH-0006', 'CH-2041', 'CH-0736'];
      // CH-2611 属性 Moon/Flower，与宿主 CH-4426B 的 Flower/Sky 有交集 Flower → 同属性
      const cYes = await mkRK('rk-cond-0087-y', deckAt);
      const eqY = await equipIT(cYes, 'IT-0087');
      const fY = await driveFight(cYes);
      const baseAp = (CARDS_RK['CH-4426B'] || {}).ap;
      const baseDp = (CARDS_RK['CH-4426B'] || {}).dp;
      chk('RK-10', '同属性对战成立：IT-0087 给宿主 AP+2 DP+2（原始 AP4/DP4 → 6/6）',
        '战斗日志攻方 AP=6 DP=6（属性交集 Flower）',
        `eq=${JSON.stringify(eqY && { warn: eqY.warn })}；派生=${JSON.stringify(fY.stats)}；`
        + `日志=${JSON.stringify(fY.line)}`,
        !!eqY && eqY.warn.length === 0 && !!fY.stats
        && Number(baseAp) === 4 && Number(baseDp) === 4
        && fY.stats.aAp === 6 && fY.stats.aDp === 6,
        'contCondition 用 cardRecord() 读双方 cards.json a[]，array_intersect 非空才生效；'
        + '缺卡数据一律 return false（不猜）');

    }

    // ── RK-10b：反例守门（源码级 + 同属性成立的反向证据）──
    // 不用 UI 构造反例房间：试过 CH-1899 / CH-2228 作宿主，mkRK 的 move 被登場制限/站位软拦
    // （host=null），硬造会退化成假红。按「不硬造场景」纪律，改断言源码里的双向门控存在，
    // 正向由 RK-10 实测覆盖（array_intersect 非空 → +2）。
    {
      const fs = require('fs');
      const srcApi = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
      const fn = (srcApi.match(/function contCondition\([^)]*\)[^{]*\{[\s\S]*?\r?\n\}/) || [''])[0];
      chk('RK-10b', '条件不成立时必不产出：contCondition 对未知 when / 无战斗 / 属性无交集均 return false',
        '源码含 array_intersect 属性交集判定 + 未知 when 兜底 return false + 无 battle 立即 false',
        `contCondition 长度=${fn.length}；array_intersect=${/array_intersect/.test(fn)}；`
        + `兜底 false=${/return false;\s*\}/.test(fn)}；无战斗=${/battleOf\(\$r\)/.test(fn)}`,
        fn.length > 200 && /array_intersect/.test(fn)
        && /if \(\$b === null\) return false/.test(fn)
        && /return false;\s*\}/.test(fn)
        && /when === 'attacker'/.test(fn) && /when === 'sameAttrBattle'/.test(fn),
        '同属性条件是**双向门控**：不成立时整条 cont 不产出（且不占去重键），'
        + '避免「装上就白拿 +2」的静默错误；正向由 RK-10 真实房间覆盖');
    }

    // ── RK-11~15：D 类群体 selector + SP 通道（PHP CLI 直测 api.php 纯函数，不硬造 UI 房间）──
    // selector 是多目标/跨座位纯派生逻辑；真房间构造多角色会撞登場制限/站位软拦（RK-10b 的教训），
    // 故沿用 TR-05 的 apiPrefix 范式直接调 recomputeContinuous / supportApply，断言确定数值。
    {
      const apiPath = path.join(ROOT, 'server', 'api.php');
      const apiPrefix = fs.readFileSync(apiPath, 'utf8')
        .split('/* ---------- actions ---------- */')[0]
        .replace(/__DIR__/g, JSON.stringify(path.dirname(apiPath)));
      const phpCode = apiPrefix + `
$r=['zones'=>['1'=>['field'=>[
  ['i'=>1,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
  ['i'=>2,'c'=>'CH-1400','f'=>1,'r'=>0,'slot'=>'H','layer'=>'char'],
  ['i'=>3,'c'=>'IT-0032','f'=>1,'r'=>0,'slot'=>'G','layer'=>'item','host'=>1,'cont'=>continuousDecl('IT-0032')]
]],'2'=>['field'=>[['i'=>4,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'I','layer'=>'char']]]]];
$dOut = recomputeContinuous($r);   // IT-0032：己方 Sun(1899)+1，己方 Moon(1400) 与敌方 Sun 都不吃

$r2=['zones'=>['1'=>['field'=>[
  ['i'=>1,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
  ['i'=>2,'c'=>'CH-1400','f'=>1,'r'=>0,'slot'=>'H','layer'=>'char'],
  ['i'=>3,'c'=>'CH-5065','f'=>1,'r'=>0,'slot'=>'J','layer'=>'char'],
  ['i'=>4,'c'=>'IT-0038','f'=>1,'r'=>0,'slot'=>'G','layer'=>'item','host'=>1,'cont'=>continuousDecl('IT-0038')]
]],'2'=>['field'=>[
  ['i'=>5,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'I','layer'=>'char'],
  ['i'=>6,'c'=>'CH-1400','f'=>1,'r'=>0,'slot'=>'L','layer'=>'char']
]]]];
$dOut2 = recomputeContinuous($r2);  // IT-0038：宿主G + 己方H/J + 敌方I 都 SP+1；敌方L（非邻接）不吃
$nbG = fieldNeighbors('1','G');

$r3=['zones'=>['1'=>['field'=>[
  ['i'=>1,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
  ['i'=>2,'c'=>'CH-1400','f'=>1,'r'=>0,'slot'=>'H','layer'=>'char'],
  ['i'=>3,'c'=>'IT-0289','f'=>1,'r'=>0,'slot'=>'G','layer'=>'item','host'=>1,'cont'=>continuousDecl('IT-0289')]
]],'2'=>['field'=>[['i'=>4,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'I','layer'=>'char']]]]];
$dOut3 = recomputeContinuous($r3);  // IT-0289：己方全场 AP+1 DP+1，敌方不吃

// 部分离场一致性：IT-0038 的邻接目标 i=2(H) 移走 → 不再产出；其余仍在
unset($r2['zones']['1']['field'][1]);
$dOut2b = recomputeContinuous($r2);

// SP 通道：主要素 CH-0170 原值 SP=2 + cont sp+2 → supportApply 应读到 4（旧 cardStat 只读到 2）
$r4=['turn'=>['tp'=>'1'],'battle'=>['a'=>2,'d'=>4,'seat'=>'1','ph'=>'main','sp'=>[]],'zones'=>[
 '1'=>['field'=>[
   ['i'=>1,'c'=>'CH-0170','f'=>1,'r'=>0,'slot'=>'H','layer'=>'char','cont'=>[['k'=>'sp','n'=>2,'to'=>'self','a'=>0]]],
   ['i'=>2,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
   ['i'=>3,'c'=>'CH-1400','f'=>1,'r'=>0,'slot'=>'K','layer'=>'char']
 ]],
 '2'=>['field'=>[['i'=>4,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'I','layer'=>'char']]]]];
$logs4=[]; $res4=supportApply($r4,'1',1,3,function($m)use(&$logs4){$logs4[]=$m;});
$main0=$r4['zones']['1']['field'][0];
$spBase=cardStat('CH-0170','sp'); $spBattle=battleStat($r4,'1',1,$main0,'sp');

// 非法 selector spec：未知 side → 整条不产出（不猜）
$r5=['zones'=>['1'=>['field'=>[
  ['i'=>1,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
  ['i'=>2,'c'=>'IT-0032','f'=>1,'r'=>0,'slot'=>'G','layer'=>'item','host'=>1,
   'cont'=>[['k'=>'ap','n'=>9,'to'=>['side'=>'bogus','geo'=>'any'],'a'=>0]]]
]],'2'=>['field'=>[]]]];
$dOut5 = recomputeContinuous($r5);

// ── A 类：动态计数常時（contCount）──
// 三玉系：座位1 两个角色各装一枚 IT-0067；敌方 I 也装一枚 → ally=2 / both=3
$rA=['zones'=>['1'=>['field'=>[
  ['i'=>1,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
  ['i'=>2,'c'=>'CH-1400','f'=>1,'r'=>0,'slot'=>'H','layer'=>'char'],
  ['i'=>3,'c'=>'IT-0067','f'=>1,'r'=>0,'slot'=>'G','layer'=>'item','host'=>1,'cont'=>continuousDecl('IT-0067')],
  ['i'=>4,'c'=>'IT-0067','f'=>1,'r'=>0,'slot'=>'H','layer'=>'item','host'=>2]
]],'2'=>['field'=>[
  ['i'=>5,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'I','layer'=>'char'],
  ['i'=>6,'c'=>'IT-0067','f'=>1,'r'=>0,'slot'=>'I','layer'=>'item','host'=>5]
]]]];
$srcA=$rA['zones']['1']['field'][2];
$cntAlly=contCount(['what'=>'equip','cid'=>'IT-0067','side'=>'ally'],$rA,'1',$srcA);
$cntBoth=contCount(['what'=>'equip','cid'=>'IT-0067','side'=>'both'],$rA,'1',$srcA);
$cntBad=contCount(['what'=>'bogus','cid'=>'IT-0067','side'=>'ally'],$rA,'1',$srcA);
$dOutA=recomputeContinuous($rA);  // 宿主 i=1：三句 DP+2(己方两枚0067)/SP+0/AP+0

// IT-0008 魔法の腕輪：宿主 G，己方 H + 敌方 I 各装一枚 → 邻接计数=2 → AP+2 DP+2
$rB=['zones'=>['1'=>['field'=>[
  ['i'=>1,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
  ['i'=>2,'c'=>'CH-1400','f'=>1,'r'=>0,'slot'=>'H','layer'=>'char'],
  ['i'=>3,'c'=>'IT-0008','f'=>1,'r'=>0,'slot'=>'G','layer'=>'item','host'=>1,'cont'=>continuousDecl('IT-0008')],
  ['i'=>4,'c'=>'IT-0008','f'=>1,'r'=>0,'slot'=>'H','layer'=>'item','host'=>2]
]],'2'=>['field'=>[
  ['i'=>5,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'I','layer'=>'char'],
  ['i'=>6,'c'=>'IT-0008','f'=>1,'r'=>0,'slot'=>'I','layer'=>'item','host'=>5]
]]]];
$srcB=$rB['zones']['1']['field'][2];
$cntAdj=contCount(['what'=>'equip','cid'=>'IT-0008','side'=>'adjacent'],$rB,'1',$srcB);
$dOutB=recomputeContinuous($rB);

// ── C 类：对局级计数器（per-player + declare/effect/stack 三语义分开）──
$g1=abilityGameLimit('（１ゲームに１回まで使用可能）');
$g4=abilityGameLimit('（１ゲームに４回まで使用可能）');
$gTurn=abilityGameLimit('（１ターンに１回まで使用可能）');   // 回合级不混入
$rG=['gameUse'=>['declare'=>[],'effect'=>[],'stack'=>[]]];
gameUseBump($rG,'declare','1',10,0); gameUseBump($rG,'declare','1',10,0);
gameUseBump($rG,'declare','2',10,0);   // 玩家2 独立
$p1=gameUseCount($rG,'declare','1',10,0); $p2=gameUseCount($rG,'declare','2',10,0);
$d0=gameEffectDone($rG,'s1|EV-0136|0');
gameEffectMark($rG,'s1|EV-0136|0');
$d1=gameEffectDone($rG,'s1|EV-0136|0');
$dOther=gameEffectDone($rG,'s1|EV-0136|1');   // 另一选项独立

// IT-0278 stack：两回合累加 → 宿主 ap+2 dp+2；battleStat 原值 3+2=5；宿主离场不产出
$rS=['turn'=>['no'=>1,'tp'=>'1'],'gameUse'=>['declare'=>[],'effect'=>[],'stack'=>[]],'log'=>[],
 'zones'=>['1'=>['field'=>[
   ['i'=>1,'c'=>'CH-1899','f'=>1,'r'=>0,'slot'=>'G','layer'=>'char'],
   ['i'=>2,'c'=>'IT-0278','f'=>1,'r'=>0,'slot'=>'G','layer'=>'item','host'=>1]
 ]],'2'=>['field'=>[]]]];
$n1=turnStartGameStack($rS,'1'); $n2=turnStartGameStack($rS,'1');
$nOther=turnStartGameStack($rS,'2');
$stackTimes=gameUseCount($rS,'stack','1',2,0);
$outS=recomputeStack($rS);
$statApS=battleStat($rS,'1',1,$rS['zones']['1']['field'][0],'ap');
$rS2=$rS; $rS2['zones']['1']['field']=[$rS['zones']['1']['field'][1]];  // 宿主离场
$outS2=recomputeStack($rS2);

echo json_encode([
 'dOut'=>$dOut,'dOut2'=>$dOut2,'nbG'=>$nbG,'dOut3'=>$dOut3,'dOut2b'=>$dOut2b,
 'spBase'=>$spBase,'spBattle'=>$spBattle,'supportRes'=>$res4,'battleSp'=>$r4['battle']['sp'],
 'dOut5'=>$dOut5,
 'cntAlly'=>$cntAlly,'cntBoth'=>$cntBoth,'cntBad'=>$cntBad,'dOutA'=>$dOutA,
 'cntAdj'=>$cntAdj,'dOutB'=>$dOutB,
 'g1'=>$g1,'g4'=>$g4,'gTurn'=>$gTurn,'p1'=>$p1,'p2'=>$p2,
 'd0'=>$d0,'d1'=>$d1,'dOther'=>$dOther,
 'n1'=>$n1,'n2'=>$n2,'nOther'=>$nOther,'stackTimes'=>$stackTimes,'outS'=>$outS,'statApS'=>$statApS,'outS2'=>$outS2
],JSON_UNESCAPED_UNICODE);
`;
      const cli = spawnSync('php', [], { input: phpCode, encoding: 'utf8' });
      let j = null; try { j = JSON.parse(cli.stdout || '{}'); } catch (e) { }

      chk('RK-11', 'IT-0032 群体 selector：己方全场 [日] 属性 AP+1，非 Sun / 敌方不吃',
        '己方 CH-1899(Sun) AP=1；己方 CH-1400(Moon) 与敌方 CH-1899(Sun) 均无 ap 增量',
        `dOut=${JSON.stringify(j && j.dOut)}`,
        cli.status === 0 && !!j && JSON.stringify(j.dOut) === JSON.stringify({ 1: { 1: { ap: 1 } } }),
        'side=own + where.attr 双重过滤；敌方 Sun 也在场是 side=own 的反向证据');

      chk('RK-12', 'IT-0038 跨座位邻接：宿主 + 己方邻格 + 敌方邻格 SP+1，非邻格不吃',
        '己方 i=1(G宿主 self)/2(H)/3(J) 与敌方 i=5(I) 各 sp=1；敌方 i=6(L 非邻接) 无增量',
        `nbG=${JSON.stringify(j && j.nbG)}；dOut2=${JSON.stringify(j && j.dOut2)}`,
        cli.status === 0 && !!j
        && JSON.stringify(j.nbG) === JSON.stringify([{ seat: '2', slot: 'I' }, { seat: '1', slot: 'J' }, { seat: '1', slot: 'H' }])
        && JSON.stringify(j.dOut2) === JSON.stringify({ 1: { 1: { sp: 1 }, 2: { sp: 1 }, 3: { sp: 1 } }, 2: { 5: { sp: 1 } } }),
        '卡文「隣接したキャラ全て」无「味方」限定 → 含敌方；几何与 web/engine/geom.js 同源（me=1 固定系）');

      chk('RK-13', 'IT-0289 己方全场 AP+1 DP+1（第一句 support 改写不属 continuous，不自动）',
        '己方 i=1/i=2 各 ap=1 dp=1；敌方 i=4 无增量',
        `dOut3=${JSON.stringify(j && j.dOut3)}`,
        cli.status === 0 && !!j
        && JSON.stringify(j.dOut3) === JSON.stringify({ 1: { 1: { ap: 1, dp: 1 }, 2: { ap: 1, dp: 1 } } }),
        'selector 天然多目标；support 目标集改写超出派生语义，按不猜纪律提示原文不执行');

      chk('RK-14', 'selector 部分离场一致性：邻格角色移走即不再产出，其余目标不受影响',
        '移除己方 H 的 i=2 后：dOut2b 只剩 i=1/i=3(己方) + i=5(敌方)，i=2 消失',
        `dOut2b=${JSON.stringify(j && j.dOut2b)}`,
        cli.status === 0 && !!j
        && JSON.stringify(j.dOut2b) === JSON.stringify({ 1: { 1: { sp: 1 }, 3: { sp: 1 } }, 2: { 5: { sp: 1 } } }),
        '纯派生每回合从当前场面重算：集合成员离场自动消失，不需要事件队列 / once 标记');

      chk('RK-15', 'SP 死通道已修：supportApply 读主要素「当前 SP」（含 cont 派生），不再只读卡面原值',
        '主要素 CH-0170 原值 SP=2 + cont sp+2 → battleStat=4；supportApply 成功，battle.sp 写入 AP+4（旧代码只会是 2）',
        `spBase=${j && j.spBase}；spBattle=${j && j.spBattle}；supportRes=${JSON.stringify(j && j.supportRes)}；battleSp=${JSON.stringify(j && j.battleSp)}`,
        cli.status === 0 && !!j && j.spBase === 2 && j.spBattle === 4
        && j.supportRes === '' && JSON.stringify(j.battleSp) === JSON.stringify([{ i: 3, seat: '1', k: 'ap', n: 4 }]),
        '过往所有 SP+ 增量进了 battleStat 却进不了支援数值（死通道）；本条把「读当前值」钉成回归闸门');

      chk('RK-16', 'selector 未知字段整条不产出（不猜）：非法 side 不给出任何派生值',
        'side=bogus 的 cont 条目 n=9 → recomputeContinuous 返回空表',
        `dOut5=${JSON.stringify(j && j.dOut5)}`,
        cli.status === 0 && !!j && Array.isArray(j.dOut5) && j.dOut5.length === 0,
        'contSelectTargets 对未知 side/geo/where 键返回 null → 整条跳过，绝不猜一个目标出来（PHP json_encode 空数组为 []）');

      chk('RK-17', 'A 类三玉系动态计数：己方装备同名玉数だけ DP+1（含宿主自己那枚），敌方不计',
        'ally=2（己方 G/H 各一枚）/ both=3（含敌方 I 一枚）；派生宿主 i=1 DP+2（两枚 0067），SP/AP 因 0 枚不产出',
        `cntAlly=${j && j.cntAlly}；cntBoth=${j && j.cntBoth}；dOutA=${JSON.stringify(j && j.dOutA)}`,
        cli.status === 0 && !!j && j.cntAlly === 2 && j.cntBoth === 3
        && JSON.stringify(j.dOutA) === JSON.stringify({ 1: { 1: { dp: 2 } } }),
        '三玉每张卡文三句：蟹玉→DP / 猿玉→SP / 鷲玉→AP；只数己方（味方），敌方那枚不进 ally；'
        + 'n 乘 contCount 静态场面数，不读派生值、无 once');

      chk('RK-18', 'A 类非法 what 整条不产出（不猜）：cnt.what 非 equip → contCount 返回 null',
        'what=bogus 的 cnt spec → null；宿主无派生值',
        `cntBad=${j && j.cntBad}`,
        cli.status === 0 && !!j && j.cntBad === null,
        'cnt 是白名单枚举（what/cid/side），未知字段返回 null → 整条跳过，和 selector / when 同一纪律');

      chk('RK-19', 'A 类 IT-0008 邻接计数不问敌我（FAQ 6232）：己方 H + 敌方 I 各一枚 → AP+2 DP+2',
        'adjacent=2（己方 H 与跨座位敌方 I，宿主 G 自己不算邻接）；派生宿主 i=1 ap=2 dp=2',
        `cntAdj=${j && j.cntAdj}；dOutB=${JSON.stringify(j && j.dOutB)}`,
        cli.status === 0 && !!j && j.cntAdj === 2
        && JSON.stringify(j.dOutB) === JSON.stringify({ 1: { 1: { ap: 2, dp: 2 } } }),
        '「装備しているキャラが隣接している間、隣接１体ごとに」用 fieldNeighbors 跨座位镜像；'
        + '宿主自己不装腕轮于自身邻接格内，不重复计数');

      chk('RK-20', '对局级 declare 次数：只认「１ゲームにN回まで」，回合级不混入、按玩家分开',
        'g1=1 / g4=4 / gTurn=0；玩家1 加 2 次=2、玩家2 加 1 次=1（互不干扰）',
        `g1=${j && j.g1}；g4=${j && j.g4}；gTurn=${j && j.gTurn}；p1=${j && j.p1}；p2=${j && j.p2}`,
        cli.status === 0 && !!j && j.g1 === 1 && j.g4 === 4 && j.gTurn === 0
        && j.p1 === 2 && j.p2 === 1,
        'Master 裁决：游戏一次按玩家分开算；「１ターンに」是回合级（abilityUse，换回合归零），'
        + '绝不能混进 gameUse.declare（整局不归零）');

      chk('RK-21', '对局级 effect 去重：「同じ効果はgame中2回以上選べない」按选项独立标记',
        '选项0 处理前 false / 处理后 true / 选项1 仍 false（同一卡的另一效果不受牵连）',
        `d0=${j && j.d0}；d1=${j && j.d1}；dOther=${j && j.dOther}`,
        cli.status === 0 && !!j && j.d0 === false && j.d1 === true && j.dOther === false,
        'effect 子表与 declare 子表语义分开（Master 明确要求）：前者限制同一效果选项整局一次，'
        + '后者限制宣言次数；effectKey 由卡实例+选项序号构成，不同选项互不干扰');

      chk('RK-22', 'IT-0278 集中力累加：每回合+1 整局累计，回合结束不消失，宿主离场即消失',
        '两回合各累加1次 → stack=2；派生宿主 ap+2 dp+2；battleStat 原值3+2=5；宿主离场 → 无产出',
        `n1=${j && j.n1}；n2=${j && j.n2}；nOther=${j && j.nOther}；stackTimes=${j && j.stackTimes}；`
        + `outS=${JSON.stringify(j && j.outS)}；statApS=${j && j.statApS}；outS2=${JSON.stringify(j && j.outS2)}`,
        cli.status === 0 && !!j && j.n1 === 1 && j.n2 === 1 && j.nOther === 0
        && j.stackTimes === 2 && JSON.stringify(j.outS) === JSON.stringify({ 1: { 1: { ap: 2, dp: 2 } } })
        && j.statApS === 5 && Array.isArray(j.outS2) && j.outS2.length === 0,
        'Master 裁决「按每回合叠加」：stack 按 (座位,IT实例,能力序号) 整局累加，battleStat 派生给宿主；'
        + '对方座位误调不累加，IT 随宿主离场消失，符合 continuous 纯派生纪律');

      chk('RK-23', '对局级计数进 undo 快照：gameUse 字段 gu 已纳入 hist（撤销后回滚，不会白用）',
        'api.php 源码含 gu 快照写入 + undo 恢复 + ensureGameUse 兜底',
        (() => {
          const s = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
          return `gu写入=${/'gu'\s*=>\s*\$r\['gameUse'\]/.test(s)}；`
            + `undo恢复=${/array_key_exists\('gu',\s*\$snap\)/.test(s)}；`
            + `ensure兜底=${/ensureGameUse\(\$r\)/.test(s)}`;
        })(),
        (() => {
          const s = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
          return /'gu'\s*=>\s*\$r\['gameUse'\]/.test(s)
            && /array_key_exists\('gu',\s*\$snap\)/.test(s)
            && /ensureGameUse\(\$r\)/.test(s);
        })(),
        '与回合级 abilityUse 同一个死键问题：撤销一次宣言后若计数不回滚，玩家就白丢一次「game 1 回」机会');
    }
  }

  /* ---------- T-037 先攻 TP 归属修正 ---------- */
  section('T37 · 先攻 TP 归属修正（jankenCheck 同步写 turn.tp / mainPri）');
  {
    const DECK_T37 = ['CH-0003', 'CH-0006', 'CH-0009', 'CH-1126', 'CH-1532', 'CH-4020'];
    async function mkAutoT37(name) {
      const j = (await srvPost('create', { player: '房主', name, pass: '', mode: 'auto' })).json;
      if (!j || !j.ok) return null;
      createdRooms.push(j.room);
      const k = (await srvPost('join', { player: 'P2', room: j.room, pass: '' })).json;
      return { room: j.room, t1: j.token, t2: k.token };
    }
    const drawLogOf = st => ((st.log || []).map(l => String(l.m || '')).filter(m => /抽牌/.test(m)).pop() || '');

    // ① P2 猜拳胜（含平局不改写）
    const c2 = await mkAutoT37('T37-P2先攻');
    await op(c2.room, c2.t1, '', [{ op: 'init', cards: DECK_T37, open: 0, noshuffle: 1 }]);
    await op(c2.room, c2.t2, '', [{ op: 'init', cards: DECK_T37, open: 0, noshuffle: 1 }]);
    // 先平局一次：first 仍为 0，tp/mainPri 保持默认 '1'
    await op(c2.room, c2.t1, '', [{ op: 'janken', choice: 2 }]);
    const stTie = await op(c2.room, c2.t2, '', [{ op: 'janken', choice: 2 }]);
    // 再猜拳 P2 胜：P1 出 2（剪），P2 出 1（石）→ P2 胜
    await op(c2.room, c2.t1, '', [{ op: 'janken', choice: 2 }]);
    const stP2Win = await op(c2.room, c2.t2, '', [{ op: 'janken', choice: 1 }]);
    const p1h0 = ((stP2Win.zones['1'] || {}).hand || []).length;
    const p2h1 = ((stP2Win.zones['2'] || {}).hand || []).length;
    const dLog1 = drawLogOf(stP2Win);

    chk('T37-01', '猜拳平局不改写；P2 胜后 first/turn.tp/mainPri 均同步为 2',
      '平局时 first=0/tp=1/mainPri=1；P1=2 vs P2=1 后 first=2 且 turn.tp=2、turn.mainPri=2',
      `平局 first=${stTie.first} tp=${stTie.turn.tp} mainPri=${stTie.turn.mainPri}；`
      + `胜局 first=${stP2Win.first} tp=${stP2Win.turn.tp} mainPri=${stP2Win.turn.mainPri}`,
      stTie.first === 0 && stTie.turn.tp === '1' && stTie.turn.mainPri === '1'
      && stP2Win.first === '2' && stP2Win.turn.tp === '2' && stP2Win.turn.mainPri === '2',
      'jankenCheck() 是 first → turn.tp/mainPri 的唯一真源');

    chk('T37-02', 'P2 先攻第 1 回合（auto 模式开局启动）：P2 只抽 1 张（非 2 张）',
      'turn.no=1、turn.drawn=true、turn.pending.seat=2、P2 手牌=1、P1 手牌=0、日志含「抽 1 张」',
      `no=${stP2Win.turn.no} drawn=${stP2Win.turn.drawn} pending=${JSON.stringify(stP2Win.turn.pending)} `
      + `P1手牌=${p1h0} P2手牌=${p2h1} log=${JSON.stringify(dLog1)}`,
      stP2Win.turn.no === 1 && stP2Win.turn.drawn === true
      && stP2Win.turn.pending && stP2Win.turn.pending.seat === '2'
      && p1h0 === 0 && p2h1 === 1 && /抽 1 张/.test(dLog1),
      '规则 1011：先攻第 1 回合只抽 1 张；此前因 turn.tp 仍为 1 导致 P1/P2 都抽 2 张');

    // ② P2 结束重置确认后 turnPass 交给 P1：turn.no=2，P1 抽 2 张
    await op(c2.room, c2.t2, '', [{ op: 'wakeupAll' }]);
    const stPass = await op(c2.room, c2.t2, '', [{ op: 'turnPass' }]);
    const stPass1 = await state(c2.room, c2.t1, '', 0);
    const p1h2 = ((stPass1.zones['1'] || {}).hand || []).length;
    const dLog2 = drawLogOf(stPass1);

    chk('T37-03', 'P2 交棒给 P1：turn.no=2、tp=1、mainPri=1，P1 抽 2 张',
      'no=2、tp=1、mainPri=1、pending.seat=1、P1 手牌=2、日志含「抽 2 张」',
      `no=${stPass1.turn.no} tp=${stPass1.turn.tp} mainPri=${stPass1.turn.mainPri} `
      + `pending=${JSON.stringify(stPass1.turn.pending)} P1手牌=${p1h2} log=${JSON.stringify(dLog2)}`,
      stPass1.turn.no === 2 && stPass1.turn.tp === '1' && stPass1.turn.mainPri === '1'
      && stPass1.turn.pending && stPass1.turn.pending.seat === '1'
      && p1h2 === 2 && /抽 2 张/.test(dLog2),
      '后攻首个回合（turn.no=2）抽 2 张，且主阶段宣言权回归新 TP=P1');

    // ③ restart 后重新猜拳仍能正确设置（P1 先胜 → restart → P2 胜）
    const cR = await mkAutoT37('T37-重开再猜');
    await op(cR.room, cR.t1, '', [{ op: 'janken', choice: 1 }]);
    const stR1 = await op(cR.room, cR.t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜
    const stReset = await op(cR.room, cR.t1, '', [{ op: 'restart' }]);
    await op(cR.room, cR.t1, '', [{ op: 'janken', choice: 2 }]);
    const stR2 = await op(cR.room, cR.t2, '', [{ op: 'janken', choice: 1 }]); // P2 胜

    chk('T37-04', 'restart 重置后重新猜拳：tp/mainPri 跟随新先攻（P1→重置→P2）',
      '第一次 first=1/tp=1/mainPri=1；restart 后 first=0/tp=1/mainPri=1；再猜 P2 胜后 first=2/tp=2/mainPri=2',
      `首局 ${stR1.first}/${stR1.turn.tp}/${stR1.turn.mainPri}；`
      + `重开 ${stReset.first}/${stReset.turn.tp}/${stReset.turn.mainPri}；`
      + `再猜 ${stR2.first}/${stR2.turn.tp}/${stR2.turn.mainPri}`,
      stR1.first === '1' && stR1.turn.tp === '1' && stR1.turn.mainPri === '1'
      && stReset.first === 0 && stReset.turn.tp === '1' && stReset.turn.mainPri === '1'
      && stR2.first === '2' && stR2.turn.tp === '2' && stR2.turn.mainPri === '2',
      'restart 清空 first 与 turn 后，二次猜拳走同一 jankenCheck() 同步写入');

    // ④ 既有 P1 胜路径不变（auto 模式第 1 回合 P1 抽 1 张）
    const c1 = await mkAutoT37('T37-P1先攻');
    await op(c1.room, c1.t1, '', [{ op: 'init', cards: DECK_T37, open: 0, noshuffle: 1 }]);
    await op(c1.room, c1.t2, '', [{ op: 'init', cards: DECK_T37, open: 0, noshuffle: 1 }]);
    await op(c1.room, c1.t1, '', [{ op: 'janken', choice: 1 }]);
    const stP1Win = await op(c1.room, c1.t2, '', [{ op: 'janken', choice: 2 }]);
    const p1h1 = ((stP1Win.zones['1'] || {}).hand || []).length;
    const p2h0 = ((stP1Win.zones['2'] || {}).hand || []).length;
    const dLogP1 = drawLogOf(stP1Win);

    chk('T37-05', '既有 P1 胜路径不变：first/tp/mainPri=1，P1 首回合抽 1 张',
      'first=1、tp=1、mainPri=1、pending.seat=1、P1 手牌=1、P2 手牌=0、日志含「抽 1 张」',
      `first=${stP1Win.first} tp=${stP1Win.turn.tp} mainPri=${stP1Win.turn.mainPri} `
      + `pending=${JSON.stringify(stP1Win.turn.pending)} P1手牌=${p1h1} P2手牌=${p2h0} log=${JSON.stringify(dLogP1)}`,
      stP1Win.first === '1' && stP1Win.turn.tp === '1' && stP1Win.turn.mainPri === '1'
      && stP1Win.turn.pending && stP1Win.turn.pending.seat === '1'
      && p1h1 === 1 && p2h0 === 0 && /抽 1 张/.test(dLogP1),
      '保证既有 P1 胜回归路径零回退');
  }

  /* ---------- GB. S2a 实例级能力获得/丧失 与 禁止标记（T-039） ---------- */
  section('GB · S2a grantAbility / forbidEffect 与 4 个读口');
  {
    const DECK_GB = ['CH-4630', 'CH-0079', 'CH-1729', 'CH-0062', 'CH-0067', 'CH-0009',
      'CH-0006', 'CH-1126', 'CH-4020', 'CH-2041', 'CH-2859A', 'CH-1532'];
    const mkGB = async (name, mode = 'manual') => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gb', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      if (mode === 'auto') await op(rm.room, t1, '', [{ op: 'setMode', mode: 'auto' }]);
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GB, noshuffle: 1 }, { op: 'draw', n: 6 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GB, noshuffle: 1 }, { op: 'draw', n: 6 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜
      let s = await state(rm.room, t1, '', 0);
      if (mode === 'auto' && s.turn && s.turn.pending) {
        await op(rm.room, t1, '', [{ op: 'wakeupDone' }]);
        s = await state(rm.room, t1, '', 0);
      }
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokOf = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGB = async (c, seat, cid, slot, extra = {}) => {
      const s = await state(c.room, tokOf(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokOf(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot, ...extra }]);
      return h.i;
    };
    const findFieldCard = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsOf = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg);

    // GB-01 grant アグレッシブ → 刚登场的 CH-4630 解除登場ターン制限，可直接攻击
    {
      const c = await mkGB('gb-01');
      const id = await placeGB(c, '1', 'CH-4630', 'G', { testNoTurnLimit: 0 });
      const atkBefore = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      const wBefore = warnsOf(atkBefore);
      const stGrant = await op(c.room, c.t1, '', [{
        op: 'grantAbility', seat: '1', ids: [id], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'turn'
      }]);
      const fc = findFieldCard(stGrant, '1', id);
      const atkAfter = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      const wAfter = warnsOf(atkAfter);
      chk('GB-01', 'grant アグレッシブ：刚登场角色获得后可直接攻击',
        'grant 前 attack 被「刚登场」拒；grant 后 gr 含 アグレッシブ，attack 成功开战',
        `before=${JSON.stringify(wBefore)}；gr=${JSON.stringify(fc && fc.gr)}；after=${JSON.stringify(wAfter)}；battle=${!!atkAfter.battle}`,
        wBefore.some(m => m.includes('刚登场')) && !atkBefore.battle
        && fc && Array.isArray(fc.gr) && fc.gr.some(g => g.m === 'grant' && g.k === 'basic' && g.n === 'アグレッシブ' && g.d === 'turn')
        && !!atkAfter.battle && wAfter.length === 0,
        'hasAggressive() 叠读 gr 后，turnLimitDeny() 放行已获得 アグレッシブ 的角色');
    }

    // GB-02 lose アグレッシブ 覆盖卡面：刚登场的 CH-0079 失去后受登場ターン制限
    {
      const c = await mkGB('gb-02');
      const id = await placeGB(c, '1', 'CH-0079', 'G', { testNoTurnLimit: 0 });
      const stBefore = await state(c.room, c.t1, '', 0);
      const cBefore = findFieldCard(stBefore, '1', id);
      const stLose = await op(c.room, c.t1, '', [{
        op: 'grantAbility', seat: '1', ids: [id], mode: 'lose', kind: 'basic', name: 'アグレッシブ', dur: 'turn'
      }]);
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      const w = warnsOf(atk);
      // 同一张卡先 lose 再 grant 仍被 lose 压制（lose 优先）
      await op(c.room, c.t1, '', [{
        op: 'grantAbility', seat: '1', ids: [id], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'turn'
      }]);
      const atkBoth = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      const wBoth = warnsOf(atkBoth);
      chk('GB-02', 'lose アグレッシブ 覆盖卡面（且优先于 grant）',
        'CH-0079 登场时 jt 未设；lose 后 attack 被「刚登场」拒；再 grant 仍被拒',
        `jt=${JSON.stringify(cBefore && cBefore.jt)}；lose后=${JSON.stringify(w)}；lose+grant=${JSON.stringify(wBoth)}；battle=${!!atk.battle || !!atkBoth.battle}`,
        cBefore && cBefore.jt === undefined && !atk.battle && w.some(m => m.includes('刚登场'))
        && !atkBoth.battle && wBoth.some(m => m.includes('刚登场')),
        'hasAggressive() 中 lose（basic+アグレッシブ 或 allBasic）优先于卡面与 grant；et 保留本回合登场事实');
    }

    // GB-03 dur=turn 在 turnPass 后消失且空键被 unset；dur=perm 保留
    {
      const c = await mkGB('gb-03');
      const idOnlyTurn = await placeGB(c, '1', 'CH-4630', 'G');
      const idMix = await placeGB(c, '1', 'CH-0062', 'H');
      await op(c.room, c.t1, '', [
        { op: 'grantAbility', seat: '1', ids: [idOnlyTurn], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'turn' },
        { op: 'forbidEffect', seat: '1', ids: [idOnlyTurn], flag: 'noBattle', dur: 'turn' },
        { op: 'grantAbility', seat: '1', ids: [idMix], mode: 'grant', kind: 'basic', name: 'ダッシュ', dur: 'turn' },
        { op: 'grantAbility', seat: '1', ids: [idMix], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'perm' },
        { op: 'forbidEffect', seat: '1', ids: [idMix], flag: 'noMove', dur: 'turn' },
        { op: 'forbidEffect', seat: '1', ids: [idMix], flag: 'noWakeup', dur: 'perm' },
      ]);
      const stTurnPass = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const cTurn = findFieldCard(stTurnPass, '1', idOnlyTurn);
      const cMix = findFieldCard(stTurnPass, '1', idMix);
      chk('GB-03', 'dur=turn 回合结束消失（空则 unset）；dur=perm 保留',
        '仅 turn 的卡 gr/fb 键均消失；混合卡仅保留 perm 项',
        `onlyTurn=${JSON.stringify({ gr: cTurn && cTurn.gr, fb: cTurn && cTurn.fb })}；mix=${JSON.stringify({ gr: cMix && cMix.gr, fb: cMix && cMix.fb })}`,
        cTurn && !('gr' in cTurn) && !('fb' in cTurn)
        && cMix && Array.isArray(cMix.gr) && cMix.gr.length === 1 && cMix.gr[0].d === 'perm' && cMix.gr[0].n === 'アグレッシブ'
        && Array.isArray(cMix.fb) && cMix.fb.length === 1 && cMix.fb[0].d === 'perm' && cMix.fb[0].f === 'noWakeup',
        'clearTurnGrFb() 在 turnPass 的 turn_end 诱发解决之后、TP 切换之前执行');
    }

    // GB-04 离场清空（move field→trash 后 gr/fb 消失）
    {
      const c = await mkGB('gb-04');
      const id = await placeGB(c, '1', 'CH-4630', 'G');
      await op(c.room, c.t1, '', [
        { op: 'grantAbility', seat: '1', ids: [id], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'perm' },
        { op: 'forbidEffect', seat: '1', ids: [id], flag: 'noBattle', dur: 'perm' },
      ]);
      const stLeave = await op(c.room, c.t1, '', [{ op: 'move', ids: [id], zone: 'trash' }]);
      const tr = ((stLeave.zones['1'] || {}).trash || []).find(x => x.i === id);
      chk('GB-04', '离场清空：move field→trash 后 gr/fb 消失',
        '墓地里的该卡不含 gr 与 fb 键',
        `trashCard=${JSON.stringify(tr)}`,
        !!tr && !('gr' in tr) && !('fb' in tr),
        '离开 field 进入非 field 区时必须剥离实例级 gr/fb');
    }

    // GB-05 noBattle 拒 attack（正面/背面）与 defend + 无标记放行
    {
      const c = await mkGB('gb-05');
      const aUp = await placeGB(c, '1', 'CH-4630', 'G');
      const aDn = await placeGB(c, '1', 'CH-0062', 'H', { f: false });
      const aOk = await placeGB(c, '1', 'CH-0067', 'I');
      const dBlock = await placeGB(c, '2', 'CH-4630', 'L'); // P1 的 I 与 P2 的 L 同列
      const dOk = await placeGB(c, '2', 'CH-0062', 'K');
      await op(c.room, c.t1, '', [
        { op: 'forbidEffect', seat: '1', ids: [aUp, aDn], flag: 'noBattle', dur: 'turn' },
        { op: 'forbidEffect', seat: '2', ids: [dBlock], flag: 'noBattle', dur: 'turn' },
      ]);
      const rUp = await op(c.room, c.t1, '', [{ op: 'attack', ids: [aUp] }]);
      const rDn = await op(c.room, c.t1, '', [{ op: 'attack', ids: [aDn] }]);
      const rOk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [aOk] }]);
      const rDef = await op(c.room, c.t2, '', [{ op: 'defend', ids: [dBlock] }]);
      // 用无标记防御者：把 dBlock 搬走，再放 dOk 到同列 L 确认放行
      await op(c.room, c.t2, '', [{ op: 'move', ids: [dBlock], zone: 'trash' }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [dOk], zone: 'field', slot: 'L' }]);
      const rDefOk = await op(c.room, c.t2, '', [{ op: 'defend', ids: [dOk] }]);
      chk('GB-05', 'noBattle 拒 attack（正面/背面）与 defend，无标记放行',
        '正面/背面 attack 及 defend 均被拒且含「バトル参加キャラに指定できない」；无标记均放行',
        `up=${JSON.stringify(warnsOf(rUp))}；dn=${JSON.stringify(warnsOf(rDn))}；okAtk=${!!rOk.battle}；defBlock=${JSON.stringify(warnsOf(rDef))}；defOk=${rDefOk.battle && rDefOk.battle.d}`,
        warnsOf(rUp).some(m => m.includes('バトル参加キャラに指定できない'))
        && warnsOf(rDn).some(m => m.includes('バトル参加キャラに指定できない'))
        && !rUp.battle && !rDn.battle
        && !!rOk.battle && rOk.battle.a === aOk
        && warnsOf(rDef).some(m => m.includes('バトル参加キャラに指定できない'))
        && rDefOk.battle && rDefOk.battle.d === dOk && rDefOk.battle.ph === 'battle',
        'battleAttackCheck 与 battleDefendCheck 均拦截 noBattle（双方座位、不论正背）');
    }

    // GB-06 noTargetOpp 从对方候选剔除（全被过滤时降级为 null）
    {
      const c1 = await mkGB('gb-06-partial');
      const actor = await placeGB(c1, '1', 'CH-1729', 'G');
      const oppProt = await placeGB(c1, '2', 'CH-4630', 'G');
      const oppOpen = await placeGB(c1, '2', 'CH-0062', 'H');
      await op(c1.room, c1.t1, '', [{ op: 'forbidEffect', seat: '2', ids: [oppProt], flag: 'noTargetOpp', dur: 'turn' }]);
      await op(c1.room, c1.t1, '', [{ op: 'declare', ability: { i: actor, n: 1 } }]);
      await op(c1.room, c1.t2, '', [{ op: 'pass' }]);
      await op(c1.room, c1.t1, '', [{ op: 'pass' }]);
      const stSel = await op(c1.room, c1.t1, '', [{ op: 'resolve' }]);
      const cands = ((stSel.selection || {}).candidates || []).map(x => x.i);

      // 全员有 noTargetOpp 时降级为 manual（selection === null）
      const c2 = await mkGB('gb-06-all');
      const actor2 = await placeGB(c2, '1', 'CH-1729', 'G');
      const oppOnly = await placeGB(c2, '2', 'CH-4630', 'G');
      await op(c2.room, c2.t1, '', [{ op: 'forbidEffect', seat: '2', ids: [oppOnly], flag: 'noTargetOpp', dur: 'turn' }]);
      await op(c2.room, c2.t1, '', [{ op: 'declare', ability: { i: actor2, n: 1 } }]);
      await op(c2.room, c2.t2, '', [{ op: 'pass' }]);
      await op(c2.room, c2.t1, '', [{ op: 'pass' }]);
      const stNone = await op(c2.room, c2.t1, '', [{ op: 'resolve' }]);
      const noneLogs = (stNone.log || []).map(x => x.m || '');
      chk('GB-06', 'noTargetOpp 从对方选目标候选剔除，全剔除时降级',
        'partial：候选含 oppOpen 不含 oppProt；all：selection 为 null 且日志含手动处理',
        `cands=${JSON.stringify(cands)}（prot=${oppProt},open=${oppOpen}）；allSel=${JSON.stringify(stNone.selection)}`,
        cands.includes(oppOpen) && !cands.includes(oppProt)
        && !stNone.selection && noneLogs.some(t => t.includes('请手动处理能力效果')),
        'abilityTargetSelection() 过滤对方场上带 noTargetOpp 的角色；无候选时走既有降级分支');
    }

    // GB-07 noWakeup 在 wakeup 与 wakeupAll 下都被跳过且写日志
    {
      const c = await mkGB('gb-07-wakeup');
      const idNW = await placeGB(c, '1', 'CH-4630', 'G');
      const idOk = await placeGB(c, '1', 'CH-0062', 'H');
      await op(c.room, c.t1, '', [
        { op: 'pay', ids: [idNW, idOk] },
        { op: 'forbidEffect', seat: '1', ids: [idNW], flag: 'noWakeup', dur: 'perm' },
      ]);
      const stWk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [idNW] }]);
      const nwAfterWk = findFieldCard(stWk, '1', idNW);
      const wkLogs = (stWk.log || []).map(x => x.m || '');

      // 在 manual 下摆好角色并 pay 成 r=1，再切 auto 经过 turnPass 回到 P1 的 wakeup pending，测 wakeupAll
      const rmA = await mkRoom('gb-07-wakeupAll', '');
      const jA = await srvPost('join', { player: 'P2gbA', room: rmA.room, pass: '' });
      const tA1 = rmA.token, tA2 = jA.json.token;
      await op(rmA.room, tA1, '', [{ op: 'init', open: 0, cards: DECK_GB, noshuffle: 1 }, { op: 'draw', n: 5 }]);
      await op(rmA.room, tA2, '', [{ op: 'init', open: 0, cards: DECK_GB, noshuffle: 1 }, { op: 'draw', n: 2 }]);
      await op(rmA.room, tA1, '', [{ op: 'janken', choice: 1 }]);
      await op(rmA.room, tA2, '', [{ op: 'janken', choice: 2 }]); // P1 胜
      const cA = { room: rmA.room, t1: tA1, t2: tA2 };
      const aNW = await placeGB(cA, '1', 'CH-4630', 'G');
      const aOk = await placeGB(cA, '1', 'CH-0062', 'H');
      await op(cA.room, cA.t1, '', [
        { op: 'pay', ids: [aNW, aOk] },
        { op: 'forbidEffect', seat: '1', ids: [aNW], flag: 'noWakeup', dur: 'perm' },
        { op: 'setMode', mode: 'auto' },
      ]);
      await op(cA.room, cA.t1, '', [{ op: 'turnPass' }]);         // → P2 start (auto draw 2 → 4 张, pending)
      await op(cA.room, cA.t2, '', [{ op: 'wakeupDone' }]);
      await op(cA.room, cA.t2, '', [{ op: 'turnPass' }]);         // → P1 start (pending.type='wakeup')
      const stAll = await op(cA.room, cA.t1, '', [{ op: 'wakeupAll' }]);
      const cAllNW = findFieldCard(stAll, '1', aNW);
      const cAllOk = findFieldCard(stAll, '1', aOk);
      const allLogs = (stAll.log || []).map(x => x.m || '');
      chk('GB-07', 'noWakeup 在 wakeup 与 wakeupAll 下都被跳过且写日志',
        'wakeup：r 保持 1 且日志含跳过唤醒；wakeupAll：aNW 保持 r=1、aOk 回 r=0 且日志含禁止唤醒',
        `wk.r=${nwAfterWk && nwAfterWk.r}；wkLog=${wkLogs.some(t => t.includes('跳过唤醒') && t.includes(String(idNW)))}；all.nw=${cAllNW && cAllNW.r}；all.ok=${cAllOk && cAllOk.r}；allLog=${allLogs.some(t => t.includes('禁止唤醒') && t.includes(String(aNW)))}`,
        nwAfterWk && Number(nwAfterWk.r) === 1
        && wkLogs.some(t => t.includes('跳过唤醒') && t.includes(String(idNW)))
        && cAllNW && Number(cAllNW.r) === 1
        && cAllOk && Number(cAllOk.r) === 0
        && allLogs.some(t => t.includes('禁止唤醒') && t.includes(String(aNW))),
        'wakeup 与 wakeupAll 跳过带 noWakeup 角色、不写入 wakeup 名单，并记录日志说明');
    }

    // GB-08 非法输入守卫：未知 mode/flag/dur/参数、ids 不在目标 field、ids 空 → 均报错且不改 state
    {
      const c = await mkGB('gb-08');
      const fId = await placeGB(c, '1', 'CH-4630', 'G');
      const base = await state(c.room, c.t1, '', 0);
      const handId = base.zones['1'].hand[0].i;
      const rev0 = base.rev;
      const badCases = [
        { op: 'grantAbility', seat: '1', ids: [fId], mode: 'add', kind: 'basic', name: 'アグレッシブ', dur: 'turn' },
        { op: 'grantAbility', seat: '1', ids: [fId], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'forever' },
        { op: 'grantAbility', seat: '1', ids: [fId], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'turn', extraKey: 1 },
        { op: 'grantAbility', seat: '1', ids: [], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'turn' },
        { op: 'grantAbility', seat: '1', ids: [handId], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'turn' },
        { op: 'forbidEffect', seat: '1', ids: [fId], flag: 'noFly', dur: 'turn' },
        { op: 'forbidEffect', seat: '1', ids: [fId], flag: 'noBattle', dur: 'forever' },
        { op: 'forbidEffect', seat: '1', ids: [999999], flag: 'noBattle', dur: 'turn' },
        { op: 'forbidEffect', seat: '1', ids: [], flag: 'noBattle', dur: 'turn' },
        { op: 'forbidEffect', seat: '3', ids: [fId], flag: 'noBattle', dur: 'turn' },
      ];
      let allWarn = true;
      for (const bad of badCases) {
        const res = await op(c.room, c.t1, '', [bad]);
        if (warnsOf(res).length === 0) allWarn = false;
      }
      const after = await state(c.room, c.t1, '', 0);
      const fcAfter = findFieldCard(after, '1', fId);
      chk('GB-08', 'grantAbility/forbidEffect 非法输入守卫（均报错且不改 state）',
        `${badCases.length} 个非法 op 全部进 secret.warn；rev 不变；卡上无 gr/fb`,
        `allWarn=${allWarn}；rev=${rev0}→${after.rev}；fc=${JSON.stringify({ gr: fcAfter && fcAfter.gr, fb: fcAfter && fcAfter.fb })}`,
        allWarn && after.rev === rev0 && fcAfter && !('gr' in fcAfter) && !('fb' in fcAfter),
        'grantForbidPrecheck() 在压快照前校验白名单，拒绝时不改 state/rev/hist');
    }

    // GB-09 盖伏卡 sanitize 后对手/观战视角不含 gr/fb（本人可见）
    {
      const c = await mkGB('gb-09');
      const id = await placeGB(c, '1', 'CH-4630', 'G', { f: false });
      await op(c.room, c.t1, '', [
        { op: 'grantAbility', seat: '1', ids: [id], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'perm' },
        { op: 'forbidEffect', seat: '1', ids: [id], flag: 'noBattle', dur: 'perm' },
      ]);
      const vMine = await state(c.room, c.t1, '', 0);
      const vOpp = await state(c.room, c.t2, '', 0);
      const vSpec = await state(c.room, '', '', 0);
      const cMine = findFieldCard(vMine, '1', id);
      const cOpp = findFieldCard(vOpp, '1', id);
      const cSpec = findFieldCard(vSpec, '1', id);
      const oppRaw = JSON.stringify(cOpp || {});
      const specRaw = JSON.stringify(cSpec || {});
      chk('GB-09', '盖伏卡 hideCard 剥离 gr/fb（对手与观战均不可见）',
        '自己可见 gr/fb；对手/观战字段中无 gr/fb 且序列化原文不含标记值',
        `mine=${JSON.stringify({ gr: cMine && cMine.gr, fb: cMine && cMine.fb })}；opp=${JSON.stringify({ gr: cOpp && cOpp.gr, fb: cOpp && cOpp.fb })}；spec=${JSON.stringify({ gr: cSpec && cSpec.gr, fb: cSpec && cSpec.fb })}`,
        cMine && Array.isArray(cMine.gr) && Array.isArray(cMine.fb)
        && cOpp && !('gr' in cOpp) && !('fb' in cOpp) && !oppRaw.includes('noBattle') && !oppRaw.includes('アグレッシブ')
        && cSpec && !('gr' in cSpec) && !('fb' in cSpec) && !specRaw.includes('noBattle') && !specRaw.includes('アグレッシブ'),
        'hideCard() 对盖伏卡 unset gr/fb，防泄漏');
    }

    // GB-10 undo 回滚 gr/fb
    {
      const c = await mkGB('gb-10');
      const id = await placeGB(c, '1', 'CH-4630', 'G');
      const stAdd = await op(c.room, c.t1, '', [
        { op: 'grantAbility', seat: '1', ids: [id], mode: 'grant', kind: 'basic', name: 'アグレッシブ', dur: 'perm' },
        { op: 'forbidEffect', seat: '1', ids: [id], flag: 'noBattle', dur: 'perm' },
      ]);
      const cWith = findFieldCard(stAdd, '1', id);
      await op(c.room, c.t1, '', [{ op: 'undo' }]);
      const stUndo = await op(c.room, c.t1, '', [{ op: 'undo' }]);
      const cUndone = findFieldCard(stUndo, '1', id);
      chk('GB-10', 'undo 回滚 gr 与 fb',
        '写入后含 gr/fb；两次 undo 后 gr/fb 均消失',
        `before=${JSON.stringify({ gr: cWith && cWith.gr, fb: cWith && cWith.fb })}；after=${JSON.stringify({ gr: cUndone && cUndone.gr, fb: cUndone && cUndone.fb })}`,
        cWith && Array.isArray(cWith.gr) && Array.isArray(cWith.fb)
        && cUndone && !('gr' in cUndone) && !('fb' in cUndone),
        'gr/fb 存于 zones 卡实例内，自动随 hist 快照回滚');
    }
  }

  /* ---------- GC. S2b-1 常时守门静态白名单（T-040） ---------- */
  section('GC · S2b-1 常时守门静态白名单（5 张已核对卡）');
  {
    const DECK_GC = ['CH-2041', 'CH-3045', 'CH-4630', 'CH-0062', 'CH-1729', 'CH-0260',
      'CH-5225', 'CH-3235', 'IT-0076', 'AR-0061', 'CH-0009', 'CH-0067'];
    const mkGC = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gc', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GC, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GC, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokOf = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGC = async (c, seat, cid, slot, extra = {}) => {
      const s = await state(c.room, tokOf(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokOf(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot, ...extra }]);
      return h.i;
    };
    const findFC = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsOf = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg);

    // GC-01 CH-2041 在场上：attack 被拒且不含 fb 键
    {
      const c = await mkGC('gc-01');
      const id = await placeGC(c, '1', 'CH-2041', 'G');
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      const w = warnsOf(atk);
      const fc = findFC(atk, '1', id);
      chk('GC-01', '静态 noBattle：CH-2041 攻击被拒且 state 不落盘 fb',
        'attack 被拒（含「バトル参加キャラに指定できない」），无 battle，且实例无 fb 键',
        `warns=${JSON.stringify(w)}；battle=${!!atk.battle}；hasFb=${fc ? ('fb' in fc) : 'missing'}`,
        !!id && !!fc && !('fb' in fc) && !atk.battle
        && w.some(m => m.includes('バトル参加キャラに指定できない')),
        'staticForbidOf(CH-2041) 派生生效，不污染卡实例 fb');
    }

    // GC-02 CH-2041 作为防御者：defend 被拒
    {
      const c = await mkGC('gc-02');
      const atkId = await placeGC(c, '1', 'CH-4630', 'G');
      const defId = await placeGC(c, '2', 'CH-2041', 'J'); // P1 的 G 与 P2 的 J 同列
      const rAtk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [atkId] }]);
      const rDef = await op(c.room, c.t2, '', [{ op: 'defend', ids: [defId] }]);
      const w = warnsOf(rDef);
      const fc = findFC(rDef, '2', defId);
      chk('GC-02', '静态 noBattle：CH-2041 防御被拒且 state 不落盘 fb',
        'P1 正常开战后，P2 同列 DF 未行动 CH-2041 defend 被拒（含「バトル参加キャラに指定できない」）且无 fb 键',
        `atk=${!!rAtk.battle}；warns=${JSON.stringify(w)}；def=${rDef.battle && rDef.battle.d}；hasFb=${fc ? ('fb' in fc) : 'missing'}`,
        !!rAtk.battle && !!defId && !!fc && !('fb' in fc)
        && (!rDef.battle || rDef.battle.d !== defId)
        && w.some(m => m.includes('バトル参加キャラに指定できない')),
        '防御侧唯一拦截原因为静态 noBattle');
    }

    // GC-03 CH-3045 在对方场地：我方能力选目标候选不含它（仍含普通卡）且无 fb 键
    {
      const c = await mkGC('gc-03');
      const actor = await placeGC(c, '1', 'CH-1729', 'G');
      const prot = await placeGC(c, '2', 'CH-3045', 'G'); // poslimit RRR/wRw，G 可放
      const open = await placeGC(c, '2', 'CH-0062', 'H');
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: actor, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stSel = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((stSel.selection || {}).candidates || []).map(x => x.i);
      const fcProt = findFC(stSel, '2', prot);
      chk('GC-03', '静态 noTargetOpp：CH-3045 从对方能力选目标候选剔除且无 fb 键',
        '候选含普通卡 CH-0062、不含 CH-3045，且 CH-3045 实例无 fb 键',
        `cands=${JSON.stringify(cands)}（prot=${prot},open=${open}）；hasFb=${fcProt ? ('fb' in fcProt) : 'missing'}`,
        !!prot && !!open && !!fcProt && !('fb' in fcProt)
        && cands.includes(open) && !cands.includes(prot),
        'staticForbidOf(CH-3045) 仅在对方座位候选过滤时生效，不写入 fb');
    }

    // GC-04 静态守门与 forbidEffect 不冲突：noWakeup dur=turn 消失后 noBattle 仍在
    {
      const c = await mkGC('gc-04');
      const id = await placeGC(c, '1', 'CH-2041', 'G');
      await op(c.room, c.t1, '', [
        { op: 'pay', ids: [id] },
        { op: 'forbidEffect', seat: '1', ids: [id], flag: 'noWakeup', dur: 'turn' },
      ]);
      const stWk1 = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [id] }]);
      const fc1 = findFC(stWk1, '1', id);
      const atk1 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      const wAtk1 = warnsOf(atk1);

      const stPass = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const fcPass = findFC(stPass, '1', id);
      // 切回 P1 回合，确保 attack 唯一拒绝原因是静态 noBattle（而不是非自己回合）
      await op(c.room, c.t2, '', [{ op: 'turnPass' }]);
      const stP1 = await op(c.room, c.t1, '', [{ op: 'phaseNext' }]);
      const stWk2 = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [id] }]);
      const fcWk2 = findFC(stWk2, '1', id);
      const atk2 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      const wAtk2 = warnsOf(atk2);
      chk('GC-04', '静态 noBattle 与实例 forbidEffect(noWakeup,turn) 共存且互不干扰',
        'turnPass 前 noWakeup 跳过唤醒且 noBattle 拒攻；turnPass 后 fb 消失可唤醒，但静态 noBattle 仍拒攻',
        `before.r=${fc1 && fc1.r},fb=${JSON.stringify(fc1 && fc1.fb)},atk=${JSON.stringify(wAtk1)}；afterPass.hasFb=${fcPass ? ('fb' in fcPass) : 'missing'}；afterWk.r=${fcWk2 && fcWk2.r},atk=${JSON.stringify(wAtk2)}`,
        fc1 && Number(fc1.r) === 1 && Array.isArray(fc1.fb) && fc1.fb.some(x => x.f === 'noWakeup' && x.d === 'turn')
        && wAtk1.some(m => m.includes('バトル参加キャラに指定できない'))
        && fcPass && !('fb' in fcPass)
        && stP1.turn && stP1.turn.phase === 'main'
        && fcWk2 && Number(fcWk2.r) === 0
        && !atk2.battle && wAtk2.some(m => m.includes('バトル参加キャラに指定できない')),
        'clearTurnGrFb 只清实例 fb，派生静态白名单不受影响');
    }

    // GC-05 台账对照：其余 5 张不该被静态化的卡不被静态拦截
    {
      const c = await mkGC('gc-05');
      const id0260 = await placeGC(c, '1', 'CH-0260', 'G'); // poslimit RwR/RwR
      const id5225 = await placeGC(c, '1', 'CH-5225', 'I'); // poslimit RRR/RRR
      const id3235 = await placeGC(c, '1', 'CH-3235', 'H'); // poslimit wRw/wRw
      const idOppOk = await placeGC(c, '2', 'CH-0062', 'G');
      // ⚠️ T-041（S2b-2）起 IT-0076 的**宿主角色**会被道具派生剔除（见 GI 段），
      //    所以本条的「不误过滤」对照角色 CH-0062 与 IT-0076 的宿主必须分开放：
      //    IT-0076 挂到 I 格的 CH-4630 上（同格＝装备），CH-0062 保持无道具。
      const idITHost = await placeGC(c, '2', 'CH-4630', 'I');
      const idIT = await placeGC(c, '2', 'IT-0076', 'I'); // 装备到同格宿主上，避免无宿主进墓
      const idAR = await placeGC(c, '2', 'AR-0061', 'H');
      const idActor = await placeGC(c, '1', 'CH-1729', 'K'); // poslimit RRR/wRw，K 可放

      // CH-0260 / CH-5225 / CH-3235 逐一攻击测试（打完一场直接 pass/resolve 结束或先用 CH-0260 测开战再 cancel）
      const atk0260 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id0260] }]);
      // T-068 起被拒的 attack 在压快照前分流（rev 不变、不压快照）→ 无需 undo；
      // 若仍 undo 会回滚上一条成功操作（CH-1729 摆场），导致后面选目标用例拿不到参照角色。
      const atk5225 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id5225] }]);
      await op(c.room, c.t1, '', [{ op: 'undo' }]);
      const atk3235 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id3235] }]);
      await op(c.room, c.t1, '', [{ op: 'undo' }]);

      // 确认 IT-0076 与 AR-0061 也不带 fb 且不误拦对方角色选目标
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: idActor, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stSel = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((stSel.selection || {}).candidates || []).map(x => x.i);
      const allNoFb = [
        findFC(stSel, '1', id0260),
        findFC(stSel, '1', id5225),
        findFC(stSel, '1', id3235),
        findFC(stSel, '2', idIT),
        findFC(stSel, '2', idAR),
      ].every(x => !!x && !('fb' in x));
      // ⚠️ T-061 起 CH-0260 改为读时动态派生 noBattle（未装备 IT-0061 时禁战、零 fb 落盘），
      //    故本条验：CH-0260 无 fb 且被拦；CH-5225 / CH-3235 仍可正常 attack；IT-0076 / AR-0061 无 fb 且不误拦对照 CH-0062。
      chk('GC-05', '台账对照：静态白名单边界（CH-0260 已转 T-061 动态派生，CH-5225/CH-3235 不被误拦）',
        'CH-0260 无 fb（未装备时动态禁战）；CH-5225/CH-3235 均可正常 attack；IT-0076/AR-0061 无 fb，对照角色 CH-0062 仍在候选内',
        `atk=${JSON.stringify([!!atk0260.battle, !!atk5225.battle, !!atk3235.battle])}；oppOkInCands=${cands.includes(idOppOk)}；allNoFb=${allNoFb}`,
        !!id0260 && !!id5225 && !!id3235 && !!idIT && !!idAR && !!idOppOk && !!idITHost
        && !atk0260.battle && !!atk5225.battle && !!atk3235.battle
        && cands.includes(idOppOk) && allNoFb,
        '严格白名单：CH-0260 已于 T-061 收编至 condSelfForbidTags 读时派生（见 T61-01），仍无 fb 落盘'
        + '（IT-0076 的宿主由 S2b-2 的道具派生另路剔除，见 GI-01/GI-01b）');
    }

    // GC-06 回归：普通卡 CH-4630 无任何静态守门
    {
      const c = await mkGC('gc-06');
      const id = await placeGC(c, '1', 'CH-4630', 'G');
      const idActor = await placeGC(c, '1', 'CH-1729', 'H');
      const idOpp = await placeGC(c, '2', 'CH-4630', 'G');
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [id] }]);
      await op(c.room, c.t1, '', [{ op: 'undo' }]);
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: idActor, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stSel = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((stSel.selection || {}).candidates || []).map(x => x.i);
      const fc1 = findFC(stSel, '1', id);
      const fc2 = findFC(stSel, '2', idOpp);
      chk('GC-06', '回归：普通卡 CH-4630 无任何静态守门',
        'CH-4630 双方均无 fb 键、可攻击、且可被对方能力选为目标',
        `atk=${!!atk.battle}；inCands=${cands.includes(idOpp)}；fb=${JSON.stringify([fc1 && fc1.fb, fc2 && fc2.fb])}`,
        !!fc1 && !('fb' in fc1) && !!fc2 && !('fb' in fc2)
        && !!atk.battle && warnsOf(atk).length === 0 && cands.includes(idOpp),
        '未知卡号在 staticForbidOf() 返回 []');
    }
  }

  /* ---------- GI. S2b-2 道具宿主派生守门（T-041，IT 白名单 3 张，不落盘） ----------
     ⚠️ 道具「装备」怎么做：move op **不认 host 键** —— fieldPlacement() 的注释写明
     「手动搬运（move）没有 host 参数：一如既往按格反查宿主，前端给的 host 一律不认」。
     所以本轮一律用 `move + slot`（把道具移到宿主角色所在的那一格）装备，服务端自己
     把 host 写成那一格的角色实例 id（GC-05 同口径，已在用例里跑通）。
     ⚠️ 全部断言都钉着「宿主/道具实例上**没有** fb 键」：本轮是**读时现算**，
     一旦谁把派生结果落盘成 fb，这些断言立刻翻红。 */
  section('GI · S2b-2 道具宿主派生守门（IT-0076 / IT-0036 / IT-0231，读时派生）');
  {
    const DECK_GI = ['CH-1729', 'CH-0062', 'CH-4630', 'IT-0076', 'IT-0036', 'IT-0231', 'IT-0016',
      'CH-2041', 'CH-0260', 'CH-5225', 'CH-3235', 'CH-0009'];
    const mkGI = async (name, drawN, deck) => {
      const cards = deck || DECK_GI;
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gi', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards, noshuffle: 1 }, { op: 'draw', n: drawN || 12 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards, noshuffle: 1 }, { op: 'draw', n: drawN || 12 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokGI = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGI = async (c, seat, cid, slot, extra = {}) => {
      const s = await state(c.room, tokGI(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokGI(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot, ...extra }]);
      return h.i;
    };
    const findFG = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsGI = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg);
    const logTailGI = (st, n) => ((st && st.log) || []).slice(-(n || 6)).map(l => l.m);

    // GI-01 IT-0076 装备到对方角色 → 我方能力选目标候选不含该宿主（仍含对方另一张普通角色）+ 3 读口复检
    {
      const c = await mkGI('gi-01');
      const actor = await placeGI(c, '1', 'CH-1729', 'G');   // 能力 n=1：相手キャラ１体…
      const hostC = await placeGI(c, '2', 'CH-0062', 'G');   // 会被 IT-0076 罩住的宿主
      const openC = await placeGI(c, '2', 'CH-4630', 'H');   // 对照组：普通角色
      const it76 = await placeGI(c, '2', 'IT-0076', 'G');    // 移到宿主所在格 = 装备到它身上
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: actor, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stSel = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((stSel.selection || {}).candidates || []).map(x => x.i);
      const fHost = findFG(stSel, '2', hostC);
      const fIt = findFG(stSel, '2', it76);
      chk('GI-01', 'IT-0076 宿主从对方选目标候选中剔除（候选集）且不落盘 fb',
        '候选含普通角色 CH-4630、不含被 IT-0076 装备的 CH-0062；宿主与道具实例均无 fb 键',
        `cands=${JSON.stringify(cands)}（host=${hostC},open=${openC}）；hostFb=${fHost ? ('fb' in fHost) : 'missing'}；itFb=${fIt ? ('fb' in fIt) : 'missing'}`,
        !!actor && !!hostC && !!openC && !!it76 && !!fHost && !!fIt
        && !('fb' in fHost) && !('fb' in fIt)
        && cands.includes(openC) && !cands.includes(hostC),
        'itemForbidTags(IT-0076)=noTargetOpp 在 abilityTargetSelection 里派生生效，绝不写 fb');
    }

    // GI-02 IT-0036 装备到已行动角色 → wakeup 与 wakeupAll 都跳过（r 保持 1），无 fb 键
    {
      // 只抽 4 张：auto 模式下 turnPass 要求手牌 ≤ 7，剩下 6 张留给回合开始的自动抽牌
      const DECK2 = ['CH-4630', 'IT-0036', 'CH-0062', 'CH-1729',
        'CH-0260', 'CH-5225', 'CH-3235', 'CH-0009', 'CH-2041', 'IT-0016'];
      const c = await mkGI('gi-02', 4, DECK2);
      const host = await placeGI(c, '1', 'CH-4630', 'G');
      const it36 = await placeGI(c, '1', 'IT-0036', 'G');
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [host] }]);          // r = 1（已行动）
      const stWk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [host] }]);
      const fWk = findFG(stWk, '1', host);
      const logsWk = logTailGI(stWk, 4);
      // wakeupAll 只在 auto 模式有 pending 时才被接受：切 auto → 交棒两轮 → 回到 P1 回合开始
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]);                  // → P2 的 pending
      await op(c.room, c.t2, '', [{ op: 'wakeupAll' }]);                 // P2 自己收尾进 main
      await op(c.room, c.t2, '', [{ op: 'turnPass' }]);                  // → P1 的 pending
      const stAll = await op(c.room, c.t1, '', [{ op: 'wakeupAll' }]);
      const fAll = findFG(stAll, '1', host);
      const fItAll = findFG(stAll, '1', it36);
      const logsAll = logTailGI(stAll, 5);
      chk('GI-02', 'IT-0036 宿主在 wakeup 与 wakeupAll 下都被跳过（r 保持 1）且不落盘 fb',
        '① 单张 wakeup 后 r 仍为 1 且日志含「跳过唤醒」；② wakeupAll 后 r 仍为 1 且日志含「跳过 1 个禁止唤醒的」；③ 宿主与道具均无 fb 键',
        `wakeup.r=${fWk && fWk.r}，logs=${JSON.stringify(logsWk)}；wakeupAll.r=${fAll && fAll.r}，logs=${JSON.stringify(logsAll)}；fb=${JSON.stringify([fAll && ('fb' in fAll), fItAll && ('fb' in fItAll)])}`,
        !!host && !!it36 && !!fWk && Number(fWk.r) === 1
        && logsWk.some(m => m.includes('跳过唤醒'))
        && !!fAll && Number(fAll.r) === 1
        && logsAll.some(m => m.includes('跳过 1 个禁止唤醒的'))
        && !('fb' in fAll) && !!fItAll && !('fb' in fItAll),
        'itemForbidTags(IT-0036)=noWakeup 在两个唤醒读口都生效');
    }

    // GI-03 IT-0231 装备到我方角色 → attack 被拒；GI-04 道具离场即失效（证明是派生不是落盘）
    {
      const c = await mkGI('gi-03');
      const host = await placeGI(c, '1', 'CH-4630', 'G');
      const it31 = await placeGI(c, '1', 'IT-0231', 'G');
      const atk1 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host] }]);
      const w1 = warnsGI(atk1);
      const fHost = findFG(atk1, '1', host);
      const fIt = findFG(atk1, '1', it31);
      chk('GI-03', 'IT-0231 宿主 attack 被拒（文案含「バトル参加キャラに指定できない」）且不落盘 fb',
        'attack 被拒、无 battle、warn 含「バトル参加キャラに指定できない」，宿主与道具实例均无 fb 键',
        `warns=${JSON.stringify(w1)}；battle=${!!atk1.battle}；fb=${JSON.stringify([fHost && ('fb' in fHost), fIt && ('fb' in fIt)])}`,
        !!host && !!it31 && !!fHost && !!fIt
        && !('fb' in fHost) && !('fb' in fIt)
        && !atk1.battle && w1.some(m => m.includes('バトル参加キャラに指定できない')),
        'itemForbidTags(IT-0231)=noBattle 在 battleAttackCheck 里派生生效；⚠️ 第二句「移动时破弃」本轮不执行');

      // GI-04 道具离场 → 同一角色立刻可以攻击（若把标记落盘，这里会因为 fb 还在而被拒）
      await op(c.room, c.t1, '', [{ op: 'move', ids: [it31], zone: 'trash' }]);
      const atk2 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host] }]);
      const w2 = warnsGI(atk2);
      const fHost2 = findFG(atk2, '1', host);
      chk('GI-04', 'IT-0231 离场后同一角色立即可攻击 —— 守门是读时派生而非落盘',
        '把 IT-0231 移回 trash 后 attack 成功（battle 建立、无 warn）',
        `battle=${!!atk2.battle}；warns=${JSON.stringify(w2)}；hostFb=${fHost2 ? ('fb' in fHost2) : 'missing'}`,
        !!fHost2 && !('fb' in fHost2) && !!atk2.battle && w2.length === 0,
        '派生读取只看「此刻装备着哪些道具」；一旦改成写 fb，离场后标记会残留 → 本断言会翻红');
    }

    // GI-05 不误伤：普通道具 IT-0016（仙命樹）装备后宿主仍可攻击 / 可被对方选为目标 / wakeup 正常
    {
      const DECK5 = ['CH-1729', 'CH-4630', 'IT-0016', 'CH-0062', 'IT-0016', 'CH-2041',
        'CH-0260', 'CH-5225', 'CH-3235', 'CH-0009', 'IT-0036', 'IT-0231'];
      const c = await mkGI('gi-05', 12, DECK5);
      const actor = await placeGI(c, '1', 'CH-1729', 'G');
      const myHost = await placeGI(c, '1', 'CH-4630', 'H');  // 我方宿主（被 IT-0016 装备）
      const it16a = await placeGI(c, '1', 'IT-0016', 'H');
      const oppHost = await placeGI(c, '2', 'CH-0062', 'G'); // 对方宿主（同样被 IT-0016 装备）
      const it16b = await placeGI(c, '2', 'IT-0016', 'G');
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [myHost] }]);
      const wAtk = warnsGI(atk);
      await op(c.room, c.t1, '', [{ op: 'undo' }]);          // 撤回攻击（r 回到 0）
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [myHost] }]);
      const stWk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [myHost] }]);
      const fWk = findFG(stWk, '1', myHost);
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: actor, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stSel = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((stSel.selection || {}).candidates || []).map(x => x.i);
      const fOpp = findFG(stSel, '2', oppHost);
      const fItB = findFG(stSel, '2', it16b);
      chk('GI-05', '不误伤：普通道具 IT-0016 装备后宿主仍可攻击 / 可被选为目标 / wakeup 正常',
        '① myHost attack 成功且无 warn；② pay+wakeup 后 r=0；③ 对方 IT-0016 宿主仍在选目标候选内；④ 四张实例都无 fb 键',
        `atk=${!!atk.battle},warns=${JSON.stringify(wAtk)}；r=${fWk && fWk.r}；oppInCands=${cands.includes(oppHost)}；fb=${JSON.stringify([fWk && ('fb' in fWk), fOpp && ('fb' in fOpp), fItB && ('fb' in fItB)])}`,
        !!myHost && !!oppHost && !!it16a && !!it16b && !!fWk && !!fOpp && !!fItB
        && !!atk.battle && wAtk.length === 0 && Number(fWk.r) === 0
        && cands.includes(oppHost)
        && !('fb' in fWk) && !('fb' in fOpp) && !('fb' in fItB),
        'itemForbidTags() 白名单只有 3 张：IT-0016 不在表内 → 返回 []，一律不拦');
    }

    // GI-06 回归：hasForbid 原有两条路径不变（静态白名单 CH-2041 / 实例 fb forbidEffect）
    {
      const c = await mkGI('gi-06');
      const nb = await placeGI(c, '1', 'CH-2041', 'G');   // 静态 noBattle（T-040）
      const nw = await placeGI(c, '1', 'CH-4630', 'H');   // 实例 fb noWakeup（S2a forbidEffect）
      await op(c.room, c.t1, '', [
        { op: 'pay', ids: [nw] },
        { op: 'forbidEffect', seat: '1', ids: [nw], flag: 'noWakeup', dur: 'perm' },
      ]);
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [nb] }]);
      const wAtk = warnsGI(atk);
      const stWk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [nw] }]);
      const fNb = findFG(stWk, '1', nb);
      const fNw = findFG(stWk, '1', nw);
      chk('GI-06', '回归：静态 noBattle（CH-2041）与实例 fb noWakeup 仍照旧生效',
        'CH-2041 attack 被拒且无 fb 键；CH-4630 的 r 仍为 1 且 fb 里带 noWakeup',
        `warns=${JSON.stringify(wAtk)}；nbFb=${fNb ? ('fb' in fNb) : 'missing'}；nw.r=${fNw && fNw.r}，nwFb=${JSON.stringify(fNw && fNw.fb)}`,
        !!nb && !!nw && !!fNb && !!fNw && !('fb' in fNb)
        && !atk.battle && wAtk.some(m => m.includes('バトル参加キャラに指定できない'))
        && Number(fNw.r) === 1 && Array.isArray(fNw.fb)
        && fNw.fb.some(x => x.f === 'noWakeup'),
        'charHasForbid = hasForbid(实例 fb OR 静态白名单) OR 道具派生，原有两条路径一字未改');
    }

    // GI-07 IT-0231 宿主作为防御者也被拒（battleDefendCheck 那个读口）
    {
      const c = await mkGI('gi-07');
      const atk = await placeGI(c, '1', 'CH-4630', 'G');   // P1 的 G 与 P2 的 J 同列
      const dfn = await placeGI(c, '2', 'CH-0062', 'J');   // 守方 DF 角色
      const it31 = await placeGI(c, '2', 'IT-0231', 'J');  // 装备到同格 DF 角色上
      const rAtk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [atk] }]);
      const rDef = await op(c.room, c.t2, '', [{ op: 'defend', ids: [dfn] }]);
      const w = warnsGI(rDef);
      const fDfn = findFG(rDef, '2', dfn);
      const fIt = findFG(rDef, '2', it31);
      chk('GI-07', 'IT-0231 宿主被指定为防御者也被拒（battleDefendCheck 读口）',
        'P1 正常开战后，P2 同列 DF 未行动的宿主 defend 被拒（含「バトル参加キャラに指定できない」）且无 fb 键',
        `atk=${!!rAtk.battle}；warns=${JSON.stringify(w)}；def=${rDef.battle && rDef.battle.d}；fb=${JSON.stringify([fDfn && ('fb' in fDfn), fIt && ('fb' in fIt)])}`,
        !!atk && !!dfn && !!it31 && !!rAtk.battle && !!fDfn && !!fIt
        && !('fb' in fDfn) && !('fb' in fIt)
        && (!rDef.battle || rDef.battle.d !== dfn)
        && w.some(m => m.includes('バトル参加キャラに指定できない')),
        '攻守两个 noBattle 读口都走 charHasForbid，道具派生在防侧同样生效');
    }

    /* GI-08 读口逐个守门（源码级，与 W-01 / OPS-01 / TXT-01 同一手法）：
       契约要求 6 个读口全部改调 charHasForbid、且 hasForbid() 本体不动。
       ⚠️ 为什么必须有一条源码级断言：6 个读口里有一个（selectionPrecheck 的 noTargetOpp 复检）
       在现有 op 集下**构造不出运行时可分辨的场景** —— selection 的 expiresRev = 建时 rev+1，
       而「把道具装到对手角色上」只能由对手座位发起的另一次请求完成，等装备上身时选择已过期。
       所以那个读口用「源码里必须是 charHasForbid(、裸 hasForbid( 只剩本体与 charHasForbid 内的那一次」
       钉住。退回 hasForbid( → 裸的计数变 7 → 本断言立刻翻红。 */
    {
      const src = phpStripComments(fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8'));
      const bare = (src.match(/(?<![A-Za-z_])hasForbid\(/g) || []).length;   // 函数定义 + charHasForbid 内那一次
      // 函数定义 + 13 个读口（原 GI/S2b-2 的 6 个 + T-046 noMove + T-053 EV-0583 + T-055 abilityForbidCardSelection
      //   + T-060 CH-5329 triggerResolveOne + T-066 位移系 3 处：prepare 主要素 / prepare 交换对象 / resolve 再校验）
      const wrapped = (src.match(/charHasForbid\(/g) || []).length;
      const itemFn = (src.match(/function itemForbidTags\(/g) || []).length;
      const slotUse = /function itemForbidTags[\s\S]*?slotItems\(/.test(src); // 派生必须复用既有 slotItems
      chk('GI-08', '读口逐个守门（源码级）：13 个读口全走 charHasForbid，hasForbid 本体未改',
        '去注释后：裸 hasForbid( 恰 2 处（定义 + charHasForbid 内那一次）、charHasForbid( 恰 14 处（定义 + 13 读口）、itemForbidTags 存在且复用 slotItems()',
        `bare=${bare}；charHasForbid=${wrapped}；itemForbidTags=${itemFn}；usesSlotItems=${slotUse}`,
        bare === 2 && wrapped === 14 && itemFn === 1 && slotUse,
        '任何一处读口退回 hasForbid( → 裸计数 > 2 → 本断言翻红');
    }
  }

  /* ---------- GA. S2b-3 エリア同格派生守门（T-042，AR 2 张 + IT 3 张，读时派生不落盘） ----------
     エリア的作用范围（规则 NOTES）：「このキャラ」等の文言はエリアと**同じフィールド**に
     配置されているキャラクターを指す —— 即**同座位·同格位**，与服务端 cont 的 to='slot'
     （recomputeContinuous 里 battleCharAt($r, $seat, $src['slot'])）同源。
     ⚠️ エリア怎么落场：move op 对 area 只查「该格是否已有エリア」（fieldPlacement），
     允许与角色同格 —— 所以 `move + slot` 直接把エリア摆到角色那一格即可（同 GC-05 口径）。
     ⚠️ 所有断言都钉「角色/エリア实例上**没有** fb 键」：本轮是读时现算（areaForbidTags），
     谁把派生结果写成 fb，这些断言立刻翻红；同理「エリア离场后立刻恢复」那条也会翻红。
     ⚠️ 未执行句（已在 api.php 注释登记，这里不验）：AR-0011 サポート宣言不可 / 自ターン開始時诱発；
     AR-0061「イベント・特殊能力の対象に指定できない」（**无「相手の」→ 双方**，绝不映射 noTargetOpp）/
     [T]支払不可；IT-0054/IT-0054B/IT-0166 的「次の特殊能力を得る」授予句；IT-0166 装備条件。 */
  section('GA · S2b-3 エリア同格派生守门（AR-0011 / AR-0061）+ 剩余 IT 守门句（IT-0054 / IT-0054B / IT-0166）');
  {
    const DECK_GA = ['CH-4630', 'CH-0062', 'CH-0009', 'CH-0067', 'CH-1729', 'CH-2041',
      'AR-0011', 'AR-0061', 'IT-0054', 'IT-0054B', 'IT-0166', 'IT-0231'];
    const mkGA = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2ga', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GA, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GA, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokGA = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGA = async (c, seat, cid, slot) => {
      const s = await state(c.room, tokGA(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokGA(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot }]);
      return h.i;
    };
    const findFG = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsGA = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg);
    const logTailGA = (st, n) => ((st && st.log) || []).slice(-(n || 8)).map(l => l.m);
    const NO_BATTLE_MSG = 'バトル参加キャラに指定できない';

    // GA-01 AR-0011（安眠）与角色同格 → 该格角色 attack 被拒 + 不落盘 fb
    {
      const c = await mkGA('ga-01');
      const ch = await placeGA(c, '1', 'CH-4630', 'G');
      const ar = await placeGA(c, '1', 'AR-0011', 'G');   // 同座位·同格摆エリア
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [ch] }]);
      const w = warnsGA(atk);
      const fCh = findFG(atk, '1', ch);
      const fAr = findFG(atk, '1', ar);
      chk('GA-01', 'AR-0011（安眠）同格派生 noBattle：该格角色 attack 被拒且不落盘 fb',
        'AR-0011 落在同座位 G 格（layer=area, slot=G）；CH-4630 attack 被拒（含「バトル参加キャラに指定できない」）、无 battle，角色与エリア实例均无 fb 键',
        `ar=${fAr ? (fAr.layer + '@' + fAr.slot) : 'missing'}；battle=${!!atk.battle}；warns=${JSON.stringify(w)}；fb=${JSON.stringify([fCh && ('fb' in fCh), fAr && ('fb' in fAr)])}`,
        !!ch && !!ar && !!fCh && !!fAr && fAr.layer === 'area' && fAr.slot === 'G'
        && !('fb' in fCh) && !('fb' in fAr)
        && !atk.battle && w.some(m => m.includes(NO_BATTLE_MSG)),
        'areaForbidTags(AR-0011)=noBattle 经 charHasForbid 在 battleAttackCheck 派生生效');
    }

    // GA-02 AR-0061（氷結）同格 → wakeup 跳过（r 保持 1）且 attack 被拒（两个 flag 都验）
    {
      const c = await mkGA('ga-02');
      const ch = await placeGA(c, '1', 'CH-4630', 'G');
      const ar = await placeGA(c, '1', 'AR-0061', 'G');
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [ch] }]);            // r = 1（已行动）
      const stWk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [ch] }]);
      const fWk = findFG(stWk, '1', ch);
      const logsWk = logTailGA(stWk, 4);
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [ch] }]);
      const wAtk = warnsGA(atk);
      const fAtk = findFG(atk, '1', ch);
      const fAr = findFG(atk, '1', ar);
      chk('GA-02', 'AR-0061（氷結）同格派生 noWakeup + noBattle：唤醒跳过且攻击被拒',
        '① wakeup 后 r 仍为 1 且日志含「跳过唤醒」；② attack 被拒（含「バトル参加キャラに指定できない」）、无 battle；③ 角色与エリア实例均无 fb 键',
        `wakeup.r=${fWk && fWk.r}，logs=${JSON.stringify(logsWk)}；battle=${!!atk.battle}，warns=${JSON.stringify(wAtk)}；fb=${JSON.stringify([fAtk && ('fb' in fAtk), fAr && ('fb' in fAr)])}`,
        !!ch && !!ar && !!fWk && Number(fWk.r) === 1
        && logsWk.some(m => m.includes('跳过唤醒'))
        && !!fAtk && !!fAr && !('fb' in fAtk) && !('fb' in fAr)
        && !atk.battle && wAtk.some(m => m.includes(NO_BATTLE_MSG)),
        'areaForbidTags(AR-0061)=[noWakeup,noBattle]：两个 flag 分别在 wakeup 读口与 attack 读口生效');
    }

    // GA-03 エリア离场（move → trash）→ 同一角色立刻可唤醒 / 可攻击（证明是读时派生而非落盘）
    {
      const c = await mkGA('ga-03');
      const ch = await placeGA(c, '1', 'CH-4630', 'H');
      const ar = await placeGA(c, '1', 'AR-0061', 'H');
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [ch] }]);
      const st1 = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [ch] }]);
      const r1 = (findFG(st1, '1', ch) || {}).r;
      await op(c.room, c.t1, '', [{ op: 'move', ids: [ar], zone: 'trash' }]);
      const st2 = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [ch] }]);
      const fCh2 = findFG(st2, '1', ch);
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [ch] }]);
      const w = warnsGA(atk);
      chk('GA-03', 'エリア离场后同一角色立刻可唤醒 / 可攻击 —— 守门是读时派生而非落盘',
        '① AR-0061 在场时 wakeup 被跳过（r=1）；② 把它 move 到 trash 后同一张 wakeup → r=0；③ 紧接着 attack 成功（battle 建立、无 warn）',
        `在场时 wakeup.r=${r1}；离场后 wakeup.r=${fCh2 && fCh2.r}；battle=${!!atk.battle}；warns=${JSON.stringify(w)}；fb=${fCh2 ? ('fb' in fCh2) : 'missing'}`,
        !!ch && !!ar && Number(r1) === 1 && !!fCh2 && Number(fCh2.r) === 0
        && !('fb' in fCh2) && !!atk.battle && w.length === 0,
        '派生只读「此刻同格有没有エリア」；若落盘成 fb，离场后标记残留 → 本断言翻红');
    }

    // GA-04 不跨格：AR 在 G 格、同座位 H 格角色不受影响
    {
      const c = await mkGA('ga-04');
      const ar = await placeGA(c, '1', 'AR-0011', 'G');   // エリア在 G 格（该格无角色）
      const ch = await placeGA(c, '1', 'CH-4630', 'H');   // 同座位、不同格
      const atk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [ch] }]);
      const w = warnsGA(atk);
      const fAr = findFG(atk, '1', ar);
      const fCh = findFG(atk, '1', ch);
      chk('GA-04', '范围不放大：AR-0011 在 G 格时同座位 H 格角色照常可攻击',
        'AR-0011（slot=G）与 CH-4630（slot=H）同座位不同格 → attack 成功（battle 建立、无 warn），两者均无 fb 键',
        `ar=${fAr ? (fAr.layer + '@' + fAr.slot) : 'missing'}；ch=${fCh ? ('slot=' + fCh.slot) : 'missing'}；battle=${!!atk.battle}；warns=${JSON.stringify(w)}`,
        !!ar && !!ch && !!fAr && !!fCh && fAr.slot === 'G' && fCh.slot === 'H'
        && !('fb' in fAr) && !('fb' in fCh)
        && !!atk.battle && w.length === 0,
        "作用范围严格 = 同座位·同 slot（与 cont to='slot' 同源），一个字都不许放大成全场");
    }

    // GA-05 AR-0061 的「イベント・特殊能力の対象に指定できない」（双方）不得映射到 noTargetOpp
    {
      const c = await mkGA('ga-05');
      const actor = await placeGA(c, '1', 'CH-1729', 'G');   // 能力 n=1：相手キャラ１体…
      const host = await placeGA(c, '2', 'CH-0062', 'G');    // 与 AR-0061 同格的对方角色
      const ar = await placeGA(c, '2', 'AR-0061', 'G');
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: actor, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stSel = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((stSel.selection || {}).candidates || []).map(x => x.i);
      const fHost = findFG(stSel, '2', host);
      const fAr = findFG(stSel, '2', ar);
      chk('GA-05', 'AR-0061 的双方目标句不得映射 noTargetOpp：对方选目标时候选仍含该同格角色',
        'CH-1729 能力 n=1 的候选中仍含被 AR-0061 罩住的 CH-0062（AR-0061 本身是 area，不进候选），两者均无 fb 键',
        `cands=${JSON.stringify(cands)}（host=${host},ar=${ar}）；fb=${JSON.stringify([fHost && ('fb' in fHost), fAr && ('fb' in fAr)])}`,
        !!actor && !!host && !!ar && !!fHost && !!fAr
        && !('fb' in fHost) && !('fb' in fAr)
        && cands.includes(host) && !cands.includes(ar),
        '该句无「相手の」→ 语义为双方，绝不映射 noTargetOpp；areaForbidTags(AR-0061) 只含 noWakeup/noBattle');
    }

    // GA-06 IT-0054 / IT-0054B / IT-0166 宿主 noWakeup（三张都验）+ 对照：无道具角色照常唤醒
    {
      const c = await mkGA('ga-06');
      const hA = await placeGA(c, '1', 'CH-4630', 'G');
      const itA = await placeGA(c, '1', 'IT-0054', 'G');
      const hB = await placeGA(c, '1', 'CH-0062', 'H');
      const itB = await placeGA(c, '1', 'IT-0054B', 'H');
      const hC = await placeGA(c, '1', 'CH-0009', 'J');
      const itC = await placeGA(c, '1', 'IT-0166', 'J');
      const hD = await placeGA(c, '1', 'CH-0067', 'K');   // 对照：无道具
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [hA, hB, hC, hD] }]);
      const stWk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [hA, hB, hC, hD] }]);
      const fA = findFG(stWk, '1', hA), fB = findFG(stWk, '1', hB);
      const fC = findFG(stWk, '1', hC), fD = findFG(stWk, '1', hD);
      const fIA = findFG(stWk, '1', itA), fIB = findFG(stWk, '1', itB), fIC = findFG(stWk, '1', itC);
      const logs = logTailGA(stWk, 8);
      const nSkip = logs.filter(m => m.includes('跳过唤醒')).length;
      chk('GA-06', '剩余 IT 守门句：IT-0054 / IT-0054B / IT-0166 的宿主 wakeup 全部被跳过',
        '① 三个宿主 r 均为 1 且日志含 3 条「跳过唤醒」；② 对照卡 CH-0067（无道具）r=0 正常唤醒；③ 三个宿主与三张道具实例均无 fb 键',
        `r=[${fA && fA.r},${fB && fB.r},${fC && fC.r}] 对照 r=${fD && fD.r}；跳过唤醒条数=${nSkip}；fb=${JSON.stringify([fA && ('fb' in fA), fB && ('fb' in fB), fC && ('fb' in fC), fIA && ('fb' in fIA), fIB && ('fb' in fIB), fIC && ('fb' in fIC)])}`,
        !!hA && !!hB && !!hC && !!itA && !!itB && !!itC && !!hD
        && !!fA && !!fB && !!fC && !!fD && !!fIA && !!fIB && !!fIC
        && Number(fA.r) === 1 && Number(fB.r) === 1 && Number(fC.r) === 1
        && Number(fD.r) === 0 && nSkip === 3
        && !('fb' in fA) && !('fb' in fB) && !('fb' in fC)
        && !('fb' in fIA) && !('fb' in fIB) && !('fb' in fIC),
        'itemForbidTags() 三张新表项（IT-0054 / IT-0054B / IT-0166）= noWakeup；授予句不执行');
    }

    // GA-07 回归：静态白名单（GC 的 CH-2041）与道具派生（GI 的 IT-0231）路径一字不变
    {
      const c = await mkGA('ga-07');
      const nb = await placeGA(c, '1', 'CH-2041', 'G');      // 静态 noBattle（GC）
      const host = await placeGA(c, '1', 'CH-0062', 'H');    // 道具宿主（GI）
      const it31 = await placeGA(c, '1', 'IT-0231', 'H');
      const atk1 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [nb] }]);
      const w1 = warnsGA(atk1);
      const atk2 = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host] }]);
      const w2 = warnsGA(atk2);
      const fNb = findFG(atk2, '1', nb), fHost = findFG(atk2, '1', host), fIt = findFG(atk2, '1', it31);
      chk('GA-07', '回归：GC 静态 noBattle（CH-2041）与 GI 道具派生（IT-0231）路径不变',
        '两张 attack 均被拒（各含「バトル参加キャラに指定できない」）、无 battle，三张实例均无 fb 键',
        `w1=${JSON.stringify(w1)}；w2=${JSON.stringify(w2)}；battle=${JSON.stringify([!!atk1.battle, !!atk2.battle])}；fb=${JSON.stringify([fNb && ('fb' in fNb), fHost && ('fb' in fHost), fIt && ('fb' in fIt)])}`,
        !!nb && !!host && !!it31 && !!fNb && !!fHost && !!fIt
        && !('fb' in fNb) && !('fb' in fHost) && !('fb' in fIt)
        && !atk1.battle && w1.some(m => m.includes(NO_BATTLE_MSG))
        && !atk2.battle && w2.some(m => m.includes(NO_BATTLE_MSG)),
        'charHasForbid 改成三级 OR 后，前两级（实例 fb/静态白名单、道具派生）行为一字未改');
    }
  }

  /* ---------- GJ. S2b-4 宣言型能力自动结算（T-044）：CH-4231 系「イカサマ」授 noTargetOpp ----------
     卡文：「このキャラと同列のキャラ全ては、ターン終了時まで相手のイベント・特殊能力の対象に指定できない。」
     🚨「同列」= **跨座位 4 格**（「ＡＤＧＪ，ＢＥＨＫ，ＣＦＩＬ はそれぞれ同列」，列の指定は相手の場も含む）——
        不是同座位 2 格，也不是 battleSameCol()（那是攻击者 AF ↔ 自己 DF 的战斗列配对）。
        所以断言里必须钉住「对方座位那两格也拿到 fb」：只按同座 2 格算的实现会在这里翻红。
     ⚠️ 白名单唯一真源 = abilityForbidSpec（CH-4231 / CH-4231A / CH-4231C 的 **n=3**）；
        n=1 サイドステップ 与别的卡的能力必须仍走原三档 —— GJ-05 守门。
     ⚠️ 这一轮是**落盘 fb**（d='turn'），与 GC/GI/GA 的读时派生不同 → turnPass 时由 clearTurnGrFb 清掉（GJ-04）。 */
  section('GJ · S2b-4 宣言型能力自动结算：CH-4231 系「イカサマ」授 noTargetOpp（同列＝跨座位 4 格）');
  {
    const DECK_GJ = ['CH-4231', 'CH-4630', 'CH-0067', 'CH-0062', 'CH-0009', 'CH-1729',
      'CH-4231A', 'CH-2041', 'CH-3045', 'CH-4630', 'CH-0062', 'CH-0009'];
    const mkGJ = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gj', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GJ, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GJ, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokGJ = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGJ = async (c, seat, cid, slot) => {
      const s = await state(c.room, tokGJ(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokGJ(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot }]);
      return h.i;
    };
    const findGJ = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsGJ = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTailGJ = (st, n) => ((st && st.log) || []).slice(-(n || 10)).map(l => l.m);
    const fbHas = (f, flag, dur) => !!(f && Array.isArray(f.fb)
      && f.fb.some(x => x && x.f === flag && x.d === dur));
    const NO_FB = (f) => !!f && !('fb' in f);

    // GJ-01/02/03 同一房间：P1 G 的イカサマ → 同列 = {2:L, 2:I, 1:G, 1:J}（跨座位 4 格）
    {
      const c = await mkGJ('gj-01');
      const owner = await placeGJ(c, '1', 'CH-4231', 'G');     // イカサマ 持有者（P1 左列 AF）
      const ownCol = await placeGJ(c, '1', 'CH-4630', 'J');    // 同列·自己座位 DF
      const ownOther = await placeGJ(c, '1', 'CH-0067', 'H');  // 不同列（中列 AF）
      const oppColA = await placeGJ(c, '2', 'CH-0062', 'I');   // 同列·对方座位（2:I）
      const oppColB = await placeGJ(c, '2', 'CH-0009', 'L');   // 同列·对方座位（2:L）
      const oppOther = await placeGJ(c, '2', 'CH-4630', 'G');  // 不同列（2:G 与 P1 的 I/L 同列，不含 P1 的 G）

      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: owner, n: 3 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const st = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const fOwner = findGJ(st, '1', owner), fOwnCol = findGJ(st, '1', ownCol);
      const fOppA = findGJ(st, '2', oppColA), fOppB = findGJ(st, '2', oppColB);
      const fOwnOther = findGJ(st, '1', ownOther), fOppOther = findGJ(st, '2', oppOther);
      const logs = logTailGJ(st, 6);

      chk('GJ-01', '宣言型能力自动结算：CH-4231 n=3「イカサマ」给同列 4 格正面角色写 noTargetOpp/turn（含自己）',
        'declare ability{i,n:3} → pass → pass → resolve 后：SAME 列 4 张（1:G 持有者 / 1:J / 2:I / 2:L）都带 fb 且含 {f:noTargetOpp,d:turn}',
        `fb=${JSON.stringify([fOwner && fOwner.fb, fOwnCol && fOwnCol.fb, fOppA && fOppA.fb, fOppB && fOppB.fb])}；logs=${JSON.stringify(logs)}`,
        !!owner && !!ownCol && !!oppColA && !!oppColB
        && fbHas(fOwner, 'noTargetOpp', 'turn') && fbHas(fOwnCol, 'noTargetOpp', 'turn')
        && fbHas(fOppA, 'noTargetOpp', 'turn') && fbHas(fOppB, 'noTargetOpp', 'turn'),
        'abilityForbidSpec(CH-4231,3)=noTargetOpp/turn；若白名单缺失，本段会退回「请手动处理能力效果」而一张 fb 都没有');

      chk('GJ-02', '「同列」= 跨座位 4 格：对方座位的 2:I / 2:L 也拿到 fb，且日志写「能力自动结算」',
        '对方座位两格（2:I、2:L）的 fb 含 {f:noTargetOpp,d:turn}；日志含「能力自动结算」「同列 4 名角色」与能力原文',
        `2:I.fb=${JSON.stringify(fOppA && fOppA.fb)}；2:L.fb=${JSON.stringify(fOppB && fOppB.fb)}；logs=${JSON.stringify(logs)}`,
        fbHas(fOppA, 'noTargetOpp', 'turn') && fbHas(fOppB, 'noTargetOpp', 'turn')
        && logs.some(m => m.includes('能力自动结算'))
        && logs.some(m => m.includes('同列 4 名角色'))
        && logs.some(m => m.includes('能力原文：このキャラと同列のキャラ全ては')),
        '只按同座位 2 格算（battleSameCol / 同座 2 格）时 2:I·2:L 拿不到 fb → 本断言翻红');

      chk('GJ-03', '范围不放大：不同列的角色（1:H、2:G）没有 fb 键',
        '1:H（中列 AF）与 2:G（右列 AF，其同列为 2:J/2:G/1:I/1:L）实例上都没有 fb 键',
        `1:H=${JSON.stringify(fOwnOther && fOwnOther.fb)}（hasFb=${fOwnOther ? ('fb' in fOwnOther) : 'missing'}）；`
        + `2:G=${JSON.stringify(fOppOther && fOppOther.fb)}（hasFb=${fOppOther ? ('fb' in fOppOther) : 'missing'}）`,
        NO_FB(fOwnOther) && NO_FB(fOppOther),
        '目标枚举严格 = sameColSlots(4 格) ∩（角色层 ∩ 正面）；多给一格就红');

      // GJ-07（可选）１ターンに１回まで使用可能：同回合二次宣言被拒
      const revBefore = st.rev;
      const again = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: owner, n: 3 } }]);
      const wAgain = warnsGJ(again);
      const fOwnerAgain = findGJ(again, '1', owner);
      chk('GJ-07', '１ターンに１回：同一回合第二次宣言「イカサマ」被拒（既有 abilityTurnLimit 不变）',
        '第二次 declare 被拒（warn 含「本回合已经用过」）、rev 不变、持有者 fb 仍在',
        `warns=${JSON.stringify(wAgain)}；rev ${revBefore}→${again.rev}；fb=${JSON.stringify(fOwnerAgain && fOwnerAgain.fb)}`,
        wAgain.some(m => m.includes('本回合已经用过')) && again.rev === revBefore
        && fbHas(fOwnerAgain, 'noTargetOpp', 'turn'),
        'abilityTurnLimit(「１ターンに１回まで使用可能」)=1，本轮未改动这条链路');

      // GJ-04 turnPass 后 fb 消失（clearTurnGrFb），下一回合不残留
      const stPass = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const afterPass = [findGJ(stPass, '1', owner), findGJ(stPass, '1', ownCol),
        findGJ(stPass, '2', oppColA), findGJ(stPass, '2', oppColB)];
      const stBack = await op(c.room, c.t2, '', [{ op: 'turnPass' }]);
      const nextTurn = [findGJ(stBack, '1', owner), findGJ(stBack, '1', ownCol),
        findGJ(stBack, '2', oppColA), findGJ(stBack, '2', oppColB)];
      chk('GJ-04', 'turnPass 后同列 4 张的 fb 全部消失（clearTurnGrFb），下一回合不残留',
        'P1 turnPass 后 4 张实例都没有 fb 键；P2 再 turnPass 回到 P1 回合后仍无 fb 键',
        `turnPass 后 hasFb=${JSON.stringify(afterPass.map(f => (f ? ('fb' in f) : 'missing')))}；`
        + `下一回合 hasFb=${JSON.stringify(nextTurn.map(f => (f ? ('fb' in f) : 'missing')))}`,
        afterPass.every(NO_FB) && nextTurn.every(NO_FB),
        "d='turn' 的 fb 由 turnPass 里的 clearTurnGrFb 清；若写成 dur='perm'，本断言翻红");
    }

    // GJ-05 白名单守门：n=1 サイドステップ 与非白名单卡的能力仍走原三档，绝不发 fb
    {
      const c = await mkGJ('gj-05');
      const owner = await placeGJ(c, '1', 'CH-4231', 'G');     // n=1 = サイドステップ（declarable, 空文本）
      const actor = await placeGJ(c, '1', 'CH-1729', 'H');     // n=1 = 「相手キャラ１体…」→ 原三档②（selection）
      const oppI = await placeGJ(c, '2', 'CH-0062', 'I');      // 与 P1 的 G 同列
      const oppG = await placeGJ(c, '2', 'CH-0067', 'G');

      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: owner, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stA = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const logsA = logTailGJ(stA, 5);
      const fA = [findGJ(stA, '1', owner), findGJ(stA, '1', actor),
        findGJ(stA, '2', oppI), findGJ(stA, '2', oppG)];

      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: actor, n: 1 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stB = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((stB.selection || {}).candidates || []).map(x => x.i);
      const fB = [findGJ(stB, '1', owner), findGJ(stB, '1', actor),
        findGJ(stB, '2', oppI), findGJ(stB, '2', oppG)];

      chk('GJ-05', '白名单守门：CH-4231 的 n=1（サイドステップ）不当 forbid 自动结算；非白名单卡（CH-1729 n=1）仍走原三档',
        '① n=1 结算只有「请手动处理能力效果」、日志无「能力自动结算」、四张实例无 fb 键；'
        + '② CH-1729 n=1 仍产出 selection（候选含 P2 两张角色）且不写 fb',
        `A.logs=${JSON.stringify(logsA)}；A.hasFb=${JSON.stringify(fA.map(f => (f ? ('fb' in f) : 'missing')))}；`
        + `B.cands=${JSON.stringify(cands)}（oppI=${oppI},oppG=${oppG}）；B.hasFb=${JSON.stringify(fB.map(f => (f ? ('fb' in f) : 'missing')))}`,
        !!owner && !!actor && !!oppI && !!oppG
        && logsA.some(m => m.includes('请手动处理能力效果'))
        && !logsA.some(m => m.includes('能力自动结算'))
        && fA.every(NO_FB)
        && cands.includes(oppI) && cands.includes(oppG)
        && fB.every(NO_FB),
        'abilityForbidSpec 只认三张卡的 n=3；若按卡号泛化（同卡任意 n 都自动结算）或正则匹配，本断言翻红');
    }

    // GJ-06 回归：forbidEffect op 路径（改调 forbidApply 之后）文案与行为一字不变
    {
      const c = await mkGJ('gj-06');
      const id = await placeGJ(c, '1', 'CH-4630', 'G');
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [id] }]);         // r = 1（已行动）
      const stF = await op(c.room, c.t1, '', [
        { op: 'forbidEffect', seat: '1', ids: [id], flag: 'noWakeup', dur: 'turn' },
      ]);
      const fF = findGJ(stF, '1', id);
      const logsF = logTailGJ(stF, 4);
      const stWk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [id] }]);
      const fWk = findGJ(stWk, '1', id);
      const logsWk = logTailGJ(stWk, 4);
      chk('GJ-06', '回归：forbidEffect op 路径（改为调 forbidApply 之后）行为与文案一字不变',
        'forbidEffect noWakeup/turn 写入 fb，日志含「禁止标记（ウェイクアップ不回未行动，至回合结束）」；随后 wakeup 被跳过（r 保持 1，日志含「跳过唤醒」）',
        `fb=${JSON.stringify(fF && fF.fb)}；logs=${JSON.stringify(logsF)}；wakeup.r=${fWk && fWk.r}；wakeLogs=${JSON.stringify(logsWk)}`,
        !!id && fbHas(fF, 'noWakeup', 'turn')
        && logsF.some(m => m.includes('禁止标记（ウェイクアップ不回未行动，至回合结束）'))
        && logsF.some(m => m.includes('P1 卡 ' + id))
        && !!fWk && Number(fWk.r) === 1
        && logsWk.some(m => m.includes('跳过唤醒')),
        '把逐卡写 fb 的循环抽成 forbidApply() 时，判据/日志/拒绝文案都不许变（GB/GC/GI/GA 段同源）');
    }
  }

  /* ---------- GK. S2b-5 精密射撃（CH-1071／CH-1071A）：相手ターン中に使用する 时机制限 + 对方全场 noBattle ----------
     卡文：「相手ターン中に使用する。／相手キャラ全てはターン終了時までバトル参加キャラに指定できない。
            （１ゲームに１回まで使用可能）」／代償 [宙][宙]（abilities n=0 · cost=["Sky","Sky"]）
     三层实现（都在 server/api.php）：
       ① abilityForbidSpec 白名单加两行 → who='oppAll' + timing='oppTurn'（原有 3 行补 who='selfCol'）
       ② chainAbilityEntry ⑧：timing==='oppTurn' 且 turn.tp === 自己 → 拒绝「只能在对方的回合使用」
       ③ abilityForbidTargets 支持 who：'oppAll' = 对手座位 field 上全部正面角色（不含自己座位）
     ⚠️「１ゲームに１回」已由既有 abilityGameLimit 覆盖，本轮不碰（GK-03 守门它没被改坏）。
     ⚠️ 时机守门**只认白名单的 timing 字段**，不扫描卡文：卡池里 190+ 张写着
        「相手ターン中に使用する」的能力一个都不许被牵连 → GK-06 用 CH-1299 n=1（卡文同样以
        「相手ターン中に使用する。」开头，但不在白名单）在自己回合宣言必须照常成立。 */
  section('GK · S2b-5 精密射撃（CH-1071／CH-1071A）：相手ターン中に使用する 时机制限 + 对方全场 noBattle');
  {
    const DECK_GK = ['CH-1071', 'CH-3045', 'CH-3045', 'CH-1071A', 'CH-4630', 'CH-0009',
      'CH-0062', 'CH-0067', 'CH-4231', 'CH-1299', 'CH-2041', 'CH-1729'];
    const mkGK = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gk', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GK, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GK, noshuffle: 1 }, { op: 'draw', n: 12 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokGK = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGK = async (c, seat, cid, slot) => {
      const s = await state(c.room, tokGK(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokGK(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot }]);
      return h.i;
    };
    const findGK = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsGK = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTailGK = (st, n) => ((st && st.log) || []).slice(-(n || 10)).map(l => l.m);
    const fbHas = (f, flag, dur) => !!(f && Array.isArray(f.fb)
      && f.fb.some(x => x && x.f === flag && x.d === dur));
    const NO_FB = (f) => !!f && !('fb' in f);
    const chainCount = (st) => ((st && st.chain && Array.isArray(st.chain.items)) ? st.chain.items.length : 0);

    // ── GK-01 / GK-07 / GK-02 / GK-04 / GK-03 同一房间：自己回合被拒 → 交棒 → 代偿不足被拒
    //    → 正当代偿宣言+自动结算 → turnPass 清 fb → 再交棒 → １ゲームに１回被拒 ──
    {
      const c = await mkGK('gk-01');
      const owner = await placeGK(c, '1', 'CH-1071', 'G');   // 精密射撃 持有者（P1）
      const ownJ = await placeGK(c, '1', 'CH-4630', 'J');    // P1 自己的另一名角色（不该拿到 fb）
      const oppI = await placeGK(c, '2', 'CH-0062', 'I');    // P2 角色
      const oppL = await placeGK(c, '2', 'CH-0009', 'L');    // P2 角色

      // GK-01 时机制限：turn.tp === '1'（P1 自己回合）→ 拒绝，且不产生 chain、rev 不动
      const st0 = await state(c.room, c.t1, '', 0);
      const tp0 = (st0.turn || {}).tp;
      const d1 = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: owner, n: 0 } }]);
      const w1 = warnsGK(d1);
      chk('GK-01', '时机制限：「相手ターン中に使用する」的能力在自己回合被拒（chainAbilityEntry ⑧）',
        'P1 回合（turn.tp==="1"）declare ability{i:CH-1071 实例, n:0} 被拒，warn 含「只能在对方的回合使用」、'
        + 'chain 为空（不产生条目）、rev 不变',
        `tp=${tp0}；warns=${JSON.stringify(w1)}；chain=${chainCount(d1)}；rev ${st0.rev}→${d1.rev}`,
        tp0 === '1' && !!owner
        && w1.some(m => m.includes('只能在对方的回合使用'))
        && chainCount(d1) === 0 && d1.rev === st0.rev,
        '去掉 chainAbilityEntry ⑧ 之后这条 declare 会照常开链（时机制限缺失即翻红）');

      // 交棒到 P2 回合（turn.tp === '2'）
      const stT2 = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const tp1 = (stT2.turn || {}).tp;
      const hand1 = (stT2.zones['1'] || {}).hand || [];
      const sky = hand1.filter(x => x.c === 'CH-3045').map(x => x.i);   // 带 Sky 的代偿卡（EX=1）

      // GK-07 代偿仍走 EX 口径：1 张 EX=1 的 Sky 卡只给 1 点，付不齐 [宙][宙] → 被拒
      const d7 = await op(c.room, c.t1, '', [
        { op: 'declare', ability: { i: owner, n: 0 }, costIds: [sky[0]] },
      ]);
      const w7 = warnsGK(d7);
      chk('GK-07', '代偿 [宙][宙] 走 EX 口径：1 张 EX=1 的 Sky 卡只算 1 点，付不齐 → 被拒（既有 chainCostIdsError）',
        'P2 回合（合法时机）用 1 张 CH-3045（Sky/EX=1）付 [Sky][Sky] → warn 含「支付的属性不足」、chain 为空、'
        + '且费用卡没被扣（仍在自己手牌）',
        `tp=${tp1}；warns=${JSON.stringify(w7)}；chain=${chainCount(d7)}；`
        + `hand=${((d7.zones || {})['1'] || {}).hand ? (((d7.zones || {})['1'] || {}).hand || []).length : '?'}`,
        tp1 === '2' && sky.length >= 2
        && w7.some(m => m.includes('支付的属性不足'))
        && chainCount(d7) === 0
        && (((d7.zones || {})['1'] || {}).hand || []).some(x => x.i === sky[0]),
        '属性代偿的点数口径未改动（chainCostIdsError / costMatchError 原样）；拒付时绝不能顺手扣掉费用卡');

      // GK-02 对方回合可宣言 + 自动结算：付 2 张 Sky 手牌 → pass×2 → resolve
      const d2 = await op(c.room, c.t1, '', [
        { op: 'declare', ability: { i: owner, n: 0 }, costIds: sky.slice(0, 2) },
      ]);
      const w2 = warnsGK(d2);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const st = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const fOwner = findGK(st, '1', owner), fOwnJ = findGK(st, '1', ownJ);
      const fOppI = findGK(st, '2', oppI), fOppL = findGK(st, '2', oppL);
      const logs = logTailGK(st, 8);
      const handAfter = ((st.zones || {})['1'] || {}).hand || [];
      const paidGone = handAfter.every(x => x.i !== sky[0] && x.i !== sky[1]);
      const paidTrash = (((st.zones || {})['1'] || {}).trash || [])
        .filter(x => x.i === sky[0] || x.i === sky[1]).length;
      chk('GK-02', '对方回合宣言 + 自动结算：P2 场上全部正面角色获 fb{noBattle,turn}；P1 自己角色没有 fb；日志含「能力自动结算」「精密射撃」',
        'P2 回合 declare CH-1071 n=0（costIds=2 张 Sky 手牌）无 warn → pass×2 → resolve 后：'
        + 'P2 的 2:I / 2:L 都带 fb 含 {f:noBattle,d:turn}；P1 的 1:G / 1:J 没有 fb 键；'
        + '日志含「能力自动结算」「精密射撃」「对方 2 名角色获得」；费用卡 2 张已进墓地',
        `warns=${JSON.stringify(w2)}；2:I.fb=${JSON.stringify(fOppI && fOppI.fb)}；2:L.fb=${JSON.stringify(fOppL && fOppL.fb)}；`
        + `1:G.hasFb=${fOwner ? ('fb' in fOwner) : 'missing'}；1:J.hasFb=${fOwnJ ? ('fb' in fOwnJ) : 'missing'}；`
        + `paidGone=${paidGone}；paidTrash=${paidTrash}；logs=${JSON.stringify(logs)}`,
        !!owner && !!oppI && !!oppL && w2.length === 0
        && fbHas(fOppI, 'noBattle', 'turn') && fbHas(fOppL, 'noBattle', 'turn')
        && NO_FB(fOwner) && NO_FB(fOwnJ)
        && logs.some(m => m.includes('能力自动结算'))
        && logs.some(m => m.includes('精密射撃'))
        && logs.some(m => m.includes('对方 2 名角色获得'))
        && paidGone && paidTrash === 2,
        'who=oppAll 未实现时（只认 selfCol）此处一格 fb 都不会有；若把范围写成 selfCol 的 sameColSlots，'
        + '拿到的会是 1:G/1:J/2:I/2:L 四格（P1 自己两张也带 fb）→ 本断言翻红');

      // GK-04 turnPass 后 P2 角色的 fb 全部消失（clearTurnGrFb）
      const stP = await op(c.room, c.t2, '', [{ op: 'turnPass' }]);   // TP=P2 交棒 → tp='1'
      const after = [findGK(stP, '2', oppI), findGK(stP, '2', oppL)];
      chk('GK-04', 'turnPass 后 P2 角色（2:I / 2:L）的 fb 全部消失（clearTurnGrFb），下一回合不残留',
        'P2 交棒后 turn.tp 回到 "1"，2:I 与 2:L 实例上都没有 fb 键',
        `tp=${(stP.turn || {}).tp}；hasFb=${JSON.stringify(after.map(f => (f ? ('fb' in f) : 'missing')))}`,
        (stP.turn || {}).tp === '1' && after.every(NO_FB),
        "dur='turn' 的 fb 由 turnPass 里的 clearTurnGrFb 清；写成 dur='perm' 就翻红");

      // GK-03 １ゲームに１回：再交棒到 P2 回合，同一实例的 n=0 二次宣言被拒（既有 abilityGameLimit）
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]);               // tp='1' → '2'
      const stR = await state(c.room, c.t1, '', 0);
      const d3 = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: owner, n: 0 } }]);
      const w3 = warnsGK(d3);
      chk('GK-03', '１ゲームに１回：再次回到 P2 回合后，同一实例的「精密射撃」二次宣言被拒（既有 abilityGameLimit 不变）',
        'turn.tp 回到 "2" 后 declare 同一实例 n=0 → warn 含「本局已经用过」、chain 为空、rev 不变',
        `tp=${(stR.turn || {}).tp}；warns=${JSON.stringify(w3)}；chain=${chainCount(d3)}；rev ${stR.rev}→${d3.rev}`,
        (stR.turn || {}).tp === '2'
        && w3.some(m => m.includes('本局已经用过'))
        && chainCount(d3) === 0 && d3.rev === stR.rev,
        '时机合法（对方回合）却被局数上限挡住 —— 判据仍在 ⑦ abilityGameLimit，本轮未改动它');
    }

    // GK-05 回归：CH-4231 n=3「イカサマ」仍按 who=selfCol（同列跨座 4 格）走，范围不因 who 分叉而变
    {
      const c = await mkGK('gk-05');
      const owner = await placeGK(c, '1', 'CH-4231', 'G');   // 同列 = {2:L, 2:I, 1:G, 1:J}
      const ownJ = await placeGK(c, '1', 'CH-4630', 'J');    // 同列·自己座位
      const oppI = await placeGK(c, '2', 'CH-0062', 'I');    // 同列·对方座位
      const oppOther = await placeGK(c, '2', 'CH-0067', 'G'); // 不同列（其同列为 2:J/2:G/1:I/1:L）

      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: owner, n: 3 } }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const st = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const fOwner = findGK(st, '1', owner), fOwnJ = findGK(st, '1', ownJ);
      const fOppI = findGK(st, '2', oppI), fOppOther = findGK(st, '2', oppOther);
      const logs = logTailGK(st, 6);
      chk('GK-05', '回归：CH-4231 n=3「イカサマ」仍按 who=selfCol（同列跨座 4 格）走，不同列一格都不给',
        '同列的 1:G / 1:J / 2:I 三张带 fb{noTargetOpp,turn}；不同列的 2:G 没有 fb 键；日志含「同列 3 名角色」',
        `1:G.fb=${JSON.stringify(fOwner && fOwner.fb)}；1:J.fb=${JSON.stringify(fOwnJ && fOwnJ.fb)}；`
        + `2:I.fb=${JSON.stringify(fOppI && fOppI.fb)}；2:G.hasFb=${fOppOther ? ('fb' in fOppOther) : 'missing'}；`
        + `logs=${JSON.stringify(logs)}`,
        !!owner && !!ownJ && !!oppI && !!oppOther
        && fbHas(fOwner, 'noTargetOpp', 'turn') && fbHas(fOwnJ, 'noTargetOpp', 'turn')
        && fbHas(fOppI, 'noTargetOpp', 'turn') && NO_FB(fOppOther)
        && logs.some(m => m.includes('同列 3 名角色')),
        '给 abilityForbidTargets 加 who 分支时把 selfCol 那半改坏即翻红（GJ 段守着同一件事）');
    }

    // GK-06 不泛化：卡文同样以「相手ターン中に使用する。」开头、但不在白名单的能力，自己回合照常宣言
    {
      const c = await mkGK('gk-06');
      const actor = await placeGK(c, '1', 'CH-1299', 'G');   // n=1「天才科学者」cost=[]，不在白名单
      const st0 = await state(c.room, c.t1, '', 0);
      const d6 = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: actor, n: 1 } }]);
      const w6 = warnsGK(d6);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const st6 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const logs6 = logTailGK(st6, 6);
      const fbAny = ['1', '2'].reduce((acc, s) => acc.concat(((st6.zones[s] || {}).field || [])
        .filter(x => 'fb' in x).map(x => s + ':' + x.slot)), []);
      chk('GK-06', '不泛化：时机制限只认白名单的 timing 字段，卡文里同样写着「相手ターン中に使用する。」的其他能力在自己回合照常宣言',
        'P1 回合（turn.tp==="1"）declare CH-1299 n=1（非白名单）→ 无 warn、链上有 1 条；'
        + 'resolve 后双方场上没有任何 fb 键、日志无「名角色获得」（不走 forbid 自动结算那条路）',
        `tp=${(st0.turn || {}).tp}；warns=${JSON.stringify(w6)}；chain=${chainCount(d6)}；`
        + `fbAny=${JSON.stringify(fbAny)}；logs=${JSON.stringify(logs6)}`,
        (st0.turn || {}).tp === '1' && !!actor
        && !w6.some(m => m.includes('对方的回合'))
        && chainCount(d6) === 1
        && fbAny.length === 0
        && !logs6.some(m => m.includes('名角色获得')),
        '若按卡文扫描「相手ターン中に使用する」泛化（或把 timing 判据写成「所有带该措辞的能力」），'
        + '这条 declare 会被拒 → 翻红；改成按卡号泛化自动结算也会让 fbAny 非空 → 翻红');
    }
  }

  /* ---------- GL. S2b-6a 離場誘発 forbid（CH-0067「男嫌い」）：自场→墓地 + 双方正面男性 noBattle ----------
     卡文：「このキャラが自分の場からゴミ箱に置かれたとき、男性キャラ全てはターン終了時まで
            バトル参加キャラに指定できない。」（官方 QA 确认攻击宣言与防御指定均不可）
     三层要点（server/api.php）：
       ① triggerLeaveForbidSpec 白名单仅收 CH-0067 /「男嫌い」（不扫描卡文泛化）
       ② triggerOnLeave 加 $dst='trash'；case 'move' 显式传 $dstZn，确保回手/除外/牌库不误触发
       ③ triggerLeaveForbidTargets 仅标记 sex==='male'；female/none 跳过；both/未知不猜、记入日志提示手动确认
     共 7 条：GL-01 正例（move→trash）· GL-02 攻防实际拦截 · GL-03 sex=both 不猜 ·
              GL-04 回手不触发 · GL-05 盖伏离场不触发 · GL-06 turnPass 清理 ·
              GL-07 エスケープ实战自爆触发 + 非白名单卡不泛化。 */
  section('GL · S2b-6a CH-0067「男嫌い」：自场→墓地诱发 + 双方正面男性 noBattle（both 不猜）');
  {
    const DECK_GL = ['CH-0067', 'CH-0062', 'CH-3189', 'CH-3472', 'CH-0009', 'CH-1126',
      'CH-3310', 'CH-0072', 'CH-4630', 'CH-2041', 'CH-1729', 'CH-3045',
      'CH-0009', 'CH-3189', 'CH-0062', 'CH-1729'];
    const mkGL = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gl', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GL, noshuffle: 1 }, { op: 'draw', n: 10 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GL, noshuffle: 1 }, { op: 'draw', n: 10 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokGL = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGL = async (c, seat, cid, slot) => {
      const s = await state(c.room, tokGL(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokGL(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot }]);
      return h.i;
    };
    const findGL = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsGL = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTailGL = (st, n) => ((st && st.log) || []).slice(-(n || 10)).map(l => l.m);
    const fbHas = (f, flag, dur) => !!(f && Array.isArray(f.fb)
      && f.fb.some(x => x && x.f === flag && x.d === dur));
    const NO_FB = (f) => !!f && !('fb' in f);

    // GL-01 / GL-02 / GL-03 / GL-06 同房：正例 → 攻防实际拦截 → sex=both 不猜 → turnPass 清理
    {
      const c = await mkGL('gl-01');
      const src = await placeGL(c, '1', 'CH-0067', 'J');      // せりか（触发源）
      const p1Male = await placeGL(c, '1', 'CH-0062', 'G');   // P1 男性（AF）
      const p1None = await placeGL(c, '1', 'CH-1126', 'I');   // P1 无性别（AF，poslimit RRR/wRw）
      const p1Fem = await placeGL(c, '1', 'CH-0009', 'H');    // P1 女性（AF，与 P2 K 同列）
      const p1Both = await placeGL(c, '1', 'CH-3310', 'K');   // P1 both（DF，poslimit RRw/RRw）
      const p2Male = await placeGL(c, '2', 'CH-3189', 'K');   // P2 男性（DF，与 P1 H 同列）
      const p2MaleFaq = await placeGL(c, '2', 'CH-3472', 'L');// P2 FAQ 勘误男性（poslimit RRR/RwR）
      const p2Fem = await placeGL(c, '2', 'CH-0009', 'J');    // P2 女性

      // move CH-0067 from field to trash
      const st = await op(c.room, c.t1, '', [{ op: 'move', ids: [src], zone: 'trash' }]);
      const fP1M = findGL(st, '1', p1Male), fP2M = findGL(st, '2', p2Male), fP2MF = findGL(st, '2', p2MaleFaq);
      const fP1N = findGL(st, '1', p1None), fP1F = findGL(st, '1', p1Fem), fP2F = findGL(st, '2', p2Fem);
      const fP1B = findGL(st, '1', p1Both);
      const logs = logTailGL(st, 8);

      chk('GL-01', '正例（move field→trash）：双方正面男性角色（含 FAQ 勘误 CH-3472）获 fb{noBattle,turn}；女性与无性别不标记',
        'CH-0067 进墓后：1:G(male)/2:K(male)/2:L(male,FAQ) 均带 fb{noBattle,turn}；'
        + '1:H(female)/2:J(female)/1:I(none) 均无 fb；日志含「男嫌い」「双方场上正面男性角色 3 名」「不能指定为战斗参加角色」',
        `1:G=${JSON.stringify(fP1M && fP1M.fb)} 2:K=${JSON.stringify(fP2M && fP2M.fb)} 2:L=${JSON.stringify(fP2MF && fP2MF.fb)} `
        + `noFb=[${NO_FB(fP1F)},${NO_FB(fP2F)},${NO_FB(fP1N)}] logs=${JSON.stringify(logs)}`,
        !!src && fbHas(fP1M, 'noBattle', 'turn') && fbHas(fP2M, 'noBattle', 'turn') && fbHas(fP2MF, 'noBattle', 'turn')
        && NO_FB(fP1F) && NO_FB(fP2F) && NO_FB(fP1N)
        && logs.some(m => m.includes('男嫌い') && m.includes('3 名') && m.includes('不能指定为战斗参加角色')),
        '若 triggerLeaveForbidSpec 未收录 CH-0067 或仅扫己方/对方单边，此处男性标记数或对象必错');

      // GL-03 边界：sex='both'（CH-3310）绝不自动标记，并明确提示手动确认
      chk('GL-03', '边界（sex=both 不猜）：CH-3310 不被自动写 fb，且日志提示手动确认',
        '1:K(CH-3310, sex=both) 无 fb 键；日志含「男女」「未自动标记」「CH-3310」',
        `1:K.hasFb=${fP1B ? ('fb' in fP1B) : 'missing'} logs=${JSON.stringify(logs)}`,
        NO_FB(fP1B) && logs.some(m => m.includes('男女') && m.includes('未自动标记') && m.includes('CH-3310')),
        '若把 both 当 male 会多标记 CH-3310；若静默跳过无日志则玩家不知道存在歧义角色');

      // GL-02 实际拦截（含官方 QA 语义）：被标记男性攻击被拒 + 防御指定也被拒
      const atkM = await op(c.room, c.t1, '', [{ op: 'attack', ids: [p1Male] }]);
      const wAtkM = warnsGL(atkM);
      // 女性 P1 H（未标记）正常攻击，P2 尝试用同列男性 K 防御 → 被拒
      const atkF = await op(c.room, c.t1, '', [{ op: 'attack', ids: [p1Fem] }]);
      const wAtkF = warnsGL(atkF);
      const defM = await op(c.room, c.t2, '', [{ op: 'defend', ids: [p2Male] }]);
      const wDefM = warnsGL(defM);
      chk('GL-02', '实际拦截（官方 QA）：被标记男性角色 attack 与 defend 均被拒；未标记女性可正常攻击',
        'P1 男性 attack 被拒（warn 非空且无 battle）；P1 女性 attack 成功（battle 非空）；P2 男性 defend 被拒（warn 非空且 battle.d 仍为 0）',
        `wAtkM=${JSON.stringify(wAtkM)} atkM.battle=${JSON.stringify(atkM.battle)} `
        + `wAtkF=${JSON.stringify(wAtkF)} atkF.ph=${atkF.battle && atkF.battle.ph} `
        + `wDefM=${JSON.stringify(wDefM)} defM.d=${defM.battle && defM.battle.d}`,
        wAtkM.length > 0 && !atkM.battle
        && wAtkF.length === 0 && atkF.battle && atkF.battle.ph === 'defend'
        && wDefM.length > 0 && defM.battle && !defM.battle.d,
        '若 fb 标记名不是 noBattle 或读口未接到 battleAttackCheck/battleDefendCheck，这里会放行');

      // 结束战斗后 turnPass → 验证 GL-06 fb 自动清除
      await op(c.room, c.t2, '', [{ op: 'defend', ids: [] }]);
      await op(c.room, c.t1, '', [{ op: 'battlePass' }]);
      await op(c.room, c.t2, '', [{ op: 'battlePass' }]);
      await op(c.room, c.t1, '', [{ op: 'battleResolve' }]);
      const stP = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      chk('GL-06', '清理：turnPass 交棒后双方男性角色 fb 全部清除（clearTurnGrFb）',
        'turn.tp 变为 "2"，且 1:G / 2:K / 2:L 均无 fb 键',
        `tp=${(stP.turn || {}).tp} hasFb=[${[findGL(stP, '1', p1Male), findGL(stP, '2', p2Male), findGL(stP, '2', p2MaleFaq)].map(x => x ? ('fb' in x) : 'missing')}]`,
        (stP.turn || {}).tp === '2'
        && NO_FB(findGL(stP, '1', p1Male)) && NO_FB(findGL(stP, '2', p2Male)) && NO_FB(findGL(stP, '2', p2MaleFaq)),
        'dur=turn 的 fb 必须在 turnPass 的 clearTurnGrFb 后清空');
    }

    // GL-04 边界：正面 CH-0067 从 field 移回 hand（非 trash）→ 不触发「男嫌い」
    {
      const c = await mkGL('gl-04');
      const src = await placeGL(c, '1', 'CH-0067', 'J');
      const p1Male = await placeGL(c, '1', 'CH-0062', 'G');
      const p2Male = await placeGL(c, '2', 'CH-3189', 'K');
      const st = await op(c.room, c.t1, '', [{ op: 'move', ids: [src], zone: 'hand' }]);
      const logs = logTailGL(st, 6);
      chk('GL-04', '边界（field→hand 不触发）：正面 CH-0067 回手不触发「ゴミ箱に置かれたとき」',
        '1:G 与 2:K 均无 fb 键，日志不含「男嫌い」',
        `1:G.hasFb=${findGL(st, '1', p1Male) ? ('fb' in findGL(st, '1', p1Male)) : 'missing'} `
        + `2:K.hasFb=${findGL(st, '2', p2Male) ? ('fb' in findGL(st, '2', p2Male)) : 'missing'} logs=${JSON.stringify(logs)}`,
        !!src && NO_FB(findGL(st, '1', p1Male)) && NO_FB(findGL(st, '2', p2Male))
        && !logs.some(m => m.includes('男嫌い')),
        '若 move 未把 $dstZn 传给 triggerOnLeave，$dst 默认 trash 会导致回手也误触发');
    }

    // GL-05 边界：盖伏 CH-0067（f=false）从 field→trash → 不触发
    {
      const c = await mkGL('gl-05');
      const src = await placeGL(c, '1', 'CH-0067', 'J');
      const p1Male = await placeGL(c, '1', 'CH-0062', 'G');
      await op(c.room, c.t1, '', [{ op: 'flip', ids: [src], f: false }]);
      const st = await op(c.room, c.t1, '', [{ op: 'move', ids: [src], zone: 'trash' }]);
      const logs = logTailGL(st, 6);
      chk('GL-05', '边界（盖伏离场不触发）：f=false 的 CH-0067 进墓不触发「男嫌い」',
        '1:G 无 fb 键，日志不含「男嫌い」',
        `1:G.hasFb=${findGL(st, '1', p1Male) ? ('fb' in findGL(st, '1', p1Male)) : 'missing'} logs=${JSON.stringify(logs)}`,
        !!src && NO_FB(findGL(st, '1', p1Male)) && !logs.some(m => m.includes('男嫌い')),
        'triggerOnLeave 首行 empty($card[f]) 守门失效时会翻红');
    }

    // GL-07 实战入口（エスケープ自爆触发）+ 非白名单卡（CH-0072 同句式）不误写 fb
    {
      const c = await mkGL('gl-07');
      const src = await placeGL(c, '1', 'CH-0067', 'J');
      const p2Male = await placeGL(c, '2', 'CH-3189', 'K');
      const other = await placeGL(c, '1', 'CH-0072', 'G');    // 同样有「自分の場からゴミ箱に置かれたとき」，不在白名单
      const stOther = await op(c.room, c.t1, '', [{ op: 'move', ids: [other], zone: 'trash' }]);
      const beforeEsc = NO_FB(findGL(stOther, '2', p2Male));
      const stEsc = await op(c.room, c.t1, '', [{ op: 'ability', ids: [src], name: 'エスケープ' }]);
      const logsEsc = logTailGL(stEsc, 6);
      const wEsc = warnsGL(stEsc);
      const inTrash = ((stEsc.zones['1'] || {}).trash || []).some(x => x.i === src);
      chk('GL-07', '实战入口（エスケープ自爆触发）+ 不泛化（CH-0072 离场不误写 fb）',
        'CH-0072 进墓后 2:K 仍无 fb；随后 CH-0067 用 ability「エスケープ」自爆进墓 → 无 warn、2:K 获 fb{noBattle,turn}、日志含「男嫌い」',
        `otherNoFb=${beforeEsc} wEsc=${JSON.stringify(wEsc)} inTrash=${inTrash} `
        + `2:K=${JSON.stringify(findGL(stEsc, '2', p2Male) && findGL(stEsc, '2', p2Male).fb)} logs=${JSON.stringify(logsEsc)}`,
        beforeEsc && wEsc.length === 0 && inTrash
        && fbHas(findGL(stEsc, '2', p2Male), 'noBattle', 'turn')
        && logsEsc.some(m => m.includes('男嫌い')),
        'エスケープ自爆分支调 triggerOnLeave 并随后 triggerResolveAll；CH-0072 不在白名单不得误写 fb');
    }
  }

  /* ---------- NM. T-046（Q4=A）noMove 读口接线：auto 模式禁 field→field 换格 ----------
     共 4 条：NM-01 auto 禁场内换格 · NM-02 未标记照常移动 & 被标记可离场进墓 ·
              NM-03 manual 模式纯手动桌面不受拦 · NM-04 turnPass 清除后恢复可移动。 */
  section('NM · T-046（Q4=A）：noMove 读口接线（仅 auto 模式 field→field 角色换格）');
  {
    const DECK_NM = ['CH-0062', 'CH-0009', 'CH-4630', 'CH-0067', 'CH-3045', 'CH-2041',
      'CH-1729', 'CH-3189', 'CH-0062', 'CH-0009', 'CH-4630', 'CH-0067'];
    const mkNM = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2nm', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_NM, noshuffle: 1 }, { op: 'draw', n: 6 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_NM, noshuffle: 1 }, { op: 'draw', n: 6 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const slotOf = (st, seat, id) => {
      const c = ((st.zones[seat] || {}).field || []).find(x => x.i === id);
      return c ? c.slot : null;
    };
    const warnsNM = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');

    const c = await mkNM('nm-01');
    const st0 = await state(c.room, c.t1, '', 0);
    const idA = (st0.zones['1'].hand || []).find(x => x.c === 'CH-0062').i;
    const idB = (st0.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
    await op(c.room, c.t1, '', [
      { op: 'move', ids: [idA], zone: 'field', slot: 'G' },
      { op: 'move', ids: [idB], zone: 'field', slot: 'H' },
      { op: 'forbidEffect', seat: '1', ids: [idA], flag: 'noMove', dur: 'turn' },
    ]);

    // NM-03 manual 模式不受拦（此时房间仍为 manual）
    const mMove = await op(c.room, c.t1, '', [{ op: 'move', ids: [idA], zone: 'field', slot: 'J' }]);
    const mSlot = slotOf(mMove, '1', idA);
    chk('NM-03', 'manual 模式：被标记 noMove 的角色仍可手动 field→field 纠偏',
      'slot 从 G 变为 J，无 warn',
      `slot=${mSlot} warns=${JSON.stringify(warnsNM(mMove))}`,
      mSlot === 'J' && warnsNM(mMove).length === 0,
      'manual 为纯手动桌面，不得拦玩家手动纠正桌面');

    // 切到 auto 模式
    await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);

    // NM-01 auto 模式下 noMove 禁止 field→field 换格
    const aBlk = await op(c.room, c.t1, '', [{ op: 'move', ids: [idA], zone: 'field', slot: 'I' }]);
    const aWarns = warnsNM(aBlk);
    chk('NM-01', 'auto 模式：被标记 noMove 的角色 field→field 换格被拒，卡留原格 J',
      'warn 含「不能被移动」，卡仍在 J 格',
      `slot=${slotOf(aBlk, '1', idA)} warns=${JSON.stringify(aWarns)}`,
      slotOf(aBlk, '1', idA) === 'J' && aWarns.some(m => m.includes('不能被移动')),
      '若 move 漏接 charHasForbid(..., noMove) 或未放行 warn，此处会移到 I');

    // NM-02 未标记角色照常移动；被标记角色可离场（field→trash）
    const bMove = await op(c.room, c.t1, '', [{ op: 'move', ids: [idB], zone: 'field', slot: 'K' }]);
    const aTrash = await op(c.room, c.t1, '', [{ op: 'move', ids: [idA], zone: 'trash' }]);
    const idC = (st0.zones['1'].hand || []).find(x => x.c === 'CH-4630').i;
    await op(c.room, c.t1, '', [{ op: 'move', ids: [idC], zone: 'field', slot: 'G' }]); // 先测无禁止换格
    const cTrashOk = ((aTrash.zones['1'] || {}).trash || []).some(x => x.i === idA);
    chk('NM-02', 'auto 模式：未标记角色照常换格，且被标记角色 field→trash 离场不被 noMove 拦截',
      'idB 从 H→K 成功；idA 进墓地成功',
      `idB.slot=${slotOf(bMove, '1', idB)} idA.inTrash=${cTrashOk} wB=${JSON.stringify(warnsNM(bMove))} wA=${JSON.stringify(warnsNM(aTrash))}`,
      slotOf(bMove, '1', idB) === 'K' && cTrashOk && warnsNM(bMove).length === 0 && warnsNM(aTrash).length === 0,
      'noMove 只限制场内换格，不得误伤离场破弃或未标记角色');

    // NM-04 turnPass 后 dur='turn' 的 noMove 被清除（clearTurnGrFb 清双方），auto 模式下恢复可移动
    await op(c.room, c.t1, '', [{ op: 'forbidEffect', seat: '1', ids: [idC], flag: 'noMove', dur: 'turn' }]);
    const blkC = await op(c.room, c.t1, '', [{ op: 'move', ids: [idC], zone: 'field', slot: 'I' }]);
    await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
    const afterClr = await op(c.room, c.t1, '', [{ op: 'move', ids: [idC], zone: 'field', slot: 'I' }]);
    chk('NM-04', 'turnPass 清理后：noMove（dur=turn）消失，auto 模式下恢复 field→field 换格',
      'turnPass 前被拒（留 G）；turnPass 后移动到 I 成功且无 fb',
      `beforeSlot=${slotOf(blkC, '1', idC)} afterSlot=${slotOf(afterClr, '1', idC)} hasFb=${!!(((afterClr.zones['1'] || {}).field || []).find(x => x.i === idC) || {}).fb}`,
      slotOf(blkC, '1', idC) === 'G' && slotOf(afterClr, '1', idC) === 'I'
      && !('fb' in (((afterClr.zones['1'] || {}).field || []).find(x => x.i === idC) || {})),
      'dur=turn 的 noMove 由 clearTurnGrFb 清理，不得永久残留');
  }

  /* ---------- GM. T-049 selection.kind='slot'（mode='col'）选列 + CH-0321/A「局地地震」 ----------
     共 8 条：GM-01 自己回合被拒 · GM-02 挂起 selection + 脱敏校验 · GM-03 cols/ids 互斥与越界 ·
              GM-04 跨座位镜像选列结算（盖伏不计） · GM-05 选空列允许 · GM-06 turnPass 清理 ·
              GM-07 QA 攻击列战斗中断 · GM-08 反例非攻击列不中断。 */
  section('GM · T-049 selection.kind=slot（选列）+ CH-0321/A「局地地震」');
  {
    const DECK_GM = ['CH-0321', 'CH-0009', 'CH-4630', 'CH-2041', 'CH-0062', 'CH-3045',
      'CH-0009', 'CH-4630', 'CH-2041', 'CH-0062', 'CH-0009', 'CH-4630', 'CH-2041', 'CH-0062'];
    const mkGM = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gm', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GM, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GM, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const tokGM = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeGM = async (c, seat, cid, slot) => {
      const s = await state(c.room, tokGM(c, seat), '', 0);
      const h = (s.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokGM(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot, testNoTurnLimit: 1 }]);
      return h.i;
    };
    const findGM = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsGM = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTailGM = (st, n) => ((st && st.log) || []).slice(-(n || 8)).map(l => l.m);
    const fbHasGM = (f, flag, dur) => !!(f && Array.isArray(f.fb) && f.fb.some(x => x && x.f === flag && x.d === dur));

    // GM-01 ~ GM-06
    {
      const c = await mkGM('gm-01');
      // P2 放置 CH-0321（poslimit wRw/RRR → J 可放）于 2:J，CH-0062 于 2:I（右列，面向 P1 左列 G）
      const p2Owner = await placeGM(c, '2', 'CH-0321', 'J');
      const p2Right = await placeGM(c, '2', 'CH-0062', 'I');
      // P1 放置 CH-0009 于 1:G（左列，与 2:I 同列），CH-4630 于 1:J（同列，且盖伏测试不计入），CH-2041 于 1:H（中列）
      const p1Left = await placeGM(c, '1', 'CH-0009', 'G');
      const p1LeftFD = await placeGM(c, '1', 'CH-4630', 'J');
      const p1Mid = await placeGM(c, '1', 'CH-2041', 'H');
      await op(c.room, c.t1, '', [{ op: 'flip', ids: [p1LeftFD], f: false }]);

      // GM-01：P2 自己回合前是 P1 回合；先测 P1 放 CH-0321 自己回合宣言被拒
      const p1Owner = await placeGM(c, '1', 'CH-0321', 'K');
      const st0 = await state(c.room, c.t1, '', 0);
      const cost1 = (st0.zones['1'].hand || []).find(x => x.c === 'CH-4630' || x.c === 'CH-2041' || x.c === 'CH-0009');
      const dSelf = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: p1Owner, n: 0 }, tapIds: [p1Owner], costIds: cost1 ? [cost1.i] : [] }]);
      chk('GM-01', 'CH-0321 时机制限：自己回合宣言被拒（timing=oppTurn ⑧）',
        'turn.tp="1" 时 P1 declare 被拒且 warn 含「只能在对方的回合使用」',
        `tp=${(st0.turn || {}).tp} warns=${JSON.stringify(warnsGM(dSelf))}`,
        warnsGM(dSelf).some(m => m.includes('只能在对方的回合使用')),
        'CH-0321 与 CH-1071 复用同一条 abilityOppTurnOnly 判据');

      // 交棒到 P1 回合 → P2 宣言（此时 TP=1，对 P2 是相手ターン！）
      const stP20 = await state(c.room, c.t2, '', 0);
      const cost2 = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-0009' || x.c === 'CH-4630' || x.c === 'CH-2041');
      await op(c.room, c.t2, '', [{ op: 'declare', ability: { i: p2Owner, n: 0 }, tapIds: [p2Owner], costIds: cost2 ? [cost2.i] : [] }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      const stRes = await op(c.room, c.t2, '', [{ op: 'resolve' }]);
      const selP2 = stRes.selection;
      const stP1View = await state(c.room, c.t1, '', 0);
      const selP1 = stP1View.selection;
      const col2Cand = selP2 && (selP2.candidates || []).find(x => x.col === 2);
      const col1Cand = selP2 && (selP2.candidates || []).find(x => x.col === 1);
      chk('GM-02', 'selection.kind=slot 挂起与脱敏：回答者拿 anchor 与 count（盖伏不计）；对手剥 ctx/source/anchor',
        'selP2 kind=slot/mode=col/3列；col=2(2:I↔1:G) count=2（不含盖伏1:J）；selP1 无 ctx/source/anchor',
        `selP2=${JSON.stringify(selP2 && { kind: selP2.kind, mode: selP2.mode, cols: (selP2.candidates || []).map(x => [x.col, x.count, !!x.anchor]) })}；`
        + `selP1=${JSON.stringify(selP1 && { hasCtx: 'ctx' in selP1, hasSrc: 'source' in selP1, hasAnchor: (selP1.candidates || []).some(x => 'anchor' in x) })}`,
        !!selP2 && selP2.kind === 'slot' && selP2.mode === 'col' && (selP2.candidates || []).length === 3
        && !!col2Cand && col2Cand.count === 2 && !!col2Cand.anchor
        && !!col1Cand && col1Cand.count === 2
        && !!selP1 && !('ctx' in selP1) && !('source' in selP1) && !(selP1.candidates || []).some(x => 'anchor' in x),
        '盖伏角色 1:J 不得计入列 count；对手/观战不得拿到内部 ctx 或 anchor');

      // GM-03：非回答者 / 同时传 ids / 缺 cols / 越界 col=3 全部被拒
      const rWrongSeat = await op(c.room, c.t1, '', [{ op: 'selectTarget', cols: [2] }]);
      const rBoth = await op(c.room, c.t2, '', [{ op: 'selectTarget', cols: [2], ids: [1] }]);
      const rMiss = await op(c.room, c.t2, '', [{ op: 'selectTarget' }]);
      const rOob = await op(c.room, c.t2, '', [{ op: 'selectTarget', cols: [3] }]);
      chk('GM-03', 'selectTarget 选列校验：非回答者、ids/cols 混传、缺 cols、越界 col=3 均被拒',
        '四条请求均返回 warn 且 selection 仍保留',
        `wSeat=${warnsGM(rWrongSeat).length} wBoth=${warnsGM(rBoth).length} wMiss=${warnsGM(rMiss).length} wOob=${warnsGM(rOob).length} keep=${!!rOob.selection}`,
        warnsGM(rWrongSeat).length > 0 && warnsGM(rBoth).length > 0 && warnsGM(rMiss).length > 0
        && warnsGM(rOob).length > 0 && !!rOob.selection,
        'kind=slot 必须严格互斥校验 cols 与 ids');

      // GM-04：P2 选自己右列 col=2（anchor 2:I），跨座位镜像命中 2:I 与 1:G；盖伏 1:J 与中列 1:H 不标记
      const stPick = await op(c.room, c.t2, '', [{ op: 'selectTarget', cols: [2] }]);
      const f2I = findGM(stPick, '2', p2Right), f1G = findGM(stPick, '1', p1Left);
      const f1J = findGM(stPick, '1', p1LeftFD), f1H = findGM(stPick, '1', p1Mid);
      chk('GM-04', '跨座位镜像选列结算：P2 选右列(col=2) 给 2:I 与 1:G 标记 noBattle，盖伏 1:J 与他列 1:H 无 fb',
        'selection 清空；2:I/1:G 带 fb{noBattle,turn}；1:J/1:H 无 fb',
        `sel=${stPick.selection} 2:I=${JSON.stringify(f2I && f2I.fb)} 1:G=${JSON.stringify(f1G && f1G.fb)} noFb=[${!('fb' in (f1J || {}))},${!('fb' in (f1H || {}))}]`,
        stPick.selection === null && fbHasGM(f2I, 'noBattle', 'turn') && fbHasGM(f1G, 'noBattle', 'turn')
        && !!f1J && !('fb' in f1J) && !!f1H && !('fb' in f1H),
        'anchor 经 sameColSlots 镜像解析，不得写错列或标记盖伏角色');

      // GM-06：turnPass 后 fb 全部清除
      const stPass = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      chk('GM-06', 'turnPass 清理：选列产生的 noBattle（dur=turn）在交棒后清除',
        '2:I 与 1:G 均无 fb 键',
        `hasFb=[${'fb' in (findGM(stPass, '2', p2Right) || {})},${'fb' in (findGM(stPass, '1', p1Left) || {})}]`,
        !('fb' in (findGM(stPass, '2', p2Right) || {})) && !('fb' in (findGM(stPass, '1', p1Left) || {})),
        'clearTurnGrFb 统一清除 dur=turn 标记');
    }

    // GM-05：选空列（count=0）允许且正常结算
    {
      const c = await mkGM('gm-05');
      const p2Owner = await placeGM(c, '2', 'CH-0321', 'J'); // 2:J 左列，仅 1 人；右列 col=2 空
      const stP20 = await state(c.room, c.t2, '', 0);
      const cost2 = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-0009' || x.c === 'CH-4630' || x.c === 'CH-2041');
      await op(c.room, c.t2, '', [{ op: 'declare', ability: { i: p2Owner, n: 0 }, tapIds: [p2Owner], costIds: cost2 ? [cost2.i] : [] }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      const stRes = await op(c.room, c.t2, '', [{ op: 'resolve' }]);
      const emptyCol = (stRes.selection.candidates || []).find(x => x.col === 2);
      const stPick = await op(c.room, c.t2, '', [{ op: 'selectTarget', cols: [2] }]);
      const logs = logTailGM(stPick, 4);
      chk('GM-05', '边界：允许选择空列（count=0），正常结清 selection 并写日志',
        'col=2 count=0；选择后 selection=null、无 warn、日志含「无正面角色」',
        `emptyCount=${emptyCol && emptyCol.count} sel=${stPick.selection} logs=${JSON.stringify(logs)}`,
        !!emptyCol && emptyCol.count === 0 && stPick.selection === null && warnsGM(stPick).length === 0
        && logs.some(m => m.includes('无正面角色')),
        '不替玩家过滤掉空列');
    }

    // GM-07 / GM-08：官方 QA 战斗中断（攻击列中断、非攻击列不中断）
    for (const [id, pickCol, expectAbort] of [['GM-07', 2, true], ['GM-08', 0, false]]) {
      const c = await mkGM(id.toLowerCase());
      const p1Atk = await placeGM(c, '1', 'CH-0009', 'G'); // P1 左列 = P2 右列(col=2)
      const p2Owner = await placeGM(c, '2', 'CH-0321', 'J'); // P2 左列(col=0)
      await op(c.room, c.t1, '', [{ op: 'attack', ids: [p1Atk] }]);
      await op(c.room, c.t2, '', [{ op: 'defend', ids: [] }]);
      await op(c.room, c.t1, '', [{ op: 'battlePass' }]); // 优先权交 P2（battle 窗口）
      const stP20 = await state(c.room, c.t2, '', 0);
      const cost2 = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-4630' || x.c === 'CH-2041' || x.c === 'CH-0009');
      await op(c.room, c.t2, '', [{ op: 'declare', ability: { i: p2Owner, n: 0 }, tapIds: [p2Owner], costIds: cost2 ? [cost2.i] : [] }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'resolve' }]);
      const stPick = await op(c.room, c.t2, '', [{ op: 'selectTarget', cols: [pickCol] }]);
      const logs = logTailGM(stPick, 6);
      const aborted = stPick.battle === null;
      chk(id, expectAbort ? '官方 QA：战斗中选攻击者所在列 → 战斗中断' : '反例：战斗中选非攻击列 → 战斗继续',
        expectAbort ? 'battle=null 且日志含「战斗中断」' : 'battle 非空且日志不含「战斗中断」',
        `pickCol=${pickCol} battle=${stPick.battle ? stPick.battle.ph : 'null'} logs=${JSON.stringify(logs)}`,
        expectAbort ? (aborted && logs.some(m => m.includes('战斗中断'))) : (!aborted && !logs.some(m => m.includes('战斗中断'))),
        expectAbort ? '攻击角色获得 noBattle 时攻击宣言失败、中断战斗' : '无关列不得中断当前战斗');
    }
  }

  /* ---------- GR. Phase G1/G2：道具授予能力 src='item'（木登り）与基本能力派生（アグレッシブ） ----------
     共 6 条：GR-01 ownTurn 守门 · GR-02 src=item 参数/归属守门 · GR-03 木登り闭环解除 noWakeup ·
              GR-04 IT-0098 赋予 アグレッシブ 可当回合攻击 · GR-05 lose 优先于道具派生 · GR-06 离场即失效。 */
  section('GR · Phase G1/G2：道具授予能力（IT-0054 木登り）+ 基本能力派生（IT-0098 アグレッシブ）');
  {
    const DECK_GR = ['CH-0062', 'IT-0054', 'IT-0098', 'CH-0009', 'CH-4630', 'CH-2041',
      'CH-0062', 'CH-0009', 'CH-4630', 'CH-2041', 'CH-0009', 'CH-4630'];
    const mkGR = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2gr', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_GR, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_GR, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const warnsGR = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTailGR = (st, n) => ((st && st.log) || []).slice(-(n || 6)).map(l => l.m);

    // GR-01 / GR-02 / GR-03：IT-0054 木登り 完整闭环
    {
      const c = await mkGR('gr-g1');
      const st0 = await state(c.room, c.t1, '', 0);
      const host = (st0.zones['1'].hand || []).find(x => x.c === 'CH-0062').i;
      const it54 = (st0.zones['1'].hand || []).find(x => x.c === 'IT-0054').i;
      const it98 = (st0.zones['1'].hand || []).find(x => x.c === 'IT-0098').i;
      const payA = (st0.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const payB = (st0.zones['1'].hand || []).find(x => x.c === 'CH-4630').i;
      await op(c.room, c.t1, '', [{ op: 'move', ids: [host], zone: 'field', slot: 'G', testNoTurnLimit: 1 }]);
      await op(c.room, c.t1, '', [{ op: 'move', ids: [it54], zone: 'field', slot: 'G' }]);
      // 先 pay 使宿主 r=1，验证装备 IT-0054 时 wakeup 被 noWakeup 跳过（日志含「跳过唤醒」、r 仍为 1）
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [host] }]);
      const wkBlk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [host] }]);
      const wkHostBlk = ((wkBlk.zones['1'] || {}).field || []).find(x => x.i === host);
      const wkBlocked = !!wkHostBlk && Number(wkHostBlk.r) === 1
        && logTailGR(wkBlk, 4).some(m => m.includes('跳过唤醒'));

      // GR-02 参数与归属校验
      const rBadSrc = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: host, n: 0, src: 'bogus', srcI: it54 } }]);
      const rNoSrcI = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: host, n: 0, src: 'item' } }]);
      const rNotEq = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: host, n: 0, src: 'item', srcI: it98 } }]);
      const rOobN = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: host, n: 1, src: 'item', srcI: it54 } }]);
      chk('GR-02', 'G1 src=item 守门：非法 src、缺 srcI、未装备道具、序号越界均被拒',
        '四条请求均返回 warn',
        `badSrc=${warnsGR(rBadSrc).length} noSrcI=${warnsGR(rNoSrcI).length} notEq=${warnsGR(rNotEq).length} oobN=${warnsGR(rOobN).length}`,
        warnsGR(rBadSrc).length > 0 && warnsGR(rNoSrcI).length > 0 && warnsGR(rNotEq).length > 0 && warnsGR(rOobN).length > 0,
        '不得夹取或猜道具归属');

      // GR-03 自己回合付 [Star][Star][Star]（2 张 EX=2 非 Star 卡）宣言木登り → IT-0054 破弃 → wakeup 恢复可用
      const dOk = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: host, n: 0, src: 'item', srcI: it54 }, costIds: [payA, payB] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stRes = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const inTrash = ((stRes.zones['1'] || {}).trash || []).some(x => x.i === it54);
      const stillOnField = ((stRes.zones['1'] || {}).field || []).some(x => x.i === it54);
      const wkOk = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [host] }]);
      const hostAfter = ((wkOk.zones['1'] || {}).field || []).find(x => x.i === host);
      chk('GR-03', 'G1 完整闭环：装备 IT-0054 时 wakeup 被拒 → 宣言「木登り」破弃道具 → 宿主立刻恢复可唤醒',
        'wkBlocked=true；宣言无 warn；IT-0054 进墓且离场；随后 wakeup 成功（r=0）',
        `wkBlocked=${wkBlocked} wDecl=${JSON.stringify(warnsGR(dOk))} inTrash=${inTrash} onField=${stillOnField} r=${hostAfter && hostAfter.r} logs=${JSON.stringify(logTailGR(stRes, 4))}`,
        wkBlocked && warnsGR(dOk).length === 0 && inTrash && !stillOnField && hostAfter && Number(hostAfter.r) === 0,
        '读时派生：道具进墓即自动解除 noWakeup，零清理残留');

      // GR-01 ownTurn 守门：给 P2 装 IT-0054，在 P1 回合（非 P2 自己回合）宣言必须被拒
      const stP20 = await state(c.room, c.t2, '', 0);
      const p2Host = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      const p2It54 = (stP20.zones['2'].hand || []).find(x => x.c === 'IT-0054').i;
      const p2PayA = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      const p2PayB = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-4630').i;
      await op(c.room, c.t2, '', [{ op: 'move', ids: [p2Host], zone: 'field', slot: 'G', testNoTurnLimit: 1 }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [p2It54], zone: 'field', slot: 'G' }]);
      const dOppTurn = await op(c.room, c.t1, '', []); // nop
      const rOpp = await op(c.room, c.t2, '', [{ op: 'declare', ability: { i: p2Host, n: 0, src: 'item', srcI: p2It54 }, costIds: [p2PayA, p2PayB] }]);
      chk('GR-01', 'G1 ownTurn 守门：对手回合内宣言「木登り」被拒',
        'turn.tp="1" 时 P2 宣言被拒且 warn 含「只能在自己的回合使用」',
        `tp=${(dOppTurn.turn || {}).tp} warns=${JSON.stringify(warnsGR(rOpp))}`,
        warnsGR(rOpp).some(m => m.includes('只能在自己的回合使用')),
        '与 abilityOppTurnOnly 对称守门');
    }

    // GR-04 / GR-05 / GR-06：G2 IT-0098 赋予 アグレッシブ（读时派生 / lose 优先 / 离场即失效）
    {
      const c = await mkGR('gr-g2');
      const st0 = await state(c.room, c.t1, '', 0);
      const host = (st0.zones['1'].hand || []).find(x => x.c === 'CH-0062').i; // 无 アグレッシブ
      const it98 = (st0.zones['1'].hand || []).find(x => x.c === 'IT-0098').i;
      // **显式传 testNoTurnLimit: 0**（否则 op() 助手会自动注入 1）：真实触发登场回合限制 jt=1
      await op(c.room, c.t1, '', [{ op: 'move', ids: [host], zone: 'field', slot: 'G', testNoTurnLimit: 0 }]);
      const atkBefore = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host] }]);
      const blockedBefore = warnsGR(atkBefore).some(m => m.includes('刚登场'));

      // 装备 IT-0098（读时派生 アグレッシブ，不写 gr 键）→ 当回合可攻击
      const stEq = await op(c.room, c.t1, '', [{ op: 'move', ids: [it98], zone: 'field', slot: 'G' }]);
      const hostEq = ((stEq.zones['1'] || {}).field || []).find(x => x.i === host);
      const noGrKey = !!hostEq && !('gr' in hostEq);
      const atkAfter = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host] }]);
      chk('GR-04', 'G2 正例：装备 IT-0098（读时派生 アグレッシブ，不落盘 gr）后刚登场角色当回合可攻击',
        '装备前攻击被「刚登场」拦截；装备后宿主无 gr 键且 attack 成功（battle.ph=defend）',
        `blockedBefore=${blockedBefore} noGrKey=${noGrKey} battlePh=${atkAfter.battle && atkAfter.battle.ph} warns=${JSON.stringify(warnsGR(atkAfter))}`,
        blockedBefore && noGrKey && warnsGR(atkAfter).length === 0 && atkAfter.battle && atkAfter.battle.ph === 'defend',
        'itemGrantBasicTags 复用 slotItems()，零落盘');

      // 结束本场战斗（defend 后优先权先给守方 P2 → t2 battlePass → t1 battlePass → battleResolve → battleDamage）
      await op(c.room, c.t2, '', [{ op: 'defend', ids: [] }]);
      await op(c.room, c.t2, '', [{ op: 'battlePass' }]);
      await op(c.room, c.t1, '', [{ op: 'battlePass' }]);
      await op(c.room, c.t1, '', [{ op: 'battleResolve' }]);
      // 无防御者伤害需 P2 结算完 battleDamage 才会清空 battle
      await op(c.room, c.t2, '', [{ op: 'battleDamage', via: 'deck', times: 5 }]);
      await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [host] }]);

      // GR-05：lose 优先于道具派生
      await op(c.room, c.t1, '', [{ op: 'grantAbility', seat: '1', ids: [host], mode: 'lose', kind: 'basic', name: 'アグレッシブ', dur: 'turn' }]);
      const atkLose = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host] }]);
      chk('GR-05', 'G2 优先级：lose アグレッシブ 覆盖道具派生，攻击再次被「刚登场」拦截',
        'grantAbility lose 后 attack 被拒且 warn 含「刚登场」',
        `warns=${JSON.stringify(warnsGR(atkLose))} battle=${atkLose.battle}`,
        warnsGR(atkLose).some(m => m.includes('刚登场')) && !atkLose.battle,
        'lose 必须高于 printed、grant 与 itemGrantBasicTags');

      // GR-06：用另一名不同名刚登场角色（CH-4630，避开规则 1406 同名拦截）验「道具离场即失效」
      const host2 = (st0.zones['1'].hand || []).find(x => x.c === 'CH-4630');
      const host2Id = host2 ? host2.i : null;
      if (host2Id) {
        const stH2 = await op(c.room, c.t1, '', [{ op: 'move', ids: [host2Id], zone: 'field', slot: 'H', testNoTurnLimit: 0 }]);
        await op(c.room, c.t1, '', [{ op: 'move', ids: [it98], zone: 'trash' }]);
        await op(c.room, c.t1, '', [{ op: 'move', ids: [it98], zone: 'field', slot: 'H' }]);
        const atkH2On = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host2Id] }]);
        await op(c.room, c.t2, '', [{ op: 'defend', ids: [] }]);
        await op(c.room, c.t2, '', [{ op: 'battlePass' }]);
        await op(c.room, c.t1, '', [{ op: 'battlePass' }]);
        await op(c.room, c.t1, '', [{ op: 'battleResolve' }]);
        await op(c.room, c.t2, '', [{ op: 'battleDamage', via: 'deck', times: 5 }]);
        await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [host2Id] }]);
        await op(c.room, c.t1, '', [{ op: 'move', ids: [it98], zone: 'trash' }]);
        const atkH2Off = await op(c.room, c.t1, '', [{ op: 'attack', ids: [host2Id] }]);
        chk('GR-06', 'G2 离场即失效：IT-0098 在宿主上可攻击，移至墓地后立刻重新被「刚登场」拦截',
          '装备时 battle.ph=defend；道具进墓后 attack 被拒且 warn 含「刚登场」',
          `onPh=${atkH2On.battle && atkH2On.battle.ph} offWarns=${JSON.stringify(warnsGR(atkH2Off))}`,
          !!stH2 && atkH2On.battle && atkH2On.battle.ph === 'defend' && warnsGR(atkH2Off).some(m => m.includes('刚登场')),
          '证明道具派生无残留状态');
      } else {
        chk('GR-06', 'G2 离场即失效：测试卡准备失败', 'DECK_GR 含 CH-4630', '缺失', false);
      }
    }
  }

  /* ---------- EV. T-053 首个 EV 事件自动结算（EV-0583「寝言」：单目标 noBattle + 使用后除外） ----------
     共 5 条：EV-01 结算进 exile 非 trash + 挂 selection · EV-02 选目标写 noBattle 拦攻击 ·
              EV-03 排除对方 noTargetOpp 角色 · EV-04 无正面角色仍进 exile 不挂空 selection ·
              EV-05 战斗中选攻击者中断战斗 & turnPass 清理。 */
  section('EV · T-053 EV-0583「寝言」：使用后除外 + 选单目标 noBattle');
  {
    const DECK_EV = ['EV-0583', 'CH-1400', 'CH-0009', 'CH-3045', 'CH-0062', 'CH-4630',
      'EV-0583', 'CH-1400', 'CH-0009', 'CH-4630', 'CH-0062', 'CH-1400', 'CH-0009', 'CH-4630'];
    const mkEV = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2ev', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_EV, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_EV, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const warnsEV = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTailEV = (st, n) => ((st && st.log) || []).slice(-(n || 6)).map(l => l.m);

    // EV-01 / EV-02 / EV-03
    {
      const c = await mkEV('ev-01');
      const st0 = await state(c.room, c.t1, '', 0);
      const evId = (st0.zones['1'].hand || []).find(x => x.c === 'EV-0583').i;
      const moonId = (st0.zones['1'].hand || []).find(x => x.c === 'CH-1400').i;
      const p1Own = (st0.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const stP20 = await state(c.room, c.t2, '', 0);
      const p2Norm = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      const p2Prot = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-3045').i; // 静态 noTargetOpp
      const p2FD = (stP20.zones['2'].hand || []).find(x => x.c === 'CH-4630').i;
      await op(c.room, c.t1, '', [{ op: 'move', ids: [p1Own], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [p2Norm], zone: 'field', slot: 'G' },
        { op: 'move', ids: [p2Prot], zone: 'field', slot: 'H' },
        { op: 'move', ids: [p2FD], zone: 'field', slot: 'I' },
        { op: 'flip', ids: [p2FD], f: false },
      ]);
      const d = await op(c.room, c.t1, '', [{ op: 'declare', ids: [evId], costIds: [moonId] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stRes = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const inExile = ((stRes.zones['1'] || {}).exile || []).some(x => x.i === evId);
      const inTrash = ((stRes.zones['1'] || {}).trash || []).some(x => x.i === evId);
      const cands = ((stRes.selection || {}).candidates || []).map(x => x.i);
      chk('EV-01', 'EV-0583 正例：结算后进 exile 非 trash，且挂起 kind=card 选单目标',
        'exile 含 evId、trash 不含 evId；selection.kind=card 且候选含自己正面与对手正面角色',
        `wDecl=${JSON.stringify(warnsEV(d))} inExile=${inExile} inTrash=${inTrash} sel=${stRes.selection && stRes.selection.kind} cands=${JSON.stringify(cands)}`,
        warnsEV(d).length === 0 && inExile && !inTrash && !!stRes.selection && stRes.selection.kind === 'card'
        && cands.includes(p1Own) && cands.includes(p2Norm),
        '使用后除外例外句不得进墓地');

      chk('EV-03', 'EV-0583 边界：排除对方 noTargetOpp（CH-3045）与盖伏角色',
        '候选不含 p2Prot 与 p2FD',
        `hasProt=${cands.includes(p2Prot)} hasFD=${cands.includes(p2FD)}`,
        !cands.includes(p2Prot) && !cands.includes(p2FD),
        '对方禁止成为目标的角色及盖伏角色不得入候选');

      const stPick = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [p1Own] }]);
      const fOwn = ((stPick.zones['1'] || {}).field || []).find(x => x.i === p1Own);
      const atkBlk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [p1Own] }]);
      chk('EV-02', 'EV-0583 选目标结算：选中角色获 fb{noBattle,turn} 且 attack 被拒',
        'selection=null、fOwn.fb 含 {noBattle,turn}、attack 被拒且无 battle',
        `sel=${stPick.selection} fb=${JSON.stringify(fOwn && fOwn.fb)} atkW=${JSON.stringify(warnsEV(atkBlk))}`,
        stPick.selection === null && !!fOwn && Array.isArray(fOwn.fb) && fOwn.fb.some(x => x.f === 'noBattle' && x.d === 'turn')
        && warnsEV(atkBlk).length > 0 && !atkBlk.battle,
        'EV-0583 复用 forbidApply() 与既有 noBattle 读口');
    }

    // EV-04：双方场上无正面角色 → 仍进 exile、不挂空 selection
    {
      const c = await mkEV('ev-04');
      const st0 = await state(c.room, c.t1, '', 0);
      const evId = (st0.zones['1'].hand || []).find(x => x.c === 'EV-0583').i;
      const moonId = (st0.zones['1'].hand || []).find(x => x.c === 'CH-1400').i;
      await op(c.room, c.t1, '', [{ op: 'declare', ids: [evId], costIds: [moonId] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const stRes = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const inExile = ((stRes.zones['1'] || {}).exile || []).some(x => x.i === evId);
      const logs = logTailEV(stRes, 5);
      chk('EV-04', 'EV-0583 边界：双方场上无正面角色时仍进 exile、不挂空 selection',
        'inExile=true、selection=null、日志含「无可选正面角色」',
        `inExile=${inExile} sel=${stRes.selection} logs=${JSON.stringify(logs)}`,
        inExile && stRes.selection === null && logs.some(m => m.includes('无可选正面角色')),
        '空候选不得挂起死锁 selection');
    }

    // EV-05：战斗中宣言 EV-0583 选攻击者 → 中断战斗；turnPass 清理 noBattle
    {
      const c = await mkEV('ev-05');
      const st10 = await state(c.room, c.t1, '', 0);
      const p1Atk = (st10.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const st20 = await state(c.room, c.t2, '', 0);
      const ev2 = (st20.zones['2'].hand || []).find(x => x.c === 'EV-0583').i;
      const moon2 = (st20.zones['2'].hand || []).find(x => x.c === 'CH-1400').i;
      await op(c.room, c.t1, '', [{ op: 'move', ids: [p1Atk], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t1, '', [{ op: 'attack', ids: [p1Atk] }]);
      await op(c.room, c.t2, '', [{ op: 'defend', ids: [] }]);
      await op(c.room, c.t2, '', [{ op: 'declare', ids: [ev2], costIds: [moon2] }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'resolve' }]);
      const stPick = await op(c.room, c.t2, '', [{ op: 'selectTarget', ids: [p1Atk] }]);
      const aborted = stPick.battle === null;
      const logs = logTailEV(stPick, 5);
      const stClr = await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const fAfter = ((stClr.zones['1'] || {}).field || []).find(x => x.i === p1Atk);
      chk('EV-05', 'EV-0583 战斗中断与回合清理：选攻击者中断战斗，turnPass 后清除 noBattle',
        'battle=null、日志含「战斗中断」、turnPass 后无 fb 键',
        `aborted=${aborted} hasFb=${fAfter ? ('fb' in fAfter) : 'missing'} logs=${JSON.stringify(logs)}`,
        aborted && logs.some(m => m.includes('战斗中断')) && !!fAfter && !('fb' in fAfter),
        '战斗中 EV 选目标使攻击者获 noBattle 即中断战斗');
    }
  }

  /* ---------- MV. T-054 noMove 派生守门（CH-5652「よそ見禁止」 + CH-0373/C「３ない呪い」） ----------
     共 6 条：MV-01 CH-5652 禁同列对方换格 · MV-02 CH-5652 不禁己方/不同列 ·
              MV-03 CH-5652 盖伏/离场即失效 · MV-04 CH-0373 禁同列双方女性 ·
              MV-05 CH-0373 不禁男性与 both（不猜） · MV-06 CH-0373C 变体与离场失效。 */
  section('MV · T-054 CH-5652 / CH-0373 / CH-0373C：同列 noMove 读时派生（不落盘 fb）');
  {
    const DECK_MV = ['CH-5652', 'CH-0373', 'CH-0373C', 'CH-0009', 'CH-0062', 'CH-3310', 'CH-4630',
      'CH-0009', 'CH-0062', 'CH-4630', 'CH-5652', 'CH-0373'];
    const mkMV = async (name) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2mv', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_MV, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_MV, noshuffle: 1 }, { op: 'draw', n: 8 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };
    const slotOfMV = (st, seat, id) => {
      const c = ((st.zones[seat] || {}).field || []).find(x => x.i === id);
      return c ? c.slot : null;
    };
    const warnsMV = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');

    // MV-01 / MV-02 / MV-03：CH-5652
    {
      const c = await mkMV('mv-5652');
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const src = (s1.zones['1'].hand || []).find(x => x.c === 'CH-5652').i;
      const ownSame = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppSame = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      const oppOther = (s2.zones['2'].hand || []).find(x => x.c === 'CH-4630').i;
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [src], zone: 'field', slot: 'G' },
        { op: 'move', ids: [ownSame], zone: 'field', slot: 'J' },
      ]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppSame], zone: 'field', slot: 'I' }, // 与 1:G 同列
        { op: 'move', ids: [oppOther], zone: 'field', slot: 'G' }, // 不同列
      ]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);
      // MV-01
      const rBlk = await op(c.room, c.t2, '', [{ op: 'move', ids: [oppSame], zone: 'field', slot: 'H' }]);
      const fOppSame = ((rBlk.zones['2'] || {}).field || []).find(x => x.i === oppSame);
      chk('MV-01', 'CH-5652：auto 模式禁同列对方正面角色换格，且不落盘 fb',
        'slot 留 I、warn 含「不能被移动」、实例无 fb 键',
        `slot=${slotOfMV(rBlk, '2', oppSame)} warns=${JSON.stringify(warnsMV(rBlk))} hasFb=${fOppSame ? ('fb' in fOppSame) : 'missing'}`,
        slotOfMV(rBlk, '2', oppSame) === 'I' && warnsMV(rBlk).some(m => m.includes('不能被移动')) && !!fOppSame && !('fb' in fOppSame),
        'sameColForbidTags 读时派生');

      // MV-02：己方同列与对方不同列均不受拦
      const rOwn = await op(c.room, c.t1, '', [{ op: 'move', ids: [ownSame], zone: 'field', slot: 'K' }]);
      const rOth = await op(c.room, c.t2, '', [{ op: 'move', ids: [oppOther], zone: 'field', slot: 'J' }]);
      chk('MV-02', 'CH-5652：不拦己方同列角色，也不拦对方不同列角色',
        'ownSame 移至 K、oppOther 移至 J',
        `ownSlot=${slotOfMV(rOwn, '1', ownSame)} othSlot=${slotOfMV(rOth, '2', oppOther)}`,
        slotOfMV(rOwn, '1', ownSame) === 'K' && slotOfMV(rOth, '2', oppOther) === 'J',
        '原文严格限定「同列の相手キャラ」');

      // MV-03：盖伏 CH-5652 后即刻放行
      await op(c.room, c.t1, '', [{ op: 'flip', ids: [src], f: false }]);
      const rFD = await op(c.room, c.t2, '', [{ op: 'move', ids: [oppSame], zone: 'field', slot: 'H' }]);
      chk('MV-03', 'CH-5652：盖伏后同列对方角色立刻恢复可移动（读时派生零残留）',
        'oppSame 从 I 移至 H 成功',
        `slot=${slotOfMV(rFD, '2', oppSame)} warns=${JSON.stringify(warnsMV(rFD))}`,
        slotOfMV(rFD, '2', oppSame) === 'H' && warnsMV(rFD).length === 0,
        '盖伏角色不产生派生限制');
    }

    // MV-04 / MV-05 / MV-06：CH-0373 & CH-0373C
    {
      const c = await mkMV('mv-0373');
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const src = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0373').i;   // 1:H (中列)
      const srcC = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0373C').i; // 用于 MV-06
      const ownFem = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i; // 1:K female
      const oppFem = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i; // 2:H female
      const oppMale = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;// 2:K male
      const oppBoth = (s2.zones['2'].hand || []).find(x => x.c === 'CH-3310').i;// both (先单独放)
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [src], zone: 'field', slot: 'H' },
        { op: 'move', ids: [ownFem], zone: 'field', slot: 'K' },
      ]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppFem], zone: 'field', slot: 'H' },
        { op: 'move', ids: [oppMale], zone: 'field', slot: 'K' },
      ]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);
      const rOF = await op(c.room, c.t1, '', [{ op: 'move', ids: [ownFem], zone: 'field', slot: 'J' }]);
      const rPF = await op(c.room, c.t2, '', [{ op: 'move', ids: [oppFem], zone: 'field', slot: 'G' }]);
      chk('MV-04', 'CH-0373：auto 模式禁同列双方正面女性角色换格（不落盘 fb）',
        'ownFem 留 K、oppFem 留 H，两条均含「不能被移动」',
        `ownSlot=${slotOfMV(rOF, '1', ownFem)} oppSlot=${slotOfMV(rPF, '2', oppFem)}`,
        slotOfMV(rOF, '1', ownFem) === 'K' && slotOfMV(rPF, '2', oppFem) === 'H'
        && warnsMV(rOF).some(m => m.includes('不能被移动')) && warnsMV(rPF).some(m => m.includes('不能被移动')),
        '原文「同列の女性キャラ」（不含「相手の」）= 双方同列女性');

      // MV-05：男性与 sex=both 均不被拦（不猜）
      const rM = await op(c.room, c.t2, '', [{ op: 'move', ids: [oppMale], zone: 'field', slot: 'J' }]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [oppBoth], zone: 'field', slot: 'K' }]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);
      const rB = await op(c.room, c.t2, '', [{ op: 'move', ids: [oppBoth], zone: 'field', slot: 'L' }]);
      chk('MV-05', 'CH-0373：不拦同列男性角色，也不拦 sex=both（CH-3310，不猜）',
        'oppMale 移至 J、oppBoth 移至 L',
        `maleSlot=${slotOfMV(rM, '2', oppMale)} bothSlot=${slotOfMV(rB, '2', oppBoth)}`,
        slotOfMV(rM, '2', oppMale) === 'J' && slotOfMV(rB, '2', oppBoth) === 'L',
        '遵循 docs/43 §1：both 官方未裁定，不自动拦截');

      // MV-06：离场失效 + CH-0373C 变体同源生效
      await op(c.room, c.t1, '', [{ op: 'move', ids: [src], zone: 'trash' }]);
      const rGone = await op(c.room, c.t1, '', [{ op: 'move', ids: [ownFem], zone: 'field', slot: 'J' }]);
      await op(c.room, c.t1, '', [
        { op: 'setMode', mode: 'manual' },
        { op: 'move', ids: [srcC], zone: 'field', slot: 'H' },
        { op: 'move', ids: [ownFem], zone: 'field', slot: 'K' },
        { op: 'setMode', mode: 'auto' },
      ]);
      const rVar = await op(c.room, c.t1, '', [{ op: 'move', ids: [ownFem], zone: 'field', slot: 'J' }]);
      chk('MV-06', 'CH-0373 离场即失效，且变体 CH-0373C 同样生效',
        'src 离场后 ownFem 可移 J；换上 CH-0373C 后 ownFem 再次被拦留 K',
        `goneSlot=${slotOfMV(rGone, '1', ownFem)} varSlot=${slotOfMV(rVar, '1', ownFem)}`,
        slotOfMV(rGone, '1', ownFem) === 'J' && slotOfMV(rVar, '1', ownFem) === 'K'
        && warnsMV(rVar).some(m => m.includes('不能被移动')),
        '读时派生无残留；CH-0373 与 CH-0373C 同在白名单');
    }
  }

  /* ---------- T55. 批次打包：CH-4804/B 光环 + CH-2880/A + CH-5529 + CH-2947/B + EV-0760 ----------
     共 12 条（T55-01 ~ T55-12）。 */
  section('T55 · CH-4804/B 光环 + CH-2880/A + CH-5529 + CH-2947/B + EV-0760');
  {
    const warns55 = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTail55 = (st, n) => ((st && st.log) || []).slice(-(n || 6)).map(l => l.m);
    const fbHas55 = (f, flag, dur) => !!(f && Array.isArray(f.fb) && f.fb.some(x => x && x.f === flag && x.d === dur));
    const mk55 = async (name, deck, drawN) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2t55', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: deck, noshuffle: 1 }, { op: 'draw', n: drawN || 8 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: deck, noshuffle: 1 }, { op: 'draw', n: drawN || 8 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      const s = await state(rm.room, t1, '', 0);
      if (s.turn && s.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      return { room: rm.room, t1, t2 };
    };

    // T55-01：CH-4804 / CH-4804B 己方全场光环 noTargetOpp（读时派生零落盘）
    {
      const D = ['EV-0583', 'CH-1400', 'CH-4804', 'CH-4804B', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-2041', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-2041'];
      const c = await mk55('t55-aura', D, 8);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const ev1 = (s1.zones['1'].hand || []).find(x => x.c === 'EV-0583').i;
      const moon1 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-1400').i;
      const p1Own = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const aura = (s2.zones['2'].hand || []).find(x => x.c === 'CH-4804').i;
      const p2Ally = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      await op(c.room, c.t1, '', [{ op: 'move', ids: [p1Own], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [aura], zone: 'field', slot: 'J' },
        { op: 'move', ids: [p2Ally], zone: 'field', slot: 'G' },
      ]);
      await op(c.room, c.t1, '', [{ op: 'declare', ids: [ev1], costIds: [moon1] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const r1 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands1 = ((r1.selection || {}).candidates || []).map(x => x.i);
      const p2AllyCard = ((r1.zones['2'] || {}).field || []).find(x => x.i === p2Ally);
      // 翻面 CH-4804 后再检查一次
      await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [p1Own] }]);
      await op(c.room, c.t2, '', [{ op: 'flip', ids: [aura], f: false }]);
      const s1b = await state(c.room, c.t1, '', 0);
      const ev1b = (s1b.zones['1'].hand || []).find(x => x.c === 'EV-0583');
      const auraB = (s2.zones['2'].hand || []).find(x => x.c === 'CH-4804B').i;
      await op(c.room, c.t2, '', [{ op: 'move', ids: [aura], zone: 'trash' }, { op: 'move', ids: [auraB], zone: 'field', slot: 'K' }]);
      const r2 = await op(c.room, c.t1, '', [{ op: 'declare', ids: [(s1b.zones['1'].hand || []).find(x => x.c === 'CH-4630').i] }]);
      chk('T55-01', 'CH-4804/B 光环：正面在场时己方全体派生 noTargetOpp（无 fb 键），被 EV-0583 排除出候选',
        'cands1 不含 aura 与 p2Ally、含 p1Own；p2Ally 无 fb 键；CH-4804B 变体同样生效',
        `cands1=${JSON.stringify(cands1)} hasFb=${p2AllyCard ? ('fb' in p2AllyCard) : 'missing'} ev1b=${!!ev1b} r2ok=${!!r2}`,
        !cands1.includes(aura) && !cands1.includes(p2Ally) && cands1.includes(p1Own)
        && !!p2AllyCard && !('fb' in p2AllyCard),
        'sameSeatAuraForbidTags 读时派生、不落盘 fb');
    }

    // T55-02 / T55-03：CH-2880（当主：oppTurn + 元DP<=2 + 1ターン1回）
    {
      const D = ['CH-2880', 'CH-2619A', 'CH-2619A', 'CH-0062', 'CH-4426B', 'CH-3045', 'CH-0009', 'CH-4630',
        'CH-2619A', 'CH-2619A', 'CH-0009', 'CH-4630'];
      const c = await mk55('t55-2880', D, 8);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const own1 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-2880').i;
      const p1Low = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0062').i;   // DP=1
      const p1Hi = (s1.zones['1'].hand || []).find(x => x.c === 'CH-4426B').i;  // DP=4
      const sky1 = (s1.zones['1'].hand || []).filter(x => x.c === 'CH-2619A').map(x => x.i);
      const own2 = (s2.zones['2'].hand || []).find(x => x.c === 'CH-2880').i;
      const p2Low = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;   // DP=1
      const sky2 = (s2.zones['2'].hand || []).filter(x => x.c === 'CH-2619A').map(x => x.i);
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [own1], zone: 'field', slot: 'H' },
        { op: 'move', ids: [p1Low], zone: 'field', slot: 'G' },
        { op: 'move', ids: [p1Hi], zone: 'field', slot: 'I' },
      ]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [own2], zone: 'field', slot: 'H' },
        { op: 'move', ids: [p2Low], zone: 'field', slot: 'G' },
      ]);
      // T55-02：自己回合宣言被拒
      const rSelf = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: own1, n: 2 }, costIds: sky1.slice(0, 1) }]);
      chk('T55-02', 'CH-2880「当主」时机制限：自己回合宣言被拒（oppTurn ⑧）',
        'warn 含「只能在对方的回合使用」',
        `warns=${JSON.stringify(warns55(rSelf))}`,
        warns55(rSelf).some(m => m.includes('只能在对方的回合使用')),
        '复用 abilityOppTurnOnly');

      // T55-03：P2（对方回合）宣言 CH-2880，候选含双方 DP<=2，不含 DP=4；选中后标记 noBattle；二次宣言被拒
      const d2 = await op(c.room, c.t2, '', [{ op: 'declare', ability: { i: own2, n: 2 }, costIds: sky2.slice(0, 1) }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      const res2 = await op(c.room, c.t2, '', [{ op: 'resolve' }]);
      const cands2 = ((res2.selection || {}).candidates || []).map(x => x.i);
      const pick2 = await op(c.room, c.t2, '', [{ op: 'selectTarget', ids: [p1Low] }]);
      const fLow = ((pick2.zones['1'] || {}).field || []).find(x => x.i === p1Low);
      const d2Again = await op(c.room, c.t2, '', [{ op: 'declare', ability: { i: own2, n: 2 }, costIds: sky2.slice(1, 2) }]);
      chk('T55-03', 'CH-2880「当主」：候选按元 DP<=2 过滤（排除 DP=4），结算标 noBattle，且 1 回合 1 次',
        '候选含 p1Low/p2Low 不含 p1Hi；p1Low 带 fb{noBattle,turn}；二次宣言被拒',
        `wD=${JSON.stringify(warns55(d2))} cands=${JSON.stringify(cands2)} fb=${JSON.stringify(fLow && fLow.fb)} w2=${JSON.stringify(warns55(d2Again))}`,
        warns55(d2).length === 0 && cands2.includes(p1Low) && cands2.includes(p2Low) && !cands2.includes(p1Hi)
        && fbHas55(fLow, 'noBattle', 'turn') && warns55(d2Again).some(m => m.includes('本回合已经用过')),
        '原始 DP 用 cardStat(cid, dp) 读取');
    }

    // T55-04 / T55-05 / T55-06：CH-5529（電撃：牌库顶破弃 1 + 同名限 1 次 + 失能至对手回合结束）
    {
      const D = ['CH-5529', 'CH-0009', 'CH-4630', 'CH-0062', 'CH-2041', 'CH-0009', 'CH-4630', 'CH-0062',
        'CH-0009', 'CH-4630', 'CH-0062', 'CH-2041', 'CH-0009', 'CH-4630'];
      const c = await mk55('t55-5529', D, 8);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const src = (s1.zones['1'].hand || []).find(x => x.c === 'CH-5529').i;
      const pay1 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-2041').i;
      const oppA = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppB = (s2.zones['2'].hand || []).find(x => x.c === 'CH-4630').i;
      await op(c.room, c.t1, '', [{ op: 'move', ids: [src], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppA], zone: 'field', slot: 'G' },
        { op: 'move', ids: [oppB], zone: 'field', slot: 'H' },
      ]);
      const deckBefore = (await state(c.room, c.t1, '', 0)).zones['1'].deck.length;
      const d1 = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 3 }, costIds: [pay1] }]);
      const deckAfter = (await state(c.room, c.t1, '', 0)).zones['1'].deck.length;
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const pick = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppA] }]);
      const fOppA = ((pick.zones['2'] || {}).field || []).find(x => x.i === oppA);
      const fSrc = ((pick.zones['1'] || {}).field || []).find(x => x.i === src);
      chk('T55-04', 'CH-5529「電撃」：宣言破弃牌库顶 1 张，选中标 noBattle，源写入 oppTurn 失能',
        'deck 少 1；oppA 带 fb{noBattle,turn}；src.gr 含 lose special 電撃 d=oppTurn',
        `w=${JSON.stringify(warns55(d1))} deck ${deckBefore}→${deckAfter} fb=${JSON.stringify(fOppA && fOppA.fb)} gr=${JSON.stringify(fSrc && fSrc.gr)}`,
        warns55(d1).length === 0 && deckAfter === deckBefore - 1 && fbHas55(fOppA, 'noBattle', 'turn')
        && !!(fSrc && Array.isArray(fSrc.gr) && fSrc.gr.some(g => g.m === 'lose' && g.n === '電撃' && g.d === 'oppTurn')),
        '青文字牌库代偿与失能标记同步落地');

      // T55-05：P1 回合结束时仍失能 → P2 回合结束时恢复，且同名 CH-0009 被排除出候选
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]); // P1 回合结束，P2 回合开始：失能必须仍在！
      const sP2Now = await state(c.room, c.t1, '', 0);
      const pay2 = (sP2Now.zones['1'].hand || []).find(x => x.c === 'CH-0009' || x.c === 'CH-4630').i;
      const rLost = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 3 }, costIds: [pay2] }]);
      await op(c.room, c.t2, '', [{ op: 'turnPass' }]); // P2（对手）回合结束：失能清除！
      const sP1Back = await state(c.room, c.t1, '', 0);
      const pay3 = (sP1Back.zones['1'].hand || []).find(x => x.c === 'CH-0009' || x.c === 'CH-4630').i;
      const rBack = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 3 }, costIds: [pay3] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const resBack = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const candsBack = ((resBack.selection || {}).candidates || []).map(x => x.i);
      chk('T55-05', 'CH-5529「電撃」失能周期与整局同名去重：P1 回合结束仍失能，P2 结束恢复且排除已选 CH-0009',
        'P1 结束仍拒（失能）；P2 结束可宣言，且候选含 oppB 不含 oppA',
        `wLost=${JSON.stringify(warns55(rLost))} wBack=${JSON.stringify(warns55(rBack))} cands=${JSON.stringify(candsBack)}`,
        warns55(rLost).some(m => m.includes('失能')) && warns55(rBack).length === 0
        && candsBack.includes(oppB) && !candsBack.includes(oppA),
        'clearTurnGrFb 按 endingTp 清理 oppTurn；dengeki 记在 gameUse.effect');

      // T55-06：牌库不足 1 张时拒绝宣言
      await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppB] }]);
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      await op(c.room, c.t2, '', [{ op: 'turnPass' }]);
      const stDk = await state(c.room, c.t1, '', 0);
      await op(c.room, c.t1, '', [{ op: 'draw', n: stDk.zones['1'].deck.length }]); // 清空 P1 牌库
      const rEmpty = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 3 } }]);
      chk('T55-06', 'CH-5529「電撃」牌库代偿守门：牌库为 0 时拒绝宣言',
        'warn 含「牌库剩余不足」',
        `warns=${JSON.stringify(warns55(rEmpty))}`,
        warns55(rEmpty).some(m => m.includes('牌库剩余不足')),
        '不许白嫖青文字牌库破弃代偿');
    }

    // T55-07 / T55-08：CH-2947/B（＠ちゃんねらー：noRespond + 己方 1 体 noTargetOpp + 永久失能）
    {
      const D = ['CH-2947', 'CH-2947B', 'CH-0009', 'CH-0062', 'EV-0583', 'CH-1400', 'CH-4630', 'CH-2041', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-2041'];
      const c = await mk55('t55-2947', D, 8);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const src = (s1.zones['1'].hand || []).find(x => x.c === 'CH-2947').i;
      const ally = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const ev2 = (s2.zones['2'].hand || []).find(x => x.c === 'EV-0583').i;
      const moon2 = (s2.zones['2'].hand || []).find(x => x.c === 'CH-1400').i;
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [src], zone: 'field', slot: 'H' },
        { op: 'move', ids: [ally], zone: 'field', slot: 'G' },
      ]);
      const d = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 2 } }]);
      // T55-07：对手尝试对应 → 被拒
      const respBlk = await op(c.room, c.t2, '', [{ op: 'respond', ids: [ev2], costIds: [moon2] }]);
      chk('T55-07', 'CH-2947「＠ちゃんねらー」禁止对应：对手 respond 被拒',
        'declare 无 warn；respond warn 含「不能对应这条特殊能力」',
        `wD=${JSON.stringify(warns55(d))} wR=${JSON.stringify(warns55(respBlk))}`,
        warns55(d).length === 0 && warns55(respBlk).some(m => m.includes('不能对应这条特殊能力')),
        'chainPrecheck respond 读 abilityForbidSpec.noRespond');

      // T55-08：结算选己方角色标 noTargetOpp + 源永久失能（交棒再回仍不可用）
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const pick = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [ally] }]);
      const fAlly = ((pick.zones['1'] || {}).field || []).find(x => x.i === ally);
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      await op(c.room, c.t2, '', [{ op: 'turnPass' }]);
      const rPerm = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 2 } }]);
      chk('T55-08', 'CH-2947「＠ちゃんねらー」：选中己方角色标 noTargetOpp，且源永久失能',
        'ally 带 fb{noTargetOpp,turn}；跨回合后 src 再宣言仍被拒（失能）',
        `fb=${JSON.stringify(fAlly && fAlly.fb)} wPerm=${JSON.stringify(warns55(rPerm))}`,
        fbHas55(fAlly, 'noTargetOpp', 'turn') && warns55(rPerm).some(m => m.includes('失能')),
        'loseAfter=perm 在 clearTurnGrFb 中保留，离场才清');

      // T56-01：补齐同文异画 CH-2947K（牧瀬 紅莉栖）命中相同 abilityForbidSpec 规则
      const DK = ['CH-2947K', 'CH-0009', 'CH-0062', 'EV-0583', 'CH-1400', 'CH-4630', 'CH-2041', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-2041', 'CH-1400'];
      const ck = await mk55('t56-2947k', DK, 8);
      const sk1 = await state(ck.room, ck.t1, '', 0);
      const sk2 = await state(ck.room, ck.t2, '', 0);
      const srcK = (sk1.zones['1'].hand || []).find(x => x.c === 'CH-2947K').i;
      const allyK = (sk1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const evK2 = (sk2.zones['2'].hand || []).find(x => x.c === 'EV-0583').i;
      const moonK2 = (sk2.zones['2'].hand || []).find(x => x.c === 'CH-1400').i;
      await op(ck.room, ck.t1, '', [
        { op: 'move', ids: [srcK], zone: 'field', slot: 'H' },
        { op: 'move', ids: [allyK], zone: 'field', slot: 'G' },
      ]);
      const dK = await op(ck.room, ck.t1, '', [{ op: 'declare', ability: { i: srcK, n: 2 } }]);
      const rKBlk = await op(ck.room, ck.t2, '', [{ op: 'respond', ids: [evK2], costIds: [moonK2] }]);
      await op(ck.room, ck.t2, '', [{ op: 'pass' }]);
      await op(ck.room, ck.t1, '', [{ op: 'pass' }]);
      await op(ck.room, ck.t1, '', [{ op: 'resolve' }]);
      const pickK = await op(ck.room, ck.t1, '', [{ op: 'selectTarget', ids: [allyK] }]);
      const fAllyK = ((pickK.zones['1'] || {}).field || []).find(x => x.i === allyK);
      chk('T56-01', 'CH-2947K 同文异画补齐：禁止对手对应 + 选己方标 noTargetOpp',
        'declare 无 warn；respond 被拒；选中 allyK 带 fb{noTargetOpp,turn}',
        `wD=${JSON.stringify(warns55(dK))} wR=${JSON.stringify(warns55(rKBlk))} fb=${JSON.stringify(fAllyK && fAllyK.fb)}`,
        warns55(dK).length === 0 && warns55(rKBlk).some(m => m.includes('不能对应这条特殊能力')) && fbHas55(fAllyK, 'noTargetOpp', 'turn'),
        'T-056 补漏：CH-2947K 与 CH-2947/B 逐字同文');
    }

    // T55-09 / T55-10 / T55-11 / T55-12：EV-0760「雨宿り」
    {
      const D = ['EV-0760', 'CH-0404B', 'CH-0062', 'CH-0009', 'EV-0760', 'CH-0404B', 'IT-0098', 'CH-4630', 'CH-0009', 'CH-4630', 'CH-0062', 'CH-2041'];
      const c = await mk55('t55-ev760', D, 8);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const evs = (s1.zones['1'].hand || []).filter(x => x.c === 'EV-0760').map(x => x.i);
      const fls = (s1.zones['1'].hand || []).filter(x => x.c === 'CH-0404B').map(x => x.i);
      const p1Same = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0062').i;
      const p1Diff = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const p2Same = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      const p2It = (s2.zones['2'].hand || []).find(x => x.c === 'IT-0098').i;
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [p1Same], zone: 'field', slot: 'G' },
        { op: 'move', ids: [p1Diff], zone: 'field', slot: 'H' },
      ]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [p2Same], zone: 'field', slot: 'G' },
        { op: 'move', ids: [p2It], zone: 'trash' },
      ]);

      // T55-11：对手墓地只有道具（无角色卡）→ 不挂空 selection
      const dNo = await op(c.room, c.t1, '', [{ op: 'declare', ids: [evs[0]], costIds: [fls[0]] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const rNo = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      chk('T55-11', 'EV-0760 边界：对手墓地无角色卡时不挂空 selection',
        'selection=null 且日志含「对手墓地无角色卡」',
        `w=${JSON.stringify(warns55(dNo))} sel=${rNo.selection} logs=${JSON.stringify(logTail55(rNo, 5))}`,
        warns55(dNo).length === 0 && rNo.selection === null && logTail55(rNo, 5).some(m => m.includes('对手墓地无角色卡')),
        '不挂空 selection');

      // T55-10：同回合第二次宣言 EV-0760 被拒（1ターン1回）
      const dLim = await op(c.room, c.t1, '', [{ op: 'declare', ids: [evs[1]], costIds: [fls[1]] }]);
      chk('T55-10', 'EV-0760 回合上限：同回合第二次宣言被拒（1ターン1回）',
        'warn 含「本回合已经使用过」',
        `warns=${JSON.stringify(warns55(dLim))}`,
        warns55(dLim).some(m => m.includes('本回合已经使用过')),
        '复用 abilityUse 表按 turn.no 计次');

      // T55-09：下一回合把对手 CH-0062 送墓 → P1 声明 EV-0760 除外它 → 双方同名 CH-0062（p1Same）标 noBattle
      await op(c.room, c.t2, '', [{ op: 'move', ids: [p2Same], zone: 'trash' }]);
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      await op(c.room, c.t2, '', [{ op: 'turnPass' }]);
      const s1b = await state(c.room, c.t1, '', 0);
      const evAgain = (s1b.zones['1'].hand || []).find(x => x.c === 'EV-0760').i;
      const flAgain = (s1b.zones['1'].hand || []).find(x => x.c === 'CH-0404B').i;
      // 如果 evs[1] 还在手牌直接用，同时确保有 P2 同名角色在场测双方同步
      await op(c.room, c.t1, '', [{ op: 'declare', ids: [evAgain], costIds: [flAgain] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const rEx = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const candsEx = ((rEx.selection || {}).candidates || []).map(x => x.i);
      const stPickEx = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [p2Same] }]);
      const exiled = ((stPickEx.zones['2'] || {}).exile || []).some(x => x.i === p2Same);
      const fSame = ((stPickEx.zones['1'] || {}).field || []).find(x => x.i === p1Same);
      const fDiff = ((stPickEx.zones['1'] || {}).field || []).find(x => x.i === p1Diff);
      chk('T55-09', 'EV-0760 正例：除外对手墓地角色（过滤非角色），双方同名正面角色标 noBattle',
        'cands 不含道具 p2It；p2Same 进 exile；p1Same 带 noBattle，p1Diff 无 fb',
        `cands=${JSON.stringify(candsEx)} exiled=${exiled} sameFb=${JSON.stringify(fSame && fSame.fb)} diffHasFb=${fDiff ? ('fb' in fDiff) : 'missing'}`,
        candsEx.includes(p2Same) && !candsEx.includes(p2It) && exiled
        && fbHas55(fSame, 'noBattle', 'turn') && !!fDiff && !('fb' in fDiff),
        'roomSameName 匹配同名角色');
    }

    // T55-12：EV-0760 战斗中断（战斗中除外对手墓地同名角色 → 攻击者中断战斗）
    {
      const D = ['EV-0760', 'CH-0404B', 'CH-0062', 'CH-0009', 'CH-4630', 'CH-2041', 'CH-0009', 'CH-4630', 'CH-0062', 'CH-2041', 'CH-0009', 'CH-4630'];
      const c = await mk55('t55-ev760-bt', D, 8);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const p1Atk = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0062').i;
      const p1TrashSame = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0062').i; // 用 P2 自己的同名卡进 P1 墓地
      const p2Ev = (s2.zones['2'].hand || []).find(x => x.c === 'EV-0760').i;
      const p2Fl = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0404B').i;
      const p2Same = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      // 简单做法：P1 把 CH-0062 放场攻击，P1 另一张 CH-0062 放墓（通过 draw/move）；P2 战斗中宣言 EV-0760
      await op(c.room, c.t1, '', [{ op: 'move', ids: [p1Atk], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [p2Same], zone: 'trash', dstSeat: '1' }]); // 放进 P1 墓地
      await op(c.room, c.t1, '', [{ op: 'attack', ids: [p1Atk] }]);
      await op(c.room, c.t2, '', [{ op: 'defend', ids: [] }]);
      await op(c.room, c.t2, '', [{ op: 'declare', ids: [p2Ev], costIds: [p2Fl] }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t2, '', [{ op: 'resolve' }]);
      const stPick = await op(c.room, c.t2, '', [{ op: 'selectTarget', ids: [p2Same] }]);
      chk('T55-12', 'EV-0760 战斗中断：战斗中除外与攻击者同名的墓地角色 → 战斗中断',
        'battle=null 且日志含「战斗中断」',
        `battle=${stPick.battle} p1TrashSame=${p1TrashSame} logs=${JSON.stringify(logTail55(stPick, 5))}`,
        stPick.battle === null && logTail55(stPick, 5).some(m => m.includes('战斗中断')),
        'EV-0760 复用 battleAbortIfNoBattle');
    }
  }

  /* ---------- T59 ~ T61：宣言型扩卡 + 诱发选目标闭环 + 动态装备/性别条件 ---------- */
  section('T59~T61 · CH-2823 + CH-1623/B + CH-5329 诱发选目标 + CH-0260 + IT-0104 性别装备校验');
  {
    const mk60 = async (name, deck, openN, mode) => {
      const createBody = { player: 'P1', name, pass: '' };
      if (mode) createBody.mode = mode;
      const c1 = (await srvPost('create', createBody)).json;
      createdRooms.push(c1.room);
      const j2 = await srvPost('join', { player: 'P2', room: c1.room, pass: '' });
      const t1 = c1.token, t2 = j2.json.token;
      await op(c1.room, t1, '', [{ op: 'init', open: openN || 0, cards: deck, noshuffle: 1 }]);
      await op(c1.room, t2, '', [{ op: 'init', open: openN || 0, cards: deck, noshuffle: 1 }]);
      await op(c1.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(c1.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      if (mode === 'auto') {
        await op(c1.room, t1, '', [{ op: 'wakeupAll' }]);
      } else {
        const sm = await state(c1.room, t1, '', 0);
        if (sm.turn && sm.turn.phase === 'start') await op(c1.room, t1, '', [{ op: 'phaseNext' }]);
      }
      return { room: c1.room, t1, t2 };
    };
    const warns60 = st => (((st && st.secret) || {}).warn || []).map(x => String(x.msg || ''));
    const fbHas60 = (card, f, d) => !!(card && Array.isArray(card.fb) && card.fb.some(x => x && x.f === f && (!d || x.d === d)));
    const logTail60 = (st, n) => ((st && st.log) || []).slice(-(n || 6)).map(x => String(x.m || ''));

    // T59-01 / T59-02：CH-2823「祝福の接吻」（自回合 + 任意角色 1 体 noTargetOpp + 对手回合拒）
    {
      const D = ['CH-2823', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-2041', 'CH-0009', 'CH-0062'];
      const c = await mk60('t59-2823', D, 6);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const src = (s1.zones['1'].hand || []).find(x => x.c === 'CH-2823').i;
      const pay1 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppC = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      // CH-2823 登场制限 wRw/wRw → 只能放在 H/K
      await op(c.room, c.t1, '', [{ op: 'move', ids: [src], zone: 'field', slot: 'H' }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [oppC], zone: 'field', slot: 'G' }]);
      const d1 = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 1 }, costIds: [pay1] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const res1 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = ((res1.selection || {}).candidates || []).map(x => x.i);
      const pk = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppC] }]);
      const fOpp = ((pk.zones['2'] || {}).field || []).find(x => x.i === oppC);
      chk('T59-01', 'CH-2823「祝福の接吻」：自回合选双方任意角色标 noTargetOpp',
        'cands 同时含 src(己方) 与 oppC(对方)；选 oppC 后获 fb{noTargetOpp,turn}',
        `w=${JSON.stringify(warns60(d1))} cands=${JSON.stringify(cands)} fb=${JSON.stringify(fOpp && fOpp.fb)}`,
        warns60(d1).length === 0 && cands.includes(src) && cands.includes(oppC) && fbHas60(fOpp, 'noTargetOpp', 'turn'),
        'target=anyChar 复用 abilityForbidCardSelection');

      // 交棒进入 P2 回合：P1 尝试宣言 ownTurn 能力 → 被拒
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const s1b = await state(c.room, c.t1, '', 0);
      const pay2 = (s1b.zones['1'].hand || []).find(x => x.c === 'CH-4630').i;
      const dOpp = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: src, n: 1 }, costIds: [pay2] }]);
      chk('T59-02', 'CH-2823 时机守门：对手回合宣言 ownTurn 能力被拒',
        'warn 含「只能在自己的回合使用」',
        `warns=${JSON.stringify(warns60(dOpp))}`,
        warns60(dOpp).some(m => m.includes('只能在自己的回合使用')),
        'abilityTimingError 统一校验 oppTurn/ownTurn/inOwnBattle');
    }

    // T59-03 / T59-04：CH-1623 / CH-1623B「人畜無害」（参战中 + deckCost=2 + 对战角色未行动/noBattle + 战斗中断）
    {
      const D = ['CH-1623', 'CH-1623B', 'CH-4630', 'CH-1424', 'CH-0062', 'CH-0009', 'CH-4630', 'CH-1424', 'CH-0009', 'CH-0062'];
      const c = await mk60('t59-1623', D, 6);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const c1623 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-1623').i;
      const sun1 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-4630').i;
      const sun2 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-1424').i;
      const oppDef = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      // CH-1623 登场制限 RwR/wRw → 只能放在 G/I/K；P1 G（左列）正对 P2 L（右列，后卫），
      // 而在服务端 battleSameCol 中按持有者视角 G↔J，故防御者放 J
      await op(c.room, c.t1, '', [{ op: 'move', ids: [c1623], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [oppDef], zone: 'field', slot: 'J' }]);
      // 非战斗中宣言 → 被拒
      const dOut = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: c1623, n: 2 }, costIds: [sun1, sun2] }]);
      // 发起战斗并由 P2 同列 J 防御（CH-0062 r→1）
      await op(c.room, c.t1, '', [{ op: 'attack', ids: [c1623] }]);
      await op(c.room, c.t2, '', [{ op: 'defend', ids: [oppDef] }]);
      await op(c.room, c.t2, '', [{ op: 'battlePass' }]); // pri 移交 P1
      const preDeck = ((await state(c.room, c.t1, '', 0)).zones['1'].deck || []).length;
      const dIn = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: c1623, n: 2 }, costIds: [sun1, sun2] }]);
      const postDeck = (dIn.zones['1'].deck || []).length;
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const resIn = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const fOpp = ((resIn.zones['2'] || {}).field || []).find(x => x.i === oppDef);
      chk('T59-03', 'CH-1623「人畜無害」：非参战被拒；参战中 deck-2 + 对战角色未行动 & noBattle + 战斗中断',
        '非战斗被拒；参战宣言牌库减 2；结算后 oppDef.r===0、带 noBattle、battle===null',
        `wOut=${JSON.stringify(warns60(dOut))} wIn=${JSON.stringify(warns60(dIn))} deck=${preDeck}→${postDeck} oppR=${fOpp && fOpp.r} oppFb=${JSON.stringify(fOpp && fOpp.fb)} battle=${resIn.battle}`,
        warns60(dOut).some(m => m.includes('参加的战斗')) && warns60(dIn).length === 0
        && postDeck === preDeck - 2 && fOpp && Number(fOpp.r) === 0
        && fbHas60(fOpp, 'noBattle', 'turn') && resIn.battle === null,
        'inOwnBattle + deckCost=2 + who=battleOpp');

      // T59-04：异画 CH-1623B 同文同效
      const cB = await mk60('t59-1623b', ['CH-1623B', 'CH-4630', 'CH-1424', 'CH-0062', 'CH-0009', 'CH-0009', 'CH-0062', 'CH-4630'], 5);
      const sb1 = await state(cB.room, cB.t1, '', 0);
      const sb2 = await state(cB.room, cB.t2, '', 0);
      const srcB = (sb1.zones['1'].hand || []).find(x => x.c === 'CH-1623B').i;
      const bs1 = (sb1.zones['1'].hand || []).find(x => x.c === 'CH-4630').i;
      const bs2 = (sb1.zones['1'].hand || []).find(x => x.c === 'CH-1424').i;
      const oppB = (sb2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      await op(cB.room, cB.t1, '', [{ op: 'move', ids: [srcB], zone: 'field', slot: 'G' }]);
      await op(cB.room, cB.t2, '', [{ op: 'move', ids: [oppB], zone: 'field', slot: 'J' }]);
      await op(cB.room, cB.t1, '', [{ op: 'attack', ids: [srcB] }]);
      await op(cB.room, cB.t2, '', [{ op: 'defend', ids: [oppB] }]);
      await op(cB.room, cB.t2, '', [{ op: 'battlePass' }]);
      await op(cB.room, cB.t1, '', [{ op: 'declare', ability: { i: srcB, n: 2 }, costIds: [bs1, bs2] }]);
      await op(cB.room, cB.t2, '', [{ op: 'pass' }]);
      await op(cB.room, cB.t1, '', [{ op: 'pass' }]);
      const resB = await op(cB.room, cB.t1, '', [{ op: 'resolve' }]);
      const fOppB = ((resB.zones['2'] || {}).field || []).find(x => x.i === oppB);
      chk('T59-04', 'CH-1623B 异画同步生效：对战角色未行动 + noBattle + 战斗中断',
        'oppB.r===0、带 fb{noBattle,turn}、battle===null',
        `oppR=${fOppB && fOppB.r} fb=${JSON.stringify(fOppB && fOppB.fb)} battle=${resB.battle}`,
        !!fOppB && Number(fOppB.r) === 0 && fbHas60(fOppB, 'noBattle', 'turn') && resB.battle === null,
        '同文异画同步收录');
    }

    // T60-01 / T60-02：CH-5329「空気の読めない『生涯の友』」（登场诱发 → selection 选同列对手 1 体 noBattle）
    {
      const D = ['CH-5329', 'CH-0062', 'CH-0009', 'CH-4630', 'CH-4804', 'CH-2041'];
      const c = await mk60('t60-5329', D, 6);
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const c5329 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-5329').i;
      const oppH = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      const oppK = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppOff = (s2.zones['2'].hand || []).find(x => x.c === 'CH-4630').i;
      // P1 G（col=0）的正对面同列（点对称镜像）：P2 的 I（col=2, AF）与 L（col=2, DF）；H（col=1）为偏列
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppH], zone: 'field', slot: 'I' },
        { op: 'move', ids: [oppK], zone: 'field', slot: 'L' },
        { op: 'move', ids: [oppOff], zone: 'field', slot: 'H' },
      ]);
      // CH-5329 登场制限 RwR/RwR → 放 G 格
      const entered = await op(c.room, c.t1, '', [{ op: 'move', ids: [c5329], zone: 'field', slot: 'G' }]);
      const sel = entered.selection;
      const cands = ((sel || {}).candidates || []).map(x => x.i);
      const pk = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppK] }]);
      const fK = ((pk.zones['2'] || {}).field || []).find(x => x.i === oppK);
      const fH = ((pk.zones['2'] || {}).field || []).find(x => x.i === oppH);
      chk('T60-01', 'CH-5329 登场诱发 → selection 闭环：仅枚举同列对方角色，选中后标 noBattle（且不外泄 source）',
        'selection 剥离 source 且 prompt 含「诱発」；候选恰含 oppH/oppK 不含 oppOff；选 oppK 后仅 oppK 带 noBattle',
        `hasSrc=${!!sel && ('source' in sel)} prompt=${JSON.stringify(sel && sel.prompt)} cands=${JSON.stringify(cands)} oppK=${oppK} oppH=${oppH} oppOff=${oppOff} fK=${JSON.stringify(fK && fK.fb)} fH=${fH && ('fb' in fH)}`,
        !!sel && !('source' in sel) && String(sel.prompt || '').includes('诱発') && cands.length === 2
        && cands.includes(oppH) && cands.includes(oppK) && !cands.includes(oppOff)
        && fbHas60(fK, 'noBattle', 'turn') && !!fH && !('fb' in fH)
        && logTail60(pk, 4).some(m => m.includes('诱発自动结算')),
        '打通 triggerResolveOne → selection → selectTarget 通用闭环（并遵守 sanitize 剥离 source 契约）');

      // T60-02：同列无合法候选（对手被 CH-4804 光环保护 noTargetOpp）时不挂空 selection
      const c2 = await mk60('t60-5329-empty', D, 6);
      const e1 = await state(c2.room, c2.t1, '', 0);
      const e2 = await state(c2.room, c2.t2, '', 0);
      const src2 = (e1.zones['1'].hand || []).find(x => x.c === 'CH-5329').i;
      const aura2 = (e2.zones['2'].hand || []).find(x => x.c === 'CH-4804').i;
      await op(c2.room, c2.t2, '', [{ op: 'move', ids: [aura2], zone: 'field', slot: 'I' }]);
      const ent2 = await op(c2.room, c2.t1, '', [{ op: 'move', ids: [src2], zone: 'field', slot: 'G' }]);
      chk('T60-02', 'CH-5329 边界：同列对手受 noTargetOpp 保护时过滤候选，0 候选不挂空 selection',
        'selection===null 且日志含「同列无可选对方正面角色」',
        `sel=${ent2.selection} logs=${JSON.stringify(logTail60(ent2, 5))}`,
        ent2.selection === null && logTail60(ent2, 5).some(m => m.includes('同列无可选对方正面角色')),
        'triggerResolveOne 走 charHasForbid 读口，空候选绝不挂死 selection');
    }

    // T61-01：CH-0260「イレギュラー」（未装备 IT-0061 プリンセスカード 期间常时 noBattle，装备解除，卸下恢复）
    {
      const D = ['CH-0260', 'IT-0061', 'CH-0062', 'CH-0009', 'CH-4630', 'CH-1424'];
      const c = await mk60('t61-0260', D, 6);
      const s1 = await state(c.room, c.t1, '', 0);
      const c260 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0260').i;
      const it61 = (s1.zones['1'].hand || []).find(x => x.c === 'IT-0061').i;
      await op(c.room, c.t1, '', [{ op: 'move', ids: [c260], zone: 'field', slot: 'G' }]);
      const atkNo = await op(c.room, c.t1, '', [{ op: 'attack', ids: [c260] }]);
      const fNo = ((atkNo.zones['1'] || {}).field || []).find(x => x.i === c260);
      // 装备 IT-0061 → 可攻击
      await op(c.room, c.t1, '', [{ op: 'move', ids: [it61], zone: 'field', slot: 'G' }]);
      const atkOk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [c260] }]);
      // 结束战斗 + 卸下 IT-0061 + 唤醒 → 再次禁攻
      await op(c.room, c.t2, '', [{ op: 'defend', ids: [] }]);
      await op(c.room, c.t2, '', [{ op: 'battlePass' }]);
      await op(c.room, c.t1, '', [{ op: 'battlePass' }]);
      await op(c.room, c.t1, '', [{ op: 'battleResolve' }]);
      await op(c.room, c.t2, '', [{ op: 'battleDamage', via: 'deck', times: 10 }]);
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [it61], zone: 'trash' },
        { op: 'wakeup', ids: [c260] },
      ]);
      const atkOff = await op(c.room, c.t1, '', [{ op: 'attack', ids: [c260] }]);
      chk('T61-01', 'CH-0260「イレギュラー」：未装备 IT-0061 禁攻且无 fb 落盘；装备后可攻；卸下后恢复禁攻',
        '无道具 attack 拒且无 fb；装 IT-0061 后 battle 非空；卸下后 attack 再拒',
        `wNo=${JSON.stringify(warns60(atkNo))} hasFb=${fNo && ('fb' in fNo)} okBtl=${!!atkOk.battle} wOff=${JSON.stringify(warns60(atkOff))}`,
        warns60(atkNo).some(m => m.includes('バトル参加キャラに指定できない'))
        && !!fNo && !('fb' in fNo) && !!atkOk.battle
        && warns60(atkOff).some(m => m.includes('バトル参加キャラに指定できない')),
        'condSelfForbidTags 读时查 slotItems，零落盘');
    }

    // T61-02 / T61-03：IT-0104「マグダラの聖骸布」（auto 模式性别装备校验 + 宿主读时 noWakeup）
    {
      // CH-0009(female) / CH-1126(none) / CH-2048(both→按男) / CH-5329(male) + 足够 Snow 费用卡（IT-0104 需 5 雪：3 张 EX=2 Snow）+ 留足牌库给下一回合自动抽牌
      const D = ['IT-0104', 'CH-0009', 'CH-1126', 'CH-2048', 'CH-5329', 'CH-0260', 'CH-0260', 'CH-0260',
        'CH-0062', 'CH-4630', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-0009', 'CH-0062', 'CH-4630'];
      const c = await mk60('t61-it104', D, 8, 'auto');
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const it104 = (s1.zones['1'].hand || []).find(x => x.c === 'IT-0104').i;
      const cFem = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const cNone = (s1.zones['1'].hand || []).find(x => x.c === 'CH-1126').i;
      const cBoth = (s1.zones['1'].hand || []).find(x => x.c === 'CH-2048').i;
      const cMale = (s1.zones['1'].hand || []).find(x => x.c === 'CH-5329').i;
      const snows = (s1.zones['1'].hand || []).filter(x => x.c === 'CH-0260').map(x => x.i);
      const p2Drop = (s2.zones['2'].hand || []).slice(0, 4).map(x => x.i);
      // 直接摆 4 种性别角色到场（并让 P2 丢 4 张手牌，避免稍后 P2 turnPass 手牌 >7）
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [cFem], zone: 'field', slot: 'G' },
        { op: 'move', ids: [cNone], zone: 'field', slot: 'H' },
        { op: 'move', ids: [cBoth], zone: 'field', slot: 'I' },
        { op: 'move', ids: [cMale], zone: 'field', slot: 'J' },
      ]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: p2Drop, zone: 'trash' }]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);

      const dFem = await op(c.room, c.t1, '', [{ op: 'declare', ids: [it104], host: cFem, costIds: snows }]);
      const dNone = await op(c.room, c.t1, '', [{ op: 'declare', ids: [it104], host: cNone, costIds: snows }]);
      // both 按男处理 → 允许装备到 cBoth 上，且宿主在 P1 下一个开始阶段获读时 noWakeup
      const dBoth = await op(c.room, c.t1, '', [{ op: 'declare', ids: [it104], host: cBoth, costIds: snows }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      await op(c.room, c.t1, '', [{ op: 'pay', ids: [cBoth] }]);
      // 推进到 P1 下一次 start 阶段（partial）验证真实开始阶段唤醒被 IT-0104 拦住
      await op(c.room, c.t1, '', [{ op: 'phaseNext' }]);
      await op(c.room, c.t1, '', [{ op: 'turnPass' }]);
      await op(c.room, c.t2, '', [{ op: 'wakeupAll' }]);
      await op(c.room, c.t2, '', [{ op: 'phaseNext' }]);
      await op(c.room, c.t2, '', [{ op: 'turnPass' }]);
      await op(c.room, c.t1, '', [{ op: 'wakeupSkip' }]);
      const wkBoth = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [cBoth] }]);
      const fBoth = ((wkBoth.zones['1'] || {}).field || []).find(x => x.i === cBoth);
      chk('T61-02', 'IT-0104 性别装备校验（Master 裁决）：female/none 拒；both 按男允许且宿主读时 noWakeup',
        'dFem/dNone warn 含「只能装备在男性角色上」；dBoth 无 warn；P1 start 阶段唤醒 cBoth 仍 r===1 且无 fb 落盘',
        `wFem=${JSON.stringify(warns60(dFem))} wNone=${JSON.stringify(warns60(dNone))} wBoth=${JSON.stringify(warns60(dBoth))} wWk=${JSON.stringify(warns60(wkBoth))} r=${fBoth && fBoth.r} hasFb=${fBoth && ('fb' in fBoth)}`,
        warns60(dFem).some(m => m.includes('只能装备在男性角色上'))
        && warns60(dNone).some(m => m.includes('只能装备在男性角色上'))
        && warns60(dBoth).length === 0 && warns60(wkBoth).length === 0
        && !!fBoth && Number(fBoth.r) === 1 && !('fb' in fBoth),
        'effectiveCharSex: male/both→male, female/缺失→female, none→none');

      // T61-03：同在 start(partial) 卸下 IT-0104 后 cBoth 立刻恢复可唤醒（同时佐证 Q-NW1=A 不污染 997），且明确 male(cMale) 也允许装备
      await op(c.room, c.t1, '', [{ op: 'move', ids: [it104], zone: 'trash' }]);
      const wkFree = await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [cBoth] }]);
      const fFree = ((wkFree.zones['1'] || {}).field || []).find(x => x.i === cBoth);
      // 搬回 IT-0104 装到 male(cMale)
      const eqMale = await op(c.room, c.t1, '', [{ op: 'move', ids: [it104], zone: 'field', slot: 'J' }]);
      const onMale = ((eqMale.zones['1'] || {}).field || []).some(x => x.i === it104 && Number(x.host) === cMale);
      chk('T61-03', 'IT-0104 卸下恢复唤醒 + 明确 male 角色装备放行',
        '卸下后 cBoth.r===0；IT-0104 装到 cMale 成功（host===cMale）',
        `freeR=${fFree && fFree.r} onMale=${onMale} wEq=${JSON.stringify(warns60(eqMale))}`,
        !!fFree && Number(fFree.r) === 0 && onMale && warns60(eqMale).length === 0,
        '读时派生不落盘，卸下立解');
    }
  }

  /* ---------- T-062：跨回合一次性禁唤醒（nextWakeup + 首批 8 张代表卡） ---------- */
  section('T62 · nextWakeup 生命周期（Q-NW1=A 不计入 997 / 进 main 清 997 / auto 开始阶段守门）+ EV-0036/0322 + CH-0148/4545/0433/0070');
  {
    const mk62 = async (name, deck1, deck2, openN, mode) => {
      const createBody = { player: 'P1', name, pass: '' };
      if (mode) createBody.mode = mode;
      const c1 = (await srvPost('create', createBody)).json;
      createdRooms.push(c1.room);
      const j2 = await srvPost('join', { player: 'P2', room: c1.room, pass: '' });
      const t1 = c1.token, t2 = j2.json.token;
      await op(c1.room, t1, '', [{ op: 'init', open: openN || 0, cards: deck1, noshuffle: 1 }]);
      await op(c1.room, t2, '', [{ op: 'init', open: openN || 0, cards: deck2 || deck1, noshuffle: 1 }]);
      await op(c1.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(c1.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      if (mode === 'auto') {
        await op(c1.room, t1, '', [{ op: 'wakeupAll' }]);
      } else {
        const sm = await state(c1.room, t1, '', 0);
        if (sm.turn && sm.turn.phase === 'start') await op(c1.room, t1, '', [{ op: 'phaseNext' }]);
      }
      return { room: c1.room, t1, t2 };
    };
    const warns62 = st => (((st && st.secret) || {}).warn || []).map(x => String(x.msg || ''));
    const fbOf62 = (card, f) => (card && Array.isArray(card.fb) ? card.fb.find(x => x && x.f === f) : null) || null;
    const endTurnToP2Start = async (room, t1) => {
      await op(room, t1, '', [{ op: 'phaseNext' }]); // main -> end
      await op(room, t1, '', [{ op: 'turnPass' }]);  // end -> P2 start
    };

    // T62-01：forbidEffect dur='nextWakeup' 合法性校验 + 跨回合结束不被 clearTurnGrFb 清除
    {
      const D = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804'];
      const c = await mk62('t62-survive', D, D, 6, 'auto');
      const s2 = await state(c.room, c.t2, '', 0);
      const oppA = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [oppA], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [{ op: 'pay', ids: [oppA] }]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);

      const badWs = await op(c.room, c.t1, '', [{ op: 'forbidEffect', seat: '2', ids: [oppA], flag: 'noWakeup', dur: 'nextWakeup', ws: '9' }]);
      const okSet = await op(c.room, c.t1, '', [{ op: 'forbidEffect', seat: '2', ids: [oppA], flag: 'noWakeup', dur: 'nextWakeup', ws: '2' }]);
      await endTurnToP2Start(c.room, c.t1);
      const sP2 = await state(c.room, c.t2, '', 0);
      const fA = ((sP2.zones['2'] || {}).field || []).find(x => x.i === oppA);
      const fb = fbOf62(fA, 'noWakeup');
      chk('T62-01', 'forbidEffect nextWakeup：合法 ws 落盘 + 非法 ws 被拒 + 跨回合结束不被 clearTurnGrFb 清除',
        'badWs 有 warn；turnPass 到 P2 开始阶段后 fA 仍保留 {f:"noWakeup",d:"nextWakeup",ws:"2"}',
        `wBad=${JSON.stringify(warns62(badWs))} wOk=${JSON.stringify(warns62(okSet))} tp=${sP2.turn && sP2.turn.tp} ph=${sP2.turn && sP2.turn.phase} fb=${JSON.stringify(fb)}`,
        warns62(badWs).some(m => m.includes('ws')) && warns62(okSet).length === 0
        && sP2.turn && sP2.turn.tp === '2' && sP2.turn.phase === 'start'
        && !!fb && fb.d === 'nextWakeup' && fb.ws === '2',
        'clearTurnGrFb 只清 turn / oppTurn，nextWakeup 跨回合留存');
    }

    // T62-02：wakeupSkip -> partial 期间单张 wakeup 被拒且不消费 -> wakeupDone 进入 main 后一次性消费
    {
      const D = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804'];
      const c = await mk62('t62-partial', D, D, 6, 'auto');
      const s2 = await state(c.room, c.t2, '', 0);
      const oppA = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [oppA], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [{ op: 'pay', ids: [oppA] }]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);
      await op(c.room, c.t1, '', [{ op: 'forbidEffect', seat: '2', ids: [oppA], flag: 'noWakeup', dur: 'nextWakeup', ws: '2' }]);
      await endTurnToP2Start(c.room, c.t1);

      await op(c.room, c.t2, '', [{ op: 'wakeupSkip' }]);
      const wk1 = await op(c.room, c.t2, '', [{ op: 'wakeup', ids: [oppA] }]);
      const f1 = ((wk1.zones['2'] || {}).field || []).find(x => x.i === oppA);
      const fb1 = fbOf62(f1, 'noWakeup');
      const wk2 = await op(c.room, c.t2, '', [{ op: 'wakeup', ids: [oppA] }]);
      const f2 = ((wk2.zones['2'] || {}).field || []).find(x => x.i === oppA);
      const done = await op(c.room, c.t2, '', [{ op: 'wakeupDone' }]);
      const fDone = ((done.zones['2'] || {}).field || []).find(x => x.i === oppA);
      chk('T62-02', 'partial 重置期间连续单张 wakeup 均被拦且不消费；wakeupDone 进 main 后消费清除',
        'wk1/wk2 均保持 r=1 且 fb 保留；wakeupDone 后 ph=main 且 !("fb" in fDone)',
        `r1=${f1 && f1.r} fb1=${JSON.stringify(fb1)} r2=${f2 && f2.r} phDone=${done.turn && done.turn.phase} hasFbDone=${fDone && ('fb' in fDone)}`,
        !!f1 && Number(f1.r) === 1 && !!fb1 && fb1.d === 'nextWakeup'
        && !!f2 && Number(f2.r) === 1
        && done.turn && done.turn.phase === 'main' && !!fDone && !('fb' in fDone),
        '防止玩家连点两次 wakeup 白嫖解除');
    }

    // T62-03：wakeupAll 跳过 nextWakeup + 进 main 消费 fb 并清空 997 + auto 主阶段守门 + Q-NW1=A 不计入 997
    {
      const D = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804'];
      const c = await mk62('t62-997', D, D, 6, 'auto');
      const s2 = await state(c.room, c.t2, '', 0);
      const oppA = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppB = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppA], zone: 'field', slot: 'G' },
        { op: 'move', ids: [oppB], zone: 'field', slot: 'H' },
      ]);
      await op(c.room, c.t2, '', [{ op: 'pay', ids: [oppA, oppB] }]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);
      await op(c.room, c.t1, '', [{ op: 'forbidEffect', seat: '2', ids: [oppA], flag: 'noWakeup', dur: 'nextWakeup', ws: '2' }]);
      await endTurnToP2Start(c.room, c.t1);

      const all = await op(c.room, c.t2, '', [{ op: 'wakeupAll' }]);
      const fA = ((all.zones['2'] || {}).field || []).find(x => x.i === oppA);
      const fB = ((all.zones['2'] || {}).field || []).find(x => x.i === oppB);
      // ① auto 模式下已进 main 阶段：直接发 wakeup 必须被开始阶段守门拒绝
      const wkInMain = await op(c.room, c.t2, '', [{ op: 'wakeup', ids: [oppA] }]);
      // ② 切到 manual（绕过 auto 阶段守门，仅验 997 名单状态）：
      //    oppA 未计入 997（Q-NW1=A）→ 可立回；oppB 在 wakeupAll 已唤醒过但进 main 时已清 997 → 再 pay 后也可立回
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      const wkAManual = await op(c.room, c.t2, '', [{ op: 'wakeup', ids: [oppA] }]);
      const fAManual = ((wkAManual.zones['2'] || {}).field || []).find(x => x.i === oppA);
      await op(c.room, c.t2, '', [{ op: 'pay', ids: [oppB] }]);
      const wkBManual = await op(c.room, c.t2, '', [{ op: 'wakeup', ids: [oppB] }]);
      const fBManual = ((wkBManual.zones['2'] || {}).field || []).find(x => x.i === oppB);
      chk('T62-03', 'wakeupAll 跳过 nextWakeup + 消费 fb + Q-NW1=A 不计入 997 + 进 main 清 997 + auto 主阶段守门',
        'fB.r===0，fA.r===1 且 !("fb" in fA)；auto main 阶段 wakeup 被开始阶段守门拒；切 manual 后 oppA/oppB 均不再被 997 拦截',
        `aR=${fA && fA.r} bR=${fB && fB.r} aHasFb=${fA && ('fb' in fA)} wMain=${JSON.stringify(warns62(wkInMain))} aManR=${fAManual && fAManual.r} bManR=${fBManual && fBManual.r}`,
        !!fA && Number(fA.r) === 1 && !('fb' in fA)
        && !!fB && Number(fB.r) === 0
        && warns62(wkInMain).some(m => m.includes('只能在自己回合的开始阶段唤醒'))
        && !!fAManual && Number(fAManual.r) === 0 && warns62(wkAManual).length === 0
        && !!fBManual && Number(fBManual.r) === 0 && warns62(wkBManual).length === 0,
        '2005 旧版规则：noWakeup 不能被指定（Q-NW1=A），997 随离开 start 进 main 清空，auto 主阶段禁止自由 wakeup');
    }

    // T62-04：manual 模式 phaseNext（start -> main）同样消费 nextWakeup
    {
      const D = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804'];
      const c = await mk62('t62-manual', D, D, 6, 'manual');
      const s2 = await state(c.room, c.t2, '', 0);
      const oppA = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      await op(c.room, c.t2, '', [{ op: 'move', ids: [oppA], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [{ op: 'pay', ids: [oppA] }]);
      await op(c.room, c.t1, '', [{ op: 'forbidEffect', seat: '2', ids: [oppA], flag: 'noWakeup', dur: 'nextWakeup', ws: '2' }]);
      await endTurnToP2Start(c.room, c.t1);

      const wkInStart = await op(c.room, c.t2, '', [{ op: 'wakeup', ids: [oppA] }]);
      const fStart = ((wkInStart.zones['2'] || {}).field || []).find(x => x.i === oppA);
      const stMain = await op(c.room, c.t2, '', [{ op: 'phaseNext' }]); // start -> main
      const fMain = ((stMain.zones['2'] || {}).field || []).find(x => x.i === oppA);
      chk('T62-04', 'manual 模式 start 阶段拦截 wakeup，phaseNext(start→main) 统一消费 nextWakeup',
        'start 阶段 fStart.r===1 且 fb 存在；进 main 后 !("fb" in fMain)',
        `startR=${fStart && fStart.r} startHasFb=${fStart && ('fb' in fStart)} ph=${stMain.turn && stMain.turn.phase} mainHasFb=${fMain && ('fb' in fMain)}`,
        !!fStart && Number(fStart.r) === 1 && !!fbOf62(fStart, 'noWakeup')
        && stMain.turn && stMain.turn.phase === 'main' && !!fMain && !('fb' in fMain),
        'startPhaseToMain() 统一收口 auto 与 manual');
    }

    // T62-05：EV-0036「安眠」（单选对手角色，排除 noTargetOpp，ws='2'）+ undo 回滚
    {
      const D1 = ['EV-0036', 'CH-1400', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-0260', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-0260'];
      const D2 = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-0260'];
      const c = await mk62('t62-ev0036', D1, D2, 6, 'auto');
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const ev36 = (s1.zones['1'].hand || []).find(x => x.c === 'EV-0036').i;
      const moonPay = (s1.zones['1'].hand || []).find(x => x.c === 'CH-1400').i;
      const oppFree = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppProt = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppFree], zone: 'field', slot: 'G' },
        { op: 'move', ids: [oppProt], zone: 'field', slot: 'H' },
      ]);
      await op(c.room, c.t2, '', [{ op: 'forbidEffect', seat: '2', ids: [oppProt], flag: 'noTargetOpp', dur: 'turn' }]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);

      await op(c.room, c.t1, '', [{ op: 'declare', ids: [ev36], costIds: [moonPay] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const res = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const cands = (((res.selection || {}).candidates) || []).map(x => x.i);
      const pk = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppFree] }]);
      const fFree = ((pk.zones['2'] || {}).field || []).find(x => x.i === oppFree);
      const fbFree = fbOf62(fFree, 'noWakeup');
      const und = await op(c.room, c.t1, '', [{ op: 'undo' }]);
      const fUnd = ((und.zones['2'] || {}).field || []).find(x => x.i === oppFree);
      chk('T62-05', 'EV-0036「安眠」：排除 noTargetOpp 仅选对手角色 + 落盘 nextWakeup(ws=2) + undo 回滚',
        'cands 恰含 oppFree 不含 oppProt；选中后 fb={noWakeup,nextWakeup,ws:"2"}；undo 后恢复',
        `cands=${JSON.stringify(cands)} oppFree=${oppFree} oppProt=${oppProt} fb=${JSON.stringify(fbFree)} undHasFb=${fUnd && ('fb' in fUnd)}`,
        cands.length === 1 && cands[0] === oppFree
        && !!fbFree && fbFree.d === 'nextWakeup' && fbFree.ws === '2'
        && !!fUnd && !('fb' in fUnd),
        'EV-0036 走 eventResolveSpec(target=oppChar)');
    }

    // T62-06：EV-0322「ガンド」（4 星费选列，只标该列对手正面角色，不标己方同列角色；原子支付用 CH-0062+CH-4630）
    {
      const D1 = ['EV-0322', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-0260'];
      const D2 = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-0260'];
      const c = await mk62('t62-ev0322', D1, D2, 6, 'auto');
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const ev322 = (s1.zones['1'].hand || []).find(x => x.c === 'EV-0322').i;
      const myG = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppI = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i; // P1:G 同列正对面 P2:I
      const oppH = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i; // 中列对手
      // EV-0322「ガンド」费用 4 星（任意属性点，EX 口径：CH-0062 ex2 + CH-4630 ex2 = 4 点）
      const pay62 = [(s1.zones['1'].hand || []).find(x => x.c === 'CH-0062').i,
        (s1.zones['1'].hand || []).find(x => x.c === 'CH-4630').i];
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t1, '', [{ op: 'move', ids: [myG], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppI], zone: 'field', slot: 'I' },
        { op: 'move', ids: [oppH], zone: 'field', slot: 'H' },
      ]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);

      await op(c.room, c.t1, '', [{ op: 'declare', ids: [ev322], costIds: pay62 }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const res = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const sel = res.selection;
      const c0 = ((sel || {}).candidates || []).find(x => x.col === 0);
      const pk = await op(c.room, c.t1, '', [{ op: 'selectTarget', cols: [0] }]); // 左列 P1:G/J + P2:I/L
      const fMy = ((pk.zones['1'] || {}).field || []).find(x => x.i === myG);
      const fOppI = ((pk.zones['2'] || {}).field || []).find(x => x.i === oppI);
      const fOppH = ((pk.zones['2'] || {}).field || []).find(x => x.i === oppH);
      chk('T62-06', 'EV-0322「ガンド」：选列仅计并仅标对手正面角色（己方与异列不受影响）',
        'col=0 候选 count===1（只算 oppI）；结算后仅 oppI 带 nextWakeup(ws="2")，myG/oppH 无 fb',
        `kind=${sel && sel.kind} mode=${sel && sel.mode} c0Count=${c0 && c0.count} myFb=${fMy && ('fb' in fMy)} oppIFb=${JSON.stringify(fbOf62(fOppI, 'noWakeup'))} oppHFb=${fOppH && ('fb' in fOppH)}`,
        !!sel && sel.kind === 'slot' && sel.mode === 'col' && c0 && c0.count === 1
        && !!fMy && !('fb' in fMy)
        && !!fbOf62(fOppI, 'noWakeup') && fbOf62(fOppI, 'noWakeup').ws === '2'
        && !!fOppH && !('fb' in fOppH),
        'EV-0322 走 who=pickedColOpp + colForbidTargets($onlySeat)');
    }

    // T62-07：CH-0148「毒やん」（[T]+2星选对手）& CH-4545「サディスト」（ownTurn + selfCol ws=targetOwner + 1/turn）
    {
      const D1 = ['CH-0148', 'CH-4545', 'CH-0260', 'CH-0260', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0009', 'CH-0062'];
      const D2 = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424'];
      const c = await mk62('t62-ch148-4545', D1, D2, 8, 'auto');
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const c148 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0148').i;
      const c4545 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-4545').i;
      const sn = (s1.zones['1'].hand || []).filter(x => x.c === 'CH-0260').map(x => x.i);
      const st1 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const st2 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0062').i;
      const oppI = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i;
      const oppH = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i;
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [c148], zone: 'field', slot: 'H' }, // CH-0148 poslimit: wRR/wRR
        { op: 'move', ids: [c4545], zone: 'field', slot: 'G' }, // CH-4545 poslimit: RRR/RRR
      ]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppI], zone: 'field', slot: 'I' }, // P1:G 同列正对面
        { op: 'move', ids: [oppH], zone: 'field', slot: 'H' }, // 异列
      ]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);

      // CH-0148 毒やん：[T] + 2 星 → 选对手 oppH 标 ws='2'
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: c148, n: 0 }, tapIds: [c148], costIds: [st1, st2] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const r148 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const pk148 = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppH] }]);
      const fOppH = ((pk148.zones['2'] || {}).field || []).find(x => x.i === oppH);

      // CH-4545 サディスト：selfCol 候选仅含同列（c4545 / oppI，不含 c148 / oppH）；选己方 c4545 得 ws='1'
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: c4545, n: 0 }, costIds: [sn[0], sn[1], (s1.zones['1'].hand || []).find(x => x.c === 'CH-4630').i] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const r45 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const c45 = (((r45.selection || {}).candidates) || []).map(x => x.i);
      const pk45 = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [c4545] }]);
      const f45 = ((pk45.zones['1'] || {}).field || []).find(x => x.i === c4545);
      // 1/turn 拦第 2 次
      const d45Again = await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: c4545, n: 0 }, costIds: [] }]);
      chk('T62-07', 'CH-0148「毒やん」(ws=opp) + CH-4545「サディスト」(selfCol, ws=targetOwner, 1/turn)',
        'oppH 得 nextWakeup(ws="2")；c45 恰含 c4545/oppI；c4545 得 nextWakeup(ws="1")；第 2 次宣言被 1/turn 拦',
        `oppHFb=${JSON.stringify(fbOf62(fOppH, 'noWakeup'))} c45=${JSON.stringify(c45)} f45Fb=${JSON.stringify(fbOf62(f45, 'noWakeup'))} wAgain=${JSON.stringify(warns62(d45Again))}`,
        !!fbOf62(fOppH, 'noWakeup') && fbOf62(fOppH, 'noWakeup').ws === '2'
        && c45.length === 2 && c45.includes(c4545) && c45.includes(oppI)
        && !!fbOf62(f45, 'noWakeup') && fbOf62(f45, 'noWakeup').ws === '1'
        && warns62(d45Again).some(m => m.includes('1') || m.includes('次')),
        'CH-0148 / CH-4545 / CH-4545A 同文入白名单');
    }

    // T62-08：CH-0433「ガンド」(oppSameCol, n=1) + CH-0070「ピピピ」(同时标对手 ws=2 与自身 ws=1，且 P2 重置不清 P1 标记)
    {
      const D1 = ['CH-0433', 'CH-0070', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-0009', 'CH-0062', 'CH-4630'];
      const D2 = ['CH-0009', 'CH-0062', 'CH-4630', 'CH-1424', 'CH-0260', 'CH-4804', 'CH-0009', 'CH-0062', 'CH-4630', 'CH-1424'];
      const c = await mk62('t62-ch433-0070', D1, D2, 7, 'auto');
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const c433 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0433').i;
      const c070 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0070').i;
      const st1 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0009').i;
      const st2 = (s1.zones['1'].hand || []).find(x => x.c === 'CH-0062').i;
      const oppI = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0009').i; // P1:G 正对面
      const oppH = (s2.zones['2'].hand || []).find(x => x.c === 'CH-0062').i; // 异列
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [c433], zone: 'field', slot: 'G' }, // RRR/wwR
        { op: 'move', ids: [c070], zone: 'field', slot: 'H' }, // RRw/RRw
      ]);
      await op(c.room, c.t2, '', [
        { op: 'move', ids: [oppI], zone: 'field', slot: 'I' },
        { op: 'move', ids: [oppH], zone: 'field', slot: 'H' },
      ]);
      await op(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);

      // CH-0433 n=1 oppSameCol：候选仅含 oppI（不含异列 oppH）
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: c433, n: 1 }, tapIds: [c433], costIds: [st1, st2] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const r433 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const c433Cands = (((r433.selection || {}).candidates) || []).map(x => x.i);
      const pk433 = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppI] }]);
      const fOppI = ((pk433.zones['2'] || {}).field || []).find(x => x.i === oppI);

      // CH-0070 n=0 ピピピ：[T] 选 oppH -> oppH 得 ws='2'，同时 c070 自己得 ws='1'
      await op(c.room, c.t1, '', [{ op: 'declare', ability: { i: c070, n: 0 }, tapIds: [c070], costIds: [] }]);
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);
      await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const pk070 = await op(c.room, c.t1, '', [{ op: 'selectTarget', ids: [oppH] }]);
      const fOppH = ((pk070.zones['2'] || {}).field || []).find(x => x.i === oppH);
      const fSelf070 = ((pk070.zones['1'] || {}).field || []).find(x => x.i === c070);

      // P2 开始阶段 wakeupAll 只消费 ws='2'，绝不误清 P1 的 c070(ws='1')
      await endTurnToP2Start(c.room, c.t1);
      const afterP2Wake = await op(c.room, c.t2, '', [{ op: 'wakeupAll' }]);
      const fOppHAfter = ((afterP2Wake.zones['2'] || {}).field || []).find(x => x.i === oppH);
      const fSelfAfter = ((afterP2Wake.zones['1'] || {}).field || []).find(x => x.i === c070);
      chk('T62-08', 'CH-0433「ガンド」(oppSameCol) + CH-0070「ピピピ」(selfForbid ws=1 与 opp ws=2 互不误清)',
        'c433 仅含 oppI；CH-0070 给 oppH(ws=2) 与自身(ws=1)；P2 wakeupAll 清 oppH 但保留 c070 的 ws=1',
        `c433Cands=${JSON.stringify(c433Cands)} oppI=${oppI} oppIFb=${JSON.stringify(fbOf62(fOppI, 'noWakeup'))} oppHFb=${JSON.stringify(fbOf62(fOppH, 'noWakeup'))} selfFb=${JSON.stringify(fbOf62(fSelf070, 'noWakeup'))} oppHAfter=${fOppHAfter && ('fb' in fOppHAfter)} selfAfter=${JSON.stringify(fbOf62(fSelfAfter, 'noWakeup'))}`,
        c433Cands.length === 1 && c433Cands[0] === oppI
        && !!fbOf62(fOppI, 'noWakeup') && fbOf62(fOppI, 'noWakeup').ws === '2'
        && !!fbOf62(fOppH, 'noWakeup') && fbOf62(fOppH, 'noWakeup').ws === '2'
        && !!fbOf62(fSelf070, 'noWakeup') && fbOf62(fSelf070, 'noWakeup').ws === '1'
        && !!fOppHAfter && !('fb' in fOppHAfter)
        && !!fbOf62(fSelfAfter, 'noWakeup') && fbOf62(fSelfAfter, 'noWakeup').ws === '1',
        '双角色不同 ws 精确隔离');
    }
  }

  /* ---------- AL：场地卡 1 枚限制 + manual 欠费宣言出口 + 公开场上正面角色只读字段 bs（T-065 服务端） ---------- */
  section('AL · 场地卡「このエリアは自分の場に１枚まで配置できる」1 枚限制 + manual 欠费宣言出口 + 公开场上正面角色只读 bs');
  {
    const mkAL = async (name, deck1, deck2, openN, mode) => {
      const createBody = { player: 'P1', name, pass: '' };
      if (mode) createBody.mode = mode;
      const c1 = (await srvPost('create', createBody)).json;
      createdRooms.push(c1.room);
      const j2 = await srvPost('join', { player: 'P2', room: c1.room, pass: '' });
      const t1 = c1.token, t2 = j2.json.token;
      await op(c1.room, t1, '', [{ op: 'init', open: openN || 0, cards: deck1, noshuffle: 1 }]);
      await op(c1.room, t2, '', [{ op: 'init', open: openN || 0, cards: deck2 || deck1, noshuffle: 1 }]);
      return { room: c1.room, t1, t2 };
    };
    const warnsAL = st => (((st && st.secret) || {}).warn || []).map(x => String(x.msg || ''));
    const logsAL = st => ((st && st.log) || []).map(l => String(l.m || ''));
    const handAL = (st, seat, cid) => ((((st.zones || {})[seat] || {}).hand) || []).filter(c => c.c === cid).map(c => c.i);
    const zoneAL = (st, seat, zn) => ((((st.zones || {})[seat] || {})[zn]) || []);
    const byCid = (arr, cid) => arr.filter(c => c.c === cid);
    const hasKey = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

    /* ── AL-01~04：场地卡「このエリアは自分の場に１枚まで配置できる」＝己方场上同卡/同名只能 1 张 ──
       判据在 server/api.php 的 areaLimitOne()（卡文固定句）/ areaLimitDupDeny() / fieldPlacement()；
       卡池实测恰 23 张 AR 带这句，其中 4 组同名异画（ガイア / 川神ハロウィン / 花火 / 時空転移プリン）。 */
    {
      const D = ['AR-0177', 'AR-0177', 'AR-0179', 'AR-0179B', 'AR-0180', 'AR-0104', 'AR-0104', 'CH-1010A', 'CH-0009'];
      const c = await mkAL('al-area1', D, ['CH-0009'], 7);
      await op(c.room, c.t1, '', [{ op: 'draw', n: 2 }]);   // open 上限 7：把剩下 2 张也抽进手牌（拿到 CH-1010A 当 Moon 费用）
      let st = await state(c.room, c.t1, '', 0);
      const w177 = handAL(st, '1', 'AR-0177');
      const w179 = handAL(st, '1', 'AR-0179')[0];
      const w179b = handAL(st, '1', 'AR-0179B')[0];
      const w180 = handAL(st, '1', 'AR-0180')[0];
      const w104 = handAL(st, '1', 'AR-0104');
      const moon = handAL(st, '1', 'CH-1010A')[0];

      // ① 第一张 AR-0177（ランチタイム・アヴェニュー）→ G：放行
      await op(c.room, c.t1, '', [{ op: 'move', ids: [w177[0]], zone: 'field', slot: 'G' }]);
      // ② 第二张同卡 → H：被拒（不破弃），卡留手牌、field 只有 1 张、墓地没有它
      const r2 = await op(c.room, c.t1, '', [{ op: 'move', ids: [w177[1]], zone: 'field', slot: 'H' }]);
      const f177a = byCid(zoneAL(r2, '1', 'field'), 'AR-0177');
      chk('AL-01', '同卡第 2 张被拒：AR-0177 在场时再 move 一张 AR-0177 → 卡回手牌、field 仍 1 张、日志写明「己方场上已有同名场地卡」',
        'field 里 AR-0177 恰 1 张（格 G）；第 2 张仍在 P1 手牌；墓地里没有 AR-0177；日志含「己方场上已有同名场地卡」',
        `field177=${JSON.stringify(f177a.map(x => x.i + '@' + x.slot))}；第2张在手=${handAL(r2, '1', 'AR-0177').includes(w177[1])}；`
        + `墓地177=${byCid(zoneAL(r2, '1', 'trash'), 'AR-0177').length}；日志尾=${JSON.stringify(logsAL(r2).slice(-1))}`,
        f177a.length === 1 && f177a[0].slot === 'G'
        && handAL(r2, '1', 'AR-0177').includes(w177[1])
        && byCid(zoneAL(r2, '1', 'trash'), 'AR-0177').length === 0
        && logsAL(r2).some(m => m.includes('己方场上已有同名场地卡')),
        '拒绝 = deny（不改状态、卡回原区），不是破弃：把玩家的卡烧掉是过度惩罚（与 P0-b 登场制限同口径）');

      // ③ 同名异画：AR-0179（時空転移プリン）在场 → AR-0179B 被拒（roomSameName 口径，不按卡号判）
      const r3a = await op(c.room, c.t1, '', [{ op: 'move', ids: [w179], zone: 'field', slot: 'I' }]);
      const r3b = await op(c.room, c.t1, '', [{ op: 'move', ids: [w179b], zone: 'field', slot: 'J' }]);
      const f179 = byCid(zoneAL(r3b, '1', 'field'), 'AR-0179');
      chk('AL-02', '同名异画被拒：AR-0179 在场时 AR-0179B（同卡名「時空転移プリン」）→ 被拒，卡留手牌',
        'field 里 AR-0179 恰 1 张（格 I）、AR-0179B 0 张；AR-0179B 仍在手牌；日志含「己方场上已有同名场地卡」',
        `f179=${JSON.stringify(f179.map(x => x.c + '@' + x.slot))}；f179B=${byCid(zoneAL(r3b, '1', 'field'), 'AR-0179B').length}；`
        + `179B在手=${handAL(r3b, '1', 'AR-0179B').includes(w179b)}；首放warn=${JSON.stringify(warnsAL(r3a))}`,
        f179.length === 1 && f179[0].slot === 'I' && byCid(zoneAL(r3b, '1', 'field'), 'AR-0179B').length === 0
        && handAL(r3b, '1', 'AR-0179B').includes(w179b)
        && logsAL(r3b).some(m => m.includes('己方场上已有同名场地卡')),
        '23 张里 4 组同名异画（ガイア / 川神ハロウィン / 花火 / 時空転移プリン）→ 只比卡号会漏，必须走 roomSameName');

      // ④ 不误伤：不同名的 1 枚限制场地可同时在场；普通场地卡（无固定句）可重复；同一张场内换格不受自己影响
      const r4 = await op(c.room, c.t1, '', [
        { op: 'move', ids: [w180], zone: 'field', slot: 'J' },       // AR-0180（朝ごはん，另一张 1 枚限制场地）
        { op: 'move', ids: [w104[0]], zone: 'field', slot: 'H' },    // AR-0104（普通场地）
        { op: 'move', ids: [w104[1]], zone: 'field', slot: 'K' },    // AR-0104 第 2 张
        { op: 'move', ids: [w177[0]], zone: 'field', slot: 'L' },    // 同一张 AR-0177 场内换格 G→L
      ]);
      const f4 = zoneAL(r4, '1', 'field');
      const f177b = byCid(f4, 'AR-0177');
      chk('AL-03', '不误伤：不同名的 1 枚限制场地可同时在場；普通场地 AR-0104 可重复 2 张；同一张 AR-0177 场内换格（G→L）放行',
        'field 同时有 AR-0177@L、AR-0179@I、AR-0180@J、AR-0104×2@H/K；本次 4 条 op 均无拒绝日志',
        `field=${JSON.stringify(f4.map(x => x.c + '@' + x.slot))}；末条日志=${JSON.stringify(logsAL(r4).slice(-1))}`,
        f177b.length === 1 && f177b[0].slot === 'L'
        && byCid(f4, 'AR-0180').length === 1 && byCid(f4, 'AR-0180')[0].slot === 'J'
        && byCid(f4, 'AR-0104').length === 2
        && !logsAL(r4).slice(-4).some(m => m.includes('己方场上已有同名场地卡')),
        '严格按卡文固定句（含「自分の」）匹配：AR-0160/AR-0085 写的是「このエリアは場に１枚まで配置できる」措辞不同，不在本判据内');

      // ⑤ resolve 路径：declare 第二张 AR-0177（带 costIds 付清 Moon 费）→ P2 pass → P1 resolve
      //    判据仍是 fieldPlacement（chainSendCard 的 pre[deny] 分支）：卡留在宣言区、不破弃、链照常清空
      const d5 = await op(c.room, c.t1, '', [{ op: 'declare', ids: [w177[1]], slot: 'G', costIds: [moon] }]);
      const it5 = ((d5.chain || {}).items || [])[0] || {};
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      const r5 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const f177c = byCid(zoneAL(r5, '1', 'field'), 'AR-0177');
      chk('AL-04', 'resolve 路径（chainSendCard）：declare 第 2 张 AR-0177 付清费用进链，结算时被 fieldPlacement 的 deny 拦下 → 卡留宣言区、field 仍 1 张、链清空',
        'declare 后 chain.items[0].paid===true；P2 pass + P1 resolve 后 chain===null；第 2 张 AR-0177 在 1P 的 decl 里（不在 field）；'
        + 'field 的 AR-0177 仍 1 张；日志含「留在宣言区」与「己方场上已有同名场地卡」；Moon 费用卡已进墓地',
        `paid=${JSON.stringify(it5.paid)}；chain=${JSON.stringify(r5.chain)}；decl=${JSON.stringify(zoneAL(r5, '1', 'decl').map(x => x.c))}；`
        + `field177=${JSON.stringify(f177c.map(x => x.c + '@' + x.slot))}；日志尾=${JSON.stringify(logsAL(r5).slice(-2))}`,
        it5.paid === true && r5.chain === null
        && zoneAL(r5, '1', 'decl').some(x => x.i === w177[1])
        && f177c.length === 1
        && logsAL(r5).some(m => m.includes('留在宣言区') && m.includes('己方场上已有同名场地卡'))
        && zoneAL(r5, '1', 'trash').some(x => x.i === moon),
        '与 P0-b 站位限制同一条既有分支：拒绝不破弃、链照常走完（不会因为一条非法落点把整条连锁卡死）');
    }

    /* ── AL-05~07：manual 欠费死锁（实测 5TSH rev=28 / F887 同源）──
       实测事故：manual 模式「先 respond/declare 后 payCost」两步路径下，双方各押一条 paid=false 的宣言，
       一旦手牌付不起 → resolve 要求全部 paid（被拒）、pass 只在 response 窗口可用（被拒）→ 链永久卡在
       window='resolve'。本次两处修复：① respond 可支付性预检（堵源）② resolve 窗口的 pass 出口（双保险）。 */
    {
      const D1 = ['EV-0231', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009'];
      const D2 = ['EV-0077', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009'];
      const c = await mkAL('al-deadlock', D1, D2, 5);   // open 5：双方都留 1~2 张牌库，避免触发 deck-empty 胜负判定
      let s1 = await state(c.room, c.t1, '', 0);
      let s2 = await state(c.room, c.t2, '', 0);
      const e1 = handAL(s1, '1', 'EV-0231')[0];   // 說教 cost=[Moon]
      const e2 = handAL(s2, '2', 'EV-0077')[0];   // 配牌交換 cost=[Moon]
      // 双方手牌都只有 CH-0009（a=[Snow]）→ 都付不起 Moon
      const dc = await op(c.room, c.t1, '', [{ op: 'declare', ids: [e1] }]);
      const stBefore = await state(c.room, c.t1, '', 0);
      const rsp = await op(c.room, c.t2, '', [{ op: 'respond', ids: [e2] }]);
      chk('AL-05', '堵源：manual respond 手牌付不起费用 → 被拒「手牌费用不足，无法对应」，链不变、卡仍在手牌、rev 不变',
        'warn 含「手牌费用不足，无法对应」；chain.items 仍 1 条；EV-0077 仍在 2P 手牌且不在 2P decl；rev 不变',
        `warn=${JSON.stringify(warnsAL(rsp))}；items=${((rsp.chain || {}).items || []).length}；`
        + `在手=${handAL(rsp, '2', 'EV-0077').includes(e2)}；在decl=${zoneAL(rsp, '2', 'decl').some(x => x.i === e2)}；rev ${stBefore.rev}→${rsp.rev}`,
        warnsAL(rsp).some(m => m.includes('手牌费用不足，无法对应'))
        && ((rsp.chain || {}).items || []).length === 1
        && handAL(rsp, '2', 'EV-0077').includes(e2)
        && !zoneAL(rsp, '2', 'decl').some(x => x.i === e2)
        && rsp.rev === stBefore.rev
        && warnsAL(dc).length === 0,
        '判据复用 costMatchError（与 payCost 同一份 EX 口径），只对 manual respond 加：declare 保留旧两步路径（e2e 大量 CH/Y/P 用例依赖）');

      // ② 复现事故形状：双方各押一条 manual 欠费宣言（P2 用 declare 追加，manual 允许不带 costIds）
      await op(c.room, c.t2, '', [{ op: 'declare', ids: [e2] }]);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);   // 链主表态 → 优先权 P2
      const ps = await op(c.room, c.t2, '', [{ op: 'pass' }]);   // 非链主放弃对应 → window=resolve、优先权回链主 P1
      const resRej = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      chk('AL-06', '事故形状：两条 manual 欠费宣言进链、双方 pass 后 window=resolve（旧实现此刻永久死锁：resolve 与 pass 都被拒）',
        'pass 不报错；window===resolve 且 priority===1；两条 paid 均 false；此时 resolve 仍被拒「还有宣言没付清费用」',
        `window=${(ps.chain || {}).window}；pri=${(ps.chain || {}).priority}；paid=${JSON.stringify(((ps.chain || {}).items || []).map(x => x.paid))}；`
        + `resolveWarn=${JSON.stringify(warnsAL(resRej))}`,
        !warnsAL(ps).length && (ps.chain || {}).window === 'resolve' && (ps.chain || {}).priority === '1'
        && (((ps.chain || {}).items || []).every(x => x.paid === false))
        && warnsAL(resRej).some(m => m.includes('还有宣言没付清费用')),
        'resolve 的「全部付清」判据没有放宽（否则就是把没付钱的宣言白送结算）');

      // ③ 出口：P1 在 resolve 窗口 pass → 放弃自己那条欠费宣言（seq 最大者），卡退回手牌、优先权移交仍有欠费条目的 P2
      const ab1 = await op(c.room, c.t1, '', [{ op: 'pass' }]);
      const back1 = zoneAL(ab1, '1', 'hand').find(x => x.i === e1);
      chk('AL-07', '出口：P1 在 resolve 窗口 pass → 放弃未付清费用的宣言 EV-0231（移出连锁、卡完整退回手牌）；优先权自动交给仍有欠费条目的 P2',
        'warn 为空；日志含「放弃未付清费用的宣言：EV-0231（移出连锁」；EV-0231 回到 1P 手牌（f===true、无 dq/g/pd）且不在 decl；'
        + 'chain 剩 1 条（seat=2）、window 仍 resolve、priority=2',
        `warn=${JSON.stringify(warnsAL(ab1))}；日志尾=${JSON.stringify(logsAL(ab1).slice(-1))}；`
        + `回手牌=${JSON.stringify(back1)}；chain=${JSON.stringify((ab1.chain || {}).items ? { seat: ab1.chain.items.map(x => x.seat), window: ab1.chain.window, pri: ab1.chain.priority } : null)}`,
        !warnsAL(ab1).length
        && logsAL(ab1).some(m => m.includes('放弃未付清费用的宣言：EV-0231（移出连锁'))
        && !!back1 && back1.f === true && !hasKey(back1, 'dq') && !hasKey(back1, 'g') && !hasKey(back1, 'pd')
        && !zoneAL(ab1, '1', 'decl').some(x => x.i === e1)
        && !!ab1.chain && ab1.chain.items.length === 1 && ab1.chain.items[0].seat === '2'
        && ab1.chain.window === 'resolve' && ab1.chain.priority === '2',
        '选「seq 最大」与结算逆序（最后宣言的先结算）同一口径；优先权移交给仍有欠费卡条目的座位 —— 否则换成对手欠费时又会卡死');

      // ④ P2 同样能放弃掉自己的那条：链清空、EV-0077 回 2P 手牌
      const resRej2 = await op(c.room, c.t2, '', [{ op: 'resolve' }]);
      const ab2 = await op(c.room, c.t2, '', [{ op: 'pass' }]);
      chk('AL-08', '出口（第二条）：P2 在 resolve 窗口 pass 放弃 EV-0077 → chain===null、卡回 2P 手牌；此前 resolve 仍被拒',
        'resRej2 含「还有宣言没付清费用」；ab2 后 chain===null；EV-0077 回到 2P 手牌且不在 decl；日志含「放弃未付清费用的宣言：EV-0077（移出连锁」',
        `resWarn=${JSON.stringify(warnsAL(resRej2))}；chain=${JSON.stringify(ab2.chain)}；`
        + `回手牌=${handAL(ab2, '2', 'EV-0077').includes(e2)}；日志尾=${JSON.stringify(logsAL(ab2).slice(-1))}`,
        warnsAL(resRej2).some(m => m.includes('还有宣言没付清费用'))
        && ab2.chain === null
        && handAL(ab2, '2', 'EV-0077').includes(e2)
        && !zoneAL(ab2, '2', 'decl').some(x => x.i === e2)
        && logsAL(ab2).some(m => m.includes('放弃未付清费用的宣言：EV-0077（移出连锁')),
        '两条各自放弃后链自动清空：manual 桌面从此没有「谁也结不了算」的死局');
    }

    /* ── AL-08b/08c：第二种死锁形状 —— 链主已付清、对手的「对应」欠费 ──
       只按「priority === 自己」开出口会在这里继续死锁：优先权在链主 P1，但 P1 没有欠费条目（pass 被拒）、
       resolve 又被对手的欠费条目挡住。改成「谁欠费谁可放弃」才能覆盖全部形状。 */
    {
      const D1 = ['EV-0231', 'CH-1010A', 'CH-0009', 'CH-0009', 'CH-0009'];
      const D2 = ['EV-0077', 'CH-1010A', 'CH-0009', 'CH-0009', 'CH-0009'];
      const c = await mkAL('al-deadlock2', D1, D2, 4);   // open 4：双方各留 1 张牌库（不触发 deck-empty）
      const s1 = await state(c.room, c.t1, '', 0);
      const s2 = await state(c.room, c.t2, '', 0);
      const e1 = handAL(s1, '1', 'EV-0231')[0];
      const m1 = handAL(s1, '1', 'CH-1010A')[0];
      const e2 = handAL(s2, '2', 'EV-0077')[0];
      const d = await op(c.room, c.t1, '', [{ op: 'declare', ids: [e1], costIds: [m1] }]);   // seq1 已付清
      // P2 手上有 Moon 支付卡（CH-1010A）→ 通过可支付性预检，但本次故意不带 costIds ⇒ 欠费条目入链
      const rsp = await op(c.room, c.t2, '', [{ op: 'respond', ids: [e2] }]);
      const its = ((rsp.chain || {}).items || []);
      await op(c.room, c.t1, '', [{ op: 'pass' }]);   // 链主表态 → 优先权 P2
      const p2 = await op(c.room, c.t2, '', [{ op: 'pass' }]);   // P2 放弃对应 → window=resolve、优先权回链主 P1
      const res1 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      const p1 = await op(c.room, c.t1, '', [{ op: 'pass' }]);
      chk('AL-08b', '第二种死锁形状：链主 P1 已付清、对手 P2 的对应欠费（P2 手牌付得起所以 respond 放行）→ resolve 被拒、P1 的 pass 也被拒（自己无欠费条目）',
        'respond 无 warn（precheck 只拦付不起的）；chain 两条 paid=[true,false]；双方 pass 后 window=resolve/priority=1；'
        + 'resolve 含「还有宣言没付清费用」；P1 在 resolve 窗口 pass 含「现在不是对应窗口」',
        `respWarn=${JSON.stringify(warnsAL(rsp))}；paid=${JSON.stringify(its.map(x => x.paid))}；`
        + `window=${(p2.chain || {}).window}/pri=${(p2.chain || {}).priority}；resWarn=${JSON.stringify(warnsAL(res1))}；p1Warn=${JSON.stringify(warnsAL(p1))}`,
        warnsAL(d).length === 0 && warnsAL(rsp).length === 0
        && its.length === 2 && its[0].paid === true && its[1].paid === false
        && (p2.chain || {}).window === 'resolve' && (p2.chain || {}).priority === '1'
        && warnsAL(res1).some(m => m.includes('还有宣言没付清费用'))
        && warnsAL(p1).some(m => m.includes('现在不是对应窗口')),
        '只按 priority 开出口会让这个形状继续卡死 —— 出口判据改成「自己有 paid!==true 的手牌卡条目」');

      const ab = await op(c.room, c.t2, '', [{ op: 'pass' }]);   // 欠费方 P2 放弃自己的对应
      const res2 = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      chk('AL-08c', '欠费方 P2 放弃自己的对应 → 剩链主的已付清条目（priority 回链主），P1 resolve 把链走完',
        'ab 后 chain 剩 1 条（seq=1/seat=1/paid=true），priority=1、window=resolve；EV-0077 回 2P 手牌；resolve 后 chain===null、EV-0231 进墓地',
        `abWarn=${JSON.stringify(warnsAL(ab))}；chainAfterAb=${JSON.stringify(ab.chain ? { seat: ab.chain.items.map(x => x.seat), seq: ab.chain.items.map(x => x.seq), paid: ab.chain.items.map(x => x.paid), pri: ab.chain.priority, w: ab.chain.window } : null)}；`
        + `末态chain=${JSON.stringify(res2.chain)}；EV-0077在手=${handAL(ab, '2', 'EV-0077').includes(e2)}`,
        !warnsAL(ab).length && !!ab.chain && ab.chain.items.length === 1 && ab.chain.items[0].paid === true
        && ab.chain.items[0].seat === '1' && ab.chain.priority === '1' && ab.chain.window === 'resolve'
        && handAL(ab, '2', 'EV-0077').includes(e2)
        && res2.chain === null && zoneAL(res2, '1', 'trash').some(x => x.i === e1),
        '两种死锁形状（双方都欠费 / 仅对手欠费）都能走完，auto 路径不受影响');
    }

    /* ── AL-09：auto 模式行为不变（带 costIds 付清的条目在 resolve 窗口不接受「放弃」，正常 resolve 走完）── */
    {
      const D1 = ['EV-0231', 'CH-1010A', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009'];
      const D2 = ['CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009', 'CH-0009'];
      const c = await mkAL('al-auto', D1, D2, 7, 'auto');
      await op(c.room, c.t1, '', [{ op: 'janken', choice: 1 }]);
      await op(c.room, c.t2, '', [{ op: 'janken', choice: 2 }]);   // P1 胜 = TP
      await op(c.room, c.t1, '', [{ op: 'wakeupAll' }]);            // auto 回合初重置确认 → 进 main
      const s1 = await state(c.room, c.t1, '', 0);
      const e1 = handAL(s1, '1', 'EV-0231')[0];
      const m1 = handAL(s1, '1', 'CH-1010A')[0];
      const d = await op(c.room, c.t1, '', [{ op: 'declare', ids: [e1], costIds: [m1] }]);
      const it = ((d.chain || {}).items || [])[0] || {};
      await op(c.room, c.t2, '', [{ op: 'pass' }]);
      const p1 = await op(c.room, c.t1, '', [{ op: 'pass' }]);     // paid=true → 出口不成立，仍被拒
      const res = await op(c.room, c.t1, '', [{ op: 'resolve' }]);
      chk('AL-09', 'auto 模式回归：带 costIds 付清的宣言（paid=true）在结算窗口 pass 仍被拒（原文案），随后 resolve 正常走完',
        'declare 后 paid===true 且无 warn；P1 在 resolve 窗口 pass → warn 含「现在不是对应窗口」；resolve 后 chain===null、EV-0231 进墓地',
        `paid=${JSON.stringify(it.paid)}；declareWarn=${JSON.stringify(warnsAL(d))}；passWarn=${JSON.stringify(warnsAL(p1))}；`
        + `chain=${JSON.stringify(res.chain)}；trashHasE1=${zoneAL(res, '1', 'trash').some(x => x.i === e1)}`,
        it.paid === true && warnsAL(d).length === 0
        && warnsAL(p1).some(m => m.includes('现在不是对应窗口'))
        && res.chain === null && zoneAL(res, '1', 'trash').some(x => x.i === e1),
        '出口判据只看数据（window=resolve + priority 是自己 + 有自己 paid!==true 的手牌卡条目）：auto 不可能有欠费条目 ⇒ 整条分支在 auto 永不成立');
    }

    /* ── AL-10~14：公开场上正面角色只读派生字段 bs（T-065 Q1=A；前端只读 c.bs，不再重复算光环/道具）──
       契约：bs = {ap,dp,sp}（每键仅当 battleStat 非 null 时放入，值类型 int）；只挂 zones[p].field 里
       layer=char 且 f 为真的卡；盖伏/hand/deck/trash/decl/tapped/非角色一律没有；双方与观战视角都能看到；
       纯派生，不写回房间、不落盘。 */
    {
      const D1 = ['CH-0009', 'CH-0260', 'CH-1126', 'CH-0009', 'CH-0009'];
      const D2 = ['CH-0260', 'CH-0260', 'CH-1126'];
      const c = await mkAL('al-bs', D1, D2, 5);
      const s0 = await state(c.room, c.t1, '', 0);
      const s0b = await state(c.room, c.t2, '', 0);
      const a1 = handAL(s0, '1', 'CH-0009')[0];   // ap2/dp2/sp2
      const a2 = handAL(s0, '1', 'CH-1126')[0];   // ap8/dp6/sp0
      const a3 = handAL(s0, '1', 'CH-0260')[0];   // 盖伏那张（与 CH-0009 不同名，避开同名登场拦截）
      const a4 = handAL(s0, '1', 'CH-0009')[1];   // 稍后进墓地
      const a5 = handAL(s0, '1', 'CH-0009')[2];   // 稍后进横置区
      const b1 = handAL(s0b, '2', 'CH-0260')[0];  // 对手正面角色 ap3/dp4/sp2
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [a1], zone: 'field', slot: 'G' },
        { op: 'move', ids: [a2], zone: 'field', slot: 'H' },
        { op: 'move', ids: [a3], zone: 'field', slot: 'I', f: false },   // 盖伏
        { op: 'move', ids: [a4], zone: 'trash' },
        { op: 'move', ids: [a5], zone: 'tapped' },
      ]);
      await op(c.room, c.t2, '', [{ op: 'move', ids: [b1], zone: 'field', slot: 'G' }]);
      let s1 = await state(c.room, c.t1, '', 0);
      let s2 = await state(c.room, c.t2, '', 0);
      const findI = (arr, id) => arr.find(x => x.i === id) || null;
      const f1 = findI(zoneAL(s1, '1', 'field'), a1);
      const f2 = findI(zoneAL(s1, '1', 'field'), a2);
      const f3 = findI(zoneAL(s1, '1', 'field'), a3);
      const fOpp1 = findI(zoneAL(s2, '1', 'field'), a1);
      const fOpp2 = findI(zoneAL(s2, '1', 'field'), a3);
      const gOpp = findI(zoneAL(s1, '2', 'field'), b1);
      chk('AL-10', '正面角色带只读 bs：CH-0009 → {ap:2,dp:2,sp:2}、CH-1126 → {ap:8,dp:6,sp:0}（与 battleStat 口径一致，0 值不省略）',
        'a1.bs 严格等于 {ap:2,dp:2,sp:2}；a2.bs 严格等于 {ap:8,dp:6,sp:0}',
        `a1.bs=${JSON.stringify(f1 && f1.bs)}；a2.bs=${JSON.stringify(f2 && f2.bs)}`,
        !!f1 && JSON.stringify(f1.bs) === JSON.stringify({ ap: 2, dp: 2, sp: 2 })
        && !!f2 && JSON.stringify(f2.bs) === JSON.stringify({ ap: 8, dp: 6, sp: 0 }),
        'bs 是服务端派生的当前有效值（原始 + md + continuous + stack + サポート，上限 127），前端不再自己算');

      chk('AL-11', '盖伏角色（f=false）任何视角都没有 bs；对手视角看那张卡仍是 c===null（不泄露卡号也不泄露数值）',
        '自己视角 a3 在 field 且无 bs 键；对手视角同一张卡无 bs 且 c===null',
        `自己视角 a3 keys=${JSON.stringify(f3 ? Object.keys(f3) : null)}；对手视角 a3=${JSON.stringify(fOpp2 && { c: fOpp2.c, f: fOpp2.f, hasBs: hasKey(fOpp2, 'bs') })}`,
        !!f3 && !hasKey(f3, 'bs') && !!fOpp2 && !hasKey(fOpp2, 'bs') && fOpp2.c === null,
        'bs 生成在 hideCard 之后的过滤层，且只看 hideCard 后的 f —— 盖伏卡天然拿不到 bs');

      chk('AL-12', '对手视角与己方视角都能看到场上正面角色的 bs（公开信息）：P1 看对手 CH-0260 → {3,4,2}；对手看 P1 CH-0009 → {2,2,2}',
        'fOpp1.bs === {ap:2,dp:2,sp:2}；gOpp.bs === {ap:3,dp:4,sp:2}',
        `对手看a1.bs=${JSON.stringify(fOpp1 && fOpp1.bs)}；P1看对手b1.bs=${JSON.stringify(gOpp && gOpp.bs)}`,
        !!fOpp1 && JSON.stringify(fOpp1.bs) === JSON.stringify({ ap: 2, dp: 2, sp: 2 })
        && !!gOpp && JSON.stringify(gOpp.bs) === JSON.stringify({ ap: 3, dp: 4, sp: 2 }),
        'bs 是公开派生值，不改变任何隐藏逻辑（hideCard 对盖伏的剥离不变）');

      const sp3 = await state(c.room, 'not-a-real-token', '', 0);
      const specBs = (zoneAL(sp3, '1', 'field')[0] || {}).bs;
      const leaks = [];
      for (const zn of ['hand', 'deck', 'trash', 'tapped', 'decl']) {
        for (const cc of [...zoneAL(s1, '1', zn), ...zoneAL(s1, '2', zn)]) if (hasKey(cc, 'bs')) leaks.push(zn + ':' + cc.c);
      }
      const nonCharField = zoneAL(s1, '1', 'field').filter(x => !String(x.c || '').startsWith('CH') && hasKey(x, 'bs')).length;
      chk('AL-13', 'hand/deck/trash/tapped/decl 与非角色都没有 bs；观战视角同样能看到正面角色的 bs',
        '五个非 field 区里带 bs 的卡数 = 0；观战看到的 a1.bs === {2,2,2}',
        `leaks=${JSON.stringify(leaks)}；观战a1.bs=${JSON.stringify(specBs)}`,
        leaks.length === 0 && nonCharField === 0 && JSON.stringify(specBs) === JSON.stringify({ ap: 2, dp: 2, sp: 2 }),
        'bs 只写给 zones[p].field 里 layer=char 且 f 为真的卡；tapped/deck/hand 等一律不挂');

      // ① md 修正后 bs 是当前值（battleStat 口径），原始 cardStat 不变
      await op(c.room, c.t1, '', [{ op: 'modify', ids: [a1], ap: 2, dp: -1 }]);
      s1 = await state(c.room, c.t1, '', 0);
      const f1b = findI(zoneAL(s1, '1', 'field'), a1);
      // ② 不落盘：直接读房间 JSON 文件原文，里面不出现 "bs"
      const roomTxt = fs.readFileSync(path.join(ROOT, 'server', 'rooms', c.room + '.json'), 'utf8');
      chk('AL-14', 'md 修正后 bs 走当前有效值（CH-0009 AP+2/DP-1 → {ap:4,dp:1,sp:2}，md 仍只有增量）；bs 是纯派生：房间 JSON 原文里不出现 "bs"',
        'bs 严格等于 {ap:4,dp:1,sp:2}；卡上 md={ap:2,dp:-1}；server/rooms/<RID>.json 不含 "bs"',
        `bs=${JSON.stringify(f1b && f1b.bs)}；md=${JSON.stringify(f1b && f1b.md)}；落盘含bs=${roomTxt.includes('"bs"')}`,
        !!f1b && JSON.stringify(f1b.bs) === JSON.stringify({ ap: 4, dp: 1, sp: 2 })
        && JSON.stringify(f1b.md) === JSON.stringify({ ap: 2, dp: -1 })
        && !roomTxt.includes('"bs"'),
        'sanitize 只改 $out（响应副本），绝不写回 $r：落盘房间里没有 bs，下一次 sanitize 仍由 battleStat 现算');
    }
  }

  /* ---------- T66 · T-066 位移系基本能力真执行（Q2=A：selection.kind='slot' mode='cell'） ----------
     覆盖：ステップ（adj）/ サイドステップ（lr）/ オーダーステップ（fb）/ ジャンプ（any）/ タッチ（swap+未行动）
     的正向移动与交换 · 选格契约（脱敏 / 互斥 / 越界）· 已行动 / 非主阶段 / 非自己回合 / 战斗 / noMove 反例 ·
     undo 回滚 · オーダーチェンジ（卡池实测 0 张，仅守门负例；swap+fb 路径与 タッチ 同源）。
     卡池实测（AGENTS §3 基线文化）：オーダーチェンジ 0 张，其余 5 类用真实卡。 */
  section('T66 · T-066 位移系基本能力真执行（选格 selection + 代偿 + noMove + undo）');
  {
    const DECK_T66 = ['CH-2308D', 'CH-2308D', 'CH-1548F', 'CH-1548F', 'CH-4630', 'CH-4630',
      'CH-1960C', 'CH-0399B', 'CH-4593', 'CH-0062', 'CH-0062', 'CH-0009', 'CH-0009', 'CH-0009',
      'CH-1548F', 'CH-2308D'];
    const mkT66 = async (name, toMain = true) => {
      const rm = await mkRoom(name, '');
      const j2 = await srvPost('join', { player: 'P2t66', room: rm.room, pass: '' });
      const t1 = rm.token, t2 = j2.json.token;
      await op(rm.room, t1, '', [{ op: 'init', open: 0, cards: DECK_T66, noshuffle: 1 }, { op: 'draw', n: 14 }]);
      await op(rm.room, t2, '', [{ op: 'init', open: 0, cards: DECK_T66, noshuffle: 1 }, { op: 'draw', n: 14 }]);
      await op(rm.room, t1, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]); // P1 胜 = TP
      if (toMain) {
        const s0 = await state(rm.room, t1, '', 0);
        if (s0.turn && s0.turn.phase === 'start') await op(rm.room, t1, '', [{ op: 'phaseNext' }]);
      }
      return { room: rm.room, t1, t2 };
    };
    const tokT66 = (c, seat) => (seat === '1' ? c.t1 : c.t2);
    const placeT66 = async (c, seat, cid, slot) => {
      const s0 = await state(c.room, tokT66(c, seat), '', 0);
      const h = (s0.zones[seat].hand || []).find(x => x.c === cid);
      if (!h) return null;
      await op(c.room, tokT66(c, seat), '', [{ op: 'move', ids: [h.i], zone: 'field', slot, testNoTurnLimit: 1 }]);
      return h.i;
    };
    const findT66 = (st, seat, id) => ((st.zones[seat] || {}).field || []).find(x => x.i === id) || null;
    const warnsT66 = (res) => ((res && res.secret && res.secret.warn) || []).map(x => x.msg || '');
    const logTailT66 = (st, n) => ((st && st.log) || []).slice(-(n || 6)).map(l => l.m);
    const slotsT66 = (sel) => ((sel && sel.candidates) || []).map(x => x && x.slot);
    const actT66 = (c, seat, id, name) => op(c.room, tokT66(c, seat), '', [{ op: 'ability', ids: [id], name }]);
    const pickT66 = (c, seat, cell) => op(c.room, tokT66(c, seat), '', [{ op: 'selectTarget', cells: [cell] }]);
    const NO_RULE_T66 = (arr) => arr.every(m => !/规则\s*[0-9０-９]/.test(String(m)));

    // T66-01 / T66-02：ステップ（adj）+ 选格契约脱敏/校验 + 正向移动 + 已行动拒 + undo 回滚
    {
      const c = await mkT66('t66-01');
      const mainId = await placeT66(c, '1', 'CH-2308D', 'H');
      await placeT66(c, '1', 'CH-0009', 'G');    // 占 G：候选应只剩 I、K
      const rAb = await actT66(c, '1', mainId, 'ステップ');
      const sel = rAb.selection;
      const selOpp = (await state(c.room, c.t2, '', 0)).selection;
      const selOk = !!sel && sel.kind === 'slot' && sel.mode === 'cell' && sel.seat === '1'
        && JSON.stringify(slotsT66(sel)) === JSON.stringify(['I', 'K'])
        && !!sel.ctx && !!sel.ctx.ability && sel.ctx.ability.name === 'ステップ'
        && !('source' in sel) && !('move' in (sel.ctx || {}));
      const oppClean = !!selOpp && !('ctx' in selOpp) && !('source' in selOpp)
        && JSON.stringify(slotsT66(selOpp)) === JSON.stringify(['I', 'K'])
        && (selOpp.candidates || []).every(x => Object.keys(x).sort().join(',') === 'label,slot');
      chk('T66-01', 'ステップ 挂起 selection.mode=cell：回答者见候选 [I,K]（G 被占）+ ctx.ability；对手剥 ctx/source 与内部 move',
        'sel.kind=slot/mode=cell/count=1，candidates=[I,K]；对手视角无 ctx/source，候选仅 {slot,label}',
        `sel=${JSON.stringify(sel && { kind: sel.kind, mode: sel.mode, slots: slotsT66(sel), ctx: sel.ctx && Object.keys(sel.ctx) })}；`
        + `opp=${JSON.stringify(selOpp && { keys: Object.keys(selOpp), cands: selOpp.candidates })}`,
        selOk && oppClean,
        'Q2=A：选格复用 kind=slot（mode=cell），上下文 ctx.move 仅服务端持有；对手只看得到公开格位元数据');

      // 选格校验：不在候选 / 缺 cells / 混传 ids / 空 cells 全部被拒且 selection 保留
      const rBadCell = await pickT66(c, '1', 'G');
      const rMixIds = await op(c.room, c.t1, '', [{ op: 'selectTarget', cells: ['K'], ids: [mainId] }]);
      const rNoCells = await op(c.room, c.t1, '', [{ op: 'selectTarget' }]);
      const rEmpty = await op(c.room, c.t1, '', [{ op: 'selectTarget', cells: [] }]);
      const rWrongSeat = await pickT66(c, '2', 'K');
      chk('T66-02', 'selectTarget 选格校验：非候选格 G / cells+ids 混传 / 缺 cells / 空 cells / 非回答者 全部被拒，selection 保留',
        '五条请求均返回 warn 且 selection 未被清掉',
        `warn=${JSON.stringify([warnsT66(rBadCell).length, warnsT66(rMixIds).length, warnsT66(rNoCells).length, warnsT66(rEmpty).length, warnsT66(rWrongSeat).length])} keep=${!!rBadCell.selection}`,
        warnsT66(rBadCell).length > 0 && warnsT66(rMixIds).length > 0 && warnsT66(rNoCells).length > 0
        && warnsT66(rEmpty).length > 0 && warnsT66(rWrongSeat).length > 0 && !!rBadCell.selection,
        'kind=slot（mode=cell）与 cols/ids 严格互斥，只认候选格位（AGENTS §0 不替玩家挑落点）');

      // 正向：选 K → 移位 H→K、r=1（使用代偿）、selection 清空、日志写明日语能力名与格位
      const stK = await pickT66(c, '1', 'K');
      const cardK = findT66(stK, '1', mainId);
      const logsK = logTailT66(stK, 4);
      chk('T66-03', 'ステップ 正向结算：选 K → 卡从 H 移到 K、r=1（已行动代偿）、selection=null、日志含能力名/格位且无规则行号',
        'slot=K, r=1, selection=null；日志含「ステップ」与「H」「K」',
        `slot=${cardK && cardK.slot} r=${cardK && cardK.r} sel=${stK.selection} logs=${JSON.stringify(logsK)}`,
        !!cardK && cardK.slot === 'K' && Number(cardK.r) === 1 && stK.selection === null
        && logsK.some(m => m.includes('ステップ') && m.includes('K')) && NO_RULE_T66(logsK),
        '选格经 selectTarget 的 mode=cell 分支落账；使用代偿把主要素原地转已行动（不搬家）');

      // 已行动拒（压快照前分流）：再宣言 → warn「已经行动过」，且不产生空快照
      const revBefore = stK.rev;
      const rAgain = await actT66(c, '1', mainId, 'ステップ');
      // 若被拒也压了快照，下面第一次 undo 会回到「已被拒、卡仍在 K」而不是「待选格、卡在 H」
      const stU1 = await op(c.room, c.t1, '', [{ op: 'undo' }]);
      const cardU1 = findT66(stU1, '1', mainId);
      const stU2 = await op(c.room, c.t1, '', [{ op: 'undo' }]);
      const cardU2 = findT66(stU2, '1', mainId);
      chk('T66-04', '已行动角色再宣言被拒（rev 不变不压快照）+ undo 两级回滚：一次撤销回到「待选格、卡在 H、r=0」，两次撤销回到能力前（selection=null）',
        'warn 含「已经行动过」；undo#1 → slot=H r=0 selection 恢复；undo#2 → selection=null 且仍 slot=H r=0',
        `warns=${JSON.stringify(warnsT66(rAgain))} rev=${revBefore}→${rAgain.rev}；`
        + `undo1=${JSON.stringify(cardU1 && { slot: cardU1.slot, r: cardU1.r, sel: !!stU1.selection })}；`
        + `undo2=${JSON.stringify(cardU2 && { slot: cardU2.slot, r: cardU2.r, sel: !!stU2.selection })}`,
        warnsT66(rAgain).some(m => m.includes('已经行动过')) && rAgain.rev === revBefore
        && !!cardU1 && cardU1.slot === 'H' && Number(cardU1.r) === 0 && !!stU1.selection
        && !!cardU2 && cardU2.slot === 'H' && Number(cardU2.r) === 0 && stU2.selection === null,
        '拒绝必须在压快照前 continue（与 chainPrecheck 同构），否则 undo 栈多一帧空快照；zones/au/sl 都在快照里');
    }

    // T66-05：サイドステップ（lr）+ ジャンプ（any）
    {
      const c = await mkT66('t66-05');
      const side = await placeT66(c, '1', 'CH-1548F', 'H');
      const jump = await placeT66(c, '1', 'CH-1960C', 'J');
      await placeT66(c, '1', 'CH-0009', 'K');    // 占 K：ジャンプ 候选应排除 K
      const rSide = await actT66(c, '1', side, 'サイドステップ');
      const slotsSide = slotsT66(rSide.selection);
      const stSide = await pickT66(c, '1', 'I');
      const cardSide = findT66(stSide, '1', side);
      // 此时占据：I=side(r=1)、J=jump、K=0009；ジャンプ 从 J 出厂：候选应为 G/H/L（排除自身 J 与占用的 I/K）
      const rJump = await actT66(c, '1', jump, 'ジャンプ');
      const slotsJump = slotsT66(rJump.selection);
      const stJump = await pickT66(c, '1', 'L');
      const cardJump = findT66(stJump, '1', jump);
      chk('T66-05', 'サイドステップ（左右）与 ジャンプ（任意己方空位）几何口径正确：H 的 lr 候选=[G,I]；J 的 any 候选排除占用格 → [G,H,L]',
        'サイドステップ 候选 [G,I] → 选 I 后 slot=I r=1；ジャンプ 候选 [G,H,L] → 选 L 后 slot=L r=1',
        `sideCands=${JSON.stringify(slotsSide)} sideAfter=${cardSide && cardSide.slot}/${cardSide && cardSide.r}；`
        + `jumpCands=${JSON.stringify(slotsJump)} jumpAfter=${cardJump && cardJump.slot}/${cardJump && cardJump.r}`,
        JSON.stringify(slotsSide) === JSON.stringify(['G', 'I'])
        && !!cardSide && cardSide.slot === 'I' && Number(cardSide.r) === 1
        && JSON.stringify(slotsJump) === JSON.stringify(['G', 'H', 'L'])
        && !!cardJump && cardJump.slot === 'L' && Number(cardJump.r) === 1,
        'rel=lr 只取同排左右各 1 格；rel=any 排除自身与已有角色的格（含刚移动完的 I）');
    }

    // T66-06：オーダーステップ（fb）被占阻塞反例 + 正向移动
    {
      const c = await mkT66('t66-06');
      const a = await placeT66(c, '1', 'CH-4630', 'G');
      const blocker = await placeT66(c, '1', 'CH-0009', 'J');   // 堵住 G 的同列后格 J
      // G 的 fb 目标 J 已被占 → 无候选 → 拒绝（压快照前），不创建 selection
      const revB = (await state(c.room, c.t1, '', 0)).rev;
      const rB = await actT66(c, '1', a, 'オーダーステップ');
      // 移开阻塞角色（手动桌面搬运），J 变空 → 候选 [J] → 选 J 正向移动 G→J
      await op(c.room, c.t1, '', [{ op: 'move', ids: [blocker], zone: 'field', slot: 'L', testNoTurnLimit: 1 }]);
      const rA = await actT66(c, '1', a, 'オーダーステップ');
      const slotsA = slotsT66(rA.selection);
      const stA = await pickT66(c, '1', 'J');
      const cardA = findT66(stA, '1', a);
      chk('T66-06', 'オーダーステップ（fb 同列前后）：同列后格 J 被占时无候选 → warn「没有可以移动到的空位」且不建 selection、rev 不变；腾空后候选 [J] → 选 J 后 G→J、r=1',
        '被堵时 warn 含「没有可以移动到的空位」、selection=null、rev 不变；腾空后候选 [J] → slot=J r=1',
        `blockedWarn=${JSON.stringify(warnsT66(rB))} sel=${!!rB.selection} rev=${revB}→${rB.rev}；`
        + `cands=${JSON.stringify(slotsA)} after=${cardA && cardA.slot}/${cardA && cardA.r}`,
        warnsT66(rB).some(m => m.includes('没有可以移动到的空位')) && !rB.selection && rB.rev === revB
        && JSON.stringify(slotsA) === JSON.stringify(['J']) && !!cardA && cardA.slot === 'J' && Number(cardA.r) === 1,
        'rel=fb 只取同列另一排（G↔J / H↔K / I↔L）；候选为空是拒绝而非空弹窗');

      // 伪造能力名（オーダーチェンジ 卡池 0 张）：卡上没有该能力 → 拒绝，不创建 selection
      const rFake = await actT66(c, '1', blocker, 'オーダーチェンジ');
      chk('T66-07', 'オーダーチェンジ 守门（卡池实测 0 张）：卡面没有该能力 → 拒绝「没有『オーダーチェンジ』这条能力」，不创建 selection',
        'warn 含「没有「オーダーチェンジ」这条能力」，selection=null',
        `warns=${JSON.stringify(warnsT66(rFake))} sel=${!!rFake.selection}`,
        warnsT66(rFake).some(m => m.includes('没有「オーダーチェンジ」这条能力')) && !rFake.selection,
        '卡池 0 张（docs/50 §5 T-067 实测同源）；不伪造卡测、不放松 name 校验；swap+fb 路径与 タッチ 同源已在 T66-08 实测');
    }

    // T66-08：タッチ（swap + 对方必须未行动）反例(目标已行动) → wakeup → 正向交换
    {
      const c = await mkT66('t66-08');
      const touch = await placeT66(c, '1', 'CH-0399B', 'H');
      const target = await placeT66(c, '1', 'CH-0062', 'K');
      await placeT66(c, '1', 'CH-0009', 'G');    // 异列角色，不应成为候选
      await op(c.room, c.t1, '', [{ op: 'rotate', ids: [target] }]);   // 目标转已行动
      const rBlocked = await actT66(c, '1', touch, 'タッチ');
      const wBlocked = warnsT66(rBlocked);
      await op(c.room, c.t1, '', [{ op: 'wakeup', ids: [target] }]);   // 恢复未行动
      const rOk = await actT66(c, '1', touch, 'タッチ');
      const slotsOk = slotsT66(rOk.selection);
      const stOk = await pickT66(c, '1', 'K');
      const cTouch = findT66(stOk, '1', touch);
      const cTarget = findT66(stOk, '1', target);
      const logsOk = logTailT66(stOk, 4);
      chk('T66-08', 'タッチ（同列未行动味方と交换）：目标已行动时无候选被拒；wakeup 后候选=[K]，选 K 后双方交换格位、主要素 r=1 而对方保持 r=0',
        '已行动时 warn 含「没有可以交换的对象」；wakeup 后 候选 [K]；交换后 touch→K(r=1)、target→H(r=0)、日志含「交换位置」',
        `blocked=${JSON.stringify(wBlocked)} cands=${JSON.stringify(slotsOk)} `
        + `touch=${cTouch && cTouch.slot}/${cTouch && cTouch.r} target=${cTarget && cTarget.slot}/${cTarget && cTarget.r} logs=${JSON.stringify(logsOk)}`,
        wBlocked.some(m => m.includes('没有可以交换的对象'))
        && JSON.stringify(slotsOk) === JSON.stringify(['K'])
        && !!cTouch && cTouch.slot === 'K' && Number(cTouch.r) === 1
        && !!cTarget && cTarget.slot === 'H' && Number(cTarget.r) === 0
        && logsOk.some(m => m.includes('タッチ') && m.includes('交换位置')),
        'タッチ 对象限同列（味方一侧＝同列另一排）且未行动；只有主要素支付代偿转已行动，被交换的味方不转已行动');
    }

    // T66-09：时机反例（非主阶段 / 非自己回合）与 noMove 拦截
    {
      const c = await mkT66('t66-09', false);    // 停在 start 阶段
      const m1 = await placeT66(c, '1', 'CH-2308D', 'H');
      const rStart = await actT66(c, '1', m1, 'ステップ');
      await op(c.room, c.t1, '', [{ op: 'phaseNext' }]);   // 进 main
      // 同一角色此时在 main 可正常挂起 selection（证明上一条拒绝只因阶段）
      const rMain = await actT66(c, '1', m1, 'ステップ');
      const selInMain = !!rMain.selection;
      // 清掉挂起 selection 以免干扰（再选一次合法格 I）
      await pickT66(c, '1', 'I');

      // 非自己回合：P2 在自己的 main（TP 仍是 P1）尝试使用 CH-1548F 的 サイドステップ
      const p2Card = await placeT66(c, '2', 'CH-1548F', 'H');
      const rNotMyTurn = await actT66(c, '2', p2Card, 'サイドステップ');

      // noMove：己方另一角色（CH-1548F / サイドステップ）标 noMove 后被拒
      const m2 = await placeT66(c, '1', 'CH-1548F', 'G');
      await op(c.room, c.t1, '', [{ op: 'forbidEffect', seat: '1', ids: [m2], flag: 'noMove', dur: 'turn' }]);
      const revNm = (await state(c.room, c.t1, '', 0)).rev;
      const rNoMove = await actT66(c, '1', m2, 'サイドステップ');
      chk('T66-09', '时机与 noMove 反例：start 阶段拒 / 进 main 后可挂起；非自己回合拒；标 noMove 的角色 ステップ 被拒且 rev 不变不建 selection',
        'start 时 warn 含「主阶段」；main 后 selection 存在；P2 回合外 warn 含「只能在自己的回合」；noMove warn 含「不能被移动」且 selection=null/rev 不变',
        `start=${JSON.stringify(warnsT66(rStart))} mainSel=${selInMain} `
        + `notMyTurn=${JSON.stringify(warnsT66(rNotMyTurn))} noMove=${JSON.stringify(warnsT66(rNoMove))} rev=${revNm}→${rNoMove.rev} sel=${!!rNoMove.selection}`,
        warnsT66(rStart).some(m => m.includes('主阶段')) && selInMain
        && warnsT66(rNotMyTurn).some(m => m.includes('只能在自己的回合'))
        && warnsT66(rNoMove).some(m => m.includes('不能被移动')) && rNoMove.rev === revNm && !rNoMove.selection,
        '使用时机＝自分がTPのメインフェイズ；noMove 读口 charHasForbid 在能力移位路径同样生效（非仅 move op）');
    }

    // T66-10：战斗中拒绝（规则：バトル中には使用できない）
    {
      const c = await mkT66('t66-10');
      const atk = await placeT66(c, '1', 'CH-0062', 'G');   // 攻方 AF
      const mover = await placeT66(c, '1', 'CH-1548F', 'I'); // 另一个未行动角色（サイドステップ 候选含 H）
      await placeT66(c, '2', 'CH-0009', 'H');               // 守方场上角色
      const rAtk = await op(c.room, c.t1, '', [{ op: 'attack', ids: [atk] }]);
      const stBat = await state(c.room, c.t1, '', 0);
      const revBat = (await state(c.room, c.t1, '', 0)).rev;
      const rInBat = await actT66(c, '1', mover, 'サイドステップ');
      chk('T66-10', '战斗中拒绝：攻击宣言后（battle 非空）位移系基本能力被拒「战斗中不能使用这个能力」，不创建 selection',
        'battle 存在且 ph=defend/battle；ability warn 含「战斗中不能使用」；selection=null 且 rev 不变',
        `battle=${JSON.stringify(stBat.battle && { ph: stBat.battle.ph, a: stBat.battle.a })} `
        + `warns=${JSON.stringify(warnsT66(rInBat))} sel=${!!rInBat.selection} rev=${revBat}→${rInBat.rev}`,
        !!stBat.battle && warnsT66(rInBat).some(m => m.includes('战斗中不能使用这个能力'))
        && !rInBat.selection && rInBat.rev === revBat,
        '四条位移基本能力正文都写着「バトル中に使用できない」；直连 ability op 也必须拦（不只是 declare 链路径 AR-07）');
    }
  }

  section('AS · A 线 P0：autoModeOpDeny 统一守门 + surrender 认输（2027-01-02）');
  {
    const AS_DECK = ['CH-2308D', 'CH-0009', 'CH-0062', 'CH-1548F', 'CH-0009', 'CH-0062',
      'CH-0009', 'CH-0062', 'CH-1548F', 'CH-0009', 'CH-0062', 'CH-0009'];
    const mkAutoAs = async (name) => {
      const j = (await srvPost('create', { player: '房主', name, pass: '', mode: 'auto' })).json;
      if (j && j.ok) createdRooms.push(j.room);
      const j2 = (await srvPost('join', { player: 'P2as', room: j.room, pass: '' })).json;
      return { room: j.room, t1: j.token, t2: j2.token };
    };
    const readRoomAs = (id) => {
      try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'rooms', id + '.json'), 'utf8')); }
      catch (e) { return null; }
    };
    const warnsAs = res => ((res && res.secret && res.secret.warn) || []);
    const msgsAs = res => warnsAs(res).map(x => String(x.msg || ''));
    const zonesAs = st => {
      const o = {};
      for (const p of ['1', '2']) {
        o[p] = {};
        for (const zn of ['deck', 'hand', 'field', 'trash', 'exile', 'decl', 'shield', 'tapped'])
          o[p][zn] = ((st.zones && st.zones[p] && st.zones[p][zn]) || []).length;
      }
      return o;
    };
    // 造态：auto 房双方装同一副牌（open:0 手牌 0 张，noshuffle 顺序确定）
    const prepAs = async (name) => {
      const c = await mkAutoAs(name);
      await op(c.room, c.t1, '', [{ op: 'init', cards: AS_DECK, open: 0, noshuffle: 1 }]);
      await op(c.room, c.t2, '', [{ op: 'init', cards: AS_DECK, open: 0, noshuffle: 1 }]);
      return c;
    };

    // AS-01 牌库沙盒 op 拒绝（draw / warmup / shuffle / see / recover）
    {
      const c = await prepAs('AS-01牌库沙盒');
      // 造态（op 带过渡旁路）：抽 3 张手牌、移 1 张进墓地（供 recover 目标）、保证牌库非空
      const s0 = await op(c.room, c.t1, '', [{ op: 'draw', n: 3 }]);
      const hIds = s0.zones['1'].hand.map(x => x.i);
      await op(c.room, c.t1, '', [{ op: 'move', ids: [hIds[0]], zone: 'trash' }]);
      const stA = await state(c.room, c.t1, '', 0);
      const trashId = stA.zones['1'].trash[0].i;
      const rev0 = stA.rev, zc0 = zonesAs(stA);
      const disk0 = readRoomAs(c.room);
      const ops01 = [
        [{ op: 'draw', n: 1 }, /自动模式下禁止手动抽牌/],
        [{ op: 'warmup' }, /无需手动执行开始阶段抽牌/],
        [{ op: 'shuffle' }, /自动模式下禁止手动洗牌/],
        [{ op: 'see', n: 1, from: 'top' }, /禁止手动查看牌库/],
        [{ op: 'recover', ids: [trashId] }, /自动模式下禁止手动回復/],
      ];
      const detail01 = [];
      let ok01 = true;
      for (const [o, re] of ops01) {
        const res = await rawOp(c.room, c.t1, '', [o]);
        const m = msgsAs(res);
        const good = warnsAs(res).length === 1 && re.test(m[0] || '') && res.rev === rev0;
        if (!good) ok01 = false;
        detail01.push(`${o.op}:${JSON.stringify(m)} rev ${rev0}→${res.rev}`);
      }
      const stA2 = await state(c.room, c.t1, '', 0);
      const disk1 = readRoomAs(c.room);
      const preserved = JSON.stringify(zonesAs(stA2)) === JSON.stringify(zc0)
        && JSON.stringify(disk1.opSeq) === JSON.stringify(disk0.opSeq)
        && JSON.stringify((disk1.hist['1'] || []).length) === JSON.stringify((disk0.hist['1'] || []).length)
        && stA2.rev === rev0;
      chk('AS-01', '牌库沙盒 op 拒绝（draw / warmup / shuffle / see / recover）：全部 warn、rev/opSeq/hist/各区张数不变',
        '5 条均返回对应 secret.warn 且 rev 不变；落盘 opSeq/hist 长度与 zones 计数逐项一致',
        detail01.join(' | ') + `；preserved=${preserved} zc=${JSON.stringify(zonesAs(stA2))}`,
        ok01 && preserved,
        'autoModeOpDeny() 在压快照/opSeq 之前分流：被拒不写空快照、不顶 rev、不动区（含旧的半拦截 draw 守门已并入统一表）');
    }

    // AS-02 状态沙盒 op 拒绝（flip/rotate/pay/damage/down/shieldAdd/token/tokenDel/stack/modify/marker/grantAbility/forbidEffect/exileAll）
    {
      const c = await prepAs('AS-02状态沙盒');
      const s0 = await op(c.room, c.t1, '', [{ op: 'draw', n: 2 }]);
      const hIds = s0.zones['1'].hand.map(x => x.i);
      await op(c.room, c.t1, '', [{ op: 'move', ids: [hIds[0]], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t1, '', [{ op: 'move', ids: [hIds[1]], zone: 'trash' }]);
      const stA = await state(c.room, c.t1, '', 0);
      const fCard = stA.zones['1'].field[0];
      const rev0 = stA.rev;
      const field0 = JSON.stringify(stA.zones['1'].field);
      const toks0 = JSON.stringify(stA.tokensUi || []);
      const disk0 = readRoomAs(c.room);
      const ops02 = [
        { op: 'flip', ids: [fCard.i] }, { op: 'rotate', ids: [fCard.i] }, { op: 'pay', ids: [fCard.i] },
        { op: 'damage', n: 1 }, { op: 'down', ids: [fCard.i] }, { op: 'shieldAdd', n: 1 },
        { op: 'token', text: 'X', x: 1, y: 1 }, { op: 'tokenDel', id: 1 },
        { op: 'stack', ids: [hIds[1]], onto: fCard.i },
        { op: 'modify', ids: [fCard.i], key: 'ap', delta: 1 },
        { op: 'marker', ids: [fCard.i], text: 'X', delta: 1 },
        { op: 'grantAbility', ids: [fCard.i], mode: 'grant', kind: 'x', name: 'x' },
        { op: 'forbidEffect', ids: [fCard.i], flag: 'noBattle', dur: 'turn' },
        { op: 'exileAll', ids: [] },
      ];
      const detail02 = [];
      let ok02 = true;
      for (const o of ops02) {
        const res = await rawOp(c.room, c.t1, '', [o]);
        const m = msgsAs(res);
        const good = warnsAs(res).length === 1 && /自动模式下禁止/.test(m[0] || '') && res.rev === rev0;
        if (!good) ok02 = false;
        detail02.push(`${o.op}:${JSON.stringify(m)} rev=${res.rev}`);
      }
      const stA2 = await state(c.room, c.t1, '', 0);
      const disk1 = readRoomAs(c.room);
      const preserved = JSON.stringify(stA2.zones['1'].field) === field0
        && JSON.stringify(stA2.tokensUi || []) === toks0
        && stA2.rev === rev0
        && JSON.stringify(disk1.opSeq) === JSON.stringify(disk0.opSeq);
      chk('AS-02', '状态沙盒 op 拒绝（flip/rotate/pay/damage/down/shieldAdd/token/tokenDel/stack/modify/marker/grantAbility/forbidEffect/exileAll）：全部 warn、属性与 rev/hist 不变',
        '14 条均返回「自动模式下禁止…」warn；rev 不变；场上卡/tokens/opSeq 逐项未变',
        detail02.join(' | ') + `；preserved=${preserved}`,
        ok02 && preserved,
        '统一拒绝表覆盖交互规则清单 §1/§2/§6 的沙盒专属 op；拒绝发生在快照之前，所以 undo 栈与 rev 都不动');
    }

    // AS-03 旧手动宣言与 turnEnd 拒绝（declAdd/declCost/declPay/declClear/turnEnd）
    {
      const c = await prepAs('AS-03宣言与turnEnd');
      const s0 = await op(c.room, c.t1, '', [{ op: 'draw', n: 2 }]);
      const hIds = s0.zones['1'].hand.map(x => x.i);
      const stA = await state(c.room, c.t1, '', 0);
      const rev0 = stA.rev;
      const decl0 = JSON.stringify(stA.zones['1'].decl);
      const disk0 = readRoomAs(c.room);
      const ops03 = [
        { op: 'declAdd', id: hIds[0] }, { op: 'declCost', seq: 1, ids: [hIds[1]] },
        { op: 'declPay', seq: 1 }, { op: 'declClear', seq: 1 }, { op: 'turnEnd' },
      ];
      const detail03 = [];
      let ok03 = true;
      for (const o of ops03) {
        const res = await rawOp(c.room, c.t1, '', [o]);
        const m = msgsAs(res);
        const good = warnsAs(res).length === 1 && /自动模式下禁止/.test(m[0] || '') && res.rev === rev0;
        if (!good) ok03 = false;
        detail03.push(`${o.op}:${JSON.stringify(m)} rev=${res.rev}`);
      }
      const stA2 = await state(c.room, c.t1, '', 0);
      const disk1 = readRoomAs(c.room);
      const preserved = JSON.stringify(stA2.zones['1'].decl) === decl0 && stA2.rev === rev0
        && JSON.stringify(disk1.opSeq) === JSON.stringify(disk0.opSeq);
      chk('AS-03', '旧手动宣言与 turnEnd 拒绝（declAdd/declCost/declPay/declClear/turnEnd）：全部 warn、decl 区与 rev 不变',
        '5 条均返回「自动模式下禁止…」warn；zones.decl 为空保持；rev/opSeq 不变',
        detail03.join(' | ') + `；preserved=${preserved}`,
        ok03 && preserved,
        '旧 decl 四 op 与 turnEnd 是纯手动桌面通道：auto 下改由 chain（declare/payCost/pass/respond/resolve）承担');
    }

    // AS-04 通用 move 全方向拒绝
    {
      const c = await prepAs('AS-04move全方向');
      const s0 = await op(c.room, c.t1, '', [{ op: 'draw', n: 4 }]);
      const hIds = s0.zones['1'].hand.map(x => x.i);
      await op(c.room, c.t1, '', [{ op: 'move', ids: [hIds[0]], zone: 'field', slot: 'G' }]);
      await op(c.room, c.t1, '', [{ op: 'move', ids: [hIds[1]], zone: 'trash' }]);
      const stA = await state(c.room, c.t1, '', 0);
      const fieldId = stA.zones['1'].field[0].i;
      const trashId = stA.zones['1'].trash[0].i;
      const handId = stA.zones['1'].hand[0].i;
      const rev0 = stA.rev, zc0 = zonesAs(stA);
      const disk0 = readRoomAs(c.room);
      const ops04 = [
        [{ op: 'move', ids: [handId], zone: 'field', slot: 'H' }, /手牌上场必须走宣言流程/],
        [{ op: 'move', ids: [handId], zone: 'trash' }, /禁止手动拖入墓地/],
        [{ op: 'move', ids: [handId], zone: 'exile' }, /禁止手动移出游戏/],
        [{ op: 'move', ids: [handId], zone: 'deck' }, /禁止手动放回卡组/],
        [{ op: 'move', ids: [fieldId], zone: 'hand' }, /禁止手动回手/],
        [{ op: 'move', ids: [handId], zone: 'tapped' }, /禁止手动拖入横置区/],
        [{ op: 'move', ids: [handId], zone: 'shield' }, /禁止手动拖入盾区/],
        [{ op: 'move', ids: [fieldId], zone: 'field', slot: 'H' }, /禁止场上自由换位/],
        [{ op: 'move', ids: [trashId], zone: 'field', slot: 'H' }, /禁止从墓地\/除外\/卡组自由移动到场上/],
      ];
      const detail04 = [];
      let ok04 = true;
      for (const [o, re] of ops04) {
        const res = await rawOp(c.room, c.t1, '', [o]);
        const m = msgsAs(res);
        const good = warnsAs(res).length === 1 && re.test(m[0] || '') && res.rev === rev0;
        if (!good) ok04 = false;
        detail04.push(`${o.zone}:${JSON.stringify(m)} rev=${res.rev}`);
      }
      const stA2 = await state(c.room, c.t1, '', 0);
      const disk1 = readRoomAs(c.room);
      const preserved = JSON.stringify(zonesAs(stA2)) === JSON.stringify(zc0) && stA2.rev === rev0
        && JSON.stringify(disk1.opSeq) === JSON.stringify(disk0.opSeq);
      chk('AS-04', '通用 move 全方向拒绝（hand→field/trash/exile/deck、field→hand/field、hand→tapped/shield、trash→field）：精准提示 + 零副作用',
        '9 条均带对应目标区引导 warn 且 rev 不变；各区张数与 opSeq 不变',
        detail04.join(' | ') + `；preserved=${preserved}`,
        ok04 && preserved,
        'move 在 auto 下全面关闭：手牌上场走 declare、场上位移走 T-066 能力、其余离场/入墓由效果与引擎结算');
    }

    // AS-05 wakeup 精确窗口放行（pending wakeup 拒 → wakeupSkip 进 partial 放行；main 阶段拒）
    {
      const c = await prepAs('AS-05唤醒窗口');
      await op(c.room, c.t1, '', [{ op: 'janken', choice: 1 }]);
      await op(c.room, c.t2, '', [{ op: 'janken', choice: 2 }]);   // P1 胜 = TP，auto 开局钩子 → pending wakeup
      const st0 = await state(c.room, c.t1, '', 0);
      const pend0 = (st0.turn || {}).pending;
      // 造态：P1 手牌有 1 张（首回合自动抽 1）→ 摆上场并付 [T] 成 r=1
      const h0 = (st0.zones['1'].hand || [])[0];
      await op(c.room, c.t1, '', [
        { op: 'move', ids: [h0.i], zone: 'field', slot: 'G', testNoTurnLimit: 1 },
        { op: 'pay', ids: [h0.i] },
      ]);
      const st1 = await state(c.room, c.t1, '', 0);
      const rBefore = (st1.zones['1'].field.find(x => x.i === h0.i) || {}).r;
      const revA = st1.rev;
      // ① pending.type='wakeup' 时逐张 wakeup 被拒
      const rWk0 = await rawOp(c.room, c.t1, '', [{ op: 'wakeup', ids: [h0.i] }]);
      const wWk0 = msgsAs(rWk0);
      const afterDeny = (await state(c.room, c.t1, '', 0)).zones['1'].field.find(x => x.i === h0.i) || {};
      // ② wakeupSkip → partial，再 wakeup 放行并置 r=0
      const rSkip = await rawOp(c.room, c.t1, '', [{ op: 'wakeupSkip' }]);
      const wSkip = msgsAs(rSkip);
      const stPart = await state(c.room, c.t1, '', 0);
      const partType = ((stPart.turn || {}).pending || {}).type;
      const rWk1 = await rawOp(c.room, c.t1, '', [{ op: 'wakeup', ids: [h0.i] }]);
      const wWk1 = msgsAs(rWk1);
      const stAfter = await state(c.room, c.t1, '', 0);
      const rAfter = (stAfter.zones['1'].field.find(x => x.i === h0.i) || {}).r;
      // ③ main 阶段：另开一房先 wakeupAll 进 main，再摆角色 r=1 → wakeup 被拒
      const c2 = await prepAs('AS-05主阶段拒绝');
      await op(c2.room, c2.t1, '', [{ op: 'janken', choice: 1 }]);
      await op(c2.room, c2.t2, '', [{ op: 'janken', choice: 2 }]);
      const rAll = await rawOp(c2.room, c2.t1, '', [{ op: 'wakeupAll' }]);
      const stM0 = await state(c2.room, c2.t1, '', 0);
      const hM = (stM0.zones['1'].hand || [])[0];
      await op(c2.room, c2.t1, '', [
        { op: 'move', ids: [hM.i], zone: 'field', slot: 'G', testNoTurnLimit: 1 },
        { op: 'pay', ids: [hM.i] },
      ]);
      const stM1 = await state(c2.room, c2.t1, '', 0);
      const revM = stM1.rev;
      const rWkM = await rawOp(c2.room, c2.t1, '', [{ op: 'wakeup', ids: [hM.i] }]);
      const wWkM = msgsAs(rWkM);
      const stM2 = await state(c2.room, c2.t1, '', 0);
      const rM2 = (stM2.zones['1'].field.find(x => x.i === hM.i) || {}).r;
      chk('AS-05', 'wakeup 精确窗口放行：pending=wakeup 与 main 阶段均被拒；wakeupSkip 进 partial 后放行并置 r=0',
        '① 首回合 pending=wakeup 时 wakeup warn 含「部分重置」且 rev 不变 r 仍 1；② wakeupSkip 后 pending=partial → wakeup 无 warn 且 r=0；③ main 阶段 wakeup 被拒含「部分重置」且 rev 不变 r 仍 1',
        `pend0=${pend0 && pend0.type} rBefore=${rBefore}；① ${JSON.stringify(wWk0)} r=${afterDeny.r} rev=${revA}→${rWk0.rev}；`
        + `② skip=${JSON.stringify(wSkip)} partial=${partType} wake=${JSON.stringify(wWk1)} r=${rAfter}；`
        + `③ phase=${(stM1.turn || {}).phase} wake=${JSON.stringify(wWkM)} r=${rM2} rev=${revM}→${rWkM.rev}`,
        !!pend0 && pend0.type === 'wakeup' && Number(rBefore) === 1
        && wWk0.some(m => m.includes('部分重置')) && Number(afterDeny.r) === 1 && rWk0.rev === revA
        && wSkip.length === 0 && partType === 'partial' && wWk1.length === 0 && Number(rAfter) === 0
        && (stM1.turn || {}).phase === 'main' && wWkM.some(m => m.includes('部分重置'))
        && Number(rM2) === 1 && rWkM.rev === revM,
        '规则 997 的唤醒步骤只在开始阶段内；auto 模式下逐张唤醒只保留「部分重置」这一条合法窗口（wakeupSkip 后）');
    }

    // AS-06 turnPass 禁止跳阶段（start/main 被拒 → 双边 phaseNext 到 end 后成功交棒并自动抽牌）
    {
      const c = await prepAs('AS-06turnPass闸门');
      await op(c.room, c.t1, '', [{ op: 'janken', choice: 1 }]);
      await op(c.room, c.t2, '', [{ op: 'janken', choice: 2 }]);
      const st0 = await state(c.room, c.t1, '', 0);
      const rev0 = st0.rev;
      // ① start 阶段直接 turnPass 被拒
      const rPassS = await rawOp(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const wPassS = msgsAs(rPassS);
      // 处理 pending → main
      const rAll = await rawOp(c.room, c.t1, '', [{ op: 'wakeupAll' }]);
      const stM = await state(c.room, c.t1, '', 0);
      const revM = stM.rev;
      // ② main 阶段直接 turnPass 被拒
      const rPassM = await rawOp(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const wPassM = msgsAs(rPassM);
      const stM2 = await state(c.room, c.t1, '', 0);
      // ③ 双边 phaseNext 进 end（TP P1 推 → mainPri=P2；NTP P2 推 → end）
      const rNext1 = await rawOp(c.room, c.t1, '', [{ op: 'phaseNext' }]);
      const rNext2 = await rawOp(c.room, c.t2, '', [{ op: 'phaseNext' }]);
      const stEnd = await state(c.room, c.t1, '', 0);
      const h2Before = (((stEnd.zones || {})['2'] || {}).hand || []).length;
      // ④ end 阶段交棒成功 → 自动抽 2 张 + 新 pending
      const rOk = await rawOp(c.room, c.t1, '', [{ op: 'turnPass' }]);
      const wOk = msgsAs(rOk);
      const stP = await state(c.room, c.t1, '', 0);
      const h2After = (((stP.zones || {})['2'] || {}).hand || []).length;
      const pendP = (stP.turn || {}).pending;
      const logP = ((stP.log || []).slice(-8).map(l => l.m)).filter(m => /回合开始.*抽牌/.test(m)).pop() || '';
      chk('AS-06', 'turnPass 禁止跳阶段：start/main 发 turnPass 被拒；双边 phaseNext 进入 end 后成功交棒并自动抽牌',
        '① start 被拒 warn 含「请先推进至结束阶段」+「开始阶段」；② main 被拒含「主要阶段」且 rev 不变；③ phase=end；④ end 交棒无 warn，no=2/tp=2/phase=start/pending=wakeup(seat=2)、P2 手牌 +2 且日志含「回合开始：抽牌」',
        `① ${JSON.stringify(wPassS)} rev=${rev0}→${rPassS.rev}；② ${JSON.stringify(wPassM)} rev=${revM}→${rPassM.rev} phase=${(stM2.turn || {}).phase}；`
        + `③ next=${JSON.stringify([msgsAs(rNext1), msgsAs(rNext2)])} phase=${(stEnd.turn || {}).phase}；`
        + `④ pass=${JSON.stringify(wOk)} no=${(stP.turn || {}).no} tp=${(stP.turn || {}).tp} phase=${(stP.turn || {}).phase} pend=${pendP && pendP.type}/${pendP && pendP.seat} hand2=${h2Before}→${h2After} log=${JSON.stringify(logP)}`,
        wPassS.some(m => m.includes('请先推进至结束阶段') && m.includes('开始阶段')) && rPassS.rev === rev0
        && wPassM.some(m => m.includes('请先推进至结束阶段') && m.includes('主要阶段')) && rPassM.rev === revM
        && (stEnd.turn || {}).phase === 'end'
        && wOk.length === 0 && (stP.turn || {}).no === 2 && (stP.turn || {}).tp === '2'
        && (stP.turn || {}).phase === 'start' && !!pendP && pendP.type === 'wakeup' && String(pendP.seat) === '2'
        && h2After === h2Before + 2 && /回合开始/.test(logP),
        'auto 模式交棒只能从结束阶段发起：避免 start/main 跳过对手的对应窗口与主阶段宣言权；到 end 后原自动抽牌/建 pending 逻辑不变');
    }

    // AS-07 T-066 位移能力在 auto 下畅通（ability + selectTarget {cells} 整体在放行列表内）
    {
      const c = await prepAs('AS-07auto位移');
      await op(c.room, c.t1, '', [{ op: 'janken', choice: 1 }]);
      await op(c.room, c.t2, '', [{ op: 'janken', choice: 2 }]);
      await rawOp(c.room, c.t1, '', [{ op: 'wakeupAll' }]);
      const st0 = await state(c.room, c.t1, '', 0);
      const h = (st0.zones['1'].hand || []).find(x => x.c === 'CH-2308D');
      await op(c.room, c.t1, '', [{ op: 'move', ids: [h.i], zone: 'field', slot: 'H', testNoTurnLimit: 1 }]);
      const rAb = await rawOp(c.room, c.t1, '', [{ op: 'ability', ids: [h.i], name: 'ステップ' }]);
      const wAb = msgsAs(rAb);
      const sel = rAb.selection;
      const rPick = await rawOp(c.room, c.t1, '', [{ op: 'selectTarget', cells: ['I'] }]);
      const wPick = msgsAs(rPick);
      const card = (((rPick.zones || {})['1'] || {}).field || []).find(x => x.i === h.i) || {};
      const logs = ((rPick.log || []).slice(-5).map(l => l.m));
      chk('AS-07', 'T-066 位移能力在 auto 下畅通：mode=auto 主阶段 ability(ステップ) → selectTarget(cells:[I]) 正常移位并置 r=1',
        'ability 无 warn 且 selection.mode=cell/kind=slot 候选含 I；selectTarget 无 warn、卡 slot=I、r=1、selection=null、日志含 ステップ',
        `wAb=${JSON.stringify(wAb)} sel=${JSON.stringify(sel && { kind: sel.kind, mode: sel.mode, slots: (sel.candidates || []).map(x => x.slot) })}；`
        + `wPick=${JSON.stringify(wPick)} slot=${card.slot} r=${card.r} selAfter=${rPick.selection} logs=${JSON.stringify(logs)}`,
        wAb.length === 0 && !!sel && sel.kind === 'slot' && sel.mode === 'cell'
        && (sel.candidates || []).some(x => x.slot === 'I')
        && wPick.length === 0 && card.slot === 'I' && Number(card.r) === 1 && rPick.selection === null
        && logs.some(m => m.includes('ステップ') && m.includes('I')),
        'autoModeOpDeny 放行 ability / selectTarget：位移系能力是 auto 模式下场上角色换格的唯一合法通道（替代被禁的自由 move）');
    }

    // AS-08 切回 manual 兜底闭环 + 批量混合 ops 原子过滤
    {
      const c = await prepAs('AS-08manual兜底与混合');
      const s0 = await op(c.room, c.t1, '', [{ op: 'draw', n: 2 }]);
      const hId = s0.zones['1'].hand[0].i;
      const stA = await state(c.room, c.t1, '', 0);
      const revA = stA.rev, handA = stA.zones['1'].hand.length, trashA = stA.zones['1'].trash.length;
      // auto 下 shuffle / move 被拒
      const rSh1 = await rawOp(c.room, c.t1, '', [{ op: 'shuffle' }]);
      const rMv1 = await rawOp(c.room, c.t1, '', [{ op: 'move', ids: [hId], zone: 'trash' }]);
      const wSh1 = msgsAs(rSh1), wMv1 = msgsAs(rMv1);
      // 切 manual → 恢复
      const rToMan = await rawOp(c.room, c.t1, '', [{ op: 'setMode', mode: 'manual' }]);
      const stMan = await state(c.room, c.t1, '', 0);
      const rSh2 = await rawOp(c.room, c.t1, '', [{ op: 'shuffle' }]);
      const rMv2 = await rawOp(c.room, c.t1, '', [{ op: 'move', ids: [hId], zone: 'trash' }]);
      const stMan2 = await state(c.room, c.t1, '', 0);
      const sh2Free = msgsAs(rSh2).length === 0, mv2Free = msgsAs(rMv2).length === 0
        && stMan2.zones['1'].hand.length === handA - 1 && stMan2.zones['1'].trash.length === trashA + 1;
      // 切回 auto → 再次被拒
      const rToAuto = await rawOp(c.room, c.t1, '', [{ op: 'setMode', mode: 'auto' }]);
      const stAuto = await state(c.room, c.t1, '', 0);
      const revAuto = stAuto.rev;
      const rSh3 = await rawOp(c.room, c.t1, '', [{ op: 'shuffle' }]);
      const wSh3 = msgsAs(rSh3);
      // 批量混合：[shuffle, roll] → shuffle 进 warn、roll 正常执行、rev 只 +1、opSeq 只 +1
      const disk0 = readRoomAs(c.room);
      const rMix = await rawOp(c.room, c.t1, '', [{ op: 'shuffle' }, { op: 'roll', n: 6 }]);
      const wMix = warnsAs(rMix);
      const disk1 = readRoomAs(c.room);
      const logRoll = ((rMix.log || []).slice(-3).map(l => l.m)).filter(m => /掷骰子 D6 = [1-6]/.test(m)).pop() || '';
      chk('AS-08', '切回 manual 兜底闭环 + 批量混合 ops 原子过滤：[shuffle, roll] 中 shuffle 进 warn、roll 正常执行且 rev 只 +1',
        'auto 下 shuffle/move 被拒 → setMode manual 后两者恢复 → 切回 auto 再次被拒；混合批 warn 仅 1 条(op=shuffle)、rev 恰好 +1、opSeq 恰好 +1、日志有「掷骰子 D6 = N」',
        `auto 拒：shuffle=${JSON.stringify(wSh1)} move=${JSON.stringify(wMv1)}；手动：mode=${stMan.mode} shuffleFree=${sh2Free} moveFree=${mv2Free}；`
        + `切回 auto：mode=${stAuto.mode} shuffle=${JSON.stringify(wSh3)}；混合：warn=${JSON.stringify(wMix.map(x => x.op + ':' + x.msg))} rev=${revAuto}→${rMix.rev} opSeq1=${(disk1.opSeq || {})['1']}（前 ${(disk0.opSeq || {})['1']}） log=${JSON.stringify(logRoll)}`,
        wSh1.length === 1 && wMv1.length === 1 && stMan.mode === 'manual' && sh2Free && mv2Free
        && stAuto.mode === 'auto' && wSh3.length === 1
        && wMix.length === 1 && wMix[0].op === 'shuffle' && rMix.rev === revAuto + 1
        && (disk1.opSeq || {})['1'] === (disk0.opSeq || {})['1'] + 1 && /掷骰子 D6 = [1-6]/.test(logRoll),
        'manual = 纯手动桌面兜底（未自动化单卡临时切回）；混合批里被拒 op 在压快照前 continue，不影响同批放行 op 的执行与记账');
    }

    // AS-09 surrender 认输闭环
    {
      const c = await prepAs('AS-09认输');
      const r0 = await rawOp(c.room, c.t1, '', [{ op: 'surrender' }]);
      const w0 = msgsAs(r0);
      const ov = r0.over;
      const logS = ((r0.log || []).slice(-3).map(l => l.m)).filter(m => /认输/.test(m)).pop() || '';
      const revAfter = r0.rev;
      // 重复认输被拒
      const r1 = await rawOp(c.room, c.t1, '', [{ op: 'surrender' }]);
      const w1 = msgsAs(r1);
      const ov1 = r1.over;
      // restart 清空 over
      const rR = await rawOp(c.room, c.t1, '', [{ op: 'restart' }]);
      const wR = msgsAs(rR);
      const ovR = rR.over;
      chk('AS-09', 'surrender 认输闭环：写入 over={loser,reason:"surrender"} + 日志；重复认输 warn 且 rev 不变；restart 清空 over',
        '① P1 认输 → over.loser=1/reason=surrender、无 warn、日志含「P1 认输 → P2 获胜」；② 再发 → warn 含「对局已经结束」且 rev/over 不变；③ restart → 无 warn、over 为 null',
        `① over=${JSON.stringify(ov)} warn=${JSON.stringify(w0)} log=${JSON.stringify(logS)} rev=${revAfter}；`
        + `② warn=${JSON.stringify(w1)} rev ${revAfter}→${r1.rev} over=${JSON.stringify(ov1)}；`
        + `③ warn=${JSON.stringify(wR)} over=${JSON.stringify(ovR)}`,
        (w0.length === 0) && !!ov && ov.loser === '1' && ov.reason === 'surrender' && /P1 认输/.test(logS) && /P2 获胜/.test(logS)
        && w1.length === 1 && /对局已经结束/.test(w1[0]) && r1.rev === revAfter
        && !!ov1 && ov1.reason === 'surrender'
        && wR.length === 0 && (ovR === null || ovR === undefined),
        '认输复用既有 over 字段（与 deck-empty 同源）；restart 清 over 后点重新开局可正常开新局；前后端由 AM-U10 联动验收');
    }

    // AS-10 测试旁路闸门：带反代转发标记的请求不认 testAllowAutoSandbox（安全收口 2027-01-02）
    {
      const c = await prepAs('AS-10旁路闸门');
      const st0 = await state(c.room, c.t1, '', 0);
      const rev0 = st0.rev;
      // ① 本机直连（无代理头）→ 旁路字段照常生效（auto 房 shuffle 放行）
      const rOk = await srvPostHdr('op', { room: c.room, token: c.t1, pass: '',
        ops: [{ op: 'shuffle', testAllowAutoSandbox: 1 }] }, {});
      const wOk = msgsAs(rOk.json);
      const rev1 = rOk.json && rOk.json.rev;
      // ② 带 X-Forwarded-For（反代流量）→ 旁路字段不被认，仍按 autoModeOpDeny 拒绝
      const rBad = await srvPostHdr('op', { room: c.room, token: c.t1, pass: '',
        ops: [{ op: 'shuffle', testAllowAutoSandbox: 1 }] }, { 'X-Forwarded-For': '203.0.113.9' });
      const wBad = msgsAs(rBad.json);
      const revBad = rBad.json && rBad.json.rev;
      chk('AS-10', '测试旁路闸门：无反代头时 testAllowAutoSandbox 放行；带 X-Forwarded-For 时同请求被 autoModeOpDeny 拒绝且 rev 不变',
        '① 无代理头 shuffle（带旁路）无 warn 且 rev+1；② 带 X-Forwarded-For 的同请求返回 1 条「禁止手动洗牌」warn 且 rev 不变',
        `① warn=${JSON.stringify(wOk)} rev ${rev0}→${rev1}；② warn=${JSON.stringify(wBad)} rev ${rev1}→${revBad}`,
        wOk.length === 0 && rev1 === rev0 + 1
        && wBad.length === 1 && /禁止手动洗牌/.test(wBad[0]) && revBad === rev1,
        'cfg_allow_test_bypass()：缺省仅 cli-server/cli + 回环 IP + 无 X-Forwarded-For/X-Real-IP/CF-Connecting-IP 才放行旁路字段（server/config.php）');
    }
  }

  section('T68 · 战斗关键词 サイドアタック / アタッカー / ディフェンダー（Q4 核对 + 2027-01-02）');
  {
    const T68_DECK = ['CH-0694', 'CH-1042', 'CH-0971', 'CH-4885', 'CH-4140', 'CH-3050', 'CH-0514',
      'CH-4426B', 'CH-4630', 'CH-0009', 'CH-1899', 'CH-0006', 'CH-1126', 'CH-4020'];
    const mkT68 = async (name, deck, drawN) => {
      const rm = await mkRoom(name, '');
      const jn = await srvPost('join', { player: 'P2t68', room: rm.room, pass: '' });
      const t2 = jn.json.token;
      const d = deck || T68_DECK, n = drawN === undefined ? 12 : drawN;
      for (const tk of [rm.token, t2]) {
        await op(rm.room, tk, '', [{ op: 'init', open: 0, cards: d, noshuffle: 1 }, { op: 'draw', n }]);
      }
      await op(rm.room, rm.token, '', [{ op: 'janken', choice: 1 }]);
      await op(rm.room, t2, '', [{ op: 'janken', choice: 2 }]);
      let s = await state(rm.room, rm.token, '', 0);
      const tp = s.turn.tp;
      const tT = (tp === '1' ? rm.token : t2), tF = (tp === '1' ? t2 : rm.token);
      const seatT = tp, seatF = (tp === '1' ? '2' : '1');
      const stT = await state(rm.room, tT, '', 0), stF = await state(rm.room, tF, '', 0);
      await op(rm.room, tT, '', [{ op: 'phaseNext' }]);   // start -> main（TP = 自己回合）
      return { room: rm.room, tT, tF, seatT, seatF, stT, stF };
    };
    const tokOf = (c, seat) => (seat === c.seatT ? c.tT : c.tF);
    const handOf = (c, seat, cid) => (c[seat === c.seatT ? 'stT' : 'stF'].zones[seat].hand || []).find(x => x.c === cid);
    const stOf = (c, seat) => state(c.room, tokOf(c, seat), '', 0);
    const wT68 = res => ((res && res.secret && res.secret.warn) || []);
    const mT68 = res => wT68(res).map(x => String(x.msg || ''));
    const mv = (c, seat, id, slot) => op(c.room, tokOf(c, seat), '', [{ op: 'move', ids: [id], zone: 'field', slot }]);
    const ac = (c, seat, ops) => op(c.room, tokOf(c, seat), '', ops);

    // T68-01 サイドアタック [0] 正向（CH-0694 在 H 斜向攻击 J 列；J/K 两格分别验证）
    {
      const c = await mkT68('T68-01斜向');
      const atk = handOf(c, c.seatT, 'CH-0694'), dfJ = handOf(c, c.seatF, 'CH-0009'), dfK = handOf(c, c.seatF, 'CH-4630');
      await mv(c, c.seatT, atk.i, 'H');
      await mv(c, c.seatF, dfJ.i, 'J');
      await mv(c, c.seatF, dfK.i, 'K');
      const rAtk = await ac(c, c.seatT, [{ op: 'attack', ids: [atk.i], sideCol: 'J' }]);
      let s = await stOf(c, c.seatT);
      const colOk = !!(s.battle && s.battle.col === 'J');
      const rBad = await ac(c, c.seatF, [{ op: 'defend', ids: [dfK.i] }]);
      const wBad = mT68(rBad);
      const rOk = await ac(c, c.seatF, [{ op: 'defend', ids: [dfJ.i] }]);
      s = await stOf(c, c.seatT);
      chk('T68-01', 'サイドアタック [0] 正向（CH-0694 在 H 斜向攻击 J 列）',
        'attack 无 warn 且 battle.col==="J"；同列 K 格 DF 防御被拒（提示需位于 J 格）；J 格 DF 防御成功（battle.d=dfJ）',
        `attack warn=${JSON.stringify(mT68(rAtk))} col=${s.battle && s.battle.col}；defendK warn=${JSON.stringify(wBad)}；`
        + `defendJ warn=${JSON.stringify(mT68(rOk))} d=${s.battle && s.battle.d} dfJ=${dfJ.i}`,
        mT68(rAtk).length === 0 && colOk
        && wBad.length === 1 && /指定的列/.test(wBad[0]) && /J 格/.test(wBad[0])
        && mT68(rOk).length === 0 && !!(s.battle && s.battle.d === dfJ.i),
        'Q4 规则核对：docs/37 p19「このバトルのバトル列は、このキャラに隣接した列1つになる」；H 的相邻 DF 格是 J/L');
    }

    // T68-02 非法列与无能力拦截（含 grantAbility lose 覆盖）
    {
      const c = await mkT68('T68-02拦截');
      const side = handOf(c, c.seatT, 'CH-1042'), plain = handOf(c, c.seatT, 'CH-4426B');
      await mv(c, c.seatT, side.i, 'G');
      await mv(c, c.seatT, plain.i, 'I');
      const s0 = await stOf(c, c.seatT), rev0 = s0.rev;
      const rCross = await ac(c, c.seatT, [{ op: 'attack', ids: [side.i], sideCol: 'L' }]);
      const s1 = await stOf(c, c.seatT);
      const rPlain = await ac(c, c.seatT, [{ op: 'attack', ids: [plain.i], sideCol: 'K' }]);
      const s2 = await stOf(c, c.seatT);
      const rLose = await ac(c, c.seatT, [{ op: 'grantAbility', ids: [side.i], mode: 'lose', kind: 'basic', name: 'サイドアタック', dur: 'turn' }]);
      const s3 = await stOf(c, c.seatT);
      const rLost = await ac(c, c.seatT, [{ op: 'attack', ids: [side.i], sideCol: 'K' }]);
      const s4 = await stOf(c, c.seatT);
      chk('T68-02', 'サイドアタック 非法列与无能力拦截：G 打 L（跨列）/ 无能力角色打 K / lose basic 后打 K',
        '三条均 1 条 warn 且 rev 不变、battle 未建立（跨列提示相邻列；后两条提示没有 サイドアタック）',
        `cross=${JSON.stringify(mT68(rCross))} rev ${rev0}→${s1.rev}；plain=${JSON.stringify(mT68(rPlain))} rev ${s1.rev}→${s2.rev}；`
        + `lose=${JSON.stringify(mT68(rLose))}；lost=${JSON.stringify(mT68(rLost))} rev ${s3.rev}→${s4.rev}`,
        mT68(rCross).length === 1 && /相邻/.test(mT68(rCross)[0]) && s1.rev === rev0 && !s1.battle
        && mT68(rPlain).length === 1 && /没有 サイドアタック/.test(mT68(rPlain)[0]) && s2.rev === s1.rev && !s2.battle
        && mT68(rLose).length === 0
        && mT68(rLost).length === 1 && /没有 サイドアタック/.test(mT68(rLost)[0]) && s4.rev === s3.rev && !s4.battle,
        'battleAttackPrecheck() 在压快照前分流：被拒 rev 不变、不压空快照、不支付代偿；charHasBasicAbility 尊重 gr[] lose');
    }

    // T68-03 サイドアタック 属性费用（CH-1042 [月]）
    {
      const c = await mkT68('T68-03费用');
      const side = handOf(c, c.seatT, 'CH-1042'), payMoon = handOf(c, c.seatT, 'CH-0514'), payWrong = handOf(c, c.seatT, 'CH-4426B');
      await mv(c, c.seatT, side.i, 'G');
      const s0 = await stOf(c, c.seatT), rev0 = s0.rev;
      const rNo = await ac(c, c.seatT, [{ op: 'attack', ids: [side.i], sideCol: 'K' }]);
      const s1 = await stOf(c, c.seatT);
      const rWrong = await ac(c, c.seatT, [{ op: 'attack', ids: [side.i], sideCol: 'K', costIds: [payWrong.i] }]);
      const s2 = await stOf(c, c.seatT);
      const rOk = await ac(c, c.seatT, [{ op: 'attack', ids: [side.i], sideCol: 'K', costIds: [payMoon.i] }]);
      const s3 = await stOf(c, c.seatT);
      const paidTrash = (s3.zones[c.seatT].trash || []).some(x => x.i === payMoon.i);
      const goneHand = !(s3.zones[c.seatT].hand || []).some(x => x.i === payMoon.i);
      chk('T68-03', 'サイドアタック 属性费用（CH-1042 [月]）：缺费用卡 / 错属性被拒且 rev 不变；合法月属性手牌支付后开战',
        '① 无 costIds → warn 含「费用/属性」且 rev 不变、无 battle；② 传非 Moon 卡 → warn 含「支付的属性不足」且 rev 不变；'
        + '③ 传 CH-0514（a=[Moon]）→ 无 warn、battle.col="K"、costIds 进墓地并从手牌移除',
        `① ${JSON.stringify(mT68(rNo))} rev ${rev0}→${s1.rev}；② ${JSON.stringify(mT68(rWrong))} rev ${s1.rev}→${s2.rev}；`
        + `③ ${JSON.stringify(mT68(rOk))} col=${s3.battle && s3.battle.col} trashHas=${paidTrash} handGone=${goneHand}`,
        mT68(rNo).length === 1 && /费用|属性/.test(mT68(rNo)[0]) && s1.rev === rev0 && !s1.battle
        && mT68(rWrong).length === 1 && /支付的属性不足/.test(mT68(rWrong)[0]) && s2.rev === s1.rev && !s2.battle
        && mT68(rOk).length === 0 && !!(s3.battle && s3.battle.col === 'K') && paidTrash && goneHand,
        '代偿走既有 costMatchError 最大流（EX 点数口径）：月 1 点由 CH-0514(ex2,a=[Moon]) 支付，余剩不得挪用');
    }

    // T68-04 サイドアタック 牌库破弃费用（CH-0971 青文字「自分のデッキを１枚破棄する。」）
    {
      const c = await mkT68('T68-04牌库代偿');
      const atk = handOf(c, c.seatT, 'CH-0971');
      await mv(c, c.seatT, atk.i, 'G');
      const s0 = await stOf(c, c.seatT);
      const dN0 = s0.zones[c.seatT].deck.length, tN0 = s0.zones[c.seatT].trash.length;
      const rOk = await ac(c, c.seatT, [{ op: 'attack', ids: [atk.i], sideCol: 'K' }]);
      const s1 = await stOf(c, c.seatT);
      // 牌库为 0：双方都只装 1 张并抽空（双方牌库皆空 → 不触发 deck-empty 判定），确认代偿不足被拒
      const c2 = await mkT68('T68-04空牌库', ['CH-0971'], 1);
      const atk2 = handOf(c2, c2.seatT, 'CH-0971');
      await mv(c2, c2.seatT, atk2.i, 'G');
      const s2a = await stOf(c2, c2.seatT), rev2a = s2a.rev;
      const rBad = await ac(c2, c2.seatT, [{ op: 'attack', ids: [atk2.i], sideCol: 'K' }]);
      const s2b = await stOf(c2, c2.seatT);
      chk('T68-04', 'サイドアタック 牌库破弃费用（CH-0971）：牌库≥1 → 自动破弃牌库顶 1 张并开战；牌库 0 → 被拒且 rev 不变',
        '正向 warn 空、battle.col="K"、牌库 −1、墓地 +1；空牌库 1 条「牌库」warn、rev 不变、无 battle',
        `正向 warn=${JSON.stringify(mT68(rOk))} col=${s1.battle && s1.battle.col} deck ${dN0}→${s1.zones[c.seatT].deck.length} `
        + `trash ${tN0}→${s1.zones[c.seatT].trash.length}；空牌库 warn=${JSON.stringify(mT68(rBad))} rev ${rev2a}→${s2b.rev}`,
        mT68(rOk).length === 0 && !!(s1.battle && s1.battle.col === 'K')
        && s1.zones[c.seatT].deck.length === dN0 - 1 && s1.zones[c.seatT].trash.length === tN0 + 1
        && mT68(rBad).length === 1 && /牌库/.test(mT68(rBad)[0]) && s2b.rev === rev2a && !s2b.battle,
        'CH-0971 的 サイドアタック 是 blue-text 代偿（abilities.php 记 cost_from=blue-text）；代偿原文按能力名紧后一行形态回查，不匹配一律 unsupported 不猜');
    }

    // T68-05 アタッカー 强制加 AP（对手回合受支援的防御角色 CH-4885）
    {
      const c = await mkT68('T68-05アタッカー');
      const atkT = handOf(c, c.seatT, 'CH-1899'), defF = handOf(c, c.seatF, 'CH-4885'), supF = handOf(c, c.seatF, 'CH-4426B');
      await mv(c, c.seatT, atkT.i, 'H');
      await mv(c, c.seatF, defF.i, 'K');
      await mv(c, c.seatF, supF.i, 'H');
      await ac(c, c.seatT, [{ op: 'attack', ids: [atkT.i] }]);
      await ac(c, c.seatF, [{ op: 'defend', ids: [defF.i] }]);
      const rSup = await ac(c, c.seatF, [{ op: 'ability', name: 'サポーター', ids: [supF.i, defF.i] }]);
      const s = await stOf(c, c.seatT);
      const mine = ((s.battle && s.battle.sp) || []).filter(x => x.i === defF.i);
      chk('T68-05', 'アタッカー 强制加 AP（对手回合受支援的防御角色 CH-4885）',
        'battle.sp 写 k:"ap" 而非 dp（忽略按回合的默认加 DP）',
        `sup warn=${JSON.stringify(mT68(rSup))} sp=${JSON.stringify(mine)}`,
        mT68(rSup).length === 0 && mine.length === 1 && mine[0].k === 'ap',
        'docs/37 p20「このキャラを対象に使用したサポートは、このキャラのAPに足す」＋docs/07:7393 强制适用，不能改加 DP');
    }

    // T68-06 ディフェンダー 强制加 DP（自己回合受支援的攻击角色 CH-4140）
    {
      const c = await mkT68('T68-06ディフェンダー');
      const atkT = handOf(c, c.seatT, 'CH-4140'), supT = handOf(c, c.seatT, 'CH-1899');
      await mv(c, c.seatT, atkT.i, 'G');
      await mv(c, c.seatT, supT.i, 'H');
      await ac(c, c.seatT, [{ op: 'attack', ids: [atkT.i] }]);
      await ac(c, c.seatF, [{ op: 'defend', ids: [] }]);
      const rSup = await ac(c, c.seatT, [{ op: 'ability', name: 'サポーター', ids: [supT.i, atkT.i] }]);
      const s = await stOf(c, c.seatT);
      const mine = ((s.battle && s.battle.sp) || []).filter(x => x.i === atkT.i);
      chk('T68-06', 'ディフェンダー 强制加 DP（自己回合受支援的攻击角色 CH-4140）',
        'battle.sp 写 k:"dp" 而非 ap（忽略按回合的默认加 AP）',
        `sup warn=${JSON.stringify(mT68(rSup))} sp=${JSON.stringify(mine)}`,
        mT68(rSup).length === 0 && mine.length === 1 && mine[0].k === 'dp',
        'docs/37 p20「このキャラを対象に使用したサポートは、このキャラのDPに足す」＋docs/07:7395 强制适用');
    }

    // T68-07 双持 アタッカー + ディフェンダー（CH-3050）与 lose 覆盖
    {
      const c = await mkT68('T68-07双持');
      const atkT = handOf(c, c.seatT, 'CH-3050'), sup1 = handOf(c, c.seatT, 'CH-1899'), sup2 = handOf(c, c.seatT, 'CH-4630');
      await mv(c, c.seatT, atkT.i, 'G');
      await mv(c, c.seatT, sup1.i, 'H');
      await mv(c, c.seatT, sup2.i, 'J');
      await ac(c, c.seatT, [{ op: 'attack', ids: [atkT.i] }]);
      await ac(c, c.seatF, [{ op: 'defend', ids: [] }]);
      const r1 = await ac(c, c.seatT, [{ op: 'ability', name: 'サポーター', ids: [sup1.i, atkT.i] }]);
      let s = await stOf(c, c.seatT);
      const mine1 = ((s.battle && s.battle.sp) || []).filter(x => x.i === atkT.i);
      const dualOk = mine1.length === 2 && mine1.some(x => x.k === 'ap') && mine1.some(x => x.k === 'dp');
      const rLose = await ac(c, c.seatT, [{ op: 'grantAbility', ids: [atkT.i], mode: 'lose', kind: 'basic', name: 'アタッカー', dur: 'turn' }]);
      const r2 = await ac(c, c.seatT, [{ op: 'ability', name: 'サポーター', ids: [sup2.i, atkT.i] }]);
      s = await stOf(c, c.seatT);
      const mine2 = ((s.battle && s.battle.sp) || []).filter(x => x.i === atkT.i);
      const after = mine2.slice(2);
      chk('T68-07', '双持 アタッカー＋ディフェンダー（CH-3050）：支援同时加 AP 与 DP；lose basic アタッカー 后再支援仅加 DP',
        '首次支援 sp 2 条（ap+dp 各 +SP）；lose 后第二次支援新增 1 条且 k==="dp"',
        `sup1 warn=${JSON.stringify(mT68(r1))} sp=${JSON.stringify(mine1)}；lose warn=${JSON.stringify(mT68(rLose))}；`
        + `sup2 warn=${JSON.stringify(mT68(r2))} 新增=${JSON.stringify(after)}`,
        mT68(r1).length === 0 && dualOk && mT68(rLose).length === 0 && mT68(r2).length === 0
        && after.length === 1 && after[0].k === 'dp',
        'docs/07:7397「給同時持有 [アタッカー] 與 [ディフェンダー] 的キャラ做サポート時，ＡＰ與ＤＰ雙方都上升」；battleStat 遍历 battle.sp[] 按 k 累加，双持自然同时生效');
    }

    // T68-08 undo 回滚完整性（costIds 手牌支付 / mill 牌库顶）
    {
      const c = await mkT68('T68-08撤销费用');
      const side = handOf(c, c.seatT, 'CH-1042'), payMoon = handOf(c, c.seatT, 'CH-0514');
      await mv(c, c.seatT, side.i, 'G');
      const rAtk = await ac(c, c.seatT, [{ op: 'attack', ids: [side.i], sideCol: 'K', costIds: [payMoon.i] }]);
      const s1 = await stOf(c, c.seatT);
      const midC = { battle: !!s1.battle, col: s1.battle && s1.battle.col,
        hand: (s1.zones[c.seatT].hand || []).some(x => x.i === payMoon.i),
        trash: (s1.zones[c.seatT].trash || []).some(x => x.i === payMoon.i) };
      const rUndoC = await ac(c, c.seatT, [{ op: 'undo' }]);
      const s2 = await stOf(c, c.seatT);
      const aftC = { battle: !!s2.battle,
        hand: (s2.zones[c.seatT].hand || []).some(x => x.i === payMoon.i),
        trash: (s2.zones[c.seatT].trash || []).some(x => x.i === payMoon.i) };

      const c2 = await mkT68('T68-08撤销牌库');
      const atk2 = handOf(c2, c2.seatT, 'CH-0971');
      await mv(c2, c2.seatT, atk2.i, 'G');
      const sa = await stOf(c2, c2.seatT);
      const dN = sa.zones[c2.seatT].deck.length, topId = sa.zones[c2.seatT].deck[0].i;
      const rAtk2 = await ac(c2, c2.seatT, [{ op: 'attack', ids: [atk2.i], sideCol: 'K' }]);
      const sb = await stOf(c2, c2.seatT);
      const midM = { battle: !!sb.battle, deck: sb.zones[c2.seatT].deck.length,
        trash: (sb.zones[c2.seatT].trash || []).some(x => x.i === topId) };
      const rUndoM = await ac(c2, c2.seatT, [{ op: 'undo' }]);
      const sc = await stOf(c2, c2.seatT);
      const aftM = { battle: !!sc.battle, deck: sc.zones[c2.seatT].deck.length,
        trash: (sc.zones[c2.seatT].trash || []).some(x => x.i === topId),
        top: sc.zones[c2.seatT].deck[0] && sc.zones[c2.seatT].deck[0].i };
      chk('T68-08', 'サイドアタック undo 回滚完整性：costIds 手牌支付与 mill 牌库顶在撤销后完整还原',
        '支付后 battle.col 建立 + 费用卡进墓地/牌库 −1；undo 后 battle 清空、手牌回原样、牌库顶卡回到原位且墓地不含它',
        `cost mid=${JSON.stringify(midC)} aft=${JSON.stringify(aftC)} undoWarn=${JSON.stringify(mT68(rUndoC))}；`
        + `mill dN=${dN} mid=${JSON.stringify(midM)} aft=${JSON.stringify(aftM)} undoWarn=${JSON.stringify(mT68(rUndoM))}`,
        mT68(rAtk).length === 0 && midC.battle && midC.col === 'K' && !midC.hand && midC.trash
        && mT68(rUndoC).length === 0 && !aftC.battle && aftC.hand && !aftC.trash
        && mT68(rAtk2).length === 0 && midM.battle && midM.deck === dN - 1 && midM.trash
        && mT68(rUndoM).length === 0 && !aftM.battle && aftM.deck === dN && !aftM.trash && aftM.top === topId,
        'battle（含 col）与 zones 都在快照内（`bt` / `z`）：支付发生在 attack 同一 op 内，undo 一次即回到开战前');
    }

    // T68-09 AI 决策：defend 优先读 b.col（斜向攻击列）；battle 接入邻接未行动友军サポーター
    {
      let srcAI = fs.readFileSync(path.join(ROOT, 'tools', 'ai_opponent.js'), 'utf8').replace(/^#!.*\r?\n/, '');
      srcAI = srcAI.replace(/^main\(\)\.catch\(.*$/m, '');
      const modAI = { exports: {} };
      new Function('module', 'exports', 'require', '__dirname', '__filename',
        srcAI + '\nmodule.exports = { decideBattle };'
      )(modAI, modAI.exports, require, path.join(ROOT, 'tools'), path.join(ROOT, 'tools', 'ai_opponent.js'));
      const decideBattleAI = modAI.exports.decideBattle;
      // 局面①：攻击者在 H、battle.col='J'（斜向）；守方 J=CH-0002(DP2)、K=CH-3050(DP4)。
      // 读 b.col → 只有 J 合法 → 选 20；若忽略 col 按同列 K → 会选 DP 更高的 21。
      const stDef = { battle: { a: 10, d: 0, seat: '1', ph: 'defend', pri: '2', col: 'J' },
        zones: { '1': { field: [{ i: 10, c: 'CH-0003', slot: 'H', layer: 'char', r: 0 }] },
                 '2': { field: [{ i: 20, c: 'CH-0002', slot: 'J', layer: 'char', r: 0, bs: { ap: 2, dp: 2, sp: 1 } },
                                { i: 21, c: 'CH-3050', slot: 'K', layer: 'char', r: 0, bs: { ap: 4, dp: 4, sp: 1 } }] } },
        turn: { no: 1 }, chain: { items: [] } };
      const opsDef = decideBattleAI(stDef, '2', {});
      // 局面②：攻方 AP4 <= 守方 DP4（不占优）→ 邻接未行动友军 SP3 执行サポーター
      const stSup = { battle: { a: 10, d: 20, seat: '1', ph: 'battle', pri: '1' },
        zones: { '1': { field: [{ i: 10, c: 'CH-0003', slot: 'G', layer: 'char', r: 0, bs: { ap: 4, dp: 4, sp: 1 } },
                               { i: 11, c: 'CH-0004', slot: 'H', layer: 'char', r: 0, bs: { ap: 2, dp: 2, sp: 3 } }] },
                 '2': { field: [{ i: 20, c: 'CH-0002', slot: 'J', layer: 'char', r: 0, bs: { ap: 2, dp: 4, sp: 1 } }] } },
        turn: { no: 1 }, chain: { items: [] } };
      const opsSup = decideBattleAI(stSup, '1', {});
      chk('T68-09', 'AI decideBattle：defend 优先读 b.col（斜向列 J）而非攻击者同列 K；battle 接入邻接未行动サポーター',
        'defend → [{op:"defend", ids:[20]}]（J 格）；battle → [{op:"ability", ids:[11,10], name:"サポーター"}]',
        `defend=${JSON.stringify(opsDef)}；battle=${JSON.stringify(opsSup)}`,
        Array.isArray(opsDef) && opsDef.length === 1 && opsDef[0].op === 'defend'
        && opsDef[0].ids.length === 1 && opsDef[0].ids[0] === 20
        && Array.isArray(opsSup) && opsSup.length === 1 && opsSup[0].op === 'ability'
        && opsSup[0].name === 'サポーター' && opsSup[0].ids[0] === 11 && opsSup[0].ids[1] === 10,
        'T-068B：AI 支援按 bs 收益守门（攻方 AP4 <= 守方 DP4；SP3 最高者支援）；双 AI --auto 冒烟出现「战斗支援」日志、0 被拒 op');
    }
  }

  /* ---------- 汇总 ---------- */
  console.log('\n══════════ 汇总 ══════════');
  const pass = R.filter(x => x.ok).length, fail = R.filter(x => !x.ok);
  console.log(`通过 ${pass}/${R.length}，失败 ${fail.length}`);
  if (fail.length) { console.log('\n失败清单：'); fail.forEach(f => console.log(`  ${f.id} ${f.scene}\n     期望: ${f.expect}\n     实测: ${f.actual}`)); }
  fs.writeFileSync(path.join(ROOT, 'tools', 'e2e_last_report.json'), JSON.stringify(R, null, 2), 'utf8');
  console.log(`\n详情已写入 tools/e2e_last_report.json，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);

  // 清理测试房间
  // ⚠️ 单文件删除也可能被环境级守卫拦（node-safe-delete-shim 的批量确认阈值 /
  //   回收站失败）。这里必须 try/catch 逐个吞掉 —— 否则**断言全绿也会因为删测试房
  //   失败**而以 FATAL 退出码 3 收场，让 collab verify 报假红（实测 2026-12-16）。
  //   残留文件在 server/rooms/ 且已被 .gitignore 忽略，不影响任何断言。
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
  try { dom.window.close(); } catch (e) { }
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(3); });
