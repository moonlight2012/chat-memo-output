/**
 * 专项验证：悬停提示 + 左右面板开关
 *   node tools/cdp-tip.js
 * 产出：app-tip-*.png、tools/cdp-tip-report.json
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const PROJ = path.resolve(__dirname, '..');
const PORT = 9351;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) =>
  new Promise((res, rej) => {
    http.get(url, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => res(d));
    }).on('error', rej);
  });

function makeWS(url) {
  if (typeof globalThis.WebSocket !== 'undefined') return new globalThis.WebSocket(url);
  const WSLib = require('ws');
  const ws = new WSLib(url);
  ws.onMessage = (fn) => ws.on('message', (d) => fn(typeof d === 'string' ? d : d.toString()));
  ws.onOpen = (fn) => ws.on('open', fn);
  ws.onClose = (fn) => ws.on('close', fn);
  ws.onError = (fn) => ws.on('error', (e) => fn(e.message || String(e)));
  return ws;
}

(async () => {
  const profile = '/tmp/chatmemo-cdp-tip-profile';
  fs.rmSync(profile, { force: true, recursive: true });
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  let cmd, args;
  if (process.env.CM_APP) {
    cmd = process.env.CM_APP;
    args = [];
  } else {
    cmd = path.join(PROJ, 'node_modules', '.bin', 'electron');
    args = [PROJ];
  }
  args = args.concat([`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-sandbox']);

  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
  const report = { errors: [] };

  const finish = (code) => {
    try { fs.writeFileSync(path.join(PROJ, 'tools', 'cdp-tip-report.json'), JSON.stringify(report, null, 2)); } catch (e) {}
    try { child.kill('SIGKILL'); } catch (e) {}
    setTimeout(() => process.exit(code), 300);
  };

  let target = null;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url)) || list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) { /* 等待 */ }
  }
  if (!target) { console.error('NO_TARGET'); finish(11); return; }

  const ws = makeWS(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws open timeout')), 15000);
    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
      ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws error')); });
    } else {
      ws.onOpen(() => { clearTimeout(t); resolve(); });
      ws.onError((m) => { clearTimeout(t); reject(new Error(m)); });
    }
  });

  let msgId = 0;
  const pending = new Map();
  const onMsg = (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id).resolve(m); pending.delete(m.id); }
  };
  if (typeof ws.addEventListener === 'function') ws.addEventListener('message', (ev) => onMsg(ev.data));
  else ws.onMessage(onMsg);

  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++msgId;
      pending.set(id, { resolve });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJS = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    const v = r.result && r.result.result ? r.result.result.value : undefined;
    if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return { raw: v }; } }
    return v;
  };
  const shot = async (file) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result && r.result.data) {
      fs.writeFileSync(path.join(PROJ, file), Buffer.from(r.result.data, 'base64'));
    }
  };

  await send('Runtime.enable');
  await send('Page.enable');

  // 等会话列表
  for (let i = 0; i < 45; i++) {
    await sleep(1000);
    const n = await evalJS(`document.querySelectorAll('#list .lp-item').length`);
    if (n > 0) break;
  }
  await evalJS(`document.querySelector('#list .lp-item').click(); true`);
  await sleep(2500);

  // 悬停提示：模拟真实鼠标移动到折叠按钮
  const hover = async (sel) => {
    const box = await evalJS(`(() => { const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; const r=e.getBoundingClientRect(); return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2}); })()`);
    if (!box) return false;
    const p = typeof box === 'string' ? JSON.parse(box) : box;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons: 0 });
    await sleep(600);
    return true;
  };

  report.tip = {};
  await hover('#btnFoldAll');
  report.tip.fold = await evalJS(`(() => { const t=document.querySelector('#tip'); return JSON.stringify({shown:getComputedStyle(t).display, text:t.textContent.trim(), cls:t.className}); })()`);
  await shot('app-tip-fold.png');

  await hover('#btnToggleToc');
  report.tip.toc = await evalJS(`(() => { const t=document.querySelector('#tip'); return JSON.stringify({text:t.textContent.trim()}); })()`);
  await shot('app-tip-toc.png');

  // 面板开关
  await evalJS(`document.querySelector('#btnToggleList').click(); true`);
  await sleep(500);
  report.listCollapsed = await evalJS(`(() => { const l=document.querySelector('#listPanel'); const b=document.querySelector('#btnToggleList'); return JSON.stringify({collapsed:l.classList.contains('collapsed'), tip:b.dataset.tip, on:b.classList.contains('on')}); })()`);
  await shot('app-tip-list-collapsed.png');
  await evalJS(`document.querySelector('#btnToggleList').click(); true`);
  await sleep(400);

  await evalJS(`document.querySelector('#btnToggleToc').click(); true`);
  await sleep(500);
  report.tocCollapsed = await evalJS(`(() => { const t=document.querySelector('#toc'); const b=document.querySelector('#btnToggleToc'); return JSON.stringify({hidden:t.classList.contains('hidden'), tip:b.dataset.tip}); })()`);
  await shot('app-tip-toc-collapsed.png');
  await evalJS(`document.querySelector('#btnToggleToc').click(); true`);
  await sleep(400);

  // 导轨按钮：提示应从右侧弹出
  await hover('.rail-btn[data-view="stats"]');
  report.tip.rail = await evalJS(`(() => { const t=document.querySelector('#tip'); const r=t.getBoundingClientRect(); return JSON.stringify({text:t.textContent.trim(), side:t.dataset.side, left:Math.round(r.left)}); })()`);
  await shot('app-tip-rail.png');

  // 折叠按钮：确认图标不再变成实心块
  await evalJS(`document.querySelector('#btnFoldAll').click(); true`);
  await sleep(600);
  report.foldState = await evalJS(`(() => { const b=document.querySelector('#btnFoldAll'); const s=b.querySelector('svg'); const paths=s.querySelectorAll('path'); return JSON.stringify({on:b.classList.contains('on'), tip:b.dataset.tip, paths:paths.length, fills:Array.from(paths).map(p=>getComputedStyle(p).fill), bg:getComputedStyle(b).backgroundColor, color:getComputedStyle(b).color}); })()`);
  await shot('app-tip-folded-on.png');

  console.log(JSON.stringify(report, null, 2));
  finish(0);
})().catch((e) => { console.error(e); process.exit(1); });
