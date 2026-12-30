/**
 * 渲染层：Chat Memo 导出器 v2
 * =============================================
 * 界面范式：图标导轨 + 会话列表列 + 详情列 + 消息目录列（参照企微桌面端）
 *
 * 能力：
 *   资料库同步（三层：文件监听 / 5 秒轮询 / 手动）
 *   来源筛选 · 标题+正文全文检索 · 日期分组
 *   收藏星标 · 自定义分组 · 导出中心与导出历史
 *   会话预览（企微式气泡）· 长文折叠 · 会话内查找
 *   问答目录 · 单条/整组/全文复制 · 图片灯箱
 *   Markdown / JSON / CSV / ZIP 四种导出
 *   命令面板 ⌘K · 设置抽屉 · 统计视图 · 深浅双主题
 */
'use strict';

/* ==================== 状态 ==================== */
const S = {
  sources: [],
  list: [],
  selected: new Set(),
  active: null,
  src: '',
  q: '',
  icons: {},
  version: null,
  detail: null,
  meta: null,          // 最近一次资料库元信息快照

  view: 'records',      // 图标导轨：records | starred | exported | stats
  tab: 'all',           // 列表页签：all | starred | exported | group:<名称>
  groupBy: 'time',      // 列表分组：time | source
  srcCollapsed: new Set(), // 工具模式下被折叠的工具分组（source id）

  marks: {},            // key -> { star: bool, group: string }
  groups: [],           // 自定义分组名
  exports: {},          // key -> { at, format }
  history: [],          // 导出历史（新的在前）

  findHits: [],
  findIdx: 0,
  cmdkIdx: 0,
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

function esc(s) {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const SWATCH = ['#8a9099', '#a0a6ad', '#787f87', '#969ca3', '#8f959c', '#a8adb3', '#82888f', '#9ba1a8'];

/* 每个来源一个低饱和色，用于列表头像底色与来源徽章 */
const SRC_COLOR = {
  'chatgpt-web': '#10a37f', 'claude-web': '#c96442', 'gemini-web': '#4285f4',
  'deepseek-web': '#4d6bfe', 'doubao-web': '#3b6ea5', 'yuanbao-web': '#12b7f5',
  'kimi-web': '#4c5566', 'qwen-web': '#615ced', 'google-ai-mode': '#4285f4',
  codex: '#111111', workbuddy: '#6480ea', 'claude-code': '#c96442',
  zcode: '#7c5cff', antigravity: '#0a84ff', 'deepseek-harness': '#4d6bfe',
  'qwen-work': '#615ced', 'grok-bot': '#111111',
};
function srcColor(src) { return SRC_COLOR[src] || '#8a9099'; }

/* ==================== 本地持久化（收藏 / 分组 / 导出记录） ==================== */
const LS_MARKS = 'cm.marks';
const LS_GROUPS = 'cm.groups';
const LS_EXPORTS = 'cm.exports';
const LS_HISTORY = 'cm.history';

function lsGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) { return fallback; }
}
function lsSet(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* 忽略写入失败 */ }
}
function loadPersist() {
  S.marks = lsGet(LS_MARKS, {}) || {};
  S.groups = lsGet(LS_GROUPS, []) || [];
  S.exports = lsGet(LS_EXPORTS, {}) || {};
  S.history = lsGet(LS_HISTORY, []) || [];
  S.groupBy = lsGet('cm.listGroupBy', 'time') === 'source' ? 'source' : 'time';
  const sc = lsGet('cm.srcCollapsed', []);
  S.srcCollapsed = new Set(Array.isArray(sc) ? sc : []);
}
function saveMarks() { lsSet(LS_MARKS, S.marks); }
function saveGroups() { lsSet(LS_GROUPS, S.groups); }
function saveExports() { lsSet(LS_EXPORTS, S.exports); }
function saveHistory() { lsSet(LS_HISTORY, S.history); }

function markOf(key) {
  if (!S.marks[key]) S.marks[key] = { star: false, group: '' };
  return S.marks[key];
}
function toggleStar(key) {
  const m = markOf(key);
  m.star = !m.star;
  saveMarks();
  return m.star;
}

/* ==================== 悬停提示（tooltip） ==================== */
const tipEl = $('#tip');
let tipOwner = null;

function showTip(el) {
  if (!el) return;
  const text = el.dataset.tip;
  if (!text) { hideTip(); return; }
  const key = el.dataset.tipKey || '';
  tipEl.innerHTML = esc(text) + (key ? `<span class="k">${esc(key)}</span>` : '');
  /* 长地址（链接）用换行样式，避免超出屏幕宽度 */
  tipEl.classList.toggle('wrap', !!el.dataset.tipWrap);
  tipEl.style.display = 'block';
  const r = el.getBoundingClientRect();
  const tr = tipEl.getBoundingClientRect();

  let left, top, arrow;
  if (el.closest('#rail')) {
    /* 左侧导航：提示从右侧弹出 */
    left = r.right + 10;
    top = r.top + r.height / 2 - tr.height / 2;
    arrow = '-5px';
    tipEl.dataset.side = 'right';
    tipEl.dataset.below = '0';
  } else {
    /* 其余按钮：提示在上方 */
    left = r.left + r.width / 2 - tr.width / 2;
    top = r.top - tr.height - 9;
    let below = false;
    if (top < 8) { top = r.bottom + 9; below = true; }
    arrow = Math.round(r.left + r.width / 2 - left) + 'px';
    tipEl.dataset.side = 'top';
    tipEl.dataset.below = below ? '1' : '0';
  }
  left = Math.max(10, Math.min(left, window.innerWidth - tr.width - 10));
  tipEl.style.left = left + 'px';
  tipEl.style.top = Math.max(8, Math.min(top, window.innerHeight - tr.height - 8)) + 'px';
  tipEl.style.setProperty('--tip-arrow', arrow);
  tipOwner = el;
  requestAnimationFrame(() => tipEl.classList.add('show'));
}

function hideTip() {
  tipOwner = null;
  tipEl.classList.remove('show');
  tipEl.style.display = 'none';
}

/** 按钮状态变化后，刷新正在显示的提示文案 */
function refreshTip() {
  if (tipOwner && tipOwner.isConnected) showTip(tipOwner);
}

document.addEventListener('mouseover', (e) => {
  const el = e.target.closest && e.target.closest('[data-tip]');
  if (el) showTip(el); else if (tipOwner) hideTip();
});
document.addEventListener('mousedown', () => { if (tipOwner) hideTip(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideTip(); });
window.addEventListener('scroll', (e) => {
  if (!tipOwner) return;
  /* 跳转按钮本身固定在视口右下角，内容滚动时不需要隐藏它的提示 */
  if (tipOwner.id === 'btnJumpScroll' && e.target && e.target.id === 'dtScroll') return;
  hideTip();
}, true);

/* ==================== 工具 ==================== */
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove('show'), 2400);
}

/** 列表右侧时间：今天 10:33 / 昨天 10:33 / 12月22日 / 2024/05/01 */
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso).slice(0, 16).replace('T', ' ');
  const p = (n) => String(n).padStart(2, '0');
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return p(d.getHours()) + ':' + p(d.getMinutes());
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天';
  if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate());
}

/** 消息时间：今天 HH:MM / 昨天 HH:MM / 前天 HH:MM / 周X HH:MM / M月D日 HH:MM / YYYY年M月D日 HH:MM */
function fmtMoment(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso).slice(0, 16).replace('T', ' ');
  const p = (n) => String(n).padStart(2, '0');
  const clock = p(d.getHours()) + ':' + p(d.getMinutes());
  const now = new Date();
  const dayOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayOf(now) - dayOf(d)) / 86400000);
  if (days <= 0) return clock;
  if (days === 1) return '昨天 ' + clock;
  if (days === 2) return '前天 ' + clock;
  const weekStart = (x) => {
    const t = new Date(x.getFullYear(), x.getMonth(), x.getDate());
    const wd = (t.getDay() + 6) % 7;
    t.setDate(t.getDate() - wd);
    return t.getTime();
  };
  if (days > 2 && weekStart(now) === weekStart(d)) {
    return '周' + '日一二三四五六'[d.getDay()] + ' ' + clock;
  }
  if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + clock;
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + clock;
}

function fmtFullTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function dayLabel(iso) {
  if (!iso) return '更早';
  const d = new Date(iso);
  if (isNaN(d)) return '更早';
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return '今天';
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天';
  return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate());
}

