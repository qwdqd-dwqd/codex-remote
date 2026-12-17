import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const visibleSources = new Set(['cli', 'vscode', 'atlas', 'chatgpt']);
const guardianTitles = new Set(['Guardian review', '新建 Codex 会话', '未命名会话']);

export function isInteractiveCodexSource(source) {
  if (visibleSources.has(source)) return true;
  if (typeof source === 'string') {
    try { source = JSON.parse(source); } catch { return false; }
  }
  return visibleSources.has(source?.custom);
}

export function codexSidebarTitle(...candidates) {
  for (const candidate of candidates) {
    const text = typeof candidate === 'string' ? candidate.trim().replace(/\s+/g, ' ') : '';
    if (text && !guardianTitles.has(text)) return text;
  }
  return '';
}

export function registeredCodexThreads(jobs) {
  return new Map(
    (Array.isArray(jobs) ? jobs : [])
      .filter(job => job?.createdSession && job?.sessionId)
      .map(job => [String(job.sessionId).toLowerCase(), job])
  );
}

function normalizeFsPath(p) {
  return String(p || '').replace(/[\\/]+$/, '');
}

export function projectNameFromPath(p) {
  const norm = normalizeFsPath(p);
  if (!norm) return '无项目';
  const parts = norm.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || '无项目';
}

export function isProjectlessCwd(cwd) {
  const norm = normalizeFsPath(cwd);
  if (!norm) return true;
  const home = normalizeFsPath(os.homedir());
  if (norm === home) return true;
  // Temporary quick-chat directories created by Codex desktop: ~/Documents/Codex/YYYY-MM-DD/<slug>
  if (/[/\\]Documents[/\\]Codex[/\\]\d{4}-\d{2}-\d{2}(?:[/\\]|$)/i.test(norm)) return true;
  return false;
}

async function readGlobalProjectState(codexHome) {
  const gsPath = path.join(codexHome, '.codex-global-state.sqlite');
  if (!existsSync(gsPath)) return null;
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(gsPath, { readOnly: true });
    const getJson = key => {
      try {
        const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    };
    const localProjects = getJson('local-projects') || {};
    const assignments = getJson('thread-project-assignments') || {};
    const projectlessIds = new Set((getJson('projectless-thread-ids') || []).map(x => String(x).toLowerCase()));
    const pinnedIds = new Set((getJson('pinned-thread-ids') || []).map(x => String(x).toLowerCase()));
    const projectOrder = Array.isArray(getJson('project-order')) ? getJson('project-order') : [];
    const orderMap = new Map(projectOrder.map((pid, idx) => [pid, idx]));
    const projects = new Map();
    for (const [pid, info] of Object.entries(localProjects)) {
      if (!info || !info.name) continue;
      projects.set(pid, {
        id: pid,
        name: String(info.name).trim(),
        roots: Array.isArray(info.rootPaths) ? info.rootPaths.map(normalizeFsPath).filter(Boolean) : [],
        order: orderMap.has(pid) ? orderMap.get(pid) : 999
      });
    }
    return { projects, assignments, projectlessIds, pinnedIds };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function resolveThreadProject(id, cwd, globalState) {
  const normId = String(id || '').toLowerCase();
  const normCwd = normalizeFsPath(cwd);
  if (globalState) {
    const { projects, assignments, projectlessIds, pinnedIds } = globalState;
    const pinned = pinnedIds.has(normId);
    if (projectlessIds.has(normId)) {
      return { project: '无项目', projectless: true, pinned, projectOrder: 9999 };
    }
    const assignedPid = assignments[normId]?.projectId;
    if (assignedPid && projects.has(assignedPid)) {
      const p = projects.get(assignedPid);
      return { project: p.name, projectless: false, pinned, projectOrder: p.order };
    }
    if (normCwd && !isProjectlessCwd(normCwd)) {
      for (const p of projects.values()) {
        if (p.roots.some(root => normCwd === root || normCwd.startsWith(root + path.sep) || normCwd.startsWith(root + '/'))) {
          return { project: p.name, projectless: false, pinned, projectOrder: p.order };
        }
      }
    }
    if (isProjectlessCwd(normCwd)) {
      return { project: '无项目', projectless: true, pinned, projectOrder: 9999 };
    }
    if (projects.size > 0) {
      return { project: '无项目', projectless: true, pinned, projectOrder: 9999 };
    }
  }
  if (isProjectlessCwd(normCwd)) {
    return { project: '无项目', projectless: true, pinned: false, projectOrder: 9999 };
  }
  return { project: projectNameFromPath(normCwd), projectless: false, pinned: false, projectOrder: 999 };
}

export async function readCodexSidebar(codexHome, jobs = [], limit = 60) {
  let db;
  try {
    const state = (await fs.readdir(codexHome))
      .filter(file => /^state_\d+\.sqlite$/.test(file))
      .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0];
    if (!state) return null;
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path.join(codexHome, state), { readOnly: true });
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    if (!['id', 'source', 'archived', 'cwd', 'title', 'updated_at'].every(column => columns.has(column))) return null;
    const globalState = await readGlobalProjectState(codexHome);
    const owned = registeredCodexThreads(jobs);
    const select = [
      'id', 'source', 'archived', 'cwd', 'title', 'updated_at',
      ...['name', 'preview', 'attached_thread_parent_id', 'recency_at_ms', 'rollout_path'].filter(column => columns.has(column))
    ];
    const where = ['archived = 0'];
    if (columns.has('attached_thread_parent_id')) where.push('attached_thread_parent_id IS NULL');
    if (columns.has('preview')) where.push("(preview <> '' OR source = 'exec')");
    const sort = columns.has('recency_at_ms') ? 'recency_at_ms DESC, id DESC' : 'updated_at DESC, id DESC';
    const ordinarySources = ['cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}'];
    const sourceSql = owned.size ? " OR (source = 'exec' AND id IN (" + [...owned].map(() => '?').join(',') + '))' : '';
    const rows = db.prepare(
      `SELECT ${select.join(',')} FROM threads
       WHERE ${where.join(' AND ')} AND (source IN (?, ?, ?, ?)${sourceSql})
       ORDER BY ${sort} LIMIT ?`
    ).all(...ordinarySources, ...owned.keys(), limit * 2);

    const items = [];
    for (const row of rows) {
      if (items.length >= limit) break;
      const rp = typeof row.rollout_path === 'string' ? row.rollout_path.trim() : '';
      if (rp && !existsSync(rp) && !existsSync(rp + '.zst')) continue;
      const title = codexSidebarTitle(row.name, row.title, row.preview, owned.get(row.id)?.prompt);
      if (!title) continue;
      const proj = resolveThreadProject(row.id, row.cwd, globalState);
      items.push({
        id: row.id,
        title,
        cwd: row.cwd,
        project: proj.project,
        projectless: proj.projectless,
        pinned: proj.pinned,
        projectOrder: proj.projectOrder,
        updatedAt: new Date(row.recency_at_ms || row.updated_at * 1000).toISOString()
      });
    }

    const exists = db.prepare('SELECT 1 FROM threads WHERE id = ?');
    for (const [id, job] of owned) {
      if (items.length >= limit) break;
      if (exists.get(id) || !codexSidebarTitle(job.prompt)) continue;
      const proj = resolveThreadProject(id, job.cwd, globalState);
      items.push({
        id,
        title: codexSidebarTitle(job.prompt),
        cwd: job.cwd,
        project: proj.project,
        projectless: proj.projectless,
        pinned: proj.pinned,
        projectOrder: proj.projectOrder,
        updatedAt: job.startedAt
      });
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
