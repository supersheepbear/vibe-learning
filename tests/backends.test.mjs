import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  BACKENDS,
  normalizeSettings,
  validateSettingsPatch,
  mergeSettingsPatch,
  buildInvocation,
  createStreamParser,
  startAgent,
  errorCode,
} from '../backends.mjs';

test('normalizeSettings：默认值、未知后端回退、不修改入参且支持环境变量覆盖', () => {
  const raw = { backend: 'unknown', readAnywhere: true, backends: { codex: { model: '', sandbox: 'bad' } } };
  const snap = structuredClone(raw);
  const norm = normalizeSettings(raw, {});
  assert.deepEqual(raw, snap);
  assert.equal(norm.backend, 'claude');
  assert.equal(norm.readAnywhere, true);
  assert.equal(norm.backends.claude.model, 'opus');
  assert.equal(norm.backends.claude.effort, 'high');
  assert.equal(norm.backends.agy.model, 'gemini-4-neon-high');
  assert.equal(norm.backends.agy.allowWrite, false);
  assert.equal(norm.backends.agy.useAswap, process.platform === 'linux');
  assert.equal(norm.backends.codex.model, '');
  assert.equal(norm.backends.codex.sandbox, 'read-only');
  assert.deepEqual(norm.overrides, {});

  const withEnv = normalizeSettings(
    { backend: 'claude', backends: { agy: { model: 'gemini-4-neon-high', effort: 'high' } } },
    {
      VIBE_LEARNING_BACKEND: 'agy',
      VIBE_LEARNING_MODEL: 'gemini-4-hydrogen-medium',
      VIBE_LEARNING_EFFORT: 'medium',
      VIBE_LEARNING_AGY_USE_ASWAP: '0',
      VIBE_LEARNING_AGY_ACCOUNT: 'acc-1',
      VIBE_LEARNING_CODEX_SANDBOX: 'workspace-write',
    },
  );
  assert.equal(withEnv.backend, 'agy');
  assert.equal(withEnv.backends.agy.model, 'gemini-4-hydrogen-medium');
  assert.equal(withEnv.backends.agy.effort, 'medium');
  assert.equal(withEnv.backends.agy.useAswap, false);
  assert.equal(withEnv.backends.agy.account, 'acc-1');
  assert.equal(withEnv.backends.codex.sandbox, 'workspace-write');
  assert.deepEqual(withEnv.overrides, { backend: true, model: true, effort: true });
});

