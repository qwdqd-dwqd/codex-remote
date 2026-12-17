import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cleanPath, findCodexBinary, isDirectory, isWindowsShellScript } from './binary.mjs';
import { observeCodexSessionId } from './events.mjs';
import { createCodexSessionStore } from './sessions.mjs';
import { readCodexQuota } from './quota.mjs';

const MAX_JOBS = 40;
const MAX_OUTPUT_CHARS = 180000;
const MAX_PROMPT_CHARS = 8000;
const JOB_TIMEOUT_MS = 20 * 60 * 1000;

export const SAFE_MODEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const UUID_RE = /^[a-f0-9-]{36}$/i;

export function redactOutput(text) {
  return String(text || '')
    .replace(/("?(?:api[_-]?key|token|secret|password|authorization)"?\s*[:=]\s*)("[^"]*"|\S+)/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_=-]{30,})\b/g, '[REDACTED]');
}

export function buildCodexCommand({
  prompt,
  mode = 'edit',
  sessionId = '',
  forkFromSessionId = '',
  model = '',
  effort = '',
  images = [],
  forceQueue = false,
  trackSession = false
}) {
  const safeModel = typeof model === 'string' && SAFE_MODEL_RE.test(model.trim()) ? model.trim() : '';
  const safeEffort = typeof effort === 'string' && VALID_EFFORTS.has(effort.trim()) ? effort.trim() : '';
  const safeImages = Array.isArray(images) ? images.filter(p => typeof p === 'string' && p.trim()) : [];
  const safeForkId = typeof forkFromSessionId === 'string' && UUID_RE.test(forkFromSessionId.trim())
    ? forkFromSessionId.trim().toLowerCase()
    : '';
  const safeSessionId = typeof sessionId === 'string' && UUID_RE.test(sessionId.trim())
    ? sessionId.trim().toLowerCase()
    : '';

  if (safeForkId) {
    const args = ['exec', 'fork', '--skip-git-repo-check'];
    if (trackSession) args.push('--json');
    if (safeModel) args.push('--model', safeModel);
    if (safeEffort) args.push('-c', `model_reasoning_effort="${safeEffort}"`);
    if (mode === 'readonly') {
      args.push('-c', 'sandbox_mode="read-only"');
    } else if (mode === 'auto') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    }
    for (const imgPath of safeImages) args.push('--image', imgPath);
    args.push(safeForkId, prompt);
    return args;
  }

  if (safeSessionId) {
    let message = prompt;
    if (safeImages.length) {
      message += '\n\n[Attached images — inspect with view_image:\n' + safeImages.map(p => `- ${p}`).join('\n') + '\n]';
    }
    // Use `exec resume` when overriding model/effort so it exits cleanly and releases the write lock.
    // If desktop Codex holds the active writer lock, runner automatically falls back to `codex queue`.
    if (!forceQueue && (safeModel || safeEffort)) {
      const args = ['exec', 'resume', '--skip-git-repo-check'];
      if (safeModel) args.push('--model', safeModel);
      if (safeEffort) args.push('-c', `model_reasoning_effort="${safeEffort}"`);
      args.push(safeSessionId, message);
      return args;
    }
    return ['queue', '--thread', safeSessionId, '--message', message, '--resume'];
  }

  const args = ['exec', '--skip-git-repo-check'];
  if (trackSession) args.push('--json');
  if (safeModel) args.push('--model', safeModel);
  if (safeEffort) args.push('-c', `model_reasoning_effort="${safeEffort}"`);
  if (mode === 'readonly') {
    args.push('--sandbox', 'read-only');
  } else if (mode === 'auto') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else {
    args.push('--sandbox', 'workspace-write');
  }
  for (const imgPath of safeImages) args.push('--image', imgPath);
  if (safeImages.length) args.push('--');
  args.push(prompt);
  return args;
}

