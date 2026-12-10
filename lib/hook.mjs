import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_DECISION_MODEL, DEFAULT_DECISIONS_URL, loadOpenAiApiKey } from './eval.mjs';
import {
  defaultWorldsDir,
  findActiveMaps,
  formatMapRecencyBlock,
  normalizeProjectKey,
  projectMatchesDir,
  toPosix,
} from './map.mjs';
import { writeJson } from './platform.mjs';

const execFileAsync = promisify(execFile);
const checkout = resolve(fileURLToPath(new URL('../', import.meta.url)));
const DEFAULT_SPRAWL_LINES = 600;
const DEFAULT_SPRAWL_FILES = 10;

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
  const hasFilter = Array.isArray(projectName)
    ? projectName.some((item) => normalizeProjectKey(item))
    : Boolean(normalizeProjectKey(projectName));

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

export async function readLastAssistantText(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const resolved = resolve(transcriptPath);
  const fullPath = join(resolve(resolved, '..'), 'transcript_full.jsonl');
  const raw = (await ifPresent((p) => readFile(p, 'utf8'), fullPath))
    ?? (await ifPresent((p) => readFile(p, 'utf8'), resolved));
  if (!raw) return '';

  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 120); i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === 'PLANNER_RESPONSE' && !entry.tool_calls && typeof entry.content === 'string') {
        return entry.content;
      }
      if (entry?.role === 'assistant' && typeof entry.content === 'string') {
        return entry.content;
      }
    } catch {}
  }
  return '';
}

function stateFilePath(stateDir, prefix, conversationId) {
  const safe = String(conversationId || 'default').replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 48) || 'default';
  const hash = createHash('sha256').update(String(conversationId || 'default')).digest('hex').slice(0, 8);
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

export async function inspectUncommittedSprawl(cwd, {
  maxLines = DEFAULT_SPRAWL_LINES,
  maxFiles = DEFAULT_SPRAWL_FILES,
} = {}) {
  if (!cwd) return null;
  try {
    const opts = { cwd, timeout: 1500, windowsHide: true, maxBuffer: 256 * 1024 };
    const [{ stdout: statusOut }, { stdout: diffOut }] = await Promise.all([
      execFileAsync('git', ['status', '--porcelain'], opts),
      execFileAsync('git', ['diff', '--shortstat', 'HEAD'], opts).catch(() =>
        execFileAsync('git', ['diff', '--shortstat'], opts).catch(() => ({ stdout: '' })),
      ),
    ]);
    const dirtyFiles = statusOut.split(/\r?\n/).filter((line) => line.trim()).length;
    const ins = Number(diffOut.match(/(\d+)\s+insertion/)?.[1] ?? 0);
    const del = Number(diffOut.match(/(\d+)\s+deletion/)?.[1] ?? 0);
    const changedLines = ins + del;
    if (dirtyFiles < maxFiles && changedLines < maxLines) return null;
    return { dirtyFiles, changedLines };
  } catch {
    return null;
  }
}

