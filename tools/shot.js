#!/usr/bin/env node
/**
 * 真实浏览器截图工具（CDP 直连，零依赖）
 *
 * 为什么需要它：本项目的全部 UI 验收都是 jsdom 文本断言 —— jsdom 不排版、不加载外部样式，
 * 所以「卡堆全重合」「角标拉成 702px 长条」这类纯视觉 bug 在测试里全绿，只能靠人眼发现。
 * 这个脚本补上视觉验收：跑一段 setup JS（填表 / 点按钮 / 进房间）再截图。
 *
 * 用法：
 *   node tools/shot.js <out.png> <url> [--js="<setup>"] [--js-wait=ms] [--size=1680x1050]
 *   node tools/shot.js out.png http://127.0.0.1:8642/web/ --js="document.querySelector('#btnX').click()"
 *
 * 退出码：0 成功；1 启动/连接/截图失败（stderr 给原因）
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const out = args[0];
const url = args[1];
const opt = {};
for (const a of args.slice(2)) {
  const m = /^--([\w-]+)=(.*)$/.exec(a);
  if (m) opt[m[1]] = m[2];
}
if (!out || !url) {
  console.error('用法: node tools/shot.js <out.png> <url> [--js=...] [--js-wait=ms] [--size=1680x1050]');
  process.exit(1);
}
const [W, H] = (opt.size || '1680x1050').split('x').map(Number);
const jsWait = Number(opt['js-wait'] || 900);
const port = 9300 + Math.floor(Math.random() * 600);

// 找浏览器：优先显式指定，其次 Edge / Chrome 常见安装位
const CANDIDATES = [
  process.env.LYCEE_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const bin = CANDIDATES.find(p => { try { return fs.existsSync(p); } catch { return false; } });
if (!bin) { console.error('找不到 Edge/Chrome，可设 LYCEE_BROWSER 指定路径'); process.exit(1); }

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lycee_shot_'));
const proc = spawn(bin, [
  '--headless=new', '--disable-gpu', '--no-proxy-server', '--hide-scrollbars',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  `--window-size=${W},${H}`, url,
], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function jsonList() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return res.json();
}

(async () => {
  let ws;
  try {
    // 等 CDP 端点起来（冷启动有时要 1-2s）
    let target = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await jsonList();
        target = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
        if (target) break;
      } catch { /* 还没起来 */ }
      await sleep(150);
    }
    if (!target) throw new Error('CDP 端点未就绪（浏览器可能启动失败）');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = () => rej(new Error('CDP WebSocket 连接失败'));
    });

    let id = 0;
    const pending = new Map();
    const events = [];
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else if (m.method) {
        events.push(m);
      }
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });

    await send('Page.enable');
    await send('Runtime.enable');

    // 等首帧 + 所有 XHR 落地：用 readyState + 一轮 rAF 双拍
    const evalJs = async (expr, awaitPromise = false) => {
      const r = await send('Runtime.evaluate', {
        expression: expr, awaitPromise, returnByValue: true, userGesture: true,
      });
      if (r.exceptionDetails) throw new Error('setup JS 抛错: ' + (r.exceptionDetails.text || '') +
        ' ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
      return r.result && r.result.value;
    };

    for (let i = 0; i < 80; i++) {
      const ok = await evalJs('document.readyState === "complete"').catch(() => false);
      if (ok) break;
      await sleep(100);
    }
    await sleep(300);

    /* --ls='{"k":"v"}'：在**导航前**注入 localStorage 再 reload。
       为什么需要：本项目的房间身份存在 localStorage('lycee_mix_session')，而 shot.js 每次用全新
       mkdtemp 的 profile，localStorage 恒空 —— 于是只能以观战者身份看图，看不到「我的卡」相关的
       选中态 / 规则高亮 / 手牌控件。addScriptToEvaluateOnNewDocument 是唯一能在文档创建前写 localStorage 的时机，
       写晚了（文档已创建）再 reload 会丢，所以在 enable 之后、setup 之前做。 */
    if (opt.ls) {
      let pairs = {};
      try { pairs = JSON.parse(opt.ls); } catch (e) { throw new Error('--ls 必须是 JSON 对象，如 \'{"lycee_mix_session":"..."}\''); }
      const src = Object.keys(pairs)
        .map(k => `try{localStorage.setItem(${JSON.stringify(k)},${JSON.stringify(String(pairs[k]))})}catch(e){}`)
        .join(';');
      if (src) {
        await send('Page.addScriptToEvaluateOnNewDocument', { source: src });
        await send('Page.reload', { ignoreCache: false });
        // 等 reload 后的文档稳定：readyState 再走一轮 + 一拍网络余量
        for (let i = 0; i < 80; i++) {
          const ok = await evalJs('document.readyState === "complete"').catch(() => false);
          if (ok) break;
          await sleep(100);
        }
        await sleep(400);
      }
    }

    // --js 内联（短脚本）与 --js-file（多行 setup，避免 shell 转义/引号地狱）二选一
    const setupJs = opt['js-file'] ? fs.readFileSync(opt['js-file'], 'utf8') : (opt.js || '');
    if (setupJs) {
      await evalJs(`(async () => { ${setupJs} })()`, true);
      await sleep(jsWait);
    }

    // 收集页面内 console 与异常：视觉正常但 JS 抛错是最难查的一类
    const logs = events
      .filter(e => e.method === 'Runtime.consoleAPICalled')
      .map(e => e.params.args.map(a => a.value !== undefined ? a.value : (a.description || a.type)).join(' '));
    const errs = events
      .filter(e => e.method === 'Runtime.exceptionThrown')
      .map(e => (e.params.exceptionDetails.exception || {}).description || e.params.exceptionDetails.text);

    // --clip=x,y,w,h：只截指定矩形并放大观察（排版类 bug 在整屏缩略图里看不清）
    const shotArgs = { format: 'png', captureBeyondViewport: false };
    if (opt.clip) {
      const [cx, cy, cw, ch] = opt.clip.split(',').map(Number);
      shotArgs.clip = { x: cx, y: cy, width: cw, height: ch, scale: Number(opt['clip-scale'] || 3) };
    }
    const shot = await send('Page.captureScreenshot', shotArgs);
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
    const kb = (fs.statSync(out).size / 1024).toFixed(1);
    console.log(`截图 OK: ${out} (${kb} KB, ${W}x${H})`);
    if (logs.length) console.log('页面 console:\n  ' + logs.join('\n  '));
    if (errs.length) console.log('页面 JS 报错:\n  ' + errs.join('\n  '));
  } catch (e) {
    console.error('失败: ' + e.message);
    process.exitCode = 1;
  } finally {
    try { ws && ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(250);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 目录可能被句柄占着，忽略 */ }
  }
})();
