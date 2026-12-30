/**
 * 本地验证脚本：直接以 Electron 主进程身份加载 app/main.js
 * 用法: env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tools/verify-local.js
 * 产出: app-ui.png / app-ui-dark.png / app-ui-detail.png / tools/verify-report.json
 */
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const PROJ = path.resolve(__dirname, '..');
const OUT = (n) => path.join(PROJ, n);
const report = { errors: [], console: [] };

require(path.join(PROJ, 'app', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  await sleep(9000);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    report.errors.push('NO_WINDOW');
    fs.writeFileSync(path.join(__dirname, 'verify-report.json'), JSON.stringify(report, null, 2));
    app.exit(2);
    return;
  }
  win.webContents.on('console-message', (e) => {
    const level = (e && e.level) || '';
    const msg = (e && e.message) || '';
    if (level === 'error' || level === 'warning') report.console.push({ level, msg: String(msg).slice(0, 300) });
  });

  const probe = async (label) => {
    const js = `(() => {
      const q = s => document.querySelector(s);
      const qq = s => Array.from(document.querySelectorAll(s));
      const chip = q('#syncChip'); const dot = q('#syncChip .dot');
      const root = document.documentElement;
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const userBubble = q('#dtInner .msg.user .txt');
      return JSON.stringify({
        themeAttr: root.dataset.theme,
        storedPref: (function(){ try { return localStorage.getItem('cm.theme'); } catch(e) { return 'ERR:'+e.name; } })(),
        clickCount: window.__cmClicks || 0,
        systemDark: window.matchMedia('(prefers-color-scheme: dark)').matches,
        colorScheme: getComputedStyle(root).colorScheme,
        bodyBg,
        navButtons: qq('.tb-nav .nav-btn').map(b => b.textContent.trim()),
        navCount: qq('.tb-nav .nav-btn').length,
        hasThemeBtn: !!q('#btnTheme'),
        hasSettingsBtn: !!q('#btnSettings'),
        themeBtnTitle: (q('#btnTheme')||{}).title || '',
        sunVisible: q('#btnTheme .ico-sun') ? getComputedStyle(q('#btnTheme .ico-sun')).display : null,
        moonVisible: q('#btnTheme .ico-moon') ? getComputedStyle(q('#btnTheme .ico-moon')).display : null,
        syncChipClass: chip ? chip.className : null,
        syncText: (q('#syncTxt')||{}).textContent || null,
        syncTitle: chip ? chip.title : null,
        syncDotBg: dot ? getComputedStyle(dot).backgroundColor : null,
        listItemCount: qq('#list .item').length,
        dayHeadCount: qq('#list .day-head').length,
        stateCardDisplay: q('#stateCard') ? getComputedStyle(q('#stateCard')).display : null,
        brokenImgCount: Array.from(document.images).filter(i => !i.complete || i.naturalWidth === 0).length,
        brokenImgs: Array.from(document.images).filter(i => !i.complete || i.naturalWidth === 0).map(i => (i.getAttribute('src')||'').slice(0,90)),
        userBubbleBg: userBubble ? getComputedStyle(userBubble).backgroundColor : null,
        textColor: getComputedStyle(document.body).color
      });
    })()`;
    const raw = await win.webContents.executeJavaScript(js);
    const obj = JSON.parse(raw);
    report[label] = obj;
    return obj;
  };

  /** 反复点击主题按钮直到进入目标主题 */
  const forceTheme = async (target) => {
    for (let i = 0; i < 4; i++) {
      const cur = await win.webContents.executeJavaScript(`document.documentElement.dataset.theme`);
      if (cur === target) return true;
      await win.webContents.executeJavaScript(`document.querySelector('#btnTheme').click()`);
      await sleep(700);
    }
    return false;
  };

  try {
    // 给主题按钮挂一个纯观察用的计数器，确认点击确实送达
    await win.webContents.executeJavaScript(`(() => {
      const b = document.querySelector('#btnTheme');
      b.addEventListener('click', () => { window.__cmClicks = (window.__cmClicks||0)+1; });
      return true;
    })()`);

    // 浅色
    report.forcedLight = await forceTheme('light');
    report.lightBefore = await probe('lightBefore');
    fs.writeFileSync(OUT('app-ui.png'), (await win.capturePage()).toPNG());

    // 深色
    report.forcedDark = await forceTheme('dark');
    report.darkAfter = await probe('darkAfter');
    fs.writeFileSync(OUT('app-ui-dark.png'), (await win.capturePage()).toPNG());

    // 点开第一条会话，看深色下的气泡与目录
    await win.webContents.executeJavaScript(`(() => { const it = document.querySelector('#list .item'); if (it) it.click(); return !!it; })()`);
    await sleep(2200);
    const detail = await win.webContents.executeJavaScript(`(() => {
      const q = s => document.querySelector(s);
      return JSON.stringify({
        dtTitle: (q('#dtTitle')||{}).textContent || '',
        msgCount: document.querySelectorAll('#dtInner .msg').length,
        qaCount: document.querySelectorAll('#dtInner .qa').length,
        tocItems: document.querySelectorAll('#tocList .toc-item').length
      });
    })()`);
    report.detail = JSON.parse(detail);
    report.darkDetail = await probe('darkDetail');
    fs.writeFileSync(OUT('app-ui-detail-dark.png'), (await win.capturePage()).toPNG());

    // 回到浅色
    await forceTheme('light');
    report.lightAgain = await probe('lightAgain');
    fs.writeFileSync(OUT('app-ui-detail.png'), (await win.capturePage()).toPNG());
  } catch (e) {
    report.errors.push('PROBE: ' + e.message);
  }

  fs.writeFileSync(path.join(__dirname, 'verify-report.json'), JSON.stringify(report, null, 2));
  console.log('VERIFY_REPORT_BEGIN\n' + JSON.stringify(report, null, 2) + '\nVERIFY_REPORT_END');
  app.exit(0);
});
