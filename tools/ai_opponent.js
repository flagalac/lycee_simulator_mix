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
 *   LYCEE_TOKEN_MAX=200                最大动作数上限（防死循环；chain 的 declare/payCost/pass/resolve 同样计入）
 *   LYCEE_DEBUG_CHAIN=1                打印 chain 分支的等待/节流细节（排查卡顿用，默认关）
 *
 * 自动结算（v4）：AI 走服务端同一套 chain 状态机（docs/28 §3）——
 *   自己主阶段挑卡宣言（角色/场地带 slot，EV 无落点）→ 付费用 → 对方表态 → resolve；
 *   对方宣言时，手上还有 EV 就发一次 respond 对应（每条链至多一次），没有才 pass。
 *   后端还没有 chain 时会打印 `[chain] 后端未就绪，降级旧路径` 并退回老的「挑卡 → move」逻辑。
 *
 * v4.0 第三期（docs/31 §2，2026-12-10 规则更正）：
 *   · 一次 declare 只带一张（规则 0810）。角色不能带道具一起登场；道具等角色结算落场后，
 *     作为另一条 declare 用 `host=<场上角色实例 id>` 装备（规则 0814）。
 *   · `paid` 语义：`needsCost=false`（卡库 cost 为空）的宣言**不发** payCost（后端会拒）；
 *     要付费的仍一次付清。旧后端 items[] 上没有 needsCost 时按卡库 cost 自算（和后端同一套口径）。
 *   · `respond` 仍**只出 EV**：后端虽放开到 EV/IT/AR，但只有 EV 能靠卡号前缀 100% 判合法，
 *     拿 IT/AR 去对应会被 host 校验拒掉，反而白吃被拒计数。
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
/** 该卡破弃时产生的**成本点数**（EX 口径，2005 版规则 p12）。
 *  缺数据 / 非数字 → 0（缺数据不猜：绝不许静默按 1 点算），EX=0 的卡**不可用于支付任何成本**。 */
const exOf = (cid) => {
  const c = CARDS[cid];
  const e = c && c.ex !== undefined && c.ex !== null && Number.isFinite(Number(c.ex)) ? Math.trunc(Number(c.ex)) : 0;
  return e > 0 ? e : 0;
};

/* エリア「１枚まで」限制（服务端 P1 的 AI 侧同一判据）：
 * 卡面 eff 自带「このエリアは自分の場に１枚まで配置できる」的场地卡，自己场上只能有 1 枚。
 * 判据只认这句**原文精确包含**（不猜别的写法）—— 实测卡池 23 张 AR 命中。
 * ⚠️ AR-0160「天下一品武道会」/ AR-0085「介護」写的是「このエリアは場に１枚まで配置できる」
 *    （限双方合计 1 枚，不是「自分の場」），**不在**本条判据内，留给服务端/人工，AI 不擅自扩大。 */
const AREA_LIMIT_ONE_TEXT = 'このエリアは自分の場に１枚まで配置できる';
function areaLimitOne(cid) {
  const c = CARDS[cid];
  if (!c) return false;
  const eff = typeof c.eff === 'string' ? c.eff : '';
  return eff.indexOf(AREA_LIMIT_ONE_TEXT) >= 0;
}
/** 场上的场地卡（layer 缺失时按卡号前缀兜底）。 */
const areaLay = (c) => (c && (c.layer ? c.layer === 'area' : layerOf(c.c || '') === 'area'));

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
        catch (e) {
          // 服务端偶发空响应（php -S 单进程撞上别的进程写房间文件时会出现）。
          // 标记成可重试：读局面重试安全，发 op 绝不盲目重试（会重复执行）。
          const err = new Error(`非 JSON 响应 HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
          err.transient = true;
          return reject(err);
        }
        resolve({ status: res.statusCode, json: j });
      });
    });
    req.on('error', (e) => reject(new Error(`连接 ${HOST} 失败：${e.message}（先启动 php -S 127.0.0.1:8642 server/router.php）`)));
    req.setTimeout(10000, () => { req.destroy(new Error('请求超时')); });
    if (payload) req.write(payload);
    req.end();
  });
}

/** GET 版：空响应 / 网络抖动自动重试（幂等）。POST 仍走 call() 一次，绝不重复发 op。 */
async function callGet(pathAndQuery, tries) {
  const n = Math.max(1, tries || 3);
  let last;
  for (let k = 0; k < n; k++) {
    try { return await call('GET', pathAndQuery); }
    catch (e) {
      last = e;
      if (!e.transient) throw e;
      if (k + 1 < n) await sleep(300 * (k + 1));
    }
  }
  throw last;
}

/* ────────────────────────── 协议原语 ────────────────────────── *
 * 三条铁律（踩了就静默失效，见 docs/03 §6）：
 *  ① act 走 query（服务端只读 $_GET['act']）
 *  ② 成功判「无 err」，绝不用 !j.ok —— act=op/state 成功时是裸 state，没有 ok 字段
 *  ③ op 的 room/token 只放 body，不进 query（凭证不进 URL）
 */

async function createRoom(name, player, mode) {
  const body = { name, pass: '', player };
  if (mode === 'auto' || mode === 'manual') body.mode = mode;
  const r = await call('POST', '/server/api.php?act=create', body);
  if (r.json.err) throw new Error('建房失败：' + r.json.err);
  return r.json;   // { ok, room, seat, token }
}

async function joinRoom(room, player) {
  const r = await call('POST', '/server/api.php?act=join', { room, pass: '', player });
  if (r.json.err) throw new Error('加入失败：' + r.json.err);
  return r.json;   // { ok, room, seat, token }
}

/** 读局面。rev 相同返回 {same:true}。空响应/抖动自动重试（读是幂等的）。 */
async function fetchState(room, token, rev) {
  const q = `/server/api.php?act=state&room=${encodeURIComponent(room)}`
    + `&token=${encodeURIComponent(token)}&rev=${rev || 0}`;
  const r = await callGet(q, 3);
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

/* ────────────────────── chain 状态机（v4 自动结算 · 契约 docs/28 §3） ────────────────────── *
 * 真人前端和 AI 走同一套裁决：宣言 → 支付费用 → 询问对应 → 无对应才结算。
 * AI 在这个状态机里只做五件事：
 *   declare  在自己手牌里挑一张宣言（角色/场地带 slot、道具带 host、EV 固定进墓地）
 *   payCost  把自己那条链的费用逐张弃手牌付清（绝不用 op:'pay' —— 那是 [T] 代偿）
 *   respond  对应窗口里对方最后一条宣言成立时，用**手牌里的 EV** 顶一次（每条链至多一次）
 *   pass     对应窗口里自己有优先权、但没 EV 可对应时 pass 一次（幂等，绝不刷屏）
 *   resolve  window==='resolve' 且自己有优先权时让服务端结算（逆序与落卡都由服务端负责）
 * 空链 = chain:null → 完全走旧逻辑（不回归）。
 *
 * 降级：后端还没这 5 个 op 时，state 里根本没有 chain 键 —— 打印一行
 * `[chain] 后端未就绪，降级旧路径` 后永久退回旧路径，绝不因为「未知 op」
 * 被静默拒绝而空转（老后端对未知 op 不回 warn，只静默忽略，所以只能靠
 * 「键不存在 / 发了没变化」两个信号判断）。
 */

const CHAIN_OPS = ['declare', 'payCost', 'pass', 'respond', 'resolve'];

function hasChainKey(state) {
  return !!state && Object.prototype.hasOwnProperty.call(state, 'chain');
}

/** 一次性降级：返回 true 表示「这一拍刚降级」（只有第一次会打印）。 */
function degradeChain(ctx) {
  if (ctx.chainOk === false) return false;
  ctx.chainOk = false;
  console.log('[chain] 后端未就绪，降级旧路径');
  return true;
}

function isChainOps(ops) {
  return Array.isArray(ops) && ops.some((o) => o && CHAIN_OPS.indexOf(String(o.op)) >= 0);
}

/** 规则 0814：道具的目标必须是自己场上已登场、且还没装道具的角色。返回角色实例 id（0 = 没有）。 */
function freeEquipHost(field) {
  const busy = new Set(
    (field || []).filter((c) => c && layerOf(c.c || '') === 'item' && Number(c.host) > 0)
      .map((c) => Number(c.host))
  );
  for (const c of (field || [])) {
    if (!c || !(Number(c.i) > 0) || layerOf(c.c || '') !== 'char') continue;
    if (!busy.has(Number(c.i))) return Number(c.i);
  }
  return 0;
}

/**
 * 挑一张要宣言的卡，并按 docs/28 §3.1 的 dst 规则带好落点（Master 01:13 契约更新）：
 *   角色 / 场地 → 必须显式带 slot（服务端不带 slot 会用「第一个空格」兜底，那就绕过站位限制了）
 *   道具       → 带 host = 自己场上已登场角色的实例 id（规则 0814；不能随角色一起登场）
 *   EV(other)  → 不带落点，固定进墓地
 * 挑卡顺序沿用旧路径：角色 → 道具 → 场地 → EV（EV 旧路径本来就不出，放最后）。
 * 站位限制 / 同名过滤 / 逐卡付费三条能力仍由 freeAllowedCharSlot / VALIDATE.nameKey / planCost 判定。
 *
 * @returns {{card: object, ids: number[], body: object}|null}  null = 这一拍没有可宣言的牌
 */
function planDeclare(hand, field, chain, ctx, isAuto) {
  const tag = ctx.tag || 'AI';
  const done = ctx.declared || new Set();
  const banned = ctx.banned || new Set();          // 同一张卡连拒两次 → 本回合不再碰（防打转）
  const visible = (hand || []).filter(
    (c) => typeof c.c === 'string' && c.c && !done.has(String(c.i)) && !banned.has(String(c.i))
  );
  const costPlan = (c) => {
    const pc = planCost(hand, c);
    if (!pc.ok) console.log(`[${tag}] ${c.c} 宣言费用不足：${pc.detail}`);
    return pc;
  };
  const withCost = (body, pc) => {
    if (isAuto && pc && pc.pays && pc.pays.length) body.costIds = pc.pays.map((x) => x.i);
    return body;
  };
  const say = (c, extra) => console.log(`[${tag}] ${c.c} → declare${extra}`);
  // ① 角色：登场制限 + 同名过滤 + 付得起。规则 0810：一次只宣言这一张角色，不带道具。
  const onField = new Set(
    field.filter((c) => c.layer === 'char' && c.c).map((c) => VALIDATE.nameKey(c.c)).filter(Boolean)
  );
  const chars = visible.filter((c) => layerOf(c.c) === 'char')
    .filter((c) => { const k = VALIDATE.nameKey(c.c); return !k || !onField.has(k); });
  const ready = chars.filter((c) => Number(c.r || 0) === 0);
  for (const c of ready.concat(chars.filter((x) => Number(x.r || 0) !== 0))) {
    const slot = freeAllowedCharSlot(field, c.c);
    if (!slot) continue;                        // 允许格全满 → 这张不出，更不塞 AF
    const pc = costPlan(c);
    if (!pc.ok) continue;
    say(c, ` slot=${slot}`);
    return { card: c, ids: [c.i], body: withCost({ op: 'declare', ids: [c.i], slot }, pc) };
  }

  // ② 道具：目标只能是**已经登场的**自己角色（规则 0814）。chain 参数保留但不再用来找宿主。
  const items = visible.filter((c) => layerOf(c.c) === 'item');
  if (items.length) {
    const hostId = freeEquipHost(field);
    if (hostId > 0) {
      for (const c of items) {
        const pc = costPlan(c);
        if (!pc.ok) continue;
        say(c, ` host=#${hostId}`);
        return { card: c, ids: [c.i], body: withCost({ op: 'declare', ids: [c.i], host: hostId }, pc) };
      }
    }
  }

  // ③ 场地卡：格子允许即可（场地也必须显式带 slot —— 不带就由服务端兜底，会绕过格位占用判断）
  //    ＋「１枚まで」场地限制（服务端 P1 的 AI 侧）：自己场上已有同卡号（或同名）的 1 枚限制场地 → 跳过，
  //    免得发出去被服务端「このエリアは自分の場に１枚まで配置できる」拦掉白吃一次被拒。
  const areas = visible.filter((c) => layerOf(c.c) === 'area');
  if (areas.length) {
    const slot = freeAreaSlot(field);
    if (slot) {
      const areaOnField = field.filter((f) => areaLay(f));   // planDeclare 只拿到 field（AI 从不把卡放进横置区）
      const dupAreaLimit = (c) => {
        if (!areaLimitOne(c.c)) return false;
        const nm = CARDS[c.c] && CARDS[c.c].n;
        return areaOnField.some((f) => f.c === c.c || (nm && CARDS[f.c] && CARDS[f.c].n === nm));
      };
      for (const c of areas) {
        if (dupAreaLimit(c)) { console.log(`[${tag}] ${c.c} 跳过：自己场上已有「１枚まで」同名/同号场地`); continue; }
        const pc = costPlan(c);
        if (!pc.ok) continue;
        say(c, ` slot=${slot}`);
        return { card: c, ids: [c.i], body: withCost({ op: 'declare', ids: [c.i], slot }, pc) };
      }
    }
  }

  // ④ EV：固定进墓地，不带落点
  for (const c of visible.filter((x) => layerOf(x.c) === 'other')) {
    const pc = costPlan(c);
    if (!pc.ok) continue;
    say(c, '');
    return { card: c, ids: [c.i], body: withCost({ op: 'declare', ids: [c.i] }, pc) };
  }

  return null;
}

