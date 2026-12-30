/**
 * Chat Memo 导出器 v2 —— 界面自动化验证 + 截图（Chrome DevTools Protocol）
 *
 * 用法:
 *   node tools/cdp-v2.js                 # 跑源码（electron .）
 *   CM_APP="/path/to/Chat Memo 导出器.app/Contents/MacOS/Chat Memo 导出器" node tools/cdp-v2.js
 *
 * 产出: app-v2-*.png、tools/cdp-v2-report.json
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const PROJ = path.resolve(__dirname, '..');
const PORT = 9345;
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
  const profile = '/tmp/chatmemo-cdp-v2-profile';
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
  let procLog = '';
  child.stdout.on('data', (d) => (procLog += d.toString()));
  child.stderr.on('data', (d) => (procLog += d.toString()));

  const report = {
    consoleErrors: [], consoleWarnings: [], exceptions: [], logEntries: [], procLog: '',
  };

  const finish = (code) => {
    report.procLog = procLog.slice(0, 3000);
    try { fs.writeFileSync(path.join(PROJ, 'tools', 'cdp-v2-report.json'), JSON.stringify(report, null, 2)); } catch (e) {}
    try { child.kill('SIGKILL'); } catch (e) {}
    setTimeout(() => process.exit(code), 300);
  };

  // 1) 等待调试端口
  let target = null;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url)) || list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) { /* 端口未就绪 */ }
  }
  if (!target) { report.error = 'NO_TARGET'; console.error('NO_TARGET'); finish(11); return; }

  let ws;
  try { ws = makeWS(target.webSocketDebuggerUrl); } catch (e) { report.error = 'NO_WS'; finish(12); return; }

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
    if (m.id && pending.has(m.id)) { pending.get(m.id).resolve(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.consoleAPICalled') {
      const text = (m.params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type)).join(' ');
      const entry = { type: m.params.type, text: String(text).slice(0, 500) };
      if (m.params.type === 'error') report.consoleErrors.push(entry);
      else if (m.params.type === 'warning') report.consoleWarnings.push(entry);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      report.exceptions.push({ text: String(d.text || ''), desc: String((d.exception && d.exception.description) || '').slice(0, 400) });
    } else if (m.method === 'Log.entryAdded') {
      const e = m.params.entry || {};
      if (e.level === 'error') report.logEntries.push({ level: e.level, source: e.source, text: String(e.text || '').slice(0, 300) });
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
  const evalJS = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    const v = r.result && r.result.result ? r.result.result.value : undefined;
    if (typeof v === 'string') {
      try { return JSON.parse(v); } catch (e) { return { raw: v }; }
    }
    if (v === undefined) return { error: 'undefined', detail: JSON.stringify(r.result).slice(0, 300) };
    return v;
  };
  const shot = async (file) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result && r.result.data) {
      const p = path.join(PROJ, file);
      fs.writeFileSync(p, Buffer.from(r.result.data, 'base64'));
      report['shot_' + file] = p;
    }
  };

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');

  // 2) 等待会话列表出现
  let listState = null;
  for (let i = 0; i < 45; i++) {
    await sleep(1000);
    listState = await evalJS(`(() => {
      const l = document.querySelector('#list');
      return JSON.stringify({
        items: l ? l.querySelectorAll('.lp-item').length : 0,
        heads: l ? Array.from(l.querySelectorAll('.day-head')).map(e=>e.textContent.trim()) : [],
        sub: (document.querySelector('#lpSub')||{}).textContent || '',
        count: (document.querySelector('#lpCount')||{}).textContent || ''
      });
    })()`);
    if (listState && listState.items > 0) break;
  }
  report.listState = listState;

  // 3) 整体结构体检
  report.probe = await evalJS(`(() => {
    const q = s => document.querySelector(s);
    const qq = s => Array.from(document.querySelectorAll(s));
    const broken = Array.from(document.images).filter(i => !i.complete || i.naturalWidth === 0);
    return JSON.stringify({
      railButtons: qq('#rail .rail-btn').length,
      railViews: qq('#rail .rail-btn[data-view]').map(b=>b.dataset.view),
      listItems: qq('#list .lp-item').length,
      listTitles: qq('#list .lp-name').slice(0,4).map(e=>e.textContent.trim()),
      listPreviews: qq('#list .lp-row2').slice(0,3).map(e=>e.textContent.trim().slice(0,40)),
      listTimes: qq('#list .lp-time').slice(0,4).map(e=>e.textContent.trim()),
      avatars: qq('#list .lp-avatar').length,
      sourceIconImgs: qq('#list .lp-avatar img').length,
      tabs: qq('#lpTabs .tab').map(e=>e.textContent.trim()),
      dayHeads: qq('#list .day-head').map(e=>e.textContent.trim()),
      brokenImgCount: broken.length,
      brokenImgDetails: broken.map(i => ({ src: i.src.slice(0, 110), cls: i.className, parent: i.parentElement ? i.parentElement.className : '' })),
      lpCount: (q('#lpCount')||{}).textContent || '',
      lpSub: (q('#lpSub')||{}).textContent || '',
      lpDotClass: q('#lpDot') ? q('#lpDot').className : null,
      viewerWidth: q('#viewer') ? Math.round(q('#viewer').getBoundingClientRect().width) : null,
      railWidth: q('#rail') ? Math.round(q('#rail').getBoundingClientRect().width) : null,
      listWidth: q('#listPanel') ? Math.round(q('#listPanel').getBoundingClientRect().width) : null
    });
  })()`);

  await shot('app-v2-list.png');

  // 4) 打开第一条会话
  await evalJS(`(() => { const it = document.querySelector('#list .lp-item'); if (it) it.click(); return !!it; })()`);
  await sleep(2600);

  report.detail = await evalJS(`(() => {
    const q = s => document.querySelector(s);
    const first = q('#dtInner .msg');
    const copy = first ? first.querySelector('.copy') : null;
    const card = first ? first.querySelector('.msg-card') : null;
    return JSON.stringify({
      title: (q('#dtTitle')||{}).textContent || '',
      chip: (q('#dtChip')||{}).textContent || '',
      meta: (q('#dtMeta')||{}).textContent || '',
      msgCount: document.querySelectorAll('#dtInner .msg').length,
      userMsgs: document.querySelectorAll('#dtInner .msg.me').length,
      aiMsgs: document.querySelectorAll('#dtInner .msg:not(.me)').length,
      tocItems: document.querySelectorAll('#tocList .toc-item').length,
      tocDisplay: q('#toc') ? getComputedStyle(q('#toc')).display : null,
      firstWho: first ? (first.querySelector('.msg-who')||{}).textContent || '' : '',
      firstTime: first ? (first.querySelector('.msg-time')||{}).textContent || '' : '',
      copyBox: copy ? Math.round(copy.getBoundingClientRect().width) : null,
      cardBg: card ? getComputedStyle(card).backgroundColor : null,
      userCardBg: (() => { const c = q('#dtInner .msg.me .msg-card'); return c ? getComputedStyle(c).backgroundColor : null; })(),
      dividers: document.querySelectorAll('#dtInner .msg-divider').length,
      shots: document.querySelectorAll('#dtInner .shot').length,
      loadedShots: Array.from(document.images).filter(i => i.src.startsWith('data:')).length
    });
  })()`);

  await shot('app-v2-detail.png');

  // 5) 「+」弹出菜单
  await evalJS(`(() => { document.querySelector('#btnNew').click(); return 1; })()`);
  await sleep(900);
  report.plusMenu = await evalJS(`(() => {
    const m = document.querySelector('#popMenu');
    return JSON.stringify({
      visible: m ? m.style.display : null,
      items: m ? Array.from(m.querySelectorAll('.pm-item')).map(e=>e.textContent.trim()) : [],
      labels: m ? Array.from(m.querySelectorAll('.pm-label')).map(e=>e.textContent.trim()) : []
    });
  })()`);
  await shot('app-v2-plusmenu.png');
  await evalJS(`(() => { document.body.click(); return 1; })()`);
  await sleep(400);

  // 6) 深色主题
  await evalJS(`(() => { document.querySelector('#btnTheme').click(); return 1; })()`);
  await sleep(1100);
  report.dark = await evalJS(`(() => ({
    theme: document.documentElement.dataset.theme,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    panelBg: getComputedStyle(document.querySelector('#viewer')).backgroundColor
  }))()`);
  await shot('app-v2-dark.png');
  await evalJS(`(() => { document.querySelector('#btnTheme').click(); return 1; })()`);
  await sleep(900);

  // 7) 统计视图
  await evalJS(`(() => { document.querySelector('#rail .rail-btn[data-view="stats"]').click(); return 1; })()`);
  await sleep(1400);
  report.stats = await evalJS(`(() => ({
    visible: getComputedStyle(document.querySelector('#statsView')).display,
    cards: document.querySelectorAll('#svInner .sv-card').length,
    bars: document.querySelectorAll('#svInner .sv-bar').length,
    title: (document.querySelector('#svInner .sv-title')||{}).textContent || ''
  }))()`);
  await shot('app-v2-stats.png');

  // 8) 导出中心
  await evalJS(`(() => { document.querySelector('#rail .rail-btn[data-view="exported"]').click(); return 1; })()`);
  await sleep(1000);
  report.exportCenter = await evalJS(`(() => ({
    visible: getComputedStyle(document.querySelector('#exportView')).display,
    items: document.querySelectorAll('#evInner .ev-item').length,
    title: (document.querySelector('#evInner .ev-title')||{}).textContent || ''
  }))()`);
  await shot('app-v2-export.png');

  // 9) 命令面板
  await evalJS(`(() => { document.querySelector('#rail .rail-btn[data-view="records"]').click(); return 1; })()`);
  await sleep(800);
  await evalJS(`(() => {
    const e = new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true });
    document.dispatchEvent(e);
    return 1;
  })()`);
  await sleep(900);
  report.cmdk = await evalJS(`(() => ({
    visible: document.querySelector('#cmdk').style.display,
    rows: document.querySelectorAll('#cmdkList .cmdk-row').length,
    labels: Array.from(document.querySelectorAll('#cmdkList .pm-label')).map(e=>e.textContent.trim())
  }))()`);
  await shot('app-v2-cmdk.png');
  await evalJS(`(() => { const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }); document.dispatchEvent(e); return 1; })()`);
  await sleep(400);

  // 10) 设置抽屉
  await evalJS(`(() => { document.querySelector('#btnSettings').click(); return 1; })()`);
  await sleep(900);
  report.drawer = await evalJS(`(() => ({
    visible: document.querySelector('#drawer').style.display,
    sections: Array.from(document.querySelectorAll('#drBody .dr-sec h3')).map(e=>e.textContent.trim()),
    rows: document.querySelectorAll('#drBody .dr-row').length
  }))()`);
  await shot('app-v2-settings.png');
  await evalJS(`(() => { const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }); document.dispatchEvent(e); return 1; })()`);
  await sleep(400);

  // 11) 全文检索
  await evalJS(`(() => {
    const it = document.querySelector('#list .lp-item'); if (it) it.click();
    return 1;
  })()`);
  await sleep(1800);
  await evalJS(`(() => {
    const q = document.querySelector('#q');
    q.value = 'a';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    return 1;
  })()`);
  await sleep(1600);
  report.search = await evalJS(`(() => ({
    items: document.querySelectorAll('#list .lp-item').length,
    count: (document.querySelector('#lpCount')||{}).textContent || ''
  }))()`);
  await evalJS(`(() => { const q = document.querySelector('#q'); q.value=''; q.dispatchEvent(new Event('input',{bubbles:true})); return 1; })()`);
  await sleep(1200);

  // 12) 折叠回答
  await evalJS(`(() => { document.querySelector('#btnFoldAll').click(); return 1; })()`);
  await sleep(1200);
  report.fold = await evalJS(`(() => ({
    folded: document.querySelectorAll('#dtInner .msg.folded').length,
    foldBtns: document.querySelectorAll('#dtInner .msg-fold').length
  }))()`);
  await shot('app-v2-folded.png');

  console.log('CDP_V2_REPORT_BEGIN');
  console.log(JSON.stringify(report, null, 2));
  console.log('CDP_V2_REPORT_END');
  finish(0);
})().catch((e) => {
  console.error('SCRIPT_ERROR: ' + (e && e.stack ? e.stack : e));
  process.exit(13);
});
