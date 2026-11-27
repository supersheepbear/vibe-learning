import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  MAX_INTAKE_ROUNDS,
  VALID_DEPTHS,
  isValidDepth,
  normalizeDepth,
  depthInstruction,
  parseFirstJsonObject,
  buildIntakePrompt,
  parseIntakeResult,
  buildIntakeContext,
  applyIntakeToTopic,
  buildQuizPrompt,
  parseQuizResult,
} from '../intake.mjs';

test('parseFirstJsonObject 与 parseIntakeResult：容错提取、降级与非法拦截', () => {
  assert.equal(parseFirstJsonObject('没有 JSON'), null);
  assert.equal(parseFirstJsonObject('[1,2,3]'), null);
  assert.equal(parseIntakeResult('{"summary":"ok","ready":false,"questions":[]}'), null);
  assert.equal(parseIntakeResult('{"questions":[{"id":"q1","kind":"single","text":""}]}'), null);

  const messy = `好的，下面给你摸底题：
\`\`\`json
{
  "summary": "已了解目标",
  "ready": true,
  "questions": [
    { "id": "q1", "kind": "single", "text": "想学到什么程度？", "hint": "选最接近的", "options": [{ "id": "a", "label": "了解原理" }, { "id": "b", "label": "动手写代码" }] },
    { "id": "q1", "kind": "multi", "text": "选项不足降级测试", "options": [{ "id": "a", "label": "只有一个" }] },
    { "id": "q3", "kind": "unknown_kind", "text": "未知类型带多选项", "options": ["甲", "乙"] },
    { "id": "q4", "kind": "text", "text": "自由输入题", "options": [{ "id": "a", "label": "应被忽略" }] },
    { "id": "q5", "kind": "single", "text": "第五题", "options": ["一", "二"] },
    { "id": "q6", "kind": "text", "text": "第六题应被截断" }
  ]
}
\`\`\`
祝学习顺利。`;
  const parsed = parseIntakeResult(messy);
  assert.ok(parsed);
  assert.equal(parsed.summary, '已了解目标');
  assert.equal(parsed.ready, true);
  assert.equal(parsed.questions.length, 5);
  assert.equal(parsed.questions[0].id, 'q1');
  assert.equal(parsed.questions[0].kind, 'single');
  assert.equal(parsed.questions[1].id, 'q1_2');
  assert.equal(parsed.questions[1].kind, 'text');
  assert.deepEqual(parsed.questions[1].options, []);
  assert.equal(parsed.questions[2].kind, 'single');
  assert.equal(parsed.questions[2].options[0].label, '甲');
  assert.equal(parsed.questions[3].kind, 'text');
  assert.deepEqual(parsed.questions[3].options, []);
});

