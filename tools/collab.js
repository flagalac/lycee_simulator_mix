#!/usr/bin/env node
/**
 * tools/collab.js — WorkBuddy × CodeBuddy 双端协作 CLI
 *
 * 零依赖，只用 Node 内置模块。设计目标只有一个：让两个 agent 不会互相覆盖、
 * 不会各写一套契约、不会各报一个"我绿了"。
 *
 * 用法（详见 AGENTS.md §7）：
 *   node tools/collab.js status
 *   node tools/collab.js claim T-012 b --by cb --note "改手牌扇形"
 *   node tools/collab.js release b --by cb
 *   node tools/collab.js handoff --to cb --by wb --title "..." --body "..."
 *   node tools/collab.js inbox --by cb
 *   node tools/collab.js ack <filename>
 *   node tools/collab.js done T-012 --by cb --note "..."
 *   node tools/collab.js verify [--full]
 *   node tools/collab.js sync
 *   node tools/collab.js push "prompt"        # 单向投递到 CB 对话框，拿不到结果
 *
 * 退出码：0 成功 · 1 用法错误/检查失败 · 2 域锁冲突
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const COLLAB = path.join(ROOT, '.collab');
const LOCKS = path.join(COLLAB, 'locks');
const OUTBOX = path.join(COLLAB, 'outbox');
const TASKS = path.join(COLLAB, 'tasks');
const ARCHIVE = path.join(COLLAB, 'archive');
const STATE = path.join(COLLAB, 'STATE.md');

const CB_CLI = 'D:\\CodeBuddy CN\\bin\\buddycn.cmd';

// 自动段标记：故意用自然语言里不会出现的串，且 sync 只匹配**最后一处**。
// （踩过：人工段落里引用标记原文 → 正则替换到错位置，把说明文字改写成了看板）
const AUTO_BEGIN = '<!--COLLAB-AUTOGEN-START-->';
const AUTO_END = '<!--COLLAB-AUTOGEN-END-->';


const DOMAINS = {
  a: 'server/api.php, server/*.php, server/router.php',
  b: 'web/app.js, web/index.html, web/style.css',
  c: 'web/detail.js, web/rules.js, web/extras.js, web/gallery.js, web/rules.css',
  d: 'tools/*.js (e2e_check.js 除外)',
  e: 'web/engine/*, docs/*, AGENTS.md',
};
const STALE_MS = 2 * 60 * 60 * 1000;
const PORT = 8642;

// ── 小工具 ────────────────────────────────────────────────
function ensureDirs() {
  for (const d of [COLLAB, LOCKS, TASKS, ARCHIVE, path.join(OUTBOX, 'wb'), path.join(OUTBOX, 'cb')]) {
    fs.mkdirSync(d, { recursive: true });
  }
}
const pad = (s, n) => String(s).padEnd(n, ' ');
const ri = s => String(s).replace(/[^\x00-\x7F]/g, c => '?'); // 仅用于对齐计算
function wpad(s, n) {
  const w = [...String(s)].reduce((a, c) => a + (/[\u4e00-\u9fa5\uff00-\uffef]/.test(c) ? 2 : 1), 0);
  return String(s) + ' '.repeat(Math.max(0, n - w));
}
function die(msg, code = 1) { console.error('✗ ' + msg); process.exit(code); }
function ok(msg) { console.log('✓ ' + msg); }
function nowISO() { return new Date().toISOString().replace('T', ' ').slice(0, 16); }
function ageStr(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + ' 分钟前';
  return Math.round(m / 60) + ' 小时前';
}
function slug(s) {
  return String(s).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'note';
}

// 极简参数解析：支持 `--k v`、`--flag`、位置参数
function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const nx = argv[i + 1];
      if (nx !== undefined && !nx.startsWith('--')) { opt[k] = nx; i++; }
      else opt[k] = true;
    } else pos.push(a);
  }
  return { pos, opt };
}

function requireBy(opt) {
  const by = opt.by;
  if (by !== 'wb' && by !== 'cb') die('必须指定 --by wb 或 --by cb');
  return by;
}

// 任务卡的「文件域」写法有两种：`E（见 ...）` 与 `**E**（...）`，还有「非 A~E 字母域」这类描述。
// 只认冒号后紧跟的独立字母，避免把 T-004 的「非 A~E」误读成 A 域。
function domainOf(body) {
  const line = (body.match(/\*\*文件域\*\*[：:]([^\n]*)/) || [])[1] || '';
  const m = line.replace(/\*/g, '').match(/^\s*([a-eA-E])\b/);
  return m ? m[1] : '-';
}

