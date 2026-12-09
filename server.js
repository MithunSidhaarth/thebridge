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
const PERMISSION_MODES = ["plan", "default", "acceptEdits", "bypassPermissions"];
const DEFAULT_PERMISSION_MODE = "plan"; // read-only: remote prompts cannot edit files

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
  };
  const cfgPath = path.join(__dirname, "config.json");
  if (fs.existsSync(cfgPath)) {
    try {
      const file = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (file.token && !process.env.BRIDGE_TOKEN) cfg.token = file.token;
      if (file.port && !process.env.BRIDGE_PORT) cfg.port = file.port;
      if (Array.isArray(file.roots) && file.roots.length && !process.env.BRIDGE_ROOTS)
        cfg.roots = file.roots.map((r) => r.replace(/^~/, os.homedir()));
      if (file.timeoutMs && !process.env.BRIDGE_TIMEOUT_MS) cfg.timeoutMs = file.timeoutMs;
      if (file.permissionMode && !process.env.BRIDGE_PERMISSION_MODE) cfg.permissionMode = file.permissionMode;
      if (Array.isArray(file.allowedTools) && file.allowedTools.length && !process.env.BRIDGE_ALLOWED_TOOLS)
        cfg.allowedTools = file.allowedTools;
    } catch (e) {
      console.error("config.json is not valid JSON:", e.message);
      process.exit(1);
    }
  }
  if (!PERMISSION_MODES.includes(cfg.permissionMode)) {
    console.error(`permissionMode must be one of: ${PERMISSION_MODES.join(", ")}`);
    process.exit(1);
  }
  return cfg;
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
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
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

function summarizeSession(cfg, projectSlug, file) {
  const id = path.basename(file, ".jsonl");
  const stat = fs.statSync(file);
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
    updatedAt: stat.mtime.toISOString(),
  };
}

function listSessions(cfg, projectFilter) {
  const dir = projectsDir(cfg);
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const slug of fs.readdirSync(dir)) {
    const pdir = path.join(dir, slug);
    if (!fs.statSync(pdir).isDirectory()) continue;
    if (projectFilter && !slug.includes(projectFilter)) continue;
    for (const f of fs.readdirSync(pdir)) {
      if (!f.endsWith(".jsonl")) continue;
      const s = summarizeSession(cfg, slug, path.join(pdir, f));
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
      const s = summarizeSession(cfg, slug, file);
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
    const child = spawn(cfg.claudeBin, args, {
      cwd,
      env: process.env,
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
          raw: undefined,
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
  const args = claudeArgs(cfg, ["-p", prompt, "--output-format", "json"]);
  const r = await runClaude(cfg, args, dir);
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
  if (!dir || !fs.existsSync(dir)) dir = path.resolve(cfg.roots[0].replace(/^~/, os.homedir()));
  sessionLocks.add(sessionId);
  try {
    const args = claudeArgs(cfg, ["--resume", sessionId, "-p", prompt, "--output-format", "json"]);
    const r = await runClaude(cfg, args, dir);
    if (!r.ok) return { status: r.status, obj: { error: r.error, stderr: r.stderr } };
    return {
      status: 200,
      obj: { sessionId: r.sessionId || sessionId, result: r.result, durationMs: r.durationMs, costUsd: r.costUsd },
    };
  } finally {
    sessionLocks.delete(sessionId);
  }
}

// ---------- File browsing (read-only, confined to cfg.roots) ----------

function resolveUnderRoots(cfg, p) {
  if (!p || typeof p !== "string") return null;
  const abs = path.resolve(p.replace(/^~/, os.homedir()));
  for (const root of cfg.roots) {
    const r = path.resolve(root.replace(/^~/, os.homedir()));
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
        size: e.isFile() ? fs.statSync(path.join(abs, e.name)).size : null,
      }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { status: 200, obj: { path: abs, type: "dir", entries } };
  }
  const max = Number(url.searchParams.get("maxBytes") || 200 * 1024);
  const fd = fs.openSync(abs, "r");
  const buf = Buffer.alloc(Math.min(max, stat.size));
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  return {
    status: 200,
    obj: {
      path: abs,
      type: "file",
      size: stat.size,
      truncated: stat.size > buf.length,
      content: buf.toString("utf8"),
    },
  };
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
        const body = JSON.parse((await readBody(req)) || "{}");
        const r = await promptNewSession(cfg, body);
        return json(res, r.status, r.obj);
      }
      const promptMatch = /^\/sessions\/([^/]+)\/prompt$/.exec(url.pathname);
      if (req.method === "POST" && promptMatch) {
        const body = JSON.parse((await readBody(req)) || "{}");
        const r = await promptExistingSession(cfg, promptMatch[1], body);
        return json(res, r.status, r.obj);
      }
      if (req.method === "GET" && url.pathname === "/files") {
        const r = handleFiles(cfg, url);
        return json(res, r.status, r.obj);
      }
      return json(res, 404, { error: "unknown route" });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  });
}

if (require.main === module) {
  const cfg = loadConfig();
  if (!cfg.token) {
    console.error("No token set. Copy config.example.json to config.json and set a token,");
    console.error("or export BRIDGE_TOKEN.");
    process.exit(1);
  }
  const server = createServer(cfg);
  server.listen(cfg.port, "127.0.0.1", () => {
    console.log(`claude-bridge listening on http://127.0.0.1:${cfg.port}`);
    console.log("Expose it with: cloudflared tunnel --url http://127.0.0.1:" + cfg.port);
  });
}

module.exports = { createServer, loadConfig, listSessions, readSessionMessages, resolveUnderRoots };
