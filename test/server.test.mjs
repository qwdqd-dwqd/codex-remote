import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRemoteServer } from '../src/server.mjs';

test('pairing auth, status, speech status, and push key endpoints work end-to-end', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-remote-srv-'));
  const { server, auth } = await createRemoteServer({
    codexHome: path.join(tmpDir, 'codex-home'),
    dataDir: path.join(tmpDir, 'data'),
    defaultWorkspace: tmpDir,
    env: { PATH: '' },
    allowLocalAuthBypass: false
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated API calls are rejected
    const unauth = await fetch(`${base}/api/status`);
    assert.equal(unauth.status, 401);

    // Invalid token rejected
    const badPair = await fetch(`${base}/api/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ token: 'wrong-token' })
    });
    assert.equal(badPair.status, 401);

    // Valid token sets HttpOnly session cookie
    const okPair = await fetch(`${base}/api/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ token: auth.pairToken })
    });
    assert.equal(okPair.status, 200);
    const cookie = okPair.headers.get('set-cookie')?.split(';')[0] || '';
    assert.ok(cookie.startsWith('codex_remote_session='));

    // Authenticated requests succeed
    const statusRes = await fetch(`${base}/api/status`, { headers: { Cookie: cookie } });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.online, true);

    const speechRes = await fetch(`${base}/api/speech/status`, { headers: { Cookie: cookie } });
    assert.equal(speechRes.status, 200);
    assert.equal((await speechRes.json()).configured, false);

    const pushKeyRes = await fetch(`${base}/api/push/public-key`, { headers: { Cookie: cookie } });
    assert.equal(pushKeyRes.status, 200);
    assert.ok((await pushKeyRes.json()).publicKey.length > 20);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