function clock(iso) {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (isNaN(d)) return '--:--';
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

function num(n) { return (n || 0).toLocaleString('zh-CN'); }

const SRC_ALIAS = {
  gemini: 'gemini-web', doubao: 'doubao-web', chatgpt: 'chatgpt-web',
  yuanbao: 'yuanbao-web', claude: 'claude-web', deepseek: 'deepseek-web', kimi: 'kimi-web',
};
function sourceIcon(src) {
  if (!src) return null;
  return S.icons[src] || S.icons[SRC_ALIAS[src]] || null;
}

function iconMark(src, idx) {
  const ic = sourceIcon(src);
  if (ic) return `<img src="${ic}" alt="">`;
  return `<span class="sw" style="background:${srcColor(src)}"></span>`;
}

/* ==================== 链接识别 ==================== */
/**
 * 链接目标分三类：
 *   web  —— http/https，交给系统浏览器打开
 *   file —— 本地绝对路径（/Users/...）或 file:// ，用系统默认程序打开
 *   rel  —— 相对路径（Root/Web/...），按资料库根目录解析
 */
function linkKind(url) {
  const u = String(url || '').trim();
  if (/^https?:\/\//i.test(u)) return 'web';
  if (/^file:\/\//i.test(u)) return 'file';
  if (u.startsWith('/')) return 'file';
  return 'rel';
}

/** 链接的展示标题：优先用链接文字，其次用文件名，最后用地址 */
function linkTitle(url, text) {
  const t = String(text || '').trim();
  if (t) return t;
  const u = String(url || '');
  if (linkKind(u) === 'web') {
    /* 裸网址：去掉协议头，保留域名与路径（去掉末尾标点） */
    return u.replace(/^https?:\/\//i, '').replace(/[.,;:!?)]+$/, '');
  }
  const name = u.split('/').filter(Boolean).pop() || u;
  try { return decodeURIComponent(name); } catch (e) { return name; }
}

/** 链接的副标题：域名或所在目录 */
function linkSub(url, kind) {
  const u = String(url || '');
  if (kind === 'web') {
    try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return u; }
  }
  /* 本地路径：显示末两段目录（~/a/b），保留可辨识度又不至于太长 */
  const parts = u.split('/').filter(Boolean);
  if (kind === 'file') {
    if (parts.length <= 1) return '本地文件';
    return '~/' + parts.slice(0, -1).slice(-2).join('/');
  }
  return parts.slice(0, -1).slice(-2).join('/');
}

/* ==================== Markdown 渲染 ==================== */
function mdRender(src) {
  if (!src) return '';
  let t = esc(src);

  const blocks = [];
  t = t.replace(/```([a-zA-Z0-9+#-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    blocks.push('<pre><code>' + code.replace(/\n$/, '') + '</code></pre>');
    return ' CODE' + (blocks.length - 1) + ' ';
  });

  const inlines = [];
  t = t.replace(/`([^`\n]+)`/g, (m, code) => {
    inlines.push('<code>' + code + '</code>');
    return ' INC' + (inlines.length - 1) + ' ';
  });

  const lines = t.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i];

    if (/^\s*\|.*\|\s*$/.test(ln) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const head = ln.trim().replace(/^\||\|$/g, '').split('|').map((s) => s.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map((s) => s.trim()));
        i++;
      }
      out.push(
        '<table><thead><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') +
        '</tbody></table>'
      );
      continue;
    }

    let m = /^(#{1,6})\s+(.*)$/.exec(ln);
    if (m) {
      const lv = Math.min(m[1].length, 4);
      out.push('<h' + lv + '>' + m[2] + '</h' + lv + '>');
      i++; continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(ln)) { out.push('<hr>'); i++; continue; }

    if (/^\s*>\s?/.test(ln)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      out.push('<blockquote>' + mdRender(buf.join('\n')) + '</blockquote>');
      continue;
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(ln)) {
      const ordered = /^\s*\d+\.\s+/.test(ln);
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''));
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push('<' + tag + '>' + items.map((it) => '<li>' + mdRender(it) + '</li>').join('') + '</' + tag + '>');
      continue;
    }

    if (!ln.trim()) { i++; continue; }

    const buf = [];
    while (
      i < lines.length && lines[i].trim() &&
      !/^(#{1,6})\s/.test(lines[i]) &&
      !/^\s*([-*+]|\d+\.)\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*\|.*\|\s*$/.test(lines[i]) &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) { buf.push(lines[i]); i++; }
    if (buf.length) out.push('<p>' + buf.join('<br>') + '</p>');
    else i++;
  }

  let html = out.join('');
  html = html.replace(/ INC(\d+) /g, (_, n) => inlines[+n]);
  html = html.replace(/ CODE(\d+) /g, (_, n) => blocks[+n]);
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  /* Markdown 链接：[文字](地址)
     · 地址支持 http(s) / file:// / 本地绝对路径 / 相对路径
     · `]` 与 `(` 之间允许有换行（原始数据里常见），故用 [\s\S]? 匹配
     · 渲染为 <a class="lnk" data-url data-kind data-title data-sub>，
       点击时由事件委托决定用浏览器还是系统默认程序打开 */
  html = html.replace(
    /\[([^\]\n]{1,160})\]\s*\(\s*([^)\n]{1,600}?)\s*\)/g,
    (m, text, url) => {
      const kind = linkKind(url);
      return '<a class="lnk" href="#" data-url="' + esc(url) + '" data-kind="' + kind +
        '" data-title="' + esc(linkTitle(url, text)) + '" data-sub="' + esc(linkSub(url, kind)) +
        '" data-tip="' + esc(url) + '" data-tip-wrap="1">' + text + '</a>';
    }
  );

  /* 裸露的 http(s) 地址也自动变成链接 */
  html = html.replace(
    /(^|[\s(（])(https?:\/\/[^\s<>"'）)]+)/g,
    (m, pre, url) => pre + '<a class="lnk" href="#" data-url="' + esc(url) + '" data-kind="web' +
      '" data-title="' + esc(linkTitle(url, '')) + '" data-sub="' + esc(linkSub(url, 'web')) +
      '" data-tip="' + esc(url) + '" data-tip-wrap="1">' + url + '</a>'
  );

  return html;
}

function messageSummary(txt, max) {
  const one = (txt || '')
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/[#*`>\[\]()_~|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return one.length > max ? one.slice(0, max) + '…' : one;
}

/* ==================== 会话列表 ==================== */
function visibleList() {
  const out = [];
  for (const it of S.list) {
    const m = S.marks[it.key] || {};
    if ((S.view === 'starred' || S.tab === 'starred') && !m.star) continue;
    if ((S.view === 'exported' || S.tab === 'exported') && !S.exports[it.key]) continue;
    if (S.tab.startsWith('group:') && (m.group || '') !== S.tab.slice(6)) continue;
    out.push(it);
  }
  return out;
}

/** 页签条：全部 / 收藏 / 已导出 +（有分组时）分组页签 */
function renderTabs() {
  const box = $('#lpTabs');
  const main = [
    { id: 'all', label: '全部' },
    { id: 'starred', label: '收藏' },
    { id: 'exported', label: '已导出' },
  ];
  let html = main.map((t) => `<button class="tab${S.tab === t.id ? ' active' : ''}" data-tab="${t.id}">${t.label}</button>`).join('');
  if (S.groups.length) {
    html += '<span class="tab-sep"></span>';
    html += S.groups.map((g) => {
      const id = 'group:' + g;
      return `<button class="tab grp${S.tab === id ? ' active' : ''}" data-tab="${esc(id)}" title="分组：${esc(g)}">${esc(g)}</button>`;
    }).join('');
  }
  box.innerHTML = html;
  box.querySelectorAll('.tab').forEach((el) => {
    el.onclick = () => { S.tab = el.dataset.tab; renderTabs(); renderList(); };
  });
}

function renderGroupSeg() {
  $$('#grpSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.groupBy === S.groupBy));
}

function setGroupBy(mode) {
  S.groupBy = mode === 'source' ? 'source' : 'time';
  lsSet('cm.listGroupBy', S.groupBy);
  renderList();
}

function toggleSrcGroup(source) {
  if (S.srcCollapsed.has(source)) S.srcCollapsed.delete(source);
  else S.srcCollapsed.add(source);
  lsSet('cm.srcCollapsed', Array.from(S.srcCollapsed));
  renderList();
  refreshTip();
}

function renderList() {
  const box = $('#list');
  renderGroupSeg();
  const items = visibleList();

  if (!items.length) {
    box.innerHTML = `<div class="lp-empty">${S.q ? '没有匹配「' + esc(S.q) + '」的会话' : '这里还没有内容'}</div>`;
    updateFoot();
    return;
  }

  const buckets = [];
  if (S.groupBy === 'source') {
    /* 按工具分组：组内按最近活跃倒序，分组按各自最新活跃时间倒序 */
    const map = new Map();
    for (const it of items) {
      if (!map.has(it.source)) map.set(it.source, { source: it.source, label: it.label || it.source, items: [] });
      map.get(it.source).items.push(it);
    }
    const groups = Array.from(map.values());
    for (const g of groups) {
      g.items.sort((a, b) => (b.lastActiveAt || b.createdAt || '').localeCompare(a.lastActiveAt || a.createdAt || ''));
    }
    groups.sort((a, b) => (b.items[0].lastActiveAt || '').localeCompare(a.items[0].lastActiveAt || ''));
    for (const g of groups) {
      const collapsed = S.srcCollapsed.has(g.source);
      buckets.push({ openGroup: true });
      buckets.push({ srcHead: { source: g.source, label: g.label, count: g.items.length, collapsed } });
      if (!collapsed) for (const it of g.items) buckets.push({ item: it });
      buckets.push({ closeGroup: true });
    }
  } else {
    const sorted = items.slice().sort((a, b) => (b.lastActiveAt || b.createdAt || '').localeCompare(a.lastActiveAt || a.createdAt || ''));
    let lastDay = null;
    for (const it of sorted) {
      const day = dayLabel(it.lastActiveAt || it.createdAt);
      if (day !== lastDay) { buckets.push({ head: day }); lastDay = day; }
      buckets.push({ item: it });
    }
  }

  let html = '';
  let idx = 0;
  for (const b of buckets) {
    if (b.openGroup) { html += '<div class="src-group">'; continue; }
    if (b.closeGroup) { html += '</div>'; continue; }
    if (b.head) { html += `<div class="day-head">${esc(b.head)}</div>`; continue; }
    if (b.srcHead) {
      const h = b.srcHead;
      html += `<button type="button" class="src-head${h.collapsed ? ' collapsed' : ''}" data-src-toggle="${esc(h.source)}" data-tip="${h.collapsed ? '展开分组' : '收起分组'}" aria-expanded="${h.collapsed ? 'false' : 'true'}">` +
        `<span class="dh-ic">${iconMark(h.source, 0)}</span>` +
        `<span class="dh-name">${esc(h.label)}</span>` +
        `<span class="dh-n">${h.count}</span>` +
        `<span class="dh-caret"><svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5 6 7.5 9 4.5"/></svg></span>` +
        `</button>`;
      continue;
    }
    const it = b.item;
    const m = S.marks[it.key] || {};
    const on = S.selected.has(it.key);
    const ex = S.exports[it.key];
    html += `<div class="lp-item${on ? ' checked' : ''}${S.active === it.key ? ' active' : ''}${m.star ? ' starred' : ''}" data-key="${esc(it.key)}">
      <span class="lp-avatar">${iconMark(it.source, idx)}</span>
      <span class="lp-body">
        <span class="lp-row1">
          <span class="lp-name">${esc(it.title)}</span>
          <span class="lp-time">${esc(fmtTime(it.lastActiveAt || it.createdAt))}</span>
        </span>
        <span class="lp-row2">${ex ? '<span class="lp-tag">已导出</span> ' : ''}${esc(it.preview || '（无内容）')}</span>
      </span>
      <span class="lp-ops">
        <button class="lp-star${m.star ? ' on' : ''}" data-star="${esc(it.key)}" title="${m.star ? '取消收藏' : '收藏'}">★</button>
        <button class="lp-check" data-chk="${esc(it.key)}" title="加入导出清单"></button>
      </span>
    </div>`;
    idx++;
  }
  box.innerHTML = html;

  box.querySelectorAll('[data-src-toggle]').forEach((el) => {
    el.onclick = () => toggleSrcGroup(el.dataset.srcToggle);
  });
  box.querySelectorAll('.lp-item').forEach((el) => {
    const key = el.dataset.key;
    el.onclick = (ev) => {
      if (ev.target.closest('[data-star]') || ev.target.closest('[data-chk]')) return;
      if (ev.metaKey || ev.ctrlKey) { toggleSel(key); return; }
      S.active = key;
      renderList();
      showDetail(key);
    };
  });
  box.querySelectorAll('[data-star]').forEach((el) => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      const on = toggleStar(el.dataset.star);
      toast(on ? '⭐ 已收藏' : '已取消收藏');
      renderTabs(); renderList();
    };
  });
  box.querySelectorAll('[data-chk]').forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); toggleSel(el.dataset.chk); };
  });

  updateFoot();
}