/**
 * 一条 chain item 的卡（契约 `cards[]`，旧后端只有 `i` / `card` 两个字段）。
 * 统一成一个数组给费用计算用 —— 现在一条恒为一张，保留兼容形状。
 */
function chipsOf(it) {
  if (it && Array.isArray(it.cards) && it.cards.length) {
    return it.cards.filter((c) => c && typeof c.c === 'string').map((c) => ({ c: c.c, i: c.i }));
  }
  if (!it) return [];
  return [{ c: it.card, i: it.i }];
}

/**
 * 这条宣言**要不要付费**（docs/31 §2.4：`needsCost = count(cost) > 0`，`paid = !needsCost`）。
 * 新后端会把 needsCost 写在 items[] 上，读了就用；旧后端没有这个字段，
 * 按卡库 cost 自算 —— 与后端同一套口径（同一个 web/cards.json），不是自创规则。
 */
function needsCostOf(it) {
  if (it && typeof it.needsCost === 'boolean') return it.needsCost;
  return chipsOf(it).some((c) => costOf(c.c).length > 0);
}

/**
 * 颜色配不上时的兜底付法：按**点数**凑够（EX 口径），属性不保证。
 * 注意：服务端**会**校验属性（costMatchError），所以这条路只在「属性其实对得上、
 * 只是 AI 上一轮没挑出来」时有用；属性真配不上时服务端照样会拒（这是预期行为，不是 bug）。
 * 至少要凑够 `need` 个点：EX=0 的卡贡献 0 点，跳过；每张卡的 ex 个点可以顶多点。
 */
function planCostForce(hand, chips) {
  const need = Math.max(1, (chips || []).reduce((s, c) => s + costOf(c.c).length, 0));
  const out = [];
  let points = 0;
  for (const c of (hand || [])) {
    if (points >= need) break;
    if (typeof c.c !== 'string' || !c.c) continue;
    if ((chips || []).some((x) => Number(x.i) === Number(c.i))) continue;
    const ex = exOf(c.c);
    if (ex <= 0) continue;                    // EX=0 / 缺 ex ⇒ 付不了任何成本
    out.push(c.i);
    points += ex;
  }
  return out;
}

/** 把一张手牌道具单独宣言，装到**已登场**的角色上（规则 0814；host = 角色实例 id）。 */
function planItemDeclare(hand, hostId, ctx, isAuto) {
  const done = ctx.declared || new Set();
  for (const c of (hand || [])) {
    if (typeof c.c !== 'string' || !c.c) continue;
    if (layerOf(c.c) !== 'item') continue;
    if (done.has(String(c.i))) continue;
    const pc = planCost(hand, c);
    if (!pc.ok) { console.log(`[${ctx.tag || 'AI'}] ${c.c} 宣言费用不足：${pc.detail}`); continue; }
    done.add(String(c.i));
    if (ctx.idToCid) ctx.idToCid.set(String(c.i), c.c);
    console.log(`[${ctx.tag || 'AI'}] ${c.c} → declare host=#${hostId}`);
    const body = { op: 'declare', ids: [c.i], host: hostId };
    if (isAuto && pc.pays && pc.pays.length) body.costIds = pc.pays.map((x) => x.i);
    return { card: c, ids: [c.i], body };
  }
  return null;
}

/**
 * chain===null 时自己开链：只有当前主阶段宣言权归自己（auto 模式看 turn.mainPri）才开。
 * 返回 undefined = 不开，交旧逻辑。
 */
function openChain(state, seat, ctx) {
  const turn = state.turn || {};
  const isAuto = state.mode === 'auto';
  const actor = isAuto ? String(turn.mainPri || turn.tp || '') : String(turn.tp || '');
  if (actor !== String(seat)) return undefined;
  if (String(turn.phase || '') !== 'main') return undefined;
  // auto 模式下 NTP 主阶段窗口不主动展开大链（仅由 TP 开链），交由 decideLegacy phaseNext 收口
  if (isAuto && String(turn.tp) !== String(seat)) return undefined;
  if ((ctx.declareN || 0) >= 12) return undefined;   // 硬上限：防状态机异常时无限宣言
  const mine = (state.zones || {})[seat] || {};
  const pick = planDeclare(mine.hand || [], mine.field || [], null, ctx, isAuto);
  if (!pick) return undefined;                       // 没牌 / 付不起 → 旧逻辑推进阶段
  markDeclared(ctx, pick);
  console.log(`[chain] declare ${pick.card.c}（开链）`);
  return [pick.body];
}

/** 记账：宣言过的卡本回合不再重复挑；同时留一份「实例 id → 卡号」给统计用。 */
function markDeclared(ctx, pick) {
  for (const id of (pick.ids || [pick.card.i])) {
    ctx.declared.add(String(id));
  }
  if (ctx.idToCid) ctx.idToCid.set(String(pick.card.i), pick.card.c);
  ctx.declareN = (ctx.declareN || 0) + 1;
}

/**
 * chain 分支。三种返回：
 *   ops 数组 → 发这些 op
 *   null     → 链还开着，但这一拍不该我动（等对方）→ 主循环轮询
 *   undefined→ 交给旧逻辑（空链 / 已降级 / 链里挑不出牌，需要推进阶段）
 */
