#!/usr/bin/env node
// theOne-Dashboard — setup manager (TUI). Dependency-free; pure Node + ANSI.
// Doctors every dependency and can install/load them. Run:  node setup.mjs
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { homedir, tmpdir } from "os";

const HOME = homedir();
const DIR = dirname(fileURLToPath(import.meta.url));
const LA = join(HOME, "Library/LaunchAgents");
const UID = typeof process.getuid === "function" ? process.getuid() : 501;
const NODE = process.execPath;
const WHISPER_DIR = join(HOME, ".cache/whisper");
const MODEL = join(WHISPER_DIR, "ggml-small.bin");
const MODEL_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin";
const PLUGIN_DIR = join(HOME, ".claude/plugins/claude-dashboard");
const PLUGIN_CHECK = join(PLUGIN_DIR, "dist/check-usage.js");
const DASH_LABEL = "com.hlf.theone-dashboard";
const WHIS_LABEL = "com.hlf.whisper";

/* ---------- ANSI ---------- */
const C = { r:"\x1b[0m", b:"\x1b[1m", dim:"\x1b[2m", red:"\x1b[31m", grn:"\x1b[32m", yel:"\x1b[33m", blu:"\x1b[38;5;111m", gld:"\x1b[38;5;179m", cyn:"\x1b[36m", inv:"\x1b[7m" };
const CLR = "\x1b[2J\x1b[3J\x1b[H", HIDE = "\x1b[?25l", SHOW = "\x1b[?25h";
const isTTY = !!(process.stdout.isTTY && process.stdin.isTTY);

/* ---------- safe shell helpers (never throw) ---------- */
function sh(cmd, timeout = 8000) {            // run via login shell so PATH (brew, ~/.local/bin) resolves
  const r = spawnSync("/bin/bash", ["-lc", cmd], { encoding: "utf8", timeout });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim(), status: r.status };
}
const which = (c) => sh(`command -v ${c} 2>/dev/null`).out;
function exists(p) { try { return existsSync(p); } catch { return false; } }
async function httpCode(url, ms = 1500) {
  try { const a = new AbortController(); const t = setTimeout(() => a.abort(), ms); const r = await fetch(url, { signal: a.signal }); clearTimeout(t); return r.status; } catch { return 0; }
}
const agentLoaded = (label) => sh(`launchctl print gui/${UID}/${label} 2>/dev/null | head -1`).ok;

