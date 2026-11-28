/**
 * dsh-longtask-guard
 *
 * 长任务上下文护栏：
 * 1) 上下文外化：会话消息总量超阈值时，在 agent/pre-step 把早期超长消息正文
 *    收缩成一行索引，原文归档到项目 `.dsh-task/archive/`。
 * 2) 退化兜底：监听 session/event，assistant 消息里「正文为空、分析全在
 *    reasoning」的回合把 reasoning 落盘，并登记一条「待注入摘要」。下一次
 *    agent/pre-step 时把摘要作为上下文消息注入请求，让模型接着那份分析往下走。
 *
 *    为什么不在 turn 结束后补发一条 assistant 消息：assistant/message 是 surface
 *    事件，dsh-session 的 requireStep() 只认当前打开的 turn/step，turn/end 之后
 *    补发会抛「does not match an open turn and step」，整个会话随后加载失败
 *    （2026-11-28 已实测写坏三个会话）。而 turn 内又没有可用的异步窗口：
 *    dsh-agent-loop 在无 tool-call 时同步 return，finally 里同步写 step/end，
 *    且 dsh-session 的 append 在 publication 期间 reenter 会直接抛错。
 *    结论：插件唯一合法的「补充」通道是 agent/pre-step 改写请求消息数组。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'longtask-guard';
// 只监听 agent/pre-step 事件，不调用 agents 服务，所以不必声明 inject: ['agents']；
// 声明了反而会等一个用不到的服务，拖慢插件加载。
export const inject = ['tools'];

const DEFAULTS = {
  enabled: true,
  // 1M token 窗口约合 400 万字符；60 万字符（约 15 万 token）时开始外化，
  // 既留足余量，又不至于每轮都动消息、白白失效一次 prompt 缓存。
  externalizeAtChars: 600000,
  keepRecentMessages: 40,
  archiveDir: '.dsh-task/archive',
  minMessageChars: 1200,
  cooldownMessages: 60,
  captureReasoning: true,
  minReasoningChars: 400,
  minTextChars: 20,
  reasoningDir: '.dsh-task/reasoning',
  appendSummary: true,
  // appendSummary 是新名字 injectNextStep 的旧开关：开启时在下一轮 pre-step
  // 把摘要注入请求，不再往会话里追加事件。
  injectNextStep: true,
  // 补发消息会进入对话历史，摘录太长会污染下一轮上下文；800 字符够看出在讲什么。
  summaryExcerptChars: 800,
};

const MARK = '[ctx-externalized]';

// 早期测试脚本曾把这组值写进状态文件，导致默认值被永久污染（所有会话读到 30000/8）。
// 读到这组组合就当作测试残留忽略，保留用户真正自己改过的配置。
const LEGACY_TEST_STATE = {
  externalizeAtChars: 30000,
  keepRecentMessages: 8,
  minMessageChars: 500,
  minReasoningChars: 100,
};

function dshHome() {
  return process.env.DSH_HOME || process.env.DSH_PROFILE_DIR || path.join(process.cwd(), '.dsh');
}

function stateFile() {
  return path.join(dshHome(), 'data', 'longtask-guard.json');
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function loadState(config = {}) {
  const state = {
    ...DEFAULTS,
    stats: { runs: 0, shrunkMessages: 0, savedChars: 0, last: null, rescued: 0, lastRescue: null },
    lastArchiveAt: 0,
    // 待注入摘要：sessionId → { turn, file, text, chars, at }。
    // 随状态文件持久化，进程重启后下一次 pre-step 仍能把内容补进请求。
    pendingInject: {},
  };
  for (const key of Object.keys(DEFAULTS)) {
    if (config[key] !== undefined) state[key] = config[key];
  }
  const saved = readJsonSafe(stateFile());
  if (saved && typeof saved === 'object') {
    const polluted =
      saved.externalizeAtChars === LEGACY_TEST_STATE.externalizeAtChars &&
      saved.keepRecentMessages === LEGACY_TEST_STATE.keepRecentMessages;
    for (const key of Object.keys(DEFAULTS)) {
      if (saved[key] === undefined) continue;
      if (polluted && LEGACY_TEST_STATE[key] !== undefined) continue;
      state[key] = saved[key];
    }
    if (saved.stats) {
      state.stats = { ...state.stats, ...saved.stats };
      if (polluted && state.stats.last && String(state.stats.last.archive || '').includes('longtask-guard-test')) {
        state.stats.runs = 0;
        state.stats.shrunkMessages = 0;
        state.stats.savedChars = 0;
        state.stats.last = null;
        state.lastArchiveAt = 0;
      }
    }
    if (typeof saved.lastArchiveAt === 'number' && !polluted) state.lastArchiveAt = saved.lastArchiveAt;
    if (saved.pendingInject && typeof saved.pendingInject === 'object' && !Array.isArray(saved.pendingInject)) {
      state.pendingInject = saved.pendingInject;
    }
  }
  return state;
}

function saveState(state) {
  const file = stateFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { stats, lastArchiveAt, ...rest } = state;
    fs.writeFileSync(file, JSON.stringify({ ...rest, stats, lastArchiveAt }, null, 2), 'utf8');
  } catch {
    /* 持久化失败不影响主流程 */
  }
}

