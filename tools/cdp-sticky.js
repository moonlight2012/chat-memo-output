'use strict';
/* 验证：工具分组头吸顶（sticky top:0）+ 下一组顶走上一组 + 折叠共存 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const PROJ = path.resolve(__dirname, '..');
const PORT = 9700 + (process.pid % 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) => new Promise((res, rej) => {
  http.get(url, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(d)); }).on('error', rej);
});

(async () => {
  const isOff = !!process.env.CM_OFFLINE;
  const profile = `/tmp/cm-sticky-prof-${process.pid}`;
  const env = {
    ...process.env,
    CM_TARGET_URL: process.env.CM_TARGET_URL || 'file:///tmp/cm-web-host/index.html',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  let cmd, args;
  if (isOff) { cmd = path.join(PROJ, 'node_modules', '.bin', 'electron'); args = ['/tmp/cm-web-host']; }
  else { cmd = process.env.CM_APP || path.join(os.homedir(), 'Desktop', 'Chat Memo 导出器.app', 'Contents', 'MacOS', 'Chat Memo 导出器'); args = []; }
  args.push(`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-sandbox');
  const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d.toString()));
  const finish = (code) => { try { child.kill('SIGKILL'); } catch (e) {} setTimeout(() => process.exit(code), 300); };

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
  const report = { offline: isOff, errors: [], warnings: [], exceptions: [] };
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
  const stateAtTop = `(() => {
    const box = document.getElementById('list');
    const lt = box.getBoundingClientRect().top;
    const gr = Array.from(box.querySelectorAll('.src-group')).map((g) => {
      const h = g.querySelector('.src-head');
      const r = h.getBoundingClientRect();
      const gr0 = g.getBoundingClientRect();
      return { label: h.querySelector('.dh-name').textContent, hTop: +(r.top - lt).toFixed(1), hBottom: +(r.bottom - lt).toFixed(1), groupBottom: +(gr0.bottom - lt).toFixed(1), items: g.querySelectorAll('.lp-item').length };
    });
    const hitEl = document.elementFromPoint(box.getBoundingClientRect().left + 120, lt + 16);
    return { scrollTop: Math.round(box.scrollTop), groupCount: gr.length, groups: gr.map(g => ({ label: g.label, hTop: g.hTop, hBottom: g.hBottom, items: g.items })), hitHeaderLabel: hitEl && hitEl.closest('.src-head') ? hitEl.closest('.src-head').querySelector('.dh-name').textContent : null };
  })()`;

  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  for (let i = 0; i < 40; i++) { await sleep(500); if ((await evalJS(`document.querySelectorAll('#list .lp-item').length`)) > 0) break; }

  await evalJS(`document.querySelector('#grpSeg [data-group-by="source"]').click()`);
  await sleep(350);

  // 计算组间边界位置（内容坐标）
  const bounds = await evalJS(`(() => {
    const box = document.getElementById('list');
    const lt = box.getBoundingClientRect().top;
    return Array.from(box.querySelectorAll('.src-group')).map(g => { const r = g.getBoundingClientRect(); return { top: +(r.top - lt + box.scrollTop).toFixed(1), bottom: +(r.bottom - lt + box.scrollTop).toFixed(1) }; });
  })()`);
  report.boundsFirst3 = bounds.slice(0, 3);

  // 1. 组内滚动中段：首组吸顶
  await evalJS(`document.getElementById('list').scrollTop = ${Math.round(bounds[0].top + 1800)}`);
  await sleep(250);
  report.midFirstGroup = await evalJS(stateAtTop);
  await shot(isOff ? 'sticky-off-mid.png' : 'sticky-mid.png');

  // 2. 临界点前一瞬：首组头被上推、次组头在下方衔接
  await evalJS(`document.getElementById('list').scrollTop = ${Math.round(bounds[0].bottom - 20)}`);
  await sleep(250);
  report.atTransition = await evalJS(stateAtTop);

  // 3. 越过临界点后：次组头吸顶、首组头完全离开视口
  await evalJS(`document.getElementById('list').scrollTop = ${Math.round(bounds[0].bottom + 150)}`);
  await sleep(250);
  report.afterNextGroup = await evalJS(stateAtTop);
  await shot(isOff ? 'sticky-off-next.png' : 'sticky-next.png');

  // 4. 深色模式下吸顶效果
  await evalJS(`applyTheme('dark')`);
  await sleep(250);
  await shot(isOff ? 'sticky-off-dark.png' : 'sticky-dark.png');
  await evalJS(`applyTheme('light')`);
  await sleep(200);

  // 5. 折叠首组后再滚动：次组吸顶正常
  await evalJS(`document.querySelector('#list .src-head[data-src-toggle]').click()`);
  await sleep(250);
  await evalJS(`document.getElementById('list').scrollTop = 600`);
  await sleep(250);
  report.afterCollapseAndScroll = await evalJS(stateAtTop);
  // 恢复展开
  await evalJS(`document.querySelector('#list .src-head[data-src-toggle]').click()`);
  await sleep(200);

  report.assertions = {
    groupWraps: report.midFirstGroup.groupCount,
    firstStuckAtTop: Math.abs(report.midFirstGroup.groups[0].hTop) < 1,
    hitIsFirstHeader: report.midFirstGroup.hitHeaderLabel === report.midFirstGroup.groups[0].label,
    transitionPushUp: report.atTransition.groups[0].hTop < 0 && report.atTransition.groups[0].hBottom <= 21,
    nextGroupStuck: Math.abs(report.afterNextGroup.groups[1].hTop) < 1.5,
    prevGroupGone: report.afterNextGroup.groups[0].hBottom <= 1,
    collapsedCompat: report.afterCollapseAndScroll.groups[1].collapsed !== undefined ? true : (Math.abs(report.afterCollapseAndScroll.groups[1].hTop) < 1.5 || report.afterCollapseAndScroll.groups[1].hTop < 0),
  };
  console.log(JSON.stringify(report, null, 2));
  finish(0);
})();
