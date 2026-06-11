// theOne-Dashboard — lightweight always-on server.
// Serves the single-screen dashboard + /api/usage with REAL data:
//   - Claude & Codex 5h/weekly rate limits  (claude-dashboard plugin)
//   - Active agents from recent session logs (Claude jsonl + Codex rollouts)
//   - Live context-window occupancy per agent
// Binds 0.0.0.0 so the iPad (or any LAN device) can open it in Safari as an
// always-on display. Run via LaunchAgent (user Aqua session → Keychain ok).

import { createServer } from "http";
import { readFile, readdir, stat, open, writeFile, unlink } from "fs/promises";
import { execFile, spawn } from "child_process";
import { fileURLToPath } from "url";
import { dirname, join, basename } from "path";
import { homedir, networkInterfaces, tmpdir } from "os";
import { createParser, resolveSession, scanSubagents, windowSpend } from "./session-parser.mjs";

const BUILD = "33"; // bump on structural HTML change → client auto-reloads
const DIR = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const PLUGIN = join(HOME, ".claude/plugins/claude-dashboard");
const CHECK = join(PLUGIN, "dist/check-usage.js");
const STATS = join(HOME, ".claude/stats-cache.json");
const PROJ = join(HOME, ".claude/projects");
const CODEX = join(HOME, ".codex/sessions");
const PORT = 8765;
const USAGE_TTL = 45_000;
const CLAUDE_CTX = 200_000;
const ACTIVE_WINDOW = 30 * 60_000; // 30 min counts as a live-ish agent

let usageCache = { at: 0, data: null };

/* ---------------- providers (check-usage + stats) ---------------- */
function runCheck() {
  return new Promise((resolve) => {
    execFile(process.execPath, [CHECK, "--json"], { cwd: PLUGIN, timeout: 15000 },
      (err, stdout) => { if (err) return resolve(null); try { resolve(JSON.parse(stdout)); } catch { resolve(null); } });
  });
}
async function readStats() { try { return JSON.parse(await readFile(STATS, "utf8")); } catch { return null; } }

/* ---------------- focus board (todos + agenda) ---------------- */
const BOARD = join(DIR, "board.json");
const REMINDERS_AS = 'tell application "Reminders" to return name of (reminders of default list whose completed is false)';
let boardCache = { at: 0, data: null };
function reminders() {
  return new Promise((resolve) => {
    // execFile timeout HARD-kills osascript so a slow/blocked Reminders call can never hang the poll
    execFile("osascript", ["-e", REMINDERS_AS], { timeout: 3500 }, (err, out) => {
      if (err || !out) return resolve([]);
      resolve(out.split(",").map((s) => s.trim()).filter(Boolean));
    });
  });
}
async function getBoard() {
  const now = Date.now();
  if (boardCache.data && now - boardCache.at < 30_000) return boardCache.data;
  let file = {};
  try { file = JSON.parse(await readFile(BOARD, "utf8")); } catch {}
  const fileTodos = (file.todos || []).filter((t) => t && !t.done).map((t) => ({ text: t.text, src: "board" }));
  const rem = (await reminders().catch(() => [])).map((t) => ({ text: t, src: "reminders" }));
  const events = (file.events || [])
    .map((e) => ({ title: e.title, when: e.when, t: e.when ? Date.parse(e.when) : 0 }))
    .filter((e) => !e.t || e.t > now - 3600_000)
    .sort((a, b) => a.t - b.t).slice(0, 4);
  const data = { todos: [...rem, ...fileTodos].slice(0, 6), events, note: file.note || null };
  boardCache = { at: now, data };
  return data;
}

/* ---------------- NOVA — the companion robot (spawns Claude Code / Codex headless) ----------------
   A talk turn spawns `claude -p … --output-format stream-json` (same content-block schema we parse)
   or `codex exec --json`, and streams compact {kind} events to the floating window over SSE.
   Runs with --dangerously-skip-permissions in ROBOT_ROOT so it can read calendar/todos/files and edit. */
