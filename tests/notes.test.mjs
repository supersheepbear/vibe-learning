import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  STYLES,
  isValidStyle,
  normalizeStyle,
  styleLabel,
  validateStyleNote,
  normalizeStyleNote,
  styleInstruction,
  sanitizeSvgForExport,
  prefixSvgIds,
  applyMarksToText,
  renderMarkdownNote,
  renderHtmlNote,
  buildAiNotePrompt,
  extractMarkdownFromAi,
  buildFrontmatter,
  resolveNotesDir,
  allocateNoteStem,
  saveNoteAssets,
  saveNoteToDisk,
  listProjectNotes,
  noteBelongsToProject,
  safeNoteFile,
  isValidNoteFilename,
} from '../notes.mjs';
import { VALID_THEMES, normalizeSettings, validateSettingsPatch, mergeSettingsPatch } from '../backends.mjs';
import { buildIntakePrompt, buildQuizPrompt } from '../intake.mjs';

test('STYLES 校验、styleNote 限制与提示词组装', () => {
  assert.deepEqual(Object.keys(STYLES), ['direct', '3b1b', 'feynman', 'socratic', 'textbook', 'engineering']);
  assert.equal(isValidStyle('3b1b'), true);
  assert.equal(isValidStyle('toString'), false);
  assert.equal(isValidStyle('unknown'), false);
  assert.equal(isValidStyle(123), false);
  assert.equal(normalizeStyle('bad'), 'direct');
  assert.equal(normalizeStyle('feynman'), 'feynman');
  assert.equal(styleLabel('direct'), '直白讲解');
  assert.equal(styleLabel('engineering'), '工程实战');

  assert.deepEqual(validateStyleNote(undefined), { ok: true, value: '' });
  assert.deepEqual(validateStyleNote('  多用具体例子  \n'), { ok: true, value: '多用具体例子' });
  assert.equal(validateStyleNote(123).ok, false);
  assert.equal(validateStyleNote('a'.repeat(161)).ok, false);
  assert.equal(validateStyleNote('a'.repeat(160)).ok, true);
  assert.equal(normalizeStyleNote('  hello\nworld  '), 'hello world');

  assert.equal(styleInstruction('direct', ''), '');
  assert.match(styleInstruction('direct', '多写代码'), /补充风格要求：多写代码/);
  assert.match(styleInstruction('3b1b', '配合数值例子'), /3Blue1Brown 直觉[\s\S]*补充风格要求：配合数值例子/);
});

test('backends.mjs 主题配置校验与 intake.mjs 风格注入', () => {
  assert.deepEqual(VALID_THEMES, ['auto', 'paper', 'ink', 'night']);
  assert.equal(normalizeSettings({}, {}).theme, 'auto');
  assert.equal(normalizeSettings({ theme: 'paper' }, {}).theme, 'paper');
  assert.equal(normalizeSettings({ theme: 'bad' }, {}).theme, 'auto');

  assert.equal(validateSettingsPatch({ theme: 'neon' }).ok, false);
  assert.equal(validateSettingsPatch({ theme: 123 }).ok, false);
  const ok = validateSettingsPatch({ theme: 'ink' });
  assert.equal(ok.ok, true);
  const merged = mergeSettingsPatch({ backend: 'claude', readAnywhere: true }, ok.patch);
  assert.equal(merged.theme, 'ink');
  assert.equal(merged.readAnywhere, true);

  const pDirect = buildIntakePrompt({ spec: 'S', q: 'TCP', style: 'direct', styleNote: '' });
  assert.ok(!pDirect.includes('【讲解风格要求】'));
  const pStyle = buildIntakePrompt({ spec: 'S', q: 'TCP', style: 'socratic', styleNote: '先问再点破' });
  assert.match(pStyle, /【讲解风格要求】[\s\S]*苏格拉底引导[\s\S]*先问再点破/);

  const qStyle = buildQuizPrompt({ spec: 'Q', topic: { title: 'TCP', style: 'engineering', styleNote: '结合抓包' }, qas: [{ q: 'SYN 是啥', summary: '同步包' }] });
  assert.match(qStyle, /【讲解风格要求】[\s\S]*工程实战[\s\S]*结合抓包/);
});

