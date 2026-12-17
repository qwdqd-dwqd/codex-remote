import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import webpush from 'web-push';

export async function createNotificationHub({ dataDir, getWebhookUrl = () => '', fetchImpl = fetch } = {}) {
  const dir = path.resolve(dataDir);
  const vapidFile = path.join(dir, 'vapid.json');
  const subsFile = path.join(dir, 'push-subscriptions.json');
  await fs.mkdir(dir, { recursive: true });

  let vapid = null;
  try {
    const saved = JSON.parse(await fs.readFile(vapidFile, 'utf8'));
    if (saved?.publicKey && saved?.privateKey) vapid = saved;
  } catch {}
  if (!vapid) {
    vapid = webpush.generateVAPIDKeys();
    const tmp = `${vapidFile}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(vapid, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, vapidFile);
  }
  webpush.setVapidDetails('mailto:codex-remote@localhost', vapid.publicKey, vapid.privateKey);

  let subscriptions = [];
  try {
    const saved = JSON.parse(await fs.readFile(subsFile, 'utf8'));
    if (Array.isArray(saved)) subscriptions = saved;
  } catch {}

  async function persistSubs() {
    const tmp = `${subsFile}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(subscriptions, null, 2), 'utf8');
    await fs.rename(tmp, subsFile);
  }

  const sseClients = new Set();

  function attachSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`);
    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch {}
    }, 25000);
    heartbeat.unref?.();
    const cleanup = () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
  }

  function broadcastSse(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  }

  async function addSubscription(sub) {
    if (!sub || typeof sub.endpoint !== 'string' || !sub.keys?.p256dh || !sub.keys?.auth) {
      return false;
    }
    const filtered = subscriptions.filter(s => s.endpoint !== sub.endpoint);
    filtered.push({
      endpoint: sub.endpoint,
      expirationTime: sub.expirationTime ?? null,
      keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) }
    });
    subscriptions = filtered.slice(-12);
    await persistSubs();
    return true;
  }

  async function removeSubscription(endpoint) {
    const before = subscriptions.length;
    subscriptions = subscriptions.filter(s => s.endpoint !== endpoint);
    if (subscriptions.length !== before) await persistSubs();
  }

  async function sendWebPush(payload) {
    if (!subscriptions.length) return { sent: 0, removed: 0 };
    const body = JSON.stringify(payload);
    let sent = 0;
    const dead = new Set();
    await Promise.all(subscriptions.map(async sub => {
      try {
        await webpush.sendNotification(sub, body, { TTL: 300 });
        sent++;
      } catch (err) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          dead.add(sub.endpoint);
        }
      }
    }));
    if (dead.size) {
      subscriptions = subscriptions.filter(s => !dead.has(s.endpoint));
      await persistSubs().catch(() => {});
    }
    return { sent, removed: dead.size };
  }

  async function sendWebhook({ title, body, status, sessionId }) {
    const template = String(getWebhookUrl() || '').trim();
    if (!template) return false;
    try {
      if (template.includes('{title}') || template.includes('{body}')) {
        const url = template
          .replace(/\{title\}/g, encodeURIComponent(title))
          .replace(/\{body\}/g, encodeURIComponent(body))
          .replace(/\{status\}/g, encodeURIComponent(status || ''))
          .replace(/\{sessionId\}/g, encodeURIComponent(sessionId || ''));
        await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(8000) });
      } else {
        await fetchImpl(template, {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, body, status, sessionId, at: new Date().toISOString() })
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  async function notifyJobEvent({ type, job }) {
    broadcastSse(type, { job });
    if (type !== 'job.completed' && type !== 'job.failed') return;
    const isOk = type === 'job.completed';
    const title = isOk ? 'Codex 已完成回复' : 'Codex 任务执行失败';
    const promptPreview = String(job.prompt || '').replace(/\s+/g, ' ').slice(0, 60);
    const body = isOk
      ? (promptPreview || '点击查看最新回复')
      : (job.error || promptPreview || '请打开查看详情');
    const url = job.sessionId ? `/#session=${encodeURIComponent(job.sessionId)}` : '/';
    await Promise.allSettled([
      sendWebPush({ title, body, url, sessionId: job.sessionId || '', status: job.status }),
      sendWebhook({ title, body, status: job.status, sessionId: job.sessionId || '' })
    ]);
  }

  return {
    vapidPublicKey: vapid.publicKey,
    subscriptionCount: () => subscriptions.length,
    attachSse,
    broadcastSse,
    addSubscription,
    removeSubscription,
    sendWebPush,
    sendWebhook,
    notifyJobEvent
  };
}