// ── 锁 ────────────────────────────────────────────────────
function lockPath(domain) { return path.join(LOCKS, domain + '.lock'); }

function readLock(domain) {
  try { return JSON.parse(fs.readFileSync(lockPath(domain), 'utf8')); }
  catch { return null; }
}

function listLocks() {
  let names = [];
  try { names = fs.readdirSync(LOCKS).filter(f => f.endsWith('.lock')); } catch { return []; }
  return names.map(f => {
    const d = f.replace(/\.lock$/, '');
    const j = readLock(d);
    return { domain: d, ...(j || { by: '?', task: '?', ts: 0, note: '' }) };
  }).sort((x, y) => x.domain.localeCompare(y.domain));
}

// ── outbox ───────────────────────────────────────────────
function listOutbox(to) {
  ensureDirs();
  const dir = path.join(OUTBOX, to);
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      const head = fs.readFileSync(p, 'utf8').split('\n').find(l => l.startsWith('# ')) || '';
      return { file: f, path: p, mtime: st.mtimeMs, title: head.replace(/^#\s*/, '') };
    }).sort((a, b) => b.mtime - a.mtime);
  } catch { return []; }
}

// ── commands ─────────────────────────────────────────────
function cmdStatus() {
  ensureDirs();
  const locks = listLocks();
  console.log('\n═══ 域锁 ═══');
  if (!locks.length) console.log('  （空闲，没人占用任何文件域）');
  for (const l of locks) {
    const stale = l.ts && Date.now() - l.ts > STALE_MS ? '  ⚠️ 超过 2h，可能已废弃' : '';
    console.log(`  ${l.domain.toUpperCase()} 域  ${wpad(l.by, 3)}  ${wpad(l.task || '-', 10)}  ${ageStr(l.ts || 0)}${stale}`);
    console.log(`         ${DOMAINS[l.domain] || '?'}`);
    if (l.note) console.log(`         备注：${l.note}`);
  }

  console.log('\n═══ 待收交接单 ═══');
  let any = false;
  for (const to of ['wb', 'cb']) {
    const items = listOutbox(to);
    if (!items.length) continue;
    any = true;
    console.log(`  → 发给 ${to.toUpperCase()}：`);
    for (const it of items.slice(0, 8)) console.log(`     ${wpad(it.title || it.file, 44)} ${ageStr(it.mtime)}`);
    if (items.length > 8) console.log(`     …还有 ${items.length - 8} 条`);
  }
  if (!any) console.log('  （没有待处理的交接单）');

  console.log('\n═══ 任务卡 ═══');
  let tasks = [];
  try { tasks = fs.readdirSync(TASKS).filter(f => f.endsWith('.md') && !f.includes('template')); } catch { }
  if (!tasks.length) console.log('  （无进行中任务）');
  for (const t of tasks) {
    const body = fs.readFileSync(path.join(TASKS, t), 'utf8');
    const title = (body.split('\n')[0] || '').replace(/^#\s*/, '').trim(); // CRLF 文件会留下 \r
    const owner = (body.match(/\*\*归属\*\*[：:]\s*(\w+)/) || [])[1] || '-';
    const dom = domainOf(body);
    console.log(`  ${wpad(title, 46)} [${dom.toUpperCase()}] by ${owner}`);
  }
  console.log('');
}

function cmdClaim(pos, opt) {
  ensureDirs();
  const [task, domain] = pos;
  if (!task || !domain) die('用法：collab claim <task> <a|b|c|d|e> --by wb|cb');
  const d = domain.toLowerCase();
  if (!DOMAINS[d]) die(`未知文件域 "${domain}"，只能是 a/b/c/d/e`);
  const by = requireBy(opt);
  const payload = { by, task, domain: d, ts: Date.now(), note: opt.note || '', pid: process.pid };
  const p = lockPath(d);

  try {
    const fd = fs.openSync(p, 'wx');           // 原子抢占，等价于 fopen('x')
    fs.writeSync(fd, JSON.stringify(payload, null, 2));
    fs.closeSync(fd);
    ok(`${d.toUpperCase()} 域已认领 → ${task}（${by}）`);
    console.log(`  覆盖文件：${DOMAINS[d]}`);
    return;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }

  const cur = readLock(d);
  if (!cur) { // 锁文件存在但读不出来（写一半崩了）→ 直接覆盖
    fs.writeFileSync(p, JSON.stringify(payload, null, 2));
    ok(`${d.toUpperCase()} 域锁损坏，已重建 → ${task}（${by}）`);
    return;
  }
  if (cur.by === by) {
    fs.writeFileSync(p, JSON.stringify(payload, null, 2));
    ok(`${d.toUpperCase()} 域已更新 → ${task}（${by}）`);
    return;
  }
  console.error(`✗ ${d.toUpperCase()} 域被 ${cur.by.toUpperCase()} 占着（${cur.task}，${ageStr(cur.ts)}）`);
  console.error(`  覆盖文件：${DOMAINS[d]}`);
  console.error(`  要做的事二选一：`);
  console.error(`    1. 等对方 collab done ${cur.task} --by ${cur.by}`);
  console.error(`    2. 确认对方已停手 → collab release ${d} --force --by ${by}`);
  process.exit(2);
}

function cmdRelease(pos, opt) {
  const [domain] = pos;
  if (!domain) die('用法：collab release <a|b|c|d|e> [--force] --by wb|cb');
  const d = domain.toLowerCase();
  const p = lockPath(d);
  if (!fs.existsSync(p)) { console.log(`（${d.toUpperCase()} 域本来就是空的）`); return; }
  const cur = readLock(d);
  const by = opt.by;
  if (cur && by && cur.by !== by && !opt.force) {
    die(`${d.toUpperCase()} 域被 ${cur.by.toUpperCase()} 占着，要强拆请加 --force`, 2);
  }
  fs.unlinkSync(p);
  ok(`${d.toUpperCase()} 域已释放${cur ? `（原持有者 ${cur.by}，任务 ${cur.task}）` : ''}`);
}

function cmdHandoff(opt) {
  ensureDirs();
  const to = opt.to;
  if (to !== 'wb' && to !== 'cb') die('必须指定 --to wb 或 --to cb');
  const from = opt.by === 'cb' ? 'cb' : 'wb';
  if (from === to) die('--from 和 --to 不能是同一个人');
  const title = opt.title;
  if (!title || title === true) die('必须指定 --title "标题"');
  let body = typeof opt.body === 'string' ? opt.body : '';
  if (typeof opt.file === 'string') {
    if (!fs.existsSync(opt.file)) die(`--file 不存在：${opt.file}`);
    body += '\n\n---\n\n' + fs.readFileSync(opt.file, 'utf8');
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
  const name = `${stamp}-from-${from}-${slug(title)}.md`;
  const p = path.join(OUTBOX, to, name);
  const md = `# ${title}\n\n- **from**：${from.toUpperCase()}\n- **to**：${to.toUpperCase()}\n- **时间**：${nowISO()}\n\n${body || '（无正文）'}\n`;
  fs.writeFileSync(p, md, 'utf8');
  ok(`交接单已投递 → outbox/${to}/${name}`);
  if (to === 'cb') console.log(`  提示：用 \`node tools/collab.js push "读 .collab/outbox/cb/${name} 并按里面的要求做"\` 通知 CB`);
}

function cmdInbox(pos, opt) {
  const by = requireBy(opt);
  const items = listOutbox(by);
  if (!items.length) { console.log(`（${by.toUpperCase()} 没有待收交接单）`); return; }
  console.log(`\n═══ ${by.toUpperCase()} 的待收交接单 ═══`);
  for (const it of items) {
    console.log(`\n  ▸ ${it.title || it.file}`);
    console.log(`    文件：.collab/outbox/${by}/${it.file}   ${ageStr(it.mtime)}`);
    const body = fs.readFileSync(it.path, 'utf8');
    const brief = body.split('\n').slice(5).join('\n').trim();
    if (brief) console.log('    ' + brief.split('\n').slice(0, 6).join('\n    '));
  }
  console.log(`\n  处理完用：node tools/collab.js ack <文件名> --by ${by}\n`);
}

function cmdAck(pos, opt) {
  const [file] = pos;
  if (!file) die('用法：collab ack <文件名> --by wb|cb');
  const by = requireBy(opt);
  const src = path.join(OUTBOX, by, file);
  if (!fs.existsSync(src)) die(`找不到 ${src}`);
  fs.mkdirSync(path.join(ARCHIVE, 'outbox'), { recursive: true });
  fs.renameSync(src, path.join(ARCHIVE, 'outbox', file));
  ok(`已归档：${file}`);
}

function cmdDone(pos, opt) {
  const [task] = pos;
  if (!task) die('用法：collab done <task> --by wb|cb [--note "..."]');
  const by = requireBy(opt);
  const p = path.join(TASKS, task + '.md');
  if (!fs.existsSync(p)) die(`找不到任务卡 .collab/tasks/${task}.md`);

  const body = fs.readFileSync(p, 'utf8');
  const dom = domainOf(body).toLowerCase();

  fs.mkdirSync(path.join(ARCHIVE, 'tasks'), { recursive: true });
  const out = path.join(ARCHIVE, 'tasks', task + '.md');
  fs.appendFileSync(p, `\n---\n\n## 收尾\n\n- 完成：${nowISO()} by ${by}\n- 备注：${opt.note || '（无）'}\n`);
  fs.renameSync(p, out);

  // 释放该任务持有的域锁
  const locks = listLocks().filter(l => l.task === task);
  for (const l of locks) {
    fs.unlinkSync(lockPath(l.domain));
    console.log(`  已释放 ${l.domain.toUpperCase()} 域${l.by !== by ? `（原持有者 ${l.by}）` : ''}`);
  }
  ok(`任务 ${task} 已归档 → .collab/archive/tasks/${task}.md`);
  if (dom && !locks.some(l => l.domain === dom)) {
    const l = readLock(dom);
    if (l && l.by === by) { fs.unlinkSync(lockPath(dom)); console.log(`  已释放 ${dom.toUpperCase()} 域`); }
  }
}

// ── verify ───────────────────────────────────────────────
function pingServer() {
  return new Promise(res => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/web/', timeout: 1500 }, r => {
      r.resume(); res(r.statusCode < 500);
    });
    req.on('error', () => res(false));
    req.on('timeout', () => { req.destroy(); res(false); });
  });
}

