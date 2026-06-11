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
Always‑on via a user **LaunchAgent** (`com.hlf.theone-dashboard`).

## Setup on a fresh machine
> **Easiest: `node setup.mjs`** — a TUI that doctors every dependency and can install/load them (whisper.cpp + model, both LaunchAgents, the Karabiner push‑to‑talk rule) and tells you exactly what's missing.

> This is a **thin client over machine‑local data** — a bare clone shows nothing until the sources below exist. Nothing is "missing from the repo": quota auth is a Keychain secret and session logs are personal, so neither can (or should) live in git. The only real external dependency is one plugin.

**1. Quota (Claude + Codex 5h/weekly).** Provided by the separate **[claude‑dashboard](https://github.com/uppinote20/claude-dashboard)** plugin, which reads *your* login from the macOS Keychain:
```text
# in Claude Code:
/plugin marketplace add uppinote20/claude-dashboard
/plugin install claude-dashboard
```
…then be logged into Claude Code (`claude`) and Codex (`codex`). Without the plugin, quota shows `—` (server returns `{"error":"no-credentials"}`). Quota is per‑account — each person sees their own.

**2. Sessions / active threads.** Read live from `~/.claude/projects/**/*.jsonl` (Claude Code) and `~/.codex/sessions/**/rollout-*.jsonl` (Codex). They appear only after you actually *use* those CLIs, and the panel shows **recently‑active** sessions (last 30 min, top 6) — an active‑threads monitor, not a full history browser (`ACTIVE_WINDOW` / `cap` in `server.mjs`).

**3. NOVA (optional).** Needs `claude` at `~/.local/bin/claude` + `codex` on `PATH` (it spawns them headless). Voice STT is fully local: `brew install whisper-cpp`, drop a ggml model in `~/.cache/whisper/` (e.g. `ggml-small.bin`), run `whisper-server -m … --port 8771` (or load the `com.hlf.whisper` LaunchAgent). Requires `ffmpeg`.

**Paths/env you may want to change** (top of `server.mjs`): `PORT` 8765, `CHECK`/`PLUGIN` (quota source), `PROJ`/`CODEX` (session dirs), `ROBOT_ROOT` (default `$HOME`), `WHISPER_URL` (default `127.0.0.1:8771`).

## ⚠️ Security
NOVA runs Claude with `--dangerously-skip-permissions` over your whole home directory, and the server binds `0.0.0.0`. Only run this on a **trusted personal network**. Lock the `/api/robot/*` routes to localhost, or set `ROBOT_ROOT` to a sandbox, if that assumption changes.

---
*Personal project. No warranty.*
