import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, pathKey, writeAtomic, writeJson } from './platform.mjs';

const checkout = resolve(fileURLToPath(new URL('../', import.meta.url)));
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const RESERVED_SLUGS = new Set(['index', 'archive', 'history', 'usage']);

async function ifPresent(operation, target) {
  try {
    return await operation(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

export function defaultSkillsDir() {
  const configured = process.env.GHOSTSHIP_SKILLS_DIR?.trim();
  if (configured) return resolve(configured);
  return join(homedir(), '.ghostship', 'skills');
}

async function resolveSkillsRoot(dir) {
  const root = resolve(dir ?? defaultSkillsDir());
  const rootKey = pathKey(root);
  const checkoutKey = pathKey(checkout);
  if (rootKey === checkoutKey || rootKey.startsWith(checkoutKey + '/')) {
    throw new Error('Procedural skills directory must stay outside the Ghostship core checkout.');
  }
  return root;
}

export function assertValidSlug(name) {
  if (typeof name !== 'string' || !SLUG_RE.test(name) || RESERVED_SLUGS.has(name)) {
    throw new Error(`Invalid skill name "${name}". Use 1-64 lowercase letters, digits, or hyphens.`);
  }
  return name;
}

export function normalizeTags(tags) {
  if (!tags) return [];
  const raw = Array.isArray(tags) ? tags : String(tags).split(',');
  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    const tag = String(item).trim().toLowerCase();
    if (!tag) continue;
    if (!TAG_RE.test(tag)) {
      throw new Error(`Invalid tag "${item}". Use lowercase letters, digits, dots, underscores, or hyphens.`);
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      unique.push(tag);
    }
  }
  return unique;
}

function unquoteYaml(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

function quoteYaml(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').trim();
  if (!text) return '""';
  if (/[:#[\]{}&*!|>'"%@`]|^\s|\s$/.test(text)) return JSON.stringify(text);
  return text;
}

export function parseSkillMarkdown(raw, fallbackSlug = '') {
  const normalized = String(raw).replace(/\r\n/g, '\n');
  let meta = {};
  let body = normalized;
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (match) {
    body = match[2];
    let currentListKey = null;
    for (const line of match[1].split('\n')) {
      const listItem = line.match(/^\s*-\s+(.+)$/);
      if (listItem && currentListKey) {
        meta[currentListKey].push(unquoteYaml(listItem[1]));
        continue;
      }
      currentListKey = null;
      const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const [, key, rest] = kv;
      const trimmed = rest.trim();
      if (trimmed === '') {
        meta[key] = [];
        currentListKey = key;
      } else if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const inner = trimmed.slice(1, -1).trim();
        meta[key] = inner ? inner.split(',').map((part) => unquoteYaml(part)).filter(Boolean) : [];
      } else {
        meta[key] = unquoteYaml(trimmed);
      }
    }
  }
  const cleanBody = body.replace(/^\n+/, '');
  const fallbackDesc = cleanBody
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#')) ?? '';
  const tags = Array.isArray(meta.tags)
    ? meta.tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean)
    : typeof meta.tags === 'string' && meta.tags
      ? meta.tags.split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean)
      : [];
  return {
    name: typeof meta.name === 'string' && meta.name ? meta.name : fallbackSlug,
    description: typeof meta.description === 'string' && meta.description ? meta.description : fallbackDesc,
    tags,
    created: typeof meta.created === 'string' ? meta.created : null,
    updated: typeof meta.updated === 'string' ? meta.updated : null,
    body: cleanBody,
  };
}

export function formatSkillMarkdown({ name, description, tags = [], created, updated, body }) {
  const lines = [
    '---',
    `name: ${name}`,
    `description: ${quoteYaml(description)}`,
  ];
  if (tags.length) lines.push(`tags: [${tags.join(', ')}]`);
  if (created) lines.push(`created: ${created}`);
  if (updated) lines.push(`updated: ${updated}`);
  lines.push('---', '');
  const cleanBody = String(body ?? '').replace(/\r\n/g, '\n').replace(/^\n+/, '').trimEnd();
  if (cleanBody) lines.push(cleanBody, '');
  return lines.join('\n');
}

async function readUsage(root) {
  const file = join(root, '.usage.json');
  const raw = await ifPresent(readFile, file);
  if (!raw) return { version: 1, skills: {} };
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed && typeof parsed === 'object' && parsed.skills && typeof parsed.skills === 'object') {
      return { version: 1, skills: parsed.skills };
    }
  } catch {}
  return { version: 1, skills: {} };
}

async function writeUsage(root, usage) {
  await ensureDir(root);
  await writeJson(join(root, '.usage.json'), { version: 1, skills: usage.skills });
}

function isoDate(now) {
  return now.toISOString().slice(0, 10);
}

function stampId(now) {
  return now.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..+$/, '')
    + '-' + String(now.getUTCMilliseconds()).padStart(3, '0');
}