function toggleSel(key) {
  if (S.selected.has(key)) S.selected.delete(key);
  else S.selected.add(key);
  renderList();
}

function updateFoot() {
  const n = S.selected.size;
  const total = S.list.length;
  const msgs = S.list.reduce((a, b) => a + (b.msgs || 0), 0);
  $('#lpCount').textContent = total
    ? `${num(total)} 个会话 · ${num(msgs)} 条消息` + (n ? ` · 已选 ${n}` : '')
    : '暂无会话';
  $('#btnExport').disabled = n === 0;
}

/* ==================== 视图切换（导轨） ==================== */
function setView(view) {
  S.view = view;
  $$('.rail-btn[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'stats') {
    S.tab = 'all';
    renderTabs();
    renderList();
    showStats();
  } else if (view === 'exported') {
    S.tab = 'exported';
    renderTabs();
    renderList();
    showExportCenter();
  } else {
    S.tab = view === 'starred' ? 'starred' : 'all';
    renderTabs();
    renderList();
    if (S.active) showDetail(S.active); else showEmpty();
  }
}

/* ==================== 详情 ==================== */
function showEmpty() {
  $('#emptyState').style.display = '';
  $('#statsView').style.display = 'none';
  $('#exportView').style.display = 'none';
  $('#detail').style.display = 'none';
  $('#toc').style.display = 'none';
  syncPanelBtns();
}

/* ==================== 链接卡片 ==================== */
/**
 * 从消息 HTML 中收集链接（去重），生成「链接卡片」区。
 * 参考企业微信：卡片含站点图标、标题、来源副标题，以及「打开」按钮 + 下拉箭头。
 */
function collectLinks(html) {
  const out = [];
  const seen = new Set();
  const re = /<a class="lnk"[^>]*data-url="([^"]*)"[^>]*data-kind="([^"]*)"[^>]*data-title="([^"]*)"[^>]*data-sub="([^"]*)"/g;
  let m;
  while ((m = re.exec(html))) {
    const url = m[1];
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, kind: m[2], title: m[3], sub: m[4] });
  }
  return out;
}

/** 链接卡片的图标：网页用地球图标，本地文件用文档图标 */
const LINK_ICO = {
  web: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.4"/><path d="M3.6 12h16.8"/><path d="M12 3.6c2.2 2.4 3.3 5.3 3.3 8.4s-1.1 6-3.3 8.4c-2.2-2.4-3.3-5.3-3.3-8.4S9.8 6 12 3.6z"/></svg>',
  file: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.4 2.8H7.2A1.7 1.7 0 0 0 5.5 4.5v15a1.7 1.7 0 0 0 1.7 1.7h9.6a1.7 1.7 0 0 0 1.7-1.7V8.2z"/><path d="M13.4 2.8v4.2a1.2 1.2 0 0 0 1.2 1.2h4"/></svg>',
  rel: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.4 7.2a1.8 1.8 0 0 1 1.8-1.8h3.6l1.7 2.1h8.3a1.8 1.8 0 0 1 1.8 1.8v8.7a1.8 1.8 0 0 1-1.8 1.8H5.2a1.8 1.8 0 0 1-1.8-1.8z"/></svg>'
};

function buildLinkCards(links) {
  if (!links.length) return '';
  /* 一条消息只展示一张卡片（取首个链接），避免长消息里刷出一堆卡片 */
  const l = links[0];
  const ico = LINK_ICO[l.kind] || LINK_ICO.web;
  return `<div class="lnk-cards">
    <div class="lnk-card" data-url="${esc(l.url)}" data-kind="${esc(l.kind)}">
      <span class="lc-ico ${l.kind}">${ico}</span>
      <span class="lc-main">
        <span class="lc-title">${esc(l.title)}</span>
        <span class="lc-sub">${esc(l.sub)}</span>
      </span>
      <span class="lc-ops">
        <button class="lc-open" data-tip="打开链接">打开</button>
        <button class="lc-more" data-tip="更多操作">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6.4 4 4 4-4"/></svg>
        </button>
      </span>
    </div>
  </div>`;
}

function buildPreview(d) {
  const ic = sourceIcon(d.source);
  const av = ic ? `<img src="${ic}" alt="">` : `<span class="sw" style="background:${srcColor(d.source)}"></span>`;
  let html = '';

  d.messages.forEach((m, i) => {
    const isUser = m.role === 'user';
    const atts = m.attachments || [];
    const long = (m.text || '').length > 700;
    const txt = m.text ? mdRender(m.text) : '<i style="opacity:.6">（空消息）</i>';
    const links = collectLinks(txt);

    if (i > 0) {
      html += `<div class="msg-divider"></div>`;
    }

    html += `<div class="msg${isUser ? ' me' : ''}" id="msg-${i}" data-idx="${i}">
      <div class="msg-av">${isUser ? '' : av}</div>
      <div class="msg-main">
        ${isUser ? '' : `<div class="msg-who">
          <span class="nm">${esc(d.label)}</span>
        </div>`}
        <div class="msg-card">
          <div class="txt${long ? ' msg-clamp' : ''}">${txt}</div>
          ${links.length ? buildLinkCards(links) : ''}`;

    if (atts.length) {
      html += '<div class="atts">';
      atts.forEach((a) => {
        if (a.kind === 'image') {
          html += `<a class="shot" data-src="${esc(a.rel)}" data-cap="${esc(a.name)}">
            <span class="shot-ph"></span>
            <div class="cap">${esc(a.name)}</div></a>`;
        } else {
          html += `<a class="att" data-file="${esc(a.rel)}" data-cap="${esc(a.name)}">
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9.5 6.2 5.9 9.8a1.9 1.9 0 0 0 2.7 2.7l4.3-4.3a3.2 3.2 0 0 0-4.5-4.5L3.9 8.2a4.4 4.4 0 0 0 6.2 6.2"/>
            </svg><span>${esc(a.name)}</span></a>`;
        }
      });
      html += '</div>';
    }

    html += `</div>
        <div class="msg-actions">
          <time class="msg-time" title="${esc(fmtFullTime(m.ts))}">发送于 ${esc(fmtMoment(m.ts))}</time>
          <button class="copy" data-copy="${i}" title="复制这条消息">
            <svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <rect x="6.5" y="6.5" width="10" height="11" rx="1.6"/><path d="M13 6.5V4.9A1.4 1.4 0 0 0 11.6 3.5H4.9A1.4 1.4 0 0 0 3.5 4.9v6.7A1.4 1.4 0 0 0 4.9 13h1.6"/>
            </svg>
          </button>
        </div>
      </div>
    </div>`;

  });

  return html;
}
function buildToc(d) {
  let html = '';
  d.messages.forEach((m, i) => {
    const isUser = m.role === 'user';
    const s = messageSummary(m.text, 40) || (isUser ? '（图片/附件）' : '（空）');
    html += `<div class="toc-item" data-goto="msg-${i}">
      <span class="n">${i + 1}</span>
      <span class="s">${isUser ? '我：' : ''}${esc(s)}</span></div>`;
  });
  return html;
}

