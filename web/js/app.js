import { renderMarkdown } from './markdown.js';
import { attachVoiceButton } from './speech.js';
import { enableWebPush, playChime, registerServiceWorker } from './notify.js';

const $ = id => document.getElementById(id);

let noticeTimer = null;
function notice(msg) {
  const el = $('notice');
  if (!el) return;
  el.textContent = String(msg || '');
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { el.hidden = true; }, 3400);
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function shortDir(cwd) {
  if (!cwd) return '';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? cwd : '…/' + parts.slice(-2).join('/');
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    ...options
  });
  if (res.status === 304) return null;
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.status === 401) {
    showPairOverlay();
    throw new Error(data?.error || '请先配对连接本机 Codex。');
  }
  if (!res.ok) throw new Error(data?.error || `请求失败（${res.status}）`);
  return data;
}

// Viewport height tracking for mobile virtual keyboards
function bindMobileViewport() {
  const update = () => {
    const h = window.visualViewport?.height || window.innerHeight;
    document.documentElement.style.setProperty('--app-vh', `${Math.round(h)}px`);
  };
  update();
  window.visualViewport?.addEventListener('resize', update);
  window.addEventListener('resize', update);
}

// Theme switcher
function initThemes() {
  const buttons = [...document.querySelectorAll('[data-theme-choice]')];
  const apply = theme => {
    if (theme === 'sunset' || theme === 'aurora') {
      document.documentElement.dataset.theme = theme;
    } else {
      delete document.documentElement.dataset.theme;
    }
    try { localStorage.setItem('codex-remote-theme', theme); } catch {}
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === theme)));
  };
  const saved = (() => { try { return localStorage.getItem('codex-remote-theme') || 'sky'; } catch { return 'sky'; } })();
  apply(saved);
  buttons.forEach(b => b.addEventListener('click', () => apply(b.dataset.themeChoice)));
}

function showPairOverlay(errMsg = '') {
  $('pair-overlay').hidden = false;
  const errEl = $('pair-error');
  if (errMsg) {
    errEl.textContent = errMsg;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
}

function hidePairOverlay() {
  $('pair-overlay').hidden = true;
  $('pair-error').hidden = true;
}

let statusData = null;
let sessionsList = [];
const expandedProjects = new Set();
let activeSessionId = '';
let activeSessionJobId = '';
let sessionPollTimer = null;
let sessionPollInFlight = false;
let waitingReplyUntil = 0;
let recentActivityUntil = 0;
let lastRawTotalMessages = 0;
let baselineMsgCount = 0;
let lastThreadSignature = '';
let eventSource = null;
const drafts = new Map();
let selection = null;
let lastQuotaDetail = '';

const PREF_KEY = 'codex-remote-composer-v1';
const EFFORT_LABELS = { low: '低', medium: '中', high: '高', xhigh: '极高', max: 'Max', ultra: 'Ultra', persistent: '持续模式' };
const DEFAULT_EFFORT_LIST = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
let codexModelEfforts = new Map();
let codexDefaultModelSlug = '';

function loadComposerPrefs() {
  try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch { return {}; }
}
function saveComposerPrefs() {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({
      model: $('codex-model-select')?.value || '',
      effort: $('codex-effort-select')?.value || '',
      mode: $('codex-mode-select')?.value || 'edit'
    }));
  } catch {}
}

function syncSelectLabels() {
  const pairs = [
    ['codex-model-select', 'codex-model-label'],
    ['codex-effort-select', 'codex-effort-label'],
    ['codex-mode-select', 'codex-mode-label']
  ];
  for (const [selId, lblId] of pairs) {
    const sel = $(selId), lbl = $(lblId);
    if (sel && lbl) lbl.textContent = sel.selectedOptions?.[0]?.textContent || '';
  }
}

function syncEffortOptionsForModel(preferredEffort) {
  const modelSel = $('codex-model-select');
  const effortSel = $('codex-effort-select');
  if (!modelSel || !effortSel) return;
  const slug = modelSel.value || codexDefaultModelSlug;
  const supported = codexModelEfforts.get(slug);
  const list = Array.isArray(supported) && supported.length ? supported : DEFAULT_EFFORT_LIST;
  const prev = preferredEffort !== undefined ? preferredEffort : effortSel.value;
  effortSel.replaceChildren();
  const defOpt = document.createElement('option');
  defOpt.value = '';
  defOpt.textContent = '默认';
  effortSel.append(defOpt);
  for (const key of list) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = EFFORT_LABELS[key] || key;
    effortSel.append(opt);
  }
  effortSel.value = prev && list.includes(prev) ? prev : '';
}

