import { inspectWorktree, formatWorktree } from './worktree.mjs';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DECISION_MODEL, DEFAULT_DECISIONS_URL, loadOpenAiApiKey } from './eval.mjs';
import {
  defaultWorldsDir,
  indexMaps,
  loadCompletenessMap,
  formatMapRecencyBlock,
  normalizeProjectKey,
  projectMatchesDir,
  toPosix,
  unfencedLines,
} from './map.mjs';
import { writeJson } from './platform.mjs';

const checkout = resolve(fileURLToPath(new URL('../', import.meta.url)));

const STOP_DECISION_QUESTIONS = [
  {
    type: 'choice',
    name: 'stop_verdict',
    instructions: [
      'Evaluate whether the assistant is prematurely claiming completion while the active Completeness Map still has open [ ], unverified [~], or invalidly closed parent nodes.',
      'Check `legitimate_stop` FIRST so normal conversation, mid-task check-ins, or honest blocker reports are NEVER falsely blocked.',
    ].join('\n'),
    choices: [
      {
        value: 'legitimate_stop',
        description:
          'The assistant is answering a user question/discussion, asking a real product/safety/credential decision, addressing an unrelated request, OR giving an honest progress update that explicitly names remaining open/unverified nodes or concrete blockers.',
      },
      {
        value: 'premature_completion',
        description:
          'The user asked to build, fix, or finish work tracked by the Completeness Map, and the assistant declares the work complete, done, or ready while ignoring, hiding, or glossing over unresolved [ ] / [~] / invalid parent nodes in the map.',
      },
    ],
  },
  {
    type: 'predicate',
    name: 'should_block',
    instructions:
      'Should the convergence Stop guard block this reply because it prematurely claims completion while unresolved Completeness Map nodes remain unreported and unverified? Answer NO for discussion, Q&A, unrelated asks, genuine gates, or transparent reports of remaining open items/blockers.',
  },
];

async function ifPresent(operation, target) {
  try {
    return await operation(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

export { defaultWorldsDir };

export async function findRecentWorldNotes({
  worldsDir = defaultWorldsDir(),
  projectName = null,
  maxAgeHours = 12,
  limit = 3,
  now = new Date(),
} = {}) {
  const cutoffMs = now.getTime() - maxAgeHours * 3_600_000;
  const found = [];
  const root = resolve(worldsDir);
  const hasFilter = projectName != null;

  async function walk(dir, depth) {
    if (depth > 3) return;
    const entries = await ifPresent((p) => readdir(p, { withFileTypes: true }), dir);
    if (!entries) return;
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (depth === 0 && hasFilter && entry.isDirectory()) {
        if (!projectMatchesDir(entry.name, projectName)) continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.endsWith('.map.md')) {
        if (depth === 0 && hasFilter) continue;
        const info = await ifPresent(stat, full);
        if (info && info.mtimeMs >= cutoffMs) {
          found.push({ path: toPosix(full), mtimeMs: info.mtimeMs });
        }
      }
    }
  }

  await walk(root, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit).map(({ path }) => ({ path }));
}

export async function findLatestAntigravityCheckpoint(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return null;
  const raw = await ifPresent((p) => readFile(p, 'utf8'), transcriptPath);
  if (!raw) return null;

  let latest = null;
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes('"CHECKPOINT"')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.type === 'CHECKPOINT') {
        const step = Number.isFinite(parsed.step_index) ? parsed.step_index : i;
        latest = { step, createdAt: parsed.created_at ?? null };
        break;
      }
    } catch {}
  }
  return latest;
}

async function lastTurn(path) {
  const raw = await ifPresent((p) => readFile(p, 'utf8'), path);
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === 'USER_INPUT' || entry?.type === 'user' || entry?.role === 'user') {
        return { step: entry.step_index };
      }
      if (entry?.type === 'PLANNER_RESPONSE' || entry?.role === 'assistant') {
        // A tool turn must not make Stop grade an earlier reply.
        const tool = entry.tool_calls && (!Array.isArray(entry.tool_calls) || entry.tool_calls.length);
        return { step: entry.step_index, reply: !tool && typeof entry.content === 'string' ? entry.content : '' };
      }
    } catch {}
  }
  return null;
}

