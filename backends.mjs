// 本机命令行 AI 后端：配置规范化、参数校验、命令拼装、流式输出解析和子进程组管理。
// 支持 claude（Claude Code）、agy（Antigravity）和 codex（Codex）三家 CLI。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

export const BACKENDS = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    cli: 'claude',
    defaultModel: 'opus',
    defaultEffort: 'high',
    models: ['opus', 'sonnet', 'haiku'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  agy: {
    id: 'agy',
    label: 'Antigravity',
    cli: 'agy',
    defaultModel: 'gemini-4-neon-high',
    defaultEffort: 'high',
    models: ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-3.8-flash-high'],
    efforts: ['low', 'medium', 'high'],
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    cli: 'codex',
    defaultModel: '',
    defaultEffort: 'high',
    models: ['', 'gpt-6.1-sol', 'gpt-6.2-sol'],
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
};

const BACKEND_IDS = Object.keys(BACKENDS);
export const VALID_THEMES = ['auto', 'paper', 'ink', 'night'];
const CODEX_SANDBOXES = ['read-only', 'workspace-write'];
const AGY_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const AGY_SYNCABLE_EFFORTS = new Set(['low', 'medium', 'high']);
const MAX_MODEL_LEN = 120;
const MAX_AGY_PROMPT_BYTES = 120000;

// 工具权限配置：[能用的工具, 免询问允许的工具]
const CLAUDE_TOOLS = {
  learn: ['Read,Grep,Glob,WebSearch,WebFetch,Write,Edit', 'WebSearch,WebFetch,Edit(./files/**)'],
  research: ['Read,Grep,Glob,WebSearch,WebFetch', 'WebSearch,WebFetch'],
};
const READ_ANYWHERE = 'Read,Grep,Glob';

// 从 Claude Code 或桌面应用嵌套启动时带的环境变量，传给子进程会引起会话冲突或用错凭据目录
const CLAUDE_SESSION_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT',
];
const AGY_ENV_PREFIXES = ['AGY_', 'ANTIGRAVITY_', 'T3_', 'T3CODE_'];
const AGY_ENV_EXACT = new Set(['GEMINI_HOME', 'ELECTRON_RUN_AS_NODE']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isValidText = (v) => typeof v === 'string' && v.length <= MAX_MODEL_LEN && !/[\r\n\0]/.test(v);

function parseBoolEnv(val) {
  if (typeof val !== 'string') return undefined;
  const s = val.trim().toLowerCase();
  if (s === '1' || s === 'true') return true;
  if (s === '0' || s === 'false') return false;
  return undefined;
}

// 规范化设置（不修改入参），并叠加环境变量覆盖标记
export function normalizeSettings(rawSettings, env = process.env) {
  const raw = isPlainObject(rawSettings) ? rawSettings : {};
  const rb = isPlainObject(raw.backends) ? raw.backends : {};
  const rc = isPlainObject(rb.claude) ? rb.claude : {};
  const ra = isPlainObject(rb.agy) ? rb.agy : {};
  const rx = isPlainObject(rb.codex) ? rb.codex : {};

  const pickModel = (val, def, allowEmpty) => {
    if (!isValidText(val)) return def;
    const t = val.trim();
    if (!t) return allowEmpty ? '' : def;
    return t;
  };
  const pickEffort = (b, val) => (BACKENDS[b].efforts.includes(val) ? val : BACKENDS[b].defaultEffort);

  const out = {
    backend: BACKEND_IDS.includes(raw.backend) ? raw.backend : 'claude',
    readAnywhere: raw.readAnywhere === true,
    theme: VALID_THEMES.includes(raw.theme) ? raw.theme : 'auto',
    backends: {
      claude: {
        model: pickModel(rc.model, BACKENDS.claude.defaultModel, false),
        effort: pickEffort('claude', rc.effort),
      },
      agy: {
        model: pickModel(ra.model, BACKENDS.agy.defaultModel, false),
        effort: pickEffort('agy', ra.effort),
        useAswap: typeof ra.useAswap === 'boolean' ? ra.useAswap : process.platform === 'linux',
        account: isValidText(ra.account) ? ra.account.trim() : '',
        allowWrite: typeof ra.allowWrite === 'boolean' ? ra.allowWrite : false,
      },
      codex: {
        model: pickModel(rx.model, BACKENDS.codex.defaultModel, true),
        effort: pickEffort('codex', rx.effort),
        sandbox: CODEX_SANDBOXES.includes(rx.sandbox) ? rx.sandbox : 'read-only',
      },
    },
    overrides: {},
  };

  const safeEnv = isPlainObject(env) ? env : {};
  const envBackend = typeof safeEnv.VIBE_LEARNING_BACKEND === 'string' ? safeEnv.VIBE_LEARNING_BACKEND.trim() : '';
  if (BACKEND_IDS.includes(envBackend)) {
    out.backend = envBackend;
    out.overrides.backend = true;
  }

  const active = out.backends[out.backend];
  const envModel = safeEnv.VIBE_LEARNING_MODEL;
  if (isValidText(envModel) && envModel.trim()) {
    active.model = envModel.trim();
    out.overrides.model = true;
  }

  const envEffort = typeof safeEnv.VIBE_LEARNING_EFFORT === 'string' ? safeEnv.VIBE_LEARNING_EFFORT.trim() : '';
  if (BACKENDS[out.backend].efforts.includes(envEffort)) {
    active.effort = envEffort;
    out.overrides.effort = true;
  }

  const envAswap = parseBoolEnv(safeEnv.VIBE_LEARNING_AGY_USE_ASWAP);
  if (envAswap !== undefined) out.backends.agy.useAswap = envAswap;

  if (isValidText(safeEnv.VIBE_LEARNING_AGY_ACCOUNT) && safeEnv.VIBE_LEARNING_AGY_ACCOUNT.trim()) {
    out.backends.agy.account = safeEnv.VIBE_LEARNING_AGY_ACCOUNT.trim();
  }

  const envSandbox = typeof safeEnv.VIBE_LEARNING_CODEX_SANDBOX === 'string' ? safeEnv.VIBE_LEARNING_CODEX_SANDBOX.trim() : '';
  if (CODEX_SANDBOXES.includes(envSandbox)) out.backends.codex.sandbox = envSandbox;

  return out;
}

const TOP_KEYS = new Set(['backend', 'readAnywhere', 'theme', 'backends']);
const BACKEND_FIELD_KEYS = {
  claude: new Set(['model', 'effort']),
  agy: new Set(['model', 'effort', 'useAswap', 'account', 'allowWrite']),
  codex: new Set(['model', 'effort', 'sandbox']),
};

// 校验 PUT /api/settings 请求体
export function validateSettingsPatch(body) {
  if (!isPlainObject(body)) return { ok: false, error: '请求体必须是 JSON 对象' };
  for (const k of Object.keys(body)) {
    if (!TOP_KEYS.has(k)) return { ok: false, error: `未知字段：${k}` };
  }

  const patch = {};
  if ('backend' in body) {
    if (!BACKEND_IDS.includes(body.backend)) return { ok: false, error: '未知后端，只能选 claude、agy 或 codex' };
    patch.backend = body.backend;
  }
  if ('readAnywhere' in body) {
    if (typeof body.readAnywhere !== 'boolean') return { ok: false, error: 'readAnywhere 必须是布尔值' };
    patch.readAnywhere = body.readAnywhere;
  }
  if ('theme' in body) {
    if (typeof body.theme !== 'string' || !VALID_THEMES.includes(body.theme)) {
      return { ok: false, error: '未知主题，只能选 auto、paper、ink 或 night' };
    }
    patch.theme = body.theme;
  }

  if ('backends' in body) {
    if (!isPlainObject(body.backends)) return { ok: false, error: 'backends 必须是对象' };
    patch.backends = {};
    for (const [b, cfg] of Object.entries(body.backends)) {
      if (!BACKEND_IDS.includes(b)) return { ok: false, error: `未知后端：${b}` };
      if (!isPlainObject(cfg)) return { ok: false, error: `backends.${b} 必须是对象` };
      for (const fk of Object.keys(cfg)) {
        if (!BACKEND_FIELD_KEYS[b].has(fk)) return { ok: false, error: `后端 ${b} 不支持字段：${fk}` };
      }
      const next = {};
      if ('model' in cfg) {
        if (!isValidText(cfg.model)) return { ok: false, error: `${b}.model 必须是长度不超过 120 的字符串` };
        if (b !== 'codex' && !cfg.model.trim()) return { ok: false, error: `${b}.model 不能为空` };
        next.model = cfg.model.trim();
      }
      if ('effort' in cfg) {
        if (!BACKENDS[b].efforts.includes(cfg.effort)) return { ok: false, error: `${b} 不支持思考力度：${cfg.effort}` };
        next.effort = cfg.effort;
      }
      if (b === 'agy') {
        if ('useAswap' in cfg) {
          if (typeof cfg.useAswap !== 'boolean') return { ok: false, error: 'agy.useAswap 必须是布尔值' };
          next.useAswap = cfg.useAswap;
        }
        if ('allowWrite' in cfg) {
          if (typeof cfg.allowWrite !== 'boolean') return { ok: false, error: 'agy.allowWrite 必须是布尔值' };
          next.allowWrite = cfg.allowWrite;
        }
        if ('account' in cfg) {
          if (!isValidText(cfg.account)) return { ok: false, error: 'agy.account 必须是长度不超过 120 的字符串' };
          next.account = cfg.account.trim();
        }
      }
      if (b === 'codex' && 'sandbox' in cfg) {
        if (!CODEX_SANDBOXES.includes(cfg.sandbox)) return { ok: false, error: 'codex.sandbox 只能是 read-only 或 workspace-write' };
        next.sandbox = cfg.sandbox;
      }
      patch.backends[b] = next;
    }
  }
  return { ok: true, patch };
}

// 将校验过的 patch 合并回原始 settings.json（保留无关字段）
export function mergeSettingsPatch(rawSettings, patch) {
  const base = isPlainObject(rawSettings) ? structuredClone(rawSettings) : {};
  if ('backend' in patch) base.backend = patch.backend;
  if ('readAnywhere' in patch) base.readAnywhere = patch.readAnywhere;
  if ('theme' in patch) base.theme = patch.theme;
  if (!isPlainObject(base.backends)) base.backends = {};
  if (patch.backends) {
    for (const [b, cfg] of Object.entries(patch.backends)) {
      base.backends[b] = { ...(isPlainObject(base.backends[b]) ? base.backends[b] : {}), ...cfg };
    }
  }
  return base;
}

// 在 PATH（及常见用户 bin 目录）中查找可执行文件
export function defaultFindBin(name, env = process.env) {
  const dirs = String(env?.PATH || '').split(path.delimiter).filter(Boolean);
  const home = env?.HOME || process.env.HOME;
  if (home) {
    const localBin = path.join(home, '.local', 'bin');
    if (!dirs.includes(localBin)) dirs.push(localBin);
  }
  for (const dir of dirs) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch { /* 继续找下一个目录 */ }
  }
  return null;
}

