#!/usr/bin/env node
/**
 * tools/ai_opponent.js —— AI 对手客户端（零依赖，只用 Node 内置 http）
 *
 * 为什么不需要改后端：server/api.php 的 act=join/state/op 本来就是对任何持有
 * 座位 token 的客户端开放的。AI 只是「一个会自己点按钮的玩家」，它坐 seat 2，
 * 轮询 act=state 读局面、发 act=op 出牌。视角过滤由服务端 sanitize() 按 seat 完成，
 * 所以 AI 天然看不到对手手牌 —— 与真人信息对称，不是缺陷。
 *
 * 四种用法：
 *   1) AI 自己开房（房主，坐 seat 1）—— 拿公共卡组库里的现成卡组
 *        node tools/ai_opponent.js --host "八月单"
 *        打印 4 位房间号，等人从 web 大厅加入坐 seat 2。
 *
 *   2) 陪人打
 *        人在 web 大厅建房 → 复制房间号 → node tools/ai_opponent.js <ROOM>
 *        AI 加入坐 seat 2，自己装卡组，然后等人先攻/后攻都行。
 *
 *   3) 纯脚本自测（不需要人，用于 CI / 回归）
 *        node tools/ai_opponent.js --selftest [回合数上限]
 *        自建房间，内部驱动 seat 1 与 seat 2 双方，跑满 N 个回合后打印握手结果。
 *
 *   4) 指定卡号
 *        node tools/ai_opponent.js <ROOM> --deck "CH-0001,AR-0007,IT-0044,..."
 *
 * 环境变量：
 *   LYCEE_HOST=http://127.0.0.1:8642   服务端地址（默认本机）
 *   LYCEE_TOKEN_MAX=200                最大动作数上限（防死循环）
 *
 * 定位说明：本项目是「手动桌面 + 规则辅助」，不是裁决器。AI 只做桌面级动作
 * （抽牌 / 出牌 / 推进阶段 / 交棒），不自动结算战斗与胜负。
 */
'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');
const path = require('path');

/* 卡池：只读，进程启动时加载一次（30MB 级 JSON，绝不能每回合重读）。
 * cost = 登场需要支付的属性符号数组（如 ["Sky","Sky","Sky"]，空数组 = 免费）
 * a    = 这张卡自身的属性数组（弃它 = 产生它的属性各 1 点） */
const CARDS = require(path.join(__dirname, '..', 'web', 'cards.json')).cards;
const VALIDATE = require(path.join(__dirname, '..', 'web', 'engine', 'validate.js'));
VALIDATE.setCards(CARDS);

/* 登場制限：由 tools/etl_poslimit.py 从 SpiderResult.db3 的 位置HTML 生成。
 * "RRR/wRw" → AF G/H/I 可、DF J/K/L 中的 K 可。
 * 缺记录时退回旧行为（AF 优先），绝不替玩家猜规则。 */
const POSLIMIT = require(path.join(__dirname, '..', 'data', 'card_poslimit.json'));

const costOf = (cid) => (CARDS[cid] && Array.isArray(CARDS[cid].cost)) ? CARDS[cid].cost : [];
const attrsOf = (cid) => (CARDS[cid] && Array.isArray(CARDS[cid].a)) ? CARDS[cid].a : [];

const HOST = (process.env.LYCEE_HOST || 'http://127.0.0.1:8642').replace(/\/+$/, '');
const MAX_ACTIONS = Math.max(10, parseInt(process.env.LYCEE_TOKEN_MAX || '400', 10) || 400);
const POLL_MS = 700;

/* ────────────────────────── HTTP 最小封装 ────────────────────────── */

/** 一次 HTTP 请求，返回解析后的 JSON。失败抛错（带状态码与响应体片段）。 */
function call(method, pathAndQuery, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(HOST + pathAndQuery);
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const opt = {
      method,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: { 'Accept': 'application/json' },
    };
    if (payload) {
      opt.headers['Content-Type'] = 'application/json';
      opt.headers['Content-Length'] = payload.length;
    }
    const req = mod.request(opt, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let j;
        try { j = JSON.parse(text); }
        catch (e) { return reject(new Error(`非 JSON 响应 HTTP ${res.statusCode}: ${text.slice(0, 200)}`)); }
        resolve({ status: res.statusCode, json: j });
      });
    });
    req.on('error', (e) => reject(new Error(`连接 ${HOST} 失败：${e.message}（先启动 php -S 127.0.0.1:8642 server/router.php）`)));
    req.setTimeout(10000, () => { req.destroy(new Error('请求超时')); });
    if (payload) req.write(payload);
    req.end();
  });
}

