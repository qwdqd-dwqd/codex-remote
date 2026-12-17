import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function cleanPath(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500 || trimmed.includes('\0')) return '';
  if (trimmed === '~') return os.homedir();
  return trimmed.startsWith('~/') || trimmed.startsWith('~\\')
    ? path.join(os.homedir(), trimmed.slice(2))
    : trimmed;
}

export async function isDirectory(dirPath) {
  if (!dirPath) return false;
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function isExecutable(filePath, platform = process.platform) {
  if (!filePath) return false;
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return false;
    await fs.access(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isWindowsShellScript(binPath, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(binPath || ''));
}

export async function findCodexBinary({
  configuredPath = '',
  envOverride = '',
  env = process.env,
  platform = process.platform
} = {}) {
  const candidates = [];
  for (const raw of [configuredPath, envOverride]) {
    const p = cleanPath(raw);
    if (p) candidates.push(p);
  }

  const home = os.homedir();
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);

  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const exts = ['.cmd', '.exe', '.bat', ''];
    const dirs = [
      ...pathDirs,
      path.join(appData, 'npm'),
      path.join(localAppData, 'Programs', 'codex'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.cargo', 'bin')
    ];
    for (const dir of dirs) {
      for (const ext of exts) {
        candidates.push(path.join(dir, `codex${ext}`));
      }
    }
  } else {
    if (platform === 'darwin') {
      // Prefer the auto-updated CLI bundled with ChatGPT/Codex desktop app when present.
      candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
      candidates.push('/Applications/Codex.app/Contents/Resources/codex');
    }
    const extraDirs = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(home, '.local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.cargo', 'bin')
    ];
    for (const dir of [...pathDirs, ...extraDirs]) {
      candidates.push(path.join(dir, 'codex'));
    }
    const nvmDir = path.join(home, '.nvm', 'versions', 'node');
    try {
      const versions = (await fs.readdir(nvmDir)).sort().reverse();
      for (const v of versions.slice(0, 5)) {
        candidates.push(path.join(nvmDir, v, 'bin', 'codex'));
      }
    } catch {}
  }

  const seen = new Set();
  for (const candidate of candidates) {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    if (await isExecutable(candidate, platform)) return candidate;
  }
  return '';
}