function decideChain(state, seat, ctx) {
  if (ctx.chainOk === false) return undefined;
  if (!hasChainKey(state)) { degradeChain(ctx); return undefined; }
  ctx.chainOk = true;

  // 回合切换 → 清空「本回合已宣言过」的台账（防同一张卡被反复宣言）
  const turnNo = String(((state.turn || {}).no) || 0);
  if (ctx.turnNo !== turnNo) {
    ctx.turnNo = turnNo;
    ctx.declared = new Set();
    ctx.banned = new Set();
    ctx.declareN = 0;
    ctx.payTry = new Map();
    ctx.itemDeclared = false;
    ctx.passFallback = false;
  }

  const ch = state.chain;
  const chOpen = !!(ch && Array.isArray(ch.items));
  /* T-063：战斗进行中不开**新**链 —— 服务端 chainPrecheck 在 battle 非空时只放行
     事件卡(EV)/角色能力宣言，角色登场/道具/场地一律拒（规则 1850）。
     本 AI 的 planDeclare 优先挑角色/道具/场地，战斗里发出去只会白吃被拒。
     已开的链照旧走完（下面 ①~⑦），战斗动作交 decideBattle()。 */
  const inBattle = !!(state.battle && typeof state.battle === 'object');

  // 空链 = null：不挡旧路径，但 AI 自己可以「开链」（服务端 chainPrecheck 允许 chain===null 时 declare）
  if (!chOpen) {
    ctx.passTry = new Map();                   // 链关了 → 清 pass 重试台账，下一条链从头算
    ctx.respondTry = new Map();                // 同上：respond 的「每条链至多一次」台账跟着链走
    ctx.itemDeclared = false;                  // 新链可以再挂一张道具
    ctx.resolveN = 0;                          // 结算被拒的连击数也跟着链走
    ctx.passFallback = false;                  // 「结算被拒 → 退一步 pass」每条链只来一次
    if (inBattle) return undefined;            // 战斗中不主动开链 → 交 decideBattle
    return openChain(state, seat, ctx);
  }

  const items = ch.items;
  const win = String(ch.window || '');
  const isPri = String(ch.priority || '') === String(seat);
  const mine = (state.zones || {})[seat] || {};
  const hand = mine.hand || [];
  const field = mine.field || [];

  // ① 自己宣言了但没付清费用 → 逐卡付费（弃手牌）。付费与优先权无关，只有链主自己能付。
  //    ⚠️ needsCost=false 的宣言**绝不发** payCost：后端会当成「没有待付费用」拒掉，
  //    白吃一次被拒计数（docs/31 §2.4）。
  const unpaid = items.filter(
    (it) => String(it.seat) === String(seat) && it.paid !== true && needsCostOf(it)
  );
  if (unpaid.length) {
    const it = unpaid[unpaid.length - 1];      // 逆序结算，先把最晚宣言那条付清
    const chips = chipsOf(it);
    const pc = planCostMulti(hand, chips, []);
    const key = 'p' + String(it.seq);
    const tries = ctx.payTry.get(key) || 0;
    if (pc.ok && pc.pays.length && tries < 2) { // 付不动就退让，别在同一拍无限重试
      ctx.payTry.set(key, tries + 1);
      return [{ op: 'payCost', ids: pc.pays.map((c) => c.i) }];
    }
    /* 2027-01-01（D 域 · manual 死锁触发源 ②）：颜色配不上时的「按张数兜底强制付」只保留在 auto 路径
       （auto 的 costIds 原子支付路径一个字没改）。**manual 模式绝不强制付**：
       强制付必然被服务端 costMatchError 拒（「支付的属性不足」），而被拒的 payCost rev 不变、
       payTry 只在发成功时才 +1 → 旧写法会对同一条目反复重发同一批卡、刷一屏被拒警告，
       条目永远 paid=false → 链永久卡在 window='resolve'。保守取舍：manual 颜色配不上直接退让。 */
    if (!pc.ok && isAuto && tries < 2) {
      const force = planCostForce(hand, chips);
      if (force.length) {
        ctx.payTry.set(key, tries + 1);
        console.log(`[chain] 付费按颜色配不上（${pc.detail}），改按张数兜底付 ${force.length} 张`);
        return [{ op: 'payCost', ids: force }];
      }
    }
    if (!pc.ok && tries < 2) {
      ctx.payTry.set(key, 2);                  // 该条目本回合不再尝试（也免得每拍刷同一行日志）
      console.log(`[chain] 付费失败：${pc.detail}（${isAuto ? '退让' : 'manual 不强制付，退让'}，交给对应/结算流程）`);
    }
    // 走到这里说明「没费用可付 / 付不动」→ 继续看窗口，别把链卡在付费上
  }

  // ② resolve 窗口：逆序结算由服务端执行，有优先权就推一下
  if (win === 'resolve') {
    if (!isPri) return null;
    // 结算被拒（后端说「还有宣言没付清」）时的保命路径：①里的付费已经试过两轮，
    // 这里**不再反复刷 resolve**，改按重试键退一次 pass（后端若已开放在结算窗口放弃对应就直接生效），
    // 再不行就让位轮询 —— 宁可慢一拍，也不把整局卡在同一个被拒的 op 上。
    if ((ctx.resolveN || 0) >= 2) {
      if (!ctx.passFallback) {
        ctx.passFallback = true;
        console.log(`[chain] 结算已被拒 ${ctx.resolveN} 次，退让发一次 pass`);
        return [{ op: 'pass' }];
      }
      if (process.env.LYCEE_DEBUG_CHAIN) console.log(`[dbg ${ctx.tag}] 结算被拒 ${ctx.resolveN} 次，暂停重试`);
      return null;
    }
    return [{ op: 'resolve' }];
  }

  // ③ 不是我的优先权 → 等（主循环轮询），绝不抢发
  if (!isPri) {
    if (process.env.LYCEE_DEBUG_CHAIN) console.log(`[dbg ${ctx.tag}] 等：win=${win} pri=${ch.priority} seat=${seat} rev=${state.rev}`);
    return null;
  }

  const isAuto = state.mode === 'auto';

  // ④ declare 窗口（契约里 window==='declare' 只在空链出现；这里留一份以防服务端前置空链态）
  if (win === 'declare') {
    if (inBattle) return null;                 // 战斗中不新开宣言（规则 1850），等 decideBattle
    if (ctx.declareN >= 12) return undefined;  // 硬上限，剩下交给旧逻辑推进阶段
    const pick = planDeclare(hand, field, ch, ctx, isAuto);
    if (!pick) return undefined;                // 没牌 / 付不起 → 旧逻辑推进阶段
    markDeclared(ctx, pick);
    console.log(`[chain] declare ${pick.card.c}（宣言窗口）`);
    return [pick.body];
  }

  // ⑤ 对应窗口、有优先权时：仅在 manual 模式挂道具；auto 模式响应窗口只允许事件/能力对应，道具留在主阶段开链
  //    ⚠️ 战斗中道具不是可宣告的卡（服务端：「战斗中只能宣言事件卡或角色能力」）→ inBattle 时跳过
  if (!isAuto && !inBattle && win === 'response' && !ctx.itemDeclared) {
    const hostId = freeEquipHost(field);
    if (hostId > 0) {
      const pick = planItemDeclare(hand, hostId, ctx, isAuto);
      if (pick) { ctx.itemDeclared = true; return [pick.body]; }
    }
  }

  // ⑥ 对应窗口：手上有 EV（layer==='other'）就顶对方**最后一条**宣言一次（规则 1105）。
  if (win === 'response') {
    const chainKey = `${items[0].seat}#${items[0].i}#${items[0].seq}`;
    const lastIt = items[items.length - 1];
    const tries = ctx.respondTry.get(chainKey) || 0;
    const foeLast = !!lastIt && String(lastIt.seat) !== String(seat);
    if (foeLast && tries < 1) {                 // 上限 1 次：被拒也不再纠缠，直接落到下面的 pass
      const evs = hand.filter((c) => typeof c.c === 'string' && c.c && layerOf(c.c) === 'other');
      if (evs.length) {
        /* 2027-01-01（D 域 · manual 死锁触发源 ①）：旧写法是
             evs.find((c) => planCost(hand, c).ok) || (isAuto ? null : evs[0])
           manual 模式明知付不起仍拿 evs[0] 去 respond → 服务端收下这条宣言（manual 不预检颜色）
           → 费用永远付不上 → resolve 被「还有宣言没付清」拒 → 链永久卡在 window='resolve'。
           现在**两种模式同一口径**：只 respond 付得起的 EV（planCost 只算当前手牌，以它为准）；
           一张都付不起就不 respond，直接退到下面的 pass。 */
        const pick = evs.find((c) => planCost(hand, c).ok) || null;
        if (pick) {
          const pc = planCost(hand, pick);
          const body = { op: 'respond', ids: [pick.i] };
          if (isAuto && pc.ok && pc.pays.length) body.costIds = pc.pays.map((x) => x.i);
          ctx.respondTry.set(chainKey, tries + 1);
          console.log(`[chain] respond ${pick.c} 对应 P${lastIt.seat} 的 ${lastIt.card || '宣言'}（链 #${lastIt.seq} · items ${items.length}）`);
          return [body];
        }
      }
    }
  }

  // ⑦ response 窗口：轮到我看对方宣言 —— 没 EV 可对应 / 已经对应过 → pass。
  //    幂等靠**服务端记账**：自己那条 passes[seat] 已经是 true 就绝不再发（这是最准的
  //    「同一窗口只发一次」判据；比自己记代际可靠 —— 轮询可能跳过「链已关闭」那一帧）。
  //    另加一个重试上限：万一 pass 被拒（rev 不动），同一条链最多试 2 次，绝不刷屏。
  if (win === 'response') {
    const already = !!(ch.passes && ch.passes[seat] === true);
    const sig = `${items.length}:${items.map((it) => it.i).join(',')}:${win}`;
    const tries = ctx.passTry.get(sig) || 0;
    if (already || tries >= 2) {
      if (process.env.LYCEE_DEBUG_CHAIN) console.log(`[dbg ${ctx.tag}] 不再 pass（already=${already} tries=${tries}）`);
      return null;                             // 已 pass 过 / 被拒两次 → 等对方
    }
    ctx.passTry.set(sig, tries + 1);
    console.log(`[chain] pass（窗口 ${win} · items ${items.length}）`);
    return [{ op: 'pass' }];
  }

  return undefined;                            // 未知窗口：不猜，交旧逻辑
}