/* ────────────────────────── 协议原语 ────────────────────────── *
 * 三条铁律（踩了就静默失效，见 docs/03 §6）：
 *  ① act 走 query（服务端只读 $_GET['act']）
 *  ② 成功判「无 err」，绝不用 !j.ok —— act=op/state 成功时是裸 state，没有 ok 字段
 *  ③ op 的 room/token 只放 body，不进 query（凭证不进 URL）
 */

async function createRoom(name, player) {
  const r = await call('POST', '/server/api.php?act=create', { name, pass: '', player });
  if (r.json.err) throw new Error('建房失败：' + r.json.err);
  return r.json;   // { ok, room, seat, token }
}

async function joinRoom(room, player) {
  const r = await call('POST', '/server/api.php?act=join', { room, pass: '', player });
  if (r.json.err) throw new Error('加入失败：' + r.json.err);
  return r.json;   // { ok, room, seat, token }
}

/** 读局面。rev 相同返回 {same:true}。 */
async function fetchState(room, token, rev) {
  const q = `/server/api.php?act=state&room=${encodeURIComponent(room)}`
    + `&token=${encodeURIComponent(token)}&rev=${rev || 0}`;
  const r = await call('GET', q);
  if (r.json.err) throw new Error('拉取局面失败：' + r.json.err);
  return r.json;
}

/** 发动作。成功返回裸 state（已按本座位视角过滤）。 */
async function sendOps(room, token, ops) {
  const r = await call('POST', '/server/api.php?act=op', { room, token, ops });
  if (r.json.err) throw new Error('op 被服务端拒绝：' + r.json.err);
  return r.json;
}

/* ────────────────────────── 局面解读 ────────────────────────── */

const SLOTS = ['G', 'H', 'I', 'J', 'K', 'L'];   // AF 前卫 G/H/I，DF 后卫 J/K/L
const AF = ['G', 'H', 'I'];
const DF = ['J', 'K', 'L'];

/** 卡号前缀 → 层。与 api.php cardLayer() 完全一致，别在这里自创规则。 */
function layerOf(cid) {
  if (typeof cid !== 'string' || cid.length < 2) return 'other';
  const p = cid.slice(0, 2).toUpperCase();
  if (p === 'CH') return 'char';
  if (p === 'AR') return 'area';
  if (p === 'IT') return 'item';
  return 'other';
}

/** 该座位某格位上的角色（field 上 layer=char 且 slot 相符）。 */
function charAt(field, slot) {
  return (field || []).find((c) => c.layer === 'char' && c.slot === slot) || null;
}
function areaAt(field, slot) {
  return (field || []).find((c) => c.layer === 'area' && c.slot === slot) || null;
}
/** 挂在某角色身上的道具（host 指向角色实例 id）。 */
function itemsOf(field, hostId) {
  return (field || []).filter((c) => c.layer === 'item' && Number(c.host) === Number(hostId));
}

/** 第一个没有角色的格位（AF 优先，因为前卫才是主力位）。 */
function freeCharSlot(field, prefer) {
  const order = prefer ? prefer.concat(SLOTS.filter((s) => !prefer.includes(s))) : SLOTS;
  for (const s of order) if (!charAt(field, s)) return s;
  return null;
}

/** 卡号 → 允许登场的格位数组；无站位表返回 null（调用方退回旧 fallback）。 */
function allowedSlots(cid) {
  const pat = POSLIMIT[cid];
  if (typeof pat !== 'string' || pat.length !== 7) return null;
  const [af, df] = pat.split('/');
  if (!af || af.length !== 3 || !df || df.length !== 3) return null;
  const out = [];
  AF.forEach((s, i) => { if (af[i] === 'R') out.push(s); });
  DF.forEach((s, i) => { if (df[i] === 'R') out.push(s); });
  return out;
}

/** 只在这张卡允许的格位里找空位；AF 优先。 */
function freeAllowedCharSlot(field, cid) {
  const allow = allowedSlots(cid);
  if (!allow) return freeCharSlot(field, AF);
  for (const s of allow) if (!charAt(field, s)) return s;
  return null;
}

