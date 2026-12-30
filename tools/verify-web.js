/**
 * 用 Electron 当无头浏览器验证 Python 服务版的界面与主题切换
 * 用法: env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --no-sandbox ... tools/verify-web.js
 */
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const URL_BASE = process.env.CM_WEB || 'http://127.0.0.1:8765/';
const OUT = process.env.CM_WEB_OUT || '/tmp/py-web';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const win = new BrowserWindow({
    width: 1320, height: 860, show: false,
    webPreferences: { contextIsolation: true },
  });
  const errors = [];
  win.webContents.on('console-message', (e) => {
    if ((e.level || '') === 'error') errors.push(String(e.message).slice(0, 200));
  });
  try {
    await win.loadURL(URL_BASE);
    await sleep(5000);
    const probe = async () => {
      const raw = await win.webContents.executeJavaScript(`(() => {
        const q = s => document.querySelector(s);
        const root = document.documentElement;
        return JSON.stringify({
          themeAttr: root.dataset.theme,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          textColor: getComputedStyle(document.body).color,
          hasThemeBtn: !!q('#btnTheme'),
          sun: q('#btnTheme .ico-sun') ? getComputedStyle(q('#btnTheme .ico-sun')).display : null,
          moon: q('#btnTheme .ico-moon') ? getComputedStyle(q('#btnTheme .ico-moon')).display : null,
          storedPref: (function(){ try { return localStorage.getItem('cm.theme'); } catch(e){ return 'ERR'; } })(),
          listItems: document.querySelectorAll('#list .item, .conv, [data-key]').length,
          syncText: (q('#syncTxt')||{}).textContent || null,
          syncClass: (q('#syncChip')||{}).className || null
        });
      })()`);
      return JSON.parse(raw);
    };
    const light = await probe();
    fs.writeFileSync(path.join(OUT, 'web-light.png'), (await win.webContents.capturePage()).toPNG());

    await win.webContents.executeJavaScript(`document.querySelector('#btnTheme').click()`);
    await sleep(900);
    const dark = await probe();
    fs.writeFileSync(path.join(OUT, 'web-dark.png'), (await win.webContents.capturePage()).toPNG());

    await win.webContents.executeJavaScript(`document.querySelector('#btnTheme').click()`);
    await sleep(700);
    const back = await probe();

    // 打开第一条会话，验证消息行结构
    let detail = null;
    try {
      await win.webContents.executeJavaScript(`(() => { const it = document.querySelector('#list .item, .conv, [data-key]'); if (it) it.click(); return !!it; })()`);
      await sleep(2500);
      const raw = await win.webContents.executeJavaScript(`(() => {
        const q = s => document.querySelector(s);
        const first = q('#dtInner .msg') || q('#viewer .msg') || q('.msg');
        const time = first ? first.querySelector('.msg-time') : null;
        const copy = first ? first.querySelector('.copy') : null;
        return JSON.stringify({
          msgCount: document.querySelectorAll('.msg').length,
          hasAv: !!q('.msg .av'),
          hasWho: !!q('.msg .who'),
          actionRows: document.querySelectorAll('.msg-actions').length,
          timeText: time ? time.textContent.trim() : null,
          copyVisible: copy ? copy.getBoundingClientRect().width > 0 : false
        });
      })()`);
      detail = JSON.parse(raw);
      fs.writeFileSync(path.join(OUT, 'web-detail.png'), (await win.webContents.capturePage()).toPNG());
    } catch (e) {
      detail = { error: e.message };
    }

    console.log('WEB_REPORT_BEGIN');
    console.log(JSON.stringify({ light, dark, back, detail, errors }, null, 2));
    console.log('WEB_REPORT_END');
  } catch (e) {
    console.log('ERROR: ' + e.message);
  }
  app.exit(0);
});
