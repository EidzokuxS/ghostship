import { lstat, readFile, readdir, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, pathKey, writeAtomic } from './platform.mjs';

const checkout = resolve(fileURLToPath(new URL('../', import.meta.url)));
const marker = '<!-- ghostship-skill -->';

async function ifPresent(operation, path) {
  try {
    return await operation(path);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

async function discoverSkillDirs() {
  const home = homedir();
  const hosts = ['.codex', '.claude', '.agents'].map((host) => join(home, host));
  const providers = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  for (const id of (await ifPresent(readdir, providers) ?? []).sort()) {
    hosts.push(join(providers, id, 'config'));
  }
  const dirs = [];
  for (const host of hosts) {
    if ((await ifPresent(stat, host))?.isDirectory()) dirs.push(join(host, 'skills'));
  }
  return dirs;
}

function skillPointer(kit) {
  const path = kit.split(sep).join('/');
  return Buffer.from([
    '---',
    'name: ghostship',
    'description: Work in living problem worlds and observe the finished surface over time.',
    '---',
    marker,
    '',
    `Read and follow \`${path}/SKILL.md\` for the full Ghostship skill.`,
    `Task notes live under \`~/.ghostship/worlds/<project>/<task>.md\`. Run \`ghostship sense\` or \`node "${path}/cli.mjs" sense\`.`,
    '',
  ].join('\n'));
}

async function linksToGhostship(dir, kitPaths) {
  const target = await ifPresent(realpath, dir);
  if (!target) return false;
  if (kitPaths.has(pathKey(target))) return true;

  const manifest = join(target, 'package.json');
  if (!(await ifPresent(lstat, manifest))?.isFile()) return false;
  try {
    const pkg = JSON.parse(await readFile(manifest, 'utf8'));
    return pkg?.name === 'ghostship' && pkg.bin?.ghostship === './cli.mjs';
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

async function manageSkill(dir, { install, dryRun, force, kitPaths, pointer }) {
  const report = (status, message) => ({ path: dir, status, ...(message && { message }) });
  const entry = await ifPresent(lstat, dir);
  if (entry?.isSymbolicLink()) {
    if (!install && !(await linksToGhostship(dir, kitPaths))) {
      return report('skipped_unowned', 'Link points outside Ghostship.');
    }
    if (dryRun) return report(install ? 'would_install' : 'would_remove');
    await unlink(dir);
    if (!install) return report('removed');
  } else {
    if (kitPaths.has(pathKey(dir))) return report('skipped_unowned', 'Path is a Ghostship checkout.');
    if (entry && !entry.isDirectory()) return report('skipped_unowned', 'Path is occupied by a file.');

    const file = join(dir, 'SKILL.md');
    const skill = entry && await ifPresent(lstat, file);
    if (skill && !skill.isFile() && !skill.isSymbolicLink()) {
      return report('skipped_unowned', 'SKILL.md is not a regular file.');
    }
    const current = skill?.isFile() ? await readFile(file) : undefined;
    if (install && current?.equals(pointer)) return report('unchanged');
    if (skill && !current?.includes(marker) && !force) {
      const message = install ? 'SKILL.md is unowned. Use --force to replace it.' : 'SKILL.md is unowned.';
      return report('skipped_unowned', message);
    }
    if (!install) {
      if (!skill) return report('not_installed');
      if (dryRun) return report('would_remove');
      await unlink(file);
      try {
        await rmdir(dir);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
      }
      return report('removed');
    }
  }

  if (dryRun) return report('would_install');
  await ensureDir(dir);
  await writeAtomic(join(dir, 'SKILL.md'), pointer);
  return report('installed');
}

export async function manageSkills(command, { dirs, force = false, dryRun = false } = {}) {
  const install = command === 'install';
  const kit = resolve(process.env.GHOSTSHIP_HOME || checkout);
  const kitPaths = new Set([pathKey(checkout), pathKey(kit)]);
  const pointer = install ? skillPointer(kit) : undefined;
  const roots = new Map((dirs ?? await discoverSkillDirs()).map((dir) => [pathKey(dir), resolve(dir)]));
  const results = [];
  for (const root of roots.values()) {
    const dir = join(root, 'ghostship');
    try {
      results.push(await manageSkill(dir, { install, dryRun, force, kitPaths, pointer }));
    } catch (error) {
      results.push({ path: dir, status: 'error', message: error.message });
    }
  }
  return results;
}