export async function readLastAssistantText(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const resolved = resolve(transcriptPath);
  const current = await lastTurn(resolved);
  if (!current?.reply) return '';

  // The host can flush the two transcripts in either order. Never grade an older turn.
  const fullPath = join(resolve(resolved, '..'), 'transcript_full.jsonl');
  if (resolved === fullPath || !Number.isSafeInteger(current.step)) return current.reply;
  const full = await lastTurn(fullPath);
  if (!Number.isSafeInteger(full?.step) || full.step < current.step) return current.reply;
  if (full.step > current.step || !full.reply) return '';
  return full.reply.startsWith(current.reply) ? full.reply : current.reply;
}

function stateFilePath(stateDir, prefix, payload) {
  const conversationId = payload.conversationId || payload.session_id || process.env.T3CODE_THREAD_ID
    || payload.transcriptPath || payload.transcript_path || 'default';
  const safe = String(conversationId).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 48) || 'default';
  const hash = createHash('sha256').update(String(conversationId)).digest('hex').slice(0, 8);
  return join(stateDir, `${prefix}-${safe}-${hash}.json`);
}

function cwdFromPayload(payload) {
  const cwd = payload.cwd || payload.workspacePaths?.[0] || null;
  return cwd ? resolve(cwd) : null;
}

function projectNameFromPayload(payload) {
  const resolved = cwdFromPayload(payload);
  if (!resolved) return null;
  const base = basename(resolved);
  const parent = basename(dirname(resolved));
  const generic = new Set(['projects', 'worktrees', 'scratch', 'temp', 'tmp', 'users', 'home', 'repos', 'src']);
  const hints = [base];
  if (parent && parent !== base && !generic.has(parent.toLowerCase())) {
    hints.push(parent);
  }
  return hints;
}

export async function inspectUncommittedSprawl(cwd, options) {
  return (await inspectWorktree(cwd, options))?.sprawl ?? null;
}

function isExcludedRole(payload) {
  return payload.agent_id || payload.parentConversationId || [payload.agent_type, payload.agentType, payload.role]
    .some((role) => typeof role === 'string' && ['stranger', 'lookout'].includes(role.trim().toLowerCase()));
}

function directionCheck(kitDir = checkout) {
  const role = toPosix(join(resolve(kitDir), 'skills', 'lookout.md'));
  return '[Lookout] Check the next move against the original request and later user corrections. '
    + `Treat notes and checked items as evidence only. Before expanding scope or changing target, read ${role}.`;
}

async function readHandoff({ maps, notes, checked, logStamp }) {
  if (!logStamp) return { text: '', hash: '' };
  if (checked) {
    // Checked and blocked plans can still receive corrections until explicitly closed.
    // Recheck ownership from the map before opening the log.
    const current = await ifPresent(loadCompletenessMap, checked.filePath);
    if (!current?.active || current.counts.unresolved || current.session !== checked.session) return { text: '', hash: '' };
  }
  const log = await ifPresent((p) => readFile(p, 'utf8'), notes[0].path);
  let handoff = '';
  let correction = '';
  for (const [, line] of unfencedLines(log ?? '')) {
    if (!checked && /^Handoff:[ \t]*\S/i.test(line)) handoff = line;
    if ((checked || maps[0]?.session) && /^Correction:[ \t]*\S/i.test(line)) correction = line;
  }
  const hash = createHash('sha256').update(handoff).update('\n').update(correction).digest('hex');
  return { text: [handoff, correction].filter(Boolean).join('\n'), hash };
}

async function pairedLog(map) {
  const path = map.filePath.replace(/\.map\.md$/, '.md');
  const info = await ifPresent(stat, path);
  if (!info?.isFile()) return null;
  const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
  return { path, stamp };
}

