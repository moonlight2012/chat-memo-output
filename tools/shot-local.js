/**
 * 兜底截图方案：不依赖 CDP 调试端口，直接以 Electron 主进程身份加载 app/main.js
 * 用法: env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tools/shot-local.js
 * 产出: app-ui.png / app-ui-detail.png / app-ui-expanded.png + tools/local-report.json
 */
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const PROJ = path.resolve(__dirname, '..');
const OUT = (n) => path.join(PROJ, n);
const report = { errors: [], console: [] };

// 复用应用自身的 main.js（注册 IPC、创建窗口、加载资料库）
require(path.join(PROJ, 'app', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  await sleep(9000);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    report.errors.push('NO_WINDOW');
    fs.writeFileSync(path.join(__dirname, 'local-report.json'), JSON.stringify(report, null, 2));
    app.exit(2);
    return;
  }
  win.webContents.on('console-message', (e) => {
    const level = (e && e.level) || '';
    const msg = (e && e.message) || '';
    if (level === 'error') report.console.push({ level, msg: String(msg).slice(0, 300) });
  });

  try {
    const probe = await win.webContents.executeJavaScript(`(() => {
      const q = s => document.querySelector(s);
      const qq = s => Array.from(document.querySelectorAll(s));
      const items = qq('#list .item');
      const heads = qq('#list .day-head').map(e => e.textContent.trim());
      const chip = q('#syncChip'); const dot = q('#syncChip .dot');
      return JSON.stringify({
        listItemCount: items.length,
        dayHeads: heads.slice(0, 12),
        dayHeadCount: heads.length,
        headPatternOk: heads.every(h => /^(今天|昨天|更早|\\d{4}\\/\\d{2}\\/\\d{2})$/.test(h)),
        sourceIconImgCount: qq('#list .item .ico img').length,
        sourceIconSwatchCount: qq('#list .item .ico .sw').length,
        brokenImgCount: Array.from(document.images).filter(i => !i.complete || i.naturalWidth === 0).length,
        syncChipClass: chip ? chip.className : null,
        syncText: (q('#syncTxt')||{}).textContent || null,
        syncDotBg: dot ? getComputedStyle(dot).backgroundColor : null,
        syncDotSize: dot ? (getComputedStyle(dot).width + 'x' + getComputedStyle(dot).height) : null,
        emptyStateDisplay: q('#emptyState') ? getComputedStyle(q('#emptyState')).display : null,
        detailDisplay: q('#detail') ? getComputedStyle(q('#detail')).display : null
      });
    })()`);
    report.probe = JSON.parse(probe);
  } catch (e) {
    report.errors.push('PROBE: ' + e.message);
  }

  try {
    const img = await win.capturePage();
    fs.writeFileSync(OUT('app-ui.png'), img.toPNG());
    report.shotList = OUT('app-ui.png');
  } catch (e) {
    report.errors.push('SHOT1: ' + e.message);
  }

  // 点开第一条会话
  try {
    await win.webContents.executeJavaScript(`(() => { const it = document.querySelector('#list .item'); if (it) it.click(); return !!it; })()`);
    await sleep(2500);
    const detail = await win.webContents.executeJavaScript(`(() => {
      const q = s => document.querySelector(s);
      return JSON.stringify({
        dtTitle: (q('#dtTitle')||{}).textContent || '',
        dtMeta: (q('#dtMeta')||{}).textContent || '',
        msgCount: document.querySelectorAll('#dtInner .msg').length,
        qaCount: document.querySelectorAll('#dtInner .qa').length,
        tocItems: document.querySelectorAll('#tocList .toc-item').length,
        detailDisplay: q('#detail') ? getComputedStyle(q('#detail')).display : null
      });
    })()`);
    report.detail = JSON.parse(detail);
    const img2 = await win.capturePage();
    fs.writeFileSync(OUT('app-ui-detail.png'), img2.toPNG());
    report.shotDetail = OUT('app-ui-detail.png');

    await win.webContents.executeJavaScript(`(() => { const b = document.querySelector('#btnToggleAll'); if (b) b.click(); })()`);
    await sleep(2000);
    const img3 = await win.capturePage();
    fs.writeFileSync(OUT('app-ui-expanded.png'), img3.toPNG());
    report.shotExpanded = OUT('app-ui-expanded.png');
  } catch (e) {
    report.errors.push('SHOT2: ' + e.message);
  }

  fs.writeFileSync(path.join(__dirname, 'local-report.json'), JSON.stringify(report, null, 2));
  console.log('LOCAL_REPORT_BEGIN\n' + JSON.stringify(report, null, 2) + '\nLOCAL_REPORT_END');
  app.exit(0);
});
