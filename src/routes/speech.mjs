import WebSocket, { WebSocketServer } from 'ws';

export const DEEPGRAM_STREAM_URL = 'wss://api.deepgram.com/v1/listen?model=nova-3&language=zh&interim_results=true&punctuate=true&smart_format=true&encoding=linear16&sample_rate=16000';
export const DEEPGRAM_FILE_URL = 'https://api.deepgram.com/v1/listen?model=nova-3&language=zh&punctuate=true&smart_format=true';
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

export function createSpeechRoutes({ env = process.env, fetchImpl = fetch } = {}) {
  const getKey = () => String(env.DEEPGRAM_API_KEY || '').trim();

  async function handleHttp(req, res, send) {
    const pathname = (req.url || '/').split('?')[0];
    if (!pathname.startsWith('/api/speech/')) return false;

    const key = getKey();
    if (req.method === 'GET' && pathname === '/api/speech/status') {
      send(res, 200, { configured: Boolean(key), provider: 'deepgram', model: 'nova-3', stream: true });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/speech/transcribe') {
      if (!key) {
        send(res, 503, { error: '语音转写尚未配置，请在服务端设置 DEEPGRAM_API_KEY。' });
        return true;
      }
      const contentType = (req.headers['content-type'] || 'audio/webm').split(';')[0].trim().toLowerCase();
      if (!contentType.startsWith('audio/') && contentType !== 'application/octet-stream') {
        send(res, 400, { error: '请上传音频文件。' });
        return true;
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_AUDIO_BYTES) {
          send(res, 413, { error: '音频文件过大（上限 15MB）。' });
          return true;
        }
        chunks.push(chunk);
      }
      if (!total) {
        send(res, 400, { error: '录音为空，请重试。' });
        return true;
      }
      try {
        const upstream = await fetchImpl(DEEPGRAM_FILE_URL, {
          method: 'POST',
          signal: AbortSignal.timeout(30000),
          headers: {
            Authorization: `Token ${key}`,
            'Content-Type': contentType
          },
          body: Buffer.concat(chunks, total)
        });
        if (!upstream.ok) {
          send(res, 502, { error: upstream.status === 401 ? 'DEEPGRAM_API_KEY 无效或已过期。' : '语音转写服务暂不可用。' });
          return true;
        }
        const data = await upstream.json();
        const text = String(data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '').trim();
        send(res, 200, { text });
      } catch {
        send(res, 502, { error: '语音转写超时或网络中断，请稍后重试。' });
      }
      return true;
    }

    send(res, 404, { error: '语音接口不存在。' });
    return true;
  }

  function attachWebSocket(server, isAuthorized) {
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const pathname = (req.url || '/').split('?')[0];
      if (pathname !== '/api/speech/stream') return;
      if (!isAuthorized(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const key = getKey();
      if (!key) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, client => {
        const upstream = new WebSocket(DEEPGRAM_STREAM_URL, {
          headers: { Authorization: `Token ${key}` }
        });
        const pending = [];

        upstream.on('open', () => {
          while (pending.length) {
            try { upstream.send(pending.shift()); } catch {}
          }
        });

        client.on('message', (data, isBinary) => {
          const payload = isBinary ? data : data.toString('utf8');
          if (upstream.readyState === WebSocket.OPEN) {
            try { upstream.send(payload); } catch {}
          } else if (upstream.readyState === WebSocket.CONNECTING && pending.length < 64) {
            pending.push(payload);
          }
        });

        client.on('close', () => {
          if (upstream.readyState === WebSocket.OPEN) {
            try { upstream.send(JSON.stringify({ type: 'CloseStream' })); } catch {}
          }
          try { upstream.close(1000); } catch {}
        });

        upstream.on('message', (data, isBinary) => {
          if (client.readyState === WebSocket.OPEN) {
            try { client.send(isBinary ? data : data.toString('utf8')); } catch {}
          }
        });

        upstream.on('close', (code, reason) => {
          try { client.close(code || 1000, reason?.toString('utf8') || ''); } catch {}
        });

        upstream.on('error', () => {
          try { client.close(1011, 'upstream error'); } catch {}
        });
      });
    });
    return wss;
  }

  return { handleHttp, attachWebSocket };
}