const CLAUDE_BIN = join(HOME, ".local/bin/claude");
const ROBOT_ROOT = process.env.ROBOT_ROOT || HOME;
const robots = new Map(); // runId -> rec
let robotSid = null;      // last claude session_id, for multi-turn --resume

function summarizeTool(name, input) {
  if (!input || typeof input !== "object") return null;
  const p = (...k) => { for (const x of k) if (input[x]) return String(input[x]); return null; };
  let s;
  switch (name) {
    case "Bash": s = p("description") || p("command"); break;
    case "Read": case "Write": case "Edit": case "MultiEdit": case "NotebookEdit": s = (p("file_path","notebook_path")||"").replace(HOME,"~"); break;
    case "Glob": case "Grep": s = p("pattern"); break;
    case "WebFetch": case "WebSearch": s = p("url","query"); break;
    case "Task": case "Agent": s = p("description"); break;
    default: s = p("description","query","prompt","command","file_path","pattern","url") || (Object.keys(input).length ? JSON.stringify(input).slice(0,80) : null);
  }
  return s ? s.slice(0, 160) : null;
}
const ROBOT_VERB = { Bash:"run", Read:"read", Write:"write", Edit:"edit", MultiEdit:"edit", NotebookEdit:"edit",
  Glob:"find", Grep:"search", WebFetch:"fetch", WebSearch:"search", Task:"delegate", TodoWrite:"plan" };

function robotLine(line, rec, broadcast) {
  let j; try { j = JSON.parse(line); } catch { return; }
  const t = j.type;
  if (t === "system" && j.subtype === "init") { rec.sid = j.session_id; broadcast({ kind: "start", model: j.model, cwd: j.cwd }); return; }
  if (t === "assistant" && j.message) {
    for (const b of j.message.content || []) {
      if (b.type === "thinking") broadcast({ kind: "think", text: (b.thinking || "").trim().slice(0, 600), sealed: !(b.thinking || "").trim() });
      else if (b.type === "text" && (b.text || "").trim()) broadcast({ kind: "say", text: b.text.trim() });
      else if (b.type === "tool_use") broadcast({ kind: "act", id: b.id, tool: b.name, verb: ROBOT_VERB[b.name] || "use", what: summarizeTool(b.name, b.input) });
    }
    return;
  }
  if (t === "user" && j.message) {
    for (const b of j.message.content || []) {
      if (b.type === "tool_result") {
        const txt = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x.text || "").join(" ") : "";
        broadcast({ kind: "result", id: b.tool_use_id, ok: !b.is_error, preview: (txt || "").slice(0, 180) });
      }
    }
    return;
  }
  if (t === "result") { rec.done = true; rec.cost = j.total_cost_usd; robotSid = j.session_id || rec.sid;
    broadcast({ kind: "done", text: (j.result || "").trim(), cost: j.total_cost_usd, durMs: j.duration_ms, sid: robotSid }); return; }
}

function robotBroadcast(rec, event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  rec.buf.push({ event, data });
  for (const c of rec.clients) { try { c.write(msg); } catch {} }
}

// push-to-talk: a system key-watcher (Karabiner) POSTs down/up here; we fan it out to the page.
const pttClients = new Set();
function pttBroadcast(down) { const m = `event: ptt\ndata: ${JSON.stringify({ down })}\n\n`; for (const c of pttClients) { try { c.write(m); } catch {} } }

// local speech-to-text — fully on-device via whisper.cpp server (model resident, Metal). No cloud.
const WHISPER_URL = process.env.WHISPER_URL || "http://127.0.0.1:8771/inference";
async function transcribe(audioBuf, mime) {
  const ext = /mp4|m4a|aac/.test(mime || "") ? "m4a" : /ogg/.test(mime || "") ? "ogg" : "webm";
  const inP = join(tmpdir(), `nova-${Date.now()}.${ext}`), wavP = inP + ".wav";
  await writeFile(inP, audioBuf);
  try {
    // browsers record opus/webm or mp4 — whisper wants 16k mono PCM wav; ffmpeg bridges it
    await new Promise((res, rej) => execFile("ffmpeg", ["-y", "-i", inP, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavP],
      { timeout: 20000 }, (e) => e ? rej(e) : res()));
    const wav = await readFile(wavP);
    const fd = new FormData();
    fd.append("file", new Blob([wav], { type: "audio/wav" }), "a.wav");
    fd.append("response_format", "json");
    fd.append("temperature", "0");
    const r = await fetch(WHISPER_URL, { method: "POST", body: fd });
    const j = await r.json().catch(() => ({}));
    return (j.text || "").trim();
  } finally { unlink(inP).catch(() => {}); unlink(wavP).catch(() => {}); }
}

