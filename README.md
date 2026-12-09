# thebridge

A small local HTTP server that puts your Claude Code on the network, on your own machine and your own Pro plan.

![node](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)
![dependencies](https://img.shields.io/badge/dependencies-0-blue)
![license](https://img.shields.io/badge/license-MIT-green)

Claude Code is great until you want to use it from somewhere other than the terminal it is running in. thebridge is a single Node file that wraps the official `claude` CLI and exposes it over HTTP, so a remote assistant, a script, or a phone can list sessions, read replies, browse a project and send prompts, without anyone opening a browser or touching the claude.ai website.

Zero dependencies. No build step. No accounts.

## What it does

- **List sessions.** Every Claude Code session in the folders you allow, newest first, with its summary and opening prompt.
- **Read a conversation.** The full message history of any session, tool chatter stripped out.
- **Start a session.** Send a prompt to a project folder and get the reply back as JSON.
- **Continue a session.** Follow up inside an existing conversation with `claude --resume`, so context carries over.
- **Browse files.** List a directory or read a file, confined to the folders you configure.

Everything runs through the official `claude` CLI. Nothing is scraped, automated or reverse-engineered.

## Quick start

Requires Node 18+ and Claude Code logged into your Pro account.

```bash
# 1. install Claude Code once, and log in
npm install -g @anthropic-ai/claude-code
claude

# 2. get the code
git clone https://github.com/MithunSidhaarth/thebridge.git
cd thebridge

# 3. configure
cp config.example.json config.json
# edit config.json: set a token, point roots at a test folder

# 4. run
node server.js
```

It listens on `127.0.0.1:4173`. Check it:

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4173/health
```

To reach it from outside your machine, put a tunnel in front:

```bash
cloudflared tunnel --url http://127.0.0.1:4173   # no account needed, URL changes each run
# or
ngrok http 4173
```

Send a prompt:

```bash
curl -X POST https://your-tunnel.trycloudflare.com/sessions/new \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cwd": "/home/you/code/bridge-test", "prompt": "what does this folder do?"}'
```

## API

Every request needs `Authorization: Bearer <token>`.

| Method | Endpoint | Body | Returns |
| --- | --- | --- | --- |
| `GET` | `/health` | | liveness, allowed roots, permission mode |
| `GET` | `/sessions?project=<filter>` | | sessions in the allowed roots, newest first |
| `GET` | `/sessions/<id>/messages?limit=N` | | the session's messages, most recent `N` if given |
| `POST` | `/sessions/new` | `{"cwd": "...", "prompt": "..."}` | `sessionId`, reply text, duration, cost |
| `POST` | `/sessions/<id>/prompt` | `{"prompt": "..."}` | reply text from the resumed session |
| `GET` | `/files?path=<dir or file>&maxBytes=N` | | directory listing, or file contents (truncated to `maxBytes`, default 200 KB) |

Prompts are answered synchronously and can take minutes. One prompt per session at a time; a second gets `409` while the first is running. Across all sessions, no more than `maxConcurrent` prompts run at once; the overflow gets `429`.

## Configuration

Settings come from `config.json` next to `server.js`. Each key has an environment-variable override.

| Key | Env | Default | What it does |
| --- | --- | --- | --- |
| `token` | `BRIDGE_TOKEN` | none, required | Bearer token for every request |
| `port` | `BRIDGE_PORT` | `4173` | Port to listen on, localhost only |
| `roots` | `BRIDGE_ROOTS` | `~` | Comma-separated folders the bridge may touch. Sessions, prompts and file reads are all confined to these. Set it explicitly: the default is your **entire home directory** |
| `permissionMode` | `BRIDGE_PERMISSION_MODE` | `plan` | What a remote prompt may do: `plan` (read-only), `default`, `acceptEdits`, `bypassPermissions` |
| `allowedTools` | `BRIDGE_ALLOWED_TOOLS` | none | Optional comma-separated tool allowlist passed to `claude --allowedTools` |
| `timeoutMs` | `BRIDGE_TIMEOUT_MS` | `600000` | How long a single prompt may run before it is killed |
| `maxConcurrent` | `BRIDGE_MAX_CONCURRENT` | `4` | Most prompts allowed to run at once across all sessions; the overflow gets `429` |
| `claudeHome` | `CLAUDE_HOME` | `~/.claude` | Where sessions are read from |
| `claudeBin` | `CLAUDE_BIN` | `claude` | Path to the CLI, if it is not on `PATH` |

An environment variable wins over the same key in `config.json`. Paths may start with `~`. A missing token, or an out-of-range `port`, `timeoutMs` or `maxConcurrent`, stops the server at startup rather than running misconfigured.

Generate a token with `openssl rand -hex 24`.

## Security defaults

This server runs prompts on your machine, so the defaults are deliberately tight.

- **Read-only prompts.** Remote prompts run with `--permission-mode plan`: Claude can read and answer, but not edit files or run commands. Loosening that is a change in your `config.json`, never something a caller can ask for per request.
- **Roots are a hard boundary.** Sessions whose project folder sits outside `roots` are invisible, `cwd` outside `roots` is rejected with `403` (including `..` escapes and symlinks that point out of a root), and file browsing cannot leave them.
- **Token on everything.** Wrong or missing token, `401`, no information leaked.
- **Localhost only.** The process binds to `127.0.0.1`. The tunnel decides what gets out, so closing the tunnel closes the door.
- **One prompt per session.** Concurrent prompts on the same session are refused rather than interleaved.

Start with a single empty test folder and no secrets in it. Widen `roots` once you are comfortable, and run the server when you need it rather than leaving it up permanently.

## Tests

```bash
node test.js
```

45 checks against a stub `claude` binary and a fake `~/.claude`, exiting non-zero on the first failure: auth, session listing and filtering, root confinement in both directions (including `..` and symlink escapes), message reading, new and resumed prompts, the exact permission flags handed to the CLI, path-traversal rejection, file-read limits, malformed and oversized request bodies, and the global concurrency cap.

## Notes

- Sessions are read from Claude Code's own files in `~/.claude/projects/`, so anything done through the bridge also shows up in your normal `claude` history.
- Windows: run it under WSL or Git Bash.
- Anyone holding both the tunnel URL and the token can run prompts inside `roots`. Treat the token like a password: keep it in `config.json`, never in chat or a commit.

## License

MIT.

Built with AI assistance.
