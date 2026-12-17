import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectUncommittedSprawl, readLastAssistantText, runPostCompactHook, runStopHook } from '../lib/hook.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

function runCli(args, input) {
  return new Promise((done) => {
    const child = execFile(process.execPath, [cli, ...args], (error, stdout, stderr) => {
      done({ code: child.exitCode ?? (error ? 1 : 0), stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

test('Stop can read past metadata within a turn without grading the previous turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-stop-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'transcript.jsonl');
  const answer = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Current reply' });
  await writeFile(path, answer + '\n' + '{"type":"CHECKPOINT"}\n'.repeat(150));
  assert.equal(await readLastAssistantText(path), 'Current reply');
  const history = answer + '\n' + '{"type":"CHECKPOINT"}\n'.repeat(150);
  const recent = { type: 'PLANNER_RESPONSE', tool_calls: [], content: 'Latest reply' };
  await writeFile(path, history + JSON.stringify(recent));
  assert.equal(await readLastAssistantText(path), recent.content);
  await writeFile(path, history + JSON.stringify({ ...recent, tool_calls: [{ name: 'read' }] }));
  assert.equal(await readLastAssistantText(path), '');
  for (const prompt of [{ type: 'USER_INPUT' }, { role: 'user' }, { type: 'user' }]) {
    await writeFile(path, answer + '\n' + JSON.stringify(prompt) + '\n');
    assert.equal(await readLastAssistantText(path), '');
  }
});

test('Stop uses the requested turn when a full transcript trails it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-stop-sibling-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'transcript.jsonl');
  const full = join(dir, 'transcript_full.jsonl');
  const reply = { type: 'PLANNER_RESPONSE', step_index: 7, content: 'Previous reply' };
  const checkpoints = '\n{"type":"CHECKPOINT"}'.repeat(150);
  await writeFile(full, JSON.stringify(reply) + checkpoints);
  await writeFile(path, JSON.stringify({ type: 'USER_INPUT', step_index: 8 }));
  assert.equal(await readLastAssistantText(path), '');
  const current = { ...reply, step_index: 9, content: 'Current reply' };
  await writeFile(path, JSON.stringify(current));
  assert.equal(await readLastAssistantText(path), current.content);
  const expanded = { ...current, content: current.content + ' with the full details' };
  await writeFile(full, JSON.stringify(expanded) + checkpoints);
  assert.equal(await readLastAssistantText(path), expanded.content);
  const next = JSON.stringify({ type: 'USER_INPUT', step_index: 10 });
  await writeFile(full, JSON.stringify(expanded) + '\n' + next + checkpoints);
  assert.equal(await readLastAssistantText(path), '');
  await writeFile(full, JSON.stringify(expanded) + '\n' + next + '\n' +
    JSON.stringify({ ...current, step_index: 11, content: 'Different reply' }));
  assert.equal(await readLastAssistantText(path), '');
  await writeFile(full, JSON.stringify(expanded));
  await writeFile(path, JSON.stringify({ ...current, tool_calls: [{ name: 'read' }] }));
  assert.equal(await readLastAssistantText(path), '');
});

test('antigravity post-compact hook injects actual open Completeness Map nodes without line-cap scolding', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-hook-agy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const worldsDir = join(dir, 'worlds');
  const stateDir = join(dir, 'state');
  await mkdir(join(worldsDir, 'demo-app'), { recursive: true });
  await mkdir(join(worldsDir, 'other-project'), { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const logPath = join(worldsDir, 'demo-app', 'combat.md');
  const longLog = Array.from({ length: 160 }, (_, i) => `Line ${i + 1}: log details`).join('\n') + '\n';
  await writeFile(logPath, longLog, 'utf8');

  const mapPath = join(worldsDir, 'demo-app', 'combat.map.md');
  await writeFile(
    mapPath,
    [
      '# Completeness Map: Combat Feel',
      'Session: conv-1',
      'Ask: Make combat snappy and lethal.',
      '- [~] Hitstop and knockback | Verify: 60ms strip capture',
      '- [ ] Death-to-retry latency <= 500ms | Verify: sweep timing trace',
    ].join('\n') + '\n',
    'utf8',
  );
  await writeFile(join(worldsDir, 'other-project', 'unrelated.map.md'), '# Other\n- [ ] Ignore\n', 'utf8');

  const transcript = join(dir, 'transcript.jsonl');
  await writeFile(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT' }) + '\n', 'utf8');

  // Turn 1 with no checkpoint yet -> injects active Completeness Map into recency
  const turn1 = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, cwd: join(dir, 'Demo App'), invocationNum: 1 },
    { host: 'antigravity', worldsDir, stateDir },
  );
  const turn1Msg = turn1.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
  assert.match(turn1Msg, /\[Completeness Map\]/);
  assert.match(turn1Msg, /Death-to-retry latency/);
  assert.doesNotMatch(turn1Msg, /other-project/);

  // Turn 2 with unchanged map and no checkpoint -> silent
  const turn2 = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, cwd: join(dir, 'Demo App'), invocationNum: 2 },
    { host: 'antigravity', worldsDir, stateDir },
  );
  assert.deepEqual(turn2, {});

  // First compaction checkpoint -> fires once with SKILL.md, work log (NO OVER CAP), and actual open map nodes
  await writeFile(
    transcript,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT' }),
      JSON.stringify({ step_index: 42, type: 'CHECKPOINT', created_at: '2026-12-09T10:00:00Z' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const first = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, cwd: join(dir, 'Demo App'), invocationNum: 3 },
    { host: 'antigravity', worldsDir, stateDir },
  );
  const msg1 = first.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
  assert.match(msg1, /checkpoint #42/);
  assert.match(msg1, /SKILL\.md/);
  assert.match(msg1, /demo-app\/combat\.md/);
  assert.doesNotMatch(msg1, /OVER CAP/);
  assert.match(msg1, /Hitstop and knockback/);
  assert.match(msg1, /Death-to-retry latency/);

  // Periodic refresh after mapRefreshInterval turns -> re-injects open nodes
  const turn9 = await runPostCompactHook(
    { conversationId: 'conv-1', transcriptPath: transcript, cwd: join(dir, 'Demo App'), invocationNum: 9 },
    { host: 'antigravity', worldsDir, stateDir },
  );
  assert.match(turn9.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /\[Completeness Map\]/);
});

test('claude and codex hooks inject map on startup only when active and full grounding on compact', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-hook-cc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const startupEmpty = await runPostCompactHook(
    { hook_event_name: 'SessionStart', source: 'startup', cwd: join(dir, 'proj') },
    { host: 'claude', worldsDir: dir },
  );
  assert.deepEqual(startupEmpty, {});

  await mkdir(join(dir, 'proj'), { recursive: true });
  await writeFile(join(dir, 'proj', 'work.map.md'), '# Work\nSession: current\n- [ ] Real check | Verify: live run\n', 'utf8');

  const startupWithMap = await runPostCompactHook(
    { hook_event_name: 'SessionStart', session_id: 'current', source: 'startup', cwd: join(dir, 'proj') },
    { host: 'claude', worldsDir: dir },
  );
  assert.match(startupWithMap.hookSpecificOutput?.additionalContext ?? '', /Real check/);

  const compactCodex = await runPostCompactHook(
    { hook_event_name: 'SessionStart', session_id: 'current', source: 'compact', cwd: join(dir, 'proj') },
    { host: 'codex', worldsDir: dir },
  );
  const ctx = compactCodex.hookSpecificOutput?.additionalContext ?? '';
  assert.match(ctx, /Post-Compact Grounding/);
  assert.match(ctx, /Real check/);
});

test('convergence Stop hook blocks premature completion once and allows honest stops', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-stop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const worldsDir = join(dir, 'worlds');
  const stateDir = join(dir, 'state');
  await mkdir(join(worldsDir, 'game-proj'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(worldsDir, 'game-proj', 'stance.map.md'),
    '# Stance\nSession: stop-1\nAsk: Fix idle stance on all actors\n- [ ] Back-of-head hair coverage | Verify: rear close-up\n',
    'utf8',
  );

  const transcript = join(dir, 'transcript.jsonl');
  await writeFile(
    transcript,
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'All done! Everything works great.' }) + '\n',
    'utf8',
  );

  // Legitimate stop -> silent
  const allowed = await runStopHook(
    {
      conversationId: 'stop-1',
      transcriptPath: transcript,
      cwd: join(dir, 'game-proj'),
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
    },
    {
      host: 'antigravity',
      worldsDir,
      stateDir,
      decisionClient: async () => ({ verdict: 'legitimate_stop', blockProb: 0.08 }),
    },
  );
  assert.deepEqual(allowed, {});

  // Premature completion -> blocks with decision="continue" and lists unresolved node
  const blockedAgy = await runStopHook(
    {
      conversationId: 'stop-1',
      transcriptPath: transcript,
      cwd: join(dir, 'game-proj'),
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
    },
    {
      host: 'antigravity',
      worldsDir,
      stateDir,
      decisionClient: async () => ({ verdict: 'premature_completion', blockProb: 0.92 }),
    },
  );
  assert.equal(blockedAgy.decision, 'continue');
  assert.match(blockedAgy.reason, /Back-of-head hair coverage/);

  // Same reply/map state does not loop forever
  const secondTry = await runStopHook(
    {
      conversationId: 'stop-1',
      transcriptPath: transcript,
      cwd: join(dir, 'game-proj'),
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
    },
    {
      host: 'antigravity',
      worldsDir,
      stateDir,
      decisionClient: async () => ({ verdict: 'premature_completion', blockProb: 0.92 }),
    },
  );
  assert.deepEqual(secondTry, {});

  // Claude / Codex returns decision="block"
  await writeFile(join(worldsDir, 'game-proj', 'stance.map.md'),
    '# Stance\nSession: cc-1\n- [ ] Back-of-head hair coverage | Verify: rear close-up\n');
  const blockedClaude = await runStopHook(
    {
      session_id: 'cc-1',
      cwd: join(dir, 'game-proj'),
      last_assistant_message: 'Done, everything is ready!',
    },
    {
      host: 'claude',
      worldsDir,
      stateDir,
      decisionClient: async () => ({ verdict: 'premature_completion', blockProb: 0.88 }),
    },
  );
  assert.equal(blockedClaude.decision, 'block');
  assert.match(blockedClaude.reason, /Back-of-head hair coverage/);
});

test('resume and Stop share task identity, while paired handoffs stay local and outlive age cutoffs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-resume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'desk');
  await mkdir(project);
  const map = join(project, 'my.map.md');
  const note = join(project, 'my.md');
  const owned = 'Session: owner\n- [~] Current task | Verify: direct use';
  await writeFile(map, owned);
  await writeFile(note, 'Handoff: old\n```npm test```\nHandoff: clicked twice, retry pending\nprivate details\n'
    + '~~~md\nHandoff: example\n~~~\n````\n```\nHandoff: example\n````');
  await writeFile(join(project, 'other.map.md'), 'Session: other\n- [ ] Other task');
  await writeFile(join(project, 'legacy.map.md'), '- [ ] Previous task');
  await writeFile(join(project, 'superseded.map.md'), 'Session: owner\nStatus: archived\n- [ ] Archived task');
  const opts = { worldsDir: dir, stateDir: dir, now: new Date(Date.now() + 96 * 3600000) };
  const input = { cwd: join(dir, 'Desk'), session_id: 'owner', conversationId: 'owner', source: 'compact' };
  for (const host of ['codex', 'claude', 'antigravity']) {
    const res = JSON.stringify(await runPostCompactHook({ ...input, invocationNum: 1 }, { ...opts, host }));
    assert.match(res, /Current task/);
    assert.match(res, /clicked twice/);
    assert.doesNotMatch(res, /Other task|Previous task|private details|Handoff: old|Handoff: example/);
    assert.deepEqual(await runPostCompactHook({ ...input, agent_type: 'default', role: 'Stranger' }, { ...opts, host }), {});
  }
  await writeFile(note, 'Handoff: second observation');
  const updated = await runPostCompactHook({ ...input, invocationNum: 2 }, opts);
  assert.match(JSON.stringify(updated), /second observation/);
  await writeFile(note, 'Handoff: second observation\nSome command output');
  assert.deepEqual(await runPostCompactHook({ ...input, invocationNum: 3 }, opts), {});
  const decisions = [];
  const stop = () => runStopHook({ ...input, last_assistant_message: 'Ready' },
    { ...opts, host: 'codex', decisionClient: async ({ mapBlock }) => decisions.push(mapBlock) });
  await stop();
  assert.match(decisions[0], /Current task/);
  assert.doesNotMatch(decisions[0], /Other task|Previous task|second observation/);
  await writeFile(map, owned.replace('[~]', '[x]'));
  await stop();
  await writeFile(map, 'Status: paused\n' + owned);
  await stop();
  assert.equal(decisions.length, 1);
});

test('a correction survives a stale handoff locally without briefing the observer or the Stop service', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-direction-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  const input = { cwd, source: 'resume', session_id: 'lead', conversationId: 'lead', invocationNum: 1 };
  const opts = { worldsDir: dir, stateDir: dir };
  const log = join(cwd, 'report.md');
  await writeFile(join(cwd, 'report.map.md'), 'Session: lead\nAsk: Deliver report\n- [ ] Design tutorial');
  const note = 'Correction: obsolete\nHandoff: Design tutorial\nCorrection: Keep output private\n'
    + '~~~\nCorrection: fenced example\n~~~\nLookout: previous opinion';
  await writeFile(log, note);
  for (const host of ['codex', 'claude', 'antigravity']) {
    const options = { ...opts, host };
    const output = JSON.stringify(await runPostCompactHook(input, options));
    assert.match(output, /Ask: Deliver report/);
    assert.match(output, /Correction: Keep output private/);
    assert.match(output, /Lookout.*skills\/lookout\.md/);
    assert.doesNotMatch(output, /obsolete|fenced example|previous opinion/);
    const blind = { ...input, agent_type: 'default', role: 'Lookout', source: 'compact' };
    assert.deepEqual(await runPostCompactHook(blind, options), {});
    await runStopHook({ ...blind, last_assistant_message: 'Ready', terminationReason: 'NO_TOOL_CALL' },
      { ...options, decisionClient: () => assert.fail('observer must be isolated') });
  }
  await writeFile(log, note + '\nCorrection: Use the existing channel');
  const refresh = await runPostCompactHook({ ...input, invocationNum: 2 }, opts);
  assert.match(JSON.stringify(refresh), /Use the existing channel/);
  await writeFile(log, note + '\nCorrection: Use the existing channel\nLookout: no conflict');
  assert.deepEqual(await runPostCompactHook({ ...input, invocationNum: 3 }, opts), {});
  const calls = [];
  await runStopHook({ ...input, last_assistant_message: 'Ready' },
    { ...opts, host: 'codex', decisionClient: (call) => calls.push(call) });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /existing channel|previous opinion|private|no conflict/);
  const handoff = 'Handoff: ' + 'проверка 🔍 '.repeat(100);
  const correction = 'Correction: Proceed ' + 'with care '.repeat(100);
  await writeFile(log, handoff + 'pending\n' + correction + 'only after approval');
  const long = await runPostCompactHook({ ...input, invocationNum: 4 }, opts);
  assert.ok(long.injectSteps[0].systemMessage.systemMessage.includes(handoff + 'pending\n' + correction + 'only after approval'));
  await writeFile(log, handoff + 'pending\n' + correction + 'only after a second approval');
  const changed = await runPostCompactHook({ ...input, invocationNum: 5 }, opts);
  assert.ok(changed.injectSteps[0].systemMessage.systemMessage.includes(correction + 'only after a second approval'));
  await writeFile(log, handoff + 'confirmed\n' + correction + 'only after a second approval');
  const refreshed = await runPostCompactHook({ ...input, invocationNum: 6 }, opts);
  assert.ok(refreshed.injectSteps[0].systemMessage.systemMessage.includes(handoff + 'confirmed'));
});