function startRobot({ text, engine, resume }) {
  const runId = "r" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  const rec = { runId, clients: new Set(), buf: [], partial: "", done: false, at: Date.now() };
  robots.set(runId, rec);
  // reap old runs
  for (const [id, r] of robots) if (r.done && Date.now() - r.at > 600_000) robots.delete(id);
  let proc;
  try {
    if (engine === "codex") {
      proc = spawn("codex", ["exec", "--json", "--skip-git-repo-check", text], { cwd: ROBOT_ROOT, env: process.env });
    } else {
      const args = ["-p", text, "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions",
        "--model", "claude-haiku-4-5",
        // speed: skip MCP server connection + skill loading on every spawn (the real startup cost)
        "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands",
        // minimum thinking, maximum speed — answer immediately, reason only if truly needed
        "--append-system-prompt", "You are NOVA, a fast voice companion. Reply immediately and briefly (1-2 sentences). Do NOT deliberate or over-plan — minimal reasoning. Only call tools when the request genuinely needs them; for chit-chat or simple questions, answer directly without tools."];
      if (resume && robotSid) args.push("--resume", robotSid);
      proc = spawn(CLAUDE_BIN, args, { cwd: ROBOT_ROOT, env: process.env });
    }
  } catch (e) { rec.done = true; robotBroadcast(rec, "error", { message: String(e.message || e) }); return runId; }
  rec.proc = proc;
  const bc = (ev) => robotBroadcast(rec, "ev", ev);
  proc.stdout.on("data", (chunk) => {
    rec.partial += chunk.toString();
    const lines = rec.partial.split("\n"); rec.partial = lines.pop();
    for (const ln of lines) if (ln.trim()) (engine === "codex" ? robotCodexLine : robotLine)(ln, rec, bc);
  });
  let stderr = "";
  proc.stderr.on("data", (c) => { stderr += c.toString(); });
  proc.on("close", (code) => {
    if (!rec.done) { rec.done = true; robotBroadcast(rec, "ev", { kind: "done", text: code ? `(exited ${code}) ${stderr.slice(-200)}` : "", cost: 0 }); }
    robotBroadcast(rec, "end", {});
  });
  proc.on("error", (e) => { rec.done = true; robotBroadcast(rec, "error", { message: String(e.message || e) }); });
  return runId;
}
// best-effort Codex JSONL → same compact events
function robotCodexLine(line, rec, bc) {
  let j; try { j = JSON.parse(line); } catch { return; }
  const m = j.msg || j;
  const t = m.type || j.type;
  if (t === "agent_message" || t === "agent_message_delta") { const tx = (m.message || m.text || m.delta || "").trim(); if (tx) bc({ kind: "say", text: tx }); }
  else if (t === "agent_reasoning" || t === "agent_reasoning_delta") { const tx = (m.text || m.delta || "").trim(); if (tx) bc({ kind: "think", text: tx.slice(0, 600) }); }
  else if (/exec_command|tool|patch|apply/i.test(t || "")) bc({ kind: "act", tool: t, verb: "run", what: (m.command || m.cmd || m.path || JSON.stringify(m).slice(0, 80)) });
  else if (t === "task_complete" || t === "turn_complete") { rec.done = true; bc({ kind: "done", text: (m.last_agent_message || "").trim(), cost: 0 }); }
}