function freeAreaSlot(field) {
  for (const s of SLOTS) if (!areaAt(field, s)) return s;
  return null;
}
/** 找「有角色、且该角色还没装道具」的格位。 */
function freeItemSlot(field) {
  for (const s of SLOTS) {
    const ch = charAt(field, s);
    if (ch && itemsOf(field, ch.i).length < 1) return s;
  }
  return null;
}

/* ────────────────────────── 决策 ────────────────────────── */

/**
 * 根据局面给出「这一拍要发的 ops」。返回 null 表示「没我的事，等」。
 * 只做桌面动作，不判胜负。
 * @param {string} [tag] 日志前缀（P1 / AI），仅用于打印代偿摘要
 */
function decide(state, seat, tag) {
  const other = seat === '1' ? '2' : '1';

  // ① 猜拳：first 未定（0）且我还没出过手
  const first = Number(state.first || 0);
  const jk = state.janken || {};
  if (first === 0 && (jk[seat] === null || jk[seat] === undefined)) {
    return [{ op: 'janken', choice: 1 + Math.floor(Math.random() * 3) }];
  }
  if (first === 0) return null;   // 已出手，等对方

  // ② 不是我的回合
  const turn = state.turn || {};
  if (String(turn.tp) !== String(seat)) return null;

  const mine = (state.zones || {})[seat] || {};
  const hand = mine.hand || [];
  const field = mine.field || [];
  const phase = String(turn.phase || 'start');

  if (phase === 'start') {
    if (!turn.drawn) return [{ op: 'warmup' }];        // 开始阶段强制抽牌（一回合一次，服务端把关）
    return [{ op: 'phaseNext' }];                       // start → main
  }

  if (phase === 'main') {
    const ops = planMoves(hand, field, tag);
    if (ops.length) return ops;                          // 先出牌（出牌前已付代偿）
    return [{ op: 'phaseNext' }];                        // 出完了 / 都付不起 → end
  }

  if (phase === 'end') {
    const ops = [];
    if (hand.length > 7) ops.push({ op: 'handAdjust' }); // 结束阶段手牌调整到 7 张
    ops.push({ op: 'turnPass' });                        // 交棒
    return ops;
  }

  return null;
}

/**
 * 贪心出牌：角色 → 道具 → 场地。每张都要先付「使用代偿」。
 * 一次最多出一张，出完由主循环拿 op 返回的新 state 重新决策 ——
 * 这样永远不会用「过期快照」算格位，避免同格塞两个角色被服务端破棄。
 *
 * 代偿的付法：弃 1 张手牌 = 产生该卡自身属性的 1 点 cost，逐符号配对；
 * "None"（無属性）用任意一张手牌兜底。付不起就换同层下一张，全都不行就不出牌。
 * ⚠️ 登场代偿绝不能用 op:'pay' —— 那个 op 是 [T]（横置场上角色）的代偿，与登场无关。
 */
function planMoves(hand, field, tag) {
  const logTag = tag || 'AI';
  const visible = hand.filter((c) => typeof c.c === 'string' && c.c);
  const note = (pick, detail) =>
    console.log(`[${logTag}] ${pick.c} cost=[${costOf(pick.c).join(',')}] → ${detail}`);

  // ① 角色：每张按自己的登場制限找空位；AF 优先，付不起就试下一张
  const chars = visible.filter((c) => layerOf(c.c) === 'char');
  if (chars.length) {
    const ready = chars.filter((c) => Number(c.r || 0) === 0);
    let cands = ready.concat(chars.filter((c) => Number(c.r || 0) !== 0));
    // 旧 Lycee：己方场不得已有同名角色；コンバージョン角色与其构成角色也视为同名。
    // 引擎与 AI 共用 validate.nameKey()，卡池同一份，避免两边各判各的。
    const onField = new Set(
      field.filter((c) => c.layer === 'char' && c.c).map((c) => VALIDATE.nameKey(c.c)).filter(Boolean)
    );
    cands = cands.filter((c) => {
      const k = VALIDATE.nameKey(c.c);
      return !k || !onField.has(k);
    });
    for (const pick of cands) {
      const slot = freeAllowedCharSlot(field, pick.c);
      if (!slot) continue;                    // 允许格全满 → 这张不出，更不塞 AF
      const ops = tryPlayAt(hand, [pick], slot, note);
      if (ops) return ops;
    }
  }

  // ② 道具：必须落到「有角色且未装备」的格，否则会被当破棄处理
  const items = visible.filter((c) => layerOf(c.c) === 'item');
  if (items.length) {
    const slot = freeItemSlot(field);
    if (slot) {
      const ops = tryPlayAt(hand, items, slot, note);
      if (ops) return ops;
    }
  }

  // ③ 场地卡：空格或已有角色的格都可以（场地不归角色，平行一格）
  const areas = visible.filter((c) => layerOf(c.c) === 'area');
  if (areas.length) {
    const slot = freeAreaSlot(field);
    if (slot) {
      const ops = tryPlayAt(hand, areas, slot, note);
      if (ops) return ops;
    }
  }

  return [];
}