async function showDetail(key) {
  const d = await window.cm.detail(key);
  if (!d) { toast('❌ 无法读取该会话'); return; }
  /* 以列表项的来源为准（避免底层 channelId 与目录名不一致导致图标/名称对不上） */
  const known = (S.list || []).find((x) => x.key === key);
  if (known) { d.source = known.source; d.label = known.label; }
  else {
    const srcDir = String(d.key || key).split('::')[0];
    const sObj = (S.sources || []).find((s) => s.source === srcDir);
    if (srcDir) { d.source = srcDir; d.label = sObj ? sObj.label : (d.label || srcDir); }
  }
  S.detail = d;

  $('#emptyState').style.display = 'none';
  $('#statsView').style.display = 'none';
  $('#exportView').style.display = 'none';
  $('#detail').style.display = 'flex';
  $('#toc').style.display = 'flex';

  const ic = sourceIcon(d.source);
  const chip = $('#dtChip');
  chip.innerHTML = (ic ? `<img src="${ic}" alt="">` : `<span class="sc-dot" style="background:${srcColor(d.source)}"></span>`) + `<span>${esc(d.label)}</span>`;
  $('#dtTitle').textContent = d.title;

  const meta = [];
  if (d.lastActiveAt) meta.push(`<span>上次活动 ${esc(fmtTime(d.lastActiveAt))}</span>`);
  meta.push(`<span>${d.messages.length} 条消息</span>`);
  const m = S.marks[d.key] || {};
  if (m.star) meta.push(`<span class="sep">·</span><span>已收藏</span>`);
  if (m.group) meta.push(`<span class="sep">·</span><span>分组「${esc(m.group)}」</span>`);
  if (S.exports[d.key]) meta.push(`<span class="sep">·</span><span>已导出</span>`);
  $('#dtMeta').innerHTML = meta.join('<span class="sep">·</span>');

  updateStarBtn(d.key);

  $('#dtInner').innerHTML = buildPreview(d);
  $('#tocList').innerHTML = buildToc(d);
  $('#tocCount').textContent = d.messages.length + ' 条';

  bindDetailEvents(d);
  $('#dtScroll').scrollTop = 0;
  bindExpanders();
  loadShots();
  setFoldBtn(false);
  syncPanelBtns();
  syncJumpBtn();
}

/* 右下角悬浮跳转：顶部显示「去底部」，往下滚后显示「回到顶部」 */
const JUMP_ICO = {
  down: '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.8v11.4"/><path d="m5.6 10.8 4.4 4.4 4.4-4.4"/></svg>',
  up: '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 16.2V4.8"/><path d="m5.6 9.2 4.4-4.4 4.4 4.4"/></svg>',
};

function syncJumpBtn() {
  const btn = $('#btnJumpScroll');
  const sc = $('#dtScroll');
  if (!btn || !sc) return;
  if (!$('#detail') || $('#detail').style.display === 'none') {
    btn.style.display = 'none';
    if (tipOwner === btn) hideTip();
    return;
  }
  const canScroll = sc.scrollHeight - sc.clientHeight > 60;
  if (!canScroll) {
    btn.style.display = 'none';
    if (tipOwner === btn) hideTip();
    return;
  }
  const atTop = sc.scrollTop < 60;
  const mode = atTop ? 'down' : 'up';
  btn.style.display = 'grid';
  if (btn.dataset.mode !== mode) {
    btn.dataset.mode = mode;
    btn.innerHTML = JUMP_ICO[mode];
    btn.dataset.tip = atTop ? '去底部' : '回到顶部';
    btn.setAttribute('aria-label', btn.dataset.tip);
    refreshTip();
  }
}

let jumpTimer = null;
function animateJumpTo(top) {
  const sc = $('#dtScroll');
  if (jumpTimer) { clearInterval(jumpTimer); jumpTimer = null; }
  const from = sc.scrollTop;
  const dist = top - from;
  if (Math.abs(dist) < 2) { sc.scrollTop = top; syncJumpBtn(); return; }
  const dur = 360;
  const t0 = performance.now();
  jumpTimer = setInterval(() => {
    const t = Math.min(1, (performance.now() - t0) / dur);
    const e = 1 - Math.pow(1 - t, 3);
    sc.scrollTop = from + dist * e;
    if (t >= 1) { clearInterval(jumpTimer); jumpTimer = null; syncJumpBtn(); }
  }, 16);
}

$('#btnJumpScroll').onclick = () => {
  const sc = $('#dtScroll');
  animateJumpTo(sc.scrollTop < 60 ? sc.scrollHeight : 0);
};
$('#dtScroll').addEventListener('wheel', () => { if (jumpTimer) { clearInterval(jumpTimer); jumpTimer = null; } }, { passive: true });
window.addEventListener('resize', () => syncJumpBtn());

/** 折叠 / 展开全部 AI 回答（问答组折叠） */
const FOLD_ICO = {
  /* 当前展开 → 点一下会折叠：显示向上收拢的箭头 */
  fold: '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.8 5.6h12.4"/><path d="M3.8 14.4h12.4"/><path d="M7.6 10.4 10 8l2.4 2.4"/></svg>',
  /* 当前已折叠 → 点一下会展开：显示向下铺开的箭头 */
  expand: '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.8 5.6h12.4"/><path d="M3.8 14.4h12.4"/><path d="M7.6 9.6 10 12l2.4-2.4"/></svg>',
};

function setFoldBtn(folded) {
  const btn = $('#btnFoldAll');
  btn.innerHTML = folded ? FOLD_ICO.expand : FOLD_ICO.fold;
  btn.classList.toggle('on', folded);
  btn.dataset.tip = folded ? '展开全部回答' : '折叠全部回答';
  refreshTip();
}

function foldAll(fold) {
  let n = 0;
  $$('#dtInner .msg').forEach((el) => {
    if (el.classList.contains('me')) return;
    if (fold) {
      if (el.classList.contains('folded')) return;
      el.classList.add('folded');
      const btn = document.createElement('button');
      btn.className = 'msg-fold';
      btn.textContent = '展开回答';
      btn.onclick = () => { el.classList.remove('folded'); btn.remove(); };
      el.querySelector('.msg-main').appendChild(btn);
      n++;
    } else {
      if (!el.classList.contains('folded')) return;
      el.classList.remove('folded');
      const b = el.querySelector('.msg-fold');
      if (b) b.remove();
    }
  });
  setFoldBtn(fold);
  if (n) toast(fold ? '已折叠 ' + n + ' 条回答' : '已展开全部回答');
}

$$('#grpSeg .seg-btn').forEach((b) => {
  b.onclick = () => setGroupBy(b.dataset.groupBy);
});

$('#btnFoldAll').onclick = () => {
  const anyOpen = $$('#dtInner .msg.folded').length > 0;
  foldAll(!anyOpen);
};

function updateStarBtn(key) {
  const btn = $('#btnStar');
  const on = !!(S.marks[key] && S.marks[key].star);
  btn.classList.toggle('on', on);
  btn.dataset.tip = on ? '取消收藏' : '收藏';
  refreshTip();
}

function bindExpanders() {
  $$('#dtInner .msg-clamp').forEach((el) => {
    const card = el.closest('.msg-card');
    if (!card) return;
    const btn = document.createElement('button');
    btn.className = 'msg-expand';
    btn.innerHTML = '展开全文 <span>⌄</span>';
    btn.onclick = () => {
      const open = el.classList.toggle('msg-clamp-off');
      el.classList.toggle('msg-clamp', !open);
      btn.innerHTML = open ? '展开全文 <span>⌄</span>' : '收起 <span>⌃</span>';
    };
    card.appendChild(btn);
  });
}

function bindDetailEvents(d) {
  const scroll = $('#dtScroll');

  /* ---------- 链接：行内链接 + 链接卡片 ---------- */
  /** 相对路径按资料库根目录解析 */
  function resolveUrl(url, kind) {
    const u = String(url || '');
    if (kind === 'web') return u;
    if (kind === 'file') {
      /* file:///path 与绝对路径都还原成文件系统路径 */
      const p = u.startsWith('file://') ? decodeURIComponent(u.slice(7)) : u;
      /* 去掉行号后缀（编辑器跳转格式：文件.html:4119） */
      return p.replace(/:\d+(?::\d+)?$/, '');
    }
    /* 相对路径：拼到资料库根目录下 */
    const roots = (S.meta && S.meta.roots) || [];
    const root = roots[0] || '';
    if (!root) return u;
    return root.replace(/\/+$/, '') + '/' + u.replace(/^\/+/, '');
  }

  /** 打开链接：网页走系统浏览器，本地文件走系统默认程序 */
  async function openLink(url, kind) {
    const target = resolveUrl(url, kind);
    if (!target) return;
    if (kind === 'web') {
      window.open(target, '_blank', 'noopener');
      return;
    }
    try {
      await window.cm.openPath(target);
      toast('✅ 已用系统默认程序打开');
    } catch (e) {
      toast('❌ 打开失败：' + (e && e.message ? e.message : e));
    }
  }

  // 行内链接：点击打开；悬停显示完整地址气泡
  $$('#dtInner a.lnk').forEach((a) => {
    a.onclick = (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      openLink(a.dataset.url, a.dataset.kind);
    };
  });

  // 链接卡片：标题可点，右侧「打开」按钮 + 更多菜单
  $$('#dtInner .lnk-card').forEach((card) => {
    const url = card.dataset.url;
    const kind = card.dataset.kind;
    const title = card.querySelector('.lc-title');
    if (title) {
      title.style.cursor = 'pointer';
      title.onclick = (ev) => { ev.preventDefault(); openLink(url, kind); };
    }
    const openBtn = card.querySelector('.lc-open');
    if (openBtn) openBtn.onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); openLink(url, kind); };
    const moreBtn = card.querySelector('.lc-more');
    if (moreBtn) {
      moreBtn.onclick = (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        const items = [
          { icon: ICO.link, label: '复制链接地址', onClick: () => {
            copyText(url).then(() => toast('✅ 已复制链接地址'));
          } },
          { sep: true },
          { icon: ICO.doc, label: '在访达中显示', onClick: () => {
            const t = resolveUrl(url, kind);
            if (kind === 'web') { toast('ℹ️ 网页链接无法在访达中定位'); return; }
            window.cm.reveal(t);
          } }
        ];
        openPopMenu(moreBtn, items);
      };
    }

    /* 本地 HTML：异步读取页面 <title> 作为卡片标题（与企微一致） */
    if (kind !== 'web' && window.cm.pageTitle) {
      const abs = resolveUrl(url, kind);
      Promise.resolve(window.cm.pageTitle(abs)).then((t) => {
        const el = card.querySelector('.lc-title');
        if (!t || !el || el.textContent === t) return;
        el.textContent = t;
        el.title = t;
        /* 轻微淡入，避免文字硬切换的突兀感 */
        el.style.transition = 'opacity .18s';
        el.style.opacity = '.35';
        requestAnimationFrame(() => { el.style.opacity = '1'; });
      }).catch(() => { /* 读不到就用链接文字 */ });
    }
  });

  // 单条复制
  $$('#dtInner [data-copy]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      const m = d.messages[+btn.dataset.copy];
      if (!m) return;
      copyText(m.text || '').then(() => {
        btn.classList.add('done');
        toast('已复制第 ' + (+btn.dataset.copy + 1) + ' 条消息');
        setTimeout(() => btn.classList.remove('done'), 1400);
      });
    };
  });

  // 图片：点击进灯箱
  $$('#dtInner .shot[data-src]').forEach((a) => {
    a.onclick = (ev) => { ev.preventDefault(); openLightbox(a.dataset.src, a.dataset.cap); };
  });
  $$('#dtInner .att[data-file]').forEach((a) => {
    a.onclick = async (ev) => {
      ev.preventDefault();
      const r = await window.cm.attachment(a.dataset.file);
      if (!r) { toast('❌ 附件不存在'); return; }
      const blob = new Blob([Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0))], { type: r.mime });
      const url = URL.createObjectURL(blob);
      window.open(url);
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    };
  });

  // 目录跳转
  $$('#tocList .toc-item').forEach((el) => {
    el.onclick = () => {
      const target = document.getElementById(el.dataset.goto);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      $$('#tocList .toc-item').forEach((x) => x.classList.remove('active'));
      el.classList.add('active');
    };
  });

  // 滚动高亮 + 悬浮跳转按钮
  scroll.onscroll = () => {
    syncJumpBtn();
    const items = $$('#dtInner .msg');
    const tocItems = $$('#tocList .toc-item');
    if (!items.length) return;
    const top = scroll.getBoundingClientRect().top + 90;
    let cur = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i].getBoundingClientRect().top <= top) cur = i;
    }
    tocItems.forEach((x, i) => x.classList.toggle('active', i === cur));
  };
}