// 同步 agy 模型尾部自带的思考力度后缀，只对 low/medium/high 同步以免拼出不存在的模型名
function resolveAgyModelEffort(model, effort) {
  if (!effort) return { model, passEffort: false };
  const m = AGY_SUFFIX_RE.exec(model);
  if (m) {
    if (AGY_SYNCABLE_EFFORTS.has(effort)) return { model: `${m[1]}-${effort}`, passEffort: true };
    return { model, passEffort: m[2] === effort };
  }
  return { model, passEffort: true };
}

// 拼装实际要执行的命令、参数、stdin 和子进程环境变量（纯函数）
export function buildInvocation({
  settings,
  prompt,
  cwd,
  tools = 'learn',
  sourceDirs = [],
  images = [],
  systemPrompt = '',
  narrowPrompt = '',
  env = process.env,
  findBin = defaultFindBin,
}) {
  const norm = normalizeSettings(settings, env);
  const backend = norm.backend;
  const cfg = norm.backends[backend];
  const dirs = Array.isArray(sourceDirs) ? sourceDirs : [];
  const imgPaths = Array.isArray(images) ? images.filter((p) => typeof p === 'string' && p.length > 0) : [];
  const t = CLAUDE_TOOLS[tools];
  const wide = Boolean(t && norm.readAnywhere === true);
  const sysText = systemPrompt + (t && !wide ? narrowPrompt : '');
  const fullPrompt = sysText ? `${sysText}\n\n${prompt}` : String(prompt ?? '');

  if (backend === 'claude') {
    const childEnv = { ...(env || {}) };
    for (const k of CLAUDE_SESSION_ENV) delete childEnv[k];
    const access = !t
      ? []
      : [
          '--allowedTools', wide ? `${READ_ANYWHERE},${t[1]}` : t[1],
          ...dirs.flatMap((d) => ['--add-dir', d]),
          '--permission-mode', 'dontAsk',
        ];
    return {
      backend,
      model: cfg.model,
      effort: cfg.effort,
      cmd: 'claude',
      args: [
        '-p', '--safe-mode', '--tools', t ? t[0] : '', ...access,
        '--strict-mcp-config', '--no-session-persistence',
        '--model', cfg.model, '--effort', cfg.effort,
        '--system-prompt', sysText,
        '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
      ],
      stdin: String(prompt ?? ''),
      env: childEnv,
    };
  }

  if (backend === 'agy') {
    const childEnv = { ...(env || {}) };
    for (const k of Object.keys(childEnv)) {
      if (AGY_ENV_EXACT.has(k) || AGY_ENV_PREFIXES.some((p) => k.startsWith(p))) delete childEnv[k];
    }
    const { model: effectiveModel, passEffort } = resolveAgyModelEffort(cfg.model, cfg.effort);
    const mode = tools === 'learn' && cfg.allowWrite ? 'accept-edits' : 'plan';
    const agyArgs = [
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--model', effectiveModel,
      ...(passEffort ? ['--effort', cfg.effort] : []),
      '--mode', mode,
      ...dirs.flatMap((d) => ['--add-dir', d]),
      '-p', fullPrompt,
    ];
    const aswapBin = cfg.useAswap ? findBin('aswap', childEnv) : null;
    const cmd = aswapBin || 'agy';
    const args = aswapBin
      ? ['run', ...(cfg.account ? [cfg.account] : []), '--no-failover', '--', ...agyArgs]
      : agyArgs;
    return {
      backend,
      model: effectiveModel,
      effort: cfg.effort,
      cmd,
      args,
      stdin: null,
      env: childEnv,
    };
  }

  // codex
  const childEnv = { ...(env || {}) };
  const sandbox = tools === 'learn' && cfg.sandbox === 'workspace-write'
    ? ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true']
    : ['-s', 'read-only'];
  const args = [
    'exec', '--json', '--skip-git-repo-check', '--ephemeral',
    '-C', cwd,
    ...(cfg.model ? ['-m', cfg.model] : []),
    ...(cfg.effort ? ['-c', `model_reasoning_effort="${cfg.effort}"`] : []),
    ...sandbox,
    ...dirs.flatMap((d) => ['--add-dir', d]),
    ...imgPaths.flatMap((p) => ['-i', p]),
    '-',
  ];
  return {
    backend: 'codex',
    model: cfg.model || 'codex-default',
    effort: cfg.effort,
    cmd: 'codex',
    args,
    stdin: fullPrompt,
    env: childEnv,
  };
}