/**
 * 从手牌里挑出恰好够付 chip 的 cost 的若干张：cost 的每个符号挑一张属性含该符号的牌
 * （同属性逐一匹配，"None" 用任意一张兜底），同一张手牌不能付两次，也不能付它自己。
 * @returns {{pays: object[], ok: boolean, detail: string}}
 */
function planCost(hand, chip) {
  const need = costOf(chip.c);
  if (!need.length) return { pays: [], ok: true, detail: '免费' };

  const pool = (hand || []).filter(
    (c) => typeof c.c === 'string' && c.c && Number(c.i) !== Number(chip.i)
  );
  const used = new Set();
  const pays = [];

  // 难的先付：有属性的符号先配对，None 留到最后用剩下的任意一张兜
  const order = need.filter((s) => s !== 'None').concat(need.filter((s) => s === 'None'));
  for (const sym of order) {
    const hit = pool.find(
      (c) => !used.has(Number(c.i)) && (sym === 'None' || attrsOf(c.c).includes(sym))
    );
    if (!hit) {
      const want = need.filter((s) => s === sym).length;
      return { pays: [], ok: false, detail: `${sym} 不足（需 ${want} 张）` };
    }
    used.add(Number(hit.i));
    pays.push(hit);
  }

  const tally = new Map();
  for (const s of need) tally.set(s, (tally.get(s) || 0) + 1);
  const fmt = Array.from(tally).map(([s, n]) => `${s}×${n}`).join('+');
  return { pays, ok: true, detail: `支付 ${pays.length} 张（${fmt}）` };
}

/**
 * 依次试同一层的候选卡：付得起就返回「先弃支付、再落场」的 ops，全都付不起返回 null。
 * ops 顺序要紧：支付必须先落进墓地，否则这张卡等于免费登场。
 */
function tryPlayAt(hand, cands, slot, note) {
  for (const pick of cands) {
    const pc = planCost(hand, pick);
    note(pick, pc.detail);
    if (!pc.ok) continue;
    return pc.pays
      .map((c) => ({ op: 'move', ids: [c.i], zone: 'trash' }))
      .concat([{ op: 'move', ids: [pick.i], zone: 'field', slot }]);
  }
  return null;
}

/** 验收用：检查某座位场上角色是否都落在自己的登場制限内。 */
function auditPosLimit(state, seat) {
  const field = (((state || {}).zones || {})[seat] || {}).field || [];
  const bad = [];
  for (const c of field) {
    if (c.layer !== 'char' || !c.c || !c.slot) continue;
    const allow = allowedSlots(c.c);
    if (allow && !allow.includes(c.slot)) {
      bad.push(`${c.c}@${c.slot}（允许 ${allow.join('') || '无'}）`);
    }
  }
  return bad;
}

/** 验收用：检查某座位场上是否同时存在同名 / コンバージョン同名的角色。 */
function auditSameName(state, seat) {
  const field = (((state || {}).zones || {})[seat] || {}).field || [];
  const seen = new Map();
  const bad = [];
  for (const c of field) {
    if (c.layer !== 'char' || !c.c) continue;
    const k = VALIDATE.nameKey(c.c);
    if (!k) continue;
    if (seen.has(k)) bad.push(`${c.c} 与 ${seen.get(k)} 同名`);
    else seen.set(k, c.c);
  }
  return bad;
}

/* ────────────────────────── 主循环 ────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 一个座位玩家的完整驱动循环。
 * @param {string} tag      日志前缀（P1 / AI）
 * @param {string} room
 * @param {string} token
 * @param {string} seat
 * @param {number} maxTurns 跑满多少回合后停机（Infinity = 不停）
 * @param {string[]} deck   为空则不自装卡组（假定别人已装好）
 */