test('sanitizeSvgForExport 与 prefixSvgIds：剥离脚本/外链并重写 id 前缀', () => {
  assert.equal(sanitizeSvgForExport('not svg'), '');
  const dirty = 'prefix <svg viewBox="0 0 200 100" onload="alert(1)"><defs><marker id="arrow"><path d="M0 0L5 5z"/></marker></defs><style>.a{fill:url(https://evil.com/x)}</style><script>evil()</script><foreignObject><div>hi</div></foreignObject><image href="http://evil.com/a.png"/><a href="https://evil.com"><text x="10" y="20" onclick=alert(2) style="fill:red;background:url(http://bad.com/bg)">你好</text></a><line x1="0" y1="0" x2="100" y2="50" marker-end="url(#arrow)"/><use xlink:href="javascript:alert(3)"/><use href="#arrow"/></svg> suffix';
  const clean = sanitizeSvgForExport(dirty);
  assert.ok(clean.startsWith('<svg') && clean.endsWith('</svg>'));
  assert.ok(!/<script|<foreignObject|<image|<style|<a\b/i.test(clean));
  assert.ok(!/onload|onclick|javascript:|https?:\/\/evil\.com|bad\.com/i.test(clean));
  assert.ok(clean.includes('你好'));
  assert.ok(clean.includes('marker-end="url(#arrow)"'));
  assert.ok(clean.includes('href="#arrow"'));

  const prefixed = prefixSvgIds(clean, 'fig1-');
  assert.ok(prefixed.includes('id="fig1-arrow"'));
  assert.ok(prefixed.includes('url(#fig1-arrow)'));
  assert.ok(prefixed.includes('href="#fig1-arrow"'));

  // 多自闭合兄弟图形保留 /> 与 xmlns
  const multiSelf = '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"/><circle cx="100" cy="50" r="20"/><text x="100" y="90">Hello</text></svg>';
  const cleanMulti = sanitizeSvgForExport(multiSelf);
  assert.ok(cleanMulti.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(cleanMulti.includes('<rect x="10" y="10" width="40" height="40"/>'));
  assert.ok(cleanMulti.includes('<circle cx="100" cy="50" r="20"/>'));
  assert.ok(cleanMulti.includes('<text x="100" y="90">Hello</text>'));

  // 嵌套绕过、属性引号内带 > 与实体编码协议拦截
  const bypass = '<svg viewBox="0 0 200 100"><scr<style></style>ipt>window.__XSS=1</scr<style></style>ipt><ifra<meta>me src="https://evil.com"></ifra<meta>me><rect title="a>b" x="1" y="2" width="10" height="10"/><use href="&#106;avascript:alert(1)"/></svg>';
  const cleanBypass = sanitizeSvgForExport(bypass);
  assert.ok(!/<script|<iframe|<meta|<style/i.test(cleanBypass));
  assert.ok(!/window\.__XSS|evil\.com|javascript:/i.test(cleanBypass));
  assert.ok(cleanBypass.includes('<rect title="a&gt;b" x="1" y="2" width="10" height="10"/>'));
});

test('applyMarksToText：下标匹配、原文兜底、重叠合并与越界跳过', () => {
  assert.equal(applyMarksToText('', [{ start: 0, end: 2, text: 'a' }]), '');
  assert.equal(applyMarksToText('hello world', []), 'hello world');
  assert.equal(applyMarksToText('hello world', [{ start: 0, end: 5, text: 'hello' }]), '==hello== world');
  // start/end 偏移错位时按 text 兜底
  assert.equal(applyMarksToText('前缀 hello world', [{ start: 0, end: 5, text: 'hello' }]), '前缀 ==hello== world');
  // 重叠与相邻合并
  assert.equal(
    applyMarksToText('abcdefg', [
      { start: 1, end: 4, text: 'bcd' },
      { start: 3, end: 6, text: 'def' },
    ]),
    'a==bcdef==g',
  );
  // 越界与空标记跳过不崩溃
  assert.equal(
    applyMarksToText('短文本', [
      null,
      { start: -5, end: 100, text: '' },
      { start: 10, end: 20, text: '不存在' },
      { start: 0, end: 1, text: '   ' },
    ]),
    '短文本',
  );
});

test('renderMarkdownNote：高亮、独立 SVG 配图、steps 分步文字、备注归位与零图不产出 assets', () => {
  const topic = { slug: 'tcp-101', title: 'TCP 三次握手', scope: '搞懂连接建立', style: 'feynman', depth: 'standard' };
  const noSvgQa = [{ id: 'q1', at: '2026-11-27T01:00:00Z', q: '什么是端口？', blocks: [{ t: 'text', md: '端口是进程门牌号。' }] }];
  const noAssetRes = renderMarkdownNote({ topic, qas: noSvgQa, scope: 'page', page: '', stem: 'no-svg' });
  assert.equal(noAssetRes.assets.length, 0);
  assert.ok(!noAssetRes.markdown.includes('.assets/'));

  const svg1 = '<svg viewBox="0 0 600 200"><rect x="10" y="10" width="80" height="40"/><script>bad()</script></svg>';
  const svgSteps = '<svg viewBox="0 0 600 200"><g data-say="1"><text x="10" y="30">第一步</text></g><g data-step="2"><rect x="100" y="10" width="80" height="40"/></g></svg>';
  const qas = [
    {
      id: 'q1',
      at: '2026-11-27T01:00:00Z',
      q: '为什么需要三次握手？',
      qmarks: [{ start: 4, end: 8, text: '三次握手' }],
      marks: [{ start: 0, end: 4, text: '双向确认' }],
      blocks: [
        { t: 'text', md: '因为要做到**双向确认**双方收发能力正常。' },
        { t: 'view', kind: 'draw', title: '握手结构图', alt: '客户端与服务端交互', svg: svg1 },
        { t: 'view', kind: 'steps', title: '握手流程', alt: '两步变化', steps: [{ say: '客户端发 SYN' }, { say: '服务端回 SYN+ACK' }], svg: svgSteps },
      ],
    },
    {
      id: 'n1',
      at: '2026-11-27T01:05:00Z',
      q: '如果 ACK 丢了怎么办？',
      thread: 't1',
      anchor: { qa: 'q1', start: 0, end: 4, text: '双向确认' },
      blocks: [{ t: 'text', md: '服务端会重传 SYN+ACK。' }],
    },
    {
      id: 'r1',
      at: '2026-11-27T01:10:00Z',
      q: '我复述一遍三次握手',
      thread: 'rt1',
      retell: { qa: 'q1' },
      blocks: [{ t: 'text', md: '核心模型已经准确。' }],
    },
  ];

  const pageRes = renderMarkdownNote({ topic, qas, scope: 'page', page: '', stem: '2026-11-27-tcp-101-note' });
  assert.equal(pageRes.assets.length, 2);
  assert.equal(pageRes.assets[0].relPath, '2026-11-27-tcp-101-note.assets/fig-1.svg');
  assert.equal(pageRes.assets[1].relPath, '2026-11-27-tcp-101-note.assets/fig-2.svg');
  assert.ok(!pageRes.assets[0].content.includes('<script'));
  assert.match(pageRes.markdown, /^---\n[\s\S]*slug: "tcp-101"/);
  assert.ok(pageRes.markdown.includes('为什么需要==三次握手==？'));
  assert.ok(pageRes.markdown.includes('==双向确认=='));
  assert.ok(pageRes.markdown.includes('![握手结构图](2026-11-27-tcp-101-note.assets/fig-1.svg)'));
  assert.ok(pageRes.markdown.includes('![握手流程](2026-11-27-tcp-101-note.assets/fig-2.svg)'));
  assert.ok(pageRes.markdown.includes('1. 客户端发 SYN'));
  assert.ok(pageRes.markdown.includes('2. 服务端回 SYN+ACK'));
  assert.ok(pageRes.markdown.includes('**备注**（围绕「双向确认」）'));
  assert.ok(pageRes.markdown.includes('服务端会重传 SYN+ACK'));
  assert.ok(!pageRes.markdown.includes('我复述一遍三次握手')); // scope=page 不含独立复述页

  const allRes = renderMarkdownNote({ topic, qas, scope: 'all', page: '', stem: 'all-note' });
  assert.ok(allRes.markdown.includes('复述与模型修正'));
  assert.ok(allRes.markdown.includes('核心模型已经准确'));
});

test('renderHtmlNote：XSS 转义、SVG id 去重前缀、steps 翻页脚本与主题属性', () => {
  const topic = { slug: 'xss-demo', title: '<script>alert(1)</script>安全笔记', style: 'direct' };
  const qas = [
    {
      id: 'q1',
      at: '2026-11-27T01:00:00Z',
      q: '问 <img src=x onerror=alert(1)> 问题',
      marks: [{ start: 0, end: 2, text: '关键' }],
      blocks: [
        { t: 'text', md: '关键结论：<script>alert(2)</script> 和 [链接](javascript:alert(3)) 以及 [官网](https://example.com)。' },
        { t: 'view', kind: 'draw', title: '图1', svg: '<svg viewBox="0 0 100 50"><defs><marker id="arrow"/></defs><line x1="0" y1="0" x2="10" y2="10" marker-end="url(#arrow)" onclick="alert(4)"/></svg>' },
        { t: 'view', kind: 'steps', title: '图2', steps: [{ say: '步一' }, { say: '步二' }], svg: '<svg viewBox="0 0 100 50"><defs><marker id="arrow"/></defs><g data-step="2"><line x1="0" y1="0" x2="10" y2="10" marker-end="url(#arrow)"/></g></svg>' },
      ],
    },
  ];
  const html = renderHtmlNote({ topic, qas, scope: 'page', page: '', theme: 'paper' });
  assert.ok(html.includes('data-theme="paper"'));
  assert.ok(!html.includes('<script>alert'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('onclick="alert'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(html.includes('<mark class="hl">关键</mark>'));
  assert.ok(html.includes('id="e1-arrow"') && html.includes('id="e2-arrow"'));
  assert.ok(html.includes('data-stmove="1"') && html.includes('setStep'));
});

test('buildAiNotePrompt 与 extractMarkdownFromAi：不传 SVG 原文、引用资产路径', () => {
  const bigSvg = '<svg viewBox="0 0 720 300">' + 'A'.repeat(6000) + '</svg>';
  const prompt = buildAiNotePrompt({
    spec: 'NOTE_SPEC',
    topic: { slug: 'demo', title: '缓存雪崩', style: 'engineering', styleNote: '加监控指标' },
    qas: [{ id: 'q1', at: '2026-11-27T00:00:00Z', q: '怎么预防雪崩？', blocks: [{ t: 'text', md: '随机过期时间。' }, { t: 'view', kind: 'draw', title: '过期分布', alt: '柱状分布', svg: bigSvg }] }],
    assetList: [{ relPath: 'demo.assets/fig-1.svg', title: '过期分布', alt: '柱状分布' }],
  });
  assert.ok(!prompt.includes('A'.repeat(500)));
  assert.ok(prompt.includes('![过期分布](demo.assets/fig-1.svg)'));
  assert.match(prompt, /工程实战[\s\S]*加监控指标/);

  const extracted = extractMarkdownFromAi('```markdown\n# 整理标题\n\n正文\n```', '---\ntitle: "x"\n---');
  assert.ok(extracted.startsWith('---\ntitle: "x"\n---\n\n# 整理标题'));

  // AI 自带 frontmatter 但缺少 slug: 时自动补齐，且保留 AI 原有字段
  const customFm = extractMarkdownFromAi('---\ntitle: "自定义标题"\ntags: [demo]\n---\n\n# 正文', '---\nslug: "proj-2"\n---', 'proj-2');
  assert.match(customFm, /^---\nslug: "proj-2"\ntitle: "自定义标题"\ntags: \[demo\]\n---/);
});

test('notes/ 落盘、重名序号、路径穿越拦截、符号链接拒绝与项目隔离列表', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-notes-disk-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const notesDir = path.join(tmp, 'notes');
  const outside = path.join(tmp, 'secret.md');
  fs.writeFileSync(outside, 'top-secret');

  assert.equal(resolveNotesDir('/repo', {}), path.join('/repo', 'notes'));
  assert.equal(resolveNotesDir('/repo', { VIBE_LEARNING_NOTES_DIR: notesDir }), path.resolve(notesDir));

  const stem1 = allocateNoteStem({ notesDir, slug: 'tcp', title: 'TCP/IP: 基础?', ext: '.md', nowDate: new Date(2026, 10, 27, 12, 0, 0) });
  assert.equal(stem1, '2026-11-27-tcp-TCP-IP-基础');
  const s1 = saveNoteToDisk({
    notesDir,
    slug: 'tcp',
    title: 'TCP/IP: 基础?',
    ext: '.md',
    stem: stem1,
    content: buildFrontmatter({ title: 'TCP', slug: 'tcp', scope: 'page' }) + '\n\n# TCP',
    assets: [{ relPath: `${stem1}.assets/fig-1.svg`, content: '<svg viewBox="0 0 10 10"/>' }],
  });
  assert.equal(s1.file, `${stem1}.md`);
  assert.equal(s1.assetsCount, 1);
  assert.equal(fs.existsSync(path.join(notesDir, `${stem1}.assets`, 'fig-1.svg')), true);

  // 同名再次保存应自动追加 -2
  const stem2 = allocateNoteStem({ notesDir, slug: 'tcp', title: 'TCP/IP: 基础?', ext: '.md', nowDate: new Date(2026, 10, 27, 12, 0, 0) });
  assert.equal(stem2, `${stem1}-2`);
  const s2 = saveNoteToDisk({
    notesDir,
    slug: 'tcp',
    title: 'TCP/IP: 基础?',
    ext: '.md',
    stem: stem2,
    content: buildFrontmatter({ title: 'TCP 2', slug: 'tcp', scope: 'page' }) + '\n\n# TCP 2',
  });
  assert.equal(s2.file, `${stem1}-2.md`);
  assert.equal(s2.assetsCount, 0);
  assert.equal(fs.existsSync(path.join(notesDir, `${stem2}.assets`)), false);

  // 另一相近前缀项目 tcp-2（含自定义无原生头经 extractMarkdownFromAi 补齐 slug）不应混入 tcp 的列表
  const customMd = extractMarkdownFromAi('---\ntitle: "别的自定义"\n---\n\n# 别的', '', 'tcp-2');
  const tcp2Note = saveNoteToDisk({
    notesDir,
    slug: 'tcp-2',
    title: '别的项目',
    ext: '.md',
    content: customMd,
  });
  assert.equal(noteBelongsToProject(tcp2Note.absPath, tcp2Note.file, 'tcp-2'), true);
  assert.equal(noteBelongsToProject(tcp2Note.absPath, tcp2Note.file, 'tcp'), false);

  // 无元数据头的 legacy 文件：tcp 绝不误匹配 tcp-2-*
  const legacyNoMeta = path.join(notesDir, '2026-11-27-tcp-2-legacy.md');
  fs.writeFileSync(legacyNoMeta, '# legacy');
  assert.equal(noteBelongsToProject(legacyNoMeta, '2026-11-27-tcp-2-legacy.md', 'tcp'), false);

  const tcpNotes = listProjectNotes(notesDir, 'tcp');
  assert.equal(tcpNotes.length, 2);
  assert.ok(tcpNotes.every((n) => n.file.startsWith('2026-11-27-tcp-TCP')));

  // saveNoteAssets 中途失败时回滚已写入的临时配图与空目录
  assert.throws(() => saveNoteAssets({
    notesDir,
    assets: [
      { relPath: 'rollback.assets/fig-1.svg', content: '<svg/>' },
      { relPath: '../escape.svg', content: '<svg/>' },
    ],
  }));
  assert.equal(fs.existsSync(path.join(notesDir, 'rollback.assets')), false);

  // 非法附件路径拦截
  assert.throws(() => saveNoteToDisk({
    notesDir,
    slug: 'tcp',
    title: 'bad-asset',
    ext: '.md',
    content: 'hi',
    assets: [{ relPath: '../escape.svg', content: '<svg/>' }],
  }));

  // 路径穿越、隐藏文件、后缀校验与符号链接逃逸拒绝
  assert.equal(isValidNoteFilename('../secret.md'), false);
  assert.equal(isValidNoteFilename('sub/a.md'), false);
  assert.equal(isValidNoteFilename('.hidden.md'), false);
  assert.equal(isValidNoteFilename('note.txt'), false);
  assert.equal(isValidNoteFilename(s1.file), true);

  fs.symlinkSync(outside, path.join(notesDir, 'evil-link.md'));
  assert.equal(safeNoteFile(notesDir, 'evil-link.md'), null);
  assert.equal(safeNoteFile(notesDir, '../secret.md'), null);
  assert.ok(safeNoteFile(notesDir, s1.file));
});

function rawReq({ port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== 'ESRCH';
  }
}

test('serve.mjs HTTP：style/prefs/theme 接口、notes 导出/列表/下载与 ai-md 断连清理', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-http-notes-'));
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-notes-out-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-notes-cli-'));
  const slug = 'demo-note';
  fs.mkdirSync(path.join(home, slug, 'data', 'qa'), { recursive: true });
  fs.mkdirSync(path.join(home, slug, 'files'), { recursive: true });
  fs.writeFileSync(
    path.join(home, slug, 'topic.json'),
    JSON.stringify({ schema: 2, slug, title: '一致性哈希', scope: '减少节点扩缩容迁移', learner: '后端同学', depth: 'standard', style: 'direct', createdAt: '2026-11-27T00:00:00.000Z' }),
  );
  fs.writeFileSync(
    path.join(home, slug, 'data', 'qa', 'q1.json'),
    JSON.stringify({
      id: 'q1',
      at: '2026-11-27T01:00:00.000Z',
      q: '虚拟节点有什么用？',
      marks: [{ start: 0, end: 4, text: '数据倾斜' }],
      blocks: [
        { t: 'text', md: '避免数据倾斜。' },
        { t: 'view', kind: 'draw', title: '哈希环', alt: '节点与虚拟节点分布', svg: '<svg viewBox="0 0 200 100"><circle cx="100" cy="50" r="30"/><script>bad()</script></svg>' },
      ],
    }),
  );
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ backend: 'codex' }));

  const modeFile = path.join(binDir, 'mode.txt');
  const promptLog = path.join(binDir, 'prompt.txt');
  const orphanPidFile = path.join(binDir, 'orphan.pid');
  fs.writeFileSync(modeFile, 'ai-note-ok');

  const fakeCodex = path.join(binDir, 'codex');
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(promptLog)}, prompt);
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const emit = (text) => {
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
};
if (mode === 'ai-note-ok') {
  emit('# 一致性哈希整理\\n\\n## 虚拟节点\\n\\n避免==数据倾斜==。');
} else if (mode === 'ai-err') {
  console.log(JSON.stringify({ type: 'error', message: 'rate limit exceeded' }));
  process.exit(1);
} else if (mode === 'quiz-ok') {
  emit(JSON.stringify({ title: '测试小测', questions: [{ id: 'z1', kind: 'short', text: '为什么？' }] }));
} else if (mode === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(orphanPidFile)}, String(child.pid));
  setInterval(() => {}, 1000);
}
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
      VIBE_LEARNING_NOTES_DIR: notesDir,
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
    fs.rmSync(notesDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 60; i++) {
    try {
      const r = await rawReq({ port, reqPath: '/__vl', headers: { Host: `127.0.0.1:${port}` } });
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  const originHeaders = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };

  // 1. POST /api/new 风格校验
  const badStyleNew = await rawReq({ port, method: 'POST', reqPath: '/api/new', headers: originHeaders, body: JSON.stringify({ q: '测试', style: 'bad', deferPrepare: true }) });
  assert.equal(badStyleNew.status, 400);
  const badNoteNew = await rawReq({ port, method: 'POST', reqPath: '/api/new', headers: originHeaders, body: JSON.stringify({ q: '测试', styleNote: 'x'.repeat(161), deferPrepare: true }) });
  assert.equal(badNoteNew.status, 400);
  const okNew = await rawReq({ port, method: 'POST', reqPath: '/api/new', headers: originHeaders, body: JSON.stringify({ q: '测试', style: '3b1b', styleNote: '多画坐标', deferPrepare: true }) });
  assert.equal(okNew.status, 200);
  const newSlug = JSON.parse(okNew.text).slug;
  const newTopicDisk = JSON.parse(fs.readFileSync(path.join(home, newSlug, 'topic.json'), 'utf8'));
  assert.equal(newTopicDisk.style, '3b1b');
  assert.equal(newTopicDisk.styleNote, '多画坐标');

  // 2. PUT /<slug>/api/prefs 与 PUT /api/settings theme
  const badPrefs = await rawReq({ port, method: 'PUT', reqPath: `/${slug}/api/prefs`, headers: originHeaders, body: JSON.stringify({ style: 'bad' }) });
  assert.equal(badPrefs.status, 400);
  const okPrefs = await rawReq({ port, method: 'PUT', reqPath: `/${slug}/api/prefs`, headers: originHeaders, body: JSON.stringify({ depth: 'deep', style: 'feynman', styleNote: '多举例子' }) });
  assert.equal(okPrefs.status, 200);
  assert.deepEqual(JSON.parse(okPrefs.text), { ok: true, depth: 'deep', style: 'feynman', styleNote: '多举例子' });

  const badTheme = await rawReq({ port, method: 'PUT', reqPath: '/api/settings', headers: originHeaders, body: JSON.stringify({ theme: 'rainbow' }) });
  assert.equal(badTheme.status, 400);
  const okTheme = await rawReq({ port, method: 'PUT', reqPath: '/api/settings', headers: originHeaders, body: JSON.stringify({ theme: 'paper' }) });
  assert.equal(okTheme.status, 200);
  assert.equal(JSON.parse(okTheme.text).settings.theme, 'paper');

  // 3. /api/quiz 参数校验与风格注入
  const badQuizStyle = await rawReq({ port, method: 'POST', reqPath: `/${slug}/api/quiz`, headers: originHeaders, body: JSON.stringify({ qas: [{ q: 'x', summary: 'y' }], style: 'bad' }) });
  assert.equal(badQuizStyle.status, 400);
  const badQuizNote = await rawReq({ port, method: 'POST', reqPath: `/${slug}/api/quiz`, headers: originHeaders, body: JSON.stringify({ qas: [{ q: 'x', summary: 'y' }], styleNote: 'x'.repeat(161) }) });
  assert.equal(badQuizNote.status, 400);

  fs.writeFileSync(modeFile, 'quiz-ok');
  const qRes = await rawReq({ port, method: 'POST', reqPath: `/${slug}/api/quiz`, headers: originHeaders, body: JSON.stringify({ qas: [{ q: '虚拟节点有啥用', summary: '防倾斜' }] }) });
  assert.equal(qRes.status, 200);
  assert.match(fs.readFileSync(promptLog, 'utf8'), /费曼落地拆解[\s\S]*多举例子/);

  // 4. 导出 Markdown 与 HTML
  const emptyExport = await rawReq({ port, method: 'POST', reqPath: `/${newSlug}/api/note-export`, headers: originHeaders, body: JSON.stringify({ format: 'md', scope: 'page' }) });
  assert.equal(emptyExport.status, 400);

  const mdExp = await rawReq({ port, method: 'POST', reqPath: `/${slug}/api/note-export`, headers: originHeaders, body: JSON.stringify({ format: 'md', scope: 'page', page: '' }) });
  assert.equal(mdExp.status, 200);
  const mdJson = JSON.parse(mdExp.text);
  assert.equal(mdJson.format, 'md');
  assert.equal(mdJson.assetsCount, 1);
  assert.ok(fs.existsSync(mdJson.absPath));
  assert.ok(fs.existsSync(path.join(notesDir, `${mdJson.stem}.assets`, 'fig-1.svg')));

  const htmlExp = await rawReq({ port, method: 'POST', reqPath: `/${slug}/api/note-export`, headers: originHeaders, body: JSON.stringify({ format: 'html', scope: 'all' }) });
  assert.equal(htmlExp.status, 200);
  const htmlJson = JSON.parse(htmlExp.text);
  assert.equal(htmlJson.format, 'html');
  assert.ok(fs.readFileSync(htmlJson.absPath, 'utf8').includes('data-theme="paper"'));

  // 5. AI 提炼笔记成功、失败清理 assets、断连杀进程组并清理 assets
  fs.writeFileSync(modeFile, 'ai-note-ok');
  const aiExp = await rawReq({ port, method: 'POST', reqPath: `/${slug}/api/note-export`, headers: originHeaders, body: JSON.stringify({ format: 'ai-md', scope: 'page', page: '' }) });
  assert.equal(aiExp.status, 200);
  const aiJson = JSON.parse(aiExp.text);
  assert.equal(aiJson.format, 'ai-md');
  assert.equal(aiJson.backend, 'codex');
  assert.equal(aiJson.assetsCount, 1);
  assert.match(fs.readFileSync(aiJson.absPath, 'utf8'), /一致性哈希整理/);
  assert.match(fs.readFileSync(promptLog, 'utf8'), /费曼落地拆解[\s\S]*fig-1\.svg/);

  fs.writeFileSync(modeFile, 'ai-err');
  const beforeFiles = fs.readdirSync(notesDir);
  const aiErr = await rawReq({ port, method: 'POST', reqPath: `/${slug}/api/note-export`, headers: originHeaders, body: JSON.stringify({ format: 'ai-md', scope: 'page', page: '' }) });
  assert.equal(aiErr.status, 502);
  assert.deepEqual(fs.readdirSync(notesDir), beforeFiles); // 失败不留孤儿 assets

  fs.writeFileSync(modeFile, 'hang');
  const abortReq = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/${slug}/api/note-export`, headers: originHeaders });
  abortReq.on('error', () => {});
  abortReq.write(JSON.stringify({ format: 'ai-md', scope: 'page', page: '' }));
  abortReq.end();

  let orphanPid = 0;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(orphanPidFile)) {
      const txt = fs.readFileSync(orphanPidFile, 'utf8').trim();
      if (/^\d+$/.test(txt)) { orphanPid = Number(txt); break; }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(orphanPid > 0);
  abortReq.destroy();

  let dead = false;
  for (let i = 0; i < 50; i++) {
    if (!isPidAlive(orphanPid)) { dead = true; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(dead, true, '客户端断连后 ai-md 孙进程必须被清理');
  for (let i = 0; i < 20 && fs.readdirSync(notesDir).length !== beforeFiles.length; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(fs.readdirSync(notesDir), beforeFiles);

  // 6. 列表、预览、下载与路径穿越拒绝
  const listRes = await rawReq({ port, reqPath: `/${slug}/api/notes`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(listRes.status, 200);
  const listJson = JSON.parse(listRes.text);
  assert.equal(listJson.notes.length, 3);

  const prevRes = await rawReq({ port, reqPath: `/${slug}/api/note-download?file=${encodeURIComponent(mdJson.file)}&preview=1`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(prevRes.status, 200);
  assert.ok(JSON.parse(prevRes.text).text.includes('避免==数据倾斜=='));

  const dlRes = await rawReq({ port, reqPath: `/${slug}/api/note-download?file=${encodeURIComponent(mdJson.file)}`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers['content-disposition'], /^attachment;/);
  assert.equal(dlRes.headers['x-content-type-options'], 'nosniff');

  const travRes = await rawReq({ port, reqPath: `/${slug}/api/note-download?file=${encodeURIComponent('../topic.json')}`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(travRes.status, 400);

  const missingRes = await rawReq({ port, reqPath: `/${slug}/api/note-download?file=not-here.md`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(missingRes.status, 404);

  // 7. 跨项目隔离：用另一项目的 slug 下载或预览当前项目的笔记一律返回 404
  const crossDl = await rawReq({ port, reqPath: `/${newSlug}/api/note-download?file=${encodeURIComponent(mdJson.file)}`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(crossDl.status, 404);
  const crossPrev = await rawReq({ port, reqPath: `/${newSlug}/api/note-download?file=${encodeURIComponent(mdJson.file)}&preview=1`, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(crossPrev.status, 404);
});