/* ---------- checks ---------- */
const OK = "ok", WARN = "warn", ERR = "err", OPT = "opt";
async function runChecks() {
  const out = [];
  const add = (label, state, msg, hint) => out.push({ label, state, msg, hint });

  // node
  const major = +process.versions.node.split(".")[0];
  add("Node ≥ 18", major >= 18 ? OK : ERR, "v" + process.versions.node, major >= 18 ? "" : "upgrade Node (fetch/FormData need 18+)");

  // project files
  const haveSrv = exists(join(DIR, "server.mjs")) && exists(join(DIR, "dashboard.html"));
  add("Project files", haveSrv ? OK : ERR, haveSrv ? DIR.replace(HOME, "~") : "server.mjs missing", haveSrv ? "" : "run from the cloned repo dir");

  // quota plugin
  const plug = exists(PLUGIN_CHECK);
  add("claude-dashboard plugin", plug ? OK : ERR, plug ? "installed" : "not installed", plug ? "" : "menu → install plugin (quota source)");

  // quota auth (only if plugin present)
  if (plug) {
    const r = sh(`'${NODE}' '${PLUGIN_CHECK}' --json 2>/dev/null`, 18000);
    let q = null; try { q = JSON.parse(r.out); } catch {}
    const live = q && !q.error && (q.claude?.fiveHourPercent != null || q.codex?.fiveHourPercent != null);
    add("Quota auth (Keychain)", live ? OK : WARN,
      live ? `Claude ${q.claude?.fiveHourPercent ?? "—"}% · Codex ${q.codex?.fiveHourPercent ?? "—"}%` : "no credentials",
      live ? "" : "log into Claude Code (`claude`) & Codex (`codex`)");
  } else add("Quota auth (Keychain)", WARN, "needs plugin", "install the plugin first");

  // sessions source
  const proj = exists(join(HOME, ".claude/projects"));
  add("Session logs", proj ? OK : WARN, proj ? "~/.claude/projects" : "no ~/.claude/projects", proj ? "" : "appears once you use Claude Code here");

  // ffmpeg
  const ff = which("ffmpeg");
  add("ffmpeg (STT decode)", ff ? OK : WARN, ff || "missing", ff ? "" : "brew install ffmpeg");

  // whisper
  const wcli = which("whisper-cli"), wsrv = which("whisper-server");
  add("whisper.cpp", wsrv ? OK : WARN, wsrv ? "installed" : "missing", wsrv ? "" : "menu → install whisper.cpp");

  // model
  let modelOk = false, modelMsg = "missing";
  try { if (exists(MODEL) && statSync(MODEL).size > 1e7) { modelOk = true; modelMsg = "ggml-small.bin"; } } catch {}
  if (!modelOk) { const any = exists(WHISPER_DIR) ? readdirSync(WHISPER_DIR).filter(f => /ggml-.*\.bin/.test(f)) : []; if (any.length) { modelOk = true; modelMsg = any[0]; } }
  add("Whisper model", modelOk ? OK : WARN, modelMsg, modelOk ? "" : "menu → download model");

  // claude / codex bins (for NOVA)
  const cl = which("claude") || (exists(join(HOME, ".local/bin/claude")) ? "~/.local/bin/claude" : "");
  add("claude CLI (NOVA)", cl ? OK : WARN, cl ? "found" : "missing", cl ? "" : "install Claude Code");
  const cx = which("codex");
  add("codex CLI (optional)", cx ? OK : OPT, cx ? "found" : "not found", "");

  // services
  const dCode = await httpCode("http://127.0.0.1:8765/api/usage");
  add("Dashboard server :8765", dCode === 200 ? OK : ERR, dCode === 200 ? "running" : "down", dCode === 200 ? "" : "menu → load dashboard service");
  const wCode = await httpCode("http://127.0.0.1:8771/inference");
  add("Whisper server :8771", wCode ? OK : WARN, wCode ? "running" : "down", wCode ? "" : "menu → load whisper service");

  // launch agents
  add("Dashboard LaunchAgent", agentLoaded(DASH_LABEL) ? OK : WARN, agentLoaded(DASH_LABEL) ? "loaded" : "not loaded", "");
  add("Whisper LaunchAgent", agentLoaded(WHIS_LABEL) ? OK : OPT, agentLoaded(WHIS_LABEL) ? "loaded" : "not loaded", "");

  // karabiner ptt
  const kpath = join(HOME, ".config/karabiner/karabiner.json");
  const ptt = exists(kpath) && /NOVA push-to-talk/.test(readFileSafe(kpath));
  add("Globe/Fn push-to-talk", ptt ? OK : OPT, ptt ? "Karabiner rule active" : "not set", ptt ? "" : "menu → install push-to-talk rule");

  return out;
}
function readFileSafe(p) { try { return readFileSync(p, "utf8"); } catch { return ""; } }

/* ---------- actions ---------- */
function plistDashboard() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${DASH_LABEL}</string>
  <key>ProgramArguments</key><array><string>${NODE}</string><string>${join(DIR, "server.mjs")}</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${join(DIR, "hud.log")}</string>
  <key>StandardErrorPath</key><string>${join(DIR, "hud.log")}</string>
</dict></plist>`;
}
function plistWhisper() {
  const wsrv = which("whisper-server") || "/opt/homebrew/bin/whisper-server";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${WHIS_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${wsrv}</string><string>-m</string><string>${MODEL}</string>
    <string>--host</string><string>127.0.0.1</string><string>--port</string><string>8771</string>
    <string>-t</string><string>8</string><string>-l</string><string>auto</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${join(DIR, "whisper.log")}</string>
  <key>StandardErrorPath</key><string>${join(DIR, "whisper.log")}</string>
</dict></plist>`;
}
function loadAgent(label, content) {
  try { mkdirSync(LA, { recursive: true }); } catch {}
  const p = join(LA, label + ".plist");
  writeFileSync(p, content);
  const lint = sh(`plutil -lint '${p}'`);
  if (!lint.ok) { console.log(C.red + "plist invalid: " + lint.err + C.r); return false; }
  sh(`launchctl bootout gui/${UID}/${label} 2>/dev/null`);
  const r = sh(`launchctl bootstrap gui/${UID} '${p}'`);
  console.log((r.ok ? C.grn + "✓ loaded " : C.yel + "⚠ ") + label + C.r + (r.err ? " " + C.dim + r.err + C.r : ""));
  return r.ok;
}

