#!/usr/bin/env node
/**
 * thebridge — a tiny local HTTP server that wraps headless Claude Code
 * so a remote assistant can list sessions, read replies, browse project
 * files, start new sessions and send prompts into existing ones.
 *
 * Zero dependencies. Node 18+.
 *
 * Auth: every request needs `Authorization: Bearer <token>`.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const crypto = require("crypto");

const DEFAULT_PORT = 4173;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // Claude prompts can take minutes
const DEFAULT_MAX_CONCURRENT = 4; // cap simultaneous claude processes
const PERMISSION_MODES = ["plan", "default", "acceptEdits", "bypassPermissions"];
const DEFAULT_PERMISSION_MODE = "plan"; // read-only: remote prompts cannot edit files

// Expand a leading "~" (only "~" or "~/...") to the home directory.
function expandHome(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function die(msg) {
  console.error(msg);
  process.exit(1);
}

function loadConfig() {
  const cfg = {
    token: process.env.BRIDGE_TOKEN || "",
    port: Number(process.env.BRIDGE_PORT || DEFAULT_PORT),
    roots: process.env.BRIDGE_ROOTS
      ? process.env.BRIDGE_ROOTS.split(",").map((s) => s.trim()).filter(Boolean)
      : [os.homedir()],
    claudeHome: process.env.CLAUDE_HOME || path.join(os.homedir(), ".claude"),
    claudeBin: process.env.CLAUDE_BIN || "claude",
    timeoutMs: Number(process.env.BRIDGE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
    permissionMode: process.env.BRIDGE_PERMISSION_MODE || DEFAULT_PERMISSION_MODE,
    allowedTools: process.env.BRIDGE_ALLOWED_TOOLS
      ? process.env.BRIDGE_ALLOWED_TOOLS.split(",").map((s) => s.trim()).filter(Boolean)
      : null,
    maxConcurrent: Number(process.env.BRIDGE_MAX_CONCURRENT || DEFAULT_MAX_CONCURRENT),
    tunnel: /^(1|true|yes|on)$/i.test(process.env.BRIDGE_TUNNEL || ""),
    tunnelBin: process.env.TUNNEL_BIN || "cloudflared",
  };
  const cfgPath = path.join(__dirname, "config.json");
  if (fs.existsSync(cfgPath)) {
    let file;
    try {
      file = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch (e) {
      die("config.json is not valid JSON: " + e.message);
    }
    if (file.token && !process.env.BRIDGE_TOKEN) cfg.token = file.token;
    if (file.port != null && !process.env.BRIDGE_PORT) cfg.port = Number(file.port);
    if (Array.isArray(file.roots) && file.roots.length && !process.env.BRIDGE_ROOTS)
      cfg.roots = file.roots;
    if (file.timeoutMs != null && !process.env.BRIDGE_TIMEOUT_MS) cfg.timeoutMs = Number(file.timeoutMs);
    if (file.permissionMode && !process.env.BRIDGE_PERMISSION_MODE) cfg.permissionMode = file.permissionMode;
    if (Array.isArray(file.allowedTools) && file.allowedTools.length && !process.env.BRIDGE_ALLOWED_TOOLS)
      cfg.allowedTools = file.allowedTools;
    if (file.maxConcurrent != null && !process.env.BRIDGE_MAX_CONCURRENT)
      cfg.maxConcurrent = Number(file.maxConcurrent);
    if (file.tunnel != null && !process.env.BRIDGE_TUNNEL) cfg.tunnel = !!file.tunnel;
    if (file.tunnelBin && !process.env.TUNNEL_BIN) cfg.tunnelBin = file.tunnelBin;
  }

  // Normalise roots up front so "~", relative paths and the values shown in
  // /health and error messages are all the same absolute paths we enforce.
  cfg.roots = cfg.roots.map((r) => String(r).trim()).filter(Boolean).map((r) => path.resolve(expandHome(r)));

  // Validate: a bad value here should fail loudly at startup, not produce a
  // server that silently times out every prompt or exposes nothing.
  if (!cfg.roots.length) die("roots is empty: set at least one allowed folder");
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535)
    die(`port must be an integer 0-65535, got: ${cfg.port}`);
  if (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0)
    die(`timeoutMs must be a positive number, got: ${cfg.timeoutMs}`);
  if (!Number.isInteger(cfg.maxConcurrent) || cfg.maxConcurrent < 1)
    die(`maxConcurrent must be an integer >= 1, got: ${cfg.maxConcurrent}`);
  if (!PERMISSION_MODES.includes(cfg.permissionMode))
    die(`permissionMode must be one of: ${PERMISSION_MODES.join(", ")}`);
  return cfg;
}

function generateToken() {
  return crypto.randomBytes(24).toString("hex");
}

// First-run bootstrap: write a config.json with a fresh random token and a
// single, safe default root (a `workspace/` folder next to the server) so the
// very first `node server.js` just works, with no file to edit by hand.
function writeInitialConfig(dir) {
  const configPath = path.join(dir, "config.json");
  const root = path.join(dir, "workspace");
  fs.mkdirSync(root, { recursive: true });
  const token = generateToken();
  const config = {
    token,
    port: DEFAULT_PORT,
    roots: [root],
    permissionMode: DEFAULT_PERMISSION_MODE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxConcurrent: DEFAULT_MAX_CONCURRENT,
    tunnel: false,
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  return { configPath, token, root };
}

function json(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on("data", (c) => {
      if (done) return; // over limit: keep draining the socket, discard the rest
      size += c.length;
      if (size > limit) {
        done = true;
        reject(new Error("body too large"));
        return; // do NOT destroy the socket, or the error response can't be sent
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (e) => {
      if (!done) reject(e);
    });
  });
}

// Read and JSON-parse a request body, mapping the two failure modes to proper
// HTTP statuses (413 too large, 400 malformed) instead of a blanket 500.
async function readJsonBody(req) {
  let raw;
  try {
    raw = await readBody(req);
  } catch {
    const err = new Error("request body too large");
    err.httpStatus = 413;
    throw err;
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("invalid JSON body");
    err.httpStatus = 400;
    throw err;
  }
}

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function authorized(req, token) {
  if (!token) return false;
  const h = req.headers["authorization"] || "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return !!m && timingSafeEqual(m[1].trim(), token);
}

// ---------- Claude Code session store (~/.claude/projects/<slug>/<id>.jsonl) ----------

function projectsDir(cfg) {
  return path.join(cfg.claudeHome, "projects");
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function parseJsonlFile(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const events = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line));
    } catch {
      /* skip corrupt lines */
    }
  }
  return events;
}