async function runSeat(tag, room, token, seat, maxTurns, deck) {
  let state = null;
  let rev = 0;
  let actions = 0;
  let stall = 0;

  const log = (...a) => console.log(`[${tag}]`, ...a);

  // 自装卡组：只有自己座位牌堆为空时才装（别人已用 dstSeat 装过就别覆盖）
  const s0 = await fetchState(room, token, 0);
  if (!s0.same) { state = s0; rev = s0.rev; }
  const deckCnt = ((state && state.zones && state.zones[seat] && state.zones[seat].deck) || []).length;
  if (deck && deck.length && deckCnt === 0) {
    const r = await sendOps(room, token, [{ op: 'init', cards: deck }]);
    state = r; rev = r.rev;
    log(`装载卡组 ${deck.length} 张`);
  }

  while (actions < MAX_ACTIONS) {
    if (!state) {
      const s = await fetchState(room, token, rev);
      if (s.same) { await sleep(POLL_MS); continue; }
      state = s; rev = s.rev;
    }

    // 终局判定：回合数到达上限就收手
    const turnNo = Number((state.turn && state.turn.no) || 1);
    if (turnNo > maxTurns) { log(`已达回合上限 ${maxTurns}，停机`); return { ok: true, actions, turnNo }; }

    const ops = decide(state, seat, tag);
    if (!ops) { state = null; await sleep(POLL_MS); continue; }   // 等对方

    let resp;
    try {
      resp = await sendOps(room, token, ops);
    } catch (e) {
      log(`动作失败：${e.message}`);
      state = null; await sleep(POLL_MS); continue;
    }
    actions++;

    // op 被规则拒绝时不会报错，只会写 secret.warn 且 rev 不变 —— 这里靠 rev 判断是否真的生效
    const warned = resp.secret && Array.isArray(resp.secret.warn) && resp.secret.warn.length;
    const changed = Number(resp.rev) !== Number(rev);

    log(
      ops.map((o) => o.op + (o.slot ? ':' + o.slot : '') + (o.ids ? '#' + o.ids.join(',') : '')).join('+'),
      `rev ${rev}→${resp.rev}`,
      warned ? `⚠ ${resp.secret.warn.map((w) => w.msg).join(' / ')}` : ''
    );

    state = resp; rev = resp.rev;

    // 连续多拍没有实质变化 → 认为卡住了，主动让出等待，避免烧 CPU
    stall = changed ? 0 : stall + 1;
    if (stall > 6) { log('连续无变化，退让等待'); state = null; stall = 0; await sleep(POLL_MS * 2); }
    else await sleep(120);
  }

  log(`达到动作上限 ${MAX_ACTIONS}，停机`);
  return { ok: false, actions };
}

/** 生成一副够用的测试卡组（卡号必须过 validCardId 白名单）。 */
function makeDeck(n) {
  const pool = ['CH-0001', 'CH-0002', 'CH-0003', 'CH-0004',
                'AR-0007', 'AR-0008', 'IT-0044', 'IT-0045'];
  const out = [];
  for (let i = 0; i < (n || 20); i++) out.push(pool[i % pool.length]);
  return out;
}

/* ────────────────────────── 公共卡组库 ────────────────────────── *
 * 只用 read 接口（act=deck&op=browse / op=detail），不需要登录：
 * 公共卡组（visibility=public）本来就对所有客户端可见。
 */

/** 按名字从公共卡组库取 60 张卡号。精确匹配优先，退化为包含匹配。 */
async function fetchDeckCards(name) {
  const r = await call('GET', '/server/api.php?act=deck&op=browse');
  if (r.json.err) throw new Error('读取卡组库失败：' + r.json.err);
  const list = Array.isArray(r.json.decks) ? r.json.decks : [];
  const hit = list.find((d) => String(d.name) === name)
           || list.find((d) => String(d.name).indexOf(name) >= 0);
  if (!hit) throw new Error(`公共卡组库里找不到「${name}」（现有 ${list.length} 套）`);

  const d = await call('GET', '/server/api.php?act=deck&op=detail&id=' + encodeURIComponent(hit.id));
  if (d.json.err) throw new Error('读取卡组详情失败：' + d.json.err);
  const cards = ((d.json.deck || {}).cards || []).filter((c) => typeof c === 'string' && c);
  if (!cards.length) throw new Error(`卡组「${hit.name}」里没有卡号`);
  return { name: String(hit.name), cards };
}