function textOf(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text === 'string') out += block.text;
      else if (block.type === 'text' && typeof block.value === 'string') out += block.value;
    }
    return out;
  }
  if (typeof message.text === 'string') return message.text;
  return '';
}

/** 把一条 assistant 消息拆成正文与 reasoning。 */
function splitAssistant(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  let text = '';
  let reasoning = '';
  let toolCalls = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'reasoning') reasoning += String(block.text || '');
    else if (block.type === 'text') text += String(block.text || '');
    else if (block.type === 'tool-call') toolCalls += 1;
  }
  return { text, reasoning, toolCalls };
}

function roleOf(message) {
  if (!message) return '';
  if (typeof message.role === 'string') return message.role;
  const kind = message.source && message.source.kind;
  return typeof kind === 'string' ? kind : '';
}

function shrinkMessage(message, summaryLine) {
  const content = message.content;
  if (typeof content === 'string' || !Array.isArray(content)) {
    return { ...message, content: summaryLine };
  }
  let replaced = false;
  const next = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const isText = typeof block.text === 'string' || block.type === 'text';
    if (isText && !replaced) {
      next.push({ ...block, text: summaryLine });
      replaced = true;
    } else if (!isText) {
      next.push(block);
    }
  }
  if (!replaced) next.unshift({ type: 'text', text: summaryLine });
  return { ...message, content: next };
}

function firstLine(text, max = 140) {
  return (
    String(text || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max) || '(空)'
  );
}

function countChars(messages) {
  let total = 0;
  for (const m of messages) total += textOf(m).length;
  return total;
}

function sessionTag(payload) {
  const agent = (payload && payload.agent) || {};
  const id =
    (agent.session && agent.session.id) ||
    agent.sessionId ||
    agent.id ||
    (payload && payload.sessionId) ||
    'session';
  return String(id).slice(0, 24);
}

function usableRoot(dir) {
  if (typeof dir !== 'string' || dir.length === 0) return null;
  const profileDir = process.env.DSH_PROFILE_DIR;
  // profile 目录只是 DSH 的配置目录，不是用户项目；落在这里会变成孤儿归档。
  if (profileDir && path.resolve(dir) === path.resolve(profileDir)) return null;
  return dir;
}

/**
 * 取 agent 的 cwd（会话所在工作目录）。
 * `Agent` 的公开接口只有 `{ id }`，所以按从直觉到兜底挨个试，最后用 workspaceRegistry 的
 * sessionIds 反查；都拿不到就返回空串，由调用方决定兜底到哪。
 */