export function toolStatus(name, input) {
  const i = input ?? {};
  const base = (f) => String(f ?? '').split('/').filter(Boolean).pop() ?? '';
  const cut = (v) => { const t = String(v ?? ''); return t.length > 40 ? t.slice(0, 40) + '…' : t; };
  const fileArg = i.file_path || i.path || i.Path || i.AbsolutePath || i.TargetFile;
  const queryArg = i.query || i.Query;
  const patternArg = i.pattern || i.Pattern;
  const urlArg = i.url || i.Url;
  const cmdArg = i.command || i.CommandLine;
  if (name === 'Read' || name === 'read_file' || name === 'view_file') return '在读 ' + base(fileArg);
  if (name === 'Grep' || name === 'grep_search') return '在搜「' + cut(patternArg || queryArg) + '」';
  if (name === 'Glob' || name === 'find_by_name' || name === 'find_files') return '在找文件 ' + cut(patternArg);
  if (name === 'WebSearch' || name === 'web_search' || name === 'search_web') return '在网上搜「' + cut(queryArg) + '」';
  if (name === 'WebFetch' || name === 'web_fetch' || name === 'read_url_content') {
    try { return '在看网页 ' + new URL(urlArg).host; } catch { return '在看网页'; }
  }
  if (name === 'Write' || name === 'Edit' || name === 'write_file' || name === 'edit_file' || name === 'write_to_file' || name === 'replace_file_content') {
    return '在存 ' + base(fileArg);
  }
  if (name === 'command_execution' || name === 'run_command') return '在查资料（' + cut(cmdArg || '执行检查') + '）';
  return '在查资料';
}