const actions = [
  { key: "S", label: "⚡ Full setup (whisper + model + load both services)", run: async () => {
      console.log(C.b + "Full setup\n" + C.r);
      if (!which("whisper-server")) { console.log("• installing whisper.cpp…"); spawnSync("/bin/bash", ["-lc", "brew install whisper-cpp"], { stdio: "inherit" }); }
      else console.log(C.grn + "✓ whisper.cpp present" + C.r);
      await ensureModel();
      console.log("• loading dashboard service…"); loadAgent(DASH_LABEL, plistDashboard());
      if (which("whisper-server") && exists(MODEL)) { console.log("• loading whisper service…"); loadAgent(WHIS_LABEL, plistWhisper()); }
      console.log("\n" + C.grn + "done." + C.r + " Quota still needs the claude-dashboard plugin + login (option P).");
    } },
  { key: "W", label: "Install whisper.cpp (brew)", run: async () => {
      if (!which("brew")) return console.log(C.red + "Homebrew not found — install from https://brew.sh first." + C.r);
      spawnSync("/bin/bash", ["-lc", "brew install whisper-cpp"], { stdio: "inherit" });
    } },
  { key: "M", label: "Download whisper model (ggml-small, 465MB)", run: ensureModel },
  { key: "D", label: "Write + (re)load dashboard service :8765", run: async () => loadAgent(DASH_LABEL, plistDashboard()) },
  { key: "H", label: "Write + (re)load whisper STT service :8771", run: async () => {
      if (!which("whisper-server")) return console.log(C.yel + "install whisper.cpp first (W)" + C.r);
      if (!exists(MODEL)) return console.log(C.yel + "download the model first (M)" + C.r);
      loadAgent(WHIS_LABEL, plistWhisper());
    } },
  { key: "R", label: "Restart both services", run: async () => {
      loadAgent(DASH_LABEL, plistDashboard());
      if (which("whisper-server") && exists(MODEL)) loadAgent(WHIS_LABEL, plistWhisper());
    } },
  { key: "X", label: "Stop both services", run: async () => {
      sh(`launchctl bootout gui/${UID}/${DASH_LABEL} 2>/dev/null`); sh(`launchctl bootout gui/${UID}/${WHIS_LABEL} 2>/dev/null`);
      sh(`pkill -f 'theOne-Dashboard/server.mjs' 2>/dev/null`); console.log(C.grn + "stopped." + C.r);
    } },
  { key: "K", label: "Install Globe/Fn push-to-talk (Karabiner)", run: installPTT },
  { key: "P", label: "How to install the claude-dashboard plugin", run: async () => {
      console.log(C.b + "Quota source — claude-dashboard plugin" + C.r + `
The dashboard reads Claude/Codex quota from this plugin (it uses your Keychain login).
In Claude Code, run:
  ${C.cyn}/plugin marketplace add uppinote20/claude-dashboard${C.r}
  ${C.cyn}/plugin install claude-dashboard${C.r}
…then make sure you're logged into ${C.cyn}claude${C.r} and ${C.cyn}codex${C.r}.
Or clone it manually:
  ${C.cyn}git clone https://github.com/uppinote20/claude-dashboard ${PLUGIN_DIR}${C.r}
Quota is per-account, so each person sees their own numbers.`);
    } },
  { key: "O", label: "Open the dashboard in a browser", run: async () => { sh("open http://127.0.0.1:8765/"); console.log("opened http://127.0.0.1:8765/"); } },
];

async function ensureModel() {
  if (exists(MODEL)) { try { if (statSync(MODEL).size > 1e7) return console.log(C.grn + "✓ model present" + C.r); } catch {} }
  try { mkdirSync(WHISPER_DIR, { recursive: true }); } catch {}
  console.log("• downloading ggml-small.bin (465MB)…");
  const r = spawnSync("/bin/bash", ["-lc", `curl -fL --progress-bar -o '${MODEL}.part' '${MODEL_URL}' && mv '${MODEL}.part' '${MODEL}'`], { stdio: "inherit" });
  console.log(r.status === 0 ? C.grn + "✓ model ready" + C.r : C.red + "download failed" + C.r);
}
function installPTT() {
  const kpath = join(HOME, ".config/karabiner/karabiner.json");
  if (!exists(kpath)) return console.log(C.yel + "Karabiner-Elements not set up (no karabiner.json). Install it from https://karabiner-elements.pqrs.org first." + C.r);
  let d; try { d = JSON.parse(readFileSync(kpath, "utf8")); } catch { return console.log(C.red + "karabiner.json unreadable" + C.r); }
  try { writeFileSync(kpath + ".bak.nova", readFileSync(kpath)); } catch {}
  const prof = (d.profiles || []).find(p => p.selected) || (d.profiles || [])[0];
  if (!prof) return console.log(C.red + "no Karabiner profile" + C.r);
  const cm = prof.complex_modifications = prof.complex_modifications || {};
  cm.rules = (cm.rules || []).filter(r => !/NOVA push-to-talk/.test(r.description || ""));
  const CURL = "/usr/bin/curl -s -m 1 -X POST http://127.0.0.1:8765/api/robot/ptt -d ";
  cm.rules.push({ description: "NOVA push-to-talk (hold 🌐/fn to talk; tap = normal)", manipulators: [{
    type: "basic", from: { key_code: "fn", modifiers: { optional: ["any"] } },
    to_if_alone: [{ key_code: "fn" }],
    to_if_held_down: [{ shell_command: CURL + "down=1 >/dev/null 2>&1 &" }],
    to_after_key_up: [{ shell_command: CURL + "down=0 >/dev/null 2>&1 &" }],
    parameters: { "basic.to_if_held_down_threshold_milliseconds": 220, "basic.to_if_alone_timeout_milliseconds": 220 } }] });
  writeFileSync(kpath, JSON.stringify(d, null, 4));
  console.log(C.grn + "✓ added 'NOVA push-to-talk' to Karabiner (backup: karabiner.json.bak.nova). Hold 🌐/fn to talk." + C.r);
}

