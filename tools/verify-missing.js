/**
 * 「未找到资料库」引导页验证：用空 HOME 启动，让 os.homedir() 指向空目录
 * 用法: HOME=/tmp/cm-empty-home env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --no-sandbox ... tools/verify-missing.js
 */
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const PROJ = path.resolve(__dirname, '..');
require(path.join(PROJ, 'app', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  await sleep(7000);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) { console.log('NO_WINDOW'); app.exit(2); return; }
  const report = {};
  try {
    const raw = await win.webContents.executeJavaScript(`(() => {
      const q = s => document.querySelector(s);
      const card = q('#stateCard');
      return JSON.stringify({
        stateCardDisplay: card ? getComputedStyle(card).display : null,
        scTitle: (q('#scTitle')||{}).textContent || '',
        scSub: (q('#scSub')||{}).textContent || '',
        scPath: (q('#scPath')||{}).textContent || '',
        listDisplay: q('#list') ? getComputedStyle(q('#list')).display : null,
        syncChipClass: (q('#syncChip')||{}).className || '',
        syncText: (q('#syncTxt')||{}).textContent || '',
        syncTitle: (q('#syncChip')||{}).title || '',
        themeAttr: document.documentElement.dataset.theme
      });
    })()`);
    report.probe = JSON.parse(raw);
    fs.writeFileSync(path.join(PROJ, 'app-ui-missing.png'), (await win.capturePage()).toPNG());
    report.shot = path.join(PROJ, 'app-ui-missing.png');
  } catch (e) {
    report.error = e.message;
  }
  fs.writeFileSync(path.join(__dirname, 'verify-missing.json'), JSON.stringify(report, null, 2));
  console.log('MISSING_REPORT_BEGIN\n' + JSON.stringify(report, null, 2) + '\nMISSING_REPORT_END');
  app.exit(0);
});