function populateCodexOptions(opts) {
  const modelSel = $('codex-model-select');
  const effortSel = $('codex-effort-select');
  const modeSel = $('codex-mode-select');
  if (!modelSel || !effortSel || !modeSel) return;
  const prefs = loadComposerPrefs();
  const models = Array.isArray(opts?.models) ? opts.models : [];
  codexDefaultModelSlug = String(opts?.defaultModel || '');
  codexModelEfforts = new Map();
  for (const m of models) {
    if (m?.slug && Array.isArray(m.efforts) && m.efforts.length) codexModelEfforts.set(m.slug, m.efforts);
  }
  const matchedDef = models.find(m => m.slug === opts?.defaultModel);
  const defaultSlug = String(opts?.defaultModel || '').trim();
  const defaultLabel = matchedDef?.name || defaultSlug || '默认模型';
  const currentVal = modelSel.value || prefs.model || defaultSlug;
  modelSel.replaceChildren();
  const defOpt = document.createElement('option');
  defOpt.value = defaultSlug;
  defOpt.textContent = defaultLabel;
  modelSel.append(defOpt);
  for (const m of models) {
    if (defaultSlug && m.slug === defaultSlug) continue;
    const opt = document.createElement('option');
    opt.value = m.slug;
    opt.textContent = m.name || m.slug;
    modelSel.append(opt);
  }
  if (currentVal && [...modelSel.options].some(o => o.value === currentVal)) modelSel.value = currentVal;
  if (!effortSel.dataset.init) {
    syncEffortOptionsForModel(prefs.effort || '');
    effortSel.dataset.init = '1';
  } else {
    syncEffortOptionsForModel();
  }
  if (!modeSel.dataset.init) {
    modeSel.value = ['edit', 'readonly', 'auto'].includes(prefs.mode) ? prefs.mode : 'edit';
    modeSel.dataset.init = '1';
  }
  $('codex-mode-pill')?.setAttribute('data-mode', modeSel.value);
  syncSelectLabels();
}