function scoreSkill(skill, tokens) {
  let score = 0;
  const name = skill.name.toLowerCase();
  const desc = skill.description.toLowerCase();
  const tags = skill.tags.map((tag) => tag.toLowerCase());
  const body = skill.body.toLowerCase();
  for (const token of tokens) {
    let matched = false;
    if (name === token) { score += 12; matched = true; }
    else if (name.includes(token)) { score += 8; matched = true; }
    if (tags.some((tag) => tag === token)) { score += 9; matched = true; }
    else if (tags.some((tag) => tag.includes(token))) { score += 5; matched = true; }
    if (desc.includes(token)) { score += 4; matched = true; }
    if (body.includes(token)) { score += 1; matched = true; }
    if (!matched) return 0;
  }
  return score;
}

export async function listSkills({ dir, tag, query } = {}) {
  const root = await resolveSkillsRoot(dir);
  const entries = await ifPresent((path) => readdir(path, { withFileTypes: true }), root);
  if (!entries) return [];
  const usage = await readUsage(root);
  const tagFilter = tag ? String(tag).trim().toLowerCase() : null;
  const tokens = query ? String(query).trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
  const items = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const file = join(root, entry.name, 'SKILL.md');
    const raw = await ifPresent(readFile, file);
    if (!raw) continue;
    const parsed = parseSkillMarkdown(raw.toString('utf8'), entry.name);
    if (tagFilter && !parsed.tags.includes(tagFilter)) continue;
    const score = tokens.length ? scoreSkill(parsed, tokens) : 0;
    if (tokens.length && score === 0) continue;
    const stats = usage.skills[entry.name] ?? {};
    items.push({
      name: entry.name,
      description: parsed.description,
      tags: parsed.tags,
      created: parsed.created,
      updated: parsed.updated,
      uses: Number.isFinite(stats.uses) ? stats.uses : 0,
      lastUsed: stats.lastUsed ?? null,
      path: file,
      ...(tokens.length ? { score } : {}),
    });
  }

  items.sort((a, b) => {
    if (tokens.length && b.score !== a.score) return b.score - a.score;
    if (b.uses !== a.uses) return b.uses - a.uses;
    return a.name.localeCompare(b.name);
  });
  return items;
}

export async function showSkill(name, { dir, track = true, now = new Date() } = {}) {
  const slug = assertValidSlug(name);
  const root = await resolveSkillsRoot(dir);
  const file = join(root, slug, 'SKILL.md');
  const raw = await ifPresent(readFile, file);
  if (!raw) throw new Error(`Skill "${slug}" not found in ${root}.`);
  const text = raw.toString('utf8');
  const parsed = parseSkillMarkdown(text, slug);
  const usage = await readUsage(root);
  const entry = usage.skills[slug] ?? { uses: 0, firstUsed: null, lastUsed: null };
  if (track) {
    const timestamp = now.toISOString();
    entry.uses = (Number.isFinite(entry.uses) ? entry.uses : 0) + 1;
    entry.firstUsed = entry.firstUsed ?? timestamp;
    entry.lastUsed = timestamp;
    usage.skills[slug] = entry;
    await writeUsage(root, usage);
  }
  return {
    name: slug,
    description: parsed.description,
    tags: parsed.tags,
    created: parsed.created,
    updated: parsed.updated,
    uses: entry.uses,
    lastUsed: entry.lastUsed,
    path: file,
    body: parsed.body,
    raw: text,
  };
}

async function snapshotHistory(root, slug, previousRaw, now) {
  const historyDir = join(root, '.history', slug);
  await ensureDir(historyDir);
  const hash = createHash('sha256').update(previousRaw).digest('hex').slice(0, 8);
  const versionId = `${stampId(now)}-${hash}`;
  const snapshotPath = join(historyDir, `${versionId}.md`);
  await writeAtomic(snapshotPath, previousRaw);
  return { versionId, snapshotPath };
}

export async function saveSkill(name, { dir, description, tags, body, now = new Date() } = {}) {
  const slug = assertValidSlug(name);
  const root = await resolveSkillsRoot(dir);
  const skillDir = join(root, slug);
  const file = join(skillDir, 'SKILL.md');
  const existingRaw = await ifPresent(readFile, file);
  const existing = existingRaw ? parseSkillMarkdown(existingRaw.toString('utf8'), slug) : null;

  const nextDescription = (description ?? existing?.description ?? '').trim();
  if (!nextDescription) throw new Error('skill save requires --description for a new skill.');
  const nextTags = tags !== undefined ? normalizeTags(tags) : (existing?.tags ?? []);
  const nextBody = body !== undefined ? String(body) : (existing?.body ?? '');
  if (!nextBody.trim()) throw new Error('skill save requires markdown content via --file, --body, or stdin.');

  const today = isoDate(now);
  const formatted = formatSkillMarkdown({
    name: slug,
    description: nextDescription,
    tags: nextTags,
    created: existing?.created ?? today,
    updated: today,
    body: nextBody,
  });

  if (existingRaw && existingRaw.toString('utf8') === formatted) {
    return { name: slug, status: 'unchanged', path: file, snapshot: null };
  }

  let snapshot = null;
  if (existingRaw) {
    snapshot = await snapshotHistory(root, slug, existingRaw, now);
  }

  await ensureDir(skillDir);
  await writeAtomic(file, formatted);
  return {
    name: slug,
    status: existingRaw ? 'updated' : 'created',
    path: file,
    tags: nextTags,
    snapshot: snapshot?.versionId ?? null,
  };
}