function runNode(file, args = [], timeout = 300000) {
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function collectJs() {
  const out = [];
  for (const dir of ['web', 'tools']) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs)) {
      if (f.endsWith('.js') && !f.startsWith('_')) out.push(path.join(abs, f));
    }
  }
  const engine = path.join(ROOT, 'web', 'engine');
  if (fs.existsSync(engine)) {
    for (const f of fs.readdirSync(engine)) if (f.endsWith('.js')) out.push(path.join(engine, f));
  }
  return out;
}

/* ── 文档与实数漂移检查 ──────────────────────────────────────────────
   为什么需要：AGENTS §3 的「N 条」是手写的，而断言数会随开发变化。
   这里把「AGENTS 里写的数字」和「脚本实际跑出来的数字」逐条比对。
   不一致**直接算失败** —— 因为文档说错了比没写更危险：
   后来的人会照着错的基线判断「绿了」，或者以为少了/多了断言是自己弄坏的。 */
function agentsCount(script) {
  const p = path.join(ROOT, 'AGENTS.md');
  if (!fs.existsSync(p)) return null;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (line.indexOf('tools/' + script) < 0) continue;
    const m = line.match(/#\s*(\d+)\s*条/);
    if (m) return Number(m[1]);
  }
  return null;
}
/* 实际条数：各脚本输出格式不同，逐个给正则；抓不到返回 null（不误报） */
function actualCount(kind, out) {
  const s = String(out || '');
  const pats = {
    engine: /(\d+)\/(\d+) passed/,
    store: /通过\s*(\d+)\s*\/\s*总数\s*(\d+)/,
    ui_flow: /总计\s*(\d+)\s*条/,
    e2e: /通过\s*(\d+)\/(\d+)/,
    e2e_autoround: /通过\s*(\d+)\/(\d+)/,
    ast: /PASS\s*(\d+)\s*\/\s*FAIL\s*(\d+)/,
    storeparity: /通过\s*(\d+)\s*\/\s*总数\s*(\d+)/,
    docsclaims: /通过\s*(\d+)\s*\/\s*总数\s*(\d+)/,
    docsstruct: /通过\s*(\d+)\s*\/\s*总数\s*(\d+)/,
  };
  const re = pats[kind];
  if (!re) return null;
  const m = s.match(re);
  if (!m) return null;
  if (m.length >= 3) {
    if (kind === 'ast') return Number(m[1]) + Number(m[2]);   // ast 输出是 pass/fail
    return Number(m[2]);                                       // 其余是 pass/total
  }
  return Number(m[1]);
}
function checkBaseline(kind, script, out, fails) {
  const want = agentsCount(script);
  const got = actualCount(kind, out);
  if (want === null || got === null) return true;
  if (want === got) { console.log(`    · 基线与 AGENTS 一致（${got} 条）`); return true; }
  console.log(`    ✗ 基线与 AGENTS **不一致**：AGENTS 写 ${want} 条，实际 ${got} 条`);
  console.log('      改完断言记得同步 AGENTS §3 与 .collab/STATE.md');
  fails.push('基线漂移:' + script);
  return false;
}