export async function readCodexOptions(codexHome) {
  let defaultModel = '';
  let defaultEffort = 'medium';
  let defaultSandbox = 'workspace-write';
  try {
    const toml = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
    defaultModel = /^\s*model\s*=\s*"([^"]+)"/m.exec(toml)?.[1] || '';
    defaultEffort = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(toml)?.[1] || 'medium';
    defaultSandbox = /^\s*sandbox_mode\s*=\s*"([^"]+)"/m.exec(toml)?.[1] || 'workspace-write';
  } catch {}

  const models = [];
  try {
    const cache = JSON.parse(await fs.readFile(path.join(codexHome, 'models_cache.json'), 'utf8'));
    const list = Array.isArray(cache?.models) ? cache.models : Array.isArray(cache) ? cache : [];
    for (const m of list) {
      if (m.visibility && m.visibility !== 'list') continue;
      const slug = String(m.slug || m.id || m.model || '').trim();
      if (!slug || !SAFE_MODEL_RE.test(slug)) continue;
      const efforts = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
            .map(r => String(r?.effort || '').trim())
            .filter(e => VALID_EFFORTS.has(e))
        : [];
      models.push({ slug, name: String(m.display_name || m.name || slug).trim(), efforts });
    }
  } catch {}

  if (defaultModel && !models.some(m => m.slug === defaultModel)) {
    models.unshift({ slug: defaultModel, name: defaultModel, efforts: [] });
  }
  return { defaultModel, defaultEffort, defaultSandbox, models: models.slice(0, 16) };
}

function safeWebhookUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return trimmed;
  } catch {}
  return '';
}

