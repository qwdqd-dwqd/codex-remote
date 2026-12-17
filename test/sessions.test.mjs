import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { createCodexSessionStore } from '../src/codex/sessions.mjs';

const makeId = n => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;

test('listSessions follows Codex desktop visibility rules and project grouping', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-remote-sidebar-'));
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT, source TEXT, archived INTEGER, cwd TEXT, title TEXT, name TEXT, preview TEXT,
      updated_at INTEGER, recency_at_ms INTEGER, attached_thread_parent_id TEXT
    )`);
    const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const add = (n, source, opts = {}) => insert.run(
      makeId(n), source, opts.archived || 0, opts.cwd ?? '/demo/project',
      opts.title || 'User Session', opts.name || '', opts.preview ?? 'hello',
      1000 + n, (1000 + n) * 1000, opts.parent || null
    );
    add(1, 'vscode', { name: 'Renamed Thread' });
    add(2, '{"subagent":{"other":"guardian"}}', { title: 'Guardian review' });
    add(3, 'vscode', { archived: 1 });
    add(4, 'vscode', { preview: '' });
    add(5, 'vscode', { parent: makeId(1) });
    add(6, 'exec');
    add(7, 'exec', { title: 'Created by Remote' });

    const jobs = [
      { sessionId: makeId(6), prompt: 'only replied' },
      { sessionId: makeId(7), createdSession: true, prompt: 'Created by Remote' },
      { sessionId: makeId(9), createdSession: true, prompt: 'Pending Thread', cwd: '/demo/project', startedAt: '2026-12-10T00:00:00Z' }
    ];
    const store = createCodexSessionStore({ codexHome: home, getJobs: () => jobs });
    const items = await store.listSessions();
    assert.deepEqual(items.map(i => i.title), ['Pending Thread', 'Created by Remote', 'Renamed Thread']);
    assert.ok(items.every(i => i.project === 'project' && i.projectless === false));
  } finally {
    db.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('getSessionDetail and prepareForkSlice support .jsonl.zst archives and bubble-level slicing', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-remote-zst-'));
  try {
    const sessionsDir = path.join(home, 'sessions');
    await fs.mkdir(sessionsDir, { recursive: true });
    const sid = makeId(42);
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: '/demo/repo', source: 'cli' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-10T01:00:00Z', payload: { type: 'message', role: 'user', content: [{ text: 'First question' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-10T01:00:05Z', payload: { type: 'message', role: 'assistant', content: [{ text: 'First answer' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-10T01:01:00Z', payload: { type: 'message', role: 'user', content: [{ text: 'Second question' }] } })
    ];
    const content = lines.join('\n') + '\n';
    const hasZstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
    const filePath = path.join(sessionsDir, hasZstd ? `rollout-${sid}.jsonl.zst` : `rollout-${sid}.jsonl`);
    await fs.writeFile(filePath, hasZstd ? zlib.zstdCompressSync(Buffer.from(content, 'utf8')) : content);

    const store = createCodexSessionStore({ codexHome: home });
    const detail = await store.getSessionDetail(sid);
    assert.equal(detail.totalMessages, 3);
    assert.equal(detail.messages[1].text, 'First answer');
    assert.equal(detail.messages[1].lineIndex, 2);

    const slice = await store.prepareForkSlice(sid, 2);
    assert.ok(slice.forkTargetId !== sid);
    assert.ok(slice.cleanupFile.endsWith('.jsonl'));
    const slicedLines = (await fs.readFile(slice.cleanupFile, 'utf8')).trim().split('\n');
    assert.equal(slicedLines.length, 3);
    const meta = JSON.parse(slicedLines[0]);
    assert.equal(meta.payload.forked_from_id, sid);
    assert.equal(meta.payload.id, slice.forkTargetId);
    await fs.unlink(slice.cleanupFile);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
