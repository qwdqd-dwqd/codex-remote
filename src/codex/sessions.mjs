import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  readCodexSidebar,
  registeredCodexThreads,
  isInteractiveCodexSource,
  codexSidebarTitle,
  projectNameFromPath,
  isProjectlessCwd
} from './sidebar.mjs';

const SESSION_ID_RE = /^[a-f0-9-]{36}$/i;
const HIDDEN_TITLES = new Set(['Guardian review']);
const SYSTEM_PREFIXES = [
  '<environment_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<INSTRUCTIONS>',
  '<user_instructions>',
  '# AGENTS.md'
];

const fileRevision = stat => `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

function isSystemMessage(text) {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return SYSTEM_PREFIXES.some(prefix => trimmed.startsWith(prefix));
}

export async function readRolloutText(filePath) {
  if (filePath.endsWith('.zst')) {
    if (typeof zlib.zstdDecompressSync !== 'function') return '';
    const compressed = await fs.readFile(filePath);
    return zlib.zstdDecompressSync(compressed).toString('utf8');
  }
  return fs.readFile(filePath, 'utf8');
}

async function walkJsonlFiles(dir, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('._')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonlFiles(full, out);
    } else if (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zst')) {
      out.push(full);
    }
  }
  return out;
}

async function readSessionMeta(filePath) {
  let handle;
  try {
    let chunk = '';
    if (filePath.endsWith('.zst')) {
      chunk = (await readRolloutText(filePath)).slice(0, 65536);
    } else {
      handle = await fs.open(filePath, 'r');
      const buf = Buffer.alloc(65536);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      chunk = buf.subarray(0, bytesRead).toString('utf8');
    }
    const firstLine = chunk.split('\n')[0];
    try {
      const parsed = JSON.parse(firstLine);
      return {
        id: parsed?.payload?.id || parsed?.payload?.session_id || '',
        cwd: parsed?.payload?.cwd || '',
        timestamp: parsed?.payload?.timestamp || parsed?.timestamp || '',
        source: parsed?.payload?.source
      };
    } catch {
      const cwdMatch = /"cwd":"((?:\\.|[^"\\])*)"/.exec(firstLine);
      const cwd = cwdMatch ? JSON.parse(`"${cwdMatch[1]}"`) : '';
      return { id: '', cwd, timestamp: '' };
    }
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function createCodexSessionStore({
  codexHome = path.join(os.homedir(), '.codex'),
  getJobs = () => []
} = {}) {
  const indexFile = path.join(codexHome, 'session_index.jsonl');
  const sessionsDir = path.join(codexHome, 'sessions');
  const fileCache = new Map();
  let lastScanAt = 0;

  async function refreshFileMap(force = false) {
    if (!force && Date.now() - lastScanAt < 8000 && fileCache.size > 0) return;
    lastScanAt = Date.now();
    const files = await walkJsonlFiles(sessionsDir);
    for (const filePath of files) {
      const match = /([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl(?:\.zst)?$/i.exec(filePath);
      if (!match) continue;
      const id = match[1].toLowerCase();
      const existing = fileCache.get(id);
      // Prefer uncompressed .jsonl when both exist.
      if (existing && existing.filePath.endsWith('.jsonl') && filePath.endsWith('.zst')) continue;
      if (!existing || existing.filePath !== filePath) {
        fileCache.set(id, { filePath, cwd: existing?.cwd || '' });
      }
    }
  }

  async function readIndex() {
    let raw = '';
    try {
      raw = await fs.readFile(indexFile, 'utf8');
    } catch {
      return [];
    }
    const byId = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (!entry?.id || HIDDEN_TITLES.has(entry.thread_name)) continue;
        byId.set(entry.id.toLowerCase(), {
          id: entry.id.toLowerCase(),
          title: (entry.thread_name || '未命名会话').trim(),
          updatedAt: entry.updated_at || ''
        });
      } catch {}
    }
    return [...byId.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async function listSessions({ limit = 60 } = {}) {
    const jobs = getJobs();
    let items = await readCodexSidebar(codexHome, jobs, limit);
    if (items === null) {
      await refreshFileMap(true);
      const indexed = await readIndex();
      const owned = registeredCodexThreads(jobs);
      const known = new Set(indexed.map(item => item.id));
      for (const [id, job] of owned) {
        if (!known.has(id)) indexed.push({ id, title: job.prompt, updatedAt: job.startedAt });
      }
      items = [];
      for (const row of indexed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
        if (items.length >= limit) break;
        const entry = fileCache.get(row.id);
        if (!entry) continue;
        const meta = await readSessionMeta(entry.filePath);
        if (!meta || (meta.source && !isInteractiveCodexSource(meta.source) && !owned.has(row.id))) continue;
        const title = codexSidebarTitle(row.title, owned.get(row.id)?.prompt);
        if (title) items.push({ ...row, title, cwd: meta.cwd });
      }
    }
    return items.map(item => {
      const projectless = typeof item.projectless === 'boolean'
        ? item.projectless
        : isProjectlessCwd(item.cwd);
      const project = projectless ? '无项目' : (item.project || projectNameFromPath(item.cwd));
      return {
        ...item,
        project,
        projectless,
        provider: 'codex'
      };
    });
  }

  async function getSessionDetail(id, { maxMessages = 80, knownRevision } = {}) {
    if (!SESSION_ID_RE.test(id)) return null;
    const normalizedId = id.toLowerCase();
    await refreshFileMap();
    let entry = fileCache.get(normalizedId);
    if (!entry) {
      await refreshFileMap(true);
      entry = fileCache.get(normalizedId);
    }
    if (!entry) return null;

    let stat;
    try { stat = await fs.stat(entry.filePath); } catch { return null; }
    const indexStat = await fs.stat(indexFile).catch(() => null);
    const revision = `${fileRevision(stat)}|${indexStat ? fileRevision(indexStat) : ''}`;
    if (knownRevision === revision) return { unchanged: true, revision };

    const indexed = await readIndex();
    const indexInfo = indexed.find(item => item.id === normalizedId);

    let raw = '';
    try {
      raw = await readRolloutText(entry.filePath);
    } catch {
      return null;
    }

    let cwd = entry.cwd || '';
    const messages = [];
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'session_meta' && obj.payload?.cwd) {
        cwd = obj.payload.cwd;
        entry.cwd = cwd;
        continue;
      }
      if (obj.type === 'response_item' && obj.payload?.type === 'message') {
        const role = obj.payload.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const text = (obj.payload.content || [])
          .map(part => (typeof part?.text === 'string' ? part.text : ''))
          .join('\n')
          .trim();
        if (!text || isSystemMessage(text)) continue;
        messages.push({
          role,
          text: text.slice(0, 12000),
          timestamp: obj.timestamp || '',
          lineIndex: i
        });
      }
    }

    const trimmedMessages = messages.slice(-maxMessages);
    return {
      id: normalizedId,
      revision,
      title: indexInfo?.title || trimmedMessages.find(m => m.role === 'user')?.text.slice(0, 32) || 'Codex 会话',
      cwd,
      project: isProjectlessCwd(cwd) ? '无项目' : projectNameFromPath(cwd),
      updatedAt: indexInfo?.updatedAt || trimmedMessages.at(-1)?.timestamp || '',
      totalMessages: messages.length,
      messages: trimmedMessages
    };
  }

  async function prepareForkSlice(id, upToLine) {
    if (!SESSION_ID_RE.test(id)) return null;
    const normalizedId = id.toLowerCase();
    let entry = fileCache.get(normalizedId);
    if (!entry) {
      await refreshFileMap(true);
      entry = fileCache.get(normalizedId);
    }
    if (!entry) return null;
    if (!Number.isInteger(upToLine) || upToLine < 0) {
      return { forkTargetId: normalizedId, cleanupFile: '' };
    }

    let raw = '';
    try { raw = await readRolloutText(entry.filePath); } catch { return null; }
    const lines = raw.split('\n').filter(l => l.trim().length > 0);
    if (upToLine >= lines.length - 1) {
      return { forkTargetId: normalizedId, cleanupFile: '' };
    }

    let hasLaterMessage = false;
    for (let i = upToLine + 1; i < lines.length; i++) {
      try {
        const obj = JSON.parse(lines[i]);
        if (
          obj.type === 'response_item' &&
          obj.payload?.type === 'message' &&
          (obj.payload.role === 'user' || obj.payload.role === 'assistant')
        ) {
          hasLaterMessage = true;
          break;
        }
      } catch {}
    }
    if (!hasLaterMessage) {
      return { forkTargetId: normalizedId, cleanupFile: '' };
    }

    const sliced = lines.slice(0, upToLine + 1);
    const tempId = randomUUID();
    try {
      const meta = JSON.parse(sliced[0]);
      if (meta?.type === 'session_meta' && meta.payload && typeof meta.payload === 'object') {
        meta.payload.forked_from_id = meta.payload.id || normalizedId;
        meta.payload.id = tempId;
        if ('session_id' in meta.payload) meta.payload.session_id = tempId;
        sliced[0] = JSON.stringify(meta);
      }
    } catch {}

    const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/:/g, '-');
    const outFile = path.join(path.dirname(entry.filePath), `rollout-${stamp}-${tempId}.jsonl`);
    await fs.writeFile(outFile, sliced.join('\n') + '\n', 'utf8');
    return { forkTargetId: tempId, cleanupFile: outFile };
  }

  return { listSessions, getSessionDetail, prepareForkSlice };
}
