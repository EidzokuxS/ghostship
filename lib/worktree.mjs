import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Bound hook I/O. Only count regular, unignored text files reported by Git.
async function newFileLines(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size) return 0;
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(stat.size, 128 * 1024));
    const { bytesRead } = await handle.read(bytes);
    const sample = bytes.subarray(0, bytesRead);
    if (sample.includes(0)) return 0;
    let lines = bytesRead === stat.size && sample.at(-1) !== 10 ? 1 : 0;
    for (const byte of sample) if (byte === 10) lines++;
    return lines;
  } finally {
    await handle.close();
  }
}

export async function inspectWorktree(cwd, { maxLines = 600, maxFiles = 10 } = {}) {
  if (!cwd) return null;
  const git = async (...args) => (await exec('git', ['--no-optional-locks', ...args], {
    cwd, timeout: 1200, windowsHide: true, maxBuffer: 1024 * 1024,
  })).stdout;
  try {
    const status = await git('status', '--porcelain=v2', '--branch', '--no-renames', '-z', '-uall');
    const records = status.split('\0').filter(Boolean);
    const header = (name) => records.find((r) => r.startsWith(name))?.slice(name.length);
    const oid = header('# branch.oid ');
    const branch = header('# branch.head ');
    const head = oid === '(initial)' ? null : oid;
    const files = records.filter((r) => !r.startsWith('# '));
    const dirtyFiles = files.length;
    const added = files.filter((r) => r.startsWith('? '));
    const staged = files.filter((r) => r.startsWith('1 ') && r[2] !== '.').length;
    let changedLines = 0;
    if (dirtyFiles && dirtyFiles < maxFiles) {
      const sample = added.slice(0, 10);
      const diff = async (...refs) => {
        const stats = await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', ...refs, '--')
          .catch(() => '');
        let total = 0;
        for (const record of stats.split('\0')) {
          const [ins, del] = record.split('\t', 2);
          total += (Number(ins) || 0) + (Number(del) || 0);
        }
        return total;
      };
      const mixed = files.some((r) => r.startsWith('1 ') && r[2] !== '.' && r[3] !== '.');
      // Before the first commit compare the entire file against Git's empty tree.
      // This also counts intent-to-add entries and partially staged additions.
      let base = head;
      if (!base && dirtyFiles > added.length) {
        const format = await git('rev-parse', '--show-object-format').catch(() => '');
        base = createHash(format.trim() === 'sha256' ? 'sha256' : 'sha1').update('tree 0\0').digest('hex');
      }
      const [net, index, working, root] = await Promise.all([
        dirtyFiles > added.length ? diff(base) : 0,
        staged && (!head || mixed) ? diff('--cached') : 0,
        mixed ? diff() : 0,
        sample.length ? git('rev-parse', '--show-toplevel').catch(() => '') : '',
      ]);
      // Index and worktree changes can cancel each other against HEAD.
      changedLines = Math.max(net, index, working);
      if (root.trimEnd()) {
        const counts = await Promise.all(sample.map((record) =>
          newFileLines(join(root.trimEnd(), record.slice(2))).catch(() => 0)));
        for (const count of counts) changedLines += count;
      }
    }
    return {
      branch, head, dirtyFiles, staged, untracked: added.length,
      sprawl: dirtyFiles >= maxFiles || changedLines >= maxLines ? { dirtyFiles, changedLines } : null,
    };
  } catch {
    // Missing Git, an unavailable checkout or an oversized status is unknown, never clean.
    return null;
  }
}

export function formatWorktree(tree) {
  if (!tree) return '';
  const { branch, head, dirtyFiles, staged, untracked, sprawl } = tree;
  const state = dirtyFiles ? `changed paths: ${dirtyFiles} (${staged} staged, ${untracked} untracked)` : 'clean';
  const lines = [`Checkout: ${branch} @ ${head?.slice(0, 12) ?? 'unborn'}, ${state}.`];
  if (sprawl) {
    const size = sprawl.changedLines ? `At least ${sprawl.changedLines} changed lines. ` : '';
    lines.push(`[Commit Discipline] ${size}Check ownership and split independent changes. Run a focused check before committing only finished work. Preserve unrelated edits.`);
  }
  return lines.join('\n');
}