/* T-058：auto 模式待选目标（state.selection）自动应答（支持 kind='card' 与 T-049 kind='slot' mode='col'） */
function decideSelection(state, seat) {
  const sel = state && state.selection;
  if (!sel || typeof sel !== 'object') return undefined;
  if (String(sel.seat) !== String(seat)) return null;   // 等对方选完
  const cands = Array.isArray(sel.candidates) ? sel.candidates : [];
  if (!cands.length) return null;
  if (sel.kind === 'slot' && sel.mode === 'col') {
    const pick = cands.find((c) => Number(c && c.count) > 0) || cands[0];
    return [{ op: 'selectTarget', cols: [Number(pick.col)] }];
  }
  const need = Math.max(1, Number(sel.count) || 1);
  const ids = cands.slice(0, need).map((c) => Number(c.i)).filter((n) => Number.isFinite(n) && n > 0);
  return ids.length ? [{ op: 'selectTarget', ids }] : null;
}

/* T-058：auto 模式回合开始重置确认（state.turn.pending）自动应答 */
function decidePending(state, seat) {
  const pd = state && state.turn && state.turn.pending;
  if (!pd || typeof pd !== 'object') return undefined;
  if (String(pd.seat) !== String(seat)) return null;    // 等 TP 处理重置确认
  if (pd.type === 'wakeup') return [{ op: 'wakeupAll' }];
  if (pd.type === 'partial') return [{ op: 'wakeupDone' }];
  return null;
}

/* ────────────────────── T-063：战斗最小不卡死闭环（只读服务端 battle 结构） ────────────────────── *
 * 服务端契约（server/api.php battleOf / case attack·defend·battlePass·battleResolve·battleDamage）：
 *   battle = { a: 攻击者实例id, d: 防御者实例id|0, seat: 攻方座位,
 *              ph: 'defend'|'battle'|'result'|'damage', pri: 该谁表态(宣言优先权),
 *              passes?: {1,2}, pendingDmg?: int }
 *   attack        → ph='defend', pri = 守方（chainSeat(seat)）
 *   defend(ids=[i]) → ph='battle'；defend(ids=[]) = 不指定（直接打牌库）
 *   battlePass    → 双方都 pass ⇒ ph='result'，pri = 最后 pass 的一方（否则 pri 交给对方）
 *   battleResolve → 守方有盾且有未表态伤害 ⇒ ph='damage' + pendingDmg（守方用 battleDamage 逐点表态）
 *   battlePass 在 chain 非空时**必被拒**（S4 闸门）→ 战斗里嵌套的链必须先走完。
 * 本函数只做「轮到自己时把该按的按钮按掉」，不做任何战术判断（不猜）。
 */
const SAME_COL = { G: 'J', H: 'K', I: 'L', J: 'G', K: 'H', L: 'I' };
// T-068：支援主要素必须与参战角色相邻（与服务端 supportAdjacentSlots 同表）。
const SUP_ADJ = {
  G: ['H', 'J'], H: ['G', 'I', 'K'], I: ['H', 'L'],
  J: ['G', 'K'], K: ['H', 'J', 'L'], L: ['I', 'K'],
};

/**
 * T-068：战斗中（ph==='battle' 且 pri===seat）挑选 1 名邻接未行动友军执行サポート。
 * 规则与收益守门：
 *  - 守方未指定防御者（b.d === 0）时不支援（打牌库用原始 DMG，加 AP 无收益）。
 *  - 仅支援己方参战角色（攻方→b.a，守方→b.d），且每场战斗至多支援 1 次（ctx.sup 按战斗指纹记账，防死循环）。
 *  - 仅当当前原始对比不占优时支援（攻方 AP <= 对方 DP；守方 DP < 对方 AP），或任一数值缺失时不盲目横置。
 *  - 候选须满足：己方场上 char、与参战角色邻接、非参战角色自身、r!==1、!dn、SP > 0。
 */
function planBattleSupport(state, seat, b, ctx) {
  ctx = ctx || {};
  if (Number(b.d || 0) <= 0) return null;
  const atkSeat = String(b.seat || '');
  const defSeat = atkSeat === '1' ? '2' : '1';
  const isAtk = String(seat) === atkSeat;
  const myPartId = isAtk ? Number(b.a || 0) : Number(b.d || 0);
  const oppPartId = isAtk ? Number(b.d || 0) : Number(b.a || 0);
  if (myPartId <= 0 || oppPartId <= 0) return null;

  const bKey = `${b.seat}:${b.a}:${b.d}:${(state.turn && state.turn.no) || 0}`;
  if (!ctx.sup) ctx.sup = new Set();
  if (ctx.sup.has(bKey)) return null;

  const zones = state.zones || {};
  const myField = (zones[seat] && zones[seat].field) || [];
  const oppField = (zones[isAtk ? defSeat : atkSeat] && zones[isAtk ? defSeat : atkSeat].field) || [];
  const myPart = myField.find((c) => Number(c.i) === myPartId);
  const oppPart = oppField.find((c) => Number(c.i) === oppPartId);
  if (!myPart || !oppPart) return null;

  // 优先读服务端公开派生 bs，缺省退回卡面原始值
  const effStat = (c, k) => (c.bs && Number.isFinite(Number(c.bs[k]))) ? Number(c.bs[k]) : baseStatOf(c.c, k);
  const needBoost = isAtk
    ? (effStat(myPart, 'ap') <= effStat(oppPart, 'dp'))
    : (effStat(myPart, 'dp') < effStat(oppPart, 'ap'));
  if (!needBoost) return null;

  const adjSlots = SUP_ADJ[String(myPart.slot || '')] || [];
  const cands = myField.filter((c) => c
    && layerOf(c.c || '') === 'char'
    && Number(c.i) !== myPartId
    && adjSlots.includes(String(c.slot || ''))
    && Number(c.r || 0) !== 1
    && !c.dn
    && effStat(c, 'sp') > 0);
  if (!cands.length) return null;

  cands.sort((x, y) => effStat(y, 'sp') - effStat(x, 'sp'));
  const pick = cands[0];
  ctx.sup.add(bKey);
  console.log(`[${ctx.tag || 'AI'}] 战斗支援 ${pick.c}#${pick.i}@${pick.slot}（SP${effStat(pick, 'sp')}）→ #${myPartId}`);
  return [{ op: 'ability', ids: [Number(pick.i), myPartId], name: 'サポーター' }];
}

/** 这张场上卡是否带 noBattle 禁止标记（只读客户端可见字段；与服务端 hasForbid 同形状：fb[].f）。
 *  取不到的派生源（同列/全体光环类）不猜 —— 宁可被服务端拒一次，也不在这里自创规则。 */
function hasNoBattleTag(card, field) {
  if (!card) return false;
  if (Array.isArray(card.fb)) {
    for (const fb of card.fb) {
      if (fb && typeof fb === 'object' && String(fb.f || '') === 'noBattle') return true;
      if (typeof fb === 'string' && fb === 'noBattle') return true;
    }
  }
  // 与服务端白名单同源的小集合：道具 IT-0231「植物状態」/ 同格エリア AR-0011「安眠」·AR-0061「氷結」
  for (const it of itemsOf(field, Number(card.i) || 0)) if (it && it.c === 'IT-0231') return true;
  for (const a of (field || [])) {
    if (!a || !areaLay(a)) continue;
    if (String(a.slot || '') !== String(card.slot || '')) continue;
    if (a.c === 'AR-0011' || a.c === 'AR-0061') return true;
  }
  return false;
}

