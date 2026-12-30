'use strict';
/* 用纯浏览器壳验证离线快照 file:// 模式（与桌面 App 共用前端） */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const PROJ = path.resolve(__dirname, '..');
const PORT = 9400 + (process.pid % 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) => new Promise((res, rej) => {
  http.get(url, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(d)); }).on('error', rej);
});

(async () => {
  const env = { ...process.env, CM_TARGET_URL: process.env.CM_TARGET_URL };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const profile = `/tmp/cm-web-prof-${process.pid}`;
  const child = spawn(path.join(PROJ, 'node_modules', '.bin', 'electron'), ['/tmp/cm-web-host', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-sandbox'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let target = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (target) break;
    } catch (e) {}
  }
  if (!target) { console.error('NO_TARGET'); child.kill('SIGKILL'); process.exit(1); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let id = 0; const pending = new Map();
  const errors = [], warnings = [], exceptions = [], badNet = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.consoleAPICalled') {
      const txt = (m.params.args || []).map((a) => a.value !== undefined ? a.value : (a.description || '')).join(' ');
      if (m.params.type === 'error') errors.push(txt);
      if (m.params.type === 'warning') warnings.push(txt);
    } else if (m.method === 'Runtime.exceptionThrown') exceptions.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) badNet.push(m.params.response.status + ' ' + m.params.response.url.slice(-60));
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJS = async (ex) => (await send('Runtime.evaluate', { expression: ex, returnByValue: true, awaitPromise: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Network.enable'); await send('Page.enable');
  for (let i = 0; i < 40; i++) { await sleep(500); if ((await evalJS(`document.querySelectorAll('#list .lp-item').length`)) > 0) break; }
  await evalJS(`document.querySelector('#list .lp-item').click()`);
  await sleep(2000);
  const top = await evalJS(`(() => { const sc = document.getElementById('dtScroll'), b = document.getElementById('btnJumpScroll'); return { meWho: document.querySelectorAll('.msg.me .msg-who').length, meCount: document.querySelectorAll('.msg.me').length, mode: b.dataset.mode, tip: b.dataset.tip, btnVisible: b.style.display !== 'none', railW: document.getElementById('rail').getBoundingClientRect().width, labels: Array.from(document.querySelectorAll('#rail .rl')).map(x=>x.textContent) }; })()`);
  await evalJS(`document.getElementById('btnJumpScroll').click()`);
  await sleep(900);
  const bottom = await evalJS(`(() => { const sc = document.getElementById('dtScroll'), b = document.getElementById('btnJumpScroll'); return { atBottom: (sc.scrollHeight - sc.clientHeight - sc.scrollTop) < 3, tip: b.dataset.tip }; })()`);
  await evalJS(`document.getElementById('btnJumpScroll').dispatchEvent(new MouseEvent('mouseover', {bubbles:true}))`);
  await sleep(250);
  const tipShown = await evalJS(`({ text: document.getElementById('tip').textContent, display: document.getElementById('tip').style.display })`);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) fs.writeFileSync(path.join(PROJ, 'offline-jump-bottom.png'), Buffer.from(shot.result.data, 'base64'));
  await evalJS(`document.getElementById('btnJumpScroll').click()`);
  await sleep(900);
  const backTop = await evalJS(`(() => { const sc = document.getElementById('dtScroll'), b = document.getElementById('btnJumpScroll'); return { atTop: sc.scrollTop < 3, tip: b.dataset.tip }; })()`);
  console.log(JSON.stringify({ url: target.url.slice(0, 60), top, bottom, tipShown, backTop, errors, warnings, exceptions, badNet: badNet.filter(x => !x.includes('ERR_FILE_NOT_FOUND')) }, null, 2));
  child.kill('SIGKILL');
  process.exit(0);
})();