/* ────────────────────────── 开房模式 ────────────────────────── */

/** 轮询直到指定座位有人入座（players[seat] 非空）。 */
async function waitForSeat(room, token, seat) {
  let rev = 0;
  for (;;) {
    const s = await fetchState(room, token, rev);
    if (!s.same) {
      rev = s.rev;
      const who = (s.players || {})[seat];
      if (who) return s;
    }
    await sleep(1000);
  }
}

/**
 * 轮询直到指定座位装好牌并拿到起始手牌（init 默认抽 7）。
 * 对手手牌的具体卡号被 sanitize 置空，但张数保留，所以这里只看 length。
 */
async function waitForDeck(room, token, seat) {
  let rev = 0;
  for (;;) {
    const s = await fetchState(room, token, rev);
    if (!s.same) {
      rev = s.rev;
      const z = (s.zones || {})[seat] || {};
      const deck = z.deck || [];
      const hand = z.hand || [];
      const total = deck.length + hand.length;
      const need = Math.min(7, total);
      if (total > 0 && hand.length >= need) return s;
    }
    await sleep(1000);
  }
}

/**
 * AI 自己开房：房主坐 seat 1，先用指定卡组装牌，再等对手入座后才开始动。
 * 为什么要等入座才动：否则 AI 会先出拳、甚至先攻抽牌，人一进门就看到局面已经在跑。
 */
async function hostAndWait(deckName, deckArg) {
  let deck = deckArg || makeDeck(20);
  let label = deckArg ? '命令行指定卡号' : '默认测试卡组';
  if (deckName) {
    const d = await fetchDeckCards(deckName);
    deck = d.cards;
    label = `${d.name}（公共卡组）`;
  }

  const c = await createRoom('AI ' + label.replace(/（.*$/, ''), 'AI');
  const room = c.room;
  console.log(`房间 ${room} 已建，AI 坐 seat ${c.seat}`);
  console.log(`卡组：${label} · ${deck.length} 张`);

  const r = await sendOps(room, c.token, [{ op: 'init', cards: deck }]);
  console.log(`AI 装牌并洗牌完成 rev=${r.rev}`);
  console.log(`等待对手加入：打开 http://127.0.0.1:8642/web/ 在大厅输入房间号 ${room}`);
  console.log('（对手入座且双方都装好卡组、拿到 7 张起始手牌后，AI 才开始猜拳）');

  const foeSeat = c.seat === '1' ? '2' : '1';
  await waitForSeat(room, c.token, foeSeat);
  console.log('对手已入座，等待双方装载卡组（起始手牌 7 张）…');
  await waitForDeck(room, c.token, c.seat);
  await waitForDeck(room, c.token, foeSeat);
  console.log('双方已就绪，开始猜拳');

  await runSeat('AI', room, c.token, c.seat, Infinity, null);
}

/* ────────────────────────── CLI ────────────────────────── */

function parseDeckArg(argv) {
  const i = argv.indexOf('--deck');
  if (i < 0 || !argv[i + 1]) return null;
  return argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
}

