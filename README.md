# theOne‑Dashboard

An always‑on, single‑screen instrument cluster for an AI‑agent workflow — built to live full‑screen on an iPad Sidecar display. Real data, no fakes.

![themes](https://img.shields.io/badge/skins-4-blueviolet) ![local](https://img.shields.io/badge/STT-on--device-success)

## What it shows
- **Claude & Codex quota** — live 5h + weekly rate limits (270° gauges), reset countdowns, recommendation.
- **Active agent threads** — recent Claude/Codex sessions with live context‑window occupancy. Tap one to open…
- **The Cutaway** — a full‑screen, live view of a single agent: a to‑scale **token spine** (context composition by tool family), a streaming **cognition timeline** (prompts → sealed reasoning → decisions → tool calls → sub‑agents → workflows), and a **manifest** (composition / growth EKG / per‑session 5h‑meter share / agents & workflows).
- **NOVA** — a NEV‑style companion robot in the masthead. Tap it (or hold the Globe/Fn key) to talk; it drives **Claude Code / Codex** headless to read your calendar/todos/files and make changes, streaming its reasoning and actions into a floating window.

## Voice is fully on‑device
Speech‑to‑text runs locally via **whisper.cpp** (`whisper-server`, model resident, Metal‑accelerated) — no cloud, works offline, bilingual. The browser records with `MediaRecorder`; the server bridges audio → whisper → text → NOVA. Replies are spoken back with the OS voice.

## Four skins
`Bold` (editorial dark) · `Print` (warm paper) · `Term` (CRT phosphor) · **`Dufa`** (default — a material Mercedes‑inspired cabin: lacquered yacht‑blue, macchiato cream, walnut, purple ambient light, a guilloché watch).

## Run it
```bash
node server.mjs          # serves the dashboard + APIs on :8765 (binds 0.0.0.0 for the iPad)
```
Always‑on via a user **LaunchAgent** (`com.hlf.theone-dashboard`). Quota data comes from the `claude-dashboard` plugin (`check-usage --json`, Keychain auth). On‑device STT needs `brew install whisper-cpp` + a ggml model and the `com.hlf.whisper` LaunchAgent (`:8771`).

## ⚠️ Security
NOVA runs Claude with `--dangerously-skip-permissions` over your whole home directory, and the server binds `0.0.0.0`. Only run this on a **trusted personal network**. Lock the `/api/robot/*` routes to localhost, or set `ROBOT_ROOT` to a sandbox, if that assumption changes.

---
*Personal project. No warranty.*