function formatSprawlNudge(sprawl) {
  if (!sprawl) return '';
  return `[Commit Discipline] Uncommitted working tree has ${sprawl.changedLines} changed lines across ${sprawl.dirtyFiles} dirty files. Run a focused micro-check and land one atomic commit for the finished sub-world (marking its nodes [~] with commit SHA) before starting the next sub-world.`;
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
    '2. Re-read primary state from disk instead of trusting compacted memory (exact user ask, active completeness maps, and work logs).',
    '3. Keep independent verification blind: do not leak Maker justifications, prior bug lists, or guesses into fresh Stranger prompts.',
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
  if (host === 'antigravity') {
    const convId = payload.conversationId || payload.transcriptPath || 'default';
    const stateFile = stateFilePath(stateDir, 'ghostship-post-compact', convId);
    let state = { lastCheckpointStep: -1, lastMapSignature: null, lastMapInvocation: -1 };
    const prevRaw = await ifPresent((p) => readFile(p, 'utf8'), stateFile);
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw);
        if (Number.isFinite(parsed.lastCheckpointStep)) state.lastCheckpointStep = parsed.lastCheckpointStep;
        if (typeof parsed.lastMapSignature === 'string') state.lastMapSignature = parsed.lastMapSignature;
        if (Number.isFinite(parsed.lastMapInvocation)) state.lastMapInvocation = parsed.lastMapInvocation;
      } catch {}
    }

    const projectName = projectNameFromPayload(payload);
    const checkpoint = await findLatestAntigravityCheckpoint(payload.transcriptPath);
    const isNewCheckpoint = Boolean(checkpoint && checkpoint.step > state.lastCheckpointStep);

    const activeMaps = await findActiveMaps({
      worldsDir,
      projectName,
      onlyUnresolved: true,
      limit: 2,
      now,
    });
    const mapSignature = activeMaps.map((m) => `${m.filePath}:${m.contentHash}`).join('|') || null;
    const invNum = Number.isFinite(Number(payload.invocationNum)) ? Number(payload.invocationNum) : 1;

    if (isNewCheckpoint) {
      const [worldNotes, sprawl] = await Promise.all([
        findRecentWorldNotes({ worldsDir, projectName, now }),
        activeMaps.length ? inspectUncommittedSprawl(cwdFromPayload(payload)) : Promise.resolve(null),
      ]);
      await writeJson(stateFile, {
        lastCheckpointStep: checkpoint.step,
        createdAt: checkpoint.createdAt,
        lastMapSignature: mapSignature,
        lastMapInvocation: invNum,
        seenAt: now.toISOString(),
      });
      const baseMsg = buildGroundingMessage({
        kitDir,
        worldNotes,
        activeMaps,
        checkpointStep: checkpoint.step,
      });
      const sprawlNudge = formatSprawlNudge(sprawl);
      const message = sprawlNudge ? `${baseMsg}\n\n${sprawlNudge}` : baseMsg;
      return wrapInjection('antigravity', message);
    }

    // Outside compaction: pin unresolved Completeness Map nodes in recency on turn 1,
    // whenever the map changes, or periodically during long runs. Zero noise when no active map exists.
    if (activeMaps.length) {
      const mapChanged = mapSignature !== state.lastMapSignature;
      const dueForRefresh = state.lastMapInvocation < 0 || (invNum - state.lastMapInvocation) >= mapRefreshInterval;
      if (mapChanged || dueForRefresh || invNum <= 1) {
        const sprawl = await inspectUncommittedSprawl(cwdFromPayload(payload));
        await writeJson(stateFile, {
          ...state,
          lastMapSignature: mapSignature,
          lastMapInvocation: invNum,
          seenAt: now.toISOString(),
        });
        const blocks = activeMaps.map((map) => formatMapRecencyBlock(map));
        const sprawlNudge = formatSprawlNudge(sprawl);
        if (sprawlNudge) blocks.push(sprawlNudge);
        return wrapInjection('antigravity', blocks.join('\n\n'));
      }
    }

    return {};
  }

  if (host === 'claude' || host === 'codex') {
    const source = String(payload.source || payload.reason || '').toLowerCase();
    const projectName = projectNameFromPayload(payload);

    if (source === 'compact') {
      const [worldNotes, activeMaps] = await Promise.all([
        findRecentWorldNotes({ worldsDir, projectName, now }),
        findActiveMaps({ worldsDir, projectName, onlyUnresolved: true, limit: 2, now }),
      ]);
      const message = buildGroundingMessage({ kitDir, worldNotes, activeMaps });
      return wrapInjection(host, message);
    }

    if (source === 'startup' || source === 'resume') {
      const activeMaps = await findActiveMaps({
        worldsDir,
        projectName,
        onlyUnresolved: true,
        limit: 2,
        now,
      });
      if (!activeMaps.length) return {};
      const message = activeMaps.map((map) => formatMapRecencyBlock(map)).join('\n\n');
      return wrapInjection(host, message);
    }

    return {};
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
    `lastUserInput: ${String(lastUserInput || '').slice(-1200)}`,
    `activeCompletenessMap:\n${mapBlock}`,
    `assistantOutput:\n${String(assistantOutput || '').slice(-2500)}`,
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

  const projectName = projectNameFromPayload(payload);
  const activeMaps = await findActiveMaps({
    worldsDir,
    projectName,
    onlyUnresolved: true,
    limit: 2,
    now,
  });
  if (!activeMaps.length) return {};

  const assistantOutput = typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim()
    ? payload.last_assistant_message
    : await readLastAssistantText(payload.transcriptPath || payload.transcript_path || '');
  if (!assistantOutput.trim()) return {};

  const mapSignature = activeMaps.map((m) => `${m.filePath}:${m.contentHash}`).join('|');
  const replyHash = createHash('sha256').update(assistantOutput).digest('hex').slice(0, 12);
  const convId = payload.conversationId || payload.session_id || payload.transcriptPath || 'default';
  const stateFile = stateFilePath(stateDir, 'ghostship-stop-guard', convId);

  let prevState = {};
  const prevRaw = await ifPresent((p) => readFile(p, 'utf8'), stateFile);
  if (prevRaw) {
    try { prevState = JSON.parse(prevRaw); } catch { prevState = {}; }
  }
  if (prevState.lastBlockedReplyHash === replyHash || prevState.lastBlockedMapSignature === mapSignature) {
    return {};
  }

  const mapBlock = activeMaps.map((map) => formatMapRecencyBlock(map, { maxItems: 12, maxChars: 2400 })).join('\n\n');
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
    'The active Completeness Map still has unresolved or unverified nodes. Continue working to verify them via fresh Stranger observation, or report the exact remaining open/blocked nodes transparently instead of declaring completion.',
    '',
    mapBlock,
  ].join('\n');

  if (host === 'antigravity') {
    return { decision: 'continue', reason };
  }
  return { decision: 'block', reason };
}
