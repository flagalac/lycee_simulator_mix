/* ══════════ web/decklib.js —— docs/14 Phase 1 服务端卡组库（IIFE，无构建链） ══════════
 * 为什么单独成文件而不是塞进 app.js：卡组库只依赖 LyceeApp 的 4 个出口
 * （getDeck / setDeckIntoBuilder / toast / esc），独立模块可以整块回滚，
 * 也不会在并行改 app.js 时制造冲突。
 *
 * 三条纪律（都踩过坑）：
 *  1) 服务端返回的卡组名 / 昵称全是用户输入 → 一律 textContent 落节点，
 *     本文件**不拼任何 innerHTML**（存储型 XSS 在这个项目已经发生过一次）。
 *  2) 列表每次操作后整体重渲染 → 按钮用事件委托 + rows(Map) 取数据，
 *     避免把 cards 数组塞进 dataset（又长又容易被 XSS 载荷利用）。
 *  3) 请求带序号：切 Tab / 关面板之后，慢响应的旧数据不许写回新列表。
 */
(function () {
  'use strict';

  const PANE_MINE = 'mine';
  const PANE_PUBLIC = 'public';
  // 服务端 config.php 的 DECK_MAX_PER_USER，这里**只用来展示配额**（「已用 X / 60」），
  // 绝不在前端拦保存：上限判定是服务端的事，前端拦会让「上限改了但前端没跟上」变成静默失败。
  const DECK_MAX_PER_USER = 60;

  let pane = PANE_MINE;        // 当前 Tab（关掉再打开保持上次位置）
  let seq = 0;                 // 请求序号，用于丢弃过期响应
  let rows = new Map();        // deckId -> view（按钮只带 id 回查）
  let listPane = '';           // 当前列表内容属于哪个 Tab（'' = 还没有内容）
  let quotaEl = null;          // 标题旁的配额角标（懒建，index.html 不含此节点）
  let busy = false;            // 单次操作锁，防连点造成两次 delete / 两次 copy
  let bound = false;           // init 幂等
  let searchTimer = null;

  const $ = id => document.getElementById(id);
  // app.js 是 <script type="module">（defer），本文件是普通脚本：加载时 LyceeApp 还不存在。
  // 所以所有依赖都在**调用时**再取，绝不在 IIFE 顶层解构。
  const app = () => window.LyceeApp || null;
  const auth = () => window.LyceeAuth || null;

  const errText = e => (e && e.message) ? e.message : '操作失败，请重试';
  function toast(msg) {
    const a = app();
    if (a && typeof a.toast === 'function') a.toast(msg);
  }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;   // 只走 textContent：服务端字符串不过 innerHTML
    return n;
  }
  function setMsg(msg) {
    const m = $('deckLibMsg');
    if (m) m.textContent = msg || '';
  }
  const isOpen = () => {
    const ov = $('deckLibOverlay');
    return !!ov && !ov.hidden;
  };
  const deckName = d => String((d && d.name) || '未命名');

  /* ══════════ 打开 / 关闭 ══════════ */

  async function open() {
    const au = auth();
    if (!au || typeof au.api !== 'function') {
      toast('账号模块还没加载好，请刷新页面');
      return;
    }
    // 未登录先弹登录框；用户取消（require 返回 false）就**不打开**卡组库，
    // 否则会出现「一片 401 红字」的空壳面板。
    if (typeof au.isLoggedIn === 'function' && !au.isLoggedIn()) {
      const ok = await au.require();
      if (!ok) return;
    }
    const ov = $('deckLibOverlay');
    if (!ov) return;
    ov.hidden = false;
    setMsg('');
    applyPane(pane);      // 把 aria-selected / 搜索框可用态对齐到当前 Tab
    await refresh();
  }

  function close() {
    const ov = $('deckLibOverlay');
    if (!ov) return;
    ov.hidden = true;
    seq++;                // 关掉时把在途请求作废，防止旧数据在下次打开时闪现
    setMsg('');
  }

  /* ══════════ Tab ══════════ */

  function applyPane(p) {
    const np = (p === PANE_PUBLIC) ? PANE_PUBLIC : PANE_MINE;
    const changed = np !== pane;
    pane = np;
    document.querySelectorAll('#deckLibOverlay .dl-tab').forEach(t => {
      t.setAttribute('aria-selected', t.dataset.pane === pane ? 'true' : 'false');
    });
    const s = $('deckLibSearch');
    // 搜索只对公开库有效：在「我的卡组」页留着能打字却毫无反应，比禁用更让人困惑
    if (s) {
      s.disabled = (pane !== PANE_PUBLIC);
      s.placeholder = (pane === PANE_PUBLIC) ? '按卡组名搜索公开库' : '（公开库专用）切到「公开库」再搜';
    }
    // 换 Tab 就等于换数据集：旧 Tab 的行不能当作新 Tab 的缓存继续显示（会被误读成「数据串了」）。
    // 配额角标同理，只在「我的卡组」有意义。
    if (changed) {
      rows = new Map(); listPane = '';
      const l = $('deckLibList');
      if (l) l.replaceChildren(el('div', 'dl-empty', '加载中…'));
      syncQuota(null);          // 换了数据集，上一次的数字不再可信
    }
  }

  /* ══════════ 配额（标题旁的「已用 X / 60 个卡组」）══════════ */
  // 节点懒建：index.html 里没有这个 span，且本模块不许改 index.html。
  // 放 span 而不是改 h3.textContent —— 后者会把标题文案也一起改写掉（标题归 HTML 管）。
  function ensureQuota() {
    if (quotaEl && quotaEl.isConnected) return quotaEl;
    const h = $('deckLibTitle');
    if (!h) return null;
    quotaEl = el('span', 'dl-quota');
    h.appendChild(quotaEl);
    return quotaEl;
  }
  function syncQuota(n) {
    const q = ensureQuota();
    if (!q) return;
    if (n == null || pane !== PANE_MINE) { q.hidden = true; return; }   // 公开库不显示「我的配额」
    const txt = `已用 ${Number(n) || 0} / ${DECK_MAX_PER_USER} 个卡组`;
    if (q.textContent !== txt) q.textContent = txt;                    // 只在变化时写，省一次重排
    if (q.hidden) q.hidden = false;
  }

  /* ══════════ 拉数据 ══════════ */

  async function refresh() {
    const listEl = $('deckLibList');
    if (!listEl) return;
    const au = auth();
    if (!au || typeof au.api !== 'function') {
      setMsg('账号模块还没加载好，请刷新页面');
      return;
    }
    const my = ++seq;
    setMsg('');
    // 加载态只占位、不拆台：已经有内容时保留旧列表（拆掉会白屏一瞬，
    // 若这次请求随后失败，用户看到的就是「卡组全没了」）。
    if (!rows.size) listEl.replaceChildren(el('div', 'dl-empty', '加载中…'));
    try {
      // 契约（docs/14 §10.3）：q 走 **query**，其余参数走 body；token 由 LyceeAuth.api 注入
      const q = ($('deckLibSearch') && $('deckLibSearch').value || '').trim();
      const j = (pane === PANE_PUBLIC)
        ? await au.api('deck', 'browse', {}, q ? { q: q } : undefined)
        : await au.api('deck', 'mine', {});
      if (my !== seq) return;                 // 期间切过 Tab / 关过面板 → 丢弃
      render(Array.isArray(j && j.decks) ? j.decks : []);
    } catch (e) {
      if (my !== seq) return;
      /* 错误态：**保留上一次成功的列表**，只把服务端的中文 err 落到 #deckLibMsg。
         清成白板是最糟的假象 —— 用户会以为卡组被删了，然后去重新建一份。
         唯一的例外是「手里那份属于另一个 Tab」：那种陈旧数据不能冒充本 Tab 的结果。 */
      if (listPane !== pane) {
        rows = new Map(); listPane = '';
        listEl.replaceChildren(el('div', 'dl-empty',
          pane === PANE_PUBLIC ? '公开库没加载出来' : '我的卡组没加载出来'));
      }
      setMsg(errText(e));
    }
  }

  /* ══════════ 列表渲染 ══════════ */

  function render(decks) {
    const listEl = $('deckLibList');
    if (!listEl) return;
    // 两趟：先把所有 view 塞进 rows，再逐行建节点 —— 这样「副本」行能在**同一次响应**里
    // 查到源卡组的名字（服务端只给 forked_from 这个 id，绝不为了拿名字再发一次请求）。
    rows = new Map();
    decks.forEach(d => { if (d && d.id) rows.set(String(d.id), d); });
    listEl.replaceChildren();
    listPane = pane;

    if (!decks.length) {
      rows = new Map();
      listEl.appendChild(el('div', 'dl-empty', pane === PANE_PUBLIC
        ? '公开库还是空的，先把自己的卡组公开吧'
        : '还没有卡组 · 在构筑器里选好卡，点上方「把当前构筑存到服务端」'));
      syncQuota(pane === PANE_MINE ? 0 : null);
      return;
    }
    decks.forEach(d => {
      if (!d || !d.id) return;
      listEl.appendChild(rowOf(d));
    });
    if (pane === PANE_MINE) syncQuota(decks.filter(d => d && d.id).length);
  }

  function rowOf(d) {
    const row = el('div', 'dl-row');

    const main = el('div', 'dl-main');
    const title = el('div', 'dl-title');
    title.appendChild(el('span', 'dl-name', deckName(d)));
    // 张数单独做成角标放在名字后面：服务端 view.count 是权威值，缺字段时才退回 cards.length
    // （旧版把它埋在 .dl-meta 的一长串里，扫一眼看不出来）。
    const cnt = Number(d.count) || (Array.isArray(d.cards) ? d.cards.length : 0) || 0;
    title.appendChild(el('span', 'dl-count', `${cnt} 张`));
    const isPub = d.visibility === 'public';
    title.appendChild(el('span', 'dl-badge ' + (isPub ? 'dl-public' : 'dl-private'), isPub ? '公开' : '私有'));
    // 副本来源：服务端 view 里只有 forked_from（源卡组 id），**没有**源名字段。
    // 为了不变成 N+1 请求，这里只做两件事：可辨识的「副本」徽标 + title 里放 id；
    // 若源卡组恰好也在本次响应里（公开库常见），顺手把它的名字显示出来（零额外请求）。
    let src = null;
    if (d.forked_from) {
      src = rows.get(String(d.forked_from)) || null;
      const b = el('span', 'dl-badge dl-fork', '副本');
      b.title = '副本 · 源自卡组 ' + String(d.forked_from) + (src ? '「' + deckName(src) + '」' : '');
      title.appendChild(b);
    }

    const bits = [];
    if (src) bits.push('副本 · 源自「' + deckName(src) + '」');
    if (d.owner) bits.push('作者 ' + String(d.owner));
    if (pane === PANE_PUBLIC) bits.push(`被复制 ${Number(d.copy_count) || 0} 次`);

    main.appendChild(title);
    if (bits.length) main.appendChild(el('div', 'dl-meta', bits.join(' · ')));
    row.appendChild(main);

    // 按钮顺序：最常用的「装入构筑器」永远在最左，缩略屏换行后也先落到第一格
    const acts = el('div', 'dl-acts');
    acts.appendChild(mkBtn(d.id, 'load', '装入构筑器', 'primary'));
    if (d.mine) {
      acts.appendChild(mkBtn(d.id, isPub ? 'unpublish' : 'publish', isPub ? '取消公开' : '公开'));
      acts.appendChild(mkBtn(d.id, 'rename', '重命名'));
      acts.appendChild(mkBtn(d.id, 'delete', '删除', 'danger'));
    } else if (pane === PANE_PUBLIC) {
      acts.appendChild(mkBtn(d.id, 'copy', '复制到我的库'));
    }
    row.appendChild(acts);
    return row;
  }

  function mkBtn(id, act, label, kind) {
    const b = el('button', 'dl-btn' + (kind ? ' ' + kind : ''), label);
    b.type = 'button';
    b.dataset.act = act;
    b.dataset.id = String(id);   // 只放 id，卡组内容从 rows 里取
    return b;
  }

  /* ══════════ 行内操作 ══════════ */

  async function onAction(act, d, btn) {
    if (busy || !d) return;
    const au = auth();
    if (!au) return toast('账号模块还没加载好，请刷新页面');

    busy = true;
    if (btn) btn.disabled = true;
    try {
      if (act === 'load') {
        const a = app();
        if (!a || typeof a.setDeckIntoBuilder !== 'function') throw new Error('构筑器还没准备好，请稍后再试');
        const cards = Array.isArray(d.cards) ? d.cards : [];
        // 空组装进去等于把用户辛苦组的卡清空 —— 误触代价太大，直接拒绝
        if (!cards.length) throw new Error('这个卡组是空的，装不进构筑器');
        a.setDeckIntoBuilder(cards);
        toast(`已装入「${deckName(d)}」（${cards.length} 张）`);
        close();
        return;
      }

      if (act === 'publish' || act === 'unpublish') {
        await au.api('deck', act, { id: d.id });
        toast(act === 'publish' ? '已公开，别人在公开库能看到' : '已取消公开');
      } else if (act === 'delete') {
        // P2：统一弹窗。LyceeApp 未就绪（旧缓存）时降级原生 confirm，保证不因缺函数卡死。
        const askConfirm = (app() && typeof app().modalConfirm === 'function')
          ? msg => app().modalConfirm(msg) : msg => Promise.resolve(window.confirm(msg));
        if (!(await askConfirm(`删除卡组「${deckName(d)}」？删除后不能恢复。`))) return;
        await au.api('deck', 'delete', { id: d.id });
        toast(`已删除「${deckName(d)}」`);
      } else if (act === 'copy') {
        await au.api('deck', 'copy', { id: d.id });
        toast('已复制到「我的卡组」');
      } else if (act === 'rename') {
        const askPrompt = (app() && typeof app().modalPrompt === 'function')
          ? (t, v) => app().modalPrompt(t, v) : (t, v) => Promise.resolve(window.prompt(t, v));
        const nv = await askPrompt('新的卡组名（最多 24 字）', deckName(d));
        if (nv === null) return;             // 取消
        const nm = nv.trim();
        if (!nm) return;                     // 空名不发请求（服务端 normDeckName 也会拒绝）
        await au.api('deck', 'update', { id: d.id, name: nm });
        toast(`已重命名为「${nm}」`);
      } else {
        return;
      }
      await refresh();                       // 只刷新当前 Tab，不整页刷新
    } catch (e) {
      const m = errText(e);
      setMsg(m);
      toast(m);
    } finally {
      busy = false;
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  /* ══════════ 保存当前构筑 ══════════ */

  async function saveCurrent() {
    const a = app();
    const au = auth();
    if (!a || !au) return toast('还没准备好，请稍后再试');
    if (typeof au.isLoggedIn === 'function' && !au.isLoggedIn()) {
      toast('先登录才能存到服务端');
      return;
    }
    const cards = (typeof a.getDeck === 'function') ? a.getDeck() : [];
    // 服务端允许空组，但用户点这个按钮时几乎一定是误触（构筑器空着 / 卡还没选）
    if (!Array.isArray(cards) || !cards.length) {
      return toast('构筑器还是空的，先选几张卡再存');
    }
    const askPrompt = (a && typeof a.modalPrompt === 'function')
      ? (t, v) => a.modalPrompt(t, v) : (t, v) => Promise.resolve(window.prompt(t, v));
    const nv = await askPrompt('卡组名（最多 24 字）', '我的卡组');
    if (nv === null) return;
    const nm = nv.trim().slice(0, 24) || '我的卡组';

    const btn = $('btnDeckLibSave');
    if (btn) btn.disabled = true;
    try {
      await au.api('deck', 'create', { name: nm, cards: cards, visibility: 'private' });
      toast(`已保存「${nm}」（${cards.length} 张）`);
      applyPane(PANE_MINE);                  // 存完直接切到「我的卡组」，让用户看到刚落的那条
      await refresh();
    } catch (e) {
      const m = errText(e);
      setMsg(m);
      toast(m);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ══════════ 初始化 ══════════ */

  function init() {
    if (bound) return;
    const ov = $('deckLibOverlay');
    if (!ov) return;
    bound = true;

    [ $('btnDeckLib'), $('btnDeckLib2') ].forEach(b => {
      if (b) b.addEventListener('click', e => { e.preventDefault(); open(); });
    });

    const closeBtn = $('btnDeckLibClose');
    if (closeBtn) closeBtn.addEventListener('click', close);

    // 点遮罩空白关闭：只认 target === 遮罩本身，点弹窗内部（含滚动条区域）不受影响
    ov.addEventListener('click', e => { if (e.target === ov) close(); });

    // Escape 关闭：只在面板可见时动作，避免和 extras.js 的右键菜单 / rules.js 抢键；
    // 登录框若压在卡组库上面（z-index 130 > 110），这一次 Escape 属于登录框，别把底下的库也关掉
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !isOpen()) return;
      const aov = $('authOverlay');
      if (aov && !aov.hidden) return;
      // #modal（右键菜单 / 提示框，z-index 60 但它是「当前操作焦点」）同样压在库上面：先让它关
      const md = document.getElementById('modal');
      if (md && !md.hidden) return;
      close();
    });

    document.querySelectorAll('#deckLibOverlay .dl-tab').forEach(t => {
      t.addEventListener('click', () => {
        const p = t.dataset.pane;
        if (p === pane) return;
        applyPane(p);
        refresh();
      });
    });

    const s = $('deckLibSearch');
    if (s) {
      // 输入即搜但做 350ms 去抖：每敲一个字都打一次网，切 Tab 时会被过期响应盖掉
      s.addEventListener('input', () => {
        if (pane !== PANE_PUBLIC) return;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(refresh, 350);
      });
      s.addEventListener('keydown', e => {
        if (e.key === 'Enter' && pane === PANE_PUBLIC) { clearTimeout(searchTimer); refresh(); }
      });
    }

    const saveBtn = $('btnDeckLibSave');
    if (saveBtn) saveBtn.addEventListener('click', saveCurrent);
    const reloadBtn = $('btnDeckLibReload');
    if (reloadBtn) reloadBtn.addEventListener('click', () => refresh());

    // 列表用事件委托：每次操作后整表重渲染，逐行绑监听会随节点一起丢掉
    const listEl = $('deckLibList');
    if (listEl) {
      listEl.addEventListener('click', e => {
        const b = e.target.closest('button[data-act]');
        if (!b || !listEl.contains(b)) return;
        onAction(b.dataset.act, rows.get(String(b.dataset.id)), b);
      });
    }

    applyPane(pane);

    // 登录态被别处清掉（登出 / token 过期）时，开着的卡组库必须一起收掉，
    // 否则后续每个按钮都是 401 红字。
    const au = auth();
    if (au && typeof au.onChange === 'function') {
      au.onChange(u => { if (!u && isOpen()) close(); });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.LyceeDeckLib = { open: open, refresh: refresh };
})();
