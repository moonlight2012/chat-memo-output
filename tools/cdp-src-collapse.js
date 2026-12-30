'use strict';
/* 验证：工具模式组头浅色标识 + 折叠/展开 + 悬停提示 + 持久化（桌面 App / 离线 file://） */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const PROJ = path.resolve(__dirname, '..');
const PORT = 9500 + (process.pid % 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) => new Promise((res, rej) => {
  http.get(url, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(d)); }).on('error', rej);
});

(async () => {
  const isOff = !!process.env.CM_OFFLINE;
  const profile = `/tmp/cm-srccol-prof-${process.pid}`;
  const env = {
    ...process.env,
    CM_TARGET_URL: process.env.CM_TARGET_URL || 'file:///tmp/cm-web-host/index.html',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  let cmd, args;
  if (isOff) {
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
  const snapshot = `(() => {
    const groups = [];
    let cur = null;
    for (const el of document.querySelectorAll('#list > *')) {
      if (el.classList.contains('src-head')) {
        const st = getComputedStyle(el);
        cur = {
          src: el.dataset.srcToggle,
          label: el.querySelector('.dh-name').textContent,
          n: +el.querySelector('.dh-n').textContent,
          collapsed: el.classList.contains('collapsed'),
          aria: el.getAttribute('aria-expanded'),
          tip: el.dataset.tip,
          tag: el.tagName,
          bg: st.backgroundColor,
          radius: st.borderRadius,
          height: st.height,
          items: 0
        };
        groups.push(cur);
      } else if (el.classList.contains('lp-item') && cur) {
        cur.items++;
      }
    }
    const itemBg = (() => { const it = document.querySelector('#list .lp-item'); return it ? getComputedStyle(it).backgroundColor : ''; })();
    return {
      groupCount: groups.length,
      totalDomItems: document.querySelectorAll('#list .lp-item').length,
      itemBg,
      allBgSameAndTinted: groups.every(g => g.bg === groups[0].bg && g.bg !== itemBg && g.bg !== 'rgba(0, 0, 0, 0)'),
      allHeights32: groups.every(g => g.height === '32px'),
      groups: groups.map(g => ({ src: g.src, label: g.label, n: g.n, collapsed: g.collapsed, items: g.items, tip: g.tip, aria: g.aria, bg: g.bg, radius: g.radius }))
    };
  })()`;

  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  for (let i = 0; i < 40; i++) { await sleep(500); if ((await evalJS(`document.querySelectorAll('#list .lp-item').length`)) > 0) break; }

  // 切到工具模式
  await evalJS(`document.querySelector('#grpSeg [data-group-by="source"]').click()`);
  await sleep(350);
  report.initial = await evalJS(snapshot);

  // 点击第 2 个组头折叠（保留首组展开，截图更直观）
  const secondSrc = report.initial.groups[1].src;
  const secondN = report.initial.groups[1].n;
  await evalJS(`document.querySelector('#list .src-head[data-src-toggle="${secondSrc}"]').click()`);
  await sleep(350);
  await evalJS(`document.getElementById('list').scrollTop = 0`);
  await sleep(150);
  report.afterCollapseOne = await evalJS(snapshot);
  report.collapsedGroupDeltaOk = report.afterCollapseOne.totalDomItems === report.initial.totalDomItems - secondN;
  report.lsAfterCollapse = await evalJS(`localStorage.getItem('cm.srcCollapsed')`);

  // 鼠标悬停被折叠的组头 -> 提示「展开分组」
  await evalJS(`document.querySelector('#list .src-head[data-src-toggle="${secondSrc}"]').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
  await sleep(300);
  report.tipCollapsedHover = await evalJS(`({ text: document.getElementById('tip').textContent, shown: document.getElementById('tip').classList.contains('show') })`);
  await evalJS(`document.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); hideTip()`);

  await shot(isOff ? 'src-collapse-off-light.png' : 'src-collapse-light.png');

  // 再折叠第 3 个组头用于截图和持久化测试
  const thirdSrc = report.initial.groups[2].src;
  await evalJS(`document.querySelector('#list .src-head[data-src-toggle="${thirdSrc}"]').click()`);
  await sleep(300);
  await shot(isOff ? 'src-collapse2-off-light.png' : 'src-collapse2-light.png');

  // 深色模式截图
  await evalJS(`applyTheme('dark')`);
  await sleep(300);
  report.darkHeaderBg = await evalJS(`getComputedStyle(document.querySelector('#list .src-head')).backgroundColor`);
  await shot(isOff ? 'src-collapse-off-dark.png' : 'src-collapse-dark.png');
  await evalJS(`applyTheme('light')`);
  await sleep(250);

  // 额外把首组也折叠，截一张多个组头集中排列（展开 vs 收起）的效果图
  const firstSrc = report.initial.groups[0].src;
  await evalJS(`document.querySelector('#list .src-head[data-src-toggle="${firstSrc}"]').click()`);
  await sleep(300);
  await evalJS(`document.getElementById('list').scrollTop = 0`);
  await sleep(150);
  report.stackCheck = await evalJS(`(() => {
    const hs = Array.from(document.querySelectorAll('#list .src-head'));
    return hs.slice(0, 4).map(h => ({
      label: h.querySelector('.dh-name').textContent,
      collapsed: h.classList.contains('collapsed'),
      transform: getComputedStyle(h.querySelector('.dh-caret')).transform
    }));
  })()`);
  await shot(isOff ? 'src-collapse-stack-off.png' : 'src-collapse-stack.png');

  // 刷新页面验证持久化
  await send('Page.reload');
  await sleep(2500);
  for (let i = 0; i < 30; i++) { await sleep(500); if ((await evalJS(`document.querySelectorAll('#list .lp-item').length`)) > 0) break; }
  report.afterReload = await evalJS(snapshot);
  report.persistOk = report.afterReload.groups
    .filter((g) => g.src === firstSrc || g.src === secondSrc || g.src === thirdSrc)
    .every((g) => g.collapsed && g.items === 0 && g.tip === '展开分组' && g.aria === 'false');

  // 再点这几个组头恢复展开
  for (const s of [firstSrc, secondSrc, thirdSrc]) {
    await evalJS(`document.querySelector('#list .src-head[data-src-toggle="${s}"]').click()`);
    await sleep(180);
  }
  await sleep(300);
  report.afterReopen = await evalJS(snapshot);
  report.lsAfterReopen = await evalJS(`localStorage.getItem('cm.srcCollapsed')`);

  console.log(JSON.stringify(report, null, 2));
  finish(0);
})();
