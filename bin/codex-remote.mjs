#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRemoteServer } from '../src/server.mjs';
import { createPairingAuth, getLanAddresses } from '../src/auth/pairing.mjs';
import { findCodexBinary } from '../src/codex/binary.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      args[token.slice(2)] = argv[++i];
    } else {
      args[token.slice(2)] = true;
    }
  }
  return args;
}

function printHelp() {
  console.log(`
Codex Remote — Lightweight CLI daemon & mobile PWA for local OpenAI Codex

Usage:
  codex-remote start [options]     Start daemon and print mobile pairing QR code
  codex-remote pair [--rotate]     Show (or rotate) pairing token and QR code
  codex-remote doctor              Check Node.js, zstd, SQLite, and Codex CLI status

Options:
  --port <number>         Listen port (default: 4180, or $PORT)
  --host <address>        Bind address (default: 0.0.0.0, or $HOST)
  --public-url <url>      Public HTTPS URL (e.g. Cloudflare Tunnel / Tailscale Serve)
  --codex-home <path>     Custom Codex home directory (default: ~/.codex)
  --data-dir <path>       Custom daemon state directory (default: ~/.codex-remote)
  --no-qr                 Do not print ASCII QR code on startup
  --require-local-auth    Require pairing token even from localhost
  --rotate                Rotate pairing token (invalidates previous sessions)
`);
}

async function runDoctor(args) {
  const codexHome = path.resolve(args['codex-home'] || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const codexBin = await findCodexBinary({ envOverride: process.env.CODEX_BIN });
  let sqliteOk = false;
  try {
    await import('node:sqlite');
    sqliteOk = true;
  } catch {}
  const zstdOk = typeof zlib.zstdDecompressSync === 'function';
  console.log('Codex Remote Doctor');
  console.log('-------------------');
  console.log(`Node.js:      ${process.version}`);
  console.log(`Platform:     ${process.platform} (${os.arch()})`);
  console.log(`node:sqlite:  ${sqliteOk ? 'OK' : 'MISSING (Node >= 22.5 required)'}`);
  console.log(`zstd (.zst):  ${zstdOk ? 'OK' : 'UNAVAILABLE (Node >= 22.15 recommended)'}`);
  console.log(`Codex home:   ${codexHome}`);
  console.log(`Codex CLI:    ${codexBin || 'NOT FOUND (install @openai/codex)'}`);
  console.log(`Deepgram STT: ${process.env.DEEPGRAM_API_KEY ? 'Configured' : 'Not set (optional)'}`);
  console.log(`Webhook push: ${process.env.NOTIFY_WEBHOOK_URL ? 'Configured' : 'Not set (optional)'}`);
}

async function runPair(args) {
  const port = Number(args.port || process.env.PORT || 4180);
  const dataDir = args['data-dir'] || process.env.CODEX_REMOTE_DATA_DIR || path.join(os.homedir(), '.codex-remote');
  const auth = await createPairingAuth({ dataDir, rotate: Boolean(args.rotate) });
  const lanIps = getLanAddresses();
  const baseUrl = String(args['public-url'] || process.env.PUBLIC_URL || (lanIps[0] ? `http://${lanIps[0]}:${port}` : `http://127.0.0.1:${port}`)).replace(/\/+$/, '');
  const pairUrl = auth.buildPairingUrl(baseUrl);
  console.log(args.rotate ? '\nPairing token rotated.' : '\nCurrent pairing credentials:');
  console.log(`Pairing URL:   ${pairUrl}`);
  console.log(`Pairing Token: ${auth.pairToken}\n`);
  if (!args['no-qr']) {
    console.log(await auth.renderTerminalQr(pairUrl));
  }
}

async function runStart(args) {
  const port = Number(args.port || process.env.PORT || 4180);
  const host = String(args.host || process.env.HOST || '0.0.0.0');
  const publicUrl = String(args['public-url'] || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');

  const { server, auth } = await createRemoteServer({
    codexHome: args['codex-home'],
    dataDir: args['data-dir'],
    allowLocalAuthBypass: !args['require-local-auth'],
    rotateToken: Boolean(args.rotate)
  });

  server.listen(port, host, async () => {
    const lanIps = getLanAddresses();
    const preferredBase = publicUrl || (lanIps[0] ? `http://${lanIps[0]}:${port}` : `http://127.0.0.1:${port}`);
    const pairUrl = auth.buildPairingUrl(preferredBase);

    console.log('\nCodex Remote daemon is running');
    console.log(`  Local:   http://127.0.0.1:${port}`);
    for (const ip of lanIps) {
      console.log(`  LAN:     http://${ip}:${port}`);
    }
    if (publicUrl) {
      console.log(`  Public:  ${publicUrl}`);
    }
    console.log(`  Token:   ${auth.pairToken}`);
    console.log(`  Pair:    ${pairUrl}\n`);

    if (!args['no-qr']) {
      try {
        console.log('Scan with your phone camera to connect:\n');
        console.log(await auth.renderTerminalQr(pairUrl));
      } catch {}
    }
  });
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || 'start';

if (args.help || args.h || cmd === 'help') {
  printHelp();
} else if (cmd === 'doctor') {
  await runDoctor(args);
} else if (cmd === 'pair') {
  await runPair(args);
} else if (cmd === 'start') {
  await runStart(args);
} else {
  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}
