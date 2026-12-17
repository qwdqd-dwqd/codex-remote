function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function playChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.12);
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.26);
    setTimeout(() => void ctx.close().catch(() => {}), 400);
  } catch {}
}

export async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    return await navigator.serviceWorker.register('/sw.js');
  } catch {
    return null;
  }
}

export async function enableWebPush(requestJson, notice) {
  if (!('Notification' in window)) {
    notice('当前浏览器不支持系统通知，可在设置中配置 Bark/Webhook 推送。');
    return false;
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    notice('未授予通知权限，请在浏览器设置中允许通知。');
    return false;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    notice('已开启前台通知（当前环境不支持后台 Web Push，iOS 请先「添加到主屏幕」）。');
    return true;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await requestJson('/api/push/public-key');
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
    }
    await requestJson('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON() })
    });
    notice('已开启任务完成推送通知！');
    return true;
  } catch (err) {
    notice(err?.message || '推送订阅失败（请确认已使用 HTTPS 或主屏幕 PWA 打开）。');
    return false;
  }
}