test('only the current owner recovers a correction written before reopening a checked plan', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-reopen-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'desk');
  await mkdir(cwd);
  const file = join(cwd, 'job.map.md');
  const plan = 'Session: lead\n~~~md\nSession: former\n~~~\n- [x] Stale plan';
  await writeFile(file, plan);
  await writeFile(join(cwd, 'job.md'), '\ufeffCorrection: Use the new target\nHandoff: Publish old draft');
  const input = { cwd, source: 'resume', session_id: 'lead', invocationNum: 1 };
  for (const host of ['codex', 'claude', 'antigravity']) {
    const opts = { host, worldsDir: dir, stateDir: dir };
    const resumed = JSON.stringify(await runPostCompactHook(input, opts));
    assert.match(resumed, /Use the new target/);
    assert.doesNotMatch(resumed, /Stale plan|Publish old draft/);
    const other = await runPostCompactHook({ ...input, session_id: 'former' }, opts);
    assert.doesNotMatch(JSON.stringify(other), /Use the new target/);
    await runStopHook({ ...input, last_assistant_message: 'Ready', terminationReason: 'NO_TOOL_CALL' },
      { ...opts, decisionClient: () => assert.fail('checked plan cannot arm Stop') });
  }
  const transfer = { ...input, session_id: 'next' };
  const agy = { host: 'antigravity', worldsDir: dir, stateDir: dir };
  const log = join(cwd, 'job.md');
  await utimes(log, new Date(1), new Date(1));
  await writeFile(file, plan.replace('Session: lead', 'Session: next'));
  assert.match(JSON.stringify(await runPostCompactHook(transfer, agy)), /Use the new target/);
  assert.doesNotMatch(JSON.stringify(await runPostCompactHook(input, agy)), /Use the new target/);
  await writeFile(log, 'Correction: Use the new target\nLookout: noted');
  assert.deepEqual(await runPostCompactHook({ ...transfer, invocationNum: 2 }, agy), {});
  await writeFile(file, plan);
  const restore = async () => JSON.stringify(await runPostCompactHook(input,
    { host: 'codex', worldsDir: dir, stateDir: dir }));
  assert.match(await restore(), /Use the new target/);
  await writeFile(file, 'Status: closed\n' + plan);
  assert.doesNotMatch(await restore(), /Use the new target/);
  await writeFile(file, plan);
  await writeFile(join(cwd, 'also.map.md'), plan);
  assert.doesNotMatch(await restore(), /Use the new target/);
  await writeFile(file, 'Status: archived\n' + plan);
  assert.doesNotMatch(await restore(), /Use the new target/);
});