export async function rollbackSkill(name, { dir, version, now = new Date() } = {}) {
  const slug = assertValidSlug(name);
  const root = await resolveSkillsRoot(dir);
  const historyDir = join(root, '.history', slug);
  const entries = (await ifPresent(readdir, historyDir) ?? [])
    .filter((entry) => entry.endsWith('.md'))
    .sort();
  if (!entries.length) throw new Error(`No revision history found for skill "${slug}".`);

  let chosen;
  if (version) {
    const matches = entries.filter((entry) => entry === version || entry === `${version}.md` || entry.startsWith(version));
    if (!matches.length) throw new Error(`Version "${version}" not found for skill "${slug}".`);
    if (matches.length > 1) throw new Error(`Version prefix "${version}" is ambiguous for skill "${slug}".`);
    chosen = matches[0];
  } else {
    chosen = entries[entries.length - 1];
  }

  const skillDir = join(root, slug);
  const file = join(skillDir, 'SKILL.md');
  const currentRaw = await ifPresent(readFile, file);
  const targetRaw = await readFile(join(historyDir, chosen));
  let previousSnapshot = null;
  if (currentRaw && !currentRaw.equals(targetRaw)) {
    previousSnapshot = await snapshotHistory(root, slug, currentRaw, now);
  }

  await ensureDir(skillDir);
  await writeAtomic(file, targetRaw);
  return {
    name: slug,
    status: 'rolled_back',
    restoredVersion: basename(chosen, '.md'),
    previousSnapshot: previousSnapshot?.versionId ?? null,
    path: file,
  };
}

async function archiveSkillDir(root, slug, now) {
  const source = join(root, slug);
  const info = await ifPresent(lstat, source);
  if (!info) throw new Error(`Skill "${slug}" not found in ${root}.`);
  const archiveRoot = join(root, '.archive');
  await ensureDir(archiveRoot);
  let target = join(archiveRoot, `${slug}-${stampId(now)}`);
  let suffix = 1;
  while (await ifPresent(lstat, target)) {
    target = join(archiveRoot, `${slug}-${stampId(now)}-${suffix++}`);
  }
  await rename(source, target);
  return target;
}

export async function removeSkill(name, { dir, purge = false, now = new Date() } = {}) {
  const slug = assertValidSlug(name);
  const root = await resolveSkillsRoot(dir);
  const source = join(root, slug);
  const info = await ifPresent(lstat, source);
  if (!info) throw new Error(`Skill "${slug}" not found in ${root}.`);

  let archivedTo = null;
  if (purge) {
    await rm(source, { recursive: true, force: true });
  } else {
    archivedTo = await archiveSkillDir(root, slug, now);
  }

  const usage = await readUsage(root);
  if (Object.hasOwn(usage.skills, slug)) {
    delete usage.skills[slug];
    await writeUsage(root, usage);
  }
  return { name: slug, status: purge ? 'purged' : 'archived', archivedTo };
}

function parseReferenceTime(value, fallbackMs) {
  if (!value) return fallbackMs;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallbackMs;
}

export async function pruneSkills({ dir, days = 30, minUses = 0, apply = false, now = new Date() } = {}) {
  const root = await resolveSkillsRoot(dir);
  const skills = await listSkills({ dir: root });
  const cutoffMs = now.getTime() - days * 86_400_000;
  const candidates = [];
  const usage = apply ? await readUsage(root) : null;
  let usageDirty = false;

  for (const skill of skills) {
    if (skill.uses > minUses) continue;
    const fileStat = await stat(skill.path);
    const referenceMs = skill.lastUsed
      ? parseReferenceTime(skill.lastUsed, fileStat.mtimeMs)
      : parseReferenceTime(skill.updated ?? skill.created, fileStat.mtimeMs);
    if (referenceMs > cutoffMs) continue;
    const ageDays = Math.floor((now.getTime() - referenceMs) / 86_400_000);
    if (apply) {
      const archivedTo = await archiveSkillDir(root, skill.name, now);
      if (Object.hasOwn(usage.skills, skill.name)) {
        delete usage.skills[skill.name];
        usageDirty = true;
      }
      candidates.push({ name: skill.name, uses: skill.uses, ageDays, status: 'archived', archivedTo });
    } else {
      candidates.push({ name: skill.name, uses: skill.uses, ageDays, status: 'would_archive', path: skill.path });
    }
  }

  if (apply && usageDirty) await writeUsage(root, usage);
  return candidates;
}
