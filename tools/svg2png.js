/**
 * SVG -> PNG 光栅化工具（用项目自带的 Electron/Chromium，不依赖外部依赖）
 * 用法: ./node_modules/.bin/electron tools/svg2png.js <svg> <out.png> [size]
 */
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const svgPath = path.resolve(process.argv[2] || 'build/icon.svg');
const outPath = path.resolve(process.argv[3] || 'icon.png');
const size = parseInt(process.argv[4] || '1024', 10);

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: size,
    height: size,
    show: false,
    frame: false,
    transparent: true,
    useContentSize: true,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      // CSP / node 不需要
    },
  });

  let painted = null;
  win.webContents.on('paint', (_e, _dirty, image) => {
    painted = image;
  });

  const svg = fs.readFileSync(svgPath, 'utf-8');
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}' +
    `svg{display:block;width:${size}px;height:${size}px}</style></head>` +
    `<body>${svg}</body></html>`;

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

  // 等待首帧绘制
  const t0 = Date.now();
  while (!painted && Date.now() - t0 < 8000) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 400));

  let img = painted;
  if (!img || img.isEmpty()) {
    try {
      img = await win.webContents.capturePage();
    } catch (e) {
      console.error('capturePage failed:', e.message);
    }
  }

  if (!img || img.isEmpty()) {
    console.error('EMPTY_IMAGE');
    app.exit(2);
    return;
  }

  const buf = img.toPNG();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
  console.log(`OK wrote ${outPath} (${buf.length} bytes) size=${JSON.stringify(img.getSize())}`);
  app.exit(0);
});
