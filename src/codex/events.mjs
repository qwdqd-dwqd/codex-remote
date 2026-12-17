// Extract the real Codex thread ID from `codex exec --json` stdout events.
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function observeCodexSessionId(onSession) {
  let tail = '';
  let found = false;
  return chunk => {
    if (found) return;
    const lines = (tail + chunk.toString('utf8')).split('\n');
    tail = lines.pop().slice(-65536);
    for (const line of lines) {
      let data;
      try { data = JSON.parse(line); } catch { continue; }
      const id = data?.type === 'thread.started' ? data.thread_id : '';
      if (typeof id === 'string' && UUID_RE.test(id)) {
        found = true;
        onSession(id.toLowerCase());
        return;
      }
    }
  };
}