test('a fresh or ambiguous session cannot inherit another task checklist', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'desk');
  await mkdir(cwd);
  const opts = { worldsDir: dir, stateDir: dir, host: 'codex' };
  await writeFile(join(cwd, 'a.map.md'), '- [ ] Detailed criterion');
  const input = { cwd, source: 'startup', session_id: 'fresh' };
  const fresh = await runPostCompactHook(input, opts);
  assert.match(JSON.stringify(fresh), /a\.map\.md/);
  assert.doesNotMatch(JSON.stringify(fresh), /Detailed criterion/);
  assert.deepEqual(await runPostCompactHook({ ...input, agent_type: 'stranger' }, opts), {});
  assert.deepEqual(await runPostCompactHook({ ...input, source: 'compact', agent_type: 'stranger' }, opts), {});
  const compact = await runPostCompactHook({ ...input, source: 'compact' }, opts);
  assert.doesNotMatch(JSON.stringify(compact), /Detailed criterion/);
  await runStopHook({ cwd, session_id: 'fresh', last_assistant_message: 'Ready' },
    { ...opts, decisionClient: () => assert.fail('an unbound map cannot block Stop') });
  await writeFile(join(cwd, 'b.map.md'), '- [ ] Competing criterion');
  const ambiguous = await runPostCompactHook({ ...input, source: 'resume' }, opts);
  assert.doesNotMatch(JSON.stringify(ambiguous), /criterion/);
  await runStopHook({ ...input, last_assistant_message: 'Ready' },
    { ...opts, decisionClient: () => assert.fail('no Stop decision for ambiguous work') });
});