/* ---------- render ---------- */
const glyph = { ok: C.grn + "✓" + C.r, warn: C.yel + "⚠" + C.r, err: C.red + "✗" + C.r, opt: C.dim + "○" + C.r };
let results = [], sel = 0;
function render() {
  let s = CLR + HIDE;
  s += `${C.gld}${C.b}  theOne·Dashboard  ${C.r}${C.dim}setup manager${C.r}\n`;
  s += `${C.dim}  ${DIR.replace(HOME, "~")}${C.r}\n\n`;
  s += `${C.b}  DOCTOR${C.r}\n`;
  for (const c of results) {
    const pad = c.label.padEnd(26);
    const msg = (c.state === OK ? C.grn : c.state === WARN ? C.yel : c.state === ERR ? C.red : C.dim) + c.msg + C.r;
    s += `   ${glyph[c.state]}  ${pad} ${msg}`;
    if (c.hint && c.state !== OK && c.state !== OPT) s += `  ${C.dim}→ ${c.hint}${C.r}`;
    s += "\n";
  }
  const bad = results.filter(c => c.state === ERR).length, warn = results.filter(c => c.state === WARN).length;
  s += `\n  ${bad ? C.red + bad + " blocking" + C.r + " · " : ""}${warn ? C.yel + warn + " warnings" + C.r : (bad ? "" : C.grn + "all green" + C.r)}\n`;
  s += `\n${C.b}  ACTIONS${C.r}  ${C.dim}↑/↓ move · enter run · r refresh · q quit${C.r}\n`;
  actions.forEach((a, i) => {
    s += (i === sel ? `  ${C.inv} ${a.key} ${C.r} ` : `   ${C.gld}${a.key}${C.r}  `) + (i === sel ? C.b : "") + a.label + C.r + "\n";
  });
  process.stdout.write(s);
}

async function refresh() { results = await runChecks(); }

/* ---------- action runner (suspends TUI, runs with live output) ---------- */
async function doAction(a) {
  if (isTTY) process.stdin.setRawMode(false);
  process.stdout.write(SHOW + CLR);
  try { await a.run(); } catch (e) { console.log(C.red + "error: " + (e.message || e) + C.r); }
  process.stdout.write(`\n${C.dim}press Enter to return…${C.r}`);
  await new Promise((res) => { const on = (d) => { if (/[\r\n]/.test(d.toString())) { process.stdin.off("data", on); res(); } }; process.stdin.on("data", on); });
  if (isTTY) process.stdin.setRawMode(true);
  await refresh(); render();
}

/* ---------- main ---------- */
function cleanup() { try { if (isTTY) process.stdin.setRawMode(false); } catch {} if (isTTY) process.stdout.write(SHOW + "\n"); }
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("uncaughtException", (e) => { cleanup(); console.error(e); process.exit(1); });

async function main() {
  await refresh();
  if (!isTTY) {                       // non-interactive: print the report and exit
    for (const c of results) console.log(`${c.state.toUpperCase().padEnd(4)} ${c.label.padEnd(26)} ${c.msg}${c.hint ? "  → " + c.hint : ""}`);
    process.exit(results.some(c => c.state === ERR) ? 1 : 0);
  }
  render();
  process.stdin.setRawMode(true); process.stdin.resume();
  let buf = "";
  process.stdin.on("data", async (data) => {
    buf += data.toString();
    let m;
    while (buf.length) {
      if (buf.startsWith("\x1b[A")) { sel = (sel - 1 + actions.length) % actions.length; buf = buf.slice(3); render(); }
      else if (buf.startsWith("\x1b[B")) { sel = (sel + 1) % actions.length; buf = buf.slice(3); render(); }
      else {
        const ch = buf[0]; buf = buf.slice(1);
        if (ch === "\x03" || ch === "q") { cleanup(); process.exit(0); }
        else if (ch === "\r" || ch === "\n") { await doAction(actions[sel]); }
        else if (ch === "r") { await refresh(); render(); }
        else if ((m = actions.findIndex(a => a.key.toLowerCase() === ch.toLowerCase())) >= 0) { sel = m; await doAction(actions[sel]); }
      }
    }
  });
}
main();
