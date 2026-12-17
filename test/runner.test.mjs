import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { buildCodexCommand, redactOutput, createCodexRunner } from '../src/codex/runner.mjs';

test('buildCodexCommand builds exec, resume, persistent effort, and fork commands', () => {
  assert.deepEqual(
    buildCodexCommand({ prompt: 'inspect repo', mode: 'readonly', effort: 'persistent', model: 'gpt-5' }),
    ['exec', '--skip-git-repo-check', '--model', 'gpt-5', '-c', 'model_reasoning_effort="persistent"', '--sandbox', 'read-only', 'inspect repo']
  );

  const sid = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(
    buildCodexCommand({ prompt: 'continue', sessionId: sid }),
    ['queue', '--thread', sid, '--message', 'continue', '--resume']
  );
  assert.deepEqual(
    buildCodexCommand({ prompt: 'switch model', sessionId: sid, effort: 'persistent' }),
    ['exec', 'resume', '--skip-git-repo-check', '-c', 'model_reasoning_effort="persistent"', sid, 'switch model']
  );
  assert.deepEqual(
    buildCodexCommand({ prompt: 'branch here', forkFromSessionId: sid, mode: 'auto', trackSession: true }),
    ['exec', 'fork', '--skip-git-repo-check', '--json', '--dangerously-bypass-approvals-and-sandbox', sid, 'branch here']
  );
});

test('redactOutput masks secrets and tokens', () => {
  const out = redactOutput('api_key=secret123 sk-abcdef1234567890123456 done');
  assert.ok(!out.includes('secret123'));
  assert.ok(!out.includes('sk-abcdef1234567890123456'));
  assert.ok(out.includes('[REDACTED]'));
});

test('createCodexRunner enforces workspace allowlist and emits completion events', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-remote-runner-'));
  const fakeBin = path.join(tmpDir, 'fake-codex');
  await fs.writeFile(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const events = [];
  let lastChild = null;
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit('close', null, 'SIGTERM');
    lastChild = child;
    return child;
  };

  try {
    const runner = await createCodexRunner({
      codexHome: path.join(tmpDir, 'codex-home'),
      dataDir: path.join(tmpDir, 'data'),
      defaultWorkspace: tmpDir,
      env: { PATH: '' },
      spawnFn,
      onJobEvent: ev => events.push(ev)
    });

    await runner.updateConfig({ workspaces: [tmpDir], codexBin: fakeBin });

    const denied = await runner.startJob({ prompt: 'hi', cwd: '/etc' });
    assert.equal(denied.status, 403);

    const started = await runner.startJob({ prompt: 'run check', cwd: tmpDir, mode: 'readonly' });
    assert.equal(started.status, 202);
    assert.equal(events[0]?.type, 'job.started');

    lastChild.stdout.emit('data', Buffer.from('all good\n'));
    lastChild.emit('close', 0, null);

    assert.equal(events.at(-1)?.type, 'job.completed');
    assert.equal(runner.getJob(started.body.job.id).status, 'completed');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