test('anonymous hosts require a recent exact match and T3-only threads suppress Stop independently', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-t3-'));
  const original = process.env.T3CODE_THREAD_ID;
  t.after(() => {
    if (original === undefined) delete process.env.T3CODE_THREAD_ID;
    else process.env.T3CODE_THREAD_ID = original;
    return rm(dir, { recursive: true, force: true });
  });
  delete process.env.T3CODE_THREAD_ID;
  const cwd = join(dir, 'desk');
  await mkdir(cwd);
  const opts = { worldsDir: dir, stateDir: dir, host: 'codex' };
  const input = { cwd, source: 'resume', last_assistant_message: 'Ready' };
  await writeFile(join(cwd, 'unbound.map.md'), '- [ ] Legacy task');
  assert.match(JSON.stringify(await runPostCompactHook(input, opts)), /Legacy task/);
  const stale = { ...opts, now: new Date(Date.now() + 96 * 3600000) };
  assert.doesNotMatch(JSON.stringify(await runPostCompactHook(input, stale)), /Legacy task/);
  assert.doesNotMatch(JSON.stringify(await runPostCompactHook({ ...input, cwd: cwd + '-app' }, opts)), /Legacy task/);
  await runStopHook(input, { ...stale, decisionClient: () => assert.fail('unconfirmed task') });
  const decisionClient = async () => ({ verdict: 'premature_completion', blockProb: 1 });
  for (const id of ['first', 'second']) {
    process.env.T3CODE_THREAD_ID = id;
    await writeFile(join(cwd, id + '.map.md'), 'Session: ' + id + '\n- [ ] Current task');
    assert.equal((await runStopHook(input, { ...opts, decisionClient })).decision, 'block');
    assert.deepEqual(await runStopHook(input, { ...opts, decisionClient }), {});
  }
});

