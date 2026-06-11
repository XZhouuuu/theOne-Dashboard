// session-parser.mjs — parse Claude Code / Codex session transcripts into a
// timeline + context-composition model for the fullscreen agent view.
// Pure data layer: no HTTP. Incremental-friendly (parse from a byte offset).

import { readFile, readdir, stat, open } from "fs/promises";
import { join, basename } from "path";
import { homedir } from "os";

const HOME = homedir();
const PROJ = join(HOME, ".claude/projects");
const CODEX = join(HOME, ".codex/sessions");

/* ---------------- helpers ---------------- */
const estTok = (s) => (s ? Math.ceil(s.length / 4) : 0);
const clip = (s, n) => (s == null ? null : (s = String(s)).length > n ? s.slice(0, n) + "…" : s);

function blockText(c) {
  // message.content can be a string or an array of blocks
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  let out = "";
  for (const b of c) {
    if (typeof b === "string") out += b;
    else if (b?.type === "text") out += b.text || "";
    else if (b?.type === "tool_result") out += blockText(b.content);
  }
  return out;
}

/* ---------------- session file resolution ---------------- */
const resolveFail = new Map(); // sid → ts of last miss — throttles walk-spam from LAN junk requests
export async function resolveSession(sid) {
  const failed = resolveFail.get(sid);
  if (failed && Date.now() - failed < 60_000) return null;
  // claude: projects/<proj>/<sid>.jsonl ; codex: rollout-*-<sid>.jsonl
  const dirs = await readdir(PROJ).catch(() => []);
  for (const d of dirs) {
    const p = join(PROJ, d, sid + ".jsonl");
    const st = await stat(p).catch(() => null);
    if (st) return { cli: "claude", path: p, projDir: join(PROJ, d), mtime: st.mtimeMs, size: st.size };
  }
  // codex rollouts: only for UUID-shaped ids; anchored filename match; bounded, fully-breaking walk
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)) {
    const tail = new RegExp(sid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\.jsonl$");
    const years = (await readdir(CODEX).catch(() => [])).sort().reverse().slice(0, 2);
    outer:
    for (const y of years)
      for (const mo of (await readdir(join(CODEX, y)).catch(() => [])).sort().reverse())
        for (const da of (await readdir(join(CODEX, y, mo)).catch(() => [])).sort().reverse()) {
          const dp = join(CODEX, y, mo, da);
          for (const f of await readdir(dp).catch(() => []))
            if (tail.test(f)) {
              const st = await stat(join(dp, f)).catch(() => null);
              if (st) return { cli: "codex", path: join(dp, f), projDir: null, mtime: st.mtimeMs, size: st.size };
            }
        }
  }
  resolveFail.set(sid, Date.now());
  if (resolveFail.size > 500) resolveFail.delete(resolveFail.keys().next().value);
  return null;
}

async function readSlice(file, from = 0) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    if (from >= size) return { text: "", size, buf: Buffer.alloc(0) };
    const len = size - from;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, from);
    return { text: buf.toString("utf8"), size, buf };
  } finally { await fh.close(); }
}

