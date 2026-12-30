/**
 * Electron 主进程
 * =============
 * 负责：创建窗口、菜单栏、IPC 处理（数据查询与导出）、同步调度。
 * 数据读取交给 library.js，导出交给 exporter.js。
 */
'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');

const { Store } = require('./library');
const { sanitize, buildMarkdown, buildCsv, buildZip } = require('./exporter');

let mainWindow = null;
let store = null;
let pollTimer = null;
let watchTimer = null;

const POLL_MS = 5000;      // 轮询兜底间隔
const WATCH_DEBOUNCE = 400; // 文件监听去抖

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 640,
    title: 'Chat Memo 导出器',
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17191b' : '#f3f4f6',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 13, y: 18 },
    vibrancy: 'under-window',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // 外部链接用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.env.CHATMEMO_DEV === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

/* ==================== 同步调度 ==================== */

/** 资料库有变动 → 重载 → 通知渲染层 */
function reloadAndNotify(force) {
  try {
    const changed = store.refreshIfChanged(force);
    // 监听目录可能随新建来源目录而变化，重载后重新挂一遍
    if (changed) setupWatcher();
    if (changed && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('library-changed', store.snapshot());
    }
    return changed;
  } catch (e) {
    console.error('[chatmemo] 同步失败:', e.message);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('library-error', { message: e.message });
    }
    return false;
  }
}

function setupWatcher() {
  store.watch(() => {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => reloadAndNotify(false), WATCH_DEBOUNCE);
  });
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => reloadAndNotify(false), POLL_MS);
}

/* ==================== IPC ==================== */
function registerIpc() {
  // 元信息：只读取当前状态，不触发重载（同步由轮询 / 监听驱动）
  ipcMain.handle('meta', () => store.snapshot());

  ipcMain.handle('list', (_e, { source, q, full } = {}) => store.list({ source, q, full }));

  ipcMain.handle('detail', (_e, key) => store.detail(key));

  // 立即同步：强制整库重载
  ipcMain.handle('refresh', () => {
    const changed = reloadAndNotify(true);
    const snap = store.snapshot();
    snap.changed = changed;
    return snap;
  });

  ipcMain.handle('icons', () => {
    try {
      const p = path.join(__dirname, '..', 'assets', 'icons.json');
      return JSON.parse(fs.readFileSync(p, 'utf-8'));
    } catch {
      return {};
    }
  });

  // 读取附件（用于预览与灯箱）
  ipcMain.handle('attachment', (_e, rel) => {
    const abs = store.resolveAttachment(rel);
    if (!abs) return null;
    try {
      const buf = fs.readFileSync(abs);
      const ext = path.extname(abs).toLowerCase();
      const mime = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
        '.bmp': 'image/bmp',
      }[ext] || 'application/octet-stream';
      return { data: buf.toString('base64'), mime, name: path.basename(abs) };
    } catch {
      return null;
    }
  });

  // 导出
  ipcMain.handle('export', async (_e, { keys, format, attachments }) => {
    const details = keys.map((k) => store.detail(k)).filter(Boolean);
    if (!details.length) return { error: '未选择任何会话' };

    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');

    if (format === 'markdown') {
      const body =
        details.length === 1
          ? buildMarkdown(details[0])
          : details.map((d) => buildMarkdown(d)).join('\n\n\n---\n\n\n');
      const name = details.length === 1 ? sanitize(details[0].title) + '.md' : `chatmemo-${stamp}.md`;
      return { data: Buffer.from(body, 'utf-8'), name, mime: 'text/markdown' };
    }
    if (format === 'json') {
      const payload = details.length === 1 ? details[0] : details;
      const name = details.length === 1 ? sanitize(details[0].title) + '.json' : `chatmemo-${stamp}.json`;
      return { data: Buffer.from(JSON.stringify(payload, null, 2), 'utf-8'), name, mime: 'application/json' };
    }
    if (format === 'csv') {
      return {
        data: Buffer.from(buildCsv(details), 'utf-8'),
        name: `chatmemo-${stamp}.csv`,
        mime: 'text/csv',
      };
    }
    // zip
    const buf = buildZip(details, store, attachments);
    return { data: buf, name: `chatmemo-export-${stamp}.zip`, mime: 'application/zip' };
  });

  // 另存为对话框
  ipcMain.handle('save-as', async (_e, { data, name, mime }) => {
    const ext = path.extname(name) || '';
    const filters =
      ext === '.md'
        ? [{ name: 'Markdown', extensions: ['md'] }]
        : ext === '.json'
        ? [{ name: 'JSON', extensions: ['json'] }]
        : ext === '.csv'
        ? [{ name: 'CSV', extensions: ['csv'] }]
        : ext === '.zip'
        ? [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
        : [{ name: '所有文件', extensions: ['*'] }];
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出 Chat Memo 会话',
      defaultPath: path.join(app.getPath('downloads'), name),
      filters,
    });
    if (res.canceled || !res.filePath) return { saved: false };
    try {
      fs.writeFileSync(res.filePath, Buffer.from(data));
      return { saved: true, path: res.filePath };
    } catch (e) {
      return { saved: false, error: e.message };
    }
  });

  ipcMain.handle('reveal', (_e, p) => {
    if (p) shell.showItemInFolder(p);
  });

  ipcMain.handle('open-path', (_e, p) => {
    if (p) shell.openPath(p);
  });

  /**
   * 读取本地 HTML 页面的 <title>，用于链接卡片的标题展示。
   * 只读取文件头部（最多 64KB），避免大文件拖慢界面；非 HTML 文件返回空。
   */
  ipcMain.handle('page-title', async (_e, p) => {
    if (!p) return '';
    try {
      const ext = path.extname(String(p)).toLowerCase();
      if (ext !== '.html' && ext !== '.htm') return '';
      const stat = fs.statSync(p);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return '';
      const fd = fs.openSync(p, 'r');
      const buf = Buffer.alloc(Math.min(stat.size, 64 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const head = buf.toString('utf8');
      const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
      if (!m) return '';
      return m[1].replace(/\s+/g, ' ').trim().slice(0, 120);
    } catch {
      return '';
    }
  });

  // 在访达中显示资料库位置
  ipcMain.handle('reveal-library', () => {
    const p = store.libraryPath();
    shell.openPath(p);
    return p;
  });

  // 外观：跟随系统 / 浅色 / 深色
  ipcMain.handle('set-theme', (_e, pref) => {
    const p = ['system', 'light', 'dark'].includes(pref) ? pref : 'system';
    nativeTheme.themeSource = p;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#17191b' : '#f3f4f6');
    }
    return { themeSource: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors };
  });

  ipcMain.handle('theme', () => ({
    dark: nativeTheme.shouldUseDarkColors,
    themeSource: nativeTheme.themeSource,
  }));

  ipcMain.handle('app-version', () => app.getVersion());
}