/** --selftest：自建房间，双座都是 AI，无人值守跑满 N 回合。 */
async function selftest(maxTurns, deckArg, deckName) {
  console.log('=== 自测模式：本进程同时驱动两个 AI 座位 ===');
  const c = await createRoom('AI自测', 'P1');
  const room = c.room;
  console.log(`房间 ${room}（P1 seat=${c.seat}）`);

  const j = await joinRoom(room, 'AI');
  console.log(`AI 加入 seat=${j.seat}`);

  let deck = deckArg || makeDeck(20);
  let label = deckArg ? '命令行指定卡号' : '默认测试卡组';
  if (!deckArg && deckName) {
    const d = await fetchDeckCards(deckName);
    deck = d.cards;
    label = `${d.name}（公共卡组）`;
  }

  // 双方各自装牌（各发各的 init，默认装自己座位）
  const r1 = await sendOps(room, c.token, [{ op: 'init', cards: deck }]);
  const r2 = await sendOps(room, j.token, [{ op: 'init', cards: deck }]);
  console.log(`双方各装 ${deck.length} 张：${label}（rev=${r2.rev || r1.rev}）`);

  const [a, b] = await Promise.all([
    runSeat('P1', room, c.token, c.seat, maxTurns, null),
    runSeat('AI', room, j.token, j.seat, maxTurns, null),
  ]);

  // 收尾核对：双方视角的 rev 应一致，且回合已推进
  const fin = await fetchState(room, c.token, 0);
  const tp = fin.turn && fin.turn.tp;
  const no = fin.turn && fin.turn.no;
  const p1Field = ((fin.zones && fin.zones['1'] && fin.zones['1'].field) || []).length;
  const p2Field = ((fin.zones && fin.zones['2'] && fin.zones['2'].field) || []).length;
  const bad1 = auditPosLimit(fin, '1');
  const bad2 = auditPosLimit(fin, '2');
  const same1 = auditSameName(fin, '1');
  const same2 = auditSameName(fin, '2');

  console.log('\n--- 自测结果 ---');
  console.log(`P1 动作 ${a.actions} / AI 动作 ${b.actions}`);
  console.log(`最终 回合=${no} TP=P${tp}`);
  console.log(`场上卡数 P1=${p1Field} P2=${p2Field}`);
  console.log(`站位限制 P1=${bad1.length ? bad1.join(' / ') : 'OK'} P2=${bad2.length ? bad2.join(' / ') : 'OK'}`);
  console.log(`同名限制 P1=${same1.length ? same1.join(' / ') : 'OK'} P2=${same2.length ? same2.join(' / ') : 'OK'}`);
  const pass = no > 1 && p2Field > 0 && !bad1.length && !bad2.length && !same1.length && !same2.length;
  console.log(pass ? '✅ 对局跑通（回合推进 + 双方出牌 + 站位/同名合法）' : '❌ 对局未跑通');
  return pass ? 0 : 1;
}

/** 陪人打：AI join 指定房间坐剩下的座位。 */
async function joinAndPlay(room, deck) {
  const j = await joinRoom(room, 'AI');
  if (j.seat === 's') throw new Error('房间两座已满，AI 只能观战，无法操作');
  console.log(`AI 加入房间 ${room}，座位 ${j.seat}`);
  console.log('等待开局（对面建房后请装好双方卡组；AI 只在自己的牌堆为空时自装）');
  await runSeat('AI', room, j.token, j.seat, Infinity, deck || makeDeck(20));
}

async function main() {
  const argv = process.argv.slice(2);

  if (argv[0] === '--selftest') {
    const n = parseInt(argv[1] || '6', 10) || 6;
    const deckArg = parseDeckArg(argv);
    const nameIdx = argv.indexOf('--deck-name');
    const deckName = nameIdx >= 0 ? argv[nameIdx + 1] : null;
    process.exitCode = await selftest(n, deckArg, deckName);
    return;
  }
  if (argv[0] === '--host') {
    // --host "八月单"  或  --host --deck "CH-..."（卡组名与卡号二选一）
    const deckArg = parseDeckArg(argv);
    const maybeName = argv[1] && argv[1].indexOf('--') !== 0 ? argv[1] : null;
    await hostAndWait(deckArg ? null : maybeName, deckArg);
    return;
  }
  if (argv[0] === '--help' || argv[0] === '-h') {
    console.log(`用法：
  node tools/ai_opponent.js --host "八月单"                          AI 自己开房（房主），用公共卡组库里的卡组，等人加入
  node tools/ai_opponent.js --host --deck "CH-0001,AR-0007,..."      AI 自己开房，用命令行指定卡号
  node tools/ai_opponent.js <ROOM> [--deck "CH-0001,AR-0007,..."]   AI 加入房间陪打
  node tools/ai_opponent.js --selftest [回合数] [--deck "CH-..."]   双 AI 自测（默认 6 回合）
  node tools/ai_opponent.js --selftest [回合数] --deck-name "八月单"  双 AI 用公共卡组自测
环境变量：LYCEE_HOST（默认 http://127.0.0.1:8642）`);
    return;
  }

  const room = (argv[0] || '').toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(room)) {
    console.error('需要 4 位房间号。先在人 web 端建房，再运行：node tools/ai_opponent.js <ROOM>');
    console.error('或者用 --selftest 做无人值守自测。');
    process.exitCode = 2;
    return;
  }
  await joinAndPlay(room, parseDeckArg(argv));
}

main().catch((e) => { console.error('致命错误：', e.message); process.exitCode = 1; });
