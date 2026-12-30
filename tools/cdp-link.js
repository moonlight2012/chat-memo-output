'use strict';
/* 验证链接显示：识别本地路径链接 / 生成链接卡片 / 悬停气泡显示完整地址 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJ = path.resolve(__dirname, '..');
const PORT = 9300 + (process.pid % 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) => new Promise((res, rej) => {
  http.get(url, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(d)); }).on('error', rej);
});

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  let cmd, args;
  if (process.env.CM_OFFLINE) {
    cmd = path.join(PROJ, 'node_modules', '.bin', 'electron');
    args = ['/tmp/cm-web-host'];
    env.CM_TARGET_URL = process.env.CM_TARGET_URL || 'file:///tmp/cm-web-host/index.html';
  } else {
    cmd = process.env.CM_APP || path.join(os.homedir(), 'Desktop', 'Chat Memo 导出器.app', 'Contents', 'MacOS', 'Chat Memo 导出器');
    args = [];
  }
  args.push(`--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/cm-lnk-${process.pid}`, '--no-sandbox');

  const child = spawn(cmd, args, { env });
  let target = null;
  for (let i = 0; i < 70; i++) {
    await sleep(400);
    try {
      const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (target) break;
    } catch (e) { /* 等窗口 */ }
  }
  if (!target) { console.error('NO_TARGET'); child.kill('SIGKILL'); process.exit(1); }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });

  let id = 0; const pending = new Map();
  const errors = [], warnings = [], exceptions = [], badNet = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.consoleAPICalled') {
      const txt = (m.params.args || []).map((a) => a.value !== undefined ? a.value : (a.description || '')).join(' ');
      if (m.params.type === 'error') errors.push(txt);
      if (m.params.type === 'warning') warnings.push(txt);
    } else if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    } else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
      badNet.push(m.params.response.status + ' ' + m.params.response.url.split('/').pop());
    }
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJS = async (ex) => {
    const r = await send('Runtime.evaluate', { expression: ex, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return { __err: JSON.stringify(r.result.exceptionDetails).slice(0, 300) };
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Network.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });

  // 等待列表加载
  for (let i = 0; i < 50; i++) { await sleep(400); if ((await evalJS(`document.querySelectorAll('#list .lp-item').length`)) > 0) break; }

  // 找到那条含本地路径链接的会话（codex 来源，标题含"已更新"或正文含企业微信员工列表）
  const found = await evalJS(`(() => {
    const items = Array.from(document.querySelectorAll('#list .lp-item'));
    for (const it of items) {
      const t = (it.textContent || '');
      if (t.includes('企业微信') || t.includes('已更新')) return { idx: Array.from(items).indexOf(it), text: t.slice(0, 90) };
    }
    return { idx: -1, text: null, total: items.length };
  })()`);

  // 逐个打开会话，扫描含**本地路径**链接的消息（复现用户截图的场景）
  let hit = null;
  const total = await evalJS(`document.querySelectorAll('#list .lp-item').length`);
  for (let i = 0; i < Math.min(total, 120); i++) {
    await evalJS(`document.querySelectorAll('#list .lp-item')[${i}].click()`);
    await sleep(600);
    const n = await evalJS(`(() => Array.from(document.querySelectorAll('#dtInner a.lnk')).filter(a => a.dataset.kind !== 'web').length)()`);
    if (n > 0) { hit = i; break; }
  }

  const report = { found, hitIndex: hit };
  if (hit !== null) {
    await sleep(1200);   // 等 pageTitle 异步回填
    report.links = await evalJS(`(() => Array.from(document.querySelectorAll('#dtInner a.lnk')).map(a => ({
      text: a.textContent.trim().slice(0, 50),
      url: a.dataset.url,
      kind: a.dataset.kind,
      title: a.dataset.title,
      sub: a.dataset.sub,
      tip: a.dataset.tip,
      tipWrap: a.dataset.tipWrap,
      hasIcon: getComputedStyle(a, '::before').content !== 'none'
    })))()`);
    report.cards = await evalJS(`(() => Array.from(document.querySelectorAll('#dtInner .lnk-card')).map(c => ({
      url: c.dataset.url, kind: c.dataset.kind,
      title: c.querySelector('.lc-title') ? c.querySelector('.lc-title').textContent : null,
      sub: c.querySelector('.lc-sub') ? c.querySelector('.lc-sub').textContent : null,
      hasOpen: !!c.querySelector('.lc-open'), hasMore: !!c.querySelector('.lc-more'),
      icoClass: c.querySelector('.lc-ico') ? c.querySelector('.lc-ico').className : null
    })))()`);
    report.cardCount = report.cards.length;
    // 悬停第一个链接，检查气泡内容
    const r = await evalJS(`(() => { const a = document.querySelector('#dtInner a.lnk');
      a.scrollIntoView({block:'center'});
      const b = a.getBoundingClientRect();
      return { x: Math.round(b.x + b.width/2), y: Math.round(b.y + b.height/2) }; })()`);
    await sleep(300);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y, buttons: 0 });
    await sleep(300);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x + 1, y: r.y, buttons: 0 });
    await sleep(900);
    report.tooltip = await evalJS(`(() => { const t = document.getElementById('tip');
      return { text: t.textContent.trim().slice(0,120), shown: t.style.display === 'block', wrap: t.classList.contains('wrap'),
        maxW: getComputedStyle(t).maxWidth, ws: getComputedStyle(t).whiteSpace,
        ownerIsLink: !!(document.querySelector('#dtInner a.lnk') && document.querySelector('#dtInner a.lnk').dataset.tip) }; })()`);
    // 截图：卡片区域
    const clip = await evalJS(`(() => { const c = document.querySelector('#dtInner .lnk-card');
      if (!c) return null; c.scrollIntoView({block:'center'});
      const b = c.getBoundingClientRect();
      return { x: Math.max(0, b.x - 16), y: Math.max(0, b.y - 20), width: b.width + 32, height: b.height + 40, scale: 2 }; })()`);
    if (clip) {
      await sleep(400);
      const shot = await send('Page.captureScreenshot', { format: 'png', clip });
      if (shot.result && shot.result.data) fs.writeFileSync(path.join(PROJ, 'link-card.png'), Buffer.from(shot.result.data, 'base64'));
    }
    // 整页截图
    const full = await send('Page.captureScreenshot', { format: 'png' });
    if (full.result && full.result.data) fs.writeFileSync(path.join(PROJ, 'link-page.png'), Buffer.from(full.result.data, 'base64'));
  }

  report.errors = errors; report.warnings = warnings; report.exceptions = exceptions; report.badNet = badNet;
  console.log(JSON.stringify(report, null, 1));
  child.kill('SIGKILL');
  process.exit(0);
})();