/* 图片按需加载 */
async function loadShots(scope) {
  const root = scope || $('#dtInner');
  if (!root) return;
  for (const a of root.querySelectorAll('.shot[data-src]')) {
    if (a.dataset.loaded) continue;
    a.dataset.loaded = '1';
    const r = await window.cm.attachment(a.dataset.src);
    const ph = a.querySelector('.shot-ph');
    if (!r) { if (ph) ph.style.background = 'var(--line-soft)'; continue; }
    const img = document.createElement('img');
    img.src = 'data:' + r.mime + ';base64,' + r.data;
    img.alt = a.dataset.cap || '';
    if (ph) ph.replaceWith(img);
  }
  syncJumpBtn();
}

/* ==================== 会话内查找 ==================== */
function runFind(kw) {
  S.findHits = []; S.findIdx = 0;
  $$('#dtInner .msg').forEach((el) => el.classList.remove('hit'));
  const q = (kw || '').trim().toLowerCase();
  if (!q) { $('#findCount').textContent = '0/0'; return; }
  $$('#dtInner .msg').forEach((el) => {
    const txt = (el.textContent || '').toLowerCase();
    if (txt.includes(q)) { el.classList.add('hit'); S.findHits.push(el); }
  });
  updateFindCount();
  if (S.findHits.length) gotoHit(0);
}
function updateFindCount() {
  $('#findCount').textContent = S.findHits.length ? (S.findIdx + 1) + '/' + S.findHits.length : '0/0';
}
function gotoHit(i) {
  if (!S.findHits.length) return;
  S.findIdx = (i + S.findHits.length) % S.findHits.length;
  const el = S.findHits[S.findIdx];
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  updateFindCount();
}

/* ==================== 复制 ==================== */
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      ok ? resolve() : reject(new Error('复制失败'));
    } catch (e) { document.body.removeChild(ta); reject(e); }
  });
}

function copyAsMarkdown() {
  if (!S.detail) return;
  const d = S.detail;
  const md = [
    `# ${d.title}`,
    '',
    `> 来源：${d.label}　消息数：${d.messages.length}　最后活动：${fmtFullTime(d.lastActiveAt)}`,
    '',
    ...d.messages.map((m, i) => `## ${i + 1}. ${m.role === 'user' ? '我' : d.label}\n\n${m.text || ''}`),
  ].join('\n\n');
  copyText(md).then(() => toast('✅ 已复制 Markdown（' + d.messages.length + ' 条消息）'));
}

function copyWhole() {
  if (!S.detail) return;
  const txt = S.detail.messages
    .map((m, i) => '[' + (i + 1) + '] ' + (m.role === 'user' ? '我' : S.detail.label) + '：\n' + (m.text || ''))
    .join('\n\n---\n\n');
  copyText(txt).then(() => toast('✅ 已复制全文（' + S.detail.messages.length + ' 条消息）'));
}

/* ==================== 灯箱 ==================== */
let lbUrl = null;
async function openLightbox(rel, cap) {
  const r = await window.cm.attachment(rel);
  if (!r) { toast('❌ 图片不存在'); return; }
  if (lbUrl) URL.revokeObjectURL(lbUrl);
  const blob = new Blob([Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0))], { type: r.mime });
  lbUrl = URL.createObjectURL(blob);
  $('#lbImg').src = lbUrl;
  $('#lbCap').textContent = cap || '';
  $('#lightbox').classList.add('show');
}
$('#lightbox').onclick = () => { $('#lightbox').classList.remove('show'); $('#lbImg').src = ''; };

/* ==================== 导出 ==================== */
const FMT_LABEL = { zip: 'ZIP 打包', markdown: 'Markdown', json: 'JSON', csv: 'CSV' };

async function doExport(keys, opts = {}) {
  if (!keys || !keys.length) { toast('⚠️ 请先在列表中选择会话'); return; }
  const fmt = opts.format || $('#format').value;
  const withAtt = opts.attachments !== undefined ? opts.attachments : $('#withAtt').checked;
  const label = FMT_LABEL[fmt] || fmt;
  const btn = $('#btnExport');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '导出中…';
  try {
    const res = await window.cm.exportData({ keys, format: fmt, attachments: withAtt });
    if (res.error) throw new Error(res.error);
    const saved = await window.cm.saveAs({ data: res.data, name: res.name, mime: res.mime });
    if (saved.saved) {
      const now = new Date().toISOString();
      keys.forEach((k) => { S.exports[k] = { at: now, format: fmt }; });
      saveExports();
      S.history.unshift({ name: res.name, at: now, format: fmt, count: keys.length, keys: keys.slice(0, 50) });
      S.history = S.history.slice(0, 60);
      saveHistory();
      renderList();
      if (S.view === 'exported') showExportCenter();
      toast('✅ 已导出 ' + keys.length + ' 个会话（' + label + '）');
    } else if (saved.error) {
      toast('❌ 导出失败：' + saved.error);
    }
  } catch (e) {
    toast('❌ 导出失败：' + e.message);
  } finally {
    btn.disabled = S.selected.size === 0;
    btn.textContent = old;
  }
}

$('#btnExport').onclick = () => doExport([...S.selected]);
window.cm.onMenuExport(() => doExport([...S.selected]));
$('#btnExportOne').onclick = () => {
  if (!S.active) { toast('⚠️ 请先打开一条会话'); return; }
  doExport([S.active]);
};

/* ==================== 弹出菜单 ==================== */
function closePopMenu() {
  const m = $('#popMenu');
  if (m) { m.style.display = 'none'; m.innerHTML = ''; }
}
function openPopMenu(anchor, items) {
  const menu = $('#popMenu');
  menu.innerHTML = items.map((a, i) => {
    if (a.sep) return '<div class="pm-sep"></div>';
    if (a.header) return `<div class="pm-label">${esc(a.header)}</div>`;
    const ico = a.icon || '';
    return `<div class="pm-item${a.danger ? ' danger' : ''}" data-i="${i}">
      <span class="pm-ico">${ico}</span>
      <span>${esc(a.label)}</span>
      ${a.sub ? `<span class="pm-sub">${esc(a.sub)}</span>` : ''}
    </div>`;
  }).join('');
  menu.style.display = 'block';

  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  let left = r.left;
  if (left + mw > window.innerWidth - 10) left = Math.max(10, window.innerWidth - mw - 10);
  let top = r.bottom + 6;
  if (top + menu.offsetHeight > window.innerHeight - 10) {
    top = Math.max(10, r.top - menu.offsetHeight - 6);
  }
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';

  menu.querySelectorAll('.pm-item').forEach((el) => {
    el.onclick = () => {
      const act = items[+el.dataset.i];
      closePopMenu();
      if (act && act.onClick) act.onClick();
    };
  });
  setTimeout(() => document.addEventListener('click', closePopMenu, { once: true }), 0);
}

