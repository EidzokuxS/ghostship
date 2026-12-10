import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPostCompactHook } from '../lib/hook.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

function runCli(args, input) {
  return new Promise((done) => {
    const child = execFile(process.execPath, [cli, ...args], (error, stdout, stderr) => {
      done({ code: child.exitCode ?? (error ? 1 : 0), stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

test('antigravity post-compact hook fires exactly once per new CHECKPOINT and lists recent world notes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-hook-agy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const worldsDir = join(dir, 'worlds');
  const stateDir = join(dir, 'state');
  await mkdir(join(worldsDir, 'demo'), { recursive: true });
  await mkdir(join(worldsDir, 'other-project'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  const notePath = join(worldsDir, 'demo', 'task.md');
  const bloatedBody = Array.from({ length: 140 }, (_, i) => `Line ${i + 1}: details`).join('\n') + '\n';
  await writeFile(notePath, bloatedBody, 'utf8');
  await writeFile(join(worldsDir, 'other-project', 'unrelated.md'), '# Unrelated\n', 'utf8');

  const transcript = join(dir, 'transcript.jsonl');
  await writeFile(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT' }) + '\n', 'utf8');

  // No checkpoint yet -> empty object, zero noise
  const before = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, cwd: join(dir, 'demo'), hookEventName: 'PreInvocation' },
    { host: 'antigravity', worldsDir, stateDir },
  );
  assert.deepEqual(before, {});

  // First compaction checkpoint -> fires once with SKILL.md and only matching project world note
  await writeFile(
    transcript,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT' }),
      JSON.stringify({ step_index: 42, type: 'CHECKPOINT', created_at: '2026-12-09T10:00:00Z' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const first = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, cwd: join(dir, 'demo'), hookEventName: 'PreInvocation' },
    { host: 'antigravity', worldsDir, stateDir },
  );
  const msg1 = first.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
  assert.match(msg1, /checkpoint #42/);
  assert.match(msg1, /SKILL\.md/);
  assert.match(msg1, /demo\/task\.md/);
  assert.match(msg1, /OVER CAP: 140 lines/);
  assert.doesNotMatch(msg1, /other-project/);

  // Subsequent turn without a new checkpoint -> silent
  const repeat = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, hookEventName: 'PreInvocation' },
    { host: 'antigravity', worldsDir, stateDir },
  );
  assert.deepEqual(repeat, {});

  // Second compaction checkpoint -> fires again for #99
  await writeFile(
    transcript,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT' }),
      JSON.stringify({ step_index: 42, type: 'CHECKPOINT', created_at: '2026-12-09T10:00:00Z' }),
      JSON.stringify({ step_index: 99, type: 'CHECKPOINT', created_at: '2026-12-09T11:00:00Z' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const second = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, hookEventName: 'PreInvocation' },
    { host: 'antigravity', worldsDir, stateDir },
  );
  const msg2 = second.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
  assert.match(msg2, /checkpoint #99/);
});

test('claude and codex post-compact hooks fire only when source is compact', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-hook-cc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const startup = await runPostCompactHook(
    { hook_event_name: 'SessionStart', source: 'startup' },
    { host: 'claude', worldsDir: dir },
  );
  assert.deepEqual(startup, {});

  const compactClaude = await runPostCompactHook(
    { hook_event_name: 'SessionStart', source: 'compact' },
    { host: 'claude', worldsDir: dir },
  );
  assert.equal(compactClaude.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(compactClaude.hookSpecificOutput?.additionalContext ?? '', /Post-Compact Grounding/);

  const compactCodex = await runPostCompactHook(
    { hook_event_name: 'SessionStart', source: 'compact' },
    { host: 'codex', worldsDir: dir },
  );
  assert.equal(compactCodex.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(compactCodex.hookSpecificOutput?.additionalContext ?? '', /SKILL\.md/);
});

test('CLI ghostship hook post-compact handles JSON stdin and outputs valid JSON', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-hook-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const transcript = join(dir, 'transcript.jsonl');
  await writeFile(transcript, JSON.stringify({ step_index: 12, type: 'CHECKPOINT' }) + '\n', 'utf8');

  const res = await runCli(
    ['hook', 'post-compact', '--host', 'antigravity', '--worlds-dir', dir, '--state-dir', dir],
    JSON.stringify({ conversationId: 'cli-test', transcriptPath: transcript }),
  );
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.match(parsed.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /checkpoint #12/);
});