test('validateSettingsPatch：合法修改通过，非法入参一律拒绝', () => {
  assert.equal(validateSettingsPatch(null).ok, false);
  assert.equal(validateSettingsPatch([]).ok, false);
  assert.equal(validateSettingsPatch({ backend: 'gemini' }).ok, false);
  assert.equal(validateSettingsPatch({ readAnywhere: 'yes' }).ok, false);
  assert.equal(validateSettingsPatch({ extraKey: 1 }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { claude: { model: 123 } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { claude: { model: 'x'.repeat(121) } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { claude: { model: '' } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { claude: { effort: 'turbo' } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { codex: { sandbox: 'danger' } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { agy: { useAswap: 'true' } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { agy: { allowWrite: 1 } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { agy: { effort: 'max' } } }).ok, false);
  assert.equal(validateSettingsPatch({ backends: { agy: { effort: 'xhigh' } } }).ok, false);
  assert.equal(validateSettingsPatch({ model: 'opus' }).ok, false);
  assert.equal(validateSettingsPatch({ effort: 'high' }).ok, false);

  const ok = validateSettingsPatch({
    backend: 'codex',
    backends: {
      codex: { model: '', effort: 'xhigh', sandbox: 'workspace-write' },
      agy: { model: 'gemini-4-neon-high', effort: 'high', useAswap: false, account: 'work', allowWrite: true },
    },
  });
  assert.equal(ok.ok, true);
  const merged = mergeSettingsPatch({ readAnywhere: true, customKeep: 'yes' }, ok.patch);
  assert.equal(merged.readAnywhere, true);
  assert.equal(merged.customKeep, 'yes');
  assert.equal(merged.backend, 'codex');
  assert.equal(merged.backends.codex.sandbox, 'workspace-write');

  // normalizeSettings 对 agy 不支持的 xhigh/max 力度（含环境变量）自动回退到 high，不拼出无效模型名
  const agyNorm = normalizeSettings(
    { backend: 'agy', backends: { agy: { model: 'gemini-4-neon-high', effort: 'max' } } },
    { VIBE_LEARNING_EFFORT: 'max' },
  );
  assert.equal(agyNorm.backends.agy.effort, 'high');
  assert.equal(agyNorm.overrides.effort, undefined);
  const agyInv = buildInvocation({ settings: agyNorm, prompt: 'test', cwd: '/tmp', env: {} });
  assert.equal(agyInv.model, 'gemini-4-neon-high');
});

test('buildInvocation：Claude 保留安全参数与环境隔离', () => {
  const inv = buildInvocation({
    settings: { backend: 'claude', readAnywhere: false },
    prompt: '你好',
    cwd: '/tmp/proj',
    tools: 'learn',
    sourceDirs: ['/tmp/src'],
    systemPrompt: 'SYS',
    narrowPrompt: '\nNARROW',
    env: { PATH: '/usr/bin', CLAUDECODE: '1', CLAUDE_PID: '999', KEEP: 'ok' },
  });
  assert.equal(inv.cmd, 'claude');
  assert.equal(inv.stdin, '你好');
  assert.equal(inv.env.CLAUDECODE, undefined);
  assert.equal(inv.env.CLAUDE_PID, undefined);
  assert.equal(inv.env.KEEP, 'ok');
  assert.ok(inv.args.includes('--safe-mode'));
  assert.ok(inv.args.includes('--strict-mcp-config'));
  assert.ok(inv.args.includes('--no-session-persistence'));
  assert.ok(inv.args.includes('--permission-mode'));
  assert.equal(inv.args[inv.args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(inv.args[inv.args.indexOf('--allowedTools') + 1], 'WebSearch,WebFetch,Edit(./files/**)');
  assert.equal(inv.args[inv.args.indexOf('--add-dir') + 1], '/tmp/src');
  assert.equal(inv.args[inv.args.indexOf('--system-prompt') + 1], 'SYS\nNARROW');
});

test('buildInvocation：Antigravity 清理嵌套环境、同步 effort 后缀、aswap 包装与回退', () => {
  const env = {
    PATH: '/usr/bin',
    AGY_TOKEN: 'secret',
    ANTIGRAVITY_DIR: '/tmp/a',
    T3_SESSION: 'x',
    T3CODE_PORT: '1',
    GEMINI_HOME: '/tmp/g',
    ELECTRON_RUN_AS_NODE: '1',
    HOME: '/home/u',
  };
  const baseOpts = {
    settings: { backend: 'agy', backends: { agy: { model: 'gemini-4-neon-high', effort: 'medium', useAswap: true, account: 'main', allowWrite: false } } },
    prompt: '问题',
    cwd: '/tmp/proj',
    tools: 'learn',
    sourceDirs: ['/tmp/src'],
    systemPrompt: 'SYS',
    narrowPrompt: '\nNARROW',
    env,
  };

  // 有 aswap 时走 aswap run [account] --no-failover -- <agy args>（不重复 agy）
  const withAswap = buildInvocation({ ...baseOpts, findBin: (b) => (b === 'aswap' ? '/home/u/.local/bin/aswap' : null) });
  assert.equal(withAswap.cmd, '/home/u/.local/bin/aswap');
  assert.deepEqual(withAswap.args.slice(0, 4), ['run', 'main', '--no-failover', '--']);
  assert.equal(withAswap.args[4], '--output-format');
  assert.ok(!withAswap.args.slice(4).includes('agy'));
  assert.equal(withAswap.args[withAswap.args.indexOf('--model') + 1], 'gemini-4-neon-medium');
  assert.equal(withAswap.args[withAswap.args.indexOf('--effort') + 1], 'medium');
  assert.equal(withAswap.args[withAswap.args.indexOf('--mode') + 1], 'plan');
  assert.equal(withAswap.args[withAswap.args.indexOf('-p') + 1], 'SYS\nNARROW\n\n问题');
  assert.equal(withAswap.stdin, null);
  for (const k of ['AGY_TOKEN', 'ANTIGRAVITY_DIR', 'T3_SESSION', 'T3CODE_PORT', 'GEMINI_HOME', 'ELECTRON_RUN_AS_NODE']) {
    assert.equal(withAswap.env[k], undefined);
  }
  assert.equal(withAswap.env.HOME, '/home/u');

  // 找不到 aswap 时自动退回裸调 agy；allowWrite: true 在 learn 下用 accept-edits
  const fallback = buildInvocation({
    ...baseOpts,
    settings: { backend: 'agy', backends: { agy: { model: 'gemini-4-neon-high', effort: 'high', useAswap: true, allowWrite: true } } },
    findBin: () => null,
  });
  assert.equal(fallback.cmd, 'agy');
  assert.equal(fallback.args[fallback.args.indexOf('--mode') + 1], 'accept-edits');
});

test('buildInvocation：Codex 默认只读、不传 --ignore-user-config、空模型省略 -m', () => {
  const ro = buildInvocation({
    settings: { backend: 'codex', backends: { codex: { model: '', effort: 'high', sandbox: 'read-only' } } },
    prompt: '解释原理',
    cwd: '/tmp/proj',
    tools: 'learn',
    sourceDirs: ['/tmp/src'],
    systemPrompt: 'SYS',
    narrowPrompt: '\nNARROW',
    env: { PATH: '/usr/bin' },
  });
  assert.equal(ro.cmd, 'codex');
  assert.deepEqual(ro.args.slice(0, 6), ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '-C', '/tmp/proj']);
  assert.ok(!ro.args.includes('-m'));
  assert.ok(!ro.args.includes('--ignore-user-config'));
  assert.equal(ro.args[ro.args.indexOf('-s') + 1], 'read-only');
  assert.equal(ro.args[ro.args.indexOf('--add-dir') + 1], '/tmp/src');
  assert.equal(ro.args[ro.args.length - 1], '-');
  assert.equal(ro.stdin, 'SYS\nNARROW\n\n解释原理');

  // 显式 workspace-write 且 learn 才放开 workspace-write + network_access=true；research 仍只读
  const wwLearn = buildInvocation({
    settings: { backend: 'codex', backends: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh', sandbox: 'workspace-write' } } },
    prompt: '写文件',
    cwd: '/tmp/proj',
    tools: 'learn',
  });
  assert.equal(wwLearn.args[wwLearn.args.indexOf('-m') + 1], 'gpt-6.1-sol');
  assert.equal(wwLearn.args[wwLearn.args.indexOf('-s') + 1], 'workspace-write');
  assert.ok(wwLearn.args.includes('sandbox_workspace_write.network_access=true'));

  const wwResearch = buildInvocation({
    settings: { backend: 'codex', backends: { codex: { model: 'gpt-6.1-sol', effort: 'high', sandbox: 'workspace-write' } } },
    prompt: '开题',
    cwd: '/tmp/proj',
    tools: 'research',
  });
  assert.equal(wwResearch.args[wwResearch.args.indexOf('-s') + 1], 'read-only');
});

test('createStreamParser：三家流式解析、工具状态与 Codex 增量去重', () => {
  // Claude
  const clDeltas = [];
  const clStatuses = [];
  const cl = createStreamParser('claude', { onDelta: (d) => clDeltas.push(d), onStatus: (s) => clStatuses.push(s) });
  cl.feed(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '旧字' } } }), 'opus');
  cl.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'tcp' } }] } }), 'opus');
  cl.feed(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '新答' } } }), 'opus');
  const clDone = cl.feed(JSON.stringify({ type: 'result', subtype: 'success', result: '新答' }), 'opus');
  assert.deepEqual(clDeltas, ['旧字', '新答']);
  assert.deepEqual(clStatuses, ['在网上搜「tcp」']);
  assert.equal(clDone.text, '新答');

  // Antigravity：真实 event 格式（init / step_update.tool_info / DONE 不清空正文 / text_delta / result SUCCESS & ERROR）
  const agDeltas = [];
  const agStatuses = [];
  const ag = createStreamParser('agy', { onDelta: (d) => agDeltas.push(d), onStatus: (s) => agStatuses.push(s) });
  ag.feed(JSON.stringify({ event: 'init', session_id: 's1' }), 'gemini-4-neon-high');
  ag.feed(JSON.stringify({ event: 'step_update', step_update: { step_id: 'st-1', state: 'RUNNING', tool_info: { name: 'read_file', parameters: { Path: '/a/b.md' } } } }), 'gemini-4-neon-high');
  ag.feed(JSON.stringify({ event: 'step_update', step_update: { step_id: 'st-1', state: 'RUNNING', tool_info: { name: 'read_file', parameters: { Path: '/a/b.md' } } } }), 'gemini-4-neon-high');
  ag.feed(JSON.stringify({ event: 'step_update', step_update: { step_id: 'st-1', state: 'DONE', tool_info: { name: 'read_file', parameters: { Path: '/a/b.md' } } } }), 'gemini-4-neon-high');
  ag.feed(JSON.stringify({ event: 'step_update', step_update: { text_delta: '第一段' } }), 'gemini-4-neon-high');
  ag.feed(JSON.stringify({ event: 'step_update', step_update: { text_delta: '第二段' } }), 'gemini-4-neon-high');
  // DONE 更新不应再次触发 onStatus 清空前面收到的正文
  ag.feed(JSON.stringify({ event: 'step_update', step_update: { step_id: 'st-2', state: 'DONE', tool_info: { name: 'search_web', parameters: { Query: 'ignored' } } } }), 'gemini-4-neon-high');
  const agDone = ag.feed(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '第一段第二段' } }), 'gemini-4-neon-high');
  assert.deepEqual(agDeltas, ['第一段', '第二段']);
  assert.deepEqual(agStatuses, ['在读 b.md']);
  assert.equal(ag.getText(), '第一段第二段');
  assert.equal(agDone.text, '第一段第二段');

  const agErr = createStreamParser('agy');
  const agErrRes = agErr.feed(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'Please sign in first' } }), 'gemini-4-neon-high');
  assert.equal(agErrRes.error, 'session_expired');

  const agErrResp = createStreamParser('agy');
  const agErrRespRes = agErrResp.feed(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: 'quota exhausted 429' } }), 'gemini-4-neon-high');
  assert.equal(agErrRespRes.error, 'rate_limited');
  assert.match(agErrRespRes.message, /429/);

  // Codex：增量 + item.updated + item.completed 不重复输出
  const cxDeltas = [];
  const cxStatuses = [];
  const cx = createStreamParser('codex', { onDelta: (d) => cxDeltas.push(d), onStatus: (s) => cxStatuses.push(s) });
  cx.feed(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'web_search', query: 'http3' } }), '');
  cx.feed(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'web_search', query: 'http3' } }), '');
  cx.feed(JSON.stringify({ type: 'item.agentMessage.delta', item_id: 'm1', delta: '前半' }), '');
  cx.feed(JSON.stringify({ type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: '前半中间' } }), '');
  cx.feed(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'AgentMessage', content: [{ type: 'output_text', text: '前半中间结尾' }] } }), '');
  // 没有先推增量的消息在 item.completed 时照常推出
  cx.feed(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '\n第二段' } }), '');
  const cxDone = cx.feed(JSON.stringify({ type: 'turn.completed' }), 'codex-default');
  assert.deepEqual(cxStatuses, ['在网上搜「http3」']);
  assert.deepEqual(cxDeltas, ['前半', '中间', '结尾', '\n第二段']);
  assert.equal(cxDone.text, '前半中间结尾\n第二段');

  // Codex：item.completed 里 item.type === 'error' 被准确捕获并分类
  const cxItemErr = createStreamParser('codex');
  cxItemErr.feed(JSON.stringify({ type: 'item.completed', item: { id: 'e1', type: 'error', message: 'rate limit reached 429' } }), '');
  const cxItemErrFin = cxItemErr.finalize({ stderr: '', exitCode: 1, model: 'codex-default' });
  assert.equal(cxItemErrFin.error, 'rate_limited');
  assert.equal(cxItemErrFin.message, 'rate limit reached 429');

  // Codex：applyCodexFull 不一致时，尾部局部替换触发重置重放，非尾部时安全追加而不破坏前文
  let rendered = '';
  let resets = 0;
  const cxPatch = createStreamParser('codex', {
    onDelta: (d) => { rendered += d; },
    onStatus: () => { resets++; rendered = ''; },
  });
  cxPatch.feed(JSON.stringify({ type: 'item.agentMessage.delta', item_id: 'a1', delta: '第一段' }), '');
  cxPatch.feed(JSON.stringify({ type: 'item.agentMessage.delta', item_id: 'a2', delta: '\n草稿' }), '');
  cxPatch.feed(JSON.stringify({ type: 'item.completed', item: { id: 'a2', type: 'agent_message', text: '\n修正版' } }), '');
  assert.equal(resets, 1);
  assert.equal(rendered, '第一段\n修正版');
  assert.equal(cxPatch.getText(), '第一段\n修正版');
  cxPatch.feed(JSON.stringify({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: '补充前段' } }), '');
  assert.equal(rendered, '第一段\n修正版\n补充前段');
  assert.equal(cxPatch.getText(), '第一段\n修正版\n补充前段');

  // Codex turn.failed
  const cxFail = createStreamParser('codex');
  cxFail.feed(JSON.stringify({ type: 'error', message: 'rate limit reached 429' }), '');
  const cxFailRes = cxFail.feed(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit reached 429' } }), '');
  assert.equal(cxFailRes.error, 'rate_limited');
});

