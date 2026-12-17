// Voice-to-text component: prefers real-time WebSocket streaming (16kHz linear16 PCM -> Deepgram nova-3),
// and falls back to MediaRecorder + POST /api/speech/transcribe when WebSocket is unavailable.

export function encodeLinear16Pcm(float32, inputSampleRate, targetSampleRate = 16000) {
  if (!float32 || !float32.length) return new Int16Array(0);
  const ratio = inputSampleRate > 0 ? inputSampleRate / targetSampleRate : 1;
  const outLength = Math.max(1, Math.round(float32.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += float32[j];
    const sample = Math.max(-1, Math.min(1, sum / (end - start)));
    out[i] = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
  }
  return out;
}

function appendTranscript(inputEl, text) {
  const clean = String(text || '').trim();
  if (!clean || !inputEl) return;
  const prev = inputEl.value || '';
  const needSpace = prev && /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(clean);
  inputEl.value = prev + (needSpace ? ' ' : '') + clean;
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
}

function createPreviewEl(button) {
  const el = document.createElement('span');
  el.className = 'voice-interim';
  el.hidden = true;
  el.setAttribute('aria-live', 'polite');
  button.insertAdjacentElement('afterend', el);
  return el;
}

export function attachVoiceButton(inputEl, { button, previewEl = null, onNotice = () => {}, onFinal = null } = {}) {
  if (!inputEl || !button) return { stop() {} };

  const preview = previewEl || createPreviewEl(button);
  let recording = false;
  let mode = '';
  let stream = null;
  let audioCtx = null;
  let sourceNode = null;
  let processor = null;
  let ws = null;
  let recorder = null;
  let chunks = [];
  let stopTimer = null;

  const setInterim = text => {
    const t = String(text || '').trim();
    preview.textContent = t;
    preview.hidden = !t;
  };

  const setRecordingUi = active => {
    recording = active;
    button.classList.toggle('is-recording', active);
    button.setAttribute('aria-pressed', String(active));
    button.title = active ? '点击停止语音输入' : '语音输入';
  };

  function releaseAudio() {
    if (processor) {
      try { processor.disconnect(); } catch {}
      processor.onaudioprocess = null;
      processor = null;
    }
    if (sourceNode) {
      try { sourceNode.disconnect(); } catch {}
      sourceNode = null;
    }
    if (audioCtx) {
      try { void audioCtx.close(); } catch {}
      audioCtx = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      stream = null;
    }
  }

  function cleanupAll() {
    clearTimeout(stopTimer);
    stopTimer = null;
    releaseAudio();
    if (ws) {
      try { ws.close(1000); } catch {}
      ws = null;
    }
    recorder = null;
    chunks = [];
    mode = '';
    setInterim('');
    setRecordingUi(false);
  }

  async function transcribeBlob(blob) {
    if (!blob || !blob.size) return;
    setInterim('正在转写…');
    try {
      const contentType = (blob.type || 'audio/webm').split(';')[0].trim() || 'audio/webm';
      const res = await fetch('/api/speech/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: blob
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Error(data.error || '语音转写失败');
      if (data.text) {
        appendTranscript(inputEl, data.text);
        onFinal?.(data.text);
      } else {
        onNotice('未识别到清晰语音，请重试');
      }
    } catch (err) {
      onNotice(err?.message || '语音转写失败');
    } finally {
      setInterim('');
    }
  }

  function startFileFallback(micStream) {
    if (typeof MediaRecorder === 'undefined') {
      cleanupAll();
      onNotice('当前浏览器不支持录音');
      return;
    }
    mode = 'file';
    chunks = [];
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(t => MediaRecorder.isTypeSupported?.(t)) || '';
    recorder = mime ? new MediaRecorder(micStream, { mimeType: mime }) : new MediaRecorder(micStream);
    recorder.ondataavailable = e => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: recorder?.mimeType || 'audio/webm' });
      releaseAudio();
      recorder = null;
      chunks = [];
      mode = '';
      setRecordingUi(false);
      void transcribeBlob(blob);
    };
    recorder.start(250);
    setInterim('录音中…');
  }

  async function start() {
    if (recording) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      onNotice('当前环境不支持麦克风录音（需 HTTPS 或本机访问）');
      return;
    }
    button.disabled = true;
    try {
      const st = await fetch('/api/speech/status', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
      if (st && st.configured === false) {
        onNotice('语音转写尚未配置，请在服务端设置 DEEPGRAM_API_KEY');
        return;
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
      });
    } catch {
      onNotice('无法访问麦克风，请允许浏览器麦克风权限');
      return;
    } finally {
      button.disabled = false;
    }

    setRecordingUi(true);
    setInterim('连接语音…');

    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${location.host}/api/speech/stream`;
    let opened = false;
    const socket = new WebSocket(wsUrl);
    socket.binaryType = 'arraybuffer';
    ws = socket;

    const connectTimer = setTimeout(() => {
      if (!opened && ws === socket) {
        try { socket.close(); } catch {}
        ws = null;
        if (stream && recording) startFileFallback(stream);
      }
    }, 3500);

    socket.onopen = () => {
      clearTimeout(connectTimer);
      if (!recording || !stream) {
        try { socket.close(); } catch {}
        return;
      }
      opened = true;
      mode = 'stream';
      setInterim('聆听中…');
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AudioCtx();
        sourceNode = audioCtx.createMediaStreamSource(stream);
        processor = audioCtx.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = event => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          const pcm = encodeLinear16Pcm(event.inputBuffer.getChannelData(0), audioCtx.sampleRate, 16000);
          if (pcm.length) socket.send(pcm.buffer);
        };
        sourceNode.connect(processor);
        processor.connect(audioCtx.destination);
      } catch {
        try { socket.close(); } catch {}
        ws = null;
        startFileFallback(stream);
      }
    };

    socket.onmessage = event => {
      if (typeof event.data !== 'string') return;
      try {
        const msg = JSON.parse(event.data);
        const transcript = String(msg?.channel?.alternatives?.[0]?.transcript || '').trim();
        if (!transcript) return;
        if (msg.is_final) {
          setInterim('');
          appendTranscript(inputEl, transcript);
          onFinal?.(transcript);
        } else {
          setInterim(transcript);
        }
      } catch {}
    };

    socket.onerror = () => {
      clearTimeout(connectTimer);
      if (!opened && stream && recording) {
        ws = null;
        startFileFallback(stream);
      }
    };

    socket.onclose = () => {
      clearTimeout(connectTimer);
      if (ws === socket) {
        ws = null;
        if (opened && recording) cleanupAll();
      }
    };
  }

  function stop() {
    if (!recording) return;
    if (mode === 'file' && recorder && recorder.state !== 'inactive') {
      recorder.stop();
      return;
    }
    if (mode === 'stream' && ws) {
      const closingSocket = ws;
      releaseAudio();
      setRecordingUi(false);
      if (closingSocket.readyState === WebSocket.OPEN) {
        try { closingSocket.send(JSON.stringify({ type: 'CloseStream' })); } catch {}
      }
      stopTimer = setTimeout(() => {
        try { closingSocket.close(1000); } catch {}
        if (ws === closingSocket) ws = null;
        setInterim('');
      }, 450);
      return;
    }
    cleanupAll();
  }

  button.addEventListener('click', () => {
    if (recording) stop();
    else void start();
  });

  return { start, stop };
}