export function errorCode(msg) {
  const s = String(msg ?? '');
  if (/not logged in|log ?in|\/login|please sign in|sign in|unauthenticated|unauthorized|auth|credential|api key|401/i.test(s)) return 'session_expired';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|Unable to connect|fetch failed|network|socket hang up|timed? ?out/i.test(s)) return 'network';
  if (/rate.?limit|usage limit|limit reached|quota|exhausted|overloaded|429|529/i.test(s)) return 'rate_limited';
  if (/prompt is too long|too long|context length|E2BIG|exceeds.*limit/i.test(s)) return 'prompt_too_large';
  return 'upstream_error';
}

function extractCodexText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string') return item.text;
  if (Array.isArray(item.content)) {
    return item.content.map((c) => (typeof c === 'string' ? c : (c && typeof c.text === 'string' ? c.text : ''))).join('');
  }
  return '';
}

function isCodexAgentItem(item) {
  return Boolean(item && (item.type === 'agent_message' || item.type === 'AgentMessage'));
}

const AGY_DONE_STATES = new Set(['DONE', 'COMPLETED', 'SUCCEEDED', 'FINISHED', 'ERROR', 'FAILED', 'CANCELLED']);

// 解析不同后端的 stream-json / jsonl 行输出（纯状态机）
export function createStreamParser(backend, { onDelta = () => {}, onStatus = () => {} } = {}) {
  let text = '';
  let terminal = null;
  let lastError = null;
  const itemStreamed = new Map();
  const startedTools = new Set();
  const agyActiveTools = new Set();

  function emitDelta(d) {
    if (!d) return;
    text += d;
    onDelta(d);
  }

  function resetForStatus(msg) {
    text = '';
    itemStreamed.clear();
    onStatus(msg);
  }

  function applyCodexDelta(itemId, delta) {
    if (!delta) return;
    const key = itemId || '__default__';
    itemStreamed.set(key, (itemStreamed.get(key) || '') + delta);
    emitDelta(delta);
  }

  function applyCodexFull(item) {
    const key = item.id || '__default__';
    const full = extractCodexText(item);
    if (!full) return;
    const prev = itemStreamed.get(key) || '';
    if (!prev) {
      itemStreamed.set(key, full);
      emitDelta(full);
    } else if (full.startsWith(prev)) {
      const rem = full.slice(prev.length);
      if (rem) {
        itemStreamed.set(key, full);
        emitDelta(rem);
      }
    } else if (full !== prev) {
      itemStreamed.set(key, full);
      if (text.endsWith(prev)) {
        const nextText = text.slice(0, text.length - prev.length) + full;
        // 触发重置信号让前端同步清空再重放，避免与已渲染内容错位
        onStatus('在整理回答');
        text = '';
        emitDelta(nextText);
      } else {
        const sep = text && !text.endsWith('\n') ? '\n' : '';
        emitDelta(sep + full);
      }
    }
  }

  function feed(line, model) {
    let o;
    try { o = JSON.parse(line); } catch { return null; }
    if (!o || typeof o !== 'object') return null;

    if (backend === 'claude') {
      if (o.type === 'stream_event' && o.event?.type === 'content_block_delta' && o.event.delta?.type === 'text_delta') {
        emitDelta(o.event.delta.text);
      } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
        for (const c of o.message.content) {
          if (c?.type === 'tool_use') resetForStatus(toolStatus(c.name, c.input));
        }
      } else if (o.type === 'result') {
        terminal = (o.is_error || o.subtype !== 'success')
          ? { error: errorCode(o.result ?? o.subtype), backend, message: String(o.result ?? o.subtype ?? '').slice(0, 400), text }
          : { text: typeof o.result === 'string' && o.result ? o.result : text, model, backend };
      }
      return terminal;
    }

    if (backend === 'agy') {
      const ev = o.event || o.type;
      if (ev === 'step_update') {
        const su = isPlainObject(o.step_update) ? o.step_update : o;
        const ti = isPlainObject(su.tool_info) ? su.tool_info : null;
        const tc = ti || su.tool_call || su.tool_use || (su.tool_name ? { name: su.tool_name, input: su.input || su.args } : null);
        const state = String(su.state ?? ti?.state ?? tc?.state ?? '').toUpperCase();
        const toolName = tc ? (tc.name || tc.tool_name || tc.tool || '') : '';
        const params = tc ? (tc.parameters || tc.input || tc.args || tc.arguments || {}) : {};
        const stepKey = su.step_id || su.id || ti?.id || tc?.id || (toolName ? `${toolName}:${JSON.stringify(params)}` : '');
        if (tc && toolName) {
          if (AGY_DONE_STATES.has(state)) {
            if (stepKey) agyActiveTools.delete(stepKey);
          } else if (!stepKey || !agyActiveTools.has(stepKey)) {
            if (stepKey) agyActiveTools.add(stepKey);
            resetForStatus(toolStatus(toolName, params));
          }
        }
        if (typeof su.text_delta === 'string' && su.text_delta) {
          agyActiveTools.clear();
          emitDelta(su.text_delta);
        }
      } else if (ev === 'tool_use' || ev === 'tool_call') {
        resetForStatus(toolStatus(o.name || o.tool_name, o.parameters || o.input || o.args || o.arguments));
      } else if (ev === 'error') {
        const msg = o.error?.message || o.message || (typeof o.error === 'string' ? o.error : '') || 'error';
        lastError = { error: errorCode(msg), backend, message: String(msg).slice(0, 400), text };
      } else if (ev === 'result') {
        const r = isPlainObject(o.result) ? o.result : o;
        const statusStr = String(r.status ?? o.status ?? '').toLowerCase();
        const errFlag = Boolean(o.is_error || r.is_error || statusStr === 'error' || r.error || o.error);
        if (errFlag) {
          const msg = (typeof r.error === 'string' ? r.error : r.error?.message)
            || (typeof o.error === 'string' ? o.error : o.error?.message)
            || r.message || o.message || r.response || 'error';
          terminal = { error: errorCode(msg), backend, message: String(msg).slice(0, 400), text };
        } else {
          const resp = typeof r.response === 'string' ? r.response : (typeof o.result === 'string' ? o.result : '');
          terminal = { text: resp || text, model, backend };
        }
      }
      return terminal;
    }

    // codex
    if (o.type === 'item.agentMessage.delta' || o.type === 'item.agent_message.delta') {
      const delta = typeof o.delta === 'string' ? o.delta : (typeof o.text === 'string' ? o.text : '');
      applyCodexDelta(o.item_id || o.itemId || o.id, delta);
    } else if (o.type === 'item.updated' && o.item) {
      if (isCodexAgentItem(o.item)) {
        if (typeof o.delta === 'string' && o.delta) applyCodexDelta(o.item.id, o.delta);
        else applyCodexFull(o.item);
      }
    } else if (o.type === 'item.started' && o.item) {
      if (o.item.type === 'command_execution' || o.item.type === 'web_search') {
        if (o.item.id) startedTools.add(o.item.id);
        resetForStatus(toolStatus(o.item.type, o.item));
      }
    } else if (o.type === 'item.completed' && o.item) {
      if (isCodexAgentItem(o.item)) applyCodexFull(o.item);
      else if (o.item.type === 'command_execution' || o.item.type === 'web_search') {
        if (!o.item.id || !startedTools.has(o.item.id)) resetForStatus(toolStatus(o.item.type, o.item));
      } else if (o.item.type === 'error') {
        const msg = o.item.message || o.item.error?.message || (typeof o.item.error === 'string' ? o.item.error : '') || 'error';
        lastError = { error: errorCode(msg), backend, message: String(msg).slice(0, 400), text };
      }
    } else if (o.type === 'error' || o.type === 'turn.failed') {
      const msg = o.error?.message || o.message || (typeof o.error === 'string' ? o.error : '') || 'error';
      lastError = { error: errorCode(msg), backend, message: String(msg).slice(0, 400), text };
      if (o.type === 'turn.failed') terminal = lastError;
    } else if (o.type === 'turn.completed') {
      terminal = lastError && !text ? lastError : { text, model, backend };
    }
    return terminal;
  }

  function finalize({ stderr = '', exitCode = 0, model = '' } = {}) {
    if (terminal) return terminal;
    if (lastError && !text) return lastError;
    if (text && (exitCode === 0 || !lastError)) return { text, model, backend };
    const msg = (lastError?.message || stderr || '').trim().slice(-400);
    return { error: lastError?.error || errorCode(msg), backend, message: msg, text };
  }

  return { feed, finalize, getText: () => text };
}

