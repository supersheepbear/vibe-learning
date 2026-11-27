// 附件上传、文档纯文本提取、图片识别与项目资料路径校验。
// 只依赖 Node 内置模块及系统工具（pdftotext / python3 标准库），零第三方包依赖。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_EXTRACTED_CHARS = 180000;
export const MAX_ZIP_MEMBER_BYTES = 30 * 1024 * 1024;
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const EXTRACT_EXTS = new Set(['.pdf', '.docx', '.xlsx']);
export const MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.xml', '.yaml', '.yml',
  '.toml', '.ini', '.cfg', '.conf', '.log', '.html', '.htm', '.css', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.py', '.sh', '.bash', '.zsh', '.sql', '.go', '.rs', '.java',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.rb', '.php', '.svg', '.tex', '.rst',
]);

const DOCX_PY = `
import sys, zipfile, xml.etree.ElementTree as ET
path, max_chars, max_bytes = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
def local(tag):
    return tag.rsplit('}', 1)[-1] if '}' in tag else tag
def para_text(p):
    out = []
    for el in p.iter():
        t = local(el.tag)
        if t == 't' and el.text:
            out.append(el.text)
        elif t == 'tab':
            out.append('\\t')
        elif t in ('br', 'cr'):
            out.append('\\n')
    return ''.join(out)
def walk_block(node, lines, total_len):
    for child in node:
        if total_len[0] >= max_chars:
            break
        t = local(child.tag)
        if t == 'p':
            s = para_text(child).strip()
            if s:
                lines.append(s)
                total_len[0] += len(s) + 1
        elif t == 'tbl':
            for tr in child:
                if local(tr.tag) != 'tr':
                    continue
                cells = []
                for tc in tr:
                    if local(tc.tag) != 'tc':
                        continue
                    ps = [para_text(p).strip() for p in tc.iter() if local(p.tag) == 'p']
                    cells.append(' '.join(x for x in ps if x))
                row_s = '\\t'.join(cells).strip()
                if row_s:
                    lines.append(row_s)
                    total_len[0] += len(row_s) + 1
                if total_len[0] >= max_chars:
                    break
        elif t in ('sdt', 'sdtContent', 'body'):
            walk_block(child, lines, total_len)
with zipfile.ZipFile(path, 'r') as zf:
    try:
        info = zf.getinfo('word/document.xml')
    except KeyError:
        sys.exit(0)
    if info.file_size > max_bytes:
        sys.stderr.write('zip member too large\\n')
        sys.exit(2)
    root = ET.fromstring(zf.read(info))
    lines = []
    body = next((c for c in root if local(c.tag) == 'body'), root)
    walk_block(body, lines, [0])
    sys.stdout.write('\\n'.join(lines)[:max_chars])
`;