async function cmdVerify(opt) {
  const t0 = Date.now();
  const fails = [];

  console.log('\n═══ 1. 语法检查 (node --check) ═══');
  const files = collectJs();
  let bad = 0;
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) { bad++; console.log(`  ✗ ${path.relative(ROOT, f)}`); console.log('    ' + (r.stderr || '').split('\n')[0]); }
  }
  console.log(bad ? `  ✗ ${bad}/${files.length} 个文件语法错误` : `  ✓ ${files.length} 个 js 全部通过`);
  if (bad) fails.push('语法检查');
  /* js 文件数也要与 AGENTS 对齐：新增一个 tools/*.js 就会让「全 20 个 js」变错。
     实测踩到过：本轮加了 tools/annotate_effects.js，实际 21 个，文档仍写 20。 */
  {
    const p = path.join(ROOT, 'AGENTS.md');
    let want = null;
    if (fs.existsSync(p)) {
      const m = fs.readFileSync(p, 'utf8').match(/全\s*\*\*(\d+)\*\*\s*个 js/);
      if (m) want = Number(m[1]);
    }
    if (want === null) console.log('    · 未能从 AGENTS 读到 js 文件数基线（跳过比对）');
    else if (want === files.length) console.log(`    · js 文件数与 AGENTS 一致（${files.length} 个）`);
    else {
      console.log(`    ✗ js 文件数与 AGENTS **不一致**：AGENTS 写 ${want} 个，实际 ${files.length} 个`);
      fails.push('基线漂移:js 文件数');
    }
  }

  console.log('\n═══ 2. 规则引擎 (engine_check.js) ═══');
  const eng = path.join(ROOT, 'tools', 'engine_check.js');
  if (!fs.existsSync(eng)) { console.log('  - 跳过（脚本不存在）'); }
  else {
    const r = runNode(eng);
    const tail = r.out.trim().split('\n').slice(-3).join('\n    ');
    if (r.code === 0) { console.log('  ✓ 通过\n    ' + tail); checkBaseline('engine', 'engine_check.js', r.out, fails); }
    else { console.log('  ✗ 失败\n    ' + tail); fails.push('engine_check'); }
  }

  /* 存储层：JsonFileStore 是**默认生产后端**（MySQL 只是 Phase 2），
     而 tools/store_conformance.php 是双后端对撞、没有 MySQL 会 exit 2 —— 等于生产后端零覆盖。
     这个脚本补的正是「不依赖 MySQL 的往返契约 + 并发抢注」。
     跑得很快（<1s），所以放进基础 verify，不用等 --full。 */
  console.log('\n═══ 3. 存储层 (store_json_check.php，无 MySQL 依赖) ═══');
  const sjc = path.join(ROOT, 'tools', 'store_json_check.php');
  if (!fs.existsSync(sjc)) { console.log('  - 跳过（脚本不存在）'); }
  else {
    const r = spawnSync('php', [sjc], { encoding: 'utf8' });
    const out = String(r.stdout || '').trim().split('\n');
    const tail = out.slice(-2).join('\n    ');
    if (r.status === 0) {
      console.log('  ✓ 通过\n    ' + tail);
      checkBaseline('store', 'store_json_check.php', String(r.stdout || ''), fails);
      /* 结构对等（反射 + 源码正则，零 MySQL）：两后端方法集/签名/ID 字符表/用户名正则是否一致。
         与上面的往返契约测试互补：那个测「文件后端自己行为对不对」，
         这个测「两个后端会不会在切后端那天才炸」。 */
      const parity = path.join(ROOT, 'tools', 'store_parity_check.php');
      if (fs.existsSync(parity)) {
        const pr = spawnSync('php', [parity], { encoding: 'utf8' });
        const pout = String(pr.stdout || '');
        const pm = pout.match(/通过 \d+ \/ 总数 \d+/);
        if (pr.status === 0) {
          console.log('  ✓ 两后端结构对等\n    ' + (pm ? pm[0] : ''));
          checkBaseline('storeparity', 'store_parity_check.php', pout, fails);
        } else {
          console.log('  ✗ 两后端结构不对等');
          for (const line of pout.split('\n')) if (line.includes('✗')) console.log('    ' + line.trim());
          fails.push('store_parity_check');
        }
      }
    } else {
      console.log('  ✗ 失败\n    ' + tail);
      if (r.stderr) console.log('    ' + String(r.stderr).trim().split('\n')[0]);
      fails.push('store_json_check');
    }
  }

  /* AST 解析器：纯 Node + php CLI，零服务器依赖。
     旧版把它排除在 verify 外是因为 workspace-write 沙箱下 spawnSync php 会 EPERM 假红；
     权限放开后它已能真实执行（实测 485/485）。放进来才能让 AGENTS 的基线数字也被校验。 */
  console.log('\n═══ 4. AST 解析器 (ast_check.js) ═══');
  const astp = path.join(ROOT, 'tools', 'ast_check.js');
  if (!fs.existsSync(astp)) { console.log('  - 跳过（脚本不存在）'); }
  else {
    const r = runNode(astp, [], 300000);
    const tail = r.out.trim().split('\n').slice(-2).join('\n    ');
    if (r.code === 0) { console.log('  ✓ 通过\n    ' + tail); checkBaseline('ast', 'ast_check.js', r.out, fails); }
    else { console.log('  ✗ 失败\n    ' + tail); fails.push('ast_check'); }
  }

  /* 文档数字守门：docs 里「卡池实测 N 张」是决策依据（如「チャージ 0 张 → 不立项」），
     卡池一变那些决策的根据就失效，而文档不会自己变红。纯读 cards.json，很快。 */
  console.log('\n═══ 5. 文档数字守门 (docs_claims_check.js) ═══');
  const dcc = path.join(ROOT, 'tools', 'docs_claims_check.js');
  if (!fs.existsSync(dcc)) { console.log('  - 跳过（脚本不存在）'); }
  else {
    const r = runNode(dcc, [], 120000);
    const out = String(r.out || '');
    const tail = out.trim().split('\n').slice(-1).join('');
    if (r.code === 0) {
      console.log('  ✓ 通过\n    ' + tail);
      checkBaseline('docsclaims', 'docs_claims_check.js', out, fails);
    } else {
      console.log('  ✗ 文档声明与卡池实测不符');
      for (const line of out.split('\n')) if (line.startsWith('✗') || line.includes('决策依据失效')) console.log('    ' + line.trim());
      fails.push('docs_claims_check');
    }
  }

  /* 文档结构守门：README 覆盖 / 无重复数字前缀 / 编号文件名无下划线（docs/README.md 批次 3）。
     防的是目录结构再次退化（曾出现两个 41- 与 40_ 下划线）。纯读文件系统，很快。 */
  console.log('\n═══ 5b. 文档结构守门 (docs_structure_check.js) ═══');
  const dsc = path.join(ROOT, 'tools', 'docs_structure_check.js');
  if (!fs.existsSync(dsc)) { console.log('  - 跳过（脚本不存在）'); }
  else {
    const r = runNode(dsc, [], 60000);
    const out = String(r.out || '');
    const tail = out.trim().split('\n').slice(-1).join('');
    if (r.code === 0) {
      console.log('  ✓ 通过\n    ' + tail);
      checkBaseline('docsstruct', 'docs_structure_check.js', out, fails);
    } else {
      console.log('  ✗ docs 结构守门失败');
      for (const line of out.split('\n')) if (line.startsWith('✗')) console.log('    ' + line.trim());
      fails.push('docs_structure_check');
    }
  }

  if (!opt.full) {
    console.log('\n═══ 6. UI / e2e ═══');
    console.log('  - 跳过（加 --full 才跑，需要 8642 在运行）');
  } else {
    const up = await pingServer();
    console.log('\n═══ 6. 服务器 ═══');
    if (!up) {
      console.log(`  ✗ 127.0.0.1:${PORT} 没有响应`);
      console.log('    先启动：php -S 127.0.0.1:8642 server/router.php');
      fails.push('服务器未启动');
    } else {
      console.log(`  ✓ 127.0.0.1:${PORT} 在跑`);
      for (const [label, file] of [['ui_flow', 'ui_flow_check.js'], ['e2e', 'e2e_check.js'], ['e2e_autoround', 'e2e_autoround_check.js']]) {
        console.log(`\n═══ 6. ${label} ═══`);
        const p = path.join(ROOT, 'tools', file);
        if (!fs.existsSync(p)) { console.log('  - 跳过（脚本不存在）'); continue; }
        const r = runNode(p, [], 600000);
        const tail = r.out.trim().split('\n').slice(-4).join('\n    ');
        if (r.code === 0) { console.log('  ✓ 通过\n    ' + tail); checkBaseline(label, file, r.out, fails); }
        else { console.log('  ✗ 失败\n    ' + tail); fails.push(label); }
      }
    }
  }

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log('\n' + '─'.repeat(52));
  if (fails.length) {
    console.log(`✗ 验收未通过：${fails.join(' · ')}   (${secs}s)`);
    console.log('  不要声称"绿了"。先修，再复跑。\n');
    process.exit(1);
  }
  console.log(`✓ 全部通过   (${secs}s)`);
  console.log(opt.full ? '' : '  （未跑 ui_flow / e2e，上生产前补 --full）\n');
}