/* ---------------- claude transcript → events ---------------- */
// Tool families for context composition
const TOOL_FAMILY = (name) => {
  if (!name) return "other";
  if (/^mcp__/.test(name)) return "mcp";
  if (["Bash", "BashOutput", "KillShell"].includes(name)) return "shell";
  if (["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "NotebookRead"].includes(name)) return "files";
  if (["Glob", "Grep", "LS"].includes(name)) return "search";
  if (["WebFetch", "WebSearch"].includes(name)) return "web";
  if (["Agent", "Task", "Workflow"].includes(name)) return "agents";
  return "other";
};

function newState() {
  return {
    offset: 0,
    events: [],            // flattened timeline
    pendingTools: new Map(), // tool_use id → event (awaiting result)
    meta: { title: null, lastPrompt: null, cwd: null, branch: null, model: null,
            version: null, started: null, permissionMode: null, slug: null },
    usageSeries: [],       // {t, ctx, out}
    lastUsage: null,
    firstUsage: null,
    firstUserTok: 0, sawFirstUser: false,
    est: { user: 0, assistant: 0, thinking: 0, attachments: 0,
           shell: 0, files: 0, search: 0, web: 0, mcp: 0, agents: 0, other: 0 },
    toolCounts: {},
    seq: 0,
    partialBuf: null,      // trailing incomplete bytes of a live file (multibyte-safe)
    _resolved: [],         // events mutated during the current feed (result landed)
    full: new Map(),       // event i → uncapped {text|result|input} for the full-history view
    seenUuid: new Map(),   // uuid → event i (compact re-emission dedupe)
    estTurn: { thinking: 0 }, // current-turn thinking (reset each user turn; not retained by API)
  };
}
const keepFull = (st, i, k, v) => {
  if (!v) return;
  const f = st.full.get(i) || {}; f[k] = v; st.full.set(i, f);
};

function pushEvent(st, ev) { ev.i = st.seq++; st.events.push(ev); return ev; }

// Extract `export const meta = {...}` essentials from a Workflow script (best-effort).
function wfMeta(script) {
  if (!script) return null;
  const name = script.match(/name:\s*['"`]([^'"`]+)/)?.[1] || null;
  const phases = [...script.matchAll(/title:\s*['"`]([^'"`]+)/g)].map((m) => m[1]);
  return { name, phases };
}

function parseLines(st, text, fileMtime) {
  // `text` always ends at a newline boundary (feed buffers the torn tail)
  const lines = text.split("\n");
  for (const ln of lines) {
    if (!ln.trim()) continue;
    let j; try { j = JSON.parse(ln); } catch { continue; } // truncated/garbage line
    const t = j.type;
    const ts = j.timestamp ? Date.parse(j.timestamp) : fileMtime;

    if (t === "ai-title") { st.meta.title = j.aiTitle || st.meta.title; continue; }
    if (t === "last-prompt") { st.meta.lastPrompt = j.lastPrompt || st.meta.lastPrompt; continue; }
    if (t === "permission-mode") { st.meta.permissionMode = j.permissionMode; continue; }
    if (t === "summary") { // compact boundary summary
      pushEvent(st, { kind: "compact", ts, text: clip(j.summary, 400) });
      continue;
    }
    if (t === "system") {
      if (j.subtype === "turn_duration")
        pushEvent(st, { kind: "turn-end", ts, durMs: j.durationMs ?? null, msgs: j.messageCount ?? null,
          wfPending: j.pendingWorkflowCount ?? null });
      else if (j.subtype === "compact_boundary") {
        // context is rebuilt from a summary — the prior estimate no longer reflects what's resident
        for (const k in st.est) st.est[k] = 0;
        st.estTurn.thinking = 0;
        pushEvent(st, { kind: "compact", ts, trigger: j.compactMetadata?.trigger || null,
          preTokens: j.compactMetadata?.preTokens ?? null, text: null });
      }
      else if (j.subtype === "api_error")
        pushEvent(st, { kind: "apierror", ts, text: clip(j.error?.message || "api error", 200),
          retryInMs: j.retryInMs ?? null, attempt: j.retryAttempt ?? null, max: j.maxRetries ?? null });
      else if (j.subtype === "model_refusal_fallback")
        pushEvent(st, { kind: "retraction", ts, n: (j.retractedMessageUuids || []).length,
          from: j.originalModel || null, to: j.fallbackModel || null });
      else if (j.subtype === "away_summary")
        pushEvent(st, { kind: "away", ts, text: clip(j.content, 600) });
      continue;
    }
    if (t === "attachment") {
      const a = j.attachment || {};
      const txt = typeof a.content === "string" ? a.content : Array.isArray(a.content) ? a.content.join("\n") : "";
      st.est.attachments += estTok(txt) + estTok(JSON.stringify(a.addedNames || ""));
      if (a.type === "queued_command")
        pushEvent(st, { kind: "queued", ts, text: clip(a.prompt, 280) });
      continue;
    }
    if (t !== "user" && t !== "assistant") continue;

    // compact boundaries re-emit preserved messages under their original uuid — count once
    if (j.uuid) { if (st.seenUuid.has(j.uuid)) continue; st.seenUuid.set(j.uuid, st.seq); }

    if (j.cwd) st.meta.cwd = j.cwd;
    if (j.gitBranch && j.gitBranch !== "HEAD") st.meta.branch = j.gitBranch;
    if (j.version) st.meta.version = j.version;
    if (!st.meta.started && j.timestamp) st.meta.started = j.timestamp;

    const m = j.message || {};
    const content = m.content;

    if (t === "user") {
      // tool results ride on user entries
      let plain = "";
      if (typeof content === "string") plain = content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (typeof b === "string") { plain += b; continue; }
          if (b?.type === "tool_result") {
            const rtxt = blockText(b.content);
            const pend = st.pendingTools.get(b.tool_use_id);
            const tu = j.toolUseResult;
            const struct = tu && typeof tu === "object"
              ? { stdout: clip(tu.stdout, 500), stderr: clip(tu.stderr, 300), interrupted: tu.interrupted ?? null }
              : null;
            if (pend) {
              pend.result = {
                preview: clip(rtxt, 700), isError: !!b.is_error,
                chars: rtxt.length, struct,
              };
              if (rtxt.length > 700) keepFull(st, pend.i, "result", rtxt.slice(0, 400_000));
              if (tu && typeof tu === "object" && (tu.stdout || tu.stderr))
                keepFull(st, pend.i, "stdio", clip((tu.stdout || "") + (tu.stderr ? "\n--- stderr ---\n" + tu.stderr : ""), 400_000));
              pend.durMs = ts && pend.ts ? Math.max(0, ts - pend.ts) : null;
              st.est[TOOL_FAMILY(pend.tool)] += estTok(rtxt);
              st.pendingTools.delete(b.tool_use_id);
              st._resolved.push(pend);
              // workflow run-id: prefer structured toolUseResult, fall back to result text
              if (pend.tool === "Workflow") {
                const rid = (tu && typeof tu === "object" && tu.runId) ||
                            rtxt.match(/Run ID:\s*(wf_[a-z0-9-]+)/)?.[1] ||
                            rtxt.match(/(wf_[a-z0-9-]{6,})/)?.[1];
                if (rid) pend.wfId = rid;
              }
              if (pend.tool === "Agent" && tu && typeof tu === "object" && tu.agentId)
                pend.agentId = tu.agentId;
            } else {
              st.est.other += estTok(rtxt);
            }
          } else if (b?.type === "text") plain += b.text || "";
          else if (b?.type === "image") { plain += "[image]"; st.est.user += 1600; }
        }
      }
      // an interrupt closes every pending tool call of that API message
      if (j.interruptedMessageId || /^\[Request interrupted/.test(plain.trim())) {
        for (const [, pend] of st.pendingTools) {
          pend.interrupted = true;
          pend.durMs = ts && pend.ts ? Math.max(0, ts - pend.ts) : null;
          st._resolved.push(pend);
        }
        st.pendingTools.clear();
        pushEvent(st, { kind: "interrupt", ts });
        continue;
      }
      plain = plain.trim();
      if (plain) {
        if (!st.sawFirstUser) { st.sawFirstUser = true; st.firstUserTok = estTok(plain); }
        st.est.user += estTok(plain);
        // prior-turn reasoning is stripped by the API and not retained in context — at each
        // real user turn, forget all accumulated thinking; the new turn's blocks re-accumulate.
        if (!j.isMeta && !j.isCompactSummary) { st.est.thinking = 0; st.estTurn.thinking = 0; }
        if (j.isCompactSummary) {
          const ev = pushEvent(st, { kind: "summary", ts, text: clip(plain, 1200), chars: plain.length });
          if (plain.length > 1200) keepFull(st, ev.i, "text", plain.slice(0, 400_000));
          continue;
        }
        const isMetaMsg = j.isMeta === true;
        const cmd = plain.match(/<command-name>\s*(\/[\w:-]+)\s*<\/command-name>/)?.[1];
        const artifact = !cmd && /^<(local-command|task-notification|command-message)/.test(plain);
        const noTags = plain.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, (s) => s.length > 240 ? "" : s).trim();
        const cmdArgs = cmd ? (plain.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() || "") : null;
        // a slash command with no (or trivial) args carries no prompt — it's an artifact, not a turn
        const trivialCmd = cmd && cmdArgs.length < 3;
        if (isMetaMsg || artifact || trivialCmd)
          pushEvent(st, { kind: "ghost", ts, text: clip(cmd ? `${cmd} · command` : (noTags || plain), 240) });
        else {
          const body = cmd ? cmdArgs : (noTags || plain);
          const ev = pushEvent(st, { kind: "user", ts, cmd: cmd || null, src: j.promptSource && j.promptSource !== "typed" ? j.promptSource : null,
            text: clip(body, 900), chars: body.length });
          if (body.length > 900) keepFull(st, ev.i, "text", body.slice(0, 400_000));
        }
      }
      continue;
    }

    // assistant
    if (m.model) st.meta.model = m.model;
    let u = m.usage;
    if (u && Array.isArray(u.iterations) && u.iterations.length > 1)
      u = { ...u.iterations[u.iterations.length - 1], output_tokens: u.output_tokens }; // refusal fallback: last iteration is the real context
    if (u && u.input_tokens != null) {
      const ctx = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      if (ctx > 0) {
        if (ctx > 200_000) st.meta.ctxLimit = 1_000_000; // hard evidence of the 1M window; never unlatch
        if (!st.firstUsage) st.firstUsage = { ...u, ctx };
        st.lastUsage = { ...u, ctx };
        const last = st.usageSeries[st.usageSeries.length - 1];
        if (!last || Math.abs(last.ctx - ctx) > 200 || ts - last.t > 30_000)
          st.usageSeries.push({ t: ts, ctx, out: u.output_tokens || 0 });
        if (st.usageSeries.length > 400) st.usageSeries.splice(0, st.usageSeries.length - 400);
      }
    }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "thinking") {
        const txt = (b.thinking || "").trim();
        // sealed reasoning is billed but redacted; signature length is a weak mass signal —
        // clamp it (a signature is multi-KB base64, not token mass) so one heuristic can't dominate.
        const sigTok = !txt && b.signature ? Math.min(Math.round(b.signature.length / 6), 1500) : 0;
        const tkTok = txt ? estTok(txt) : sigTok;
        st.est.thinking += tkTok; st.estTurn.thinking += tkTok;
        const ev = pushEvent(st, { kind: "thinking", ts, sealed: !txt, text: clip(txt, 1400) || null,
          estTok: tkTok, chars: txt.length, sig: b.signature ? b.signature.slice(0, 8) : null });
        if (txt.length > 1400) keepFull(st, ev.i, "text", txt.slice(0, 400_000));
      } else if (b.type === "fallback") {
        pushEvent(st, { kind: "fallback", ts, from: b.from?.model || null, to: b.to?.model || null });
      } else if (b.type === "text") {
        const txt = (b.text || "").trim();
        if (txt) {
          st.est.assistant += estTok(txt);
          const ev = pushEvent(st, { kind: "text", ts, text: clip(txt, 2200), chars: txt.length });
          if (txt.length > 2200) keepFull(st, ev.i, "text", txt.slice(0, 400_000));
        }
      } else if (b.type === "tool_use") {
        st.toolCounts[b.name] = (st.toolCounts[b.name] || 0) + 1;
        const ev = pushEvent(st, {
          kind: "tool", ts, tool: b.name, id: b.tool_use_id || b.id,
          family: TOOL_FAMILY(b.name),
          input: summarizeInput(b.name, b.input),
          result: null, durMs: null,
        });
        if (b.name === "Agent" && b.input) {
          ev.agentDesc = clip(b.input.description || "", 120);
          ev.agentType = b.input.subagent_type || "general-purpose";
          ev.background = !!b.input.run_in_background;
        }
        if (b.name === "Workflow" && b.input) {
          const meta = wfMeta(b.input.script || "");
          ev.wfName = meta?.name || b.input.name || null;
          ev.wfPhases = meta?.phases || [];
        }
        st.pendingTools.set(ev.id, ev);
        const inj = JSON.stringify(b.input || {}, null, 1);
        if (inj.length > 240) keepFull(st, ev.i, "input", inj.slice(0, 200_000));
        // the tool-call input (Write/Edit carry whole files) belongs to the tool's family, not "other"
        st.est[TOOL_FAMILY(b.name)] += estTok(inj);
      }
    }
  }
}

// Compact one-line summary of a tool call's input.
function summarizeInput(name, input) {
  if (!input || typeof input !== "object") return null;
  const pick = (...ks) => { for (const k of ks) if (input[k]) return String(input[k]); return null; };
  let s = null;
  switch (name) {
    case "Bash": s = pick("description") || pick("command"); break;
    case "Read": case "Write": case "Edit": case "MultiEdit": case "NotebookEdit": {
      const fp = pick("file_path", "notebook_path");
      if (fp) s = fp.split("/").pop(); // basename — the tail is what matters; ellipsis must not eat it
      break;
    }
    case "Glob": case "Grep": s = pick("pattern"); break;
    case "WebFetch": case "WebSearch": s = pick("url", "query"); break;
    case "Agent": s = pick("description"); break;
    case "Workflow": s = pick("name") || "inline script"; break;
    case "Skill": s = pick("skill"); break;
    case "TodoWrite": s = Array.isArray(input.todos) ? input.todos.length + " todos" : null; break;
    default: s = pick("description", "prompt", "query", "file_path", "command", "pattern", "url");
  }
  if (!s) { const j = JSON.stringify(input); s = j === "{}" ? null : j; }
  return clip(s, 220);
}

/* ---------------- context composition ---------------- */
function composition(st, cli) {
  const lu = st.lastUsage;
  if (!lu) return null;
  const measured = lu.ctx;
  const limit = st.meta.ctxLimit || (measured > 190_000 ? 1_000_000 : 200_000);
  // fixed prefix ≈ first turn's full prompt minus the first user message
  const fu = st.firstUsage;
  const firstCtx = fu ? fu.ctx : 0;
  const prefix = Math.max(0, Math.min(measured, firstCtx - st.firstUserTok));
  const e = st.est;
  const buckets = [
    ["prefix", "system & tools", prefix, false],
    ["user", "user messages", e.user, true],
    ["assistant", "assistant text", e.assistant, true],
    ["thinking", "reasoning", e.thinking, true],
    ["shell", "shell output", e.shell, true],
    ["files", "file reads/edits", e.files, true],
    ["search", "search results", e.search, true],
    ["web", "web content", e.web, true],
    ["mcp", "mcp tools", e.mcp, true],
    ["agents", "agents & workflows", e.agents, true],
    ["attachments", "reminders & hooks", e.attachments, true],
    ["other", "other", e.other, true],
  ];
  const estSum = buckets.filter((b) => b[3]).reduce((s, b) => s + b[2], 0);
  const room = Math.max(0, measured - prefix);
  const scale = estSum > 0 ? room / estSum : 0;
  const segs = buckets
    .map(([key, label, v, est]) => ({ key, label, tokens: Math.round(est ? v * scale : v), estimated: est }))
    .filter((s) => s.tokens > Math.max(200, measured * 0.002));
  // make segments sum exactly to measured
  const drift = measured - segs.reduce((s, x) => s + x.tokens, 0);
  if (segs.length && Math.abs(drift) > 0) segs[segs.length - 1].tokens += drift;
  return {
    measured, limit, pct: Math.min(100, +(measured / limit * 100).toFixed(1)),
    compactAt: Math.round(limit * 0.92),
    segments: segs,
    free: Math.max(0, limit - measured),
    lastTurn: { input: lu.input_tokens || 0, cacheRead: lu.cache_read_input_tokens || 0,
                cacheCreate: lu.cache_creation_input_tokens || 0, output: lu.output_tokens || 0 },
    basis: cli === "claude" ? "measured total from API usage; split estimated from transcript (~4 chars/token), scaled to fit" : "rollout totals",
  };
}

/* ---------------- subagents & workflows ---------------- */
const liteCache = new Map(); // path → {size, info} — rescanned every ~5s, so cache by size
async function liteAgentInfo(path) {
  // cheap parse of a subagent transcript. Lines can be 90KB+ (whole prompts in one
  // line), so partial reads cut JSON mid-line — read the whole file, tail-capped.
  const st0 = await stat(path).catch(() => null);
  if (!st0) return null;
  const hit = liteCache.get(path);
  if (hit && hit.size === st0.size)
    return { ...hit.info, mtime: st0.mtimeMs, running: Date.now() - st0.mtimeMs < 60_000 };
  const CAP = 4_000_000;
  const { text } = await readSlice(path, Math.max(0, st0.size - CAP));
  let prompt = null, model = null, ctx = 0, tools = 0, lastText = null;
  const lines = text.split("\n").filter(Boolean);
  for (const ln of lines) {
    let j; try { j = JSON.parse(ln); } catch { continue; }
    if (!prompt && j.type === "user") {
      const txt = blockText(j.message?.content).trim();
      if (txt && !txt.startsWith("<tool_result")) prompt = clip(txt.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim(), 300);
    }
    if (j.message?.model) model = j.message.model;
    const u = j.message?.usage;
    if (u && u.input_tokens != null) {
      const c = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      if (c) ctx = c;
    }
    if (j.type === "assistant" && Array.isArray(j.message?.content)) {
      for (const b of j.message.content) {
        if (b?.type === "tool_use") tools++;
        else if (b?.type === "text" && (b.text || "").trim()) lastText = clip(b.text.trim(), 240);
      }
    }
  }
  const info = {
    id: basename(path, ".jsonl").replace(/^agent-/, ""),
    prompt, model: model ? model.replace("claude-", "") : null,
    ctx, tools, size: st0.size, lastText,
  };
  liteCache.set(path, { size: st0.size, info });
  if (liteCache.size > 600) liteCache.delete(liteCache.keys().next().value);
  return { ...info, mtime: st0.mtimeMs, running: Date.now() - st0.mtimeMs < 60_000 };
}

export async function scanSubagents(projDir, sid) {
  const base = join(projDir, sid, "subagents");
  const out = { direct: [], workflows: [] };
  const readMeta = async (dir, id) => {
    try { return JSON.parse(await readFile(join(dir, `agent-${id}.meta.json`), "utf8")); } catch { return null; }
  };
  const entries = await readdir(base).catch(() => []);
  for (const e of entries) {
    if (e.startsWith("agent-") && e.endsWith(".jsonl")) {
      const info = await liteAgentInfo(join(base, e));
      if (info) {
        const meta = await readMeta(base, info.id);
        if (meta) { info.toolUseId = meta.toolUseId || null; info.agentType = meta.agentType || null; info.desc = clip(meta.description, 120); }
        out.direct.push(info);
      }
    } else if (e === "workflows") {
      for (const wf of await readdir(join(base, "workflows")).catch(() => [])) {
        const wdir = join(base, "workflows", wf);
        const agents = [];
        let journal = { started: 0, results: 0 };
        for (const f of await readdir(wdir).catch(() => [])) {
          if (f.startsWith("agent-") && f.endsWith(".jsonl")) {
            const info = await liteAgentInfo(join(wdir, f));
            if (info) agents.push(info);
          } else if (f === "journal.jsonl") {
            try {
              const txt = await readFile(join(wdir, f), "utf8");
              for (const ln of txt.split("\n")) {
                if (!ln.trim()) continue;
                let j; try { j = JSON.parse(ln); } catch { continue; }
                if (j.type === "started") journal.started++;
                else if (j.type === "result") journal.results++;
              }
            } catch {}
          }
        }
        agents.sort((a, b) => b.mtime - a.mtime);
        out.workflows.push({ id: wf, agents, journal,
          mtime: agents.length ? Math.max(...agents.map((a) => a.mtime)) : 0,
          running: agents.some((a) => a.running) });
      }
    }
  }
  out.direct.sort((a, b) => b.mtime - a.mtime);
  out.workflows.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/* ---------------- codex rollout → events (degraded but useful) ---------------- */
function parseCodexLines(st, text, fileMtime) {
  const lines = text.split("\n");
  for (const ln of lines) {
    if (!ln.trim()) continue;
    let j; try { j = JSON.parse(ln); } catch { continue; }
    const p = j.payload || j;
    const t = p.type || j.type;
    const ts = j.timestamp ? Date.parse(j.timestamp) : fileMtime;
    if (t === "session_meta" || t === "turn_context") {
      if (p.cwd) st.meta.cwd = p.cwd;
      if (p.model) st.meta.model = p.model;
      if (!st.meta.started && j.timestamp) st.meta.started = j.timestamp;
      continue;
    }
    if (t === "event_msg" && p.payload?.type === "token_count") {
      const i = p.payload.info?.last_token_usage || p.payload.info?.total_token_usage;
      const cw = p.payload.info?.model_context_window;
      if (cw) st.meta.ctxLimit = cw; // codex reports the real window
      if (i) { st.lastUsage = { ctx: i.input_tokens || 0, output_tokens: i.output_tokens || 0,
        input_tokens: i.input_tokens || 0, cache_read_input_tokens: i.cached_input_tokens || 0, cache_creation_input_tokens: 0 };
        st.usageSeries.push({ t: ts, ctx: i.input_tokens || 0, out: i.output_tokens || 0 });
        if (st.usageSeries.length > 400) st.usageSeries.splice(0, 200); }
      continue;
    }
    if (t !== "response_item") continue;
    const it = p.payload || p.item || {};
    const k = it.type;
    if (k === "message") {
      const txt = (Array.isArray(it.content) ? it.content.map((c) => c.text || "").join("") : it.content || "").trim();
      if (!txt) continue;
      if (it.role === "user") { st.est.user += estTok(txt); pushEvent(st, { kind: "user", ts, text: clip(txt, 900), cmd: null }); }
      else { st.est.assistant += estTok(txt); pushEvent(st, { kind: "text", ts, text: clip(txt, 2200), chars: txt.length }); }
    } else if (k === "reasoning") {
      const txt = (it.summary || []).map((s) => s.text || "").join("\n").trim();
      st.est.thinking += estTok(txt);
      pushEvent(st, { kind: "thinking", ts, sealed: !txt, text: clip(txt, 1400) || null });
    } else if (k === "function_call" || k === "local_shell_call" || k === "custom_tool_call") {
      const name = it.name || (k === "local_shell_call" ? "shell" : "tool");
      let inp = it.arguments || it.input || "";
      try { const ji = JSON.parse(inp); inp = ji.command ? (Array.isArray(ji.command) ? ji.command.join(" ") : ji.command) : inp; } catch {}
      st.toolCounts[name] = (st.toolCounts[name] || 0) + 1;
      const ev = pushEvent(st, { kind: "tool", ts, tool: name, id: it.call_id || it.id,
        family: name === "shell" || /shell|exec/.test(name) ? "shell" : "other",
        input: clip(typeof inp === "string" ? inp : JSON.stringify(inp), 220), result: null, durMs: null });
      st.pendingTools.set(ev.id, ev);
    } else if (k === "function_call_output" || k === "custom_tool_call_output") {
      const pend = st.pendingTools.get(it.call_id);
      const txt = typeof it.output === "string" ? it.output : JSON.stringify(it.output || "");
      if (pend) {
        pend.result = { preview: clip(txt, 700), isError: false, chars: (txt || "").length, struct: null };
        pend.durMs = ts && pend.ts ? Math.max(0, ts - pend.ts) : null;
        st.pendingTools.delete(it.call_id);
        st._resolved.push(pend);
        st.est.shell += estTok(txt);
      } else st.est.other += estTok(txt);
    }
  }
}

/* ---------------- 5h-window spend (per-session share of the rate-limit meter) ----------------
   The plugin exposes only percentages, so absolute limits are unknown. We compute each
   session's weighted token spend inside the current 5h window and apportion the account's
   measured 5h% across sessions by spend share. Estimated — always typeset with ‡. */
const W_IN = 1, W_CACHE_W = 1.25, W_CACHE_R = 0.1, W_OUT = 5;
const spendCache = new Map(); // path → {size, spend, ids:Set}  (incremental per file)

async function fileWindowSpend(path, windowStart) {
  const st0 = await stat(path).catch(() => null);
  if (!st0) return 0;
  let c = spendCache.get(path);
  if (c && c.size === st0.size && c.winStart === windowStart) return c.spend;
  // (re)scan whole file for this window — ~10ms/2.5MB, cached by (size, window)
  const w = (u) => (u.input_tokens || 0) * W_IN + (u.cache_creation_input_tokens || 0) * W_CACHE_W +
                   (u.cache_read_input_tokens || 0) * W_CACHE_R + (u.output_tokens || 0) * W_OUT;
  let spend = 0;
  const byId = new Map(); // one API message = N entries; the FINAL entry has the real usage
  try {
    const { text } = await readSlice(path, 0);
    for (const ln of text.split("\n")) {
      if (!ln.includes('"usage"')) continue;
      let j; try { j = JSON.parse(ln); } catch { continue; }
      const ts = j.timestamp ? Date.parse(j.timestamp) : 0;
      if (ts < windowStart) continue;
      const u = j.message?.usage;
      if (!u || u.input_tokens == null) continue;
      const id = j.message?.id;
      if (id) { const prev = byId.get(id); if (!prev || j.message.stop_reason != null) byId.set(id, u); }
      else spend += w(u);
    }
    for (const u of byId.values()) spend += w(u);
  } catch {}
  spendCache.set(path, { size: st0.size, spend, winStart: windowStart });
  if (spendCache.size > 300) spendCache.delete(spendCache.keys().next().value);
  return spend;
}

export async function windowSpend(sid, fiveHourResetIso) {
  const reset = fiveHourResetIso ? Date.parse(fiveHourResetIso) : Date.now();
  const windowStart = reset - 5 * 3600_000;
  const dirs = await readdir(PROJ).catch(() => []);
  let session = 0, all = 0;
  for (const d of dirs) {
    const dp = join(PROJ, d);
    for (const f of await readdir(dp).catch(() => [])) {
      if (!f.endsWith(".jsonl")) continue;
      const fp = join(dp, f);
      const st0 = await stat(fp).catch(() => null);
      if (!st0 || st0.mtimeMs < windowStart) continue; // untouched this window
      const sp = await fileWindowSpend(fp, windowStart);
      all += sp;
      if (f === sid + ".jsonl") session += sp;
      // subagent spend belongs to its parent session
      if (st0.size === 0) continue;
    }
    // subagents dirs of window-active sessions
    for (const sess of await readdir(dp).catch(() => [])) {
      if (!sess.match(/^[0-9a-f-]{36}$/)) continue;
      const sub = join(dp, sess, "subagents");
      const stack = [sub];
      while (stack.length) {
        const cur = stack.pop();
        for (const f of await readdir(cur).catch(() => [])) {
          const fp = join(cur, f);
          if (f === "workflows") { stack.push(fp); continue; }
          if (f.startsWith("wf_")) { stack.push(fp); continue; }
          if (!f.endsWith(".jsonl") || f === "journal.jsonl") continue;
          const st0 = await stat(fp).catch(() => null);
          if (!st0 || st0.mtimeMs < windowStart) continue;
          const sp = await fileWindowSpend(fp, windowStart);
          all += sp;
          if (sess === sid) session += sp;
        }
      }
    }
  }
  return { windowStart, session: Math.round(session), all: Math.round(all),
           share: all > 0 ? session / all : 0 };
}

/* ---------------- public API: full + incremental parse ---------------- */
export function createParser(cli) {
  const st = newState();
  return {
    state: st,
    async feed(path, fileMtime) {
      const { buf, size } = await readSlice(path, st.offset);
      if (!buf.length && (!st.partialBuf || !st.partialBuf.length)) return { grew: false, newEvents: [], updatedEvents: [] };
      // prepend the raw (possibly multibyte-torn) tail from the previous read, then split
      // on the LAST newline byte so we only decode complete lines — never mid-character.
      const raw = st.partialBuf?.length ? Buffer.concat([st.partialBuf, buf]) : buf;
      const nl = raw.lastIndexOf(0x0a);
      const completeText = nl === -1 ? "" : raw.subarray(0, nl + 1).toString("utf8");
      st.partialBuf = nl === -1 ? raw : (nl + 1 < raw.length ? raw.subarray(nl + 1) : null);
      st.offset = size; // everything to `size` is consumed; the incomplete tail lives in partialBuf
      if (!completeText) return { grew: false, newEvents: [], updatedEvents: [] };
      const before = st.events.length;
      st._resolved = [];
      (cli === "codex" ? parseCodexLines : parseLines)(st, completeText, fileMtime || Date.now());
      const updatedEvents = st._resolved.filter((e) => e.i < before);
      return { grew: true, newEvents: st.events.slice(before), updatedEvents };
    },
    full(i) { return st.full.get(i) || null; },
    model(cli2) {
      const c = cli2 || cli;
      return {
        meta: st.meta,
        composition: composition(st, c),
        usageSeries: st.usageSeries,
        toolCounts: st.toolCounts,
        // mark still-pending tools as running
        events: st.events,
        pending: [...st.pendingTools.keys()],
      };
    },
  };
}
