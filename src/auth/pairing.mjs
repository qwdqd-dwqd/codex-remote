import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';

const COOKIE_NAME = 'codex_remote_session';

export function hasProxyHeaders(headers) {
  return Boolean(
    headers?.['cf-connecting-ip'] ||
    headers?.['cf-ray'] ||
    headers?.['x-forwarded-for'] ||
    headers?.['x-forwarded-host'] ||
    headers?.forwarded
  );
}

export function isLocalRequest(req) {
  if (hasProxyHeaders(req.headers)) return false;
  const addr = String(req.socket?.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function getLanAddresses() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal || !info.address) continue;
      // Skip virtual proxy/TUN benchmark ranges (198.18.0.0/15) and link-local (169.254.0.0/16)
      if (/^(?:198\.1[89]\.|169\.254\.)/.test(info.address)) continue;
      ips.push(info.address);
    }
  }
  return ips.sort((a, b) => {
    const score = ip => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(?:1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
    return score(a) - score(b);
  });
}

export async function createPairingAuth({ dataDir, rotate = false } = {}) {
  const authFile = path.join(path.resolve(dataDir), 'auth.json');
  await fs.mkdir(path.dirname(authFile), { recursive: true });

  let state = null;
  if (!rotate) {
    try {
      const parsed = JSON.parse(await fs.readFile(authFile, 'utf8'));
      if (typeof parsed?.secret === 'string' && parsed.secret.length >= 32 && typeof parsed?.pairToken === 'string') {
        state = parsed;
      }
    } catch {}
  }

  if (!state) {
    state = {
      secret: randomBytes(32).toString('hex'),
      pairToken: randomBytes(18).toString('base64url'),
      createdAt: new Date().toISOString()
    };
    const tmp = `${authFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, authFile);
  }

  const sessionToken = createHmac('sha256', state.secret)
    .update('codex-remote-session-v1')
    .digest('hex');

  function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
  }

  function verifyPairToken(token) {
    return safeEqual(String(token || '').trim(), state.pairToken);
  }

  function verifyCookie(cookieHeader) {
    if (typeof cookieHeader !== 'string') return false;
    const match = new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([a-f0-9]{64})(?:;|$)`).exec(cookieHeader);
    return match ? safeEqual(match[1], sessionToken) : false;
  }

  function verifyBearer(authHeader) {
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
    const token = authHeader.slice(7).trim();
    return safeEqual(token, sessionToken) || safeEqual(token, state.pairToken);
  }

  function isAuthenticated(req, { allowLocal = true } = {}) {
    if (allowLocal && isLocalRequest(req)) return true;
    if (verifyCookie(req.headers?.cookie)) return true;
    if (verifyBearer(req.headers?.authorization)) return true;
    return false;
  }

  function buildSessionCookie({ secure = false } = {}) {
    return `${COOKIE_NAME}=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure ? '; Secure' : ''}`;
  }

  function buildClearCookie({ secure = false } = {}) {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
  }

  function buildPairingUrl(baseUrl) {
    const clean = String(baseUrl || '').replace(/\/+$/, '');
    return `${clean}/#pair=${encodeURIComponent(state.pairToken)}`;
  }

  async function renderTerminalQr(url) {
    return QRCode.toString(url, { type: 'terminal', small: true });
  }

  return {
    pairToken: state.pairToken,
    sessionToken,
    verifyPairToken,
    verifyCookie,
    verifyBearer,
    isAuthenticated,
    buildSessionCookie,
    buildClearCookie,
    buildPairingUrl,
    renderTerminalQr
  };
}