const XLSX_PY = `
import re, sys, posixpath, zipfile, xml.etree.ElementTree as ET
path, max_chars, max_bytes = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
def local(tag):
    return tag.rsplit('}', 1)[-1] if '}' in tag else tag
def col_idx(ref):
    m = re.match(r'^([A-Za-z]+)', ref or '')
    if not m:
        return None
    n = 0
    for ch in m.group(1).upper():
        n = n * 26 + (ord(ch) - 64)
    return n - 1
def read_xml(zf, name, budget):
    info = zf.getinfo(name)
    if info.file_size > max_bytes or budget[0] + info.file_size > max_bytes * 2:
        raise ValueError('zip member too large')
    budget[0] += info.file_size
    return ET.fromstring(zf.read(info))
def sheet_list(zf, budget):
    names = set(zf.namelist())
    out = []
    if 'xl/workbook.xml' in names:
        wb = read_xml(zf, 'xl/workbook.xml', budget)
        rels = {}
        if 'xl/_rels/workbook.xml.rels' in names:
            rr = read_xml(zf, 'xl/_rels/workbook.xml.rels', budget)
            for rel in rr:
                if local(rel.tag) == 'Relationship':
                    rid = rel.attrib.get('Id', '')
                    tgt = rel.attrib.get('Target', '').lstrip('/')
                    if tgt and not tgt.startswith('xl/'):
                        tgt = posixpath.normpath(posixpath.join('xl', tgt))
                    rels[rid] = tgt
        for el in wb.iter():
            if local(el.tag) == 'sheet':
                sname = el.attrib.get('name') or 'Sheet'
                rid = next((v for k, v in el.attrib.items() if local(k) == 'id'), '')
                tgt = rels.get(rid, '')
                if tgt in names:
                    out.append((sname, tgt))
    if not out:
        def nat_key(s):
            return [int(p) if p.isdigit() else p for p in re.split(r'(\\d+)', s)]
        sheets = sorted([n for n in names if re.match(r'^xl/worksheets/sheet\\d+\\.xml$', n)], key=nat_key)
        out = [(posixpath.splitext(posixpath.basename(s))[0], s) for s in sheets]
    return out
with zipfile.ZipFile(path, 'r') as zf:
    budget = [0]
    shared = []
    if 'xl/sharedStrings.xml' in zf.namelist():
        ss_root = read_xml(zf, 'xl/sharedStrings.xml', budget)
        for si in ss_root:
            if local(si.tag) == 'si':
                shared.append(''.join(t.text or '' for t in si.iter() if local(t.tag) == 't'))
    sections = []
    total_len = 0
    for sname, spath in sheet_list(zf, budget):
        if total_len >= max_chars:
            break
        root = read_xml(zf, spath, budget)
        rows_out = ['=== ' + sname + ' ===']
        for row in root.iter():
            if local(row.tag) != 'row':
                continue
            vals = []
            for c in row:
                if local(c.tag) != 'c':
                    continue
                idx = col_idx(c.attrib.get('r'))
                if idx is not None and idx < 200:
                    while len(vals) < idx:
                        vals.append('')
                ct = c.attrib.get('t', '')
                val = ''
                if ct == 'inlineStr':
                    val = ''.join(t.text or '' for t in c.iter() if local(t.tag) == 't')
                else:
                    v_el = next((ch for ch in c if local(ch.tag) == 'v'), None)
                    raw = v_el.text if (v_el is not None and v_el.text is not None) else ''
                    if ct == 's' and raw.isdigit():
                        si_idx = int(raw)
                        val = shared[si_idx] if 0 <= si_idx < len(shared) else ''
                    elif ct == 'b':
                        val = 'TRUE' if raw == '1' else 'FALSE'
                    else:
                        val = raw
                val = val.replace('\\r', ' ').replace('\\n', ' ').replace('\\t', ' ')
                if idx is not None and idx < len(vals):
                    vals[idx] = val
                else:
                    vals.append(val)
            while vals and vals[-1] == '':
                vals.pop()
            if any(vals):
                line = '\\t'.join(vals)
                rows_out.append(line)
                total_len += len(line) + 1
                if total_len >= max_chars:
                    break
        if len(rows_out) > 1:
            sections.append('\\n'.join(rows_out))
    sys.stdout.write('\\n\\n'.join(sections)[:max_chars])
`;