// ── sync / push ──────────────────────────────────────────
function cmdSync() {
  if (!fs.existsSync(STATE)) die('.collab/STATE.md 不存在');
  const locks = listLocks();
  const lines = [];
  lines.push('**最后同步**：' + nowISO(), '');
  lines.push('### 域锁');
  lines.push('');
  if (!locks.length) lines.push('空闲。');
  else {
    lines.push('| 域 | 持有者 | 任务 | 何时 |');
    lines.push('|---|---|---|---|');
    for (const l of locks) lines.push(`| ${l.domain.toUpperCase()} | ${l.by} | ${l.task || '-'} | ${ageStr(l.ts || 0)} |`);
  }
  lines.push('', '### 待收交接单', '');
  let any = false;
  for (const to of ['wb', 'cb']) {
    for (const it of listOutbox(to)) { any = true; lines.push(`- → ${to.toUpperCase()}：${it.title || it.file}（${ageStr(it.mtime)}）`); }
  }
  if (!any) lines.push('无。');
  lines.push('', '### 任务卡', '');
  let tasks = [];
  try { tasks = fs.readdirSync(TASKS).filter(f => f.endsWith('.md') && !f.includes('template')); } catch { }
  if (!tasks.length) lines.push('无。');
  for (const t of tasks) {
    const body = fs.readFileSync(path.join(TASKS, t), 'utf8');
    lines.push(`- ${(body.split('\n')[0] || '').replace(/^#\s*/, '').trim()}`);
  }

  const block = AUTO_BEGIN + '\n' + lines.join('\n') + '\n' + AUTO_END;
  let md = fs.readFileSync(STATE, 'utf8');
  const b = md.lastIndexOf(AUTO_BEGIN);
  const e = md.lastIndexOf(AUTO_END);
  if (b !== -1 && e > b) {
    md = md.slice(0, b) + block + md.slice(e + AUTO_END.length);
  } else {
    md = md.replace(/\s*$/, '') + '\n\n' + block + '\n';
  }
  fs.writeFileSync(STATE, md, 'utf8');
  ok('.collab/STATE.md 自动段落已刷新');
}

