import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJson } from './platform.mjs';

const checkout = resolve(fileURLToPath(new URL('../', import.meta.url)));

async function ifPresent(operation, target) {
  try {
    return await operation(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

function toPosix(filePath) {
  return filePath.split(sep).join('/');
}

export function defaultWorldsDir() {
  const configured = process.env.GHOSTSHIP_WORLDS_DIR?.trim();
  if (configured) return resolve(configured);
  return join(homedir(), '.ghostship', 'worlds');
}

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
  const projectFilter = projectName ? String(projectName).trim().toLowerCase() : null;

  async function walk(dir, depth) {
    if (depth > 3) return;
    const entries = await ifPresent((p) => readdir(p, { withFileTypes: true }), dir);
    if (!entries) return;
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (depth === 0 && projectFilter && entry.isDirectory() && entry.name.toLowerCase() !== projectFilter) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        if (depth === 0 && projectFilter) continue;
        const info = await ifPresent(stat, full);
        if (info && info.mtimeMs >= cutoffMs) {
          const text = await ifPresent((p) => readFile(p, 'utf8'), full);
          const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
          found.push({ path: toPosix(full), mtimeMs: info.mtimeMs, lines, bytes: info.size });
        }
      }
    }
  }

  await walk(root, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit).map(({ path, lines, bytes }) => ({ path, lines, bytes }));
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

function stateFilePath(stateDir, conversationId) {
  const safe = String(conversationId || 'default').replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 48) || 'default';
  const hash = createHash('sha256').update(String(conversationId || 'default')).digest('hex').slice(0, 8);
  return join(stateDir, `ghostship-post-compact-${safe}-${hash}.json`);
}

export function buildGroundingMessage({ kitDir = checkout, worldNotes = [], checkpointStep = null } = {}) {
  const skillPath = toPosix(join(resolve(kitDir), 'SKILL.md'));
  const tag = checkpointStep !== null
    ? `[Ghostship Post-Compact Grounding] Context was compacted (checkpoint #${checkpointStep}).`
    : '[Ghostship Post-Compact Grounding] Context was compacted.';
  const lines = [
    `${tag} Before delegating, editing, or writing prompts:`,
    `1. Re-read ${skillPath} and the active role file you are executing.`,
    '2. Re-read primary state from disk instead of trusting compacted memory (exact user ask, active world notes, and any fixed prompt templates).',
    '3. Keep independent verification blind: do not leak prior bug lists, guesses, or ad-hoc checklists into fresh reviewer prompts.',
  ];
  if (worldNotes.length) {
    const formatted = worldNotes.map((item) => {
      if (typeof item === 'string') return item;
      const bloated = item.lines > 120 || item.bytes > 12_288;
      return bloated
        ? `${item.path} (OVER CAP: ${item.lines} lines / ${Math.round(item.bytes / 1024)} KB - compress back to <=100 lines around the original ask)`
        : item.path;
    });
    lines.push(`Active world notes: ${formatted.join(', ')}`);
  }
  return lines.join('\n');
}

export async function runPostCompactHook(payload = {}, {
  host = 'antigravity',
  kitDir = checkout,
  worldsDir = defaultWorldsDir(),
  stateDir = tmpdir(),
  now = new Date(),
} = {}) {
  if (host === 'antigravity') {
    const checkpoint = await findLatestAntigravityCheckpoint(payload.transcriptPath);
    if (!checkpoint) return {};
    const convId = payload.conversationId || payload.transcriptPath || 'default';
    const stateFile = stateFilePath(stateDir, convId);
    let lastStep = -1;
    const prevRaw = await ifPresent((p) => readFile(p, 'utf8'), stateFile);
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw);
        if (Number.isFinite(parsed.lastCheckpointStep)) lastStep = parsed.lastCheckpointStep;
      } catch {}
    }
    if (checkpoint.step <= lastStep) return {};
    await writeJson(stateFile, {
      lastCheckpointStep: checkpoint.step,
      createdAt: checkpoint.createdAt,
      seenAt: now.toISOString(),
    });
    const cwd = payload.cwd || payload.workspacePaths?.[0] || null;
    const projectName = cwd ? basename(resolve(cwd)) : null;
    const worldNotes = await findRecentWorldNotes({ worldsDir, projectName, now });
    const message = buildGroundingMessage({ kitDir, worldNotes, checkpointStep: checkpoint.step });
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

  if (host === 'claude' || host === 'codex') {
    const source = String(payload.source || payload.reason || '').toLowerCase();
    if (source && source !== 'compact') return {};
    if (!source && payload.hook_event_name && payload.hook_event_name !== 'SessionStart') return {};
    if (!source) return {};
    const cwd = payload.cwd || null;
    const projectName = cwd ? basename(resolve(cwd)) : null;
    const worldNotes = await findRecentWorldNotes({ worldsDir, projectName, now });
    const message = buildGroundingMessage({ kitDir, worldNotes });
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: message,
      },
    };
  }

  throw new Error(`Unsupported hook host "${host}". Use antigravity, claude, or codex.`);
}
