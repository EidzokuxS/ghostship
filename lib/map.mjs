import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

const STATUS_MAP = {
  ' ': 'open',
  '~': 'partial',
  x: 'verified',
  X: 'verified',
  '!': 'blocked',
};

const INACTIVE_RE = /^(?:status|state)\s*:\s*(paused|archived|closed|inactive)\b/i;

async function ifPresent(operation, target) {
  try {
    return await operation(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

export function toPosix(filePath) {
  return String(filePath).split(sep).join('/');
}

export function defaultWorldsDir() {
  const configured = process.env.GHOSTSHIP_WORLDS_DIR?.trim();
  if (configured) return resolve(configured);
  return join(homedir(), '.ghostship', 'worlds');
}

export function normalizeProjectKey(name) {
  return String(name ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function projectMatchesDir(dirName, projectHint) {
  const dirKey = normalizeProjectKey(dirName);
  if (!dirKey) return false;
  const hints = Array.isArray(projectHint) ? projectHint : [projectHint];
  for (const raw of hints) {
    const hintKey = normalizeProjectKey(raw);
    if (!hintKey) continue;
    if (dirKey === hintKey) return true;
    if (dirKey.length >= 4 && hintKey.includes(dirKey)) return true;
    if (hintKey.length >= 4 && dirKey.includes(hintKey)) return true;
  }
  return false;
}

function extractCommitSha(proof) {
  if (!proof) return null;
  const match = String(proof).match(/\bcommit\s+`?([0-9a-f]{7,40})\b/i);
  return match ? match[1].toLowerCase() : null;
}

function parseNodeMeta(rawText) {
  const parts = rawText.split(/\s+\|\s+/);
  const label = parts[0].trim();
  let verify = null;
  let proof = null;
  let blocker = null;

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i].trim();
    const verifyMatch = part.match(/^(?:verify|measure|oracle|check)\s*:\s*(.+)$/i);
    if (verifyMatch) {
      verify = verifyMatch[1].trim();
      continue;
    }
    const proofMatch = part.match(/^(?:proof|evidence)\s*:\s*(.+)$/i);
    if (proofMatch) {
      proof = proofMatch[1].trim();
      continue;
    }
    const blockerMatch = part.match(/^blocker\s*:\s*(.+)$/i);
    if (blockerMatch) {
      blocker = blockerMatch[1].trim();
    }
  }

  return { label, verify, proof, blocker, commitSha: extractCommitSha(proof) };
}

export function parseCompletenessMap(markdown, filePath = null) {
  const text = String(markdown ?? '');
  const lines = text.split(/\r?\n/);
  let title = null;
  let ask = null;
  let references = null;
  let session = null;
  let active = true;
  let inFence = false;
  let section = null;

  const nodes = [];
  const stack = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (!title) {
      const h1 = trimmed.match(/^#\s+(.+)$/);
      if (h1) {
        title = h1[1].trim();
        continue;
      }
    }

    if (INACTIVE_RE.test(trimmed) || /<!--\s*ghostship:inactive\s*-->/i.test(trimmed)) {
      active = false;
      continue;
    }

    const binding = trimmed.match(/^session:\s*(\S+)$/i);
    if (binding && !section && !nodes.length) {
      session = binding[1];
      continue;
    }

    const heading = trimmed.match(/^#{2,3}\s+(.+)$/);
    if (heading) {
      section = heading[1].trim().toLowerCase();
      continue;
    }

    const askInline = trimmed.match(/^(?:-\s*)?(?:\*\*)?ask(?:\*\*)?\s*:\s*(.+)$/i);
    if (askInline && !ask) {
      ask = askInline[1].trim();
      continue;
    }

    const refInline = trimmed.match(/^(?:-\s*)?(?:\*\*)?references?(?:\*\*)?\s*:\s*(.+)$/i);
    if (refInline && !references) {
      references = refInline[1].trim();
      continue;
    }

    const itemMatch = line.match(/^([ \t]*)[-*]\s+\[([ xX~!])\]\s+(.+)$/);
    if (itemMatch) {
      const indent = itemMatch[1].replaceAll('\t', '  ').length;
      const status = STATUS_MAP[itemMatch[2]];
      const meta = parseNodeMeta(itemMatch[3]);
      while (stack.length && stack[stack.length - 1].indent >= indent) {
        stack.pop();
      }
      const parent = stack.length ? stack[stack.length - 1].node : null;
      const node = {
        line: i + 1,
        indent,
        status,
        label: meta.label,
        verify: meta.verify,
        proof: meta.proof,
        blocker: meta.blocker,
        commitSha: meta.commitSha,
        parentLine: parent ? parent.line : null,
        breadcrumb: parent ? `${parent.breadcrumb} > ${meta.label}` : meta.label,
        children: [],
      };
      if (parent) parent.children.push(node);
      nodes.push(node);
      stack.push({ indent, node });
      continue;
    }

    if (section === 'ask' && trimmed && !ask) {
      ask = trimmed.replace(/^[-*]\s+/, '').trim();
    } else if ((section === 'references' || section === 'reference') && trimmed && !references) {
      references = trimmed.replace(/^[-*]\s+/, '').trim();
    }
  }

  const invalidParentClosures = [];
  function hasUnresolvedDescendant(node) {
    let unresolved = false;
    node.subtreeVerified = node.status === 'verified';
    for (const child of node.children) {
      const childUnresolved = hasUnresolvedDescendant(child);
      if (!child.subtreeVerified) node.subtreeVerified = false;
      if (child.status === 'open' || child.status === 'partial' || childUnresolved) {
        unresolved = true;
      }
    }
    if (node.status === 'verified' && unresolved) {
      invalidParentClosures.push(node);
    }
    return unresolved;
  }

  for (const node of nodes) {
    if (node.parentLine === null) {
      hasUnresolvedDescendant(node);
    }
  }

  const contentHash = createHash('sha256').update(text).digest('hex').slice(0, 12);

  return {
    filePath: filePath ? toPosix(filePath) : null,
    title,
    ask,
    references,
    session,
    active,
    contentHash,
    nodes,
    invalidParentClosures,
  };
}

export function summarizeCompletenessMap(parsed) {
  const openNodes = [];
  const partialNodes = [];
  const verifiedNodes = [];
  const blockedNodes = [];
  const missingVerifyLeaves = [];
  const verifiedCheckpoints = [];
  const seenCheckpoints = new Set();

  for (const node of parsed.nodes) {
    if (node.status === 'open') openNodes.push(node);
    else if (node.status === 'partial') partialNodes.push(node);
    else if (node.status === 'verified') {
      verifiedNodes.push(node);
      if (node.commitSha && node.subtreeVerified && !seenCheckpoints.has(node.commitSha)) {
        seenCheckpoints.add(node.commitSha);
        verifiedCheckpoints.push({
          sha: node.commitSha,
          line: node.line,
          label: node.label,
          breadcrumb: node.breadcrumb,
        });
      }
    } else if (node.status === 'blocked') blockedNodes.push(node);

    const isLeaf = node.children.length === 0;
    if (isLeaf && (node.status === 'open' || node.status === 'partial') && !node.verify) {
      missingVerifyLeaves.push(node);
    }
  }

  const invalidParents = parsed.invalidParentClosures.length;
  const unresolved = openNodes.length + partialNodes.length + invalidParents;
  // A map records evidence for individual items, not Git ancestry or a safe rollback.
  verifiedCheckpoints.sort((a, b) => a.sha.localeCompare(b.sha));

  return {
    filePath: parsed.filePath,
    title: parsed.title,
    ask: parsed.ask,
    references: parsed.references,
    session: parsed.session,
    active: parsed.active,
    contentHash: parsed.contentHash,
    counts: {
      total: parsed.nodes.length,
      open: openNodes.length,
      partial: partialNodes.length,
      verified: verifiedNodes.length,
      blocked: blockedNodes.length,
      unresolved,
      invalidParents,
      missingVerifyLeaves: missingVerifyLeaves.length,
    },
    latestCleanCheckpoint: null,
    verifiedCheckpoints,
    openNodes,
    partialNodes,
    blockedNodes,
    invalidParentClosures: parsed.invalidParentClosures,
    missingVerifyLeaves,
  };
}

export function formatMapRecencyBlock(summary, { maxItems = 20, maxChars = 3600 } = {}) {
  const c = summary.counts;
  const header = summary.title
    ? `${summary.title} (${summary.filePath ?? 'inline'})`
    : (summary.filePath ?? 'Completeness Map');

  const lines = [
    `[Completeness Map] ${header}`,
    `Progress: ${c.verified}/${c.total} verified | ${c.open} open [ ] | ${c.partial} awaiting Stranger [~] | ${c.blocked} blocked [!]`,
  ];
  if (summary.ask) lines.push(`Ask: ${summary.ask}`);
  if (summary.references) lines.push(`References: ${summary.references}`);
  if (summary.verifiedCheckpoints?.length) {
    const refs = summary.verifiedCheckpoints.map((cp) => cp.sha);
    lines.push(`Item proof commits (unordered, no rollback selected): ${refs.slice(0, 12).join(', ')}${refs.length > 12 ? ' ...' : ''}`);
  }

  if (summary.invalidParentClosures.length) {
    lines.push('Invalid parent closures (marked [x] while descendants remain open/partial):');
    for (const node of summary.invalidParentClosures.slice(0, 5)) {
      lines.push(`- [INVALID x] L${node.line} ${node.breadcrumb}`);
    }
  }

  const actionable = [
    ...summary.partialNodes.map((n) => ({ tag: '[~]', node: n })),
    ...summary.openNodes.map((n) => ({ tag: '[ ]', node: n })),
  ];

  if (actionable.length) {
    lines.push('Unresolved nodes (do not declare done until verified by fresh Stranger or explicitly reported as blocked):');
    let usedChars = lines.join('\n').length;
    let shown = 0;
    for (const { tag, node } of actionable) {
      if (shown >= maxItems) break;
      const suffix = node.verify ? ` | Verify: ${node.verify}` : ' | Verify: MISSING (define observable check)';
      const itemLine = `- ${tag} L${node.line} ${node.breadcrumb}${suffix}`;
      if (usedChars + itemLine.length + 1 > maxChars && shown > 0) break;
      lines.push(itemLine);
      usedChars += itemLine.length + 1;
      shown += 1;
    }
    const remaining = actionable.length - shown;
    if (remaining > 0) {
      lines.push(`... +${remaining} more unresolved nodes in ${summary.filePath ?? 'map'}`);
    }
  }

  if (summary.blockedNodes.length) {
    lines.push('Blocked nodes:');
    for (const node of summary.blockedNodes.slice(0, 5)) {
      const reason = node.blocker ? ` | Blocker: ${node.blocker}` : '';
      lines.push(`- [!] L${node.line} ${node.breadcrumb}${reason}`);
    }
  }

  return lines.join('\n');
}

export async function loadCompletenessMap(filePath) {
  const abs = resolve(filePath);
  const raw = await readFile(abs, 'utf8');
  return summarizeCompletenessMap(parseCompletenessMap(raw, abs));
}

export async function findActiveMaps({
  worldsDir = defaultWorldsDir(),
  projectName = null,
  maxAgeHours = 24,
  limit = 3,
  onlyUnresolved = false,
  includeInactive = false,
  now = new Date(),
} = {}) {
  const cutoffMs = now.getTime() - maxAgeHours * 3_600_000;
  const root = resolve(worldsDir);
  const hasFilter = Array.isArray(projectName)
    ? projectName.some((item) => normalizeProjectKey(item))
    : Boolean(normalizeProjectKey(projectName));
  const candidates = [];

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
      } else if (entry.isFile() && entry.name.endsWith('.map.md')) {
        if (depth === 0 && hasFilter) continue;
        const info = await ifPresent(stat, full);
        if (info && info.mtimeMs >= cutoffMs) {
          candidates.push({ full, mtimeMs: info.mtimeMs });
        }
      }
    }
  }

  await walk(root, 0);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results = [];
  for (const { full, mtimeMs } of candidates) {
    const raw = await ifPresent((p) => readFile(p, 'utf8'), full);
    if (!raw) continue;
    const summary = summarizeCompletenessMap(parseCompletenessMap(raw, full));
    if (!summary.active && !includeInactive) continue;
    if (summary.counts.total === 0) continue;
    if (onlyUnresolved && summary.counts.unresolved === 0) continue;
    results.push({ ...summary, mtimeMs });
    if (results.length >= limit) break;
  }

  return results;
}
