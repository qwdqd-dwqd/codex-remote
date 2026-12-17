# Codex Remote

Lightweight cross-platform CLI daemon and mobile-first **Liquid Glass PWA** for remotely controlling local [OpenAI Codex](https://github.com/openai/codex) sessions on macOS and Windows.

## Features

- **Cross-Platform CLI Daemon (macOS & Windows)**: Auto-discovers local `codex` CLI and `~/.codex` sessions with a single Node.js (>=22.15) codebase.
- **QR Code Pairing**: Generates a random pairing token on startup and prints a scannable terminal QR code — open directly in your phone browser with zero manual password setup.
- **Project & Projectless Grouping**: Reads `state_*.sqlite` and `.codex-global-state.sqlite` to mirror Codex desktop's project folders, pinned threads, and projectless quick chats.
- **`.jsonl` & `.jsonl.zst` Support**: Transparently decompresses zstd-archived Codex rollout logs using built-in Node.js `zlib`.
- **Model, Reasoning Effort & Bubble Fork**: Switch models and reasoning efforts (including `persistent`), automatically fall back to `codex queue` when desktop Codex holds a write lock, and fork a new session from any specific message bubble.
- **Mobile-First PWA**: Liquid Glass UI with `sky` / `sunset` / `aurora` themes, Markdown + LaTeX math rendering, photo library / camera image upload, and mobile virtual-keyboard viewport adaptation.
- **Task Completion Notifications**: Real-time SSE updates, Web Push (VAPID) background notifications, plus optional Bark / ntfy Webhook fallback.
- **Optional Voice-to-Text**: Real-time WebSocket streaming (16kHz PCM) and file fallback powered by Deepgram `nova-3` when `DEEPGRAM_API_KEY` is configured.

## Quick Start

```bash
npm install
npm start
```

Check your local environment (Node.js, `node:sqlite`, `zstd`, `codex` CLI):

```bash
npm run doctor
```

Rotate your pairing token (invalidates existing mobile sessions):

```bash
node bin/codex-remote.mjs pair --rotate
```

## HTTPS & Mobile Push Notifications

- **LAN / Tailscale**: Scan the terminal QR code to open directly in Safari or Chrome on your phone.
- **Remote HTTPS (Required for iOS Safari Web Push & remote microphone)**:
  - **Cloudflare Quick Tunnel (zero domain needed)**:
    ```bash
    cloudflared tunnel --url http://127.0.0.1:4180
    ```
    Then start `codex-remote` with `--public-url https://<your-trycloudflare-url>` to print an HTTPS QR code.
  - **Tailscale Serve**:
    ```bash
    tailscale serve --bg 4180
    ```
- **iOS Push Tip**: Open the HTTPS URL in Safari → Share → **Add to Home Screen** → open from the home screen icon and tap **🔔 通知**.
- **Webhook Fallback (Bark / ntfy)**: Configure `NOTIFY_WEBHOOK_URL` in `.env` or in the web Settings dialog (e.g. `https://api.day.app/<YOUR_KEY>/{title}/{body}`).

## Environment Variables

Copy `.env.example` to `.env` and fill in optional values as needed. No personal credentials or API keys are required for basic Codex remote control.

## Testing

```bash
npm test
```

## License

MIT
