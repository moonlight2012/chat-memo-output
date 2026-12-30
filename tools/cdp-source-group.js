'use strict';
/* 验证：Gemini/豆包详情图标与名称 + 中间头像无底色 + 列表按时间/按工具分组切换 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const PROJ = path.resolve(__dirname, '..');
const PORT = 9300 + (process.pid % 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) => new Promise((res, rej) => {
  http.get(url, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(d)); }).on('error', rej);
});

(async () => {
  const profile = `/tmp/cm-srcgrp-prof-${process.pid}`;
  const env = { ...process.env, CM_TARGET_URL: process.env.CM_TARGET_URL || 'file:///tmp/cm-web-host/index.html' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  let cmd, args;
  if (process.env.CM_OFFLINE) {
    cmd = path.join(PROJ, 'node_modules', '.bin', 'electron');
    args = ['/tmp/cm-web-host'];
  } else {
    cmd = process.env.CM_APP || path.join(os.homedir(), 'Desktop', 'Chat Memo 导出器.app', 'Contents', 'MacOS', 'Chat Memo 导出器');
    args = [];
  }
  args.push(`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-sandbox');
  const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d.toString()));

  const report = { offline: !!process.env.CM_OFFLINE, errors: [], warnings: [], exceptions: [] };
  const finish = (code) => {
    try { child.kill('SIGKILL'); } catch (e) {}
    setTimeout(() => process.exit(code), 300);
  };

  let target = null;
  for (let i = 0; i < 70; i++) {
    await sleep(500);
    try {
      const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (target) break;
    } catch (e) {}
  }
  if (!target) { console.error('NO_TARGET', stderr.slice(0, 400)); finish(1); return; }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.consoleAPICalled') {
      const txt = (m.params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || '')).join(' ');
      if (m.params.type === 'error') report.errors.push(txt);
      if (m.params.type === 'warning') report.warnings.push(txt);
    } else if (m.method === 'Runtime.exceptionThrown') {
      report.exceptions.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    }
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJS = async (ex) => {
    const r = await send('Runtime.evaluate', { expression: ex, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return { evalError: JSON.stringify(r.result.exceptionDetails).slice(0, 400) };
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result && r.result.data) fs.writeFileSync(path.join(PROJ, name), Buffer.from(r.result.data, 'base64'));
  };

  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  for (let i = 0; i < 40; i++) { await sleep(500); if ((await evalJS(`document.querySelectorAll('#list .lp-item').length`)) > 0) break; }

  report.defaultGroupBy = await evalJS(`S.groupBy`);
  for (const [srcKey, expectLabel, tag] of [['gemini-web', 'Gemini', 'gemini'], ['doubao-web', '豆包', 'doubao']]) {
    await evalJS(`(async () => { const it = S.list.find(x => x.source === '${srcKey}'); S.active = it.key; renderList(); await showDetail(it.key); return true; })()`);
    await sleep(1500);
    report[tag] = await evalJS(`(() => {
      const avs = Array.from(document.querySelectorAll('#dtInner .msg:not(.me) .msg-av'));
      const imgs = avs.map(a => a.querySelector('img')).filter(Boolean);
      const bgs = new Set(avs.map(a => getComputedStyle(a).backgroundColor));
      return {
        source: S.detail.source,
        label: S.detail.label,
        avCount: avs.length,
        imgCount: imgs.length,
        allImgsLoaded: imgs.length > 0 && imgs.every(im => im.complete && im.naturalWidth > 0),
        bgTransparent: Array.from(bgs).every(b => b === 'rgba(0, 0, 0, 0)' || b === 'transparent'),
        nmSample: (document.querySelector('#dtInner .msg:not(.me) .nm') || {}).textContent || '',
        chipText: document.getElementById('dtChip').textContent,
        chipImgOk: (() => { const im = document.querySelector('#dtChip img'); return !!(im && im.complete && im.naturalWidth > 0); })()
      };
    })()`);
    if (tag === 'doubao') await shot(process.env.CM_OFFLINE ? 'grp-off-doubao.png' : 'grp-doubao.png');
    if (tag === 'gemini') await shot(process.env.CM_OFFLINE ? 'grp-off-gemini.png' : 'grp-gemini.png');
  }

  // 时间模式头数
  report.timeHeads = await evalJS(`({ total: document.querySelectorAll('#list .day-head').length, srcHeads: document.querySelectorAll('#list .src-head').length })`);
  // 切到「工具」
  await evalJS(`document.querySelector('#grpSeg [data-group-by="source"]').click()`);
  await sleep(400);
  report.sourceMode = await evalJS(`(() => {
    const groups = [];
    let cur = null;
    for (const el of document.querySelectorAll('#list > *')) {
      if (el.classList.contains('src-head')) { cur = { label: el.querySelector('span:nth-child(2)').textContent, n: +el.querySelector('.dh-n').textContent, items: 0, allMatch: true, iconOk: !!(el.querySelector('.dh-ic img') || el.querySelector('.dh-ic .sw')) }; groups.push(cur); }
      else if (el.classList.contains('lp-item') && cur) {
        cur.items++;
        const it = S.list.find(x => x.key === el.dataset.key);
        if (!it || (it.label || it.source) !== cur.label) cur.allMatch = false;
      }
    }
    return {
      segActive: document.querySelector('#grpSeg [data-group-by="source"]').classList.contains('active'),
      groupCount: groups.length,
      groups: groups.map(g => g.label + '(' + g.n + ')'),
      sumCount: groups.reduce((s, g) => s + g.n, 0),
      domItemCount: document.querySelectorAll('#list .lp-item').length,
      allItemsMatchGroup: groups.every(g => g.allMatch),
      allGroupIconsOk: groups.every(g => g.iconOk),
      ls: localStorage.getItem('cm.listGroupBy')
    };
  })()`);
  // 滚到 Gemini 分组头附近截图（展示多个工具分组）
  await evalJS(`(() => { const hs = Array.from(document.querySelectorAll('#list .src-head')); const h = hs.find(x => x.textContent.includes('Gemini')) || hs[0]; const list = document.getElementById('list'); list.scrollTop += (h.getBoundingClientRect().top - list.getBoundingClientRect().top) - 8; return true; })()`);
  await sleep(300);
  await shot(process.env.CM_OFFLINE ? 'grp-off-list-source.png' : 'grp-list-source.png');

  console.log(JSON.stringify(report, null, 2));
  finish(0);
})();
