/**
 * Chat Memo 资料库读取器（Node 版）
 * ==================================
 * 直接读取 Chat Memo 桌面端保存在本机的资料库：
 *   ~/.chatmemo/<profileId>/memory-hub/conversations/<来源>/*.jsonl
 *   ~/.chatmemo/<profileId>/attachments/<sha256>.<ext>
 *
 * 同步机制（三层）：
 *   1) fs.watch 即时监听 —— conversations 及其来源子目录一旦有写入，去抖 400ms 后立刻重载
 *   2) 5 秒轮询兜底   —— 用 sha1 指纹（文件名 + 大小 + mtime + 附件统计）比对有无变化
 *   3) 手动「立即同步」 —— 强制整库重载
 * 重载后版本号 +1，主进程通过 library-changed 事件推给渲染层。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const SOURCE_LABELS = {
  'chatgpt-web': 'ChatGPT',
  'claude-web': 'Claude',
  'gemini-web': 'Gemini',
  'deepseek-web': 'DeepSeek',
  'doubao-web': '豆包',
  'yuanbao-web': '腾讯元宝',
  'kimi-web': 'Kimi',
  'qwen-web': '千问',
  'google-ai-mode': 'Google AI Mode',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
  'claude-code': 'Claude Code',
  zcode: 'ZCode',
  antigravity: 'Antigravity',
  'deepseek-harness': 'DeepSeek Harness',
  'qwen-work': 'Qwen Work',
  'grok-bot': 'Grok Bot',
};

/** 资料库可能出现的基目录 */
const BASE_DIRS = [
  path.join(os.homedir(), '.chatmemo'),
  path.join(os.homedir(), 'Library', 'Application Support', 'ChatMemo'),
];

/** 定位资料库根目录（含 memory-hub 子目录者） */
function findLibraryRoots() {
  const out = [];
  for (const base of BASE_DIRS) {
    let st;
    try { st = fs.statSync(base); } catch { continue; }
    if (!st.isDirectory()) continue;
    let entries = [];
    try { entries = fs.readdirSync(base); } catch { continue; }
    for (const name of entries) {
      const child = path.join(base, name);
      try {
        if (fs.statSync(path.join(child, 'memory-hub')).isDirectory()) out.push(child);
      } catch { /* 不是资料库目录 */ }
    }
  }
  return out;
}

/** 读取单个 jsonl：第 1 行为元数据，其余为消息 */
function readConversationFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch { return null; }
  const lines = raw.split('\n');
  let meta = null;
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (i === 0 && obj.role === undefined) meta = obj;
    else if (obj.role !== undefined) records.push(obj);
  }
  return { meta, records };
}

const MD_IMAGE_RE = /!\[[^\]]*\]\((attachments\/[^)\s]+)\)/g;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