const ICO = {
  star: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="m10 3 2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L3 8.3l5-.7z"/></svg>',
  folder: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M2.6 6.2A1.4 1.4 0 0 1 4 4.8h3.3l1.4 1.8H16a1.4 1.4 0 0 1 1.4 1.4v7.2A1.4 1.4 0 0 1 16 16.6H4a1.4 1.4 0 0 1-1.4-1.4z"/></svg>',
  down: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5v9M6.6 9 10 12.4 13.4 9"/><path d="M4 15.2v.6a1.7 1.7 0 0 0 1.7 1.7h8.6a1.7 1.7 0 0 0 1.7-1.7v-.6"/></svg>',
  copy: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="6.5" y="6.5" width="10" height="11" rx="1.6"/><path d="M13 6.5V4.9A1.4 1.4 0 0 0 11.6 3.5H4.9A1.4 1.4 0 0 0 3.5 4.9v6.7A1.4 1.4 0 0 0 4.9 13h1.6"/></svg>',
  folderOpen: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M2.6 6.2A1.4 1.4 0 0 1 4 4.8h3.3l1.4 1.8H16a1.4 1.4 0 0 1 1.4 1.4v1.4"/><path d="M2.6 8.4h14.2l-1.5 6.4a1.4 1.4 0 0 1-1.35 1.05H4a1.4 1.4 0 0 1-1.35-1.05z"/></svg>',
  sync: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M16 10a6 6 0 1 1-1.8-4.3"/><path d="M16 3v4h-4"/></svg>',
  doc: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M11 2.6H6.4A1.4 1.4 0 0 0 5 4v12a1.4 1.4 0 0 0 1.4 1.4h7.2A1.4 1.4 0 0 0 15 16V6.6z"/><path d="M11 2.6V6a1 1 0 0 0 1 1h3"/></svg>',
  fold: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.8 5.6h12.4"/><path d="M3.8 14.4h12.4"/><path d="M7.6 10.4 10 8l2.4 2.4"/></svg>',
  md: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.4" y="4.4" width="15.2" height="11.2" rx="1.6"/><path d="M5.6 14V8.6l2.4 3 2.4-3V14M13 8.6v4.2M13 12.8l1.6-1.8"/></svg>',
  link: '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8.6 11.4a3.4 3.4 0 0 0 4.9.4l2.4-2.4a3.4 3.4 0 0 0-4.8-4.8l-1.3 1.3"/><path d="M11.4 8.6a3.4 3.4 0 0 0-4.9-.4L4.1 10.6a3.4 3.4 0 0 0 4.8 4.8l1.3-1.3"/></svg>',
};

/* 「+」新建菜单 */
$('#btnNew').onclick = (ev) => {
  ev.stopPropagation();
  const n = S.selected.size;
  const items = [
    {
      icon: ICO.down, label: '导出选中会话', sub: n ? n + ' 个' : '未选择',
      onClick: () => doExport([...S.selected]),
    },
    {
      icon: ICO.star, label: n ? '收藏选中会话' : '收藏当前会话',
      onClick: () => {
        const keys = S.selected.size ? [...S.selected] : (S.active ? [S.active] : []);
        if (!keys.length) { toast('⚠️ 请先选择会话'); return; }
        let added = 0;
        keys.forEach((k) => { if (toggleStar(k)) added++; });
        saveMarks();
        toast(added ? '⭐ 已收藏 ' + added + ' 个会话' : '已取消收藏');
        renderTabs(); renderList();
      },
    },
    { sep: true },
    {
      icon: ICO.folder, label: '新建分组',
      onClick: () => {
        const name = prompt('分组名称：');
        if (!name || !name.trim()) return;
        const g = name.trim();
        if (S.groups.includes(g)) { toast('⚠️ 分组已存在'); return; }
        S.groups.push(g);
        saveGroups();
        renderTabs();
        toast('已创建分组「' + g + '」');
      },
    },
  ];
  if (S.groups.length) {
    items.push({ header: '归入分组' });
    S.groups.forEach((g) => {
      items.push({
        icon: ICO.folder, label: g,
        onClick: () => {
          const keys = S.selected.size ? [...S.selected] : (S.active ? [S.active] : []);
          if (!keys.length) { toast('⚠️ 请先选择会话'); return; }
          keys.forEach((k) => { markOf(k).group = g; });
          saveMarks();
          toast('已把 ' + keys.length + ' 个会话归入「' + g + '」');
          renderTabs(); renderList();
        },
      });
    });
  }
  items.push({ sep: true });
  items.push({
    icon: ICO.sync, label: '立即同步资料库',
    onClick: () => doSync(true),
  });
  openPopMenu($('#btnNew'), items);
};

/* 详情「更多」菜单 */
$('#btnMore').onclick = (ev) => {
  ev.stopPropagation();
  const items = [
    { icon: ICO.copy, label: '复制全文', onClick: copyWhole },
    { icon: ICO.md, label: '复制为 Markdown', onClick: copyAsMarkdown },
    { sep: true },
    { icon: ICO.down, label: '导出这条会话', onClick: () => doExport([S.active]) },
    {
      icon: ICO.folder, label: '归入分组…',
      onClick: () => {
        if (!S.active) { toast('⚠️ 请先打开一条会话'); return; }
        if (!S.groups.length) { toast('请先用「+」新建一个分组'); return; }
        const names = S.groups.map((g) => ({ label: g, onClick: () => { markOf(S.active).group = g; saveMarks(); renderTabs(); renderList(); toast('已归入「' + g + '」'); } }));
        openPopMenu($('#btnMore'), [{ header: '选择分组' }].concat(names).concat([{ sep: true }, { label: '移出分组', icon: ICO.folderOpen, onClick: () => { markOf(S.active).group = ''; saveMarks(); renderTabs(); renderList(); toast('已移出分组'); } }]));
      },
    },
    { sep: true },
    { icon: ICO.folderOpen, label: '在访达中显示资料库', onClick: () => window.cm.revealLibrary && window.cm.revealLibrary() },
  ];
  openPopMenu($('#btnMore'), items);
};

/* 收藏按钮 */
$('#btnStar').onclick = () => {
  if (!S.active) return;
  const on = toggleStar(S.active);
  updateStarBtn(S.active);
  renderTabs(); renderList();
  toast(on ? '⭐ 已收藏' : '已取消收藏');
};

/* ==================== 统计视图 ==================== */
function showStats() {
  $('#emptyState').style.display = 'none';
  $('#detail').style.display = 'none';
  $('#toc').style.display = 'none';
  $('#exportView').style.display = 'none';
  $('#statsView').style.display = '';

  const items = S.list;
  const msgs = items.reduce((a, b) => a + (b.msgs || 0), 0);
  const starred = items.filter((i) => (S.marks[i.key] || {}).star).length;
  const exported = items.filter((i) => S.exports[i.key]).length;
  const imgs = items.filter((i) => i.hasImage).length;

  const bySrc = S.sources.slice(0, 12);
  const maxCnt = Math.max(1, ...bySrc.map((s) => s.count));

  // 近 14 天活跃度
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toDateString();
    const cnt = items.filter((it) => new Date(it.lastActiveAt || it.createdAt || 0).toDateString() === key).length;
    days.push({ label: (d.getMonth() + 1) + '/' + d.getDate(), n: cnt });
  }
  const maxDay = Math.max(1, ...days.map((d) => d.n));

  $('#svInner').innerHTML = `
    <div class="sv-title">资料库统计</div>
    <div class="sv-sub">基于本机 Chat Memo 资料库的实时快照 · ${esc(fmtFullTime(S.meta && S.meta.lastCheckAt))}</div>
    <div class="sv-cards">
      <div class="sv-card"><div class="n">${num(items.length)}</div><div class="l">会话总数</div></div>
      <div class="sv-card"><div class="n">${num(msgs)}</div><div class="l">消息总数</div></div>
      <div class="sv-card"><div class="n">${num(starred)}</div><div class="l">已收藏</div></div>
      <div class="sv-card"><div class="n">${num(exported)}</div><div class="l">已导出</div></div>
      <div class="sv-card"><div class="n">${num(imgs)}</div><div class="l">含图片的会话</div></div>
      <div class="sv-card"><div class="n">${num(S.groups.length)}</div><div class="l">自定义分组</div></div>
    </div>
    <div class="sv-block">
      <h3>来源分布</h3>
      ${bySrc.map((s) => `
        <div class="sv-bar">
          <span class="n">${esc(s.label)}</span>
          <span class="track"><span class="fill" style="width:${(s.count / maxCnt * 100).toFixed(1)}%"></span></span>
          <span class="c">${num(s.count)}</span>
        </div>`).join('')}
    </div>
    <div class="sv-block">
      <h3>近 14 天活跃会话</h3>
      <div style="display:flex;align-items:flex-end;gap:6px;height:92px">
        ${days.map((d) => `
          <div style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:5px;height:100%">
            <span style="font-size:10px;color:var(--faint)">${d.n || ''}</span>
            <div style="width:100%;height:${Math.max(2, d.n / maxDay * 100)}%;border-radius:4px 4px 0 0;background:var(--accent)"></div>
          </div>`).join('')}
      </div>
      <div style="display:flex;gap:6px;margin-top:6px">
        ${days.map((d) => `<div style="flex:1;text-align:center;font-size:9.5px;color:var(--faint)">${d.label}</div>`).join('')}
      </div>
    </div>`;
}

/* ==================== 导出中心 ==================== */
function showExportCenter() {
  $('#emptyState').style.display = 'none';
  $('#detail').style.display = 'none';
  $('#statsView').style.display = 'none';
  $('#toc').style.display = 'none';
  $('#exportView').style.display = '';
  syncPanelBtns();

  const h = S.history;
  const exportedKeys = Object.keys(S.exports);

  let html = `<div class="ev-title">导出中心</div>
    <div class="ev-sub">共 ${num(exportedKeys.length)} 个会话被导出过 · ${num(h.length)} 条导出记录</div>`;

  if (!h.length) {
    html += `<div class="ev-empty">还没有导出记录<br><span style="font-size:12px;color:var(--faint)">在列表中勾选会话后点击右下角「导出」</span></div>`;
  } else {
    html += h.map((r, i) => `
      <div class="ev-item" data-hist="${i}">
        <span class="ev-ic">${ICO.down}</span>
        <span class="ev-body">
          <span class="ev-name">${esc(r.name)}</span>
          <span class="ev-meta">${esc(fmtFullTime(r.at))} · ${r.count} 个会话 · ${esc(FMT_LABEL[r.format] || r.format)}</span>
        </span>
        <span class="ev-tag">${esc(FMT_LABEL[r.format] || r.format)}</span>
      </div>`).join('');
  }

  $('#evInner').innerHTML = html;
  $$('#evInner .ev-item').forEach((el) => {
    el.onclick = () => {
      const r = S.history[+el.dataset.hist];
      if (!r) return;
      const keys = (r.keys || []).filter((k) => S.list.some((x) => x.key === k));
      if (!keys.length) { toast('⚠️ 对应会话已不在资料库中'); return; }
      doExport(keys, { format: r.format });
    };
  });
}