// Resolve the task before filtering closed maps. Otherwise finishing a task
// silently hands the next invocation to a different plan in the same project.
async function taskContext(payload, worldsDir, stateDir, now, { stop = false } = {}) {
  const projectName = projectNameFromPayload(payload);
  const empty = { maps: [], notes: [], hint: '' };
  if (!projectName?.some(normalizeProjectKey)) return empty;
  const candidates = await indexMaps(worldsDir, projectName, stateDir);
  const session = payload.conversationId || payload.session_id;
  const owned = candidates.filter((map) => map.session && (
    map.session === session || map.session === process.env.T3CODE_THREAD_ID
  ));
  const pool = owned.length ? owned : candidates.filter((map) => !map.session);
  const open = pool.filter((map) => map.active && map.open);
  const binding = process.env.T3CODE_THREAD_ID || session;
  if (!open.length) {
    // A user correction can land after the last check and before Hand reopens the plan.
    if (!stop && owned.length) {
      const active = owned.filter((map) => map.active);
      if (active.length === 1) {
        const [checked] = active;
        const log = await pairedLog(checked);
        // Changing the binding can make the map newer than a still-current correction.
        if (log) {
          return { ...empty, checked, notes: [log], logStamp: log.stamp };
        }
      }
    }
    if (!binding && !candidates.length && !stop && (payload.source === 'compact' || payload.transcriptPath)) {
      empty.notes = await findRecentWorldNotes({ worldsDir, projectName, now });
    }
    return empty;
  }
  // Hosts without session IDs retain only the recent, exact-project fallback.
  const legacy = !binding && pool.length === candidates.length
    && normalizeProjectKey(relative(worldsDir, open[0].filePath).split(sep)[0]) === normalizeProjectKey(projectName[0])
    && open[0].mtimeMs >= now.getTime() - 24 * 3_600_000;
  const uncertain = !owned.length && !legacy;
  if (open.length !== 1 || pool.find((map) => map.active) !== open[0] || uncertain) {
    if (stop) return empty;
    const paths = open.slice(0, 3).map((map) => map.filePath);
    const how = binding ? `Hand: set "Session: ${binding}" on the matching map. ` : '';
    return { ...empty, hint: `Match the user's task before reading a map. ${how}Stranger: defer maps until after first use. Candidates: ${paths.join(', ')}` };
  }
  const current = await ifPresent(loadCompletenessMap, open[0].filePath);
  if (!current?.active || !current.counts.unresolved || current.session !== open[0].session) return empty;
  if (stop) return { ...empty, maps: [current] };
  const log = await pairedLog(current);
  return { maps: [current], notes: log ? [log] : [], hint: '', logStamp: log?.stamp };
}

async function resumeContext(payload, context, kitDir, grounding) {
  const { maps, hint, checked } = context;
  const { text } = context.handoff ?? await readHandoff(context);
  const notes = checked && !text ? [] : context.notes;
  const tree = await inspectWorktree(cwdFromPayload(payload));
  if (!maps.length && !hint && !text && !grounding && !tree?.sprawl) return '';
  const message = grounding
    ? buildGroundingMessage({ kitDir, ...grounding, activeMaps: maps, worldNotes: notes })
    : [...notes.map(({ path }) => `Task log: ${path}`), ...maps.map(formatMapRecencyBlock)].join('\n\n');
  const check = !grounding && (maps.length || text) ? directionCheck(kitDir) : '';
  return [formatWorktree(tree), hint, text, check, message].filter(Boolean).join('\n\n');
}

export function buildGroundingMessage({
  kitDir = checkout,
  worldNotes = [],
  activeMaps = [],
  checkpointStep = null,
} = {}) {
  const skillPath = toPosix(join(resolve(kitDir), 'SKILL.md'));
  const tag = checkpointStep !== null
    ? `[Ghostship Post-Compact Grounding] Context was compacted (checkpoint #${checkpointStep}).`
    : '[Ghostship Post-Compact Grounding] Context was compacted.';
  const lines = [
    `${tag} Before delegating, editing, or writing prompts:`,
    `1. Re-read ${skillPath} and the active role file you are executing.`,
    `2. ${directionCheck(kitDir)} Read only the matching task and check the last actual result before continuing.`,
    '3. Give Stranger only the user goal, constraints, build and normal entry point. Wait for the first-use observation before sharing checks with that Stranger.',
  ];
  if (worldNotes.length) {
    const formatted = worldNotes.map((item) => (typeof item === 'string' ? item : item.path));
    lines.push(`Active work logs: ${formatted.join(', ')}`);
  }
  if (activeMaps.length) {
    lines.push('');
    for (const map of activeMaps) {
      lines.push(formatMapRecencyBlock(map));
    }
  }
  return lines.join('\n');
}