async function getProviders() {
  const now = Date.now();
  if (usageCache.data && now - usageCache.at < USAGE_TTL) return usageCache.data;
  const [usage, stats] = await Promise.all([runCheck(), readStats()]);
  if (!usage) return usageCache.data || { error: "no-credentials" };
  let tokens = 0, cacheRead = 0;
  if (stats?.modelUsage) for (const m of Object.values(stats.modelUsage)) {
    tokens += (m.inputTokens || 0) + (m.outputTokens || 0);
    cacheRead += (m.cacheReadInputTokens || 0);
  }
  usage.stats = {
    totalSessions: stats?.totalSessions ?? null,
    totalMessages: stats?.totalMessages ?? null,
    lifetimeTokens: tokens, cacheRead,
  };
  usageCache = { at: now, data: usage };
  return usage;
}

/* ---------------- active agents ---------------- */
function psList() {
  return new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,etime=,command="], { maxBuffer: 8e6 }, (err, out) => {
      if (err) return resolve([]);
      const procs = [];
      for (const ln of out.split("\n")) {
        const m = ln.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/); if (!m) continue;
        const cmd = m[3].trim();
        const isClaude = /(^|\/)claude(\s|$)/.test(cmd) && !/Claude\.app|Claude Helper|quota-hud|check-usage|server\.mjs/.test(cmd);
        const isCodex = /(^|\/)codex(\s|$)/.test(cmd) && !/quota-hud|codex-limit|while true/.test(cmd);
        if (!isClaude && !isCodex) continue;
        const res = cmd.match(/--resume\s+([0-9a-f-]{36})|resume\s+([0-9a-f-]{36})/);
        procs.push({ cli: isClaude ? "claude" : "codex", resume: res ? (res[1] || res[2]) : null });
      }
      return resolve(procs);
    });
  });
}

// read the tail of a file as a string (last `max` bytes)
async function tailBytes(file, max) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - max), len = size - start;
    const buf = Buffer.alloc(len); await fh.read(buf, 0, len, start);
    return { text: buf.toString("utf8"), size };
  } finally { await fh.close(); }
}
async function headLine(file, max = 8192) {
  const fh = await open(file, "r");
  try { const buf = Buffer.alloc(max); const { bytesRead } = await fh.read(buf, 0, max, 0);
    return buf.toString("utf8", 0, bytesRead).split("\n")[0]; }
  finally { await fh.close(); }
}

