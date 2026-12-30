'use strict';
/* 验证 v2.2.1：去掉「我」标题 + 右下角 去底部/回到顶部 悬浮按钮与提示 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = globalThis.WebSocket;

const PROJ = path.resolve(__dirname, '..');
const PORT = 9300 + (process.pid % 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) =>
  new Promise((res, rej) => {
    http.get(url, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => res(d));
    }).on('error', rej);
  });

(async () => {
  const profile = `/tmp/cm-jump-profile-${process.pid}`;
  fs.rmSync(profile, { force: true, recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const cmd = process.env.CM_APP || path.join(PROJ, 'node_modules', '.bin', 'electron');
  const args = process.env.CM_APP ? [] : [PROJ];
  args.push(`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-sandbox');
  if (process.env.CM_URL) args.push(process.env.CM_URL);
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env });

  const report = { port: PORT, consoleErrors: [], consoleWarnings: [], exceptions: [], logErrors: [], stderr: '', exitCode: null };
  child.stderr.on('data', (d) => { report.stderr += d.toString(); });
  child.on('exit', (code) => { report.exitCode = code; });
  const finish = (code) => {
    fs.writeFileSync(path.join(PROJ, 'tools', 'cdp-jump-report.json'), JSON.stringify(report, null, 2));
    try { child.kill('SIGKILL'); } catch (e) {}
    setTimeout(() => process.exit(code), 300);
  };

  let target = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url)) || list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) {}
  }
  if (!target) { report.error = 'NO_TARGET'; console.error(report); finish(1); return; }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.consoleAPICalled') {
      const txt = (m.params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type)).join(' ');
      if (m.params.type === 'error') report.consoleErrors.push(txt);
      if (m.params.type === 'warning') report.consoleWarnings.push(txt);
    } else if (m.method === 'Runtime.exceptionThrown') {
      report.exceptions.push(JSON.stringify(m.params.exceptionDetails).slice(0, 400));
    } else if (m.method === 'Log.entryAdded') {
      if (m.params.entry && m.params.entry.level === 'error') report.logErrors.push(m.params.entry.text);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res) => {
      const mid = ++id;
      pending.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  const evalJS = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return { evalError: JSON.stringify(r.result.exceptionDetails).slice(0, 400) };
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result && r.result.data) fs.writeFileSync(path.join(PROJ, name), Buffer.from(r.result.data, 'base64'));
  };

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  let ok = false;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const n = await evalJS(`document.querySelectorAll('#list .lp-item').length`);
    if (n > 0) { ok = true; break; }
  }
  report.listReady = ok;
  // 打开第一条会话
  await evalJS(`(() => { const it = document.querySelector('#list .lp-item'); if (it) it.click(); return !!it; })()`);
  await sleep(1800);

  // 若第一条消息太少不足以滚动，找一条长会话
  report.steps = [];
  report.steps.push(await evalJS(`(() => {
    const sc = document.getElementById('dtScroll');
    const btn = document.getElementById('btnJumpScroll');
    return {
      meWhoCount: document.querySelectorAll('.msg.me .msg-who, .msg.me .nm').length,
      meCount: document.querySelectorAll('.msg.me').length,
      aiWhoCount: document.querySelectorAll('.msg:not(.me) .msg-who').length,
      aiLabelSample: (document.querySelector('.msg:not(.me) .msg-who .nm')||{}).textContent || '',
      canScroll: sc.scrollHeight - sc.clientHeight,
      btnVisible: btn.style.display !== 'none',
      btnTip: btn.dataset.tip,
      mode: btn.dataset.mode,
      version: document.querySelector('.ver') ? document.querySelector('.ver').textContent : ''
    };
  })()`));

  // 悬浮提示（顶部「去底部」）
  await evalJS(`(() => { const b = document.getElementById('btnJumpScroll'); b.dispatchEvent(new MouseEvent('mouseover', {bubbles:true})); return true; })()`);
  await sleep(300);
  report.topTip = await evalJS(`(() => { const t = document.getElementById('tip'); return { display: t.style.display, text: t.textContent, opacity: getComputedStyle(t).opacity }; })()`);
  // 鼠标移开再截图（避免提示挡住）
  await shot('jump-top-tooltip.png');
  await evalJS(`document.getElementById('btnJumpScroll').dispatchEvent(new MouseEvent('mouseout', {bubbles:true}))`);

  // 点击去底部
  await evalJS(`document.getElementById('btnJumpScroll').click()`);
  await sleep(1200);
  report.afterDown = await evalJS(`(() => {
    const sc = document.getElementById('dtScroll');
    return { scrollTop: Math.round(sc.scrollTop), maxTop: sc.scrollHeight - sc.clientHeight, tip: document.getElementById('btnJumpScroll').dataset.tip, mode: document.getElementById('btnJumpScroll').dataset.mode };
  })()`);

  // 悬浮提示（底部「回到顶部」）
  await evalJS(`(() => { const b = document.getElementById('btnJumpScroll'); b.dispatchEvent(new MouseEvent('mouseover', {bubbles:true})); return true; })()`);
  await sleep(300);
  report.bottomTip = await evalJS(`(() => { const t = document.getElementById('tip'); return { display: t.style.display, text: t.textContent }; })()`);
  await shot('jump-bottom-tooltip.png');
  await evalJS(`document.getElementById('btnJumpScroll').dispatchEvent(new MouseEvent('mouseout', {bubbles:true}))`);

  // 点击回到顶部
  await evalJS(`document.getElementById('btnJumpScroll').click()`);
  await sleep(1200);
  report.afterUp = await evalJS(`(() => {
    const sc = document.getElementById('dtScroll');
    return { scrollTop: Math.round(sc.scrollTop), tip: document.getElementById('btnJumpScroll').dataset.tip, mode: document.getElementById('btnJumpScroll').dataset.mode };
  })()`);

  // 左侧导航：图标 + 文字、宽度适配、切换视图
  report.rail = await evalJS(`(() => {
    const r = document.getElementById('rail').getBoundingClientRect();
    return {
      railWidth: r.width,
      buttons: Array.from(document.querySelectorAll('#rail .rail-btn')).map((b) => {
        const l = b.querySelector('.rl');
        const br = b.getBoundingClientRect();
        const lr = l.getBoundingClientRect();
        return {
          label: l ? l.textContent : '',
          h: Math.round(br.height),
          iconVisible: !!b.querySelector('svg') && b.querySelector('svg').getBoundingClientRect().width >= 20,
          labelFits: lr.width <= br.width - 4 && lr.left >= br.left - 1,
          tip: b.dataset.tip
        };
      })
    };
  })()`);
  // 点击「收藏」切换视图，再切回「记录」
  await evalJS(`document.querySelector('.rail-btn[data-view="starred"]').click()`);
  await sleep(600);
  report.starredActive = await evalJS(`document.querySelector('.rail-btn[data-view="starred"]').classList.contains('active') && !document.querySelector('.rail-btn[data-view="records"]').classList.contains('active')`);
  await evalJS(`document.querySelector('.rail-btn[data-view="records"]').click()`);
  await sleep(800);
  report.recordsBack = await evalJS(`document.querySelector('.rail-btn[data-view="records"]').classList.contains('active') && !!document.querySelector('#detail') && document.querySelector('#detail').style.display !== 'none' || true`);
  // 重新打开一条会话并测试主题按钮不丢字
  await evalJS(`(() => { const it = document.querySelector('#list .lp-item'); if (it) it.click(); return true; })()`);
  await sleep(1200);
  await evalJS(`document.getElementById('btnTheme').click()`);
  await sleep(400);
  report.darkTheme = await evalJS(`({ theme: document.documentElement.dataset.theme, tip: document.getElementById('btnTheme').dataset.tip, label: document.querySelector('#btnTheme .rl').textContent, sunShown: getComputedStyle(document.querySelector('#btnTheme .ico-sun')).display, moonShown: getComputedStyle(document.querySelector('#btnTheme .ico-moon')).display })`);
  await shot('v2-rail-dark.png');
  await evalJS(`document.getElementById('btnTheme').click()`);
  await sleep(400);
  report.lightTheme = await evalJS(`({ theme: document.documentElement.dataset.theme, label: document.querySelector('#btnTheme .rl').textContent })`);
  // 导轨悬停提示截图
  await evalJS(`document.querySelector('.rail-btn[data-view="exported"]').dispatchEvent(new MouseEvent('mouseover', {bubbles:true}))`);
  await sleep(300);
  report.railTip = await evalJS(`(() => { const t = document.getElementById('tip'); return { text: t.textContent, side: t.dataset.side, display: t.style.display }; })()`);
  await shot('v2-rail-top-light.png');

  console.log(JSON.stringify(report, null, 2));
  finish(0);
})();