test('buildIntakePrompt、buildIntakeContext 与 applyIntakeToTopic：多轮拼接与无损合并', () => {
  assert.equal(MAX_INTAKE_ROUNDS, 3);
  const q1 = { id: 'q1', kind: 'single', text: '学习目标？', options: [{ id: 'a', label: '理解底层机制' }, { id: 'b', label: '速查用法' }] };
  const q2 = { id: 'q2', kind: 'multi', text: '认识哪些词？', options: [{ id: 'a', label: 'SYN' }, { id: 'b', label: 'ACK' }, { id: 'c', label: '不确定' }] };
  const q3 = { id: 'q3', kind: 'text', text: '困惑在哪里？' };

  const p2 = buildIntakePrompt({
    spec: 'SPEC',
    q: 'TCP 三次握手',
    learner: '后端新手',
    attachments: ['files/trace.txt'],
    history: [{
      questions: [q1, q2],
      answers: {
        q1: { selected: ['a'], text: '想看抓包' },
        q2: { selected: ['a', 'c'], text: '' },
      },
    }],
    round: 2,
  });
  assert.match(p2, /第 2 轮（最多 3 轮）/);
  assert.match(p2, /files\/trace\.txt/);
  assert.match(p2, /选了「理解底层机制」；补充：想看抓包/);
  assert.match(p2, /选了「SYN、不确定」/);

  const rounds = [
    { questions: [q1, q2], answers: { q1: { selected: ['a'], text: '想看抓包' }, q2: { selected: ['c'], text: '' } } },
    { questions: [q3], answers: { q3: { selected: [], text: '' } } },
  ];
  const ctx = buildIntakeContext({ q: 'TCP 三次握手', rounds });
  assert.match(ctx, /最初想学：TCP 三次握手/);
  assert.match(ctx, /第 1 轮：/);
  assert.match(ctx, /第 2 轮：/);
  assert.match(ctx, /未作答（跳过）/);

  const origTopic = {
    schema: 2,
    slug: 'tcp-demo',
    title: 'TCP 三次握手',
    scope: '原范围',
    learner: '来自 profile.json 的学习者简介',
    sources: [{ url: 'https://example.com', note: '资料' }],
    brief: '原有底稿',
    starters: ['已有问题'],
    createdAt: '2026-11-27T00:00:00.000Z',
    preparing: true,
  };
  const snapshot = structuredClone(origTopic);
  const updated = applyIntakeToTopic(origTopic, { q: 'TCP 三次握手', rounds });

  assert.deepEqual(origTopic, snapshot); // 不修改入参
  assert.equal(updated.slug, 'tcp-demo');
  assert.equal(updated.scope, '原范围');
  assert.deepEqual(updated.sources, origTopic.sources);
  assert.deepEqual(updated.starters, ['已有问题']);
  assert.ok(updated.learner.startsWith('来自 profile.json 的学习者简介'));
  assert.match(updated.learner, /【开题摸底】/);
  assert.ok(updated.brief.startsWith('【开题摸底】'));
  assert.ok(updated.brief.endsWith('原有底稿'));
  assert.equal(updated.intake.q, 'TCP 三次握手');
  assert.equal(updated.intake.rounds.length, 2);
});

