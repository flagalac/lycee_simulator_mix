// Lycee Simulator Mix — auth.js（docs/14 Phase 1，classic script / IIFE）
// 职责：轻量账号（注册 / 登录 / 登出）+ 全局登录态缓存 + 统一 api() 封装，对外只暴露 window.LyceeAuth。
// 为什么独立成文件而不进 app.js：账号是「页头一行状态 + 一个弹窗」的旁支，app.js 的对局状态机已经够重，
// 拆成 IIFE 后两边零耦合；唯一的共用件是 toast，所以统一借 LyceeApp.toast，不另造第二套提示。
// 铁律：登录 token 与房间 seat token 是两套凭证（docs/14 §5）。本文件只碰 lycee_mix_user，
// 绝不读写 lycee_mix_session —— 否则「登出」会顺手把正在进行的对局座位一起清掉。
(function () {
  'use strict';

  const API = '../server/api.php';
  const USER_KEY = 'lycee_mix_user';   // 全局登录态；与房间会话 lycee_mix_session 完全无关
  const $ = s => document.querySelector(s);

  // ── 私有状态 ────────────────────────────────────────────────
  let cur = null;        // {token, uid, username, nick} | null —— 内存真身
  let subs = [];         // onChange 订阅者
  let mode = 'login';    // 'login' | 'register'
  let busy = false;      // 提交中（防连点：后端会拦重名，但别让前端白送一次 409）
  let isOpen = false;
  let pending = null;    // {promise, resolve} —— require() 的共享 Promise
  let bound = false;

  /* ══════════ 持久化 ══════════ */
  // 任何 localStorage 访问都要 try：隐私模式/禁用存储会直接抛，不能因此把整条账号线打挂
  function readStore() {
    let raw = null;
    try { raw = localStorage.getItem(USER_KEY); } catch (e) { return null; }
    if (!raw) return null;
    try {
      const o = JSON.parse(raw);
      if (!o || typeof o.token !== 'string' || !o.token) return null;
      return {
        token: o.token,
        uid: String(o.uid || ''),
        username: String(o.username || ''),
        nick: String(o.nick || o.username || ''),
      };
    } catch (e) {
      return null;   // 脏数据当「没登录」处理，别让一条坏 JSON 把页面卡死
    }
  }
  function writeStore(u) {
    try { localStorage.setItem(USER_KEY, JSON.stringify(u)); } catch (e) { /* 存不进就只留内存态 */ }
  }
  function clearStore() {
    try { localStorage.removeItem(USER_KEY); } catch (e) { /* 同上 */ }
  }

  /* ══════════ 提示 ══════════ */
  function toast(m) {
    const A = window.LyceeApp;
    if (A && typeof A.toast === 'function') { A.toast(m); return; }
    // app.js 是 module（defer），正常点击时早已就绪；这里只做保底，不再造第二套浮层
    console.log('[LyceeAuth]', m);
  }
  // 服务端返回的 err 是「字符串」也可能是「任意字符串」，一律 textContent 落位，绝不拼 innerHTML
  function msg(text) {
    const el = $('#authMsg');
    if (el) el.textContent = text || '';
  }

  /* ══════════ 状态对外 / 广播 ══════════ */
  function user() {
    // 返回副本：调用方（decklib 等）改不到内部真身
    return cur ? { uid: cur.uid, username: cur.username, nick: cur.nick } : null;
  }
  function token() { return cur && cur.token ? cur.token : ''; }
  function isLoggedIn() { return !!(cur && cur.token); }

  function emit() {
    const snap = user();
    for (const fn of subs.slice()) {
      try { fn(snap); } catch (e) { console.error('[LyceeAuth] onChange 回调异常', e); }
    }
  }

  // 所有状态变化的唯一出口：写内存 → 落盘 → 刷 UI → 通知订阅者
  function setUser(u) {
    const ok = u && u.token;
    cur = ok
      ? {
          token: String(u.token),
          uid: String(u.uid || ''),
          username: String(u.username || ''),
          nick: String(u.nick || u.username || ''),
        }
      : null;
    if (cur) writeStore(cur); else clearStore();
    render();
    emit();
  }

  function render() {
    const st = $('#authState');
    if (st) {
      st.textContent = cur
        ? '☁ ' + (cur.nick || cur.username) + '（@' + cur.username + '）'
        : '未登录 · 卡组存本机';
    }
    const lb = $('#btnAuthLogin'), lo = $('#btnAuthLogout');
    if (lb) lb.hidden = isLoggedIn();     // 已登录时「登录/注册」按钮让位给「登出」
    if (lo) lo.hidden = !isLoggedIn();

    // 门户门控：同步 body.dataset.auth 并广播给路由层（app.js 负责受保护视图拦截与回跳）
    const logged = isLoggedIn();
    document.body.dataset.auth = logged ? 'in' : 'out';
    window.dispatchEvent(new CustomEvent('lycee:auth-change', {
      detail: { isLoggedIn: logged, user: logged ? user() : null }
    }));
  }

  /* ══════════ 网络 ══════════ */
  function qsOf(query) {
    const qs = new URLSearchParams();
    if (query && typeof query === 'object') {
      for (const k of Object.keys(query)) {
        const v = query[k];
        if (v == null) continue;          // 别把 "id=undefined" 拼进 URL
        qs.set(k, String(v));
      }
    }
    const s = qs.toString();
    return s ? '&' + s : '';
  }

  /**
   * 统一接口封装。act / op 都走 query（docs/14 §10.1），其余参数走 POST body。
   * token 只从 body 注入：服务端明确不读 query 里的 token（URL 会进访问日志 / 历史 / Referer）。
   */
  async function api(act, op, body, query) {
    const url = API + '?act=' + encodeURIComponent(String(act)) + '&op=' + encodeURIComponent(String(op)) + qsOf(query);
    const payload = Object.assign({}, body && typeof body === 'object' ? body : {});
    if (cur && cur.token && payload.token === undefined) payload.token = cur.token;

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      throw new Error('网络错误，请重试');
    }
    let j = null;
    try { j = await res.json(); } catch (e) { throw new Error('网络错误，请重试'); }

    // 判「有没有 err」而不是 ok：act=op / act=state 这类成功响应是裸 state，根本没有 ok 字段（项目铁律）
    if (j && j.err) throw new Error(String(j.err));
    return j || {};
  }

  /* ══════════ 弹窗 ══════════ */
  function setMode(next) {
    mode = next === 'register' ? 'register' : 'login';
    for (const t of document.querySelectorAll('.auth-tab[data-mode]')) {
      const on = t.dataset.mode === mode;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.classList.toggle('active', on);
    }
    const nickRow = $('#authNickRow');
    if (nickRow) nickRow.hidden = mode !== 'register';
    const btn = $('#btnAuthSubmit');
    if (btn) btn.textContent = mode === 'register' ? '注册' : '登录';
    // 注册时让浏览器别把旧密码自动填进来（否则用户以为改了密码）
    const pass = $('#authPass');
    if (pass) pass.setAttribute('autocomplete', mode === 'register' ? 'new-password' : 'current-password');
    msg('');
  }

  function open() {
    const ov = $('#authOverlay');
    if (!ov) return;
    isOpen = true;
    ov.hidden = false;
    setMode('login');            // 每次打开都回到「登录」：关窗时停在注册页再打开会很怪
    const pass = $('#authPass');
    if (pass) pass.value = '';   // 密码不留在 DOM 里
    const u = $('#authUser');
    if (u && !u.value) setTimeout(() => { try { u.focus(); } catch (e) {} }, 0);
    else if (pass) setTimeout(() => { try { pass.focus(); } catch (e) {} }, 0);
  }

  // ok=true 表示「这次弹窗是被登录成功收掉的」，用它兑现 require() 的 Promise
  function close(ok) {
    const ov = $('#authOverlay');
    if (ov) ov.hidden = true;
    isOpen = false;
    const p = pending;
    pending = null;
    if (p) p.resolve(!!ok);
  }

  /** 未登录则弹窗并等结果。并发调用共用一个 Promise，避免开出一堆永远不 resolve 的悬空 Promise。 */
  function require() {
    if (isLoggedIn()) return Promise.resolve(true);
    // pending 非空 ⟺ 弹窗正开着（close() 一定会 resolve 并清空），所以这里只复用、不重复 open()
    // ——重复 open() 会把用户正在输入的密码清掉，并发点击就变成了「输一半被重置」
    if (pending) return pending.promise;
    let resolveOut;
    const promise = new Promise(res => { resolveOut = res; });
    pending = { promise, resolve: resolveOut };
    open();
    return promise;
  }

  /* ══════════ 提交 ══════════ */
  async function submit() {
    if (busy) return;
    const uEl = $('#authUser'), pEl = $('#authPass'), nEl = $('#authNick'), btn = $('#btnAuthSubmit');
    const username = uEl ? uEl.value.trim() : '';
    const password = pEl ? pEl.value : '';
    const nick = nEl ? nEl.value.trim() : '';
    // 前端只拦「明显缺项」，格式/长度/重名一律交给服务端 —— 两套规则并存迟早会漂移
    if (!username || !password) { msg('请填写用户名和密码'); return; }

    const useMode = mode;
    busy = true;
    if (btn) btn.disabled = true;
    msg('');
    try {
      const j = useMode === 'register'
        ? await api('user', 'register', { username: username, password: password, nick: nick })
        : await api('user', 'login', { username: username, password: password });
      if (!j || !j.token) throw new Error('登录响应异常，请重试');
      setUser({ token: j.token, uid: j.uid, username: j.username, nick: j.nick });
      if (pEl) pEl.value = '';
      const who = (cur && (cur.nick || cur.username)) || username;
      toast(useMode === 'register' ? '注册成功，已登录：' + who : '已登录：' + who);
      close(true);
    } catch (e) {
      msg(e && e.message ? e.message : '操作失败，请重试');
    } finally {
      busy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function logout() {
    const t = token();
    setUser(null);   // 先清本地：登出是「本机不再持有凭证」，不能因为断网就登不出去
    if (t) {
      try { await api('user', 'logout', { token: t }); } catch (e) { /* session 会自然过期，本地已清，不打扰用户 */ }
    }
    toast('已登出');
  }

  /* ══════════ 启动自检 ══════════ */
  // 本地有 token ≠ 服务器还认（换设备、清库、30 天过期、账号被删）。
  // 失败时静默清掉：用户可能只是换了设备，弹「登录已过期」纯属制造困惑。
  async function silentCheck() {
    const startTok = token();
    if (!startTok) return;
    try {
      const j = await api('user', 'me', { token: startTok });
      if (token() !== startTok) return;   // 自检期间用户已手动登录/登出，别覆盖他的手速
      setUser({ token: startTok, uid: j.uid, username: j.username, nick: j.nick });
    } catch (e) {
      if (token() !== startTok) return;
      setUser(null);
    }
  }

  function bind() {
    if (bound) return;
    bound = true;

    const ov = $('#authOverlay');
    const loginBtn = $('#btnAuthLogin');
    const logoutBtn = $('#btnAuthLogout');
    if (loginBtn) loginBtn.addEventListener('click', () => open());
    if (logoutBtn) logoutBtn.addEventListener('click', () => { logout(); });

    if (ov) {
      ov.addEventListener('click', e => {
        const t = e.target;
        const tab = t && t.closest ? t.closest('.auth-tab[data-mode]') : null;
        if (tab) { setMode(tab.dataset.mode); return; }
        if (t === ov) close(false);      // 点遮罩空白 = 取消（点 authbox 内部不会走到这里）
      });
    }
    const xBtn = $('#btnAuthClose');
    if (xBtn) xBtn.addEventListener('click', () => close(false));

    const sub = $('#btnAuthSubmit');
    if (sub) sub.addEventListener('click', () => { submit(); });

    const pass = $('#authPass');
    if (pass) {
      pass.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
      });
    }

    document.addEventListener('keydown', e => {
      if (isOpen && e.key === 'Escape') {
        // 层序：#modal（右键菜单 / 提示框）永远压在登录框之上，这一次 Escape 属于它。
        // 不拦的话两个 handler 都跑，一次按键会把菜单和登录框一起关掉。
        const md = document.getElementById('modal');
        if (md && !md.hidden) return;
        e.preventDefault(); close(false);
      }
    });
  }

  function boot() {
    bind();
    render();
    emit();            // 启动也给一次广播：decklib 在 DOMContentLoaded 前就订阅了，需要这个初始态
    silentCheck();     // 不 await：网络慢不该拖住页面
  }

  /* ══════════ 启动时序 ══════════ */
  // 同步读缓存：decklib.js 紧接着本文件求值，可能立刻问 isLoggedIn()，不能等到 DOMContentLoaded 才有答案。
  cur = readStore();
  if (document.readyState === 'loading') {
    // authBar / authOverlay 在 body 内已解析完，但等 DOMContentLoaded 可以确保 app.js（module）先就绪，
    // 这样绑事件与 toast 兜底都不会踩到「LyceeApp 还不存在」的窗口。
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  /* ══════════ 对外契约（docs/14 §10.4，键名与方法名已冻结）══════════ */
  window.LyceeAuth = {
    token: token,
    user: user,
    isLoggedIn: isLoggedIn,
    open: open,
    require: require,
    logout: logout,
    onChange: function (fn) {
      if (typeof fn !== 'function') return function () {};
      subs.push(fn);
      return function () {
        const i = subs.indexOf(fn);
        if (i >= 0) subs.splice(i, 1);
      };
    },
    api: api,
  };
})();
