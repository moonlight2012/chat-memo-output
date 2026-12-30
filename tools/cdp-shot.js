/**
 * 打包后的 .app 自动化验证 + 截图（通过 Chrome DevTools Protocol，无需 playwright）
 * 用法: node tools/cdp-shot.js
 * 产出: app-ui.png（列表视图）, app-ui-detail.png（详情视图）, tools/cdp-report.json
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const PROJ = path.resolve(__dirname, '..');
const APP = process.env.CM_APP
  || path.join(PROJ, 'dist', 'mac-arm64', 'Chat Memo 导出器.app', 'Contents', 'MacOS', 'Chat Memo 导出器');
const PORT = 9333;
const OUT_LIST = path.join(PROJ, 'app-ui.png');
const OUT_DETAIL = path.join(PROJ, 'app-ui-detail.png');
const REPORT = path.join(PROJ, 'tools', 'cdp-report.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) =>
  new Promise((res, rej) => {
    http
      .get(url, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => res(d));
      })
      .on('error', rej);
  });

// WebSocket 实现适配：优先用 Node 内置全局 WebSocket，其次 require('ws')
function makeWS(url) {
  if (typeof globalThis.WebSocket !== 'undefined') {
    return new globalThis.WebSocket(url);
  }
  const WSLib = require('ws');
  const ws = new WSLib(url);
  ws.onMessage = (fn) => ws.on('message', (d) => fn(typeof d === 'string' ? d : d.toString()));
  ws.onOpen = (fn) => ws.on('open', fn);
  ws.onClose = (fn) => ws.on('close', fn);
  ws.onError = (fn) => ws.on('error', (e) => fn(e.message || String(e)));
  return ws;
}

(async () => {
  if (!fs.existsSync(APP)) {
    console.error('APP_NOT_FOUND: ' + APP);
    process.exit(10);
  }
  fs.mkdirSync(path.dirname(REPORT), { recursive: true });

  const profile = '/tmp/chatmemo-cdp-profile';
  fs.rmSync(profile, { recursive: true, force: true });

  // 关键：WorkBuddy 环境里可能带 ELECTRON_RUN_AS_NODE=1，会让 Electron 二进制以纯 Node 模式运行
  // （表现为 "bad option: --remote-debugging-port=..."），必须移除
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const child = spawn(APP, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-sandbox', '--disable-gpu'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv,
  });
  let procLog = '';
  child.stdout.on('data', (d) => (procLog += d.toString()));
  child.stderr.on('data', (d) => (procLog += d.toString()));

  const report = { app: APP, consoleErrors: [], consoleWarnings: [], exceptions: [], logEntries: [], procLog: '' };

  const finish = (code) => {
    report.procLog = procLog.slice(0, 4000);
    try { fs.writeFileSync(REPORT, JSON.stringify(report, null, 2)); } catch (e) {}
    try { child.kill('SIGKILL'); } catch (e) {}
    setTimeout(() => process.exit(code), 300);
  };

  // 1) 等待调试端口 & 页面 target
  let target = null;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url)) || list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) {
      /* 端口还没起来 */
    }
  }
  if (!target) {
    console.error('NO_TARGET');
    report.error = 'NO_TARGET';
    finish(11);
    return;
  }
  report.targetUrl = target.url;

  // 2) 连接 CDP
  let ws;
  try {
    ws = makeWS(target.webSocketDebuggerUrl);
  } catch (e) {
    console.error('NO_WEBSOCKET: ' + e.message);
    report.error = 'NO_WEBSOCKET';
    finish(12);
    return;
  }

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
    if (m.id && pending.has(m.id)) {
      const { resolve } = pending.get(m.id);
      pending.delete(m.id);
      resolve(m);
      return;
    }
    if (m.method === 'Runtime.consoleAPICalled') {
      const text = (m.params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type)).join(' ');
      const entry = { type: m.params.type, text: String(text).slice(0, 500) };
      if (m.params.type === 'error') report.consoleErrors.push(entry);
      else if (m.params.type === 'warning') report.consoleWarnings.push(entry);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      report.exceptions.push({ text: String(d.text || ''), desc: String((d.exception && d.exception.description) || '').slice(0, 500) });
    } else if (m.method === 'Log.entryAdded') {
      const e = m.params.entry || {};
      report.logEntries.push({ level: e.level, source: e.source, text: String(e.text || '').slice(0, 400) });
    }
  };
  if (typeof ws.addEventListener === 'function') ws.addEventListener('message', (ev) => onMsg(ev.data));
  else ws.onMessage(onMsg);

  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++msgId;
      pending.set(id, { resolve });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');

  // 3) 等待资料库加载完成（会话列表出现）
  let state = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    const r = await send('Runtime.evaluate', {
      expression: `(() => {
        const l = document.querySelector('#list');
        return JSON.stringify({
          items: l ? l.querySelectorAll('.item').length : 0,
          heads: l ? Array.from(l.querySelectorAll('.day-head')).map(e=>e.textContent.trim()) : [],
          sync: (document.querySelector('#syncChip')||{}).className || '',
          syncTxt: (document.querySelector('#syncTxt')||{}).textContent || ''
        });
      })()`,
      returnByValue: true,
    });
    try {
      const v = JSON.parse(r.result.result.value);
      if (v.items > 0) { state = v; break; }
      state = v;
    } catch (e) {}
  }
  report.listState = state;

  // 4) DOM 全面体检
  const probe = await send('Runtime.evaluate', {
    expression: `(() => {
      const q = s => document.querySelector(s);
      const qq = s => Array.from(document.querySelectorAll(s));
      const l = q('#list');
      const items = qq('#list .item');
      const heads = qq('#list .day-head').map(e => e.textContent.trim());
      const icons = qq('#list .item .ico img');
      const swatches = qq('#list .item .ico .sw');
      const chip = q('#syncChip');
      const dot = q('#syncChip .dot');
      const brokenImgs = Array.from(document.images).filter(i => !i.complete || i.naturalWidth === 0);
      return JSON.stringify({
        title: document.title,
        listItemCount: items.length,
        dayHeads: heads,
        dayHeadCount: heads.length,
        headPatternOk: heads.every(h => /^(今天|昨天|更早|\\d{4}\\/\\d{2}\\/\\d{2})$/.test(h)),
        firstItems: items.slice(0,5).map(e => ({
          title: (e.querySelector('.tx')||{}).textContent || '',
          time: (e.querySelector('.tm')||{}).textContent || '',
          iconTag: e.querySelector('.ico') ? e.querySelector('.ico').firstElementChild.tagName : '',
          iconSrc: (e.querySelector('.ico img')||{}).src ? e.querySelector('.ico img').src.slice(0,32) : null
        })),
        sourceIconImgCount: icons.length,
        sourceIconSwatchCount: swatches.length,
        brokenImgCount: brokenImgs.length,
        brokenImgs: brokenImgs.slice(0,5).map(i=>i.src.slice(0,60)),
        syncChipClass: chip ? chip.className : null,
        syncText: (q('#syncTxt')||{}).textContent || null,
        syncDotBg: dot ? getComputedStyle(dot).backgroundColor : null,
        syncDotBoxShadow: dot ? getComputedStyle(dot).boxShadow : null,
        syncDotSize: dot ? (getComputedStyle(dot).width + 'x' + getComputedStyle(dot).height) : null,
        emptyStateDisplay: q('#emptyState') ? getComputedStyle(q('#emptyState')).display : null,
        detailDisplay: q('#detail') ? getComputedStyle(q('#detail')).display : null,
        tocDisplay: q('#toc') ? getComputedStyle(q('#toc')).display : null,
        appLogoSvg: q('.app-logo svg') ? q('.app-logo svg').getAttribute('d') : null
      });
    })()`,
    returnByValue: true,
  });
  try { report.probe = JSON.parse(probe.result.result.value); } catch (e) { report.probeRaw = probe; }

  // 5) 截图 1：列表视图
  const shot1 = await send('Page.captureScreenshot', { format: 'png' });
  if (shot1.result && shot1.result.data) {
    fs.writeFileSync(OUT_LIST, Buffer.from(shot1.result.data, 'base64'));
    report.shotList = OUT_LIST;
  }

  // 5b) 主题切换验证：浅色 -> 深色 -> 浅色
  const themeProbe = async () => {
    const r = await send('Runtime.evaluate', {
      expression: `(() => {
        const q = s => document.querySelector(s);
        const root = document.documentElement;
        return JSON.stringify({
          themeAttr: root.dataset.theme,
          colorScheme: getComputedStyle(root).colorScheme,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          textColor: getComputedStyle(document.body).color,
          sun: q('#btnTheme .ico-sun') ? getComputedStyle(q('#btnTheme .ico-sun')).display : null,
          moon: q('#btnTheme .ico-moon') ? getComputedStyle(q('#btnTheme .ico-moon')).display : null,
          storedPref: (function(){ try { return localStorage.getItem('cm.theme'); } catch(e) { return 'ERR'; } })(),
          navCount: document.querySelectorAll('.tb-nav .nav-btn').length,
          navLabels: Array.from(document.querySelectorAll('.tb-nav .nav-btn')).map(b => b.textContent.trim()),
          hasSettingsBtn: !!q('#btnSettings'),
          syncText: (q('#syncTxt')||{}).textContent || null,
          syncClass: (q('#syncChip')||{}).className || null
        });
      })()`,
      returnByValue: true,
    });
    try { return JSON.parse(r.result.result.value); } catch (e) { return { error: String(e) }; }
  };

  report.themeLight = await themeProbe();
  await send('Runtime.evaluate', {
    expression: `(() => { const b = document.querySelector('#btnTheme'); if (b) b.click(); return !!b; })()`,
    returnByValue: true,
  });
  await sleep(1200);
  report.themeDark = await themeProbe();
  const shotDark = await send('Page.captureScreenshot', { format: 'png' });
  if (shotDark.result && shotDark.result.data) {
    const p = path.join(PROJ, 'app-ui-dark.png');
    fs.writeFileSync(p, Buffer.from(shotDark.result.data, 'base64'));
    report.shotDark = p;
  }
  // 切回浅色
  await send('Runtime.evaluate', {
    expression: `(() => { const b = document.querySelector('#btnTheme'); if (b) b.click(); return !!b; })()`,
    returnByValue: true,
  });
  await sleep(1000);
  report.themeLightAgain = await themeProbe();

  // 6) 点击第一条会话 -> 详情视图
  await send('Runtime.evaluate', {
    expression: `(() => { const it = document.querySelector('#list .item'); if (it) it.click(); return !!it; })()`,
    returnByValue: true,
  });
  await sleep(2500);

  const detail = await send('Runtime.evaluate', {
    expression: `(() => {
      const q = s => document.querySelector(s);
      return JSON.stringify({
        detailDisplay: q('#detail') ? getComputedStyle(q('#detail')).display : null,
        dtTitle: (q('#dtTitle')||{}).textContent || '',
        dtMeta: (q('#dtMeta')||{}).textContent || '',
        msgCount: document.querySelectorAll('#dtInner .msg').length,
        qaCount: document.querySelectorAll('#dtInner .qa').length,
        firstMsgText: (document.querySelector('#dtInner .msg .txt')||{}).textContent || '',
        tocItems: document.querySelectorAll('#tocList .toc-item').length,
        tocDisplay: q('#toc') ? getComputedStyle(q('#toc')).display : null
      });
    })()`,
    returnByValue: true,
  });
  try { report.detail = JSON.parse(detail.result.result.value); } catch (e) {}

  // 7) 截图 2：详情视图
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  if (shot2.result && shot2.result.data) {
    fs.writeFileSync(OUT_DETAIL, Buffer.from(shot2.result.data, 'base64'));
    report.shotDetail = OUT_DETAIL;
  }

  // 8) 展开所有问答组后再截一张（验证折叠组渲染）
  await send('Runtime.evaluate', {
    expression: `(() => { const b = document.querySelector('#btnToggleAll'); if (b) b.click(); return !!b; })()`,
    returnByValue: true,
  });
  await sleep(2000);
  const shot3 = await send('Page.captureScreenshot', { format: 'png' });
  if (shot3.result && shot3.result.data) {
    const p = path.join(PROJ, 'app-ui-expanded.png');
    fs.writeFileSync(p, Buffer.from(shot3.result.data, 'base64'));
    report.shotExpanded = p;
  }

  console.log('CDP_REPORT_BEGIN');
  console.log(JSON.stringify(report, null, 2));
  console.log('CDP_REPORT_END');
  finish(0);
})().catch((e) => {
  console.error('SCRIPT_ERROR: ' + (e && e.stack ? e.stack : e));
  process.exit(13);
});