/* ==================== 命令面板 ==================== */
const COMMANDS = [
  { title: '立即同步资料库', hint: '⌘R', icon: ICO.sync, run: () => doSync(true) },
  { title: '导出选中会话', hint: '⌘E', icon: ICO.down, run: () => doExport([...S.selected]) },
  { title: '复制整段对话', hint: '', icon: ICO.copy, run: copyWhole },
  { title: '复制为 Markdown', hint: '', icon: ICO.md, run: copyAsMarkdown },
  { title: '新建分组', hint: '', icon: ICO.folder, run: () => { const n = prompt('分组名称：'); if (n && n.trim()) { S.groups.push(n.trim()); saveGroups(); renderTabs(); toast('已创建分组「' + n.trim() + '」'); } } },
  { title: '切换深色 / 浅色外观', hint: '', icon: ICO.star, run: () => $('#btnTheme').click() },
  { title: '打开设置', hint: '⌘,', icon: ICO.doc, run: openDrawer },
  { title: '在当前会话中查找', hint: '⌘F', icon: ICO.sync, run: openFind },
  { title: '折叠 / 展开全部回答', hint: '⌘⇧C', icon: ICO.fold, run: () => $('#btnFoldAll').click() },
];

function openCmdk() {
  $('#cmdk').style.display = 'flex';
  $('#cmdkInput').value = '';
  S.cmdkIdx = 0;
  renderCmdk('');
  setTimeout(() => $('#cmdkInput').focus(), 10);
}
function closeCmdk() { $('#cmdk').style.display = 'none'; }

function renderCmdk(q) {
  const list = $('#cmdkList');
  const kw = (q || '').trim().toLowerCase();
  const sessions = kw
    ? S.list.filter((i) => (i.title || '').toLowerCase().includes(kw) || (i.preview || '').toLowerCase().includes(kw)).slice(0, 8)
    : [];
  const cmds = kw
    ? COMMANDS.filter((c) => c.title.toLowerCase().includes(kw))
    : COMMANDS;

  let html = '';
  if (sessions.length) {
    html += `<div class="pm-label">会话</div>`;
    html += sessions.map((it) => `
      <div class="cmdk-row" data-key="${esc(it.key)}">
        <span class="ci">${iconMark(it.source, 0)}</span>
        <span class="ct">${esc(it.title)}</span>
        <span class="cs">${esc(it.label)}</span>
      </div>`).join('');
  }
  if (cmds.length) {
    html += `<div class="pm-label">命令</div>`;
    html += cmds.map((c, i) => `
      <div class="cmdk-row" data-cmd="${i}" data-off="${sessions.length}">
        <span class="ci">${c.icon}</span>
        <span class="ct">${esc(c.title)}</span>
        <span class="cs">${esc(c.hint)}</span>
      </div>`).join('');
  }
  if (!html) html = '<div class="cmdk-empty">没有匹配的结果</div>';
  list.innerHTML = html;

  const rows = Array.from(list.querySelectorAll('.cmdk-row'));
  rows.forEach((el, i) => {
    el.onclick = () => {
      if (el.dataset.key) {
        S.active = el.dataset.key;
        closeCmdk();
        renderList();
        showDetail(el.dataset.key);
        return;
      }
      const c = COMMANDS[+el.dataset.cmd];
      closeCmdk();
      if (c) c.run();
    };
    if (i === S.cmdkIdx) el.classList.add('sel');
  });
}

$('#cmdkInput').addEventListener('input', (e) => { S.cmdkIdx = 0; renderCmdk(e.target.value); });
$('#cmdkInput').addEventListener('keydown', (e) => {
  const rows = Array.from($$('#cmdkList .cmdk-row'));
  if (e.key === 'ArrowDown') { e.preventDefault(); S.cmdkIdx = Math.min(S.cmdkIdx + 1, rows.length - 1); renderCmdk($('#cmdkInput').value); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); S.cmdkIdx = Math.max(S.cmdkIdx - 1, 0); renderCmdk($('#cmdkInput').value); }
  else if (e.key === 'Enter') { e.preventDefault(); if (rows[S.cmdkIdx]) rows[S.cmdkIdx].click(); }
});
$('#cmdk').addEventListener('click', (e) => { if (e.target.id === 'cmdk') closeCmdk(); });

/* ==================== 设置抽屉 ==================== */
function openDrawer() {
  $('#drawerMask').style.display = 'block';
  $('#drawer').style.display = 'flex';
  renderDrawer();
}
function closeDrawer() {
  $('#drawerMask').style.display = 'none';
  $('#drawer').style.display = 'none';
}
$('#drClose').onclick = closeDrawer;
$('#drawerMask').onclick = closeDrawer;

function renderDrawer() {
  const meta = S.meta || {};
  const theme = themePref();
  const mode = meta.watchMode === 'watch+poll' ? '文件监听 + 5 秒轮询' : (meta.watchMode === 'poll' ? '5 秒轮询' : '未启用');
  const items = S.list;

  $('#drBody').innerHTML = `
    <div class="dr-sec">
      <h3>外观</h3>
      <div class="dr-row">
        <span class="k">主题</span>
        <span class="dr-seg" id="drTheme">
          <button data-t="auto"${theme === 'auto' ? ' class="on"' : ''}>跟随系统</button>
          <button data-t="light"${theme === 'light' ? ' class="on"' : ''}>浅色</button>
          <button data-t="dark"${theme === 'dark' ? ' class="on"' : ''}>深色</button>
        </span>
      </div>
    </div>

    <div class="dr-sec">
      <h3>资料库</h3>
      <div class="dr-row"><span class="k">位置</span><span class="v mono">${esc(meta.libraryPath || '未找到')}</span></div>
      <div class="dr-row"><span class="k">状态</span><span class="v">${meta.status === 'ok' ? '正常' : (meta.status === 'empty' ? '资料库为空' : '未找到')}</span></div>
      <div class="dr-row"><span class="k">同步方式</span><span class="v">${esc(mode)}</span></div>
      <div class="dr-row"><span class="k">上次检查</span><span class="v">${esc(fmtFullTime(meta.lastCheckAt))}</span></div>
      <div class="dr-row"><span class="k">上次变化</span><span class="v">${esc(fmtFullTime(meta.lastChangeAt))}</span></div>
      <div class="dr-row"><span class="k">会话 / 消息</span><span class="v">${num(meta.total)} / ${num(meta.msgs)}</span></div>
      <div class="dr-actions">
        <button class="dr-btn" id="drSync">立即同步</button>
        <button class="dr-btn ghost" id="drReveal">在访达中显示</button>
      </div>
      <div class="dr-note">同步采用三层机制：文件监听即时响应、每 5 秒轮询兜底、手动「立即同步」强制重载。</div>
    </div>

    <div class="dr-sec">
      <h3>分组</h3>
      ${S.groups.length
        ? S.groups.map((g, i) => `
          <div class="dr-row">
            <span class="k">${esc(g)}</span>
            <span class="v">${items.filter((it) => (S.marks[it.key] || {}).group === g).length} 个会话</span>
            <button class="dr-btn ghost" data-delgroup="${i}">删除</button>
          </div>`).join('')
        : '<div class="dr-note">还没有分组。用列表上方的「+」可以新建分组。</div>'}
    </div>

    <div class="dr-sec">
      <h3>关于</h3>
      <div class="dr-row"><span class="k">产品</span><span class="v">Chat Memo 导出器</span></div>
      <div class="dr-row"><span class="k">版本</span><span class="v">${esc(appVersion())}</span></div>
      <div class="dr-row"><span class="k">数据来源</span><span class="v">本机 Chat Memo 资料库</span></div>
      <div class="dr-note">本产品基于 chat-memo 构建，用于检索、归档与导出本机多 Agent 会话记录。所有数据均留在本机，不上传任何服务器。</div>
    </div>`;

  $$('#drTheme button').forEach((b) => {
    b.onclick = () => { setThemePref(b.dataset.t); renderDrawer(); };
  });
  const syncBtn = $('#drSync');
  if (syncBtn) syncBtn.onclick = () => { doSync(true); setTimeout(renderDrawer, 400); };
  const revBtn = $('#drReveal');
  if (revBtn) revBtn.onclick = () => window.cm.revealLibrary && window.cm.revealLibrary();
  $$('#drBody [data-delgroup]').forEach((b) => {
    b.onclick = () => {
      const g = S.groups[+b.dataset.delgroup];
      if (!g) return;
      Object.keys(S.marks).forEach((k) => { if (S.marks[k].group === g) S.marks[k].group = ''; });
      S.groups = S.groups.filter((x) => x !== g);
      if (S.tab === 'group:' + g) S.tab = 'all';
      saveGroups(); saveMarks();
      renderTabs(); renderList(); renderDrawer();
      toast('已删除分组「' + g + '」');
    };
  });
}

let APP_VERSION = '2.0.0';
function appVersion() { return APP_VERSION; }

/* ==================== 同步 ==================== */
function setSyncDot(state, text) {
  const dot = $('#lpDot');
  dot.className = 'lp-dot' + (state ? ' ' + state : '');
  if (text) $('#lpSub').textContent = text;
}