// 启动 CLI 子进程并返回 { done, kill }；POSIX 下放进独立进程组，取消或退出时连带清理子孙进程
export function startAgent({
  prompt,
  cwd,
  tools = 'learn',
  settings = {},
  sourceDirs = [],
  images = [],
  systemPrompt = '',
  narrowPrompt = '',
  env = process.env,
  findBin = defaultFindBin,
  onDelta = () => {},
  onStatus = () => {},
}) {
  const inv = buildInvocation({ settings, prompt, cwd, tools, sourceDirs, images, systemPrompt, narrowPrompt, env, findBin });

  if (inv.stdin === null) {
    const tooLarge = inv.args.some((a) => Buffer.byteLength(String(a), 'utf8') > MAX_AGY_PROMPT_BYTES);
    if (tooLarge) {
      return {
        done: Promise.resolve({ error: 'prompt_too_large', backend: inv.backend, message: '提示词过长，超过命令行参数上限', text: '' }),
        kill: () => {},
      };
    }
  }

  const useDetached = process.platform !== 'win32';
  const child = spawn(inv.cmd, inv.args, {
    cwd,
    env: inv.env,
    stdio: [inv.stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    detached: useDetached,
  });

  let stderr = '';
  let over = false;
  let exited = false;
  let killed = false;
  let killTimer = null;
  let settle;
  const done = new Promise((r) => { settle = r; });

  const parser = createStreamParser(inv.backend, {
    onDelta: (d) => { if (!over) onDelta(d); },
    onStatus: (s) => { if (!over) onStatus(s); },
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

  function clearKillTimer() {
    if (!killTimer) return;
    clearTimeout(killTimer);
    killTimer = null;
  }

  function finish(o) {
    if (over) return;
    over = true;
    rl.close();
    settle(o);
  }

  function isGroupAlive(pid) {
    if (!pid || !useDetached) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      return e?.code !== 'ESRCH';
    }
  }

  function sendTreeSignal(sig) {
    if (!child.pid) return;
    if (useDetached) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch (e) {
        if (e?.code === 'ESRCH') return;
      }
    }
    if (!exited) {
      try { child.kill(sig); } catch { /* 已退出 */ }
    }
  }

  function terminateTree() {
    if (!child.pid) return;
    killed = true;
    sendTreeSignal('SIGTERM');
    if (!killTimer && (useDetached ? isGroupAlive(child.pid) : !exited)) {
      killTimer = setTimeout(() => {
        killTimer = null;
        sendTreeSignal('SIGKILL');
      }, 2000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }
  }

  child.on('error', (e) => {
    exited = true;
    clearKillTimer();
    finish({ error: e.code === 'ENOENT' ? 'no_cli' : 'upstream_error', backend: inv.backend, message: e.message, text: parser.getText() });
  });

  if (child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(inv.stdin);
  }

  child.stderr.on('data', (b) => { stderr = (stderr + b).slice(-4000); });
  rl.on('line', (line) => {
    const doneRes = parser.feed(line, inv.model);
    if (doneRes) finish(doneRes);
  });

  child.on('exit', () => { exited = true; });
  child.on('close', (code) => {
    exited = true;
    if (!killed || !isGroupAlive(child.pid)) clearKillTimer();
    if (!over) {
      if (stderr.trim()) console.error(new Date().toISOString(), `${inv.cmd}：`, stderr.trim().slice(-800));
      finish(parser.finalize({ stderr, exitCode: code ?? 0, model: inv.model }));
    }
    stderr = '';
  });

  return {
    done,
    kill: () => {
      if (!over) finish({ error: 'cancelled', backend: inv.backend, text: parser.getText() });
      terminateTree();
    },
  };
}