function truncateUtf8(str, maxBytes) {
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

const MAX_NAME_BYTES = 140;

function splitExt(name) {
  if (/\.extracted\.txt$/i.test(name) && name.length > 14) {
    return { stem: name.slice(0, -14), ext: name.slice(-14) };
  }
  const ext = path.posix.extname(name);
  if (ext && ext.length < name.length && Buffer.byteLength(ext, 'utf8') <= 24) {
    return { stem: name.slice(0, name.length - ext.length), ext };
  }
  return { stem: name, ext: '' };
}

function fitNameWithSuffix(stem, suffix, ext) {
  const maxStemBytes = Math.max(16, MAX_NAME_BYTES - Buffer.byteLength(suffix + ext, 'utf8'));
  const cutStem = truncateUtf8(stem, maxStemBytes).replace(/[. ]+$/, '') || 'file';
  return `${cutStem}${suffix}${ext}`;
}

// 清洗上传文件名：只保留 basename，去控制字符和分隔符，拒绝空名或隐藏名，截断过长文件名时保留扩展名（含 .extracted.txt 复合后缀）
export function sanitizeUploadName(rawName) {
  const normalized = String(rawName ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\\/g, '/');
  let base = path.posix.basename(normalized).replace(/[\\/]/g, '').trim();
  if (!base || base.startsWith('.')) return `file-${Date.now()}`;
  if (Buffer.byteLength(base, 'utf8') > MAX_NAME_BYTES) {
    const { stem, ext } = splitExt(base);
    base = fitNameWithSuffix(stem, '', ext);
  }
  return base;
}

function existsEntry(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// 在 files/ 目录下挑一个不重名的路径（重名追加 -2、-3），并保证严格留在 filesDir 内
export function uniqueFilePath(filesDir, safeName) {
  const base = path.resolve(filesDir);
  const clean = sanitizeUploadName(safeName);
  const { stem, ext } = splitExt(clean);
  for (let n = 1; n < 10000; n++) {
    const candName = n === 1 ? clean : fitNameWithSuffix(stem, `-${n}`, ext);
    const abs = path.resolve(base, candName);
    if (!abs.startsWith(base + path.sep)) throw new Error('path_escape');
    if (!existsEntry(abs)) return abs;
  }
  return path.resolve(base, fitNameWithSuffix(stem, `-${Date.now()}`, ext));
}

function detectFileKind(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (EXTRACT_EXTS.has(ext)) return 'document';
  if (TEXT_EXTS.has(ext)) return 'text';
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0) return 'binary';
      }
      return 'text';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'binary';
  }
}