async function claudeAgents(resumeSet, cutoff) {
  const dirs = await readdir(PROJ).catch(() => []);
  let files = [];
  for (const d of dirs) {
    const dp = join(PROJ, d);
    const inner = await readdir(dp).catch(() => []);
    for (const f of inner) {
      if (!f.endsWith(".jsonl")) continue;
      const st = await stat(join(dp, f)).catch(() => null);
      if (st && st.mtimeMs >= cutoff) files.push({ path: join(dp, f), mtime: st.mtimeMs, sid: f.replace(".jsonl", "") });
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const f of files.slice(0, 8)) {
    const { text } = await tailBytes(f.path, 131072);
    const lines = text.split("\n").filter(Boolean);
    let d = null;
    for (let i = lines.length - 1; i >= 0; i--) { try { const j = JSON.parse(lines[i]); if (j?.message?.usage?.input_tokens != null) { d = j; break; } } catch {} }
    if (!d) for (let i = lines.length - 1; i >= 0; i--) { try { d = JSON.parse(lines[i]); break; } catch {} }
    if (!d) continue;
    const u = d.message?.usage || {};
    const ctx = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    // opus-4-8 ships in both 200K and 1M-context variants; the model id is identical,
    // so infer the 1M window once occupancy passes what a 200K window could hold.
    const limit = ctx > 190_000 ? 1_000_000 : CLAUDE_CTX;
    let started = null;
    try { const h = JSON.parse(await headLine(f.path)); started = h?.timestamp || null; } catch {}
    out.push({
      cli: "claude", id: f.sid,
      label: d.cwd ? d.cwd.split("/").filter(Boolean).pop() : f.sid.slice(0, 8),
      sub: d.gitBranch && d.gitBranch !== "HEAD" ? d.gitBranch : (d.cwd ? d.cwd.replace(HOME, "~") : ""),
      model: (d.message?.model || "").replace("claude-", "") || "—",
      ctx, ctxLimit: limit, ctxPct: Math.min(100, Math.round(ctx / limit * 100)),
      mtime: f.mtime, hasProc: resumeSet.has(f.sid),
      detail: {
        cwd: d.cwd ? d.cwd.replace(HOME, "~") : null, branch: d.gitBranch || null,
        version: d.version || null, started, lastKind: d.type || null,
        tokens: { input: u.input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0,
                  cacheCreate: u.cache_creation_input_tokens || 0, output: u.output_tokens || 0 },
      },
    });
  }
  return out;
}

async function codexAgents(model, cutoff) {
  // walk ~/.codex/sessions/YYYY/MM/DD for rollout files
  let files = [];
  const years = await readdir(CODEX).catch(() => []);
  for (const y of years) for (const mo of await readdir(join(CODEX, y)).catch(() => []))
    for (const da of await readdir(join(CODEX, y, mo)).catch(() => [])) {
      const dp = join(CODEX, y, mo, da);
      for (const f of await readdir(dp).catch(() => [])) {
        if (!f.startsWith("rollout-") || !f.endsWith(".jsonl")) continue;
        const st = await stat(join(dp, f)).catch(() => null);
        if (st && st.mtimeMs >= cutoff) files.push({ path: join(dp, f), mtime: st.mtimeMs });
      }
    }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const f of files.slice(0, 6)) {
    let cwd = null, started = null;
    try { const h = JSON.parse(await headLine(f.path)); cwd = h?.payload?.cwd || null; started = h?.timestamp || h?.payload?.timestamp || null; } catch {}
    const { text } = await tailBytes(f.path, 200000);
    const limM = text.match(/"model_context_window":(\d+)/g);
    const limit = limM ? +limM[limM.length - 1].split(":")[1] : 258400;
    const lastM = text.match(/"last_token_usage":\{[^}]*\}/g);
    let ctx = 0, tot = 0;
    if (lastM) { try { const j = JSON.parse("{" + lastM[lastM.length - 1].split("{")[1]); ctx = j.input_tokens || 0; tot = j.total_tokens || 0; } catch {} }
    const idm = f.path.match(/([0-9a-f-]{36})\.jsonl$/);
    out.push({
      cli: "codex", id: idm ? idm[1] : null,
      label: cwd ? cwd.split("/").filter(Boolean).pop() : "codex",
      sub: cwd ? cwd.replace(HOME, "~") : "",
      model: model || "gpt-5", ctx, ctxLimit: limit,
      ctxPct: limit ? Math.min(100, Math.round(ctx / limit * 100)) : 0,
      mtime: f.mtime, hasProc: true,
      detail: { cwd: cwd ? cwd.replace(HOME, "~") : null, branch: null, version: null, started, lastKind: null,
                tokens: { input: ctx, total: tot } },
    });
  }
  return out;
}

function statusOf(mtime) {
  const age = Date.now() - mtime;
  return age < 90_000 ? "live" : age < 5 * 60_000 ? "active" : "idle";
}

async function getAgents(codexModel) {
  try {
    const procs = await psList();
    const resumeSet = new Set(procs.filter(p => p.cli === "claude" && p.resume).map(p => p.resume));
    const cutoff = Date.now() - ACTIVE_WINDOW;
    const [c, x] = await Promise.all([claudeAgents(resumeSet, cutoff), codexAgents(codexModel, cutoff)]);
    let list = [...c, ...x].map(a => ({ ...a, status: statusOf(a.mtime) }))
      .sort((a, b) => b.mtime - a.mtime);
    const cap = 6, more = Math.max(0, list.length - cap);
    return {
      list: list.slice(0, cap),
      more,
      live: list.filter(a => a.status === "live").length,
      openClaude: procs.filter(p => p.cli === "claude").length,
      openCodex: procs.filter(p => p.cli === "codex").length,
    };
  } catch { return { list: [], more: 0, live: 0, openClaude: 0, openCodex: 0 }; }
}

/* ---------------- fullscreen agent view: session registry + SSE ---------------- */
// One live record per open session: a single incremental parser feeds every
// connected SSE client; closed sessions are dropped after a grace period.
const SESSIONS = new Map(); // sid → record
const SSE_POLL = 1200, SUBS_EVERY = 5000, VITALS_EVERY = 45_000, REAP_AFTER = 60_000;