function renderQuota() {
  const el = $('codex-quota-pill');
  const q = statusData?.codexQuota;
  if (!q || (!q.primary && !q.secondary)) {
    el.hidden = true;
    lastQuotaDetail = '';
    return;
  }
  const formatReset = epochSec => {
    if (!epochSec) return '';
    const d = new Date(epochSec * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (d.getDate() === now.getDate() && d.getMonth() === now.getMonth()) return `${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  };
  const parts = [];
  const details = [];
  let minRemain = 100;
  if (q.primary && Number.isFinite(q.primary.usedPercent)) {
    const rem = Math.max(0, Math.round(100 - q.primary.usedPercent));
    minRemain = Math.min(minRemain, rem);
    parts.push(`5h ${rem}%`);
    const r = formatReset(q.primary.resetsAt);
    details.push(`5小时剩 ${rem}%${r ? `（${r} 重置）` : ''}`);
  }
  if (q.secondary && Number.isFinite(q.secondary.usedPercent)) {
    const rem = Math.max(0, Math.round(100 - q.secondary.usedPercent));
    minRemain = Math.min(minRemain, rem);
    parts.push(`周 ${rem}%`);
    const r = formatReset(q.secondary.resetsAt);
    details.push(`7天剩 ${rem}%${r ? `（${r} 重置）` : ''}`);
  }
  el.textContent = parts.join(' · ');
  el.className = `agent-pill codex-quota-pill${minRemain <= 10 ? ' is-failed' : minRemain <= 25 ? ' is-warn' : ''}`;
  lastQuotaDetail = `Codex 额度：${details.join(' ｜ ')}`;
  el.title = lastQuotaDetail;
  el.hidden = false;
}

function renderStatus(data) {
  statusData = data;
  populateCodexOptions(data?.codexOptions);
  renderQuota();
  const hostEl = $('host-state');
  if (data?.online) {
    const label = data.host || '在线';
    hostEl.textContent = data.runningCount ? `${label} · ${data.runningCount} 运行中` : `${label} 在线`;
    hostEl.className = 'agent-pill is-ready';
  } else {
    hostEl.textContent = '离线';
    hostEl.className = 'agent-pill is-failed';
  }
}

async function refreshStatus() {
  try {
    const data = await requestJson('/api/status');
    renderStatus(data);
  } catch {
    renderStatus({ online: false });
  }
}

function stopSessionPolling() {
  if (sessionPollTimer) {
    clearTimeout(sessionPollTimer);
    sessionPollTimer = null;
  }
}

function startSessionPolling(fast = false) {
  stopSessionPolling();
  if (!activeSessionId || document.visibilityState === 'hidden') return;
  const isHot = fast || activeSessionJobId || waitingReplyUntil > Date.now() || recentActivityUntil > Date.now();
  const delay = isHot ? 1000 : 4500;
  sessionPollTimer = setTimeout(async () => {
    sessionPollTimer = null;
    if (!activeSessionId || document.visibilityState === 'hidden') return;
    if (!sessionPollInFlight) {
      sessionPollInFlight = true;
      try { await loadSession(activeSessionId, { silent: true }); } finally { sessionPollInFlight = false; }
    }
    if (activeSessionId) startSessionPolling();
  }, delay);
}

function renderAttachBar() {
  const bar = $('codex-attach-bar');
  const draft = selection?.draft;
  const { images = [], uploading = 0 } = draft || {};
  if (!images.length && !uploading) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  const frag = document.createDocumentFragment();
  for (const item of images) {
    const chip = document.createElement('div');
    chip.className = 'codex-attach-chip';
    const img = document.createElement('img');
    img.src = item.previewUrl;
    img.alt = item.name || '图片';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'codex-attach-remove';
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      draft.images = draft.images.filter(x => x.id !== item.id);
      renderAttachBar();
    });
    chip.append(img, rm);
    frag.append(chip);
  }
  if (uploading > 0) {
    const pending = document.createElement('div');
    pending.className = 'codex-attach-chip is-loading';
    pending.textContent = '上传中…';
    frag.append(pending);
  }
  bar.replaceChildren(frag);
}

function compressImageToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const rawUrl = String(reader.result || '');
      if (file.size <= 1200 * 1024 && /^data:image\/(png|jpeg|webp|gif);base64,/i.test(rawUrl)) {
        resolve(rawUrl);
        return;
      }
      const img = new Image();
      img.onerror = () => resolve(rawUrl);
      img.onload = () => {
        const maxSide = 1600;
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          const ratio = Math.min(maxSide / width, maxSide / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.86));
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

async function handleImageFiles(fileList) {
  const files = [...(fileList || [])].filter(f => f && f.type?.startsWith('image/'));
  const current = selection;
  if (!files.length || !current) return;
  const { draft } = current;
  if (draft.images.length + draft.uploading + files.length > 6) {
    notice('单条消息最多附带 6 张图片。');
    return;
  }
  draft.uploading += files.length;
  renderAttachBar();
  for (const file of files) {
    try {
      const dataUrl = await compressImageToDataUrl(file);
      const uploaded = await requestJson('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: file.name || 'photo.jpg', dataUrl })
      });
      draft.images.push({ id: uploaded.id, fileName: uploaded.fileName, name: uploaded.name, previewUrl: dataUrl });
    } catch (err) {
      notice(err.message || '图片上传失败');
    } finally {
      draft.uploading--;
      if (selection?.draft === draft) renderAttachBar();
    }
  }
}

function resetThread() {
  selection = null;
  activeSessionId = '';
  activeSessionJobId = '';
  waitingReplyUntil = 0;
  recentActivityUntil = 0;
  baselineMsgCount = 0;
  lastRawTotalMessages = 0;
  lastThreadSignature = '';
  stopSessionPolling();
  $('codex-reply-input').value = '';
  $('codex-reply-input').style.height = '';
  $('codex-reply-form').hidden = true;
  $('codex-running-bar').hidden = true;
  renderAttachBar();
}

function scrollMessagesToBottom() {
  const box = $('codex-messages');
  if (!box) return;
  box.scrollTop = box.scrollHeight;
  requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
}

function parseQuestionReplyBlocks(text) {
  const qaList = [];
  const rest = String(text || '').replace(/<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>/gi, (full, inner) => {
    try {
      const parsed = JSON.parse(inner);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      let matched = false;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const question = typeof item.question === 'string' ? item.question.trim() : '';
        const answer = Array.isArray(item.answer)
          ? item.answer.map(v => String(v ?? '').trim()).filter(Boolean).join('、')
          : typeof item.answer === 'string' ? item.answer.trim() : '';
        if (question || answer) { qaList.push({ question, answer }); matched = true; }
      }
      return matched ? '' : full;
    } catch { return full; }
  }).trim();
  return { qaList, rest };
}

function renderUserMessage(bodyEl, rawText) {
  const text = String(rawText || '');
  const imgNames = [];
  const withoutImgs = text.replace(/\n*\[(?:附带图片|Attached images)[^\]]*?\n([\s\S]*?)\n\]/g, (_, listBlock) => {
    for (const m of listBlock.matchAll(/([a-f0-9-]{36}\.(?:png|jpg|jpeg|webp|gif))/gi)) imgNames.push(m[1]);
    return '';
  }).trim();
  const { qaList, rest: cleaned } = parseQuestionReplyBlocks(withoutImgs);

  if (imgNames.length) {
    const thumbs = document.createElement('div');
    thumbs.className = 'codex-msg-thumbs';
    for (const fileName of imgNames) {
      const url = `/api/uploads/${encodeURIComponent(fileName)}`;
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener';
      const im = document.createElement('img');
      im.src = url;
      im.alt = '图片';
      im.loading = 'lazy';
      link.append(im);
      thumbs.append(link);
    }
    bodyEl.append(thumbs);
  }
  if (qaList.length) {
    const wrap = document.createElement('div');
    wrap.className = 'codex-qa-list';
    for (const qa of qaList) {
      const card = document.createElement('div');
      card.className = 'codex-qa-card';
      if (qa.question) { const q = document.createElement('div'); q.className = 'codex-qa-q'; q.textContent = qa.question; card.append(q); }
      if (qa.answer) { const a = document.createElement('div'); a.className = 'codex-qa-a'; a.textContent = `✓ ${qa.answer}`; card.append(a); }
      wrap.append(card);
    }
    bodyEl.append(wrap);
  }
  if (cleaned) {
    const p = document.createElement('div');
    p.textContent = cleaned;
    bodyEl.append(p);
  }
}

function renderThread(data, { forceBottom = false } = {}) {
  const session = data?.session;
  if (!session) return;
  const activeJob = data.activeJob;
  const lastMsg = session.messages?.at(-1);
  const waitingNow = waitingReplyUntil > Date.now();
  const sig = `${session.id}|${session.totalMessages}|${lastMsg?.role || ''}|${lastMsg?.text?.length || 0}|${activeJob?.status || ''}|${waitingNow}|${data.latestJob?.status || ''}`;
  if (sig === lastThreadSignature) {
    if (forceBottom) scrollMessagesToBottom();
    return;
  }
  lastThreadSignature = sig;

  $('codex-active-title').textContent = session.title || 'Codex 会话';
  $('codex-active-meta').textContent = `${shortDir(session.cwd)} · 共 ${session.totalMessages || session.messages.length} 条消息`;

  const container = $('codex-messages');
  const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 90;
  const frag = document.createDocumentFragment();

  if (!session.messages?.length) {
    const empty = document.createElement('p');
    empty.className = 'agents-empty';
    empty.textContent = '这个会话还没有可展示的对话消息。';
    frag.append(empty);
  } else {
    const mergedMessages = [];
    for (const msg of session.messages) {
      const prev = mergedMessages.at(-1);
      if (msg.role === 'assistant' && prev?.role === 'assistant') {
        prev.text = `${prev.text}\n\n${msg.text}`;
        if (msg.timestamp) prev.timestamp = msg.timestamp;
        if (Number.isInteger(msg.lineIndex)) prev.lineIndex = msg.lineIndex;
      } else {
        mergedMessages.push({ ...msg });
      }
    }
    for (const msg of mergedMessages) {
      const bubble = document.createElement('article');
      bubble.className = `codex-msg is-${msg.role}`;
      const head = document.createElement('div');
      head.className = 'codex-msg-head';
      head.textContent = `${msg.role === 'user' ? '我' : 'Codex'}${msg.timestamp ? ' · ' + formatTime(msg.timestamp) : ''}`;
      const body = document.createElement('div');
      body.className = 'codex-msg-body';
      if (msg.role === 'assistant') body.innerHTML = renderMarkdown(msg.text);
      else renderUserMessage(body, msg.text);
      bubble.append(head, body);

      if (Number.isInteger(msg.lineIndex)) {
        const wrap = document.createElement('div');
        wrap.className = `codex-msg-wrap is-${msg.role}`;
        const actions = document.createElement('div');
        actions.className = 'codex-msg-actions';
        const forkBtn = document.createElement('button');
        forkBtn.type = 'button';
        forkBtn.className = 'codex-msg-fork';
        forkBtn.title = '保留此条及之前的消息并分叉新会话';
        forkBtn.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.5" cy="3.5" r="1.6"/><circle cx="11.5" cy="3.5" r="1.6"/><circle cx="8" cy="12.5" r="1.6"/><path d="M4.5 5.1v1.4c0 1.4 1.1 2.2 3.5 2.5m3.5-3.9v1.4c0 1.4-1.1 2.2-3.5 2.5m0 0v1.9"/></svg><span>分叉</span>';
        forkBtn.addEventListener('click', () => {
          const preview = String(msg.text || '').replace(/\s+/g, ' ').slice(0, 28);
          openNewSessionModal(session.project || 'Codex', session.cwd || '', {
            id: session.id,
            title: session.title || 'Codex 会话',
            upToLine: msg.lineIndex,
            preview
          });
        });
        actions.append(forkBtn);
        wrap.append(bubble, actions);
        frag.append(wrap);
      } else {
        frag.append(bubble);
      }
    }
  }
  container.replaceChildren(frag);

  $('codex-reply-form').hidden = false;
  const modeSel = $('codex-mode-select');
  const modePill = $('codex-mode-pill');
  if (modeSel && modePill) {
    modeSel.disabled = true;
    modePill.classList.add('is-locked');
    modePill.title = 'Codex 续聊沿用原会话权限，新建或分叉对话时可修改';
  }

  const prevRaw = lastRawTotalMessages;
  const curRaw = session.totalMessages || session.messages.length;
  if (curRaw > prevRaw && prevRaw > 0) recentActivityUntil = Date.now() + 30000;
  lastRawTotalMessages = curRaw;

  const jobRunning = Boolean(activeJob && activeJob.status === 'running');
  const gotNewAssistant = !jobRunning && waitingNow && (curRaw > baselineMsgCount) && lastMsg?.role === 'assistant';
  if (gotNewAssistant) {
    waitingReplyUntil = 0;
    recentActivityUntil = Math.max(recentActivityUntil, Date.now() + 25000);
    void refreshStatus();
  }

  const runningBar = $('codex-running-bar');
  const sendBtn = $('codex-reply-send');
  if (jobRunning || waitingReplyUntil > Date.now()) {
    activeSessionJobId = activeJob?.id || '';
    runningBar.hidden = false;
    $('codex-running-text').textContent = '已送达本机 Codex，正在生成回复（实时同步中）…';
    $('codex-stop-reply').hidden = !activeSessionJobId;
    sendBtn.disabled = Boolean(selection?.draft.sending);
    startSessionPolling(true);
  } else {
    activeSessionJobId = '';
    waitingReplyUntil = 0;
    runningBar.hidden = true;
    sendBtn.disabled = Boolean(selection?.draft.sending);
    if (activeSessionId) startSessionPolling(false);
    if (data.latestJob?.status === 'failed' && (data.latestJob?.error || data.latestJob?.output)) {
      const err = document.createElement('p');
      err.className = 'agents-output-error';
      err.textContent = `最近一次发送失败：${(data.latestJob.error || data.latestJob.output).trim().slice(0, 300)}`;
      container.append(err);
    }
  }

  if (forceBottom || nearBottom) scrollMessagesToBottom();
}

async function loadSession(id, { silent = false, forceBottom = false } = {}) {
  const current = selection;
  if (current?.id !== id) return;
  const request = ++current.sequence;
  try {
    const params = new URLSearchParams();
    if (current.revision && current.jobRevision && !forceBottom && !(waitingReplyUntil && waitingReplyUntil <= Date.now())) {
      params.set('revision', current.revision);
      params.set('jobRevision', current.jobRevision);
    }
    const query = params.size ? `?${params}` : '';
    const data = await requestJson(`/api/sessions/${id}${query}`);
    if (selection !== current || request < current.applied) return;
    current.applied = request;
    if (!data) return;
    current.revision = data.session?.revision;
    current.jobRevision = data.jobRevision;
    renderThread(data, { forceBottom });
  } catch (err) {
    if (!silent && selection === current) notice(err.message);
  }
}

async function openSession(id) {
  if (activeSessionId !== id) {
    resetThread();
    activeSessionId = id;
    if (!drafts.has(id)) drafts.set(id, { text: '', images: [], uploading: 0, sending: false });
    selection = { id, draft: drafts.get(id), sequence: 0, applied: 0 };
    $('codex-reply-input').value = selection.draft.text;
    renderAttachBar();
  }
  $('app-shell').classList.add('is-chat-open');
  document.body.classList.add('mobile-chat-open');
  renderSessionsList();
  if (!lastThreadSignature) $('codex-messages').innerHTML = '<p class="agents-empty">正在读取会话记录…</p>';
  await loadSession(id, { forceBottom: true });
}

function renderSessionsList() {
  const list = $('codex-sessions-list');
  list.innerHTML = '';
  if (!sessionsList.length) {
    list.innerHTML = '<li class="agents-empty">暂未读取到 Codex 会话，可点击右上角「＋」新建。</li>';
    return;
  }

  const groups = new Map();
  const projectOrder = new Map();
  const projectlessItems = [];
  for (const item of sessionsList) {
    const isProjectless = Boolean(item.projectless) || !item.project || item.project === '无项目';
    if (isProjectless) { projectlessItems.push(item); continue; }
    const key = item.project;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
    if (Number.isFinite(item.projectOrder)) {
      const prev = projectOrder.has(key) ? projectOrder.get(key) : 9999;
      if (item.projectOrder < prev) projectOrder.set(key, item.projectOrder);
    }
  }

  const sortedProjects = [...groups.keys()].sort((a, b) => {
    const oa = projectOrder.has(a) ? projectOrder.get(a) : 9999;
    const ob = projectOrder.has(b) ? projectOrder.get(b) : 9999;
    return oa !== ob ? oa - ob : a.localeCompare(b, 'zh-CN');
  });

  const buildSessionBtn = item => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `codex-session-btn${item.id === activeSessionId ? ' is-selected' : ''}`;
    btn.addEventListener('click', () => void openSession(item.id));
    const title = document.createElement('strong');
    title.textContent = item.pinned ? `★ ${item.title || '未命名会话'}` : (item.title || '未命名会话');
    const meta = document.createElement('div');
    meta.className = 'codex-session-meta';
    const time = document.createElement('time');
    time.textContent = formatTime(item.updatedAt);
    meta.append(time);
    btn.append(title, meta);
    return btn;
  };

  const frag = document.createDocumentFragment();
  if (sortedProjects.length && projectlessItems.length) {
    const sec = document.createElement('li');
    sec.className = 'codex-section-label';
    sec.textContent = '项目';
    frag.append(sec);
  }

  for (const project of sortedProjects) {
    const items = groups.get(project);
    const li = document.createElement('li');
    const details = document.createElement('details');
    details.className = 'codex-project-group';
    details.open = expandedProjects.has(project) || sortedProjects.length <= 2;
    details.addEventListener('toggle', () => {
      if (details.open) expandedProjects.add(project);
      else expandedProjects.delete(project);
    });
    const summary = document.createElement('summary');
    summary.className = 'codex-project-title';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'codex-project-name';
    titleSpan.textContent = project;
    const right = document.createElement('span');
    right.className = 'codex-project-right';
    const count = document.createElement('small');
    count.textContent = String(items.length);
    right.append(count);
    const projectCwd = items.find(i => i.cwd)?.cwd || '';
    if (projectCwd) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'codex-project-add';
      addBtn.title = `在「${project}」新建对话`;
      addBtn.textContent = '＋';
      addBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        openNewSessionModal(project, projectCwd);
      });
      right.append(addBtn);
    }
    summary.append(titleSpan, right);
    details.append(summary);
    const inner = document.createElement('div');
    inner.className = 'codex-project-items';
    for (const item of items) inner.append(buildSessionBtn(item));
    details.append(inner);
    li.append(details);
    frag.append(li);
  }

  if (projectlessItems.length) {
    projectlessItems.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
    const li = document.createElement('li');
    li.className = sortedProjects.length ? 'codex-projectless-section' : '';
    const details = document.createElement('details');
    details.className = 'codex-project-group';
    details.open = expandedProjects.has('__projectless__') || !sortedProjects.length;
    details.addEventListener('toggle', () => {
      if (details.open) expandedProjects.add('__projectless__');
      else expandedProjects.delete('__projectless__');
    });
    const summary = document.createElement('summary');
    summary.className = 'codex-project-title';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'codex-project-name';
    titleSpan.textContent = '无项目';
    const right = document.createElement('span');
    right.className = 'codex-project-right';
    const count = document.createElement('small');
    count.textContent = String(projectlessItems.length);
    right.append(count);
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'codex-project-add';
    addBtn.title = '新建无项目对话';
    addBtn.textContent = '＋';
    addBtn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      openNewSessionModal('无项目', '', null, true);
    });
    right.append(addBtn);
    summary.append(titleSpan, right);
    details.append(summary);
    const inner = document.createElement('div');
    inner.className = 'codex-project-items';
    for (const item of projectlessItems) inner.append(buildSessionBtn(item));
    details.append(inner);
    li.append(details);
    frag.append(li);
  }
  list.append(frag);
}

async function refreshSessions() {
  try {
    const data = await requestJson('/api/sessions');
    sessionsList = data.sessions || [];
    renderSessionsList();
  } catch (err) {
    $('codex-sessions-list').innerHTML = `<li class="agents-empty">${err.message}</li>`;
  }
}

let newSessionDraft = null;
function openNewSessionModal(project, cwd, forkFrom = null, projectless = false) {
  const isFork = Boolean(forkFrom?.id);
  const isProjectless = Boolean(projectless && !isFork);
  newSessionDraft = {
    prompt: '',
    job: null,
    pending: false,
    forkId: forkFrom?.id || '',
    upToLine: Number.isInteger(forkFrom?.upToLine) ? forkFrom.upToLine : null,
    projectless: isProjectless
  };
  $('new-session-submit').disabled = false;
  $('new-session-submit').textContent = isFork ? '分叉并开始' : '开始对话';
  $('new-session-prompt').readOnly = false;
  $('new-session-status').hidden = true;
  $('new-session-title').textContent = isFork
    ? `从此处分叉 · ${forkFrom.title || project}`
    : isProjectless ? '新建无项目对话' : `新建对话 · ${project}`;
  $('new-session-project-badge').textContent = isFork
    ? `保留至「${forkFrom.preview || '此条消息'}」（含之前历史，丢弃后续消息）`
    : isProjectless ? '无项目快速对话（独立临时目录）' : `📁 ${cwd}`;
  $('new-session-cwd').value = cwd || '';
  $('new-session-prompt').value = '';
  $('new-session-dialog').showModal();
  $('new-session-prompt').focus();
}

function connectSse() {
  if (eventSource) { eventSource.close(); eventSource = null; }
  const es = new EventSource('/api/events');
  eventSource = es;
  const onJobDone = label => evt => {
    let payload = null;
    try { payload = JSON.parse(evt.data); } catch {}
    const job = payload?.job;
    void refreshStatus();
    void refreshSessions();
    if (job?.sessionId && job.sessionId === activeSessionId) {
      lastThreadSignature = '';
      void loadSession(activeSessionId, { silent: true, forceBottom: true });
    }
    playChime();
    notice(label);
  };
  es.addEventListener('job.completed', onJobDone('Codex 已完成回复'));
  es.addEventListener('job.failed', onJobDone('Codex 任务执行失败'));
  es.addEventListener('job.started', () => void refreshStatus());
}

function bindPopovers() {
  let activePopover = null;
  let activeTrigger = null;
  const close = () => {
    if (activePopover) { activePopover.remove(); activePopover = null; }
    if (activeTrigger) { activeTrigger.classList.remove('is-open'); activeTrigger = null; }
  };
  const open = (sel, wrap) => {
    if (!sel || !wrap || sel.disabled || wrap.closest('.codex-pill-select.is-locked')) return;
    if (activeTrigger === wrap) { close(); return; }
    close();
    const menu = document.createElement('div');
    menu.className = 'codex-popover';
    for (const opt of [...sel.options]) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `codex-popover-item${opt.value === sel.value ? ' is-active' : ''}`;
      item.innerHTML = `<span></span><svg class="codex-popover-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6.5"/></svg>`;
      item.querySelector('span').textContent = opt.textContent || '';
      item.addEventListener('click', () => {
        const changed = sel.value !== opt.value;
        sel.value = opt.value;
        close();
        if (changed) sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      menu.append(item);
    }
    document.body.append(menu);
    const rect = wrap.getBoundingClientRect();
    const mRect = menu.getBoundingClientRect();
    menu.style.left = `${Math.round(Math.max(10, Math.min(rect.left, window.innerWidth - mRect.width - 10)))}px`;
    menu.style.bottom = `${Math.round(Math.max(10, window.innerHeight - rect.top + 8))}px`;
    wrap.classList.add('is-open');
    activePopover = menu;
    activeTrigger = wrap;
  };
  for (const selId of ['codex-model-select', 'codex-effort-select', 'codex-mode-select']) {
    const sel = $(selId);
    const wrap = sel?.closest('.codex-select-wrap');
    if (!sel || !wrap) continue;
    wrap.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); open(sel, wrap); });
    sel.addEventListener('change', () => {
      if (selId === 'codex-model-select') syncEffortOptionsForModel();
      saveComposerPrefs();
      syncSelectLabels();
      if (selId === 'codex-mode-select') $('codex-mode-pill')?.setAttribute('data-mode', sel.value);
    });
  }
  document.addEventListener('pointerdown', e => {
    if (activePopover && !activePopover.contains(e.target) && !activeTrigger?.contains(e.target)) close();
  });
  window.addEventListener('resize', close);
}

async function bootApp() {
  hidePairOverlay();
  connectSse();
  await Promise.all([refreshStatus(), refreshSessions()]);
  const hashMatch = /^#session=([a-f0-9-]{36})$/i.exec(location.hash);
  if (hashMatch) {
    history.replaceState(null, '', location.pathname);
    void openSession(hashMatch[1].toLowerCase());
  }
}

async function initAuthAndBoot() {
  // Check URL hash #pair=<token> from QR code scan
  const pairMatch = /^#pair=([^&]+)$/.exec(location.hash);
  if (pairMatch) {
    const token = decodeURIComponent(pairMatch[1]);
    history.replaceState(null, '', location.pathname);
    try {
      await requestJson('/api/auth/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });
      notice('扫码配对成功！');
      await bootApp();
      return;
    } catch (err) {
      showPairOverlay(err.message);
      return;
    }
  }

  try {
    const me = await fetch('/api/auth/me', { cache: 'no-store' }).then(r => r.json());
    if (me?.authenticated) {
      await bootApp();
      return;
    }
  } catch {}
  showPairOverlay();
}

function bindEvents() {
  $('pair-form').addEventListener('submit', async e => {
    e.preventDefault();
    const token = $('pair-token-input').value.trim();
    if (!token) return;
    $('pair-submit').disabled = true;
    try {
      await requestJson('/api/auth/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });
      $('pair-token-input').value = '';
      notice('配对成功！');
      await bootApp();
    } catch (err) {
      showPairOverlay(err.message);
    } finally {
      $('pair-submit').disabled = false;
    }
  });

  $('btn-notify').addEventListener('click', () => void enableWebPush(requestJson, notice));
  $('btn-refresh').addEventListener('click', async () => {
    lastThreadSignature = '';
    const tasks = [refreshStatus(), refreshSessions()];
    if (activeSessionId) tasks.push(loadSession(activeSessionId, { forceBottom: true }));
    await Promise.all(tasks);
    notice('已刷新。');
  });
  $('codex-quota-pill').addEventListener('click', () => { if (lastQuotaDetail) notice(lastQuotaDetail); });
  $('btn-quick-new').addEventListener('click', () => openNewSessionModal('无项目', '', null, true));

  $('btn-settings').addEventListener('click', async () => {
    try {
      const { config } = await requestJson('/api/config');
      $('cfg-workspaces').value = (config.workspaces || []).join('\n');
      $('cfg-codex-bin').value = config.codexBin || '';
      $('cfg-webhook-url').value = config.webhookUrl || '';
      $('settings-dialog').showModal();
    } catch (err) { notice(err.message); }
  });
  document.querySelectorAll('[data-close-settings]').forEach(b => b.addEventListener('click', () => $('settings-dialog').close()));
  $('settings-form').addEventListener('submit', async e => {
    e.preventDefault();
    const workspaces = $('cfg-workspaces').value.split('\n').map(s => s.trim()).filter(Boolean);
    try {
      const data = await requestJson('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaces,
          codexBin: $('cfg-codex-bin').value.trim(),
          webhookUrl: $('cfg-webhook-url').value.trim()
        })
      });
      if (data.status) renderStatus(data.status);
      $('settings-dialog').close();
      notice('设置已保存。');
    } catch (err) { notice(err.message); }
  });
  $('btn-test-push').addEventListener('click', async () => {
    try {
      const r = await requestJson('/api/push/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      notice(`测试通知已发送（Web Push: ${r.webPush?.sent || 0}，Webhook: ${r.webhookSent ? '已发送' : '未配置'}）`);
    } catch (err) { notice(err.message); }
  });
  $('btn-logout').addEventListener('click', async () => {
    try { await requestJson('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch {}
    $('settings-dialog').close();
    if (eventSource) { eventSource.close(); eventSource = null; }
    resetThread();
    showPairOverlay();
  });

  document.querySelectorAll('[data-close-new-session]').forEach(b => b.addEventListener('click', () => $('new-session-dialog').close()));
  $('new-session-form').addEventListener('submit', async e => {
    e.preventDefault();
    const draft = newSessionDraft;
    const input = $('new-session-prompt');
    const prompt = input.value.trim();
    const submit = $('new-session-submit');
    if (!prompt || !draft || submit.disabled) return;
    const status = $('new-session-status');
    const dlg = $('new-session-dialog');
    const stillOpen = () => dlg.open && newSessionDraft === draft;
    draft.pending = true;
    submit.disabled = true;
    input.readOnly = true;
    status.hidden = false;
    status.textContent = '正在启动 Codex 会话…';
    try {
      if (!draft.job) {
        const isFork = Boolean(draft.forkId);
        const endpoint = isFork ? `/api/sessions/${encodeURIComponent(draft.forkId)}/fork` : '/api/jobs';
        const payload = isFork
          ? {
              prompt,
              mode: $('new-session-mode').value || 'edit',
              model: $('codex-model-select').value || '',
              effort: $('codex-effort-select').value || '',
              ...(Number.isInteger(draft.upToLine) ? { upToLine: draft.upToLine } : {})
            }
          : {
              cwd: $('new-session-cwd').value,
              projectless: Boolean(draft.projectless),
              prompt,
              trackSession: true,
              mode: $('new-session-mode').value || 'edit',
              model: $('codex-model-select').value || '',
              effort: $('codex-effort-select').value || ''
            };
        const data = await requestJson(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (!data.job?.id) throw new Error('未能获取任务编号。');
        draft.job = data.job.id;
      }
      const deadline = Date.now() + 60000;
      while (stillOpen() && Date.now() < deadline) {
        const { job } = await requestJson(`/api/jobs/${draft.job}`);
        if (!stillOpen()) return;
        if (['failed', 'cancelled', 'interrupted'].includes(job.status)) {
          draft.job = null;
          throw new Error(job.error || (job.output || '').trim().slice(-250) || '未能创建会话。');
        }
        if (job.sessionId) {
          const detail = await requestJson(`/api/sessions/${job.sessionId}`).catch(() => null);
          if (!stillOpen()) return;
          if (detail?.session) {
            draft.job = null;
            dlg.close();
            await refreshSessions();
            await openSession(job.sessionId);
            return;
          }
        } else if (job.status === 'completed') {
          status.textContent = '任务已完成，请刷新会话列表查看。';
          draft.job = null;
          return;
        }
        await new Promise(r => setTimeout(r, 1200));
      }
      if (stillOpen()) status.textContent = '仍在处理中，可关闭弹窗后在列表中刷新查看。';
    } catch (err) {
      if (stillOpen()) status.textContent = err.message;
    } finally {
      draft.pending = false;
      submit.disabled = false;
      input.readOnly = Boolean(draft.job);
    }
  });

  $('codex-back-list').addEventListener('click', () => {
    $('app-shell').classList.remove('is-chat-open');
    document.body.classList.remove('mobile-chat-open');
    stopSessionPolling();
  });

  $('codex-attach-btn').addEventListener('click', () => $('codex-image-input').click());
  $('codex-image-input').addEventListener('change', e => {
    void handleImageFiles(e.target.files);
    e.target.value = '';
  });

  const replyForm = $('codex-reply-form');
  replyForm.addEventListener('dragover', e => {
    if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); replyForm.classList.add('is-dragover'); }
  });
  replyForm.addEventListener('dragleave', () => replyForm.classList.remove('is-dragover'));
  replyForm.addEventListener('drop', e => {
    replyForm.classList.remove('is-dragover');
    if (e.dataTransfer?.files?.length) { e.preventDefault(); void handleImageFiles(e.dataTransfer.files); }
  });

  const replyInput = $('codex-reply-input');
  attachVoiceButton(replyInput, { button: $('codex-voice-btn'), onNotice: notice });
  replyInput.addEventListener('paste', e => {
    const imgs = [...(e.clipboardData?.items || [])].filter(it => it.type?.startsWith('image/')).map(it => it.getAsFile()).filter(Boolean);
    if (imgs.length) { e.preventDefault(); void handleImageFiles(imgs); }
  });
  replyInput.addEventListener('input', () => {
    if (selection) selection.draft.text = replyInput.value;
    replyInput.style.height = 'auto';
    replyInput.style.height = Math.min(replyInput.scrollHeight, 130) + 'px';
  });
  replyInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      replyForm.requestSubmit();
    }
  });

  replyForm.addEventListener('submit', async e => {
    e.preventDefault();
    const current = selection;
    if (!current || replyForm.hidden) return;
    const { draft, id } = current;
    if (draft.sending) return;
    if (draft.uploading > 0) { notice('图片还在上传中，请稍候。'); return; }
    const submittedText = replyInput.value;
    const prompt = submittedText.trim();
    const imagesToSend = [...draft.images];
    if (!prompt && !imagesToSend.length) return;
    draft.text = submittedText;
    draft.sending = true;
    $('codex-reply-send').disabled = true;
    try {
      const data = await requestJson(`/api/sessions/${id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          model: $('codex-model-select').value || '',
          effort: $('codex-effort-select').value || '',
          mode: $('codex-mode-select').value || 'edit',
          images: imagesToSend.map(i => i.fileName)
        })
      });
      if (draft.text === submittedText) draft.text = '';
      draft.images = draft.images.filter(i => !imagesToSend.includes(i));
      if (selection?.draft !== draft) return;
      replyInput.value = draft.text;
      if (!draft.text) replyInput.style.height = '';
      renderAttachBar();
      activeSessionJobId = data.job?.id || '';
      baselineMsgCount = lastRawTotalMessages + 1;
      waitingReplyUntil = Date.now() + 180000;
      recentActivityUntil = Date.now() + 60000;
      const bubble = document.createElement('article');
      bubble.className = 'codex-msg is-user';
      bubble.innerHTML = '<div class="codex-msg-head">我 · 刚刚</div><div class="codex-msg-body"></div>';
      const bodyEl = bubble.querySelector('.codex-msg-body');
      if (imagesToSend.length) {
        const thumbs = document.createElement('div');
        thumbs.className = 'codex-msg-thumbs';
        for (const item of imagesToSend) {
          const im = document.createElement('img');
          im.src = item.previewUrl;
          im.alt = item.name || '图片';
          thumbs.append(im);
        }
        bodyEl.append(thumbs);
      }
      if (prompt) { const p = document.createElement('div'); p.textContent = prompt; bodyEl.append(p); }
      $('codex-messages').append(bubble);
      scrollMessagesToBottom();
      $('codex-running-bar').hidden = false;
      $('codex-running-text').textContent = '已送达本机 Codex，正在生成回复…';
      $('codex-stop-reply').hidden = !activeSessionJobId;
      startSessionPolling(true);
    } catch (err) {
      notice(err.message);
    } finally {
      draft.sending = false;
      if (selection?.draft === draft) $('codex-reply-send').disabled = replyForm.hidden;
    }
  });

  $('codex-stop-reply').addEventListener('click', async () => {
    const current = selection;
    if (!current || !activeSessionJobId) return;
    try {
      await requestJson(`/api/jobs/${activeSessionJobId}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      if (selection === current) {
        await loadSession(current.id);
        startSessionPolling();
      }
      notice('已停止本次回复。');
    } catch (err) { notice(err.message); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && activeSessionId) {
      void loadSession(activeSessionId, { silent: true });
      startSessionPolling(true);
    } else if (document.visibilityState === 'hidden') {
      stopSessionPolling();
    }
  });

  navigator.serviceWorker?.addEventListener('message', e => {
    if (e.data?.type === 'open-url' && typeof e.data.url === 'string') {
      const m = /#session=([a-f0-9-]{36})/i.exec(e.data.url);
      if (m) void openSession(m[1].toLowerCase());
    }
  });
}

bindMobileViewport();
initThemes();
bindPopovers();
bindEvents();
void registerServiceWorker();
void initAuthAndBoot();