function cmdPush(pos) {
  const prompt = pos.join(' ').trim();
  if (!prompt) die('用法：collab push "要投递给 CB 的指令"');
  if (!fs.existsSync(CB_CLI)) die(`找不到 CodeBuddy CLI：${CB_CLI}`);
  console.log('→ 投递到 CodeBuddy（单向，不会返回结果）…');
  const r = spawnSync('cmd.exe', ['/c', `"${CB_CLI}"`, 'chat', prompt], {
    cwd: ROOT, stdio: 'ignore', timeout: 90000, windowsHide: false,
  });
  if (r.error) die(`调用失败：${r.error.message}`);
  console.log(`  退出码 ${r.status}。CB 侧应已收到 —— 去 IDE 里确认，结果只会落在 .collab/outbox/cb/ 或 commit 里。`);
}

// ── main ─────────────────────────────────────────────────
function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const { pos, opt } = parseArgs(argv.slice(1));

  switch (cmd) {
    case 'status': return cmdStatus();
    case 'claim': return cmdClaim(pos, opt);
    case 'release': return cmdRelease(pos, opt);
    case 'handoff': return cmdHandoff(opt);
    case 'inbox': return cmdInbox(pos, opt);
    case 'ack': return cmdAck(pos, opt);
    case 'done': return cmdDone(pos, opt);
    case 'verify': return cmdVerify(opt);
    case 'sync': return cmdSync();
    case 'push': return cmdPush(pos);
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      console.log(`
WorkBuddy × CodeBuddy 协作 CLI

  status                              现在谁占着什么域、有没有待收交接单
  claim <task> <a-e> --by wb|cb       认领文件域（有冲突则拒绝，退出码 2）
  release <a-e> --by wb|cb [--force]  释放域
  handoff --to wb|cb --title "..." [--body "..."] [--file f] --by wb|cb
                                      写交接单到 .collab/outbox/<to>/
  inbox --by wb|cb                    看别人交给我什么
  ack <文件名> --by wb|cb             归档已处理的交接单
  done <task> --by wb|cb [--note s]   归档任务卡 + 自动释放它持有的域锁
  verify [--full]                     语法 + engine 42 条；--full 再加 ui_flow/e2e
  sync                                刷新 .collab/STATE.md 的自动段落
  push "<prompt>"                     单向投递到 CodeBuddy（拿不到返回值）

文件域：a=后端  b=主前端  c=附属前端  d=工具/测试  e=引擎+docs
规则真源：AGENTS.md
`);
      return;
    default: die(`未知命令 "${cmd}"，跑 node tools/collab.js --help`);
  }
}

main();