async function getSession(sid) {
  if (!/^[0-9a-fA-F-]{8,64}$/.test(sid)) return null;
  let s = SESSIONS.get(sid);
  if (s) { s.lastClient = Date.now(); return s; }
  const loc = await resolveSession(sid);
  if (!loc) return null;
  // (lastClient is refreshed on every access below so the sweeper keeps polled records alive)
  s = { sid, loc, parser: createParser(loc.cli), clients: new Set(),
        subs: null, subsJson: "", timer: null, lastClient: Date.now(), statFails: 0, _feedQ: Promise.resolve() };
  // serialize all feeds on one chain — pump and snapshot handler must never interleave
  s.feed = (mtime) => (s._feedQ = s._feedQ.then(() => s.parser.feed(s.loc.path, mtime)).catch(() => ({ grew: false, newEvents: [], updatedEvents: [] })));
  await s.feed(loc.mtime);
  if (loc.projDir) { s.subs = await scanSubagents(loc.projDir, sid); s.subsJson = JSON.stringify(s.subs); }
  SESSIONS.set(sid, s);
  return s;
}
// global sweep — getSession builds a full record even for GET/curl clients that never open
// a stream (so no pump reaps them); evict idle records regardless of how they were created.
setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of SESSIONS)
    if (!s.clients.size && now - s.lastClient > REAP_AFTER) { if (s.timer) clearInterval(s.timer); SESSIONS.delete(sid); }
}, 60_000).unref?.();

function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(s, event, data) { for (const c of s.clients) { try { sseSend(c, event, data); } catch {} } }

const sess5hCache = new Map(); // sid → {at, data}
async function vitalsPayload(sid, cli) {
  const p = await getProviders().catch(() => null);
  const v = {
    claude5h: p?.claude?.fiveHourPercent ?? null, claude7d: p?.claude?.sevenDayPercent ?? null,
    codex5h: p?.codex?.fiveHourPercent ?? null, codex7d: p?.codex?.sevenDayPercent ?? null,
    claudeReset5h: p?.claude?.fiveHourReset ?? null, claudeReset7d: p?.claude?.sevenDayReset ?? null,
  };
  // this session's estimated share of the 5h meter (claude sessions only)
  if (sid && cli === "claude" && v.claude5h != null) {
    const c = sess5hCache.get(sid);
    if (c && Date.now() - c.at < 30_000) v.session5h = c.data;
    else {
      try {
        const w = await windowSpend(sid, v.claudeReset5h);
        v.session5h = { tokens: w.session, share: +(w.share).toFixed(4),
          estPct: +(w.share * v.claude5h).toFixed(1), allTokens: w.all };
        sess5hCache.set(sid, { at: Date.now(), data: v.session5h });
      } catch {}
    }
  }
  return v;
}

function startPump(s) {
  if (s.timer) return;
  let tick = 0;
  s.timer = setInterval(async () => {
    try {
      tick++;
      if (!s.clients.size) {
        if (Date.now() - s.lastClient > REAP_AFTER) { clearInterval(s.timer); SESSIONS.delete(s.sid); }
        return;
      }
      const st = await stat(s.loc.path).catch(() => null);
      if (!st) { // file vanished — after 3 consecutive misses, declare the session archived
        if (++s.statFails >= 3) { broadcast(s, "gone", {}); clearInterval(s.timer); SESSIONS.delete(s.sid); }
        return;
      }
      s.statFails = 0;
      {
        if (st.size < s.parser.state.offset) { // truncated/replaced → full reparse
          SESSIONS.delete(s.sid); broadcast(s, "reset", {}); clearInterval(s.timer); return;
        }
        if (st.size > s.parser.state.offset) {
          const { newEvents, updatedEvents } = await s.feed(st.mtimeMs);
          if (newEvents.length || updatedEvents.length) {
            const m = s.parser.model();
            broadcast(s, "events", { events: newEvents, updated: updatedEvents, pending: m.pending });
            broadcast(s, "composition", { composition: m.composition, usageSeries: m.usageSeries, meta: m.meta, toolCounts: m.toolCounts });
          }
        }
        broadcast(s, "tick", { mtime: st.mtimeMs, size: st.size });
      }
      if (s.loc.projDir && tick % Math.round(SUBS_EVERY / SSE_POLL) === 0) {
        const subs = await scanSubagents(s.loc.projDir, s.sid);
        const j = JSON.stringify(subs);
        if (j !== s.subsJson) { s.subs = subs; s.subsJson = j; broadcast(s, "subagents", subs); }
      }
      if (tick % Math.round(VITALS_EVERY / SSE_POLL) === 0)
        broadcast(s, "vitals", await vitalsPayload(s.sid, s.loc.cli));
    } catch {}
  }, SSE_POLL);
}