function summarizeSession(projectSlug, file) {
  const id = path.basename(file, ".jsonl");
  let mtime = null;
  try {
    mtime = fs.statSync(file).mtime.toISOString();
  } catch {
    /* file vanished mid-scan */
  }
  let summary = null;
  let firstPrompt = null;
  let messageCount = 0;
  let cwd = null;
  try {
    for (const ev of parseJsonlFile(file)) {
      if (!summary && ev.type === "summary" && ev.summary) summary = ev.summary;
      if (!cwd && ev.cwd) cwd = ev.cwd;
      if (ev.type === "user" || ev.type === "assistant") {
        messageCount++;
        if (!firstPrompt && ev.type === "user" && ev.message) {
          const t = extractText(ev.message.content).trim();
          // skip tool-result-only user turns
          if (t) firstPrompt = t.slice(0, 200);
        }
      }
    }
  } catch {
    /* unreadable file, still list it */
  }
  return {
    id,
    project: projectSlug,
    cwd,
    summary,
    firstPrompt,
    messageCount,
    updatedAt: mtime,
  };
}

function listSessions(cfg, projectFilter) {
  const dir = projectsDir(cfg);
  const out = [];
  let slugs;
  try {
    slugs = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // no projects dir yet
  }
  for (const slugEnt of slugs) {
    if (!slugEnt.isDirectory()) continue;
    const slug = slugEnt.name;
    if (projectFilter && !slug.includes(projectFilter)) continue;
    const pdir = path.join(dir, slug);
    let files;
    try {
      files = fs.readdirSync(pdir);
    } catch {
      continue; // removed between listing and reading
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const s = summarizeSession(slug, path.join(pdir, f));
      // only sessions whose project folder is inside the allowed roots
      if (s.cwd && isUnderRoots(cfg, s.cwd)) out.push(s);
    }
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return out;
}

function findSessionFile(cfg, sessionId, projectFilter) {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return null;
  const dir = projectsDir(cfg);
  if (!fs.existsSync(dir)) return null;
  for (const slug of fs.readdirSync(dir)) {
    if (projectFilter && !slug.includes(projectFilter)) continue;
    const file = path.join(dir, slug, sessionId + ".jsonl");
    if (fs.existsSync(file)) {
      const s = summarizeSession(slug, file);
      // refuse sessions outside the allowed roots
      if (!s.cwd || !isUnderRoots(cfg, s.cwd)) return null;
      return { file, project: slug, cwd: s.cwd };
    }
  }
  return null;
}

function readSessionMessages(cfg, sessionId, projectFilter, limit) {
  const found = findSessionFile(cfg, sessionId, projectFilter);
  if (!found) return null;
  const events = parseJsonlFile(found.file);
  const messages = [];
  for (const ev of events) {
    if (ev.type !== "user" && ev.type !== "assistant") continue;
    const role = ev.type;
    const text = ev.message ? extractText(ev.message.content) : "";
    if (!text.trim()) continue; // skip tool-only turns
    messages.push({
      role,
      text,
      timestamp: ev.timestamp || null,
      uuid: ev.uuid || null,
    });
  }
  const trimmed = limit && messages.length > limit ? messages.slice(-limit) : messages;
  return { id: sessionId, project: found.project, count: messages.length, messages: trimmed };
}

// ---------- Headless Claude Code invocations ----------

const sessionLocks = new Set();
let inFlight = 0; // number of claude processes currently running

// Every remote prompt runs with explicit permission flags. The default is
// plan mode (read-only); loosening it is a deliberate config change.
function claudeArgs(cfg, base) {
  const args = [...base, "--permission-mode", cfg.permissionMode || DEFAULT_PERMISSION_MODE];
  if (Array.isArray(cfg.allowedTools) && cfg.allowedTools.length)
    args.push("--allowedTools", cfg.allowedTools.join(" "));
  return args;
}

function runClaude(cfg, args, cwd) {
  return new Promise((resolve) => {
    // Don't leak the bridge's own secrets into the claude child process.
    const childEnv = { ...process.env };
    delete childEnv.BRIDGE_TOKEN;
    const child = spawn(cfg.claudeBin, args, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ ok: false, status: 504, error: "claude timed out", stderr: err.slice(-2000) });
    }, cfg.timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        status: 502,
        error: `could not run "${cfg.claudeBin}": ${e.message}. Is Claude Code installed and on PATH?`,
        stderr: err.slice(-2000),
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ ok: false, status: 502, error: `claude exited with code ${code}`, stderr: err.slice(-2000) });
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(out.trim());
      } catch {
        /* fall through: return raw stdout */
      }
      if (parsed && typeof parsed === "object") {
        resolve({
          ok: !parsed.is_error,
          status: parsed.is_error ? 502 : 200,
          sessionId: parsed.session_id || null,
          result: parsed.result != null ? parsed.result : out.trim(),
          durationMs: parsed.duration_ms || null,
          costUsd: parsed.total_cost_usd != null ? parsed.total_cost_usd : null,
        });
      } else {
        resolve({ ok: true, status: 200, sessionId: null, result: out.trim() });
      }
    });
  });
}

