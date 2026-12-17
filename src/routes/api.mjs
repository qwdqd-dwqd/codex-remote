import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';

async function readJsonBody(req, limit = 64000) {
  let raw = '';
  for await (const chunk of req.setEncoding('utf8')) {
    raw += chunk;
    if (raw.length > limit) return null;
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isSameOriginMutation(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0].trim();
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function isSecureRequest(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || Boolean(req.socket?.encrypted);
}

export function createApiRouter({ runner, auth, notify, speech, allowLocalAuthBypass = true }) {
  return async function handleApi(req, res, send) {
    const urlObj = new URL(req.url || '/', 'http://local');
    const pathname = urlObj.pathname;
    if (!pathname.startsWith('/api/')) return false;

    const isMutation = !['GET', 'HEAD'].includes(req.method);
    if (isMutation && !isSameOriginMutation(req)) {
      send(res, 403, { error: '禁止跨站修改请求。' });
      return true;
    }

    // Pairing & Auth endpoints
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const authenticated = auth.isAuthenticated(req, { allowLocal: allowLocalAuthBypass });
      send(res, 200, { authenticated });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/auth/pair') {
      const body = await readJsonBody(req, 4096);
      const token = typeof body?.token === 'string' ? body.token.trim() : '';
      if (!auth.verifyPairToken(token)) {
        send(res, 401, { error: '配对码无效或已过期，请重新扫描电脑终端上的二维码。' });
        return true;
      }
      res.setHeader('Set-Cookie', auth.buildSessionCookie({ secure: isSecureRequest(req) }));
      send(res, 200, { authenticated: true });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      res.setHeader('Set-Cookie', auth.buildClearCookie({ secure: isSecureRequest(req) }));
      send(res, 200, { authenticated: false });
      return true;
    }

    // All remaining /api/* endpoints require authentication
    if (!auth.isAuthenticated(req, { allowLocal: allowLocalAuthBypass })) {
      send(res, 401, { error: '请先扫码或输入配对码连接本机 Codex。' });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      notify.attachSse(req, res);
      return true;
    }

    if (await speech.handleHttp(req, res, send)) return true;

    // Push notifications
    if (req.method === 'GET' && pathname === '/api/push/public-key') {
      send(res, 200, { publicKey: notify.vapidPublicKey, subscriptionCount: notify.subscriptionCount() });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/push/subscribe') {
      const body = await readJsonBody(req, 16384);
      const ok = await notify.addSubscription(body?.subscription || body);
      if (!ok) {
        send(res, 400, { error: '无效的推送订阅数据。' });
        return true;
      }
      send(res, 200, { ok: true, subscriptionCount: notify.subscriptionCount() });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/push/unsubscribe') {
      const body = await readJsonBody(req, 8192);
      if (typeof body?.endpoint === 'string') {
        await notify.removeSubscription(body.endpoint);
      }
      send(res, 200, { ok: true, subscriptionCount: notify.subscriptionCount() });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/push/test') {
      const [pushRes, hookOk] = await Promise.all([
        notify.sendWebPush({
          title: 'Codex Remote 测试通知',
          body: '推送通道正常，任务完成后将自动提醒你。',
          url: '/'
        }),
        notify.sendWebhook({
          title: 'Codex Remote 测试通知',
          body: '推送通道正常，任务完成后将自动提醒你。',
          status: 'test',
          sessionId: ''
        })
      ]);
      send(res, 200, { ok: true, webPush: pushRes, webhookSent: hookOk });
      return true;
    }

    // Status & Config
    if (req.method === 'GET' && pathname === '/api/status') {
      send(res, 200, await runner.getStatus());
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      send(res, 200, { config: runner.getConfig() });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readJsonBody(req, 32000);
      if (!body || typeof body !== 'object') {
        send(res, 400, { error: '配置格式无效。' });
        return true;
      }
      send(res, 200, await runner.updateConfig(body));
      return true;
    }

    // Uploads
    if (req.method === 'POST' && pathname === '/api/uploads') {
      const body = await readJsonBody(req, 18 * 1024 * 1024);
      if (!body) {
        send(res, 400, { error: '图片数据过大或格式无效。' });
        return true;
      }
      const result = await runner.saveUpload(body);
      send(res, result.status, result.body);
      return true;
    }

    const uploadMatch = /^\/api\/uploads\/([a-f0-9-]{36}\.(?:png|jpg|webp|gif))$/i.exec(pathname);
    if (uploadMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const file = await runner.readUpload(uploadMatch[1]);
      if (!file) {
        send(res, 404, { error: '图片不存在。' });
        return true;
      }
      send(res, 200, req.method === 'HEAD' ? '' : file.buf, file.mime, 'private, max-age=86400');
      return true;
    }

    // Sessions
    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sessions = await runner.listSessions({ limit: 80 });
      send(res, 200, { sessions });
      return true;
    }

    const sessionMatch = /^\/api\/sessions\/([a-f0-9-]{36})$/i.exec(pathname);
    if (sessionMatch && req.method === 'GET') {
      const id = sessionMatch[1].toLowerCase();
      const jobData = runner.getJobsForSession(id);
      const jobRevision = createHash('sha256').update(JSON.stringify(jobData)).digest('base64url');
      const knownRevision = urlObj.searchParams.get('jobRevision') === jobRevision
        ? urlObj.searchParams.get('revision')
        : null;
      const session = await runner.getSessionDetail(id, { knownRevision });
      if (!session) {
        send(res, 404, { error: '找不到该 Codex 会话。' });
        return true;
      }
      if (session.unchanged) {
        send(res, 304, null);
        return true;
      }
      send(res, 200, { session, jobRevision, ...jobData });
      return true;
    }

    const replyMatch = /^\/api\/sessions\/([a-f0-9-]{36})\/reply$/i.exec(pathname);
    if (replyMatch && req.method === 'POST') {
      const body = await readJsonBody(req, 64000);
      const images = Array.isArray(body?.images) ? body.images : [];
      const prompt = (typeof body?.prompt === 'string' ? body.prompt.trim() : '')
        || (images.length ? '请查看附带的图片并结合上下文回复。' : '');
      if (!prompt) {
        send(res, 400, { error: '请输入要发送的内容。' });
        return true;
      }
      const session = await runner.getSessionDetail(replyMatch[1], { maxMessages: 2 });
      if (!session) {
        send(res, 404, { error: '找不到该 Codex 会话。' });
        return true;
      }
      const result = await runner.startJob({
        prompt,
        mode: body?.mode || 'edit',
        model: body?.model || '',
        effort: body?.effort || '',
        images,
        sessionId: session.id,
        cwd: session.cwd
      });
      send(res, result.status, result.body);
      return true;
    }

    const forkMatch = /^\/api\/sessions\/([a-f0-9-]{36})\/fork$/i.exec(pathname);
    if (forkMatch && req.method === 'POST') {
      const body = await readJsonBody(req, 64000);
      const images = Array.isArray(body?.images) ? body.images : [];
      const prompt = (typeof body?.prompt === 'string' ? body.prompt.trim() : '')
        || (images.length ? '请查看附带的图片并结合上下文回复。' : '');
      if (!prompt) {
        send(res, 400, { error: '请输入分叉后要发送的第一条指令。' });
        return true;
      }
      const session = await runner.getSessionDetail(forkMatch[1], { maxMessages: 2 });
      if (!session) {
        send(res, 404, { error: '找不到要分叉的 Codex 会话。' });
        return true;
      }
      const upToLine = Number.isInteger(body?.upToLine) ? body.upToLine : null;
      const slice = await runner.prepareForkSlice(session.id, upToLine);
      if (!slice) {
        send(res, 404, { error: '无法读取源会话文件。' });
        return true;
      }
      const result = await runner.startJob({
        prompt,
        mode: body?.mode || 'edit',
        model: body?.model || '',
        effort: body?.effort || '',
        images,
        forkFromSessionId: slice.forkTargetId,
        cleanupFile: slice.cleanupFile,
        cwd: session.cwd,
        trackSession: true
      });
      if (result.status >= 400 && slice.cleanupFile) {
        void fs.unlink(slice.cleanupFile).catch(() => {});
      }
      send(res, result.status, result.body);
      return true;
    }

    // Jobs
    if (req.method === 'GET' && pathname === '/api/jobs') {
      send(res, 200, runner.listJobs());
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/jobs') {
      const body = await readJsonBody(req, 64000);
      if (!body || typeof body !== 'object') {
        send(res, 400, { error: '任务参数无效。' });
        return true;
      }
      const result = await runner.startJob(body);
      send(res, result.status, result.body);
      return true;
    }

    const jobMatch = /^\/api\/jobs\/([a-f0-9-]{36})$/i.exec(pathname);
    if (jobMatch && req.method === 'GET') {
      const job = runner.getJob(jobMatch[1]);
      if (!job) {
        send(res, 404, { error: '任务不存在。' });
        return true;
      }
      send(res, 200, { job });
      return true;
    }

    if (jobMatch && req.method === 'DELETE') {
      const result = await runner.deleteJob(jobMatch[1]);
      send(res, result.status, result.body);
      return true;
    }

    const cancelMatch = /^\/api\/jobs\/([a-f0-9-]{36})\/cancel$/i.exec(pathname);
    if (cancelMatch && req.method === 'POST') {
      const job = await runner.cancelJob(cancelMatch[1]);
      if (!job) {
        send(res, 404, { error: '任务不存在。' });
        return true;
      }
      send(res, 200, { job });
      return true;
    }

    send(res, 404, { error: '接口不存在。' });
    return true;
  };
}