function syncTitle(meta) {
  if (!meta) return '正在检测 Chat Memo 资料库…';
  const mode = meta.watchMode === 'watch+poll' ? '文件监听 + 5 秒轮询' : '5 秒轮询';
  return [
    '资料库位置：' + (meta.libraryPath || '未找到'),
    '会话 ' + meta.total + ' 个 / 消息 ' + meta.msgs + ' 条',
    '同步方式：' + mode,
    '上次检查：' + fmtFullTime(meta.lastCheckAt),
    '上次变化：' + fmtFullTime(meta.lastChangeAt),
    '点击可立即重新读取资料库',
  ].join('\n');
}

function updateSyncChip(meta) {
  const sub = $('#lpSub');
  sub.parentElement.title = syncTitle(meta);
  if (!meta) { setSyncDot('', '正在检测…'); return; }
  if (meta.status === 'missing') { setSyncDot('error', '未找到资料库'); showStateCard(meta); return; }
  if (meta.status === 'empty') { setSyncDot('offline', '资料库为空'); showStateCard(meta); return; }
  hideStateCard();
  setSyncDot('live', '已同步 · ' + clock(meta.lastChangeAt || meta.loadedAt));
}

function showStateCard(meta) {
  const card = $('#stateCard');
  card.style.display = 'block';
  $('#list').style.display = 'none';
  $('#scPath').textContent = meta.libraryPath || '';
  if (meta.status === 'empty') {
    $('#scTitle').textContent = '资料库为空';
    $('#scSub').textContent = '已找到 Chat Memo 资料库目录，但目前还没有会话记录。';
  } else {
    $('#scTitle').textContent = '未找到 Chat Memo 资料库';
    $('#scSub').textContent = '请先启动一次 Chat Memo 桌面端并登录，然后回到这里点「重新检测」。';
  }
}
function hideStateCard() {
  $('#stateCard').style.display = 'none';
  $('#list').style.display = '';
}

async function syncFromMeta(meta, opts = {}) {
  const changed = S.version === null || meta.version !== S.version;
  S.meta = meta;
  S.version = meta.version;
  S.sources = meta.sources || [];
  updateSyncChip(meta);
  if (!changed && !opts.manual) return;

  await loadList();
  if (S.active) showDetail(S.active);
  if (S.view === 'stats') showStats();

  if (opts.initial) return;
  const d = meta.diff || { added: 0, removed: 0, updated: 0 };
  const bits = [];
  if (d.added) bits.push('新增 ' + d.added + ' 个');
  if (d.updated) bits.push('更新 ' + d.updated + ' 个');
  if (d.removed) bits.push('移除 ' + d.removed + ' 个');
  if (opts.manual) toast('🔄 已重新读取资料库：' + meta.total + ' 个会话');
  else if (bits.length) toast('🔄 已同步（' + bits.join('，') + '）');
  else toast('🔄 已同步（' + meta.total + ' 个会话）');
}

async function doSync(manual) {
  setSyncDot('busy', '同步中…');
  try {
    const snap = await window.cm.refresh();
    await syncFromMeta(snap, { manual: !!manual });
  } catch (e) {
    setSyncDot('error', '同步失败');
    toast('❌ 同步失败：' + e.message);
  }
}

$('#lpSub').onclick = () => doSync(true);
window.cm.onMenuRefresh(() => doSync(true));
window.cm.onLibraryChanged((snap) => { syncFromMeta(snap, {}); });
window.cm.onLibraryError((e) => {
  setSyncDot('error', '同步失败');
  toast('❌ 同步失败：' + ((e && e.message) || '未知错误'));
});

/* ==================== 外观主题 ==================== */
const THEME_KEY = 'cm.theme';
const mqDark = window.matchMedia('(prefers-color-scheme: dark)');

function themePref() {
  try { return localStorage.getItem(THEME_KEY) || 'auto'; } catch (e) { return 'auto'; }
}
function applyTheme(pref) {
  const dark = pref === 'dark' || (pref === 'auto' && mqDark.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const btn = $('#btnTheme');
  if (btn) btn.dataset.tip = dark ? '外观：深色' : '外观：浅色';
}
function setThemePref(pref) {
  const p = ['auto', 'light', 'dark'].includes(pref) ? pref : 'auto';
  try { localStorage.setItem(THEME_KEY, p); } catch (e) { /* 忽略 */ }
  applyTheme(p);
  if (window.cm.setTheme) window.cm.setTheme(p === 'auto' ? 'system' : p);
}
$('#btnTheme').onclick = () => {
  const dark = document.documentElement.dataset.theme === 'dark';
  setThemePref(dark ? 'light' : 'dark');
  toast(dark ? '已切换到浅色外观' : '已切换到深色外观');
};
mqDark.addEventListener('change', () => { if (themePref() === 'auto') applyTheme('auto'); });
window.cm.onThemePref((pref) => {
  setThemePref(pref);
  toast('外观：' + ({ auto: '跟随系统', light: '浅色', dark: '深色' })[pref]);
});

/* ==================== 查找条 ==================== */
function openFind() {
  if (!S.detail) { toast('⚠️ 请先打开一条会话'); return; }
  $('#findBar').style.display = 'flex';
  $('#findInput').focus();
  $('#findInput').select();
}
function closeFind() {
  $('#findBar').style.display = 'none';
  $('#findInput').value = '';
  S.findHits = []; S.findIdx = 0;
  $$('#dtInner .msg').forEach((el) => el.classList.remove('hit'));
  $('#findCount').textContent = '0/0';
}
$('#btnFind').onclick = openFind;
$('#findClose').onclick = closeFind;
$('#findPrev').onclick = () => gotoHit(S.findIdx - 1);
$('#findNext').onclick = () => gotoHit(S.findIdx + 1);
$('#findInput').addEventListener('input', (e) => runFind(e.target.value));
$('#findInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); gotoHit(S.findIdx + (e.shiftKey ? -1 : 1)); }
  if (e.key === 'Escape') closeFind();
});

/* ==================== 面板开关（位置即语义） ====================
   左：会话列表列   右：消息目录列
   与 Codex 桌面端一致——开关永远紧挨它控制的那一列            */
function syncPanelBtns() {
  const listOpen = !$('#listPanel').classList.contains('collapsed');
  const tocOpen = !$('#toc').classList.contains('hidden');

  const bl = $('#btnToggleList');
  bl.classList.toggle('on', listOpen);
  bl.dataset.tip = listOpen ? '隐藏会话列表' : '显示会话列表';

  const bt = $('#btnToggleToc');
  bt.classList.toggle('on', tocOpen);
  bt.dataset.tip = tocOpen ? '隐藏消息目录' : '显示消息目录';
  refreshTip();
}

$('#btnToggleList').onclick = () => {
  $('#listPanel').classList.toggle('collapsed');
  syncPanelBtns();
};
$('#btnToggleToc').onclick = () => {
  $('#toc').classList.toggle('hidden');
  syncPanelBtns();
};

/* ==================== 列表加载 ==================== */
async function loadList() {
  const items = await window.cm.list({ source: S.src, q: S.q, full: true });
  S.list = items || [];
  renderList();
  renderTabs();
}

$('#q').addEventListener('input', (e) => {
  S.q = e.target.value.trim();
  $('#btnClearQ').style.display = S.q ? 'block' : 'none';
  clearTimeout(window._st);
  window._st = setTimeout(loadList, 220);
});
$('#btnClearQ').onclick = () => {
  $('#q').value = ''; S.q = '';
  $('#btnClearQ').style.display = 'none';
  loadList();
};

$('#scRetry').onclick = () => doSync(true);
$('#scOpen').onclick = () => { if (window.cm.revealLibrary) window.cm.revealLibrary(); };

/* ==================== 导轨 ==================== */
$$('.rail-btn[data-view]').forEach((b) => { b.onclick = () => setView(b.dataset.view); });
$('#btnSettings').onclick = openDrawer;

/* ==================== 快捷键 ==================== */
document.addEventListener('keydown', (e) => {
  const meta = e.metaKey || e.ctrlKey;
  if (e.key === 'Escape') {
    if ($('#cmdk').style.display !== 'none') { closeCmdk(); return; }
    if ($('#drawer').style.display !== 'none') { closeDrawer(); return; }
    if ($('#findBar').style.display !== 'none') { closeFind(); return; }
    closePopMenu();
    if ($('#lightbox').classList.contains('show')) { $('#lightbox').classList.remove('show'); }
    return;
  }
  if (!meta) return;
  const k = e.key.toLowerCase();
  if (e.shiftKey && k === 'c') { e.preventDefault(); $('#btnFoldAll').click(); }
  else if (k === 'k') { e.preventDefault(); openCmdk(); }
  else if (k === 'f') { e.preventDefault(); openFind(); }
  else if (k === 'e') { e.preventDefault(); doExport([...S.selected]); }
  else if (k === ',') { e.preventDefault(); openDrawer(); }
  else if (k === 'r') { e.preventDefault(); doSync(true); }
});

/* ==================== 启动 ==================== */
(async function init() {
  loadPersist();
  applyTheme(themePref());
  try {
    if (window.cm.version) {
      const v = await window.cm.version();
      if (v) APP_VERSION = String(v);
    }
  } catch (e) { /* 保留默认版本号 */ }
  try {
    S.icons = (await window.cm.icons()) || {};
    const meta = await window.cm.meta();
    await syncFromMeta(meta, { initial: true });
    const p = themePref();
    if (window.cm.setTheme) window.cm.setTheme(p === 'auto' ? 'system' : p);

    setInterval(async () => {
      try {
        const snap = await window.cm.meta();
        if (snap.version !== S.version) await syncFromMeta(snap, {});
        else updateSyncChip(snap);
      } catch (e) { /* 静默 */ }
    }, 5000);
  } catch (e) {
    $('#list').innerHTML = `<div class="lp-empty">加载失败：${esc(e.message)}</div>`;
  }
})();