/** 卡面原始值（DP / AP）。缺数据 → NaN（调用方按「不知道」处理，不默认成 0）。 */
function baseStatOf(cid, key) {
  const c = CARDS[cid];
  if (!c || c[key] === null || c[key] === undefined) return NaN;
  const n = Number(c[key]);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * 战斗状态机一拍。返回：
 *   ops数组 → 发这些 op   ·  null → 战斗中但这一拍不该我动（等对方 / 等链走完）
 *   undefined → 当前没有战斗（交 decideLegacy）
 */
function decideBattle(state, seat, ctx) {
  const b = state && state.battle;
  if (!b || typeof b !== 'object') return undefined;          // battle==null → 交后续
  const tag = (ctx && ctx.tag) || 'AI';
  const ph = String(b.ph || '');
  const atkSeat = String(b.seat || '');
  const defSeat = atkSeat === '1' ? '2' : '1';
  const pri = String(b.pri || '');
  const zones = state.zones || {};
  const mine = zones[seat] || {};
  const field = mine.field || [];

  // 战斗中嵌套的 chain 必须先走完：服务端 battlePass 在 chain 非空时直接拒（S4 闸门）。
  // 正常情况下链已经由 decideChain 处理掉了，这里只作兜底（等，不抢发）。
  if (state.chain && Array.isArray(state.chain.items) && state.chain.items.length) return null;

  if (ph === 'defend') {
    // 只有守方（非攻方座位）且表态权（pri）在我时才动
    if (pri !== String(seat) || String(seat) === atkSeat) return null;
    const atkCard = ((zones[atkSeat] || {}).field || []).find((c) => Number(c.i) === Number(b.a)) || null;
    // T-068：サイドアタック 会在 battle.col 写进被指定的相邻列（J/K/L）；优先读它，缺省按同列映射。
    const col = (typeof b.col === 'string' && DF.includes(b.col))
      ? b.col
      : (atkCard ? (SAME_COL[String(atkCard.slot || '')] || '') : '');
    if (!col) return null;                                    // 攻击者不在场/格位异常：不猜，等
    const allow = DF.includes(col) ? col : '';                // 同列映射到 DF 格（battleSameCol ↔ battleIsAF）
    if (!allow) return null;
    const legal = field.filter((c) => c
      && layerOf(c.c || '') === 'char'
      && String(c.slot || '') === allow                    // 同列 + 在自己 DF（battleDefendCheck）
      && Number(c.r || 0) !== 1                            // 未行动
      && !c.dn                                              // 没有ダウン标记
      && !hasNoBattleTag(c, field));
    const dpOf = (c) => baseStatOf(c.c, 'dp');
    const apAtk = baseStatOf(String(atkCard.c || ''), 'ap');
    const ranked = legal.slice().sort((x, y) => (dpOf(y) - dpOf(x)) || 0);   // DP 最高在前
    const safe = Number.isFinite(apAtk) ? ranked.filter((c) => dpOf(c) >= apAtk) : [];
    const pick = safe[0] || ranked[0] || null;
    if (!pick) {
      console.log(`[${tag}] defend 不指定（同列 ${allow} 无合法防御者）`);
      return [{ op: 'defend', ids: [] }];
    }
    const lose = Number.isFinite(apAtk) && dpOf(pick) < apAtk;
    console.log(`[${tag}] defend 指定 ${pick.c}#${pick.i}@${pick.slot}` +
      `（DP${Number.isFinite(dpOf(pick)) ? dpOf(pick) : '?'} vs 攻方 AP${Number.isFinite(apAtk) ? apAtk : '?'}）` +
      (lose ? ' · 挡不住（指定防御者后本次不掉牌库，故仍指定）' : ' · 不亏'));
    return [{ op: 'defend', ids: [Number(pick.i)] }];
  }

  if (ph === 'battle') {
    if (pri !== String(seat)) return null;
    const supOps = planBattleSupport(state, seat, b, ctx);
    if (supOps) return supOps;
    return [{ op: 'battlePass' }];                            // 结束自己在「バトル中宣言タイミング」的表态
  }

  if (ph === 'result') {
    if (pri !== String(seat)) return null;
    return [{ op: 'battleResolve' }];                         // 结算（服务端只验 ph==='result'）
  }

  if (ph === 'damage') {
    if (String(seat) !== defSeat) return null;                // 承伤方 = 攻方的对面座位（battleDamageCheck）
    const shields = Array.isArray(mine.shield) ? mine.shield.length : 0;
    // 服务端 damageDiscard：有盾且 via!=='shield' 会返回 ask（不推进）→ 有盾必须先用盾
    const via = shields > 0 ? 'shield' : 'deck';
    return [{ op: 'battleDamage', via, times: 1 }];
  }

  return null;                                                // 未知相位：不猜，等
}

/** 主动攻击（只 auto 模式）：己方主阶段 + TP 是我 + 链空 + 战斗空 → 挑一个可攻击的己方 AF 角色。
 *  条件逐条对齐服务端 battleAttackCheck()：layer=char、slot ∈ AF(G/H/I)、r!==1、无 noBattle、
 *  未受登場回合限制（jt / et）；拿不准的字段（如アグレッシブ 解除登场限制）一律保守跳过。
 *  每回合每座位**最多主动攻击 1 次**（ctx.atk 台账按 turn.no 分代）。 */
function planAttack(state, seat, ctx) {
  const turn = state.turn || {};
  const turnNo = String(turn.no || 0);
  if (!ctx.atk) ctx.atk = { turnNo: null, done: false, ban: new Set() };
  if (ctx.atk.turnNo !== turnNo) { ctx.atk.turnNo = turnNo; ctx.atk.done = false; ctx.atk.ban = new Set(); }
  if (ctx.atk.done) return null;
  if (state.battle) return null;
  if (state.chain && Array.isArray(state.chain.items) && state.chain.items.length) return null;
  if (String(turn.tp || '') !== String(seat)) return null;
  if (String(turn.phase || '') !== 'main') return null;
  const field = (((state.zones || {})[seat]) || {}).field || [];
  const cands = field.filter((c) => c
    && layerOf(c.c || '') === 'char'
    && AF.includes(String(c.slot || ''))                 // 只有前卫（AF）能攻击
    && Number(c.r || 0) !== 1                            // 未行动
    && !c.dn
    && !c.jt && !c.et                                    // 登場回合限制（不猜アグレッシブ 的解除）
    && !ctx.atk.ban.has(String(c.i))
    && !hasNoBattleTag(c, field));
  if (!cands.length) return null;
  const pick = cands.slice().sort((x, y) => (baseStatOf(y.c, 'ap') - baseStatOf(x.c, 'ap')) || 0)[0];
  ctx.atk.done = true;                                   // 每回合最多主动攻击 1 次（无论是否被服务端接受）
  console.log(`[${ctx.tag || 'AI'}] 主动攻击 ${pick.c}#${pick.i}@${pick.slot}` +
    `（AP${Number.isFinite(baseStatOf(pick.c, 'ap')) ? baseStatOf(pick.c, 'ap') : '?'}）`);
  return [{ op: 'attack', ids: [Number(pick.i)] }];
}

/**
 * 根据局面给出「这一拍要发的 ops」。返回 null 表示「没我的事，等」。
 * 只做桌面动作，不判胜负。
 * @param {object} ctx 每座位的可变上下文（tag / chain 台账 / 节流键）
 */
function decide(state, seat, ctx) {
  // ① 猜拳：first 未定（0）且我还没出过手
  const first = Number(state.first || 0);
  const jk = state.janken || {};
  if (first === 0 && (jk[seat] === null || jk[seat] === undefined)) {
    return [{ op: 'janken', choice: 1 + Math.floor(Math.random() * 3) }];
  }
  if (first === 0) return null;   // 已出手，等对方

  // ①b T-058：目标选择挂起（selection）最高优先，任何一方都不能跳过它推进状态
  const selOps = decideSelection(state, seat);
  if (selOps !== undefined) return selOps;

  // ①c T-058：回合开始重置确认（turn.pending），auto 模式下必须先结清才能进 main 或 turnPass
  const pendOps = decidePending(state, seat);
  if (pendOps !== undefined) return pendOps;

  // ② 自动结算链（对方宣言时我可能不是回合玩家，所以必须放在「是不是我的回合」之前）
  const chainOps = decideChain(state, seat, ctx);
  if (chainOps !== undefined) return chainOps;

  // ②b T-063 战斗（排在 chain 之后：战斗中嵌套的链必须先走完，服务端 battlePass 在 chain 非空时会拒）
  const battleOps = decideBattle(state, seat, ctx);
  if (battleOps !== undefined) return battleOps;

  // ③ 空链 → 阶段推进 / 结束手牌调整 / 旧手动路径
  return decideLegacy(state, seat, ctx);
}

/** 旧的「挑卡 → move 到 field」路径，以及 auto 模式下空链时的阶段推进与结束手牌调整。 */
function decideLegacy(state, seat, ctx) {
  const tag = (ctx && ctx.tag) || 'AI';
  const turn = state.turn || {};
  const isAuto = state.mode === 'auto';
  const phase = String(turn.phase || 'start');

  // T-058：auto 模式主阶段双边窗口（规则 0522）—— TP 结束宣言后 mainPri 交给 NTP，须由 NTP 发 phaseNext 收口
  if (isAuto && phase === 'main' && String(turn.tp) !== String(seat)) {
    if (String(turn.mainPri || '') === String(seat)) return [{ op: 'phaseNext' }];
    return null;
  }

  // 不是我的回合
  if (String(turn.tp) !== String(seat)) return null;

  const mine = (state.zones || {})[seat] || {};
  const hand = mine.hand || [];
  const field = mine.field || [];

  if (phase === 'start') {
    if (!turn.drawn) return [{ op: 'warmup' }];        // 开始阶段强制抽牌（一回合一次，服务端把关）
    return [{ op: 'phaseNext' }];                       // start → main
  }

  if (phase === 'main') {
    // auto 模式下手牌登场走 chain declare（已在 openChain 尝试），此处只推进阶段，绝不走被拒的 move→field
    if (!isAuto) {
      const ops = planMoves(hand, field, tag);
      if (ops.length) return ops;
    }
    if (isAuto && String(turn.mainPri || turn.tp) !== String(seat)) return null;
    // T-063：出完牌（openChain 挑不出可宣言的卡）后，auto 模式主动发起一次攻击（每回合最多 1 次）
    if (isAuto) {
      const atkOps = planAttack(state, seat, ctx);
      if (atkOps) return atkOps;
      const why = ctx.atk && ctx.atk.done ? '（本回合已攻击过）' : '（无可攻击的己方 AF 角色）';
      if (process.env.LYCEE_DEBUG_CHAIN) console.log(`[dbg ${tag}] 不攻击 ${why}`);
    }
    return [{ op: 'phaseNext' }];                        // 出完了 / 都付不起 → end（或交 mainPri 给 NTP）
  }

  if (phase === 'end') {
    if (hand.length > 7) {
      const excess = hand.length - 7;
      const dropIds = hand.slice(-excess).map((c) => Number(c.i)).filter((n) => Number.isFinite(n) && n > 0);
      if (dropIds.length === excess) return [{ op: 'handAdjust', ids: dropIds }];
    }
    return [{ op: 'turnPass' }];                        // 交棒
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
 *
 * chain 模式（v4 自动结算）只需要「挑哪张 + 落在哪个格 + 付哪几张」，
 * 所以挑卡逻辑抽成 pickMove()（返回 {pick, slot, pays}），旧路径 planMoves() 直接用它，
 * 两条路径共用一套，三条能力（站位限制 / 同名过滤 / 逐卡付费）不会走岔。
 */
/** 旧的「出牌就结束」路径：弃支付 → move 到 field。chain 关闭时走这里。 */
function planMoves(hand, field, tag) {
  const m = pickMove(hand, field, tag);
  if (!m) return [];
  return m.pays
    .map((c) => ({ op: 'move', ids: [c.i], zone: 'trash' }))
    .concat([{ op: 'move', ids: [m.pick.i], zone: 'field', slot: m.slot }]);
}

/** 挑卡主体：返回 {pick, slot, pays} 或 null。 */
function pickMove(hand, field, tag) {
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
      const m = tryPick(hand, [pick], slot, note);
      if (m) return m;
    }
  }

  // ② 道具：必须落到「有角色且未装备」的格，否则会被当破棄处理
  const items = visible.filter((c) => layerOf(c.c) === 'item');
  if (items.length) {
    const slot = freeItemSlot(field);
    if (slot) {
      const m = tryPick(hand, items, slot, note);
      if (m) return m;
    }
  }

  // ③ 场地卡：空格或已有角色的格都可以（场地不归角色，平行一格）
  const areas = visible.filter((c) => layerOf(c.c) === 'area')
    .filter((c) => !(areaLimitOne(c.c) && (field || []).some((f) => areaLay(f) && f.c === c.c)));
  if (areas.length) {
    const slot = freeAreaSlot(field);
    if (slot) {
      const m = tryPick(hand, areas, slot, note);
      if (m) return m;
    }
  }

  return null;
}

/* ───────────────── 费用匹配（EX 口径）辅助 ─────────────────
 * 需求符号归一：卡库用 'Star'（無属性），旧口径代码里出现过 'None' —— 同一个意思。 */
const costSym = (s) => (s === 'None' ? 'Star' : String(s));

/** 从 arr 里取 k 个元素的组合（惰性枚举）。 */
function* combinations(arr, k) {
  const n = arr.length;
  if (k > n || k <= 0) return;
  const idx = Array.from({ length: k }, (_, i) => i);
  for (;;) {
    yield idx.map(i => arr[i]);
    let i = k - 1;
    while (i >= 0 && idx[i] === n - k + i) i--;
    if (i < 0) return;
    idx[i]++;
    for (let j = i + 1; j < k; j++) idx[j] = idx[j - 1] + 1;
  }
}

/**
 * 这组支付卡能不能付清 need（need = 属性符号数组，每符号 1 点）。
 * **与服务端 server/api.php 的 costMatchError 同一套图**（源→卡(ex)→需求属性(∞)→汇点(need_X)），
 * 所以「AI 挑的卡」与「服务端认的卡」永远是同一套口径。
 * ⚠️ Star（無属性）需求是**需求侧通配**（任何属性的点都能满足）；支付侧的 Star 卡不接普通属性需求。
 */
function costFeasible(cards, need) {
  const needCount = new Map();
  for (const s of need) needCount.set(s, (needCount.get(s) || 0) + 1);
  let needTotal = 0;
  for (const n of needCount.values()) needTotal += n;
  if (!needTotal) return true;
  const usable = [];
  for (const c of cards) {
    const ex = exOf(c.c);
    const attrs = Array.from(new Set(attrsOf(c.c).map(String).filter(Boolean)));
    if (ex <= 0 || !attrs.length) continue;
    usable.push({ ex, attrs });
  }
  if (!usable.length) return false;
  const demands = Array.from(needCount.keys());
  const dIdx = new Map();
  demands.forEach((d, i) => dIdx.set(d, 1 + usable.length + i));
  const n = 1 + usable.length + demands.length + 1;
  const sink = n - 1;
  const cap = [];
  for (let i = 0; i < n; i++) cap.push(new Array(n).fill(0));
  const INF = 1000000;
  usable.forEach((c, i) => {
    cap[0][1 + i] = c.ex;
    for (const a of c.attrs) if (dIdx.has(a)) cap[1 + i][dIdx.get(a)] = INF;
    if (dIdx.has('Star')) cap[1 + i][dIdx.get('Star')] = INF;
  });
  for (const d of demands) cap[dIdx.get(d)][sink] = needCount.get(d);
  // Edmonds-Karp（矩阵版，规模极小）
  let flow = 0;
  for (;;) {
    const prev = new Array(n).fill(-1);
    prev[0] = 0;
    const q = [0];
    while (q.length && prev[sink] < 0) {
      const u = q.shift();
      for (let v = 0; v < n; v++) {
        if (prev[v] >= 0 || cap[u][v] <= 0) continue;
        prev[v] = u;
        q.push(v);
      }
    }
    if (prev[sink] < 0) break;
    let df = Infinity;
    for (let v = sink; v !== 0; v = prev[v]) df = Math.min(df, cap[prev[v]][v]);
    for (let v = sink; v !== 0; v = prev[v]) {
      const w = prev[v];
      cap[w][v] -= df;
      cap[v][w] += df;
    }
    flow += df;
  }
  return flow >= needTotal;
}

/**
 * 单张的登场费用：内部转发 planCostMulti —— **一套配对逻辑**，不许两份。
 * （两份的话迟早出现「挑卡时说付得起、付费时配不上」的裂缝。）
 * @returns {{pays: object[], ok: boolean, detail: string}}
 */
function planCost(hand, chip) {
  return planCostMulti(hand, [{ c: chip.c, i: chip.i }], []);
}

/**
 * 一条宣言（现在恒为一张卡）的费用匹配；多张入参只为兼容旧 cards[] 形状。
 *
 * ⚠️ **EX 口径**（2005 版规则 p12「支払われるコストの量は破棄するカードのEXの値です」）：
 *   支付一张手牌产生的成本点数 = 该卡 **ex** 值（不是「每个属性符号各 1 点」），
 *   属性 = 该卡 a[] 的**全部**，而且**点可以拆到多个属性**（一张 EX=2 的 a=[雪,月] 能付 1雪+1月）。
 *   ⇒ 这不是「每个符号挑一张卡」的贪心能表达的，而是**分配问题**：
 *     下面用与服务端 costMatchError **同一套最大流判据**挑卡，
 *     免得出现「挑卡时说付得起、付费时被服务端拒」的裂缝。
 *   EX=0 / 缺 ex 的卡**不可用于支付任何成本**（缺数据不猜）。
 * 选卡偏好：**余量最小**优先，其次张数最少（EX 口径下一张卡能顶多点，少烧牌）。
 * @param {object[]} hand
 * @param {{c: string, i?: number}[]} chips 本次宣言的卡（按 cards[] 口径，可多张）
 * @param {number[]} excludeIds 额外不能当费用用的实例 id
 * @returns {{pays: object[], ok: boolean, detail: string}}
 */
function planCostMulti(hand, chips, excludeIds) {
  const need = [];
  for (const c of (chips || [])) if (c && c.c) for (const s of costOf(c.c)) need.push(costSym(s));
  if (!need.length) return { pays: [], ok: true, detail: '免费' };

  const skip = new Set();
  for (const c of (chips || [])) skip.add(Number(c.i));
  for (const id of (excludeIds || [])) skip.add(Number(id));
  const pool = (hand || []).filter(
    (c) => typeof c.c === 'string' && c.c && !skip.has(Number(c.i))
  );
  // 候选：ex ≥ 1（EX=0 付不了任何成本）+ 有属性（没属性就没有可支付的成本）
  const cands = pool.filter(c => exOf(c.c) > 0 && attrsOf(c.c).length > 0);
  const needTotal = need.length;
  const tally = new Map();
  for (const s of need) tally.set(s, (tally.get(s) || 0) + 1);
  const fmt = Array.from(tally).map(([s, n]) => `${s}×${n}`).join('+');
  if (!cands.length) {
    return { pays: [], ok: false, detail: `没有能付的牌（需要 ${fmt}，共 ${needTotal} 点）` };
  }

  // 枚举候选子集，按「余量最小 → 张数最少」选一组能付清的
  let best = null;
  let budget = 20000;                      // 组合数上限：AI 每拍都要快，别把回合卡住
  const maxK = Math.min(cands.length, Math.max(1, needTotal));
  outer:
  for (let k = 1; k <= maxK; k++) {
    for (const combo of combinations(cands, k)) {
      if (budget-- <= 0) break outer;
      if (!costFeasible(combo, need)) continue;
      const points = combo.reduce((s, c) => s + exOf(c.c), 0);
      const waste = points - needTotal;
      if (!best || waste < best.waste || (waste === best.waste && k < best.combo.length)) {
        best = { combo, waste, points };
      }
      if (waste === 0) break outer;        // 余量 0 = 最优解，别再看更多张
    }
  }
  if (!best) {
    return { pays: [], ok: false, detail: `点数不足（需要 ${fmt}，共 ${needTotal} 点）` };
  }
  return {
    pays: best.combo,
    ok: true,
    detail: `支付 ${best.combo.length} 张（${fmt}；${best.points}/${needTotal} 点，余 ${best.waste}）`
  };
}

/**
 * 依次试同一层的候选卡：付得起就返回 {pick, slot, pays}，全都付不起返回 null。
 * chain 模式只用 pays 去发 payCost，旧路径用 pays 去发 move→trash。
 */
function tryPick(hand, cands, slot, note) {
  for (const pick of cands) {
    const pc = planCost(hand, pick);
    note(pick, pc.detail);
    if (!pc.ok) continue;
    return { pick, slot, pays: pc.pays };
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

/** 验收用：检查某座位场上是否同时存在同名 / コンバージョン同名的角色。
 *  2027-01-01（服务端 P1 的 AI 侧）：同时审计场地卡的「１枚まで」限制 —— 卡面 eff 精确包含
 *  「このエリアは自分の場に１枚まで配置できる」（卡池 23 张 AR）的场地，自己场上已有同卡号第 2 张即违规。 */
function auditSameName(state, seat) {
  const mine = (((state || {}).zones || {})[seat]) || {};
  const field = mine.field || [];
  // 与服务端 sameNameDeny / areaLimitDupDeny 同口径：field 与横置区(TAPPED='tapped')都算「场上」
  const all = field.concat(Array.isArray(mine.tapped) ? mine.tapped : []);
  const seen = new Map();
  const areaSeen = new Map();
  const bad = [];
  for (const c of all) {
    if (!c || !c.c) continue;
    if (areaLay(c)) {
      if (!areaLimitOne(c.c)) continue;
      if (areaSeen.has(c.c)) bad.push(`${c.c} 场地重复（「１枚まで」限制：已有 ${areaSeen.get(c.c)}）`);
      else areaSeen.set(c.c, c.c);
      continue;
    }
    if (c.layer !== 'char') continue;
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
  let rejected = 0;          // 被服务端 warn 拒掉的 op 条数（验收要 ≤ 3）
  let netFails = 0;          // 连续读局面失败次数（>12 优雅停机）
  let chainHits = { declare: 0, payCost: 0, pass: 0, respond: 0, resolve: 0 };
  let battleHits = { attack: 0, defend: 0, battlePass: 0, battleResolve: 0, battleDamage: 0 };  // T-063 战斗动作计数
  let batchN = 0;              // 「一条 declare 带多张」成功了几次（验收要看这个 > 0）
  const costSeqs = new Set();  // 自己宣言里 needsCost=true 的 seq（付费次数不得多于它）

  /* 每座位的可变上下文：chain 台账 + pass/respond 重试台账 + 降级标记。
   * chainOk: undefined=还没判过 / true=后端有 chain / false=已降级走旧路径
   * atk: 主动攻击台账（按 turn.no 分代；done=本回合已尝试过 / ban=被服务端拒过的角色实例 id） */
  const ctx = {
    tag,
    seat,
    chainOk: undefined,
    turnNo: null,
    declared: new Set(),
    declareN: 0,
    payTry: new Map(),
    passTry: new Map(),
    respondTry: new Map(),
    atk: { turnNo: null, done: false, ban: new Set() },
  };

  const log = (...a) => console.log(`[${tag}]`, ...a);

  // 自装卡组：只有自己座位牌堆为空时才装（别人已用 dstSeat 装过就别覆盖）
  try {
    const s0 = await fetchState(room, token, 0);
    if (!s0.same) { state = s0; rev = s0.rev; }
  } catch (e) {
    log(`首次读局面失败（忽略，进主循环重试）：${e.message}`);
  }
  const deckCnt = ((state && state.zones && state.zones[seat] && state.zones[seat].deck) || []).length;
  if (deck && deck.length && deckCnt === 0) {
    const r = await sendOps(room, token, [{ op: 'init', cards: deck }]);
    state = r; rev = r.rev;
    log(`装载卡组 ${deck.length} 张`);
  }

  while (actions < MAX_ACTIONS) {
    if (!state) {
      let s;
      try {
        s = await fetchState(room, token, rev);
        netFails = 0;
      } catch (e) {
        // 服务端偶发空响应 / 抖动：重试有上限，超了就优雅停机 —— 绝不让整个进程崩掉
        netFails++;
        log(`读局面失败（第 ${netFails} 次）：${e.message}`);
        if (netFails > 12) {
          log('服务端持续无响应，本座位停机（不崩）');
          return { ok: false, actions, rejected, chainHits, battleHits, batchN, costN: costSeqs.size, netFail: true };
        }
        await sleep(POLL_MS);
        continue;
      }
      if (s.same) { await sleep(POLL_MS); continue; }
      state = s; rev = s.rev;
    }

    // 终局判定：回合数到达上限就收手
    const turnNo = Number((state.turn && state.turn.no) || 1);
    if (turnNo > maxTurns) {
      log(`已达回合上限 ${maxTurns}，停机`);
      log(`chain 统计 declare=${chainHits.declare} payCost=${chainHits.payCost} pass=${chainHits.pass} respond=${chainHits.respond} resolve=${chainHits.resolve} · 被拒 op ${rejected} · 多张 declare ${batchN} 次 · needsCost 条目 ${costSeqs.size}`);
      log(`battle 统计 attack=${battleHits.attack} defend=${battleHits.defend} battlePass=${battleHits.battlePass} battleResolve=${battleHits.battleResolve} battleDamage=${battleHits.battleDamage}`);
      return { ok: true, actions, turnNo, rejected, chainHits, battleHits, batchN, costN: costSeqs.size };
    }

    const ops = decide(state, seat, ctx);
    if (!ops) { state = null; await sleep(POLL_MS); continue; }   // 等对方

    if (isChainOps(ops)) {
      for (const o of ops) if (chainHits[o.op] !== undefined) chainHits[o.op]++;
    }
    for (const o of ops) if (battleHits[o.op] !== undefined) battleHits[o.op]++;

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
    if (warned) rejected += resp.secret.warn.length;

    log(
      ops.map((o) => o.op + (o.slot ? ':' + o.slot : '') + (o.ids ? '#' + o.ids.join(',') : '')).join('+'),
      `rev ${rev}→${resp.rev}`,
      warned ? `⚠ ${resp.secret.warn.map((w) => w.msg).join(' / ')}` : ''
    );

    // ── 被拒处理（rev 不变 + 有 warn = 后端明确拒绝；绝不在同一拍原样重发）──
    // ① resolve 被拒：唯一可能是「还有宣言没付清」（docs/31 §2.4）。付费已在 decideChain ①
    //    试过两轮，这里只累计次数，交给 decideChain 的 resolveN 兜底退让（先 pass 一次，再等）。
    // ② declare 被拒：本回合不再碰这张卡（站位/同名/费用竞态都可能在服务端才发现）。
    // ③ T-063 attack 被拒：把该角色记入本回合 ban（下回合才重新考虑），避免同一角色反复被拒。
    if (warned && !changed) {
      for (const o of ops) {
        if (o.op === 'resolve') { ctx.resolveN = (ctx.resolveN || 0) + 1; continue; }
        if (o.op === 'attack') {
          for (const id of (Array.isArray(o.ids) ? o.ids : [])) ctx.atk.ban.add(String(id));
          log('[battle] attack 被拒 → 本回合不再用这个角色攻击');
          continue;
        }
        if (o.op !== 'declare' || !Array.isArray(o.ids) || !o.ids.length) continue;
        for (const id of o.ids) {
          ctx.declared.delete(String(id));
          ctx.banned.add(String(id));
        }
        log('[chain] declare 被拒 → 本回合不再出这张卡');
      }
    }
    // 结算成功一次 = 链在推进，连击计数归零（不然一次偶发被拒会让后面的链都被迫退让）
    if (changed && ops.some((o) => o.op === 'resolve')) ctx.resolveN = 0;
    if (changed) {
      for (const o of ops) if (o.op === 'declare' && Array.isArray(o.ids) && o.ids.length > 1) batchN++;
    }
    // needsCost=true 的宣言条数：从链上读（服务端算的，AI 不自己猜）
    if (hasChainKey(resp) && resp.chain && Array.isArray(resp.chain.items)) {
      for (const it of resp.chain.items) {
        if (String(it.seat) === String(seat) && it.needsCost === true) costSeqs.add(String(it.i));
      }
    }

    // 降级判定：chain op 发了却没生效、且响应里连 chain 键都没有 → 后端还没这 5 个 op。
    // 老后端对未知 op 是静默忽略（不写 warn），所以只能靠这两个信号。
    if (isChainOps(ops) && !changed && !hasChainKey(resp)) degradeChain(ctx);
    // warn 里出现「未知」也按未就绪处理（T-024 若用 warn 报未知 op）
    if (isChainOps(ops) && warned &&
        resp.secret.warn.some((w) => String((w && w.msg) || '').indexOf('未知') >= 0)) {
      degradeChain(ctx);
    }

    state = resp; rev = resp.rev;

    // 连续多拍没有实质变化 → 认为卡住了，主动让出等待，避免烧 CPU
    stall = changed ? 0 : stall + 1;
    if (stall > 6) { log('连续无变化，退让等待'); state = null; stall = 0; await sleep(POLL_MS * 2); }
    else await sleep(120);
  }

  log(`达到动作上限 ${MAX_ACTIONS}，停机`);
  log(`chain 统计 declare=${chainHits.declare} payCost=${chainHits.payCost} pass=${chainHits.pass} respond=${chainHits.respond} resolve=${chainHits.resolve} · 被拒 op ${rejected} · 多张 declare ${batchN} 次 · needsCost 条目 ${costSeqs.size}`);
  log(`battle 统计 attack=${battleHits.attack} defend=${battleHits.defend} battlePass=${battleHits.battlePass} battleResolve=${battleHits.battleResolve} battleDamage=${battleHits.battleDamage}`);
  return { ok: false, actions, rejected, chainHits, battleHits, batchN, costN: costSeqs.size };
}

/** 生成一副够用的测试卡组（卡号必须过 validCardId 白名单）。 */
function makeDeck(n) {
  const pool = ['CH-0001', 'CH-0002', 'CH-0003', 'CH-0004',
                'AR-0007', 'AR-0008', 'IT-0044', 'IT-0045'];
  const out = [];
  for (let i = 0; i < (n || 20); i++) out.push(pool[i % pool.length]);
  return out;
}

/** 卡库里**免费**的道具（cost=[]）：补进自测卡组时不额外增加付费失败面。 */
function freeItemPool(want) {
  const out = [];
  for (const cid of Object.keys(CARDS)) {
    if (!/^IT-/.test(cid)) continue;
    if (costOf(cid).length !== 0) continue;
    out.push(cid);
    if (out.length >= (want || 10)) break;
  }
  return out;
}

/**
 * 自测夹具：公共卡组「八月单」这类套牌可能一张道具都没有 —— 那样「给场上角色单独宣言道具」
 * 这条路径永远跑不到，验收也就无从看日志。只在**卡组里没有任何 IT** 时
 * 补几张免费道具进去，并明确打印补了几张。只影响 `--selftest`，`--host` / 陪打不碰卡组。
 * @returns {{deck: string[], added: number}}
 */
function ensureItemCards(deck) {
  const list = (deck || []).slice();
  if (list.some((c) => /^IT-/i.test(String(c)))) return { deck: list, added: 0 };
  const add = freeItemPool(10);
  for (const cid of add) list.push(cid);
  return { deck: list, added: add.length };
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
async function hostAndWait(deckName, deckArg, mode) {
  let deck = deckArg || makeDeck(20);
  let label = deckArg ? '命令行指定卡号' : '默认测试卡组';
  if (deckName) {
    const d = await fetchDeckCards(deckName);
    deck = d.cards;
    label = `${d.name}（公共卡组）`;
  }

  const c = await createRoom('AI ' + label.replace(/（.*$/, ''), 'AI', mode);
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
async function selftest(maxTurns, deckArg, deckName, mode) {
  console.log(`=== 自测模式（mode=${mode || 'manual'}）：本进程同时驱动两个 AI 座位 ===`);
  const c = await createRoom('AI自测', 'P1', mode);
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
  // 自测夹具：卡组里一张道具都没有时补几张免费 IT，否则「给场上角色单独宣言道具」这条路径
  // 在验收里永远空跑（不是 AI 不做事，是手上根本没有道具可挂）。
  const top = ensureItemCards(deck);
  if (top.added) {
    deck = top.deck;
    console.log(`卡组里没有道具卡 → 自测补 ${top.added} 张免费 IT（只为覆盖「场上角色单独装备道具」，实际对局不受影响）`);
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

  // chain（v4 自动结算）验收口径：declare → 对方 pass（或 respond）→ resolve 至少各一次、被拒 op ≤ 3、结算后不残留
  const hits = (k) => ((a.chainHits || {})[k] || 0) + ((b.chainHits || {})[k] || 0);
  const rej = (a.rejected || 0) + (b.rejected || 0);
  const residue = hasChainKey(fin) ? fin.chain : '后端无 chain 键';
  console.log(`chain 统计 declare=${hits('declare')} respond=${hits('respond')} pass=${hits('pass')} resolve=${hits('resolve')} · 被拒 op ${rej}（payCost=${hits('payCost')}）`);
  // 一次宣言仍带多张的次数：新规则下恒为 0（>0 说明有人回退到了错误的同批路径）
  const batch = (a.batchN || 0) + (b.batchN || 0);
  const costN = (a.costN || 0) + (b.costN || 0);
  console.log(`多张 declare ${batch} 次 ${batch === 0 ? '✅（角色与道具分开宣言）' : '❌ 回到同批错误路径'} · needsCost 条目 ${costN} · payCost ${hits('payCost')} ${hits('payCost') <= costN ? '✅ 没白付' : '❌ 付费多于需付费的条目'}`);
  console.log(`链残留 chain=${JSON.stringify(residue)}`);
  if (hits('declare') > 0) {
    const fullChain = hits('declare') > 0 && hits('pass') > 0 && hits('resolve') > 0;
    console.log(`chain 判据 ${fullChain ? '✅ 出现完整连锁 declare→pass→resolve' : '⚠ 连锁不完整'}` +
                ` · respond ${hits('respond') > 0 ? '✅ ' + hits('respond') + ' 次' : '⚠ 0 次（手上始终没有 EV）'}` +
                ` · 被拒 op ${rej} ${rej <= 3 ? '✅' : '❌'} · 结算后 ${residue === null ? '✅ chain===null' : '⚠ 未回到 null'}`);
  } else {
    console.log('chain 判据 ⏸ 后端未提供 chain（等 T-024）· 已走降级旧路径，未卡死');
  }

  const pass = no > 1 && p2Field > 0 && !bad1.length && !bad2.length && !same1.length && !same2.length;

  // T-063 战斗统计：attack / defend / battlePass / battleResolve / battleDamage 各几次（0 次也要说明原因）
  const bh = (k) => (((a.battleHits || {})[k] || 0) + ((b.battleHits || {})[k] || 0));
  const hasBattle = fin.battle !== undefined && fin.battle !== null;
  console.log(`battle 统计 attack=${bh('attack')} defend=${bh('defend')} battlePass=${bh('battlePass')} battleResolve=${bh('battleResolve')} battleDamage=${bh('battleDamage')}` +
              ` · 终局 battle=${hasBattle ? JSON.stringify(fin.battle) : 'null'} · 终局链=${residue === null ? 'null' : JSON.stringify(residue)}`);
  if (bh('attack') === 0) {
    console.log('battle 判据 ⚠ 本局未发起任何攻击：auto 模式才会主动 attack；若为 auto 则本局双方始终没有「AF 未行动角色」（见日志 主动攻击/不攻击 提示）');
  } else if (bh('battleResolve') > 0 && !hasBattle && residue === null) {
    console.log(`battle 判据 ✅ 战斗闭环跑通（attack ${bh('attack')} → defend ${bh('defend')} → battlePass ${bh('battlePass')} → resolve ${bh('battleResolve')} · damage ${bh('battleDamage')}），终局无残留`);
  } else {
    console.log('battle 判据 ⚠ 战斗动作出现过但终局有残留（battle/chain 未清空），需人工看日志');
  }

  console.log(pass ? '✅ 对局跑通（回合推进 + 双方出牌 + 站位/同名合法）' : '❌ 对局未跑通');
  try {
    const fs = require('fs');
    const rf = path.join(__dirname, '..', 'server', 'rooms', room + '.json');
    if (fs.existsSync(rf)) fs.unlinkSync(rf);
  } catch (e) { /* ignore cleanup errors */ }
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
  const mode = argv.includes('--auto') ? 'auto' : 'manual';

  if (argv[0] === '--selftest') {
    const n = parseInt(argv[1] || '6', 10) || 6;
    const deckArg = parseDeckArg(argv);
    const nameIdx = argv.indexOf('--deck-name');
    const deckName = nameIdx >= 0 ? argv[nameIdx + 1] : null;
    process.exitCode = await selftest(n, deckArg, deckName, mode);
    return;
  }
  if (argv[0] === '--host') {
    // --host "八月单"  或  --host --deck "CH-..."（卡组名与卡号二选一）
    const deckArg = parseDeckArg(argv);
    const maybeName = argv[1] && argv[1].indexOf('--') !== 0 ? argv[1] : null;
    await hostAndWait(deckArg ? null : maybeName, deckArg, mode);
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
