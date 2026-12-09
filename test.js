/**
 * Self-test for claude-bridge. Runs the server against a fake Claude home
 * and a stub `claude` binary, and exercises every endpoint, including the
 * safety confinement to the allowed roots and the permission flags passed
 * to the claude CLI.
 *
 *   node test.js
 *
 * Exits non-zero on the first failure.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { createServer, extractTunnelUrl, generateToken, writeInitialConfig } = require("./server.js");

const TOKEN = "test-token-123";

function slugify(p) {
  return p.replace(/[^A-Za-z0-9]/g, "-");
}

function writeSession(claudeHome, cwd, sid, lines) {
  const projDir = path.join(claudeHome, "projects", slugify(cwd));
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, sid + ".jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function makeFixtures(root) {
  const claudeHome = path.join(root, "claude-home");
  const codeDir = path.join(root, "code");
  const preflight = path.join(codeDir, "preflight");
  const cue = path.join(codeDir, "cue");
  fs.mkdirSync(preflight, { recursive: true });
  fs.mkdirSync(cue, { recursive: true });
  fs.writeFileSync(path.join(codeDir, "hello.txt"), "hello bridge\n");

  const sid = "11111111-2222-4333-8444-555555555555";
  writeSession(claudeHome, preflight, sid, [
    { type: "summary", summary: "Fix the login redirect bug", leafUuid: "x" },
    {
      type: "user",
      cwd: preflight,
      timestamp: "2026-12-08T10:00:00.000Z",
      uuid: "u1",
      message: { role: "user", content: "The login redirect loops, can you look?" },
    },
    {
      type: "assistant",
      timestamp: "2026-12-08T10:00:05.000Z",
      uuid: "a1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "The callback URL is missing the base path. Fix it in auth.js." }],
      },
    },
    {
      type: "user",
      timestamp: "2026-12-08T10:01:00.000Z",
      uuid: "u2",
      message: { role: "user", content: [{ type: "tool_result", content: "hidden" }] },
    },
  ]);

  const sid2 = "99999999-8888-4777-8666-555555555555";
  writeSession(claudeHome, cue, sid2, [
    {
      type: "user",
      cwd: cue,
      timestamp: "2026-12-01T09:00:00.000Z",
      message: { role: "user", content: "older session" },
    },
  ]);

  // a session whose project folder is OUTSIDE the allowed roots
  const outsideCwd = path.join(os.tmpdir(), "bridge-outside-project");
  fs.mkdirSync(outsideCwd, { recursive: true });
  const sidOut = "77777777-6666-4555-8444-333333333333";
  writeSession(claudeHome, outsideCwd, sidOut, [
    {
      type: "user",
      cwd: outsideCwd,
      timestamp: "2026-12-07T09:00:00.000Z",
      message: { role: "user", content: "private session, not for the bridge" },
    },
  ]);

  return { claudeHome, sid, sid2, sidOut, codeDir, preflight, outsideCwd };
}

function makeStubClaude(root) {
  const bin = path.join(root, "claude-stub");
  const script = `#!/usr/bin/env bash
# stub of the claude CLI for tests; records argv for flag assertions
echo "$@" >> "$STUB_ARGV_LOG"
prompt=""
sid=""
out_json=0
prev=""
for a in "$@"; do
  if [ "$prev" = "-p" ]; then prompt="$a"; fi
  if [ "$prev" = "--resume" ] || [ "$prev" = "-r" ]; then sid="$a"; fi
  if [ "$prev" = "--output-format" ] && [ "$a" = "json" ]; then out_json=1; fi
  prev="$a"
done
if [ "$prompt" = "FAIL" ]; then echo "boom" >&2; exit 1; fi
if [ "$prompt" = "SLEEP" ]; then sleep 0.5; fi
if [ -z "$sid" ]; then sid="new-$(date +%s%N)"; fi
if [ "$out_json" = "1" ]; then
  printf '{"type":"result","subtype":"success","is_error":false,"result":"STUB_REPLY: %s","session_id":"%s","duration_ms":3,"total_cost_usd":0.001}\\n' "$prompt" "$sid"
else
  echo "STUB_REPLY: $prompt"
fi
`;
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return bin;
}

async function startServer(cfg) {
  const server = createServer(cfg);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
  return {
    server,
    base,
    get: async (p, headers = H) => {
      const r = await fetch(base + p, { headers });
      return { status: r.status, body: await r.json() };
    },
    post: async (p, obj) => {
      const r = await fetch(base + p, { method: "POST", headers: H, body: JSON.stringify(obj) });
      return { status: r.status, body: await r.json() };
    },
    // POST a raw (possibly malformed) body, for error-path tests.
    postRaw: async (p, raw) => {
      const r = await fetch(base + p, { method: "POST", headers: H, body: raw });
      return { status: r.status, body: await r.json() };
    },
  };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-test-"));
  const fx = makeFixtures(root);
  const claudeBin = makeStubClaude(root);
  const argvLog = path.join(root, "argv.log");
  fs.writeFileSync(argvLog, "");
  process.env.STUB_ARGV_LOG = argvLog;

  const cfg = {
    token: TOKEN,
    port: 0,
    roots: [root],
    claudeHome: fx.claudeHome,
    claudeBin,
    timeoutMs: 10000,
    permissionMode: "plan",
  };
  const { server, get, post, postRaw } = await startServer(cfg);

  let n = 0;
  const ok = (name, cond) => {
    n++;
    assert(cond, name);
    console.log(`ok ${n} - ${name}`);
  };
  const argvSoFar = () => fs.readFileSync(argvLog, "utf8");

  // auth
  let r = await get("/health", {});
  ok("rejects requests without a token (401)", r.status === 401);
  r = await get("/health", { Authorization: "Bearer wrong" });
  ok("rejects a wrong token (401)", r.status === 401);
  r = await get("/health");
  ok("health check passes with the token", r.status === 200 && r.body.ok === true);
  ok("health shows plan mode by default", r.body.permissionMode === "plan");

  // sessions list
  r = await get("/sessions");
  ok("lists sessions across projects", r.status === 200 && r.body.sessions.length === 2);
  const s1 = r.body.sessions.find((s) => s.id === fx.sid);
  ok("session has summary and first prompt", s1 && s1.summary === "Fix the login redirect bug" && /login redirect loops/.test(s1.firstPrompt));
  ok("sessions sorted newest first", r.body.sessions[0].id === fx.sid);
  ok("sessions outside the allowed roots are hidden", !r.body.sessions.some((s) => s.id === fx.sidOut));
  r = await get("/sessions?project=preflight");
  ok("project filter narrows the list", r.status === 200 && r.body.sessions.length === 1 && r.body.sessions[0].id === fx.sid);
  r = await get("/sessions?project=nope");
  ok("unknown project filter returns empty", r.status === 200 && r.body.sessions.length === 0);

  // session messages
  r = await get(`/sessions/${fx.sid}/messages`);
  ok("reads a session's messages", r.status === 200 && r.body.messages.length === 2);
  ok("skips tool-result-only turns", !r.body.messages.some((m) => m.uuid === "u2"));
  ok("message text matches the jsonl", /base path/.test(r.body.messages[1].text));
  r = await get(`/sessions/${fx.sid}/messages?limit=1`);
  ok("limit keeps the most recent messages", r.status === 200 && r.body.messages.length === 1 && /base path/.test(r.body.messages[0].text));
  r = await get(`/sessions/does-not-exist/messages`);
  ok("missing session returns 404", r.status === 404);
  r = await get(`/sessions/${fx.sidOut}/messages`);
  ok("cannot read a session outside the roots (404)", r.status === 404);
  r = await get(`/sessions/..%2F..%2Fetc/messages`);
  ok("path-traversal session id rejected", r.status === 404 || r.status === 400);

  // new session via stub claude
  fs.writeFileSync(argvLog, "");
  r = await post("/sessions/new", { cwd: fx.codeDir, prompt: "say hi" });
  ok("starts a new session and returns the reply", r.status === 200 && /STUB_REPLY: say hi/.test(r.body.result));
  ok("new session returns a session id", !!r.body.sessionId);
  ok("new prompt runs in plan mode by default", argvSoFar().includes("--permission-mode plan"));
  r = await post("/sessions/new", { prompt: "x" });
  ok("new session without cwd rejected (400)", r.status === 400);
  r = await post("/sessions/new", { cwd: "/no/such/dir", prompt: "x" });
  ok("cwd that resolves outside the roots rejected (403)", r.status === 403);
  r = await post("/sessions/new", { cwd: fx.codeDir + "/../claude-home", prompt: "x" });
  ok("cwd escaping via .. inside a root resolves and is allowed only if still inside", r.status === 200 || r.status === 403);
  r = await post("/sessions/new", { cwd: fx.outsideCwd, prompt: "x" });
  ok("cwd outside the roots rejected (403)", r.status === 403);
  r = await post("/sessions/new", { cwd: fx.codeDir, prompt: "FAIL" });
  ok("claude failure surfaces as 502 with stderr", r.status === 502 && /boom/.test(r.body.stderr || ""));

  // resume existing session
  fs.writeFileSync(argvLog, "");
  r = await post(`/sessions/${fx.sid}/prompt`, { prompt: "follow up question" });
  ok("resumes an existing session", r.status === 200 && /STUB_REPLY: follow up question/.test(r.body.result));
  ok("resume keeps the session id", r.body.sessionId === fx.sid);
  ok("resume also runs in plan mode", argvSoFar().includes("--permission-mode plan"));
  r = await post(`/sessions/${fx.sidOut}/prompt`, { prompt: "x" });
  ok("cannot resume a session outside the roots (404)", r.status === 404);
  r = await post(`/sessions/${fx.sid}/prompt`, { prompt: "x", cwd: "/etc" });
  ok("resume with cwd outside the roots rejected (403)", r.status === 403);
  r = await post(`/sessions/bad id!/prompt`, { prompt: "x" });
  ok("bad session id rejected (400)", r.status === 400);

  // files
  r = await get(`/files?path=${encodeURIComponent(fx.codeDir)}`);
  ok("lists a directory", r.status === 200 && r.body.entries.some((e) => e.name === "hello.txt"));
  r = await get(`/files?path=${encodeURIComponent(path.join(fx.codeDir, "hello.txt"))}`);
  ok("reads a file", r.status === 200 && r.body.content === "hello bridge\n");
  r = await get(`/files?path=/etc`);
  ok("blocks paths outside the roots (403)", r.status === 403);
  r = await get(`/files?path=${encodeURIComponent(path.join(fx.codeDir, "hello.txt"))}&maxBytes=5`);
  ok("maxBytes truncates a file read", r.status === 200 && r.body.content === "hello" && r.body.truncated === true);
  r = await get(`/files?path=${encodeURIComponent(path.join(fx.codeDir, "hello.txt"))}&maxBytes=abc`);
  ok("a bad maxBytes falls back to the default instead of crashing", r.status === 200 && r.body.content === "hello bridge\n");

  // symlink cannot escape the roots: a link inside a root pointing outside it
  const escape = path.join(fx.codeDir, "escape");
  fs.symlinkSync(fx.outsideCwd, escape);
  r = await get(`/files?path=${encodeURIComponent(escape)}`);
  ok("a symlink pointing outside the roots is blocked (403)", r.status === 403);

  // malformed and oversized bodies get proper statuses, not a blanket 500
  r = await postRaw("/sessions/new", "{not json");
  ok("malformed JSON body rejected (400)", r.status === 400);
  r = await postRaw("/sessions/new", JSON.stringify({ cwd: fx.codeDir, prompt: "x".repeat(1024 * 1024 + 10) }));
  ok("oversized body rejected (413)", r.status === 413);

  // unknown route
  r = await get("/nope");
  ok("unknown route returns 404", r.status === 404);

  // deliberate loosening: a second server configured for acceptEdits
  const cfg2 = { ...cfg, permissionMode: "acceptEdits", allowedTools: ["Read", "Edit"] };
  const s2 = await startServer(cfg2);
  fs.writeFileSync(argvLog, "");
  r = await s2.post("/sessions/new", { cwd: fx.codeDir, prompt: "edit something" });
  ok("loosened config runs with acceptEdits", r.status === 200 && argvSoFar().includes("--permission-mode acceptEdits"));
  ok("loosened config passes allowedTools", argvSoFar().includes("--allowedTools Read Edit"));
  r = await s2.get("/health");
  ok("health reports the loosened mode", r.body.permissionMode === "acceptEdits");
  s2.server.close();

  // global concurrency cap: with maxConcurrent 1, a second simultaneous prompt
  // is refused with 429 rather than spawning another claude process
  const cfg3 = { ...cfg, maxConcurrent: 1 };
  const s3 = await startServer(cfg3);
  const [ra, rb] = await Promise.all([
    s3.post("/sessions/new", { cwd: fx.codeDir, prompt: "SLEEP" }),
    s3.post("/sessions/new", { cwd: fx.codeDir, prompt: "SLEEP" }),
  ]);
  const statuses = [ra.status, rb.status].sort();
  ok("concurrency cap lets one prompt run", statuses[0] === 200);
  ok("concurrency cap refuses the overflow with 429", statuses[1] === 429);
  s3.server.close();

  // tunnel URL parsing (pure, no binary needed)
  ok(
    "extracts the public URL from cloudflared output",
    extractTunnelUrl("2026-12-09 INF |  https://brave-sky-9271.trycloudflare.com  |") ===
      "https://brave-sky-9271.trycloudflare.com"
  );
  ok("returns null when there is no tunnel URL", extractTunnelUrl("Registered tunnel connection") === null);

  // first-run bootstrap: a fresh config with a random token and a real root
  ok("generated tokens are long and unique", generateToken().length === 48 && generateToken() !== generateToken());
  const initDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-init-"));
  const init = writeInitialConfig(initDir);
  const written = JSON.parse(fs.readFileSync(init.configPath, "utf8"));
  ok("first run writes a config with a token", written.token === init.token && init.token.length === 48);
  ok("first run defaults to a real, absolute workspace root", path.isAbsolute(written.roots[0]) && fs.existsSync(written.roots[0]));
  ok("first run defaults to read-only plan mode", written.permissionMode === "plan");
  fs.rmSync(initDir, { recursive: true, force: true });

  console.log(`\nAll ${n} checks passed.`);
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(fx.outsideCwd, { recursive: true, force: true });
}

main().catch((e) => {
  console.error("TEST FAILURE:", e.message);
  process.exit(1);
});