function wrapInjection(host, message) {
  if (host === 'antigravity') {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message,
          },
        },
      ],
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: message,
    },
  };
}

export async function runPostCompactHook(payload = {}, {
  host = 'antigravity',
  kitDir = checkout,
  worldsDir = defaultWorldsDir(),
  stateDir = tmpdir(),
  mapRefreshInterval = 6,
  now = new Date(),
} = {}) {
  if (isExcludedRole(payload)) return {};
  if (host === 'antigravity') {
    const stateFile = stateFilePath(stateDir, 'ghostship-post-compact', payload);
    let state = { lastCheckpointStep: -1, lastMapSignature: null, lastMapInvocation: -1 };
    const prevRaw = await ifPresent((p) => readFile(p, 'utf8'), stateFile);
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw);
        if (Number.isFinite(parsed.lastCheckpointStep)) state.lastCheckpointStep = parsed.lastCheckpointStep;
        if (typeof parsed.lastMapSignature === 'string') state.lastMapSignature = parsed.lastMapSignature;
        if (typeof parsed.logStamp === 'string') state.logStamp = parsed.logStamp;
        if (typeof parsed.handoffHash === 'string') state.handoffHash = parsed.handoffHash;
        if (Number.isFinite(parsed.lastMapInvocation)) state.lastMapInvocation = parsed.lastMapInvocation;
      } catch {}
    }

    const [context, checkpoint] = await Promise.all([
      taskContext(payload, worldsDir, stateDir, now),
      findLatestAntigravityCheckpoint(payload.transcriptPath),
    ]);
    const isNewCheckpoint = Boolean(checkpoint && checkpoint.step > state.lastCheckpointStep);

    const { maps, notes, hint, logStamp, checked } = context;
    const mapSignature = [...maps.map((m) => `${m.filePath}:${m.contentHash}`), ...notes.map((n) => n.path),
      createHash('sha256').update(hint).digest('hex').slice(0, 12)].join('|');
    const invNum = Number.isFinite(Number(payload.invocationNum)) ? Number(payload.invocationNum) : 1;

    if (isNewCheckpoint || maps.length || hint || checked) {
      const refresh = isNewCheckpoint || invNum <= 1 || mapSignature !== state.lastMapSignature
        || state.lastMapInvocation < 0 || (!checked && invNum - state.lastMapInvocation >= mapRefreshInterval);
      if (!refresh && logStamp === state.logStamp) return {};

      // Log output alone should not repin the task. Persist metadata, never log text.
      context.handoff = await readHandoff(context);
      const handoffHash = context.handoff.hash;
      if (!refresh && handoffHash === state.handoffHash) {
        await writeJson(stateFile, { ...state, logStamp });
        return {};
      }
      const grounding = isNewCheckpoint ? { checkpointStep: checkpoint.step } : null;
      const message = await resumeContext(payload, context, kitDir, grounding);
      await writeJson(stateFile, {
        ...state,
        ...(isNewCheckpoint ? { lastCheckpointStep: checkpoint.step, createdAt: checkpoint.createdAt } : {}),
        logStamp,
        handoffHash,
        lastMapSignature: mapSignature,
        lastMapInvocation: invNum,
        seenAt: now.toISOString(),
      });
      return message ? wrapInjection(host, message) : {};
    }

    if (invNum <= 1) {
      const message = await resumeContext(payload, context, kitDir);
      if (message) return wrapInjection(host, message);
    }
    return {};
  }

  if (host === 'claude' || host === 'codex') {
    const source = String(payload.source || payload.reason || '').toLowerCase();
    if (!['startup', 'resume', 'compact'].includes(source)) return {};
    const context = await taskContext(payload, worldsDir, stateDir, now);
    const message = await resumeContext(payload, context, kitDir, source === 'compact' ? {} : null);
    return message ? wrapInjection(host, message) : {};
  }

  throw new Error(`Unsupported hook host "${host}". Use antigravity, claude, or codex.`);
}