export async function createCodexRunner({
  codexHome,
  dataDir,
  defaultWorkspace = process.cwd(),
  env = process.env,
  spawnFn = spawn,
  platform = process.platform,
  onJobEvent = () => {}
} = {}) {
  const resolvedCodexHome = path.resolve(codexHome || env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const storeDir = path.resolve(dataDir || env.CODEX_REMOTE_DATA_DIR || path.join(os.homedir(), '.codex-remote'));
  const uploadsDir = path.join(storeDir, 'uploads');
  const configFile = path.join(storeDir, 'config.json');
  const jobsFile = path.join(storeDir, 'jobs.json');
  const fallbackWorkspace = path.resolve(defaultWorkspace);

  await fs.mkdir(uploadsDir, { recursive: true });

  function normalizeConfig(input) {
    const workspaces = [];
    const list = Array.isArray(input?.workspaces) ? input.workspaces : [fallbackWorkspace];
    for (const entry of list) {
      const cleaned = cleanPath(entry);
      if (cleaned && !workspaces.includes(cleaned)) workspaces.push(cleaned);
    }
    if (!workspaces.length) workspaces.push(fallbackWorkspace);
    return {
      workspaces: workspaces.slice(0, 16),
      codexBin: cleanPath(input?.codexBin || ''),
      webhookUrl: safeWebhookUrl(input?.webhookUrl ?? env.NOTIFY_WEBHOOK_URL ?? '')
    };
  }

  let config = normalizeConfig({ workspaces: [fallbackWorkspace] });
  try {
    const saved = JSON.parse(await fs.readFile(configFile, 'utf8'));
    config = normalizeConfig(saved);
  } catch {}

  let jobs = [];
  try {
    const saved = JSON.parse(await fs.readFile(jobsFile, 'utf8'));
    if (Array.isArray(saved)) {
      jobs = saved.slice(0, MAX_JOBS).map(job => (
        job.status === 'running'
          ? { ...job, status: 'interrupted', finishedAt: job.finishedAt || new Date().toISOString(), error: '服务重启，任务已中断。' }
          : job
      ));
    }
  } catch {}

  const sessionStore = createCodexSessionStore({ codexHome: resolvedCodexHome, getJobs: () => jobs });
  const running = new Map();
  let saveTimer = null;
  let jobSave = Promise.resolve();

  async function persistConfig() {
    await fs.mkdir(storeDir, { recursive: true });
    const tmp = `${configFile}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(config, null, 2), 'utf8');
    await fs.rename(tmp, configFile);
  }

  function persistJobs() {
    const save = jobSave.then(async () => {
      await fs.mkdir(storeDir, { recursive: true });
      const tmp = `${jobsFile}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(jobs.slice(0, MAX_JOBS), null, 2), 'utf8');
      await fs.rename(tmp, jobsFile);
    });
    jobSave = save.catch(() => {});
    return save;
  }

  function schedulePersistJobs() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void persistJobs().catch(() => {});
    }, 600);
    saveTimer.unref?.();
  }

  function sanitizeUploadPaths(list) {
    if (!Array.isArray(list)) return [];
    const safe = [];
    for (const raw of list.slice(0, 6)) {
      if (typeof raw !== 'string') continue;
      const base = path.basename(raw.trim());
      if (!/^[a-f0-9-]{36}\.(?:png|jpg|jpeg|webp|gif)$/i.test(base)) continue;
      safe.push(path.join(uploadsDir, base));
    }
    return safe;
  }

  function summarizeJob(job) {
    return {
      id: job.id,
      mode: job.mode,
      sessionId: job.sessionId || '',
      cwd: job.cwd,
      prompt: job.prompt,
      status: job.status,
      exitCode: job.exitCode,
      error: job.error || '',
      startedAt: job.startedAt,
      finishedAt: job.finishedAt || '',
      outputLength: (job.output || '').length,
      preview: (job.output || '').trim().slice(-240)
    };
  }

  async function getStatus() {
    const [codexBin, workspaceChecks, codexOptions, codexQuota] = await Promise.all([
      findCodexBinary({ configuredPath: config.codexBin, envOverride: env.CODEX_BIN, env, platform }),
      Promise.all(config.workspaces.map(async dir => ({ path: dir, ok: await isDirectory(dir) }))),
      readCodexOptions(resolvedCodexHome),
      readCodexQuota(resolvedCodexHome)
    ]);

    return {
      online: true,
      host: os.hostname(),
      platform,
      codexHome: resolvedCodexHome,
      workspaces: workspaceChecks,
      codexOptions,
      codexQuota,
      codex: {
        cliAvailable: Boolean(codexBin),
        binPath: codexBin,
        installHint: codexBin ? '' : '未检测到 codex CLI。请运行 `npm i -g @openai/codex` 并完成登录，或在设置中指定可执行文件路径。'
      },
      runningCount: running.size
    };
  }

  async function saveUpload({ dataUrl, name }) {
    const raw = typeof dataUrl === 'string' ? dataUrl : '';
    const m = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
    if (!m) return { status: 400, body: { error: '请上传有效的图片文件（PNG/JPG/WebP/GIF）。' } };
    const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > 12 * 1024 * 1024) {
      return { status: 413, body: { error: '单张图片请控制在 12MB 以内。' } };
    }
    const id = randomUUID();
    const fileName = `${id}.${ext}`;
    const filePath = path.join(uploadsDir, fileName);
    await fs.writeFile(filePath, buf);
    return {
      status: 200,
      body: {
        id,
        fileName,
        name: String(name || fileName).slice(0, 120),
        size: buf.length,
        url: `/api/uploads/${fileName}`
      }
    };
  }

  async function readUpload(fileName) {
    if (!/^[a-f0-9-]{36}\.(?:png|jpg|webp|gif)$/i.test(fileName)) return null;
    const filePath = path.join(uploadsDir, fileName);
    try {
      const buf = await fs.readFile(filePath);
      const ext = path.extname(fileName).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
      return { buf, mime };
    } catch {
      return null;
    }
  }

  async function startJob(payload) {
    const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
    if (!prompt) return { status: 400, body: { error: '请输入要执行的任务内容。' } };
    if (prompt.length > MAX_PROMPT_CHARS) {
      return { status: 400, body: { error: `任务内容请控制在 ${MAX_PROMPT_CHARS} 字以内。` } };
    }

    const mode = ['readonly', 'edit', 'auto'].includes(payload?.mode) ? payload.mode : 'edit';
    const model = typeof payload?.model === 'string' && SAFE_MODEL_RE.test(payload.model.trim()) ? payload.model.trim() : '';
    const effort = typeof payload?.effort === 'string' && VALID_EFFORTS.has(payload.effort.trim()) ? payload.effort.trim() : '';
    const images = sanitizeUploadPaths(payload?.images);
    const sessionId = typeof payload?.sessionId === 'string' && UUID_RE.test(payload.sessionId)
      ? payload.sessionId.toLowerCase()
      : '';
    const forkFromSessionId = typeof payload?.forkFromSessionId === 'string' && UUID_RE.test(payload.forkFromSessionId)
      ? payload.forkFromSessionId.toLowerCase()
      : '';
    const cleanupFile = typeof payload?.cleanupFile === 'string' ? payload.cleanupFile : '';
    const releaseCleanup = () => {
      if (cleanupFile) void fs.unlink(cleanupFile).catch(() => {});
    };

    const projectless = payload?.projectless === true;
    let requestedCwd = cleanPath(payload?.cwd || config.workspaces[0] || fallbackWorkspace);
    if (projectless && !sessionId && !forkFromSessionId) {
      const today = new Date().toISOString().slice(0, 10);
      requestedCwd = path.join(os.homedir(), 'Documents', 'Codex', today, `chat-${randomUUID().slice(0, 6)}`);
      await fs.mkdir(requestedCwd, { recursive: true });
    }

    let allowedCwd = projectless || config.workspaces.some(w => path.resolve(w) === path.resolve(requestedCwd));
    if (!allowedCwd && !sessionId && !forkFromSessionId) {
      const known = await sessionStore.listSessions({ limit: 80 });
      allowedCwd = known.some(s => s.cwd && path.resolve(s.cwd) === path.resolve(requestedCwd));
    }
    if (!sessionId && !forkFromSessionId && !allowedCwd) {
      releaseCleanup();
      return { status: 403, body: { error: '工作目录不在允许列表中，请先在设置里添加该目录。' } };
    }
    if (!(await isDirectory(requestedCwd))) {
      releaseCleanup();
      return { status: 400, body: { error: '所选工作目录当前不可访问。' } };
    }

    const bin = await findCodexBinary({ configuredPath: config.codexBin, envOverride: env.CODEX_BIN, env, platform });
    if (!bin) {
      releaseCleanup();
      return { status: 503, body: { error: '本机尚未检测到 codex CLI，请先安装或在设置中填写可执行文件路径。' } };
    }

    let effectiveModel = model;
    if (!effectiveModel && effort) {
      effectiveModel = (await readCodexOptions(resolvedCodexHome)).defaultModel || '';
    }

    const args = buildCodexCommand({
      prompt,
      mode,
      sessionId,
      forkFromSessionId,
      model: effectiveModel,
      effort,
      images,
      trackSession: !sessionId && payload?.trackSession === true
    });

    const existingRunning = sessionId && jobs.find(job => (
      job.sessionId === sessionId && (job.status === 'running' || running.has(job.id))
    ));
    if (existingRunning) {
      releaseCleanup();
      return { status: 409, body: { error: '该会话正在处理上一条消息，请稍候或先停止。', job: summarizeJob(existingRunning) } };
    }

    const job = {
      id: randomUUID(),
      mode,
      sessionId,
      createdSession: !sessionId && payload?.trackSession === true,
      cwd: requestedCwd,
      prompt,
      command: `${path.basename(bin)} ${args.slice(0, -1).join(' ')}`.trim(),
      status: 'running',
      exitCode: null,
      error: '',
      output: '',
      startedAt: new Date().toISOString(),
      finishedAt: ''
    };

    jobs.unshift(job);
    jobs = jobs.filter((item, index) => index < MAX_JOBS || item.status === 'running' || running.has(item.id));
    try {
      await persistJobs();
    } catch {
      releaseCleanup();
      jobs = jobs.filter(item => item !== job);
      return { status: 500, body: { error: '无法保存任务记录，未启动 Codex。' } };
    }

    const childEnv = {
      ...env,
      TERM: 'dumb',
      NO_COLOR: '1'
    };
    if (platform !== 'win32') {
      childEnv.PATH = [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(os.homedir(), '.local/bin'),
        env.PATH || ''
      ].filter(Boolean).join(path.delimiter);
    }

    const append = chunk => {
      const cleaned = redactOutput(chunk.toString('utf8'));
      job.output = (job.output + cleaned).slice(-MAX_OUTPUT_CHARS);
      schedulePersistJobs();
    };

    const emitFinished = () => {
      const type = job.status === 'completed'
        ? 'job.completed'
        : job.status === 'cancelled'
          ? 'job.cancelled'
          : 'job.failed';
      onJobEvent({ type, job: summarizeJob(job) });
    };

    const useShell = isWindowsShellScript(bin, platform);
    const launch = (cmdArgs, allowQueueFallback) => {
      let proc;
      try {
        proc = spawnFn(bin, cmdArgs, {
          cwd: requestedCwd,
          env: childEnv,
          shell: useShell,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        releaseCleanup();
        job.status = 'failed';
        job.error = redactOutput(error.message || '启动失败');
        job.finishedAt = new Date().toISOString();
        void persistJobs().catch(() => {});
        emitFinished();
        return null;
      }

      const observe = !sessionId ? observeCodexSessionId(id => { job.sessionId = id; }) : null;
      proc.stdout?.on('data', chunk => {
        observe?.(chunk);
        append(chunk);
      });
      proc.stderr?.on('data', append);

      const timeout = setTimeout(() => {
        if (job.status !== 'running') return;
        job.error = '任务执行超时（超过 20 分钟），已自动停止。';
        try { proc.kill('SIGTERM'); } catch {}
      }, JOB_TIMEOUT_MS);
      timeout.unref?.();

      proc.on('error', err => {
        clearTimeout(timeout);
        running.delete(job.id);
        releaseCleanup();
        job.status = 'failed';
        job.error = redactOutput(err.message || '进程异常');
        job.finishedAt = new Date().toISOString();
        void persistJobs().catch(() => {});
        emitFinished();
      });

      proc.on('close', (code, signal) => {
        clearTimeout(timeout);
        running.delete(job.id);
        if (
          allowQueueFallback &&
          job.status === 'running' &&
          code !== 0 &&
          /already has an active writer|locked by another|active writer/i.test(job.output)
        ) {
          job.output = '';
          const fallbackArgs = buildCodexCommand({ prompt, mode, sessionId, images, forceQueue: true });
          job.command = `${path.basename(bin)} ${fallbackArgs.slice(0, -1).join(' ')}`.trim();
          const retried = launch(fallbackArgs, false);
          if (retried) return;
        }
        if (job.status === 'running') {
          job.exitCode = typeof code === 'number' ? code : null;
          if (signal === 'SIGTERM' || signal === 'SIGKILL') {
            job.status = job.error ? 'failed' : 'cancelled';
          } else {
            job.status = code === 0 ? 'completed' : 'failed';
          }
          job.finishedAt = new Date().toISOString();
        }
        releaseCleanup();
        void persistJobs().catch(() => {});
        emitFinished();
      });

      running.set(job.id, { child: proc, timeout });
      return proc;
    };

    const canFallback = Boolean(sessionId) && args[0] === 'exec' && args[1] === 'resume';
    const child = launch(args, canFallback);
    if (!child) {
      return { status: 500, body: { error: `启动失败：${job.error}`, job: summarizeJob(job) } };
    }
    onJobEvent({ type: 'job.started', job: summarizeJob(job) });
    return { status: 202, body: { job: summarizeJob(job) } };
  }

  async function cancelJob(id) {
    const job = jobs.find(item => item.id === id);
    if (!job) return null;
    const entry = running.get(job.id);
    if (!entry) return summarizeJob(job);
    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    try { entry.child.kill('SIGTERM'); } catch {}
    const killer = setTimeout(() => {
      if (running.has(job.id)) {
        try { entry.child.kill('SIGKILL'); } catch {}
      }
    }, 4000);
    killer.unref?.();
    await persistJobs();
    onJobEvent({ type: 'job.cancelled', job: summarizeJob(job) });
    return summarizeJob(job);
  }

  async function deleteJob(id) {
    const idx = jobs.findIndex(item => item.id === id);
    if (idx === -1) return { status: 404, body: { error: '任务不存在。' } };
    if (jobs[idx].status === 'running' || running.has(id)) {
      return { status: 409, body: { error: '任务正在运行中，请先停止再删除。' } };
    }
    jobs.splice(idx, 1);
    await persistJobs();
    return { status: 200, body: { deleted: true } };
  }

  function getJobsForSession(id) {
    const activeJob = jobs.find(job => job.sessionId === id && job.status === 'running') || null;
    const latestJob = jobs.find(job => job.sessionId === id) || null;
    return {
      activeJob: activeJob ? summarizeJob(activeJob) : null,
      latestJob: latestJob ? { ...summarizeJob(latestJob), output: (latestJob.output || '').slice(-4000) } : null
    };
  }

  return {
    storeDir,
    codexHome: resolvedCodexHome,
    getStatus,
    getConfig: () => ({ ...config }),
    async updateConfig(body) {
      config = normalizeConfig(body);
      await persistConfig();
      return { config: { ...config }, status: await getStatus() };
    },
    listSessions: opts => sessionStore.listSessions(opts),
    getSessionDetail: (id, opts) => sessionStore.getSessionDetail(id, opts),
    prepareForkSlice: (id, upToLine) => sessionStore.prepareForkSlice(id, upToLine),
    saveUpload,
    readUpload,
    listJobs: () => ({ jobs: jobs.map(summarizeJob), runningCount: running.size }),
    getJob: id => jobs.find(item => item.id === id) || null,
    getJobsForSession,
    startJob,
    cancelJob,
    deleteJob
  };
}