/* ==================== 菜单栏 ==================== */
function buildMenu() {
  const template = [
    {
      label: 'Chat Memo 导出器',
      submenu: [
        { role: 'about', label: '关于 Chat Memo 导出器' },
        { type: 'separator' },
        { role: 'reload', label: '重新载入' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '文件',
      submenu: [
        {
          label: '导出选中会话…',
          accelerator: 'CmdOrCtrl+E',
          click: () => mainWindow && mainWindow.webContents.send('menu-export'),
        },
        {
          label: '立即同步资料库',
          accelerator: 'CmdOrCtrl+R',
          click: () => mainWindow && mainWindow.webContents.send('menu-refresh'),
        },
        { type: 'separator' },
        { role: 'close', label: '关闭窗口' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        {
          label: '外观',
          submenu: [
            { label: '跟随系统', accelerator: 'CmdOrCtrl+0', click: () => sendTheme('system') },
            { label: '浅色', accelerator: 'CmdOrCtrl+1', click: () => sendTheme('light') },
            { label: '深色', accelerator: 'CmdOrCtrl+2', click: () => sendTheme('dark') },
          ],
        },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [{ role: 'minimize', label: '最小化' }, { role: 'zoom', label: '缩放' }, { role: 'front', label: '前置全部窗口' }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function sendTheme(pref) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('theme-pref', pref);
}

/* ==================== 启动 ==================== */
app.whenReady().then(() => {
  console.log('[chatmemo] 正在加载资料库…');
  store = new Store();
  console.log(`[chatmemo] 已加载 ${store.items.length} 个会话`);
  for (const s of store.sources()) console.log(`   ${s.label}: ${s.count}`);
  if (store.status === 'missing') console.warn('[chatmemo] 未找到 Chat Memo 资料库：' + store.libraryPath());

  registerIpc();
  buildMenu();
  createWindow();
  setupWatcher();
  startPolling();

  // 自动化验证钩子：CM_AUTOTEST=icons 时打开来源菜单并截图
  if (process.env.CM_AUTOTEST === 'icons') runIconAutotest();
  if (process.env.CM_AUTOTEST === 'msg') runMsgAutotest();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

async function runIconAutotest() {
  const fs = require('fs');
  const path = require('path');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const win = mainWindow;
  if (!win) return;
  const errors = [];
  win.webContents.on('console-message', (_e, _lvl, msg) => { if (msg) errors.push(msg); });
  await sleep(4000);
  await win.webContents.executeJavaScript(`document.querySelector('#srcPicker').click()`);
  await sleep(900);
  fs.writeFileSync(path.join(__dirname, '..', 'src-menu-light.png'), (await win.capturePage()).toPNG());
  const info = await win.webContents.executeJavaScript(`(() => {
    const items = [...document.querySelectorAll('#srcMenu .src-menu-item')];
    return JSON.stringify(items.map(el => {
      const img = el.querySelector('img');
      const spans = [...el.querySelectorAll('span')];
      const name = (spans.find(s => !s.classList.contains('sw') && !s.classList.contains('n')) || {}).textContent || '';
      const r = img ? img.getBoundingClientRect() : null;
      return { name, hasImg: !!img,
        size: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'n/a',
        natural: img ? img.naturalWidth + 'x' + img.naturalHeight : 'n/a' };
    }));
  })()`);
  console.log('AUTOTEST_ITEMS:' + info);
  await win.webContents.executeJavaScript(`document.querySelector('#btnTheme').click()`);
  await sleep(900);
  await win.webContents.executeJavaScript(`document.querySelector('#srcPicker').click()`);
  await sleep(700);
  fs.writeFileSync(path.join(__dirname, '..', 'src-menu-dark.png'), (await win.capturePage()).toPNG());
  console.log('AUTOTEST_ERRORS:' + JSON.stringify(errors.slice(0, 8)));
  app.quit();
}

async function runMsgAutotest() {
  const fs = require('fs');
  const path = require('path');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const win = mainWindow;
  if (!win) return;
  const errors = [];
  win.webContents.on('console-message', (_e, _lvl, msg) => { if (msg) errors.push(msg); });
  await sleep(4500);

  // 打开第一条会话
  await win.webContents.executeJavaScript(`(() => { const it = document.querySelector('#list .item'); if (it) it.click(); return !!it; })()`);
  await sleep(2500);

  const info = await win.webContents.executeJavaScript(`(() => {
    const q = s => document.querySelector(s);
    const first = q('#dtInner .msg');
    const head = first ? first.querySelector('.msg-actions') : null;
    const time = first ? first.querySelector('.msg-time') : null;
    const copy = first ? first.querySelector('.copy') : null;
    const tRect = time ? time.getBoundingClientRect() : null;
    const cRect = copy ? copy.getBoundingClientRect() : null;
    return JSON.stringify({
      msgCount: document.querySelectorAll('#dtInner .msg').length,
      hasAv: !!q('#dtInner .msg .av'),
      hasWho: !!q('#dtInner .msg .who'),
      actionRows: document.querySelectorAll('#dtInner .msg-actions').length,
      timeText: time ? time.textContent.trim() : null,
      timeTitle: time ? time.getAttribute('title') : null,
      timeVisible: tRect ? (tRect.width > 0 && tRect.height > 0) : false,
      copyVisible: cRect ? (cRect.width > 0 && cRect.height > 0) : false,
      copyPos: cRect ? { x: Math.round(cRect.x), y: Math.round(cRect.y), w: Math.round(cRect.width) } : null,
      timePos: tRect ? { x: Math.round(tRect.x), y: Math.round(tRect.y), w: Math.round(tRect.width) } : null,
      txtTop: first ? Math.round(first.querySelector('.txt').getBoundingClientRect().top) : null,
      // 复制按钮是否与正文重叠
      overlap: (function () {
        if (!first || !copy) return null;
        const t = first.querySelector('.txt').getBoundingClientRect();
        const c = copy.getBoundingClientRect();
        return !(c.bottom <= t.top || c.top >= t.bottom || c.right <= t.left || c.left >= t.right);
      })(),
    });
  })()`);
  console.log('AUTOTEST_MSG:' + info);

  // 浅色截图
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = 'light'`);
  await sleep(700);
  const lightBg = await win.webContents.executeJavaScript(`getComputedStyle(document.body).backgroundColor`);
  fs.writeFileSync(path.join(__dirname, '..', 'msg-row-light.png'), (await win.capturePage()).toPNG());
  console.log('AUTOTEST_LIGHT_BG:' + lightBg);

  // 深色截图
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = 'dark'`);
  await sleep(700);
  const darkBg = await win.webContents.executeJavaScript(`getComputedStyle(document.body).backgroundColor`);
  fs.writeFileSync(path.join(__dirname, '..', 'msg-row-dark.png'), (await win.capturePage()).toPNG());
  console.log('AUTOTEST_DARK_BG:' + darkBg);

  console.log('AUTOTEST_ERRORS:' + JSON.stringify(errors.slice(0, 8)));
  app.quit();
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