async function promptNewSession(cfg, body) {
  const { cwd, prompt } = body || {};
  if (!prompt || typeof prompt !== "string") return { status: 400, obj: { error: "missing prompt" } };
  if (!cwd || typeof cwd !== "string")
    return { status: 400, obj: { error: "missing cwd: prompts only run inside the allowed roots" } };
  const dir = resolveUnderRoots(cfg, cwd);
  if (!dir) return { status: 403, obj: { error: "cwd is outside the allowed roots", roots: cfg.roots } };
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
    return { status: 400, obj: { error: `cwd does not exist: ${dir}` } };
  if (inFlight >= cfg.maxConcurrent)
    return { status: 429, obj: { error: "server busy: too many prompts running, retry shortly" } };
  const args = claudeArgs(cfg, ["-p", prompt, "--output-format", "json"]);
  inFlight++;
  let r;
  try {
    r = await runClaude(cfg, args, dir);
  } finally {
    inFlight--;
  }
  if (!r.ok) return { status: r.status, obj: { error: r.error, stderr: r.stderr } };
  return {
    status: 200,
    obj: { sessionId: r.sessionId, cwd: dir, result: r.result, durationMs: r.durationMs, costUsd: r.costUsd },
  };
}

async function promptExistingSession(cfg, sessionId, body) {
  const { prompt, cwd } = body || {};
  if (!prompt || typeof prompt !== "string") return { status: 400, obj: { error: "missing prompt" } };
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return { status: 400, obj: { error: "bad session id" } };
  if (sessionLocks.has(sessionId))
    return { status: 409, obj: { error: "a prompt is already running for this session, wait for it" } };
  const found = findSessionFile(cfg, sessionId);
  if (!found) return { status: 404, obj: { error: "session not found in the allowed roots" } };
  let dir = found.cwd;
  if (cwd) {
    const d = resolveUnderRoots(cfg, cwd);
    if (!d) return { status: 403, obj: { error: "cwd is outside the allowed roots", roots: cfg.roots } };
    dir = d;
  }
  if (!dir || !fs.existsSync(dir)) dir = realResolve(cfg.roots[0]);
  if (inFlight >= cfg.maxConcurrent)
    return { status: 429, obj: { error: "server busy: too many prompts running, retry shortly" } };
  sessionLocks.add(sessionId);
  inFlight++;
  try {
    const args = claudeArgs(cfg, ["--resume", sessionId, "-p", prompt, "--output-format", "json"]);
    const r = await runClaude(cfg, args, dir);
    if (!r.ok) return { status: r.status, obj: { error: r.error, stderr: r.stderr } };
    return {
      status: 200,
      obj: { sessionId: r.sessionId || sessionId, result: r.result, durationMs: r.durationMs, costUsd: r.costUsd },
    };
  } finally {
    inFlight--;
    sessionLocks.delete(sessionId);
  }
}