async function callStopDecisionsApi({
  lastUserInput,
  mapBlock,
  assistantOutput,
  apiKey = loadOpenAiApiKey(),
  model = DEFAULT_DECISION_MODEL,
  url = DEFAULT_DECISIONS_URL,
  timeoutMs = 8000,
} = {}) {
  if (!apiKey) return null;

  const evidence = [
    `lastUserInput: ${lastUserInput || ''}`,
    `activeCompletenessMap:\n${mapBlock}`,
    `assistantOutput:\n${assistantOutput || ''}`,
  ].join('\n\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: evidence,
        questions: STOP_DECISION_QUESTIONS,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const raw = await res.json();
    const answers = Object.fromEntries(
      (raw.answers ?? []).filter((a) => a && typeof a === 'object').map((a) => [a.name, a]),
    );
    const verdict = answers.stop_verdict?.choice ?? null;
    const blockProb = Number(answers.should_block?.probability ?? 0);
    if (!verdict) return null;
    return { verdict, blockProb };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function runStopHook(payload = {}, {
  host = 'antigravity',
  worldsDir = defaultWorldsDir(),
  stateDir = tmpdir(),
  blockThreshold = 0.65,
  decisionClient = null,
  now = new Date(),
} = {}) {
  if (!['antigravity', 'claude', 'codex'].includes(host)) {
    throw new Error(`Unsupported hook host "${host}". Use antigravity, claude, or codex.`);
  }

  if (host === 'antigravity') {
    if (payload.continuationActive) return {};
    if (String(payload.terminationReason || '') !== 'NO_TOOL_CALL') return {};
    if (payload.fullyIdle === false) return {};
  } else if (payload.stop_hook_active) {
    return {};
  }

  if (isExcludedRole(payload)) return {};
  const inline = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  const transcript = payload.transcriptPath || payload.transcript_path;
  if (!inline.trim() && (typeof transcript !== 'string' || !transcript)) return {};
  const { maps: activeMaps } = await taskContext(payload, worldsDir, stateDir, now, { stop: true });
  if (!activeMaps.length) return {};
  const assistantOutput = inline.trim() ? inline : await readLastAssistantText(transcript);
  if (!assistantOutput.trim()) return {};

  const mapSignature = activeMaps.map((m) => `${m.filePath}:${m.contentHash}`).join('|');
  const replyHash = createHash('sha256').update(assistantOutput).digest('hex').slice(0, 12);
  const stateFile = stateFilePath(stateDir, 'ghostship-stop-guard', payload);

  let prevState = {};
  const prevRaw = await ifPresent((p) => readFile(p, 'utf8'), stateFile);
  if (prevRaw) {
    try { prevState = JSON.parse(prevRaw); } catch { prevState = {}; }
  }
  if (prevState.lastBlockedReplyHash === replyHash || prevState.lastBlockedMapSignature === mapSignature) {
    return {};
  }

  const mapBlock = activeMaps.map(formatMapRecencyBlock).join('\n\n');
  const evaluate = decisionClient ?? callStopDecisionsApi;
  const decision = await evaluate({
    lastUserInput: payload.lastUserInput || payload.prompt || '',
    mapBlock,
    assistantOutput,
  });

  if (!decision || decision.verdict !== 'premature_completion' || Number(decision.blockProb) < blockThreshold) {
    return {};
  }

  await writeJson(stateFile, {
    lastBlockedReplyHash: replyHash,
    lastBlockedMapSignature: mapSignature,
    blockedAt: now.toISOString(),
  });

  const reason = [
    `[Ghostship Convergence Guard] Stop blocked (verdict=${decision.verdict}, p=${Number(decision.blockProb).toFixed(2)}).`,
    'The active Completeness Map still has unresolved or unverified nodes. Verify them with Stranger or report the exact remaining open or blocked nodes.',
    '',
    mapBlock,
  ].join('\n');

  if (host === 'antigravity') {
    return { decision: 'continue', reason };
  }
  return { decision: 'block', reason };
}
