import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPairingAuth } from './auth/pairing.mjs';
import { createCodexRunner } from './codex/runner.mjs';
import { createNotificationHub } from './routes/notify.mjs';
import { createSpeechRoutes } from './routes/speech.mjs';
import { createApiRouter } from './routes/api.mjs';

const WEB_DIR = fileURLToPath(new URL('../web', import.meta.url));

const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/sw.js', ['sw.js', 'text/javascript']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/styles/app.css', ['styles/app.css', 'text/css']],
  ['/js/app.js', ['js/app.js', 'text/javascript']],
  ['/js/markdown.js', ['js/markdown.js', 'text/javascript']],
  ['/js/speech.js', ['js/speech.js', 'text/javascript']],
  ['/js/notify.js', ['js/notify.js', 'text/javascript']]
]);

function send(res, status, payload, type = 'application/json', cache = 'no-store') {
  if (status === 304) {
    res.writeHead(304, { 'Cache-Control': cache });
    res.end();
    return;
  }
  const contentType = type.startsWith('image/') || type.startsWith('application/octet')
    ? type
    : `${type}; charset=utf-8`;
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(type === 'application/json' ? JSON.stringify(payload) : payload);
}

export async function createRemoteServer({
  codexHome,
  dataDir,
  defaultWorkspace = process.cwd(),
  env = process.env,
  spawnFn,
  fetchImpl = fetch,
  allowLocalAuthBypass = true,
  rotateToken = false
} = {}) {
  const resolvedDataDir = path.resolve(
    dataDir || env.CODEX_REMOTE_DATA_DIR || path.join(os.homedir(), '.codex-remote')
  );

  let runner = null;
  const auth = await createPairingAuth({ dataDir: resolvedDataDir, rotate: rotateToken });
  const notify = await createNotificationHub({
    dataDir: resolvedDataDir,
    getWebhookUrl: () => runner?.getConfig()?.webhookUrl || env.NOTIFY_WEBHOOK_URL || '',
    fetchImpl
  });

  runner = await createCodexRunner({
    codexHome,
    dataDir: resolvedDataDir,
    defaultWorkspace,
    env,
    spawnFn,
    onJobEvent: event => {
      void notify.notifyJobEvent(event);
    }
  });

  const speech = createSpeechRoutes({ env, fetchImpl });
  const handleApi = createApiRouter({ runner, auth, notify, speech, allowLocalAuthBypass });

  const server = http.createServer(async (req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    try {
      if (await handleApi(req, res, send)) return;

      const entry = STATIC_FILES.get(pathname);
      if (entry && (req.method === 'GET' || req.method === 'HEAD')) {
        const [relPath, mime] = entry;
        const body = await fs.readFile(path.join(WEB_DIR, relPath));
        const cache = pathname === '/icon.svg' ? 'public, max-age=86400' : 'no-store';
        send(res, 200, req.method === 'HEAD' ? '' : body, mime, cache);
        return;
      }

      send(res, 404, { error: '页面不存在。' });
    } catch (err) {
      console.error('[codex-remote]', pathname, err?.message || err);
      send(res, 500, { error: '服务内部错误。' });
    }
  });

  speech.attachWebSocket(server, req => auth.isAuthenticated(req, { allowLocal: allowLocalAuthBypass }));

  return { server, auth, runner, notify };
}