// ---------- File browsing (read-only, confined to cfg.roots) ----------

// Resolve real paths where they exist so a symlink inside a root cannot be
// used to point the bridge at a target outside the roots. Non-existent paths
// (e.g. a session's recorded cwd that was since deleted) fall back to a plain
// lexical resolve, which is fine because they are only ever hidden, not served.
function realResolve(p) {
  const abs = path.resolve(expandHome(p));
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function resolveUnderRoots(cfg, p) {
  if (!p || typeof p !== "string") return null;
  const abs = realResolve(p);
  for (const root of cfg.roots) {
    const r = realResolve(root);
    if (abs === r || abs.startsWith(r + path.sep)) return abs;
  }
  return null;
}

function isUnderRoots(cfg, p) {
  return resolveUnderRoots(cfg, p) !== null;
}

function handleFiles(cfg, url) {
  const p = url.searchParams.get("path");
  if (!p) return { status: 400, obj: { error: "missing ?path=" } };
  const abs = resolveUnderRoots(cfg, p);
  if (!abs) return { status: 403, obj: { error: "path is outside the allowed roots", roots: cfg.roots } };
  if (!fs.existsSync(abs)) return { status: 404, obj: { error: "not found", path: abs } };
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    const entries = fs
      .readdirSync(abs, { withFileTypes: true })
      .map((e) => ({
        name: e.name,
        type: e.isDirectory() ? "dir" : "file",
        size: e.isFile() ? safeSize(path.join(abs, e.name)) : null,
      }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { status: 200, obj: { path: abs, type: "dir", entries } };
  }
  if (!stat.isFile()) return { status: 400, obj: { error: "not a regular file", path: abs } };
  const DEFAULT_MAX = 200 * 1024;
  let max = Number(url.searchParams.get("maxBytes"));
  if (!Number.isFinite(max) || max <= 0) max = DEFAULT_MAX;
  const want = Math.min(max, stat.size);
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(abs, "r");
  let read = 0;
  try {
    if (want > 0) read = fs.readSync(fd, buf, 0, want, 0);
  } finally {
    fs.closeSync(fd);
  }
  return {
    status: 200,
    obj: {
      path: abs,
      type: "file",
      size: stat.size,
      truncated: stat.size > read,
      content: buf.slice(0, read).toString("utf8"),
    },
  };
}

function safeSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

// ---------- Tunnel (optional cloudflared quick tunnel) ----------

// Pull the public URL out of cloudflared's log output. Kept pure so it can be
// tested without the binary; cloudflared prints the URL on stderr.
function extractTunnelUrl(text) {
  const m = /https:\/\/[a-z0-9][-a-z0-9]*\.trycloudflare\.com/i.exec(String(text));
  return m ? m[0] : null;
}

// Spawn `cloudflared tunnel --url http://127.0.0.1:<port>`, watch its output for
// the public URL, and call onReady(url) once. Returns the child so the caller
// can kill it on shutdown. Never throws: a missing binary is reported and the
// local server keeps running.
function startTunnel(cfg, onReady) {
  const child = spawn(cfg.tunnelBin, ["tunnel", "--url", `http://127.0.0.1:${cfg.port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let url = null;
  let errored = false;
  const scan = (d) => {
    if (url) return;
    const found = extractTunnelUrl(d);
    if (found) {
      url = found;
      onReady(url);
    }
  };
  child.stdout.on("data", scan);
  child.stderr.on("data", scan);
  child.on("error", (e) => {
    errored = true;
    if (e.code === "ENOENT")
      console.error(
        `tunnel: "${cfg.tunnelBin}" not found. Install cloudflared, or run your own ` +
          `tunnel against http://127.0.0.1:${cfg.port}.`
      );
    else console.error("tunnel error:", e.message);
  });
  child.on("close", (code) => {
    if (!errored && code) console.error(`tunnel exited (code ${code}); the bridge is still listening locally.`);
  });
  return child;
}

// ---------- Server ----------

function createServer(cfg) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (!authorized(req, cfg.token))
        return json(res, 401, { error: "unauthorized: send Authorization: Bearer <token>" });

      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, {
          ok: true,
          claudeHome: cfg.claudeHome,
          roots: cfg.roots,
          permissionMode: cfg.permissionMode || DEFAULT_PERMISSION_MODE,
        });
      }
      if (req.method === "GET" && url.pathname === "/sessions") {
        return json(res, 200, { sessions: listSessions(cfg, url.searchParams.get("project")) });
      }
      const msgMatch = /^\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
      if (req.method === "GET" && msgMatch) {
        const r = readSessionMessages(
          cfg,
          msgMatch[1],
          url.searchParams.get("project"),
          Number(url.searchParams.get("limit") || 0) || null
        );
        if (!r) return json(res, 404, { error: "session not found" });
        return json(res, 200, r);
      }
      if (req.method === "POST" && url.pathname === "/sessions/new") {
        const body = await readJsonBody(req);
        const r = await promptNewSession(cfg, body);
        return json(res, r.status, r.obj);
      }
      const promptMatch = /^\/sessions\/([^/]+)\/prompt$/.exec(url.pathname);
      if (req.method === "POST" && promptMatch) {
        const body = await readJsonBody(req);
        const r = await promptExistingSession(cfg, promptMatch[1], body);
        return json(res, r.status, r.obj);
      }
      if (req.method === "GET" && url.pathname === "/files") {
        const r = handleFiles(cfg, url);
        return json(res, r.status, r.obj);
      }
      return json(res, 404, { error: "unknown route" });
    } catch (e) {
      return json(res, e.httpStatus || 500, { error: e.message });
    }
  });
}