function attachmentRefs(record) {
  const out = [];
  const seen = new Set();

  for (const att of record.attachments || []) {
    if (!att.path) continue;
    out.push({
      kind: att.kind || 'file',
      name: att.name || path.basename(att.path),
      rel: att.path,
    });
    seen.add(att.path);
  }

  // 正文里的 Markdown 图片引用 ![](attachments/xxx.png)：
  // 豆包等网页版导入的会话只写图片语法，没有结构化 attachments 字段，
  // 只解析结构化字段会让这些图片在预览和导出时缺失。
  const text = record.text || '';
  MD_IMAGE_RE.lastIndex = 0;
  let m;
  while ((m = MD_IMAGE_RE.exec(text)) !== null) {
    const rel = m[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    const ext = path.extname(rel).toLowerCase();
    out.push({
      kind: IMAGE_EXTS.has(ext) ? 'image' : 'file',
      name: path.basename(rel),
      rel,
    });
  }
  return out;
}

class Store {
  constructor() {
    this.roots = [];
    this.items = [];
    this.byKey = new Map();
    this.version = 0;
    this.fingerprint = '';
    this.loadedAt = '';
    this.lastChangeAt = '';     // 最近一次检测到数据变化的时间
    this.lastCheckAt = '';      // 最近一次检查（轮询/监听）的时间
    this.status = 'missing';    // ok | empty | missing
    this.diff = { added: 0, removed: 0, updated: 0 };
    this.watchers = [];
    this.watchMode = 'none';
    this.load(true);
  }

  /** 轻量指纹：只读元数据，不解析正文 */
  computeFingerprint() {
    const h = crypto.createHash('sha1');
    let count = 0, total = 0, newest = 0;
    let attCount = 0, attTotal = 0, attNewest = 0;
    for (const root of this.roots) {
      const conv = path.join(root, 'memory-hub', 'conversations');
      let sources = [];
      try { sources = fs.readdirSync(conv); } catch { continue; }
      for (const src of sources) {
        const dir = path.join(conv, src);
        let files = [];
        try { files = fs.readdirSync(dir); } catch { continue; }
        for (const f of files) {
          if (!f.endsWith('.jsonl')) continue;
          const fp = path.join(dir, f);
          let st;
          try { st = fs.statSync(fp); } catch { continue; }
          count++;
          total += st.size;
          if (st.mtimeMs > newest) newest = st.mtimeMs;
          h.update(f); h.update(String(st.size)); h.update(String(st.mtimeMs));
        }
      }
      // 附件目录也纳入指纹：图片被追加时 jsonl 未必同步落盘
      const attDir = path.join(root, 'attachments');
      let atts = [];
      try { atts = fs.readdirSync(attDir); } catch { atts = []; }
      for (const f of atts) {
        let st;
        try { st = fs.statSync(path.join(attDir, f)); } catch { continue; }
        attCount++;
        attTotal += st.size;
        if (st.mtimeMs > attNewest) attNewest = st.mtimeMs;
      }
      h.update('|att|');
      h.update(String(attCount)); h.update(String(attTotal)); h.update(String(attNewest));
    }
    return [h.digest('hex'), count, total, newest, attCount, attTotal, attNewest].join('|');
  }

  /** 整库加载；initial=true 时不产生差异统计 */
  load(initial = false) {
    const prevSigs = new Map();
    if (!initial) for (const it of this.items) prevSigs.set(it.key, it.sig);

    this.roots = findLibraryRoots();
    this.items = [];
    this.byKey = new Map();

    for (const root of this.roots) {
      const conv = path.join(root, 'memory-hub', 'conversations');
      let sources = [];
      try { sources = fs.readdirSync(conv); } catch { continue; }
      for (const source of sources) {
        const dir = path.join(conv, source);
        let files = [];
        try { files = fs.readdirSync(dir); } catch { continue; }
        for (const f of files) {
          if (!f.endsWith('.jsonl')) continue;
          const parsed = readConversationFile(path.join(dir, f));
          if (!parsed) continue;
          const meta = parsed.meta || {};
          const records = parsed.records;
          const key = `${source}::${meta.threadId || path.basename(f, '.jsonl')}`;
          const label = SOURCE_LABELS[source] || source;
          const preview = (records[0] && records[0].text ? records[0].text : '').slice(0, 160);
          const item = {
            key,
            source,
            label,
            title: meta.title || '(无标题)',
            threadId: meta.threadId || path.basename(f, '.jsonl'),
            createdAt: meta.createdAt || '',
            lastActiveAt: meta.lastActiveAt || '',
            sourcePath: meta.sourcePath || '',
            msgs: records.length,
            preview: preview.replace(/\s+/g, ' ').trim(),
            hasImage: records.some((r) => attachmentRefs(r).some((a) => a.kind === 'image')),
            sig: `${meta.lastActiveAt || ''}|${records.length}`,
            root,
          };
          this.items.push(item);
          this.byKey.set(key, { meta, records, root });
        }
      }
    }
    this.items.sort((a, b) => (b.lastActiveAt || '').localeCompare(a.lastActiveAt || ''));
    this.fingerprint = this.computeFingerprint();
    this.loadedAt = new Date().toISOString();
    this.version += 1;
    if (!this.lastCheckAt) this.lastCheckAt = this.loadedAt;

    if (this.items.length) this.status = 'ok';
    else this.status = this.roots.length ? 'empty' : 'missing';

    if (initial) {
      this.diff = { added: this.items.length, removed: 0, updated: 0 };
      this.lastChangeAt = new Date().toISOString();
    } else {
      let added = 0, removed = 0, updated = 0;
      for (const it of this.items) {
        const old = prevSigs.get(it.key);
        if (old === undefined) added++;
        else if (old !== it.sig) updated++;
      }
      for (const k of prevSigs.keys()) if (!this.byKey.has(k)) removed++;
      this.diff = { added, removed, updated };
    }
  }

  /** 检查是否有变化；返回 true 表示已重载 */
  refreshIfChanged(force = false) {
    this.lastCheckAt = new Date().toISOString();
    const fp = this.computeFingerprint();
    if (!force && fp === this.fingerprint) return false;
    this.load(false);
    // 只有内容真的变了才更新「最近变化时间」，强制重载不会污染它
    if (this.diff.added || this.diff.updated || this.diff.removed) {
      this.lastChangeAt = new Date().toISOString();
    }
    return true;
  }

  /** 监听资料库目录，文件一有变动就回调（回调内部去抖） */
  watch(onChange) {
    this.unwatch();
    const dirs = [];
    for (const root of this.roots) {
      const conv = path.join(root, 'memory-hub', 'conversations');
      dirs.push(conv);
      let sources = [];
      try { sources = fs.readdirSync(conv); } catch { continue; }
      for (const src of sources) {
        const d = path.join(conv, src);
        try { if (fs.statSync(d).isDirectory()) dirs.push(d); } catch { /* ignore */ }
      }
    }
    for (const d of dirs) {
      try {
        const w = fs.watch(d, { persistent: true }, () => onChange());
        w.on('error', () => { /* 目录被移除时忽略 */ });
        this.watchers.push(w);
      } catch { /* 监听失败则退化为纯轮询 */ }
    }
    this.watchMode = this.watchers.length ? 'watch+poll' : 'poll';
  }

  unwatch() {
    for (const w of this.watchers) { try { w.close(); } catch { /* ignore */ } }
    this.watchers = [];
    this.watchMode = 'none';
  }

  sources() {
    const agg = new Map();
    for (const it of this.items) {
      if (!agg.has(it.source)) agg.set(it.source, { source: it.source, label: it.label, count: 0, msgs: 0 });
      const s = agg.get(it.source);
      s.count++; s.msgs += it.msgs;
    }
    return [...agg.values()].sort((a, b) => b.count - a.count);
  }

  totalMsgs() {
    let n = 0;
    for (const it of this.items) n += it.msgs;
    return n;
  }

  /** 资料库位置（给用户看的可读路径） */
  libraryPath() {
    if (this.roots.length) return this.roots[0];
    const base = BASE_DIRS.find((b) => { try { return fs.statSync(b).isDirectory(); } catch { return false; } });
    return base || BASE_DIRS[0];
  }

  /** 统一的元信息快照 */
  snapshot() {
    return {
      sources: this.sources(),
      total: this.items.length,
      msgs: this.totalMsgs(),
      roots: this.roots,
      version: this.version,
      loadedAt: this.loadedAt,
      lastChangeAt: this.lastChangeAt,
      lastCheckAt: this.lastCheckAt,
      status: this.status,
      diff: this.diff,
      libraryPath: this.libraryPath(),
      watchMode: this.watchMode,
    };
  }

  detail(key) {
    const entry = this.byKey.get(key);
    if (!entry) return null;
    const { meta, records, root } = entry;
    const srcDir = String(key).split('::')[0] || meta.channelId;
    return {
      key,
      source: srcDir,
      label: SOURCE_LABELS[srcDir] || srcDir,
      title: meta.title || '(无标题)',
      createdAt: meta.createdAt || '',
      lastActiveAt: meta.lastActiveAt || '',
      sourcePath: meta.sourcePath || '',
      threadId: meta.threadId || '',
      root,
      messages: records.map((r) => ({
        id: r.id,
        seq: r.seq,
        role: r.role,
        ts: r.ts || '',
        text: r.text || '',
        sourceRef: r.sourceRef || '',
        attachments: attachmentRefs(r),
      })),
    };
  }

  /**
   * 会话列表
   * @param source  按来源过滤
   * @param q       关键词
   * @param full    为真时额外检索全部消息正文（全文检索）
   */
  list({ source, q, full } = {}) {
    let items = this.items;
    if (source) items = items.filter((i) => i.source === source);
    if (q) {
      const kw = q.toLowerCase();
      items = items.filter(
        (i) =>
          (i.title || '').toLowerCase().includes(kw) ||
          (i.preview || '').toLowerCase().includes(kw) ||
          (i.threadId || '').toLowerCase().includes(kw) ||
          (full &&
            (this.byKey.get(i.key).records || []).some((r) =>
              (r.text || '').toLowerCase().includes(kw)
            ))
      );
    }
    return items;
  }

  /** 在资料库内安全地解析附件绝对路径 */
  resolveAttachment(rel) {
    for (const root of this.roots) {
      const target = path.resolve(root, rel);
      const rootResolved = path.resolve(root);
      if (!target.startsWith(rootResolved + path.sep)) continue;
      try { if (fs.statSync(target).isFile()) return target; } catch { /* ignore */ }
    }
    return null;
  }
}

module.exports = { Store, SOURCE_LABELS, findLibraryRoots };