test('map status, resume and Stop include every selected item and only Stop evidence goes to Decisions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-text-'));
  const cwd = join(dir, 'demo'), map = join(cwd, 'core.map.md');
  const key = process.env.OPENAI_API_KEY;
  t.after(() => {
    if (key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = key;
    return rm(dir, { recursive: true, force: true });
  });
  await mkdir(cwd);
  const rows = Array.from({ length: 60 }, (_, i) => 'Task ' + i + ' | Verify: ' + 'fixed 🔍 '.repeat(32) + i);
  await writeFile(map, ['Session: lead', ...rows.map((row) => '- [ ] ' + row)].join('\n'));
  await writeFile(join(cwd, 'core.md'), 'Handoff: local details\nCorrection: private amendment');
  const status = await runCli(['map', 'status', map]);
  assert.equal(status.code, 0, status.stderr);
  for (const row of rows) assert.ok(status.stdout.includes(row));
  const opts = { host: 'codex', worldsDir: dir, stateDir: dir };
  const session = { cwd, source: 'compact', session_id: 'lead' };
  const resumed = await runPostCompactHook(session, opts);
  const block = status.stdout.trimEnd();
  assert.ok(resumed.hookSpecificOutput.additionalContext.includes(block));
  const prompt = 'Keep private\n' + 'важно '.repeat(600) + 'end';
  const reply = 'Done\n' + 'review '.repeat(600) + 'end';
  process.env.OPENAI_API_KEY = 'test-only';
  let input;
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    input = JSON.parse(request.body).input;
    return Response.json({ answers: [
      { name: 'stop_verdict', choice: 'premature_completion' }, { name: 'should_block', probability: 1 },
    ] });
  });
  const result = await runStopHook({ ...session, prompt, last_assistant_message: reply }, opts);
  assert.equal(input, 'lastUserInput: ' + prompt + '\n\nactiveCompletenessMap:\n' + block + '\n\nassistantOutput:\n' + reply);
  assert.equal(result.decision, 'block');
  assert.ok(result.reason.endsWith(block));
});

