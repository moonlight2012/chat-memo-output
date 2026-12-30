/**
 * 临时脚本：直接验证主题切换与消息行布局
 * 用法：env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron app/main.js
 */
const { app, BrowserWindow } = require('electron');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'app', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'app', 'index.html'));
  await sleep(5000);

  const before = await win.webContents.executeJavaScript(`document.documentElement.dataset.theme + '|' + (localStorage.getItem('cm.theme')||'none')`);
  console.log('BEFORE:', before);

  await win.webContents.executeJavaScript(`document.querySelector('#btnTheme').click()`);
  await sleep(800);
  const after = await win.webContents.executeJavaScript(`document.documentElement.dataset.theme + '|' + (localStorage.getItem('cm.theme')||'none') + '|' + getComputedStyle(document.body).backgroundColor`);
  console.log('AFTER:', after);

  app.quit();
});
