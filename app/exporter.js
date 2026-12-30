/**
 * 导出器：Markdown / JSON / CSV / ZIP
 * 与 Python 版输出一致，附带图片附件。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function sanitize(name, limit = 80) {
  let s = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[ .]+|[ .]+$/g, '');
  if (!s) s = 'untitled';
  return s.slice(0, limit);
}

function buildMarkdown(d) {
  const L = [];
  L.push('# ' + (d.title || '(无标题)'), '');
  L.push(`- **来源**: ${d.label} (\`${d.source}\`)`);
  if (d.createdAt) L.push(`- **创建时间**: ${d.createdAt}`);
  if (d.lastActiveAt) L.push(`- **最后活动**: ${d.lastActiveAt}`);
  if (d.sourcePath) L.push(`- **原始位置**: \`${d.sourcePath}\``);
  L.push(`- **会话 ID**: \`${d.threadId}\``);
  L.push(`- **消息数**: ${d.messages.length}`, '', '---', '');
  const rl = { user: '👤 用户', assistant: '🤖 助手' };
  for (const m of d.messages) {
    L.push(`## ${rl[m.role] || m.role} · ${m.ts}`, '');
    L.push(m.text || '_(空消息)_', '');
    for (const a of m.attachments || []) L.push(`- \`${a.name}\` (${a.kind}) — \`${a.rel}\``);
    if ((m.attachments || []).length) L.push('');
  }
  return L.join('\n');
}

function csvEscape(v) {
  return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}

function buildCsv(details) {
  const rows = [['来源', '标题', '会话ID', '角色', '时间', '消息内容'].map(csvEscape).join(',')];
  for (const d of details)
    for (const m of d.messages)
      rows.push([d.label, d.title, d.threadId, m.role, m.ts, m.text].map(csvEscape).join(','));
  return '﻿' + rows.join('\r\n');
}

function buildIndexCsv(details) {
  const rows = [['来源', '标题', '会话ID', '创建时间', '最后活动', '消息数', '原始位置'].map(csvEscape).join(',')];
  for (const d of details)
    rows.push([d.label, d.title, d.threadId, d.createdAt, d.lastActiveAt, d.messages.length, d.sourcePath].map(csvEscape).join(','));
  return '﻿' + rows.join('\r\n');
}

/* ---------- 最小 ZIP 写入（deflate） ---------- */
function crc32(buf) {
  let c, table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function zip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf-8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf-8');
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const data = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 名称
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    chunks.push(local, nameBuf, data);
    central.push({ nameBuf, crc, csize: data.length, size: raw.length, offset, method });
    offset += local.length + nameBuf.length + data.length;
  }
  const cdStart = offset;
  for (const c of central) {
    const hdr = Buffer.alloc(46);
    hdr.writeUInt32LE(0x02014b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(20, 6);
    hdr.writeUInt16LE(0x0800, 8);
    hdr.writeUInt16LE(c.method, 10);
    hdr.writeUInt32LE(c.crc, 16);
    hdr.writeUInt32LE(c.csize, 20);
    hdr.writeUInt32LE(c.size, 24);
    hdr.writeUInt16LE(c.nameBuf.length, 28);
    hdr.writeUInt32LE(c.offset, 42);
    chunks.push(hdr, c.nameBuf);
    offset += hdr.length + c.nameBuf.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - cdStart, 12);
  end.writeUInt32LE(cdStart, 16);
  return Buffer.concat(chunks);
}

function buildZip(details, store, withAtt) {
  const files = [];
  const used = new Set();
  for (const d of details) {
    const base = sanitize(`${d.label}_${d.title || d.threadId}`);
    let name = base, n = 1;
    while (used.has(name.toLowerCase())) { n++; name = `${base}_${n}`; }
    used.add(name.toLowerCase());
    files.push({ name: `markdown/${name}.md`, data: Buffer.from(buildMarkdown(d), 'utf-8') });
    files.push({ name: `json/${name}.json`, data: Buffer.from(JSON.stringify(d, null, 2), 'utf-8') });
  }
  files.push({ name: '全部会话索引.csv', data: Buffer.from(buildIndexCsv(details), 'utf-8') });

  // withAtt === false 时不附带图片附件（对应界面上的「图片」勾选框）
  if (withAtt === false) return zip(files);

  for (const d of details) {
    for (const m of d.messages) {
      for (const a of m.attachments || []) {
        if (a.kind !== 'image') continue;
        const abs = store.resolveAttachment(a.rel);
        if (!abs) continue;
        try {
          files.push({ name: `attachments/${path.basename(a.rel)}`, data: fs.readFileSync(abs) });
        } catch { /* 跳过读不到的文件 */ }
      }
    }
  }
  return zip(files);
}

module.exports = { sanitize, buildMarkdown, buildCsv, buildIndexCsv, buildZip, zip };