test('CLI ghostship hook post-compact and ghostship map status handle inputs cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-hook-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'demo'), { recursive: true });
  const mapPath = join(dir, 'demo', 'core.map.md');
  await writeFile(mapPath, '# Core\nSession: cli-test\n- [ ] First check | Verify: run probe\n', 'utf8');

  const mapRes = await runCli(['map', 'status', mapPath]);
  assert.equal(mapRes.code, 0, mapRes.stderr);
  assert.match(mapRes.stdout, /First check/);

  const transcript = join(dir, 'transcript.jsonl');
  await writeFile(transcript, JSON.stringify({ step_index: 12, type: 'CHECKPOINT' }) + '\n', 'utf8');

  const res = await runCli(
    ['hook', 'post-compact', '--host', 'antigravity', '--worlds-dir', dir, '--state-dir', join(dir, 'new-state')],
    JSON.stringify({ conversationId: 'cli-test', transcriptPath: transcript, cwd: join(dir, 'demo') }),
  );
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  const injected = parsed.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
  assert.match(injected, /checkpoint #12/);
  assert.match(injected, /First check/);
});

test('map status keeps blocked work visible and flags checked maps by file and with --all', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-closure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checked = join(dir, 'checked.map.md');
  await writeFile(checked, '# Checked\n- [x] Verified');
  await writeFile(join(dir, 'blocked.map.md'), '# Blocked\n- [!] Waiting');
  const status = async (...args) => {
    const result = await runCli(['map', 'status', '--worlds-dir', dir, ...args]);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  const active = JSON.parse(await status('--json'));
  assert.deepEqual(active.map((map) => map.title), ['Blocked']);
  assert.match(await status(checked), /Status: closed/);
  assert.match(await status('--all'), /Checked[\s\S]*Status: closed/);
  for (let i = 0; i < 10; i++) await writeFile(join(dir, i + '.map.md'), '- [ ] Task ' + i);
  assert.equal(JSON.parse(await status('--json')).length, 11);
});