function agentCwd(ctx, agent) {
  const attempts = [
    () => agent?.session?.header?.cwd,
    () => agent?.session?.cwd,
    () => agent?.ctx?.session?.header?.cwd,
    () => agent?.ctx?.get?.('session')?.header?.cwd,
    () => {
      const wd = agent?.ctx?.get?.('workingDirectory') ?? ctx.get('workingDirectory');
      const session = agent?.session ?? agent?.ctx?.get?.('session');
      return session ? wd?.get?.(session) : undefined;
    },
  ];
  for (const attempt of attempts) {
    try {
      const value = attempt();
      if (typeof value === 'string' && value) return value;
    } catch {
      /* 下一个 */
    }
  }
  try {
    const registry = ctx.get('workspaceRegistry');
    const id = agent?.id;
    for (const ws of registry?.list?.() ?? []) {
      if (Array.isArray(ws?.sessionIds) && id && ws.sessionIds.includes(id)) {
        if (typeof ws.path === 'string' && ws.path) return ws.path;
      }
    }
  } catch {
    /* 放弃 */
  }
  return '';
}

function workingDir(ctx, payload) {
  const agent = (payload && payload.agent) || {};
  const fromAgent = usableRoot(agentCwd(ctx, agent));
  if (fromAgent) return fromAgent;
  const candidates = [
    agent.cwd,
    agent.workdir,
    agent.workspace && agent.workspace.path,
    agent.workspace && agent.workspace.root,
    agent.session && agent.session.cwd,
  ];
  for (const c of candidates) {
    const root = usableRoot(c);
    if (root) return root;
  }
  // 实在拿不到会话目录时退回 DSH_HOME，绝不写进 profile。
  return dshHome();
}

function shrinkMessages(ctx, state, messages, payload) {
  const keepFrom = Math.max(0, messages.length - state.keepRecentMessages);
  const tag = sessionTag(payload);
  const root = workingDir(ctx, payload);
  const dir = path.isAbsolute(state.archiveDir) ? state.archiveDir : path.join(root, state.archiveDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveFile = path.join(dir, `ctx-${tag}-${stamp}.md`);

  const out = [];
  const archived = [];
  let shrunkCount = 0;
  let savedChars = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (i >= keepFrom) {
      out.push(message);
      continue;
    }
    const role = roleOf(message);
    const text = textOf(message);
    if (role === 'user' || text.length < state.minMessageChars) {
      out.push(message);
      continue;
    }
    const summary = `${MARK} #${i + 1} ${firstLine(text)}｜全文 ${text.length} 字符：${archiveFile}`;
    if (summary.length >= text.length) {
      out.push(message);
      continue;
    }
    archived.push({ index: i + 1, role: role || 'unknown', text });
    out.push(shrinkMessage(message, summary));
    shrunkCount += 1;
    savedChars += text.length - summary.length;
  }

  if (shrunkCount === 0) {
    return { messages, changed: false, shrunkCount: 0, savedChars: 0, archiveFile: null };
  }

  try {
    fs.mkdirSync(dir, { recursive: true });
    const header = [
      `# 上下文外化归档`,
      ``,
      `- 会话：${tag}`,
      `- 时间：${new Date().toISOString()}`,
      `- 归档消息：${shrunkCount} 条`,
      `- 说明：这些消息在原会话里已被收缩为一行索引，需要细节时读取本文件。`,
      ``,
    ].join('\n');
    const body = archived.map((item) => `## #${item.index} ${item.role}\n\n${item.text}\n`).join('\n---\n\n');
    fs.writeFileSync(archiveFile, header + body, 'utf8');
  } catch {
    return { messages, changed: false, shrunkCount: 0, savedChars: 0, archiveFile: null };
  }

  return { messages: out, changed: true, shrunkCount, savedChars, archiveFile };
}

function sessionIdOf(session) {
  if (!session) return 'session';
  if (typeof session === 'string') return session;
  if (typeof session.id === 'string' && session.id) return session.id;
  return 'session';
}