/* ---------------- http ---------------- */
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
const STATIC = new Set(["dashboard.html", "agent.html"]); // the only files servable over the LAN
const server = createServer(async (req, res) => {
  try {
    const url = (req.url || "/").split("?")[0];
    // ---- NOVA robot ----
    if (url === "/api/robot/say" && req.method === "POST") {
      let body = ""; for await (const c of req) { body += c; if (body.length > 1e5) break; }
      let p = {}; try { p = JSON.parse(body); } catch {}
      const text = (p.text || "").trim();
      if (!text) { res.writeHead(400, { "content-type": "application/json" }); return res.end('{"error":"empty"}'); }
      const runId = startRobot({ text, engine: p.engine === "codex" ? "codex" : "claude", resume: !!p.resume });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ runId, root: ROBOT_ROOT.replace(HOME, "~") }));
    }
    let rm;
    if ((rm = url.match(/^\/api\/robot\/stream\/([a-z0-9]+)$/))) {
      const rec = robots.get(rm[1]);
      if (!rec) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
      res.write(":ok\n\n");
      for (const m of rec.buf) res.write(`event: ${m.event}\ndata: ${JSON.stringify(m.data)}\n\n`); // replay
      if (rec.done) { res.end(); return; }
      rec.clients.add(res);
      req.on("close", () => rec.clients.delete(res));
      return;
    }
    if (url === "/api/robot/stop" && req.method === "POST") {
      let body = ""; for await (const c of req) body += c;
      let p = {}; try { p = JSON.parse(body); } catch {}
      const rec = robots.get(p.runId); if (rec?.proc) try { rec.proc.kill("SIGTERM"); } catch {}
      res.writeHead(200, { "content-type": "application/json" }); return res.end("{}");
    }
    if (url === "/api/robot/ptt" && req.method === "POST") {
      let body = ""; for await (const c of req) { body += c; if (body.length > 200) break; }
      pttBroadcast(/(^|[?&])down=1|"?down"?\s*[:=]\s*(1|true)/i.test(body));
      res.writeHead(200, { "content-type": "text/plain" }); return res.end("ok");
    }
    if (url === "/api/robot/ptt-stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
      res.write(":ok\n\n");
      pttClients.add(res);
      const ka = setInterval(() => { try { res.write(":ka\n\n"); } catch {} }, 25_000);
      req.on("close", () => { pttClients.delete(res); clearInterval(ka); });
      return;
    }
    if (url === "/api/robot/stt" && req.method === "POST") {
      const chunks = []; let n = 0;
      for await (const c of req) { chunks.push(c); n += c.length; if (n > 25e6) break; } // 25MB cap
      try {
        const text = await transcribe(Buffer.concat(chunks), req.headers["content-type"]);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(JSON.stringify({ text }));
      } catch (e) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ text: "", error: String(e.message || e) }));
      }
    }
    if (url === "/api/usage") {
      const prov = await getProviders();
      const [agents, board] = await Promise.all([getAgents(prov?.codex?.model), getBoard()]);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ ...prov, agents, board, build: BUILD, fetchedAt: new Date().toISOString() }));
    }
    let m;
    if ((m = url.match(/^\/agent\/([0-9a-fA-F-]{8,64})$/))) {
      const body = await readFile(join(DIR, "agent.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(body);
    }
    if ((m = url.match(/^\/api\/agent\/([0-9a-fA-F-]{8,64})$/))) {
      const s = await getSession(m[1]);
      if (!s) { res.writeHead(404, { "content-type": "application/json" }); return res.end('{"error":"session not found"}'); }
      const st = await stat(s.loc.path).catch(() => null);
      if (st && st.size > s.parser.state.offset) {
        // feed, then push the deltas to any already-connected stream clients so a racing
        // GET (second tab / screenshot flow) doesn't silently consume their events.
        const d = await s.feed(st.mtimeMs);
        if (s.clients.size && (d.newEvents.length || d.updatedEvents.length)) {
          const mo = s.parser.model();
          broadcast(s, "events", { events: d.newEvents, updated: d.updatedEvents, pending: mo.pending });
          broadcast(s, "composition", { composition: mo.composition, usageSeries: mo.usageSeries, meta: mo.meta, toolCounts: mo.toolCounts });
        }
      }
      const model = s.parser.model();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ sid: s.sid, cli: s.loc.cli, build: BUILD,
        mtime: st?.mtimeMs ?? s.loc.mtime, ...model,
        usageSeries: model.usageSeries, // FULL retained series in the snapshot (spine needs the baseline)
        subagents: s.subs, vitals: await vitalsPayload(s.sid, s.loc.cli) }));
    }
    if ((m = url.match(/^\/api\/agent\/([0-9a-fA-F-]{8,64})\/event\/(\d+)$/))) {
      const s = await getSession(m[1]);
      if (!s) { res.writeHead(404); return res.end("{}"); }
      const full = s.parser.full(+m[2]);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ i: +m[2], full }));
    }
    if ((m = url.match(/^\/api\/agent\/([0-9a-fA-F-]{8,64})\/sub\/([0-9a-f]{6,32})$/))) {
      const s = await getSession(m[1]);
      if (!s || !s.loc.projDir) { res.writeHead(404); return res.end("{}"); }
      const base = join(s.loc.projDir, m[1], "subagents");
      let file = null;
      for (const cand of [join(base, `agent-${m[2]}.jsonl`)]) {
        try { await stat(cand); file = cand; break; } catch {}
      }
      if (!file) for (const wf of await readdir(join(base, "workflows")).catch(() => [])) {
        const cand = join(base, "workflows", wf, `agent-${m[2]}.jsonl`);
        try { await stat(cand); file = cand; break; } catch {}
      }
      if (!file) { res.writeHead(404); return res.end("{}"); }
      const p = createParser("claude");
      const fst = await stat(file);
      await p.feed(file, fst.mtimeMs);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ aid: m[2], mtime: fst.mtimeMs, ...p.model() }));
    }
    if ((m = url.match(/^\/api\/agent\/([0-9a-fA-F-]{8,64})\/stream$/))) {
      const s = await getSession(m[1]);
      if (!s) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store",
        connection: "keep-alive", "x-accel-buffering": "no" });
      res.write(":ok\n\n");
      s.clients.add(res); s.lastClient = Date.now();
      sseSend(res, "hello", { build: BUILD });
      req.on("close", () => { s.clients.delete(res); s.lastClient = Date.now(); });
      startPump(s);
      return;
    }
    const file = url === "/" || url === "/index.html" ? "dashboard.html" : url.replace(/^\/+/, "");
    if (!STATIC.has(file)) { res.writeHead(404); return res.end("not found"); } // never serve source/config to the LAN
    const body = await readFile(join(DIR, file));
    res.writeHead(200, { "content-type": TYPES[file.slice(file.lastIndexOf("."))] || "application/octet-stream" });
    res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});
function lanAddr() {
  for (const ifs of Object.values(networkInterfaces()))
    for (const i of ifs || []) if (i.family === "IPv4" && !i.internal) return i.address;
  return "0.0.0.0";
}
server.listen(PORT, "0.0.0.0", () => { console.log(`[hud] http://${lanAddr()}:${PORT} (LAN) / http://127.0.0.1:${PORT} build ${BUILD} (${new Date().toISOString()})`); getProviders(); });
