import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import {
  MAX_UPLOAD_BYTES,
  sanitizeUploadName,
  uniqueFilePath,
  saveUploadStream,
  extractTextSidecar,
  resolveProjectAttachments,
  validateSourcesList,
} from '../files.mjs';
import { buildInvocation, createStreamParser } from '../backends.mjs';

function makeMinimalPdf(text) {
  const safe = String(text).replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 14 Tf 72 720 Td (${safe}) Tj ET`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += o;
  }
  const xrefAt = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function makeDocx(destPath) {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>第一段标题</w:t></w:r></w:p>
    <w:p><w:r><w:t>第二段</w:t></w:r><w:r><w:tab/><w:t>带制表符</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>内存</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>96MB</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;
  execFileSync('python3', [
    '-c',
    `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('word/document.xml', sys.argv[2])`,
    destPath,
    docXml,
  ]);
}

function makeXlsx(destPath) {
  const wb = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Overview" sheetId="1" r:id="rId1"/>
    <sheet name="Details" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`;
  const ss = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
  <si><t>指标</t></si>
  <si><r><t>耗时</t></r><r><t>(ms)</t></r></si>
</sst>`;
  const s1 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>说明</t></is></c></row>
    <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42</v></c><c r="C2" t="b"><v>1</v></c></row>
  </sheetData>
</worksheet>`;
  const s2 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>第二页</t></is></c></row>
  </sheetData>
</worksheet>`;
  execFileSync('python3', [
    '-c',
    `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('xl/workbook.xml', sys.argv[2])
    z.writestr('xl/_rels/workbook.xml.rels', sys.argv[3])
    z.writestr('xl/sharedStrings.xml', sys.argv[4])
    z.writestr('xl/worksheets/sheet1.xml', sys.argv[5])
    z.writestr('xl/worksheets/sheet2.xml', sys.argv[6])`,
    destPath,
    wb,
    rels,
    ss,
    s1,
    s2,
  ]);
}

function makeZipBombDocx(destPath) {
  execFileSync('python3', [
    '-c',
    `import sys, zipfile
big = b' ' * (31 * 1024 * 1024)
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED) as z:
    z.writestr('word/document.xml', big)`,
    destPath,
  ]);
}

test('sanitizeUploadName：防路径穿越、去控制字符、拒绝空名和隐藏名、保留扩展名截断', () => {
  assert.equal(sanitizeUploadName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeUploadName('C:\\Users\\me\\docs\\报告.pdf'), '报告.pdf');
  assert.equal(sanitizeUploadName('a\x00b\nc/sub/ok\t.txt'), 'ok.txt');
  for (const bad of ['', '   ', '.', '..', '.env', '../../.hidden', '///']) {
    const res = sanitizeUploadName(bad);
    assert.match(res, /^file-\d+$/);
    assert.ok(!res.startsWith('.'));
  }
  const longCn = '非常长的中文文件名'.repeat(20) + '.markdown';
  const cut = sanitizeUploadName(longCn);
  assert.ok(cut.endsWith('.markdown'));
  assert.ok(Buffer.byteLength(cut, 'utf8') <= 140);

  const longExtracted = '非常长的中文文档名'.repeat(10) + '.extracted.txt';
  const cutExtracted = sanitizeUploadName(longExtracted);
  assert.ok(cutExtracted.endsWith('.extracted.txt'));
  assert.ok(Buffer.byteLength(cutExtracted, 'utf8') <= 140);
});

test('uniqueFilePath：重名追加 -2/-3 且严格留在 files/ 目录内', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-uniq-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filesDir = path.join(tmp, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const p1 = uniqueFilePath(filesDir, 'note.md');
  assert.equal(path.basename(p1), 'note.md');
  assert.ok(p1.startsWith(filesDir + path.sep));
  fs.writeFileSync(p1, '1');

  const p2 = uniqueFilePath(filesDir, 'note.md');
  assert.equal(path.basename(p2), 'note-2.md');
  fs.writeFileSync(p2, '2');

  const p3 = uniqueFilePath(filesDir, 'note.md');
  assert.equal(path.basename(p3), 'note-3.md');

  const escPath = uniqueFilePath(filesDir, '../../evil.txt');
  assert.ok(escPath.startsWith(filesDir + path.sep));
  assert.equal(path.basename(escPath), 'evil.txt');
});

test('extractTextSidecar：真实 DOCX/XLSX/PDF 提取、zip bomb 拦截与损坏文件容错', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-extract-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // DOCX
  const docxPath = path.join(tmp, 'sample.docx');
  makeDocx(docxPath);
  const docxTxt = await extractTextSidecar(docxPath);
  assert.ok(docxTxt && fs.existsSync(docxTxt));
  assert.equal(path.basename(docxTxt), 'sample.extracted.txt');
  const docxContent = fs.readFileSync(docxTxt, 'utf8');
  assert.match(docxContent, /第一段标题/);
  assert.match(docxContent, /第二段\t带制表符/);
  assert.match(docxContent, /项目\t数值/);
  assert.match(docxContent, /内存\t96MB/);

  // XLSX
  const xlsxPath = path.join(tmp, 'metrics.xlsx');
  makeXlsx(xlsxPath);
  const xlsxTxt = await extractTextSidecar(xlsxPath);
  assert.ok(xlsxTxt && fs.existsSync(xlsxTxt));
  const xlsxContent = fs.readFileSync(xlsxTxt, 'utf8');
  assert.match(xlsxContent, /=== Overview ===/);
  assert.match(xlsxContent, /指标\t\t说明/);
  assert.match(xlsxContent, /耗时\(ms\)\t42\tTRUE/);
  assert.match(xlsxContent, /=== Details ===/);
  assert.match(xlsxContent, /第二页/);

  // Zip bomb (> 30MB uncompressed)
  const bombPath = path.join(tmp, 'bomb.docx');
  makeZipBombDocx(bombPath);
  const bombRes = await extractTextSidecar(bombPath);
  assert.equal(bombRes, null);

  // PDF (real PDF + corrupt PDF tolerance)
  const pdfPath = path.join(tmp, 'hello.pdf');
  fs.writeFileSync(pdfPath, makeMinimalPdf('Hello Vibe Learning PDF'));
  const pdfTxt = await extractTextSidecar(pdfPath);
  if (fs.existsSync('/usr/bin/pdftotext')) {
    assert.ok(pdfTxt && fs.existsSync(pdfTxt));
    assert.match(fs.readFileSync(pdfTxt, 'utf8'), /Hello Vibe Learning PDF/);
  }
  const badPdf = path.join(tmp, 'broken.pdf');
  fs.writeFileSync(badPdf, 'not a pdf at all');
  assert.equal(await extractTextSidecar(badPdf), null);

  // 接近 140 字节的中文长文件名 DOCX/PDF 提取，文本副本保留完整 .extracted.txt 且不超字节上限
  const longStem = '测试长中文文档'.repeat(7); // 42 chars * 3 = 126 bytes
  const longDocxPath = path.join(tmp, `${longStem}.docx`);
  makeDocx(longDocxPath);
  const longDocxSidecar = await extractTextSidecar(longDocxPath);
  assert.ok(longDocxSidecar && fs.existsSync(longDocxSidecar));
  assert.ok(path.basename(longDocxSidecar).endsWith('.extracted.txt'));
  assert.ok(Buffer.byteLength(path.basename(longDocxSidecar), 'utf8') <= 140);

  if (fs.existsSync('/usr/bin/pdftotext')) {
    const longPdfPath = path.join(tmp, `${longStem}.pdf`);
    fs.writeFileSync(longPdfPath, makeMinimalPdf('Long Chinese PDF'));
    const longPdfSidecar = await extractTextSidecar(longPdfPath);
    assert.ok(longPdfSidecar && fs.existsSync(longPdfSidecar));
    assert.ok(path.basename(longPdfSidecar).endsWith('.extracted.txt'));
    assert.ok(Buffer.byteLength(path.basename(longPdfSidecar), 'utf8') <= 140);
  }
});

test('saveUploadStream：早期 aborted / 首包超限 / 干净 destroy() 均不留 .tmp-* 且不挂起', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-stream-early-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filesDir = path.join(tmp, 'files');

  // ① 刚启动立刻触发 aborted
  const abortReq = new Readable({ read() {} });
  const pAbort = saveUploadStream(abortReq, tmp, 'abort.txt', 1024);
  abortReq.emit('aborted');
  const rAbort = await pAbort;
  assert.equal(rAbort.ok, false);
  assert.equal(rAbort.status, 400);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(filesDir), []);

  // ② 首包即超限
  const firstBigReq = new Readable({ read() {} });
  const pFirstBig = saveUploadStream(firstBigReq, tmp, 'first-big.txt', 500);
  firstBigReq.push(Buffer.alloc(1024, 65));
  const rFirstBig = await pFirstBig;
  assert.equal(rFirstBig.ok, false);
  assert.equal(rFirstBig.status, 413);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(filesDir), []);

  // ③ 干净 req.destroy()（仅发 close，不发 aborted/end）
  const destroyReq = new Readable({ read() {} });
  const pDestroy = saveUploadStream(destroyReq, tmp, 'destroy.txt', 1024);
  destroyReq.push(Buffer.from('partial'));
  destroyReq.destroy();
  const rDestroy = await pDestroy;
  assert.equal(rDestroy.ok, false);
  assert.equal(rDestroy.status, 400);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(filesDir), []);
});

test('saveUploadStream：流式写盘、空文件 400、超限 413 且无残留临时文件', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-stream-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const emptyReq = Readable.from([]);
  const emptyRes = await saveUploadStream(emptyReq, tmp, 'empty.txt', 1024);
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.status, 400);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'files')), []);

  const bigReq = Readable.from([Buffer.alloc(600, 65), Buffer.alloc(600, 66)]);
  const bigRes = await saveUploadStream(bigReq, tmp, 'big.txt', 1000);
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.status, 413);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'files')), []);

  const okReq = Readable.from([Buffer.from('# 笔记\n内容', 'utf8')]);
  const okRes = await saveUploadStream(okReq, tmp, '../note.md', MAX_UPLOAD_BYTES);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.name, 'note.md');
  assert.equal(okRes.path, 'files/note.md');
  assert.equal(okRes.kind, 'text');
  assert.equal(okRes.extractedPath, null);
  assert.equal(fs.readFileSync(path.join(tmp, 'files', 'note.md'), 'utf8'), '# 笔记\n内容');
});

test('resolveProjectAttachments：正常筛选图片与越界/符号链接拒绝', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-att-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filesDir = path.join(tmp, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.writeFileSync(path.join(filesDir, 'pic.png'), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(filesDir, 'doc.txt'), 'hi');
  fs.writeFileSync(path.join(tmp, 'topic.json'), '{}');
  fs.symlinkSync(path.join(tmp, 'topic.json'), path.join(filesDir, 'escape.txt'));

  const good = resolveProjectAttachments(tmp, ['files/pic.png', 'files/doc.txt', 'files/deleted.png']);
  assert.equal(good.ok, true);
  assert.deepEqual(good.valid, ['files/pic.png', 'files/doc.txt']);
  assert.equal(good.images.length, 1);
  assert.equal(path.basename(good.images[0]), 'pic.png');

  const trav = resolveProjectAttachments(tmp, ['files/../topic.json']);
  assert.equal(trav.ok, false);
  assert.equal(trav.rejected.length, 1);

  const sym = resolveProjectAttachments(tmp, ['files/escape.txt']);
  assert.equal(sym.ok, false);
  assert.equal(sym.rejected.length, 1);

  const nonArr = resolveProjectAttachments(tmp, 'files/pic.png');
  assert.equal(nonArr.ok, false);
});

test('validateSourcesList：合法路径/网址与非法入参拦截', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-src-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ok = validateSourcesList([
    { path: tmp, note: '项目源码' },
    { url: 'https://example.com/docs', note: '文档' },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.sources.length, 2);

  assert.equal(validateSourcesList('bad').ok, false);
  assert.equal(validateSourcesList(Array(9).fill({ url: 'https://a.com' })).ok, false);
  assert.equal(validateSourcesList([{ path: 'relative/dir' }]).ok, false);
  assert.equal(validateSourcesList([{ path: path.join(tmp, 'nonexistent') }]).ok, false);
  assert.equal(validateSourcesList([{ url: 'ftp://example.com/file' }]).ok, false);
  assert.equal(validateSourcesList([{ url: 'https://a.com', note: '字'.repeat(301) }]).ok, false);
});

test('backends.mjs：codex 拼装 -i 图片参数且流式结束返回 backend 与 model', () => {
  const inv = buildInvocation({
    settings: { backend: 'codex', backends: { codex: { model: 'gpt-6.1-sol', effort: 'high', sandbox: 'read-only' } } },
    prompt: '看图说话',
    cwd: '/tmp/proj',
    images: ['/tmp/proj/files/a.png', '/tmp/proj/files/b.webp'],
  });
  const dashIdx = inv.args.indexOf('-');
  assert.ok(dashIdx > 0);
  const iIdx = inv.args.indexOf('-i');
  assert.ok(iIdx > 0 && iIdx < dashIdx);
  assert.deepEqual(inv.args.slice(iIdx, dashIdx), ['-i', '/tmp/proj/files/a.png', '-i', '/tmp/proj/files/b.webp']);

  const clParser = createStreamParser('claude');
  const clDone = clParser.feed(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }), 'opus');
  assert.deepEqual(clDone, { text: 'ok', model: 'opus', backend: 'claude' });
});

function rawReq({ port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('serve.mjs HTTP：上传/提取/图片预览/软删/sources/延迟开题/越界附件拒绝与 codex -i', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-http-files-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fake-codex-'));
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-src-dir-'));
  const slug = 'attach-demo';
  fs.mkdirSync(path.join(home, slug, 'files'), { recursive: true });
  fs.writeFileSync(
    path.join(home, slug, 'topic.json'),
    JSON.stringify({ schema: 2, slug, title: '附件测试', learner: '测试', sources: [], createdAt: '2026-11-27T00:00:00.000Z' }),
  );
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ backend: 'codex' }));

  const argsLog = path.join(binDir, 'codex-args.json');
  const fakeCodex = path.join(binDir, 'codex');
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '{"t":"text","md":"收到图了"}' } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`,
    { mode: 0o755 },
  );

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const child = spawn(process.execPath, ['serve.mjs', 'run'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH || ''}`,
      VIBE_LEARNING_HOME: home,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_HOST: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((r) => {
      const to = setTimeout(() => { child.kill('SIGKILL'); r(); }, 2000);
      child.once('exit', () => { clearTimeout(to); r(); });
    });
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 60; i++) {
    try {
      const r = await rawReq({ port, reqPath: '/__vl', headers: { Host: `127.0.0.1:${port}` } });
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  const originHeaders = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` };

  // 1. 坏 Origin 拒绝上传
  const badOrig = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/upload?name=a.txt`,
    headers: { Host: `127.0.0.1:${port}`, Origin: 'http://evil.com', 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('x'),
  });
  assert.equal(badOrig.status, 403);

  // 2. 二进制流上传 DOCX 并自动抽出文本副本
  const tmpDocx = path.join(srcDir, 'brief.docx');
  makeDocx(tmpDocx);
  const upDocx = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/upload?name=${encodeURIComponent('../../brief.docx')}`,
    headers: { ...originHeaders, 'Content-Type': 'application/octet-stream' },
    body: fs.readFileSync(tmpDocx),
  });
  assert.equal(upDocx.status, 200);
  const docxJson = JSON.parse(upDocx.text);
  assert.equal(docxJson.ok, true);
  assert.equal(docxJson.name, 'brief.docx');
  assert.equal(docxJson.extractedPath, 'files/brief.extracted.txt');

  // 3. 上传图片与 file-raw 预览（非图片拒绝）
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const upPng = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/upload?name=shot.png`,
    headers: { ...originHeaders, 'Content-Type': 'application/octet-stream' },
    body: pngBytes,
  });
  assert.equal(upPng.status, 200);
  const rawImg = await rawReq({ port, reqPath: `/${slug}/api/file-raw?name=shot.png`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(rawImg.status, 200);
  assert.equal(rawImg.headers['content-type'], 'image/png');
  assert.equal(rawImg.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(rawImg.buf, pngBytes);

  const rawTxt = await rawReq({ port, reqPath: `/${slug}/api/file-raw?name=brief.extracted.txt`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(rawTxt.status, 400);

  // 4. 超过 15MB 返回 413
  const tooBig = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/upload?name=huge.bin`,
    headers: { ...originHeaders, 'Content-Type': 'application/octet-stream' },
    body: Buffer.alloc(15 * 1024 * 1024 + 1024, 1),
  });
  assert.equal(tooBig.status, 413);

  // 5. PUT / GET sources
  const badSrc = await rawReq({
    port, method: 'PUT', reqPath: `/${slug}/api/sources`,
    headers: { ...originHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sources: [{ path: path.join(srcDir, 'nope') }] }),
  });
  assert.equal(badSrc.status, 400);

  const okSrc = await rawReq({
    port, method: 'PUT', reqPath: `/${slug}/api/sources`,
    headers: { ...originHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sources: [{ path: srcDir, note: '参考目录' }] }),
  });
  assert.equal(okSrc.status, 200);
  const getSrc = await rawReq({ port, reqPath: `/${slug}/api/sources`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(getSrc.status, 200);
  assert.equal(JSON.parse(getSrc.text).sources[0].path, srcDir);

  // 6. POST /ask 越界附件拒绝 400；合法图片附件触发 codex -i 并回传 backend/model
  const badAsk = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/ask`,
    headers: { ...originHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ turns: [{ role: 'user', content: 'hi' }], attachments: ['files/../../etc/passwd'] }),
  });
  assert.equal(badAsk.status, 400);

  const okAsk = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/ask`,
    headers: { ...originHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ turns: [{ role: 'user', content: '看图' }], attachments: ['files/shot.png'] }),
  });
  assert.equal(okAsk.status, 200);
  const lines = okAsk.text.trim().split('\n').map((l) => JSON.parse(l));
  const doneFrame = lines[lines.length - 1];
  assert.equal(doneFrame.done, true);
  assert.equal(doneFrame.backend, 'codex');
  assert.ok(doneFrame.model);
  const passedArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
  const iPos = passedArgs.indexOf('-i');
  assert.ok(iPos > 0);
  assert.equal(passedArgs[iPos + 1], fs.realpathSync(path.join(home, slug, 'files', 'shot.png')));

  // 7. 软删文件到 _deleted/<slug>-文件/
  const delRes = await rawReq({
    port, method: 'DELETE', reqPath: `/${slug}/api/file?name=shot.png`,
    headers: originHeaders,
  });
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(path.join(home, slug, 'files', 'shot.png')), false);
  const trash = fs.readdirSync(path.join(home, '_deleted', `${slug}-文件`));
  assert.ok(trash.some((n) => n.endsWith('-shot.png')));

  // 8. deferPrepare: true + POST /<slug>/api/prepare
  const newDef = await rawReq({
    port, method: 'POST', reqPath: '/api/new',
    headers: { ...originHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: '延迟开题测试', deferPrepare: true }),
  });
  assert.equal(newDef.status, 200);
  const newSlug = JSON.parse(newDef.text).slug;
  assert.ok(newSlug);
  const prep = await rawReq({
    port, method: 'POST', reqPath: `/${newSlug}/api/prepare`,
    headers: { ...originHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: '延迟开题测试', attachments: [] }),
  });
  assert.equal(prep.status, 200);
});