function sessionCwd(ctx, session) {
  const candidates = [
    session && session.header && session.header.cwd,
    session && session.cwd,
    session && session.workspace && session.workspace.path,
  ];
  for (const c of candidates) {
    const root = usableRoot(c);
    if (root) return root;
  }
  try {
    const wd = ctx.get('workingDirectory');
    const value = wd && wd.get ? wd.get(session) : undefined;
    const root = usableRoot(value);
    if (root) return root;
  } catch {
    /* 下一个 */
  }
  try {
    const registry = ctx.get('workspaceRegistry');
    const id = session && session.id;
    for (const ws of registry?.list?.() ?? []) {
      if (Array.isArray(ws?.sessionIds) && id && ws.sessionIds.includes(id)) {
        const root = usableRoot(ws.path);
        if (root) return root;
      }
    }
  } catch {
    /* 放弃 */
  }
  return dshHome();
}

function escapeSummary(text) {
  // 只做必要的截断，不改内容语义。
  return String(text || '').trim();
}

export function apply(ctx, config = {}) {
  const state = loadState(config);
  let lastArchiveMessageCount = 0;

  // ---- 1. 上下文外化 ----
  try {
    ctx.effect(() => {
      const off = ctx.on(
        'agent/pre-step',
        async (payload, next) => {
          let decision;
          try {
            decision = typeof next === 'function' ? await next() : payload;
          } catch {
            return undefined;
          }
          try {
            if (!decision || decision.kind === 'reject') return decision;
            if (!state.enabled) return decision;
            const messages = Array.isArray(decision.messages) ? decision.messages : payload && payload.messages;
            if (!Array.isArray(messages) || messages.length <= state.keepRecentMessages) return decision;

            const total = countChars(messages);
            if (total <= state.externalizeAtChars) return decision;
            if (lastArchiveMessageCount > 0 && messages.length - lastArchiveMessageCount < state.cooldownMessages) {
              return decision;
            }

            const result = shrinkMessages(ctx, state, messages, payload);
            if (!result.changed) return decision;

            lastArchiveMessageCount = messages.length;
            state.lastArchiveAt = Date.now();
            state.stats.runs += 1;
            state.stats.shrunkMessages += result.shrunkCount;
            state.stats.savedChars += result.savedChars;
            state.stats.last = {
              at: new Date().toISOString(),
              archive: result.archiveFile,
              shrunk: result.shrunkCount,
              savedChars: result.savedChars,
              totalBefore: total,
            };
            saveState(state);
            return { ...decision, messages: result.messages };
          } catch {
            return decision;
          }
        },
        { global: true, prepend: true },
      );
      return off;
    });
  } catch {
    /* 无 effect 时忽略 */
  }

  // ---- 2. 退化兜底：reasoning 落盘 + 待注入摘要 ----
  // 判定放在 assistant/message 事件里，按「会话 + 回合」累计正文与 reasoning；
  // 写入会话是禁止的（见文件头），所以这里只归档并登记待注入摘要。
  // 按「会话 + 回合」累计：正文长度决定是否退化，reasoning 原文用于归档。
  // 判定必须看整轮——带 tool-call 的中间 step 正文天然为空，那不代表本轮没有可见输出。
  const turnStats = new Map();
  // 待注入摘要：会话 id → { turn, file, text, chars, at }。
  // 救援的那一轮不可能再写进会话（原因见文件头），留到下一次 pre-step 注入请求。
  // 直接引用 state 上的对象，顺带拿到跨重启的持久化。
  const pendingInject = state.pendingInject;

  function injectEnabled() {
    return state.enabled && state.injectNextStep !== false;
  }

  function turnKey(session, turn) {
    return `${sessionIdOf(session)}|${Number(turn)}`;
  }

  function statsFor(session, turn) {
    const key = turnKey(session, turn);
    let stats = turnStats.get(key);
    if (!stats) {
      stats = { textChars: 0, parts: [] };
      turnStats.set(key, stats);
    }
    return stats;
  }

  function onSessionEvent(session, event) {
    if (!state.enabled || !state.captureReasoning) return;
    const type = event && event.type;
    const data = (event && event.data) || {};
    const id = sessionIdOf(session);

    if (type === 'turn/end') {
      turnStats.delete(turnKey(session, data.turn));
      return;
    }
    if (type !== 'assistant/message') return;

    const source = (data.message && data.message.source) || {};
    // 插件自己补发的那条 assistant 消息不是模型的输出，不能参与统计，否则会自激。
    if (source.provider === 'longtask-guard') return;

    const { text, reasoning, toolCalls } = splitAssistant(data.message);
    const turn = Number(data.turn);
    const step = Number(data.step);
    const stats = statsFor(session, turn);
    stats.textChars += text.trim().length;
    if (reasoning.length > 0) stats.parts.push({ turn, step, reasoning });

    // 带 tool-call 的 step 后面必然还有 step，正文要算进同一轮的总量后再判，
    // 所以只有「回合最后一步」（没有 tool-call）才可能触发救援。
    if (toolCalls > 0) return;
    const turnReasoning = stats.parts.reduce((sum, part) => sum + part.reasoning.length, 0);
    if (stats.textChars >= state.minTextChars) return;
    if (turnReasoning < state.minReasoningChars) return;
    void rescue(session, { turn, step, cursor: { turn, step }, parts: stats.parts.slice(), chars: turnReasoning });
  }

  /** 一轮的 reasoning 可能几十万字符，归档只取尾部：结论总在最后。 */
  function pickTail(parts, limit) {
    const kept = [];
    let used = 0;
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const part = parts[i];
      const remaining = limit - used;
      if (remaining <= 0) break;
      if (part.reasoning.length <= remaining) {
        kept.unshift(part);
        used += part.reasoning.length;
      } else {
        kept.unshift({ turn: part.turn, step: part.step, reasoning: part.reasoning.slice(part.reasoning.length - remaining) });
        used = limit;
        break;
      }
    }
    return kept;
  }

  async function rescue(session, report) {
    const id = sessionIdOf(session);
    const root = sessionCwd(ctx, session);
    const dir = path.isAbsolute(state.reasoningDir)
      ? state.reasoningDir
      : path.join(root, state.reasoningDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `turn-${report.turn}-${stamp}.md`);
    const totalChars = report.chars;
    const parts = pickTail(report.parts, 12000);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const header = [
        `# 退化回合救援归档`,
        ``,
        `- 会话：${id}`,
        `- 时间：${new Date().toISOString()}`,
        `- 回合：t${report.turn}`,
        `- 说明：本轮正文为空，以下内容原本只写在 reasoning 里。`,
        ``,
      ].join('\n');
      const body = parts
        .map((it) => `## t${it.turn} / s${it.step}（${it.reasoning.length} 字符）\n\n${it.reasoning}\n`)
        .join('\n---\n\n');
      fs.writeFileSync(file, header + body, 'utf8');
    } catch {
      return;
    }

    state.stats.rescued += 1;
    state.stats.lastRescue = { at: new Date().toISOString(), file, turns: parts.length, chars: totalChars };
    saveState(state);

    // 摘要不写进会话：turn/end 之后任何 surface 事件都会被 requireStep() 拒绝，
    // 会话会因此加载失败（2026-11-28 实测写坏三个会话）。改为登记到待注入表，
    // 下一次 agent/pre-step 时作为上下文消息注入请求，让模型接着这份分析走。
    if (!injectEnabled()) return;
    const excerpt = parts
      .map((it) => escapeSummary(it.reasoning))
      .join('\n\n')
      .slice(0, state.summaryExcerptChars);
    const note = [
      `[longtask-guard] 上一轮（t${report.turn}）你只输出了 reasoning，正文为空（reasoning 共 ${totalChars} 字符）。`,
      `原始分析已归档到：${file}`,
      ``,
      `—— 以下是那段分析的原文摘录（前 ${Math.min(state.summaryExcerptChars, totalChars)} 字符）——`,
      ``,
      excerpt,
      ``,
      `—— 摘录结束。若用户要的正是这份分析的结论，直接据此继续作答，不要复述摘录本身。`,
    ].join('\n');
    pendingInject[id] = {
      turn: report.turn,
      file,
      text: note,
      chars: totalChars,
      at: new Date().toISOString(),
    };
    // 只保留最近 5 个会话的待注入项，避免状态文件无限增长。
    const keys = Object.keys(pendingInject);
    if (keys.length > 5) {
      keys
        .sort((a, b) => String(pendingInject[a].at || '').localeCompare(String(pendingInject[b].at || '')))
        .slice(0, keys.length - 5)
        .forEach((key) => delete pendingInject[key]);
    }
    state.stats.lastRescue = {
      ...state.stats.lastRescue,
      pendingInject: true,
      injected: false,
      appendError: undefined,
    };
    saveState(state);
  }

  try {
    ctx.effect(() =>
      ctx.on('session/event', (session, event) => {
        try {
          onSessionEvent(session, event);
        } catch {
          /* 事件处理失败不影响会话 */
        }
      }),
    );
  } catch {
    /* 无 session/event 时只保留上下文外化 */
  }

  // ---- 3. 下一轮注入：把待救援摘要作为上下文消息塞进请求 ----
  // 这是插件唯一合法的「补充内容」通道：不写会话事件，只改这一轮要发给模型的消息数组。
  // 注入一次即消费，避免每轮重复占据上下文。
  try {
    ctx.effect(() =>
      ctx.on(
        'agent/pre-step',
        async ({ agent, signal }, next) => {
          const decision = await next();
          if (!decision || decision.kind === 'reject') return decision;
          if (!injectEnabled() || (signal && signal.aborted)) return decision;
          const session = agent && agent.session;
          const sessionId = session ? sessionIdOf(session) : undefined;
          const item = sessionId ? pendingInject[sessionId] : undefined;
          if (!item) return decision;
          delete pendingInject[sessionId];
          state.stats.lastRescue = {
            ...(state.stats.lastRescue || {}),
            injected: true,
            injectedAt: new Date().toISOString(),
            injectedInto: sessionId,
          };
          saveState(state);
          const message = {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: item.text }],
            source: { kind: name },
          };
          return { ...decision, messages: [...decision.messages, message] };
        },
        { global: true },
      ),
    );
  } catch {
    /* 无 agent/pre-step 时只保留归档与状态查询 */
  }

  const ok = (text) => String(text);

  ctx.tools.register({
    name: 'longtask_status',
    description:
      '查看长任务护栏状态：阈值、保留窗口、归档目录，以及本次运行以来的收缩与救援统计（收缩次数、被收缩消息数、节省字符、空正文救援次数）。长任务中怀疑上下文过大或担心丢内容时先调它。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const root = usableRoot(exec && exec.cwd) || usableRoot(agentCwd(ctx, exec && exec.agent)) || dshHome();
      const archiveAbs = path.isAbsolute(state.archiveDir) ? state.archiveDir : path.join(root, state.archiveDir);
      const reasoningAbs = path.isAbsolute(state.reasoningDir) ? state.reasoningDir : path.join(root, state.reasoningDir);
      const lines = [
        `enabled=${state.enabled}`,
        `外部化阈值 externalizeAtChars=${state.externalizeAtChars} 字符（约 ${Math.round(state.externalizeAtChars / 4)} token）`,
        `保留最近消息 keepRecentMessages=${state.keepRecentMessages} 条`,
        `归档目录=${archiveAbs}`,
        `reasoning 目录=${reasoningAbs}`,
        `本次运行：收缩 ${state.stats.runs} 次，共 ${state.stats.shrunkMessages} 条消息，节省 ${state.stats.savedChars} 字符`,
        `退化救援：${state.stats.rescued} 次`,
      ];
      if (state.stats.last) {
        lines.push(
          `最近一次收缩：${state.stats.last.at} 收缩 ${state.stats.last.shrunk} 条，节省 ${state.stats.last.savedChars} 字符，收缩前总量 ${state.stats.last.totalBefore} 字符`,
          `归档文件：${state.stats.last.archive}`,
        );
      }
      if (state.stats.lastRescue) {
        const rescueState =
          state.stats.lastRescue.injected === true
            ? '已注入下一轮请求'
            : state.stats.lastRescue.pendingInject === true
              ? '待注入（下一次 pre-step 生效）'
              : state.stats.lastRescue.appendError
                ? `失败（${state.stats.lastRescue.appendError}）`
                : '未记录（旧版本）';
        lines.push(
          `最近一次救援：${state.stats.lastRescue.at} 回合 ${state.stats.lastRescue.turns} 个，${state.stats.lastRescue.chars} 字符`,
          `救援文件：${state.stats.lastRescue.file}`,
          `注入状态：${rescueState}`,
        );
      }
      return ok(lines.join('\n'));
    },
  });

  ctx.tools.register({
    name: 'longtask_externalize',
    description:
      '手动触发一次上下文外化：下一轮请求前把保留窗口之外的超长 assistant / 工具消息收缩成一行索引，原文写入项目 .dsh-task/archive/。可选参数 force=true 绕过冷却。长任务开始出现响应变慢或回合变长时可主动调一次。',
    parameters: {
      type: 'object',
      properties: { force: { type: 'boolean', description: '绕过冷却，立即在下一轮执行' } },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      if (args && args.force) lastArchiveMessageCount = 0;
      return ok('已登记：下一轮 pre-step 若消息总量超过阈值就会执行收缩。想知道结果，下一轮结束后调用 longtask_status。');
    },
  });

  ctx.tools.register({
    name: 'longtask_handoff',
    description:
      '把当前任务的进度写成交接文件（项目 .dsh-task/handoff-<时间>.md），用于长任务被中断、需要换会话继续时。传入 summary 必填（当前目标、已完成、下一步、关键文件路径），其余可选。',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '交接内容：目标 / 已完成 / 下一步 / 关键文件' },
        title: { type: 'string', description: '可选标题' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const root = usableRoot(exec && exec.cwd) || usableRoot(agentCwd(ctx, exec && exec.agent)) || dshHome();
      const dir = path.join(root, '.dsh-task');
      const file = path.join(dir, `handoff-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
      try {
        fs.mkdirSync(dir, { recursive: true });
        const text = [`# ${(args && args.title) || '任务交接'}`, ``, `- 时间：${new Date().toISOString()}`, ``, String((args && args.summary) || ''), ``].join('\n');
        fs.writeFileSync(file, text, 'utf8');
        return ok(`已写入交接文件：${file}`);
      } catch (error) {
        return ok(`写交接文件失败：${String(error && error.message ? error.message : error)}`);
      }
    },
  });

  ctx.tools.register({
    name: 'longtask_reasoning',
    description:
      '列出或读取本插件归档的「退化回合 reasoning」文件（项目 .dsh-task/reasoning/）。当某个回合被中断、正文为空，而你想知道模型当时分析出了什么时用它。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read'], description: 'list 列出文件；read 读取指定文件' },
        file: { type: 'string', description: 'read 时的文件名或绝对路径（list 结果里能看到）' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const root = usableRoot(exec && exec.cwd) || usableRoot(agentCwd(ctx, exec && exec.agent)) || dshHome();
      const dir = path.isAbsolute(state.reasoningDir) ? state.reasoningDir : path.join(root, state.reasoningDir);
      try {
        if (args && args.action === 'read' && args.file) {
          const file = path.isAbsolute(args.file) ? args.file : path.join(dir, args.file);
          const text = fs.readFileSync(file, 'utf8');
          return ok(text.slice(0, 20000));
        }
        if (!fs.existsSync(dir)) return ok(`还没有归档：${dir} 不存在。`);
        const files = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.md'))
          .map((f) => ({ name: f, size: fs.statSync(path.join(dir, f)).size }))
          .sort((a, b) => b.name.localeCompare(a.name));
        if (files.length === 0) return ok(`目录是空的：${dir}`);
        return ok(files.map((f) => `${f.name}  ${f.size} 字节`).join('\n'));
      } catch (error) {
        return ok(`读取失败：${String(error && error.message ? error.message : error)}`);
      }
    },
  });

  return () => saveState(state);
}