test('errorCode 分类覆盖三家报错文案', () => {
  assert.equal(errorCode('Please sign in with agy'), 'session_expired');
  assert.equal(errorCode('HTTP 401 Unauthorized'), 'session_expired');
  assert.equal(errorCode('quota exhausted 429'), 'rate_limited');
  assert.equal(errorCode('ECONNRESET socket hang up'), 'network');
  assert.equal(errorCode('context length exceeded'), 'prompt_too_large');
});

test('startAgent：缺失 CLI 返回 no_cli；agy 超长提示词直接拦截不触发 E2BIG', async () => {
  const noCli = await startAgent({
    prompt: 'hello',
    cwd: os.tmpdir(),
    settings: { backend: 'codex' },
    env: { PATH: '/nonexistent-dir-only' },
  }).done;
  assert.equal(noCli.error, 'no_cli');
  assert.equal(noCli.backend, 'codex');

  const big = await startAgent({
    prompt: '测'.repeat(45000),
    cwd: os.tmpdir(),
    settings: { backend: 'agy', backends: { agy: { useAswap: false } } },
    env: { PATH: '/usr/bin' },
  }).done;
  assert.equal(big.error, 'prompt_too_large');
  assert.equal(big.backend, 'agy');
});

test('startAgent：POSIX 下取消或断开时连带杀死整个子进程组，不留孤儿进程', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-pgid-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pidFile = path.join(tmp, 'child.pid');
  const fakeBin = path.join(tmp, 'claude');
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));
console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } } }));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  let gotPartial = false;
  const run = startAgent({
    prompt: 'hi',
    cwd: tmp,
    settings: { backend: 'claude' },
    env: { ...process.env, PATH: `${tmp}:${process.env.PATH || ''}` },
    onDelta: () => { gotPartial = true; },
  });

  for (let i = 0; i < 60 && (!fs.existsSync(pidFile) || !gotPartial); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(gotPartial, true);
  assert.equal(fs.existsSync(pidFile), true);
  const bgPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(bgPid > 0);

  run.kill();
  const res = await run.done;
  assert.equal(res.error, 'cancelled');

  let alive = true;
  for (let i = 0; i < 30; i++) {
    try {
      process.kill(bgPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch (e) {
      if (e.code === 'ESRCH') { alive = false; break; }
    }
  }
  assert.equal(alive, false, '子孙进程应随进程组一起被清理');
});

test('startAgent：直属子进程收到 SIGTERM 立即退出但孙子进程屏蔽 SIGTERM 时，2 秒 SIGKILL 兜底仍清理干净', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-pgid-sigkill-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pidFile = path.join(tmp, 'grandchild.pid');
  const readyFile = path.join(tmp, 'grandchild.ready');
  const fakeBin = path.join(tmp, 'claude');
  const bgScript = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(readyFile)}, '1'); setInterval(() => {}, 1000);`;
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const bg = spawn(process.execPath, ['-e', ${JSON.stringify(bgScript)}], { stdio: 'inherit' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));
console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } } }));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  let gotPartial = false;
  const run = startAgent({
    prompt: 'hi',
    cwd: tmp,
    settings: { backend: 'claude' },
    env: { ...process.env, PATH: `${tmp}:${process.env.PATH || ''}` },
    onDelta: () => { gotPartial = true; },
  });

  for (let i = 0; i < 60 && (!fs.existsSync(pidFile) || !fs.existsSync(readyFile) || !gotPartial); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(gotPartial, true);
  assert.equal(fs.existsSync(readyFile), true);
  const bgPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(bgPid > 0);

  run.kill();
  const res = await run.done;
  assert.equal(res.error, 'cancelled');

  // 直属子进程收到 SIGTERM 退出后，孙子进程此时仍应存活，直到 2 秒后 SIGKILL 兜底将其杀死
  await new Promise((r) => setTimeout(r, 150));
  assert.doesNotThrow(() => process.kill(bgPid, 0), '屏蔽 SIGTERM 的孙子进程在 2 秒兜底前应仍在运行');

  let alive = true;
  for (let i = 0; i < 80; i++) {
    try {
      process.kill(bgPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch (e) {
      if (e.code === 'ESRCH') { alive = false; break; }
    }
  }
  assert.equal(alive, false, '直属子进程先退出后，2 秒 SIGKILL 兜底应清理屏蔽 SIGTERM 的孙子进程');
});

function rawRequest({ port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('serve.mjs HTTP：Host/Origin 白名单（含 HTTP+HTTPS）与 GET/PUT /api/settings', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-http-test-'));
  const slug = 'demo-topic';
  fs.mkdirSync(path.join(home, slug), { recursive: true });
  fs.writeFileSync(
    path.join(home, slug, 'topic.json'),
    JSON.stringify({ schema: 2, slug, title: '测试项目', learner: '测试', createdAt: '2026-11-27T00:00:00.000Z' }),
  );
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ readAnywhere: true }));

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const child = spawn(process.execPath, ['serve.mjs', 'run'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: home,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_HOST: '127.0.0.1',
      VIBE_LEARNING_ALLOWED_HOSTS: `mybox.ts.net,100.64.0.1:${port}`,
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
  });

  for (let i = 0; i < 60; i++) {
    try {
      const r = await rawRequest({ port, reqPath: '/__vl', headers: { Host: `127.0.0.1:${port}` } });
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  // Host 白名单校验
  const badHost = await rawRequest({ port, reqPath: '/api/settings', headers: { Host: `evil.com:${port}` } });
  assert.equal(badHost.status, 403);

  const okTailscaleHost = await rawRequest({ port, reqPath: '/api/settings', headers: { Host: 'mybox.ts.net' } });
  assert.equal(okTailscaleHost.status, 200);
  const parsed = JSON.parse(okTailscaleHost.text);
  assert.equal(parsed.settings.backend, 'claude');
  assert.equal(parsed.settings.readAnywhere, true);
  assert.ok(parsed.backends.agy && parsed.backends.codex);

  const slugGet = await rawRequest({ port, reqPath: `/${slug}/api/settings`, headers: { Host: `localhost:${port}` } });
  assert.equal(slugGet.status, 200);

  const homeGet = await rawRequest({ port, reqPath: '/api/home', headers: { Host: `100.64.0.1:${port}` } });
  assert.equal(homeGet.status, 200);
  assert.equal(JSON.parse(homeGet.text).settings.backend, 'claude');

  // Origin 白名单校验（HTTPS + HTTP）
  const badOrigin = await rawRequest({
    port,
    method: 'PUT',
    reqPath: '/api/settings',
    headers: { Host: 'mybox.ts.net', Origin: 'https://evil.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ backend: 'agy' }),
  });
  assert.equal(badOrigin.status, 403);

  // 非法参数返回 400 且不改写磁盘
  const badPatch = await rawRequest({
    port,
    method: 'PUT',
    reqPath: '/api/settings',
    headers: { Host: 'mybox.ts.net', Origin: 'https://mybox.ts.net', 'Content-Type': 'application/json' },
    body: JSON.stringify({ backend: 'unknown' }),
  });
  assert.equal(badPatch.status, 400);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).backend, undefined);

  // 合法 PUT 合并写入并保留 readAnywhere
  const goodPut = await rawRequest({
    port,
    method: 'PUT',
    reqPath: `/${slug}/api/settings`,
    headers: { Host: `100.64.0.1:${port}`, Origin: `https://100.64.0.1:${port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      backend: 'agy',
      backends: { agy: { model: 'gemini-4-hydrogen-high', effort: 'medium', useAswap: false, allowWrite: true } },
    }),
  });
  assert.equal(goodPut.status, 200);
  const putBody = JSON.parse(goodPut.text);
  assert.equal(putBody.ok, true);
  assert.equal(putBody.settings.backend, 'agy');
  assert.equal(putBody.settings.readAnywhere, true);
  assert.equal(putBody.settings.backends.agy.allowWrite, true);
  assert.equal(putBody.settings.backends.agy.useAswap, false);
  const disk = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
  assert.equal(disk.readAnywhere, true);
  assert.equal(disk.backend, 'agy');
  assert.equal(BACKENDS.agy.id, 'agy');
});