const HELP = `thebridge — put your Claude Code on the network

usage: node server.js [options]

  --tunnel     start a cloudflared tunnel and print the public URL
  --init       write a fresh config.json (random token, safe default root) and exit
  --help, -h   show this help

First run with no config.json and no BRIDGE_TOKEN writes config.json for you.
Config keys and their env overrides are documented in the README.`;

function main(argv) {
  const args = {
    tunnel: argv.includes("--tunnel"),
    init: argv.includes("--init"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
  if (args.help) {
    console.log(HELP);
    return;
  }

  const cfgPath = path.join(__dirname, "config.json");

  if (args.init) {
    if (fs.existsSync(cfgPath)) die(`config.json already exists at ${cfgPath} — not overwriting it`);
    const info = writeInitialConfig(__dirname);
    console.log(`wrote ${info.configPath}`);
    console.log(`token: ${info.token}`);
    console.log(`root:  ${info.root}`);
    console.log("edit roots in config.json to point at your real project, then: node server.js");
    return;
  }

  // Zero-config first run: no config.json and no token in the environment.
  if (!fs.existsSync(cfgPath) && !process.env.BRIDGE_TOKEN) {
    const info = writeInitialConfig(__dirname);
    console.log("first run: wrote config.json with a fresh token.");
    console.log(`token: ${info.token}`);
    console.log(`root:  ${info.root}   (edit roots in config.json to use your own folder)`);
    console.log("");
  }

  const cfg = loadConfig();
  if (args.tunnel) cfg.tunnel = true;
  if (!cfg.token) {
    console.error("No token set. Run `node server.js --init`, or export BRIDGE_TOKEN.");
    process.exit(1);
  }
  const server = createServer(cfg);
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") die(`port ${cfg.port} is already in use`);
    die("server error: " + e.message);
  });

  let tunnelChild = null;
  server.listen(cfg.port, "127.0.0.1", () => {
    console.log(`thebridge listening on http://127.0.0.1:${cfg.port}`);
    console.log(`roots: ${cfg.roots.join(", ")}`);
    console.log(`permission mode: ${cfg.permissionMode}`);
    if (cfg.tunnel) {
      console.log("starting tunnel...");
      tunnelChild = startTunnel(cfg, (url) => {
        console.log("");
        console.log(`public URL: ${url}`);
        console.log(`try it:     curl -H "Authorization: Bearer <token>" ${url}/health`);
      });
    } else {
      console.log("expose it with: cloudflared tunnel --url http://127.0.0.1:" + cfg.port);
      console.log("or set BRIDGE_TUNNEL=1 to start one automatically.");
    }
  });

  // Tear the tunnel and the server down together on Ctrl-C / kill.
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    if (tunnelChild) tunnelChild.kill();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {
  createServer,
  loadConfig,
  listSessions,
  readSessionMessages,
  resolveUnderRoots,
  extractTunnelUrl,
  generateToken,
  writeInitialConfig,
};
