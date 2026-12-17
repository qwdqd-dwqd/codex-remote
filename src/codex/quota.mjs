import fs from 'node:fs/promises';
import path from 'node:path';
import { readRolloutText } from './sessions.mjs';

export async function readCodexQuota(codexHome) {
  const sessionsRoot = path.join(codexHome, 'sessions');
  const files = [];

  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('._')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.zst')) {
        try {
          const st = await fs.stat(full);
          files.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  }

  await walk(sessionsRoot);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const f of files.slice(0, 6)) {
    let handle;
    try {
      let tailText = '';
      if (f.path.endsWith('.zst')) {
        tailText = (await readRolloutText(f.path)).slice(-65536);
      } else {
        handle = await fs.open(f.path, 'r');
        const readLen = Math.min(f.size, 65536);
        const buf = Buffer.alloc(readLen);
        await handle.read(buf, 0, readLen, Math.max(0, f.size - readLen));
        tailText = buf.toString('utf8');
      }
      for (const line of tailText.split('\n').reverse()) {
        if (!line.includes('"rate_limits"')) continue;
        try {
          const parsed = JSON.parse(line);
          const rl = parsed?.payload?.rate_limits;
          if (rl && (rl.primary || rl.secondary)) {
            return {
              updatedAt: parsed.timestamp || new Date(f.mtimeMs).toISOString(),
              planType: rl.plan_type || '',
              primary: rl.primary ? {
                usedPercent: typeof rl.primary.used_percent === 'number' ? rl.primary.used_percent : null,
                windowMinutes: Number(rl.primary.window_minutes) || 300,
                resetsAt: Number(rl.primary.resets_at) || 0
              } : null,
              secondary: rl.secondary ? {
                usedPercent: typeof rl.secondary.used_percent === 'number' ? rl.secondary.used_percent : null,
                windowMinutes: Number(rl.secondary.window_minutes) || 10080,
                resetsAt: Number(rl.secondary.resets_at) || 0
              } : null
            };
          }
        } catch {}
      }
    } catch {} finally {
      await handle?.close().catch(() => {});
    }
  }
  return null;
}