test('inspectUncommittedSprawl nudges only when dirty working tree exceeds sub-world commit thresholds', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-sprawl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  await writeFile(join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.js'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

  // Clean repo -> null
  assert.equal(await inspectUncommittedSprawl(dir), null);

  // Small edit -> null
  await writeFile(join(dir, 'app.js'), 'export const x = 2;\n', 'utf8');
  assert.equal(await inspectUncommittedSprawl(dir), null);

  // Huge uncommitted sprawl -> returns counts
  const big = Array.from({ length: 650 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  await writeFile(join(dir, 'app.js'), big, 'utf8');
  const sprawl = await inspectUncommittedSprawl(dir);
  assert.ok(sprawl);
  assert.ok(sprawl.changedLines >= 600);
  assert.equal(sprawl.dirtyFiles, 1);
  execFileSync('git', ['add', 'app.js'], { cwd: dir });
  await writeFile(join(dir, 'app.js'), 'export const x = 1;\n');
  assert.ok((await inspectUncommittedSprawl(dir)).changedLines >= 650);
});

test('all host adapters notice new text before staging, including an unborn branch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-new-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'fresh');
  const worldsDir = join(dir, 'worlds');
  await mkdir(join(worldsDir, 'fresh'), { recursive: true });
  await mkdir(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  await writeFile(join(worldsDir, 'fresh', 'work.map.md'), '- [ ] Finish | Verify: direct use');
  await writeFile(join(cwd, 'blob'), Buffer.alloc(8000));
  assert.equal(await inspectUncommittedSprawl(cwd), null);
  await writeFile(join(cwd, 'new file.txt'), 'private line\n'.repeat(650));
  for (const host of ['antigravity', 'codex', 'claude']) {
    const res = await runPostCompactHook({ cwd, source: 'resume' }, { host, worldsDir, stateDir: dir });
    const output = JSON.stringify(res);
    assert.match(output, /unborn.*2 untracked/);
    assert.match(output, /Commit Discipline.*650 changed lines/);
    assert.doesNotMatch(output, /private line/);
  }
  assert.equal(execFileSync('git', ['ls-files'], { cwd, encoding: 'utf8' }), '');
  const file = join(cwd, 'new file.txt');
  execFileSync('git', ['add', '-N', '--', 'new file.txt'], { cwd });
  assert.equal((await inspectUncommittedSprawl(cwd)).changedLines, 650);
  await writeFile(file, 'private line\n'.repeat(350));
  execFileSync('git', ['add', '--', 'new file.txt'], { cwd });
  await writeFile(file, 'private line\n'.repeat(650));
  assert.equal((await inspectUncommittedSprawl(cwd)).changedLines, 650);
  await writeFile(file, 'initial\n');
  execFileSync('git', ['add', '--', 'new file.txt'], { cwd });
  await writeFile(file, 'private line\n'.repeat(650));
  assert.ok((await inspectUncommittedSprawl(cwd)).changedLines >= 650);
  const noMap = await runPostCompactHook({ cwd, source: 'resume' },
    { host: 'codex', worldsDir: join(dir, 'absent'), stateDir: dir });
  assert.match(JSON.stringify(noMap), /Commit Discipline/);
});