test('buildQuizPrompt 与 parseQuizResult：过滤 SVG、限制条数与选项校验', () => {
  const bigSvg = '<svg viewBox="0 0 720 300">' + 'x'.repeat(8000) + '</svg>';
  const qas = Array.from({ length: 8 }, (_, i) => ({
    q: `问题 ${i + 1}`,
    blocks: [
      { t: 'text', md: `第 ${i + 1} 条文字` },
      { t: 'view', kind: 'draw', title: `图 ${i + 1}`, alt: '图说明', svg: bigSvg },
    ],
  }));
  const qp = buildQuizPrompt({ spec: 'QUIZ_SPEC', topic: { title: '网络课', scope: '搞懂握手', learner: '初学者' }, qas });
  assert.ok(!qp.includes('x'.repeat(500)));
  assert.ok(!qp.includes('问题 1\n')); // 只取最近 6 条（问题 3..8）
  assert.match(qp, /问题 8/);
  assert.match(qp, /「图 8」：图说明/);

  assert.equal(parseQuizResult('invalid'), null);
  assert.equal(parseQuizResult('{"title":"测试","questions":[]}'), null);

  const parsed = parseQuizResult('说明如下 {"title":"","questions":[{"id":"z1","kind":"single","text":"选项不足","options":[{"id":"a","label":"唯一"}]},{"id":"z2","kind":"single","text":"正常单选","options":[{"id":"a","label":"对"},{"id":"b","label":"错"}]},{"id":"z3","kind":"short","text":"简答"},{"id":"z4","kind":"short","text":"第四"},{"id":"z5","kind":"short","text":"第五被截断"}]}');
  assert.ok(parsed);
  assert.equal(parsed.title, '随堂小测');
  assert.equal(parsed.questions.length, 4);
  assert.equal(parsed.questions[0].kind, 'short');
  assert.equal(parsed.questions[1].kind, 'single');
  assert.equal(parsed.questions[2].kind, 'short');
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

test('depth 校验与 buildIntakePrompt / buildQuizPrompt 深度注入', () => {
  assert.deepEqual(VALID_DEPTHS, ['simple', 'standard', 'deep']);
  assert.equal(isValidDepth('simple'), true);
  assert.equal(isValidDepth('standard'), true);
  assert.equal(isValidDepth('deep'), true);
  assert.equal(isValidDepth('invalid'), false);
  assert.equal(isValidDepth(null), false);
  assert.equal(normalizeDepth('unknown'), 'standard');
  assert.equal(normalizeDepth('deep'), 'deep');
  assert.equal(depthInstruction('standard'), '');
  assert.match(depthInstruction('simple'), /浅显/);
  assert.match(depthInstruction('deep'), /深入/);

  const pSimple = buildIntakePrompt({ spec: 'SPEC', q: '量子计算', depth: 'simple' });
  assert.match(pSimple, /【讲解深度要求】[\s\S]*浅显/);

  const pStandard = buildIntakePrompt({ spec: 'SPEC', q: '量子计算', depth: 'standard' });
  assert.ok(!pStandard.includes('【讲解深度要求】'));

  const qDeep = buildQuizPrompt({ spec: 'QSPEC', topic: { title: '缓存', depth: 'deep' }, qas: [{ q: '什么是穿透', summary: '查不到' }] });
  assert.match(qDeep, /【讲解深度要求】[\s\S]*深入/);

  const qOverride = buildQuizPrompt({ spec: 'QSPEC', topic: { title: '缓存', depth: 'deep' }, qas: [{ q: '什么是穿透', summary: '查不到' }], depth: 'simple' });
  assert.match(qOverride, /浅显/);
});

test('serve.mjs HTTP：/api/intake、/api/intake/finish（prepareTopic 不覆盖摸底）、/api/quiz 与断连杀子进程组', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-http-intake-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fake-cli-'));
  const slug = 'intake-demo';
  fs.mkdirSync(path.join(home, slug, 'files'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profile.json'), JSON.stringify({ learner: '前端工程师，学过一点计算机网络' }));
  fs.writeFileSync(
    path.join(home, slug, 'topic.json'),
    JSON.stringify({ schema: 2, slug, title: 'TCP 握手', scope: '', learner: '前端工程师，学过一点计算机网络', sources: [], brief: '', starters: [], createdAt: '2026-11-27T00:00:00.000Z', preparing: true }),
  );
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ backend: 'codex' }));
  fs.writeFileSync(path.join(home, slug, 'files', 'note.txt'), 'SYN and ACK notes');

  const modeFile = path.join(binDir, 'mode.txt');
  const promptLog = path.join(binDir, 'prompt.txt');
  const orphanPidFile = path.join(binDir, 'orphan.pid');
  fs.writeFileSync(modeFile, 'intake-r1');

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
if (mode === 'intake-r1') {
  emit(JSON.stringify({
    summary: '',
    ready: false,
    questions: [
      { id: 'q1', kind: 'single', text: '想学到什么程度？', options: [{ id: 'a', label: '理解原理' }, { id: 'b', label: '不确定' }] },
      { id: 'q2', kind: 'text', text: '哪里最困惑？' }
    ]
  }));
} else if (mode === 'intake-r2') {
  emit(JSON.stringify({
    summary: '想理解原理，对序号同步有疑问',
    ready: true,
    questions: [
      { id: 'q3', kind: 'single', text: '需要看抓包示例吗？', options: [{ id: 'a', label: '要' }, { id: 'b', label: '先不用' }] }
    ]
  }));
} else if (mode === 'prepare') {
  emit(JSON.stringify({
    title: '彻底搞懂 TCP 三次握手',
    scope: '弄清为什么必须三次握手以及序号怎么同步',
    sources: [{ url: 'https://example.com/tcp', note: '规范说明' }],
    brief: '三次握手核心在于双方确认发送与接收序号。',
    starters: ['为什么两次握手不行？', '丢包会怎样？']
  }));
} else if (mode === 'quiz-ok') {
  emit(JSON.stringify({
    title: '握手丢包推演',
    questions: [
      { id: 'z1', kind: 'single', text: '第三次 ACK 丢了谁先超时重传？', options: [{ id: 'a', label: '服务端重传 SYN+ACK' }, { id: 'b', label: '不确定，想看讲解' }] },
      { id: 'z2', kind: 'short', text: '为什么不能用两次握手？' }
    ]
  }));
} else if (mode === 'bad-json') {
  emit('完全不是 JSON 格式的回复');
} else if (mode === 'agent-err') {
  console.log(JSON.stringify({ type: 'error', message: 'rate limit exceeded' }));
  process.exit(1);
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
  });

  for (let i = 0; i < 60; i++) {
    try {
      const r = await rawReq({ port, reqPath: '/__vl', headers: { Host: `127.0.0.1:${port}` } });
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  const originHeaders = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };

  // 1. 白名单与参数校验
  const badOrigin = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/intake`,
    headers: { Host: `127.0.0.1:${port}`, Origin: 'http://evil.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: 'hi' }),
  });
  assert.equal(badOrigin.status, 403);

  const badType = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/quiz`,
    headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(badType.status, 415);

  const badAtt = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/intake`,
    headers: originHeaders,
    body: JSON.stringify({ q: 'TCP', attachments: ['files/../topic.json'] }),
  });
  assert.equal(badAtt.status, 400);

  const tooManyRounds = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/intake`,
    headers: originHeaders,
    body: JSON.stringify({
      q: 'TCP',
      history: [{ questions: [] }, { questions: [] }, { questions: [] }],
    }),
  });
  assert.equal(tooManyRounds.status, 400);
  assert.equal(JSON.parse(tooManyRounds.text).error, 'max_rounds');

  const badQuiz = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/quiz`,
    headers: originHeaders,
    body: JSON.stringify({ qas: [] }),
  });
  assert.equal(badQuiz.status, 400);

  // 1b. POST /api/new 与 PUT /<slug>/api/depth 深度校验与写入
  const badNewDepth = await rawReq({
    port, method: 'POST', reqPath: '/api/new',
    headers: originHeaders,
    body: JSON.stringify({ q: '深度测试', depth: 'ultra', deferPrepare: true }),
  });
  assert.equal(badNewDepth.status, 400);
  assert.equal(JSON.parse(badNewDepth.text).error, 'depth');

  const okNewDepth = await rawReq({
    port, method: 'POST', reqPath: '/api/new',
    headers: originHeaders,
    body: JSON.stringify({ q: '深度测试', depth: 'deep', deferPrepare: true }),
  });
  assert.equal(okNewDepth.status, 200);
  const deepSlug = JSON.parse(okNewDepth.text).slug;
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, deepSlug, 'topic.json'), 'utf8')).depth, 'deep');

  const badPutDepth = await rawReq({
    port, method: 'PUT', reqPath: `/${deepSlug}/api/depth`,
    headers: originHeaders,
    body: JSON.stringify({ depth: 'hardcore' }),
  });
  assert.equal(badPutDepth.status, 400);

  const okPutDepth = await rawReq({
    port, method: 'PUT', reqPath: `/${deepSlug}/api/depth`,
    headers: originHeaders,
    body: JSON.stringify({ depth: 'simple' }),
  });
  assert.equal(okPutDepth.status, 200);
  assert.equal(JSON.parse(okPutDepth.text).depth, 'simple');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, deepSlug, 'topic.json'), 'utf8')).depth, 'simple');

  // 2. 正常两轮摸底
  const r1 = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/intake`,
    headers: originHeaders,
    body: JSON.stringify({ q: 'TCP 三次握手', attachments: ['files/note.txt'] }),
  });
  assert.equal(r1.status, 200);
  const j1 = JSON.parse(r1.text);
  assert.equal(j1.round, 1);
  assert.equal(j1.maxRounds, 3);
  assert.equal(j1.questions.length, 2);
  assert.equal(j1.backend, 'codex');

  fs.writeFileSync(modeFile, 'intake-r2');
  const r2 = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/intake`,
    headers: originHeaders,
    body: JSON.stringify({
      q: 'TCP 三次握手',
      history: [{ questions: j1.questions, answers: { q1: { selected: ['a'], text: '' } } }],
    }),
  });
  assert.equal(r2.status, 200);
  const j2 = JSON.parse(r2.text);
  assert.equal(j2.round, 2);
  assert.equal(j2.ready, true);
  assert.match(fs.readFileSync(promptLog, 'utf8'), /选了「理解原理」/);

  // 3. AI 非法格式与错误返回 502
  fs.writeFileSync(modeFile, 'bad-json');
  const rBad = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/intake`,
    headers: originHeaders,
    body: JSON.stringify({ q: 'TCP 三次握手' }),
  });
  assert.equal(rBad.status, 502);
  assert.equal(JSON.parse(rBad.text).error, 'bad_format');

  fs.writeFileSync(modeFile, 'agent-err');
  const qErr = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/quiz`,
    headers: originHeaders,
    body: JSON.stringify({ qas: [{ q: '什么是 SYN？', summary: '建立连接的首个包' }] }),
  });
  assert.equal(qErr.status, 502);
  assert.equal(JSON.parse(qErr.text).error, 'rate_limited');

  // 4. /api/intake/finish 写回 topic.json 且后台 prepareTopic 完成后不覆盖 intake 和 learner
  fs.writeFileSync(modeFile, 'prepare');
  const fin = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/intake/finish`,
    headers: originHeaders,
    body: JSON.stringify({
      q: 'TCP 三次握手',
      attachments: ['files/note.txt'],
      depth: 'deep',
      rounds: [
        { questions: j1.questions, answers: { q1: { selected: ['a'], text: '想看序号' } } },
        { questions: j2.questions, answers: { q3: { selected: ['a'], text: '' } } },
      ],
    }),
  });
  assert.equal(fin.status, 200);
  const finJson = JSON.parse(fin.text);
  assert.equal(finJson.ok, true);
  assert.match(finJson.intakeContext, /最初想学：TCP 三次握手/);
  assert.equal(finJson.topic.preparing, true);
  assert.equal(finJson.topic.depth, 'deep');

  let finalTopic = null;
  for (let i = 0; i < 60; i++) {
    const cur = JSON.parse(fs.readFileSync(path.join(home, slug, 'topic.json'), 'utf8'));
    if (!cur.preparing) { finalTopic = cur; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(finalTopic, '后台 prepareTopic 应完成并移除 preparing');
  assert.equal(finalTopic.title, '彻底搞懂 TCP 三次握手');
  assert.equal(finalTopic.depth, 'deep');
  assert.match(fs.readFileSync(promptLog, 'utf8'), /【讲解深度要求】[\s\S]*深入/);
  assert.ok(finalTopic.intake && finalTopic.intake.rounds.length === 2);
  assert.ok(finalTopic.learner.startsWith('前端工程师，学过一点计算机网络'));
  assert.match(finalTopic.learner, /【开题摸底】/);
  assert.match(finalTopic.brief, /【开题摸底】/);
  assert.match(finalTopic.brief, /三次握手核心在于双方确认发送与接收序号/);

  // 5. /api/quiz 正常出题
  fs.writeFileSync(modeFile, 'quiz-ok');
  const qOk = await rawReq({
    port, method: 'POST', reqPath: `/${slug}/api/quiz`,
    headers: originHeaders,
    body: JSON.stringify({ qas: [{ q: '什么是 SYN？', summary: '发起握手的同步包' }] }),
  });
  assert.equal(qOk.status, 200);
  const qJson = JSON.parse(qOk.text);
  assert.equal(qJson.title, '握手丢包推演');
  assert.equal(qJson.questions.length, 2);

  // 6. 客户端断连立即终止子进程组，不留孤儿进程
  fs.writeFileSync(modeFile, 'hang');
  const abortReq = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: `/${slug}/api/intake`,
    headers: originHeaders,
  });
  abortReq.on('error', () => {});
  abortReq.write(JSON.stringify({ q: '测试断连清理' }));
  abortReq.end();

  let orphanPid = 0;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(orphanPidFile)) {
      const txt = fs.readFileSync(orphanPidFile, 'utf8').trim();
      if (/^\d+$/.test(txt)) { orphanPid = Number(txt); break; }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(orphanPid > 0, 'fake CLI 应启动孙进程');
  abortReq.destroy();

  let dead = false;
  for (let i = 0; i < 50; i++) {
    if (!isPidAlive(orphanPid)) { dead = true; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(dead, true, '客户端断连后孙进程必须随子进程组被清理');
});