// 把 PDF / DOCX / XLSX 抽出同目录 .extracted.txt 文本副本；子进程异常只记警告，返回 null
export async function extractTextSidecar(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  if (!EXTRACT_EXTS.has(ext)) return null;
  let text = '';
  try {
    if (ext === '.pdf') {
      const { stdout } = await execFileAsync('pdftotext', ['-layout', absPath, '-'], {
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      });
      text = String(stdout ?? '');
    } else if (ext === '.docx' || ext === '.xlsx') {
      const script = ext === '.docx' ? DOCX_PY : XLSX_PY;
      const { stdout } = await execFileAsync('python3', ['-c', script, absPath, String(MAX_EXTRACTED_CHARS), String(MAX_ZIP_MEMBER_BYTES)], {
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      });
      text = String(stdout ?? '');
    }
  } catch (e) {
    console.warn(new Date().toISOString(), '文档文本提取跳过', path.basename(absPath), e?.code || e?.message || e);
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  const bounded = trimmed.length > MAX_EXTRACTED_CHARS ? trimmed.slice(0, MAX_EXTRACTED_CHARS) : trimmed;
  const dir = path.dirname(absPath);
  const base = path.basename(absPath, path.extname(absPath));
  const sidecarPath = uniqueFilePath(dir, `${base}.extracted.txt`);
  fs.writeFileSync(sidecarPath, bounded + '\n', 'utf8');
  return sidecarPath;
}

// 流式把 HTTP 上传请求直接落盘到 <projectDir>/files/，不把整文件拼入 V8 内存
export async function saveUploadStream(req, projectDir, rawName, maxBytes = MAX_UPLOAD_BYTES) {
  const declaredLen = Number(req?.headers?.['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { ok: false, status: 413, error: 'too_large' };
  }
  const filesDir = path.join(path.resolve(projectDir), 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  const safeName = sanitizeUploadName(rawName);
  const tmpName = `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = path.join(filesDir, tmpName);

  let tmpDeleted = false;
  const cleanupTmp = () => {
    if (tmpDeleted) return;
    tmpDeleted = true;
    try { fs.unlinkSync(tmpPath); } catch { /* 已清理 */ }
  };

  const streamRes = await new Promise((resolve) => {
    const ws = fs.createWriteStream(tmpPath, { flags: 'wx' });
    let size = 0;
    let settled = false;
    let draining = false;
    let wsClosed = false;
    let wsFinished = false;
    let reqEnded = false;
    let failed = false;
    let failureRes = null;

    const detachReq = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onReqErr);
      req.removeListener('aborted', onAbort);
      req.removeListener('close', onReqClose);
    };

    const finalize = (res) => {
      if (settled) return;
      settled = true;
      detachReq();
      ws.removeListener('error', onWsErr);
      ws.removeListener('open', onWsOpen);
      ws.removeListener('close', onWsClose);
      ws.removeListener('finish', onWsFinish);
      resolve(res);
    };

    const fail = (status, error) => {
      if (failed || settled) return;
      failed = true;
      failureRes = { ok: false, status, error };
      detachReq();
      try { req.pause(); } catch { /* ignore */ }
      if (wsClosed) {
        cleanupTmp();
        finalize(failureRes);
      } else {
        ws.destroy();
      }
    };

    const onWsOpen = () => {
      if (failed && !ws.destroyed) ws.destroy();
    };

    const onWsClose = () => {
      wsClosed = true;
      if (failed) {
        cleanupTmp();
        finalize(failureRes);
      } else if (wsFinished) {
        finalize({ ok: true, size });
      } else if (!settled) {
        cleanupTmp();
        finalize({ ok: false, status: 400, error: 'upload_error' });
      }
    };

    const onData = (chunk) => {
      if (failed || settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(413, 'too_large');
        return;
      }
      if (!ws.write(chunk) && !draining) {
        draining = true;
        req.pause();
        ws.once('drain', () => {
          draining = false;
          if (!failed && !settled) req.resume();
        });
      }
    };

    const onEnd = () => {
      reqEnded = true;
      if (failed || settled) return;
      if (size === 0) {
        fail(400, 'empty');
        return;
      }
      ws.end();
    };

    const onWsFinish = () => {
      wsFinished = true;
      if (!failed && wsClosed) finalize({ ok: true, size });
    };

    const onAbort = () => fail(400, 'aborted');
    const onReqClose = () => { if (!reqEnded && !failed && !settled) fail(400, 'aborted'); };
    const onReqErr = () => fail(400, 'upload_error');
    const onWsErr = () => fail(500, 'write_failed');

    ws.once('open', onWsOpen);
    ws.once('close', onWsClose);
    ws.once('error', onWsErr);
    ws.once('finish', onWsFinish);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAbort);
    req.on('close', onReqClose);
    req.on('error', onReqErr);
  });

  if (!streamRes.ok) return streamRes;

  let targetPath;
  try {
    targetPath = uniqueFilePath(filesDir, safeName);
    fs.renameSync(tmpPath, targetPath);
  } catch {
    cleanupTmp();
    return { ok: false, status: 500, error: 'write_failed' };
  }

  const name = path.basename(targetPath);
  const ext = path.extname(targetPath).toLowerCase();
  const kind = detectFileKind(targetPath);
  const sidecarAbs = EXTRACT_EXTS.has(ext) ? await extractTextSidecar(targetPath) : null;
  const extractedPath = sidecarAbs ? 'files/' + path.basename(sidecarAbs) : null;

  return {
    ok: true,
    name,
    path: 'files/' + name,
    size: streamRes.size,
    kind,
    extractedPath,
  };
}

// 校验前端传来的 attachments（最多 8 项）：每项必须以 files/ 开头、解析后留在 <projectDir>/files/ 内且为普通文件
export function resolveProjectAttachments(projectDir, rawPaths) {
  if (rawPaths == null) return { ok: true, valid: [], images: [], rejected: [] };
  if (!Array.isArray(rawPaths) || rawPaths.length > 8) {
    return { ok: false, valid: [], images: [], rejected: ['invalid_attachments'] };
  }
  const projAbs = path.resolve(projectDir);
  const filesDir = path.join(projAbs, 'files');
  let filesReal = filesDir;
  try {
    if (fs.existsSync(filesDir)) filesReal = fs.realpathSync(filesDir);
  } catch {
    filesReal = filesDir;
  }

  const valid = [];
  const images = [];
  const rejected = [];
  const seen = new Set();

  for (const item of rawPaths) {
    if (typeof item !== 'string' || !item || item.includes('\0') || !item.startsWith('files/')) {
      rejected.push(String(item ?? ''));
      continue;
    }
    const abs = path.resolve(projAbs, item);
    if (!abs.startsWith(filesDir + path.sep)) {
      rejected.push(item);
      continue;
    }
    const rel = path.relative(filesDir, abs);
    if (!rel || rel.split(path.sep).some((seg) => !seg || seg.startsWith('.'))) {
      rejected.push(item);
      continue;
    }
    if (!fs.existsSync(abs)) continue;
    let real;
    try {
      real = fs.realpathSync(abs);
      if (!real.startsWith(filesReal + path.sep)) {
        rejected.push(item);
        continue;
      }
      if (!fs.statSync(real).isFile()) {
        rejected.push(item);
        continue;
      }
    } catch {
      rejected.push(item);
      continue;
    }
    const normRel = 'files/' + rel.split(path.sep).join('/');
    if (seen.has(normRel)) continue;
    seen.add(normRel);
    valid.push(normRel);
    if (IMAGE_EXTS.has(path.extname(real).toLowerCase())) {
      images.push(real);
    }
  }

  return { ok: rejected.length === 0, valid, images, rejected };
}

// 校验 PUT /<slug>/api/sources 的数组（最多 8 项）
export function validateSourcesList(rawSources) {
  if (!Array.isArray(rawSources)) {
    return { ok: false, error: 'invalid_sources', message: '资料列表必须是数组' };
  }
  if (rawSources.length > 8) {
    return { ok: false, error: 'too_many_sources', message: '最多只能添加 8 个资料来源' };
  }
  const sources = [];
  for (const item of rawSources) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'invalid_source', message: '每条资料来源必须是对象' };
    }
    const out = {};
    if (item.path != null && String(item.path).trim() !== '') {
      if (typeof item.path !== 'string' || /[\0\r\n]/.test(item.path) || item.path.length > 500) {
        return { ok: false, error: 'invalid_path', message: '路径格式不合法' };
      }
      const expanded = item.path.trim().replace(/^~(?=\/|$)/, os.homedir());
      if (!path.isAbsolute(expanded)) {
        return { ok: false, error: 'invalid_path', message: `路径必须是绝对路径：${item.path.trim()}` };
      }
      if (!fs.existsSync(expanded)) {
        return { ok: false, error: 'missing_path', message: `本机找不到这个路径：${expanded}` };
      }
      out.path = expanded;
    }
    if (item.url != null && String(item.url).trim() !== '') {
      if (typeof item.url !== 'string' || /[\0\r\n]/.test(item.url) || item.url.length > 500) {
        return { ok: false, error: 'invalid_url', message: '网址格式不合法' };
      }
      let parsed;
      try { parsed = new URL(item.url.trim()); } catch { parsed = null; }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        return { ok: false, error: 'invalid_url', message: `网址必须以 http:// 或 https:// 开头：${item.url.trim()}` };
      }
      out.url = item.url.trim();
    }
    if (!out.path && !out.url) {
      return { ok: false, error: 'empty_source', message: '每条资料来源至少要填写 path 或 url' };
    }
    if (item.note != null) {
      if (typeof item.note !== 'string') {
        return { ok: false, error: 'invalid_note', message: '备注必须是文字' };
      }
      const note = item.note.trim();
      if (note.length > 300) {
        return { ok: false, error: 'note_too_long', message: '每条备注最多 300 字' };
      }
      out.note = note;
    } else {
      out.note = '';
    }
    sources.push(out);
  }
  return { ok: true, sources };
}
