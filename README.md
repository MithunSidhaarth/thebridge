<div align="center">

# thebridge

**Your Claude Code, on the network — your machine, your Pro plan.**

[![node](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![dependencies](https://img.shields.io/badge/dependencies-0-blue)](package.json)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![stars](https://img.shields.io/github/stars/MithunSidhaarth/thebridge?style=flat&logo=github)](https://github.com/MithunSidhaarth/thebridge/stargazers)
[![issues](https://img.shields.io/github/issues/MithunSidhaarth/thebridge)](https://github.com/MithunSidhaarth/thebridge/issues)
[![last commit](https://img.shields.io/github/last-commit/MithunSidhaarth/thebridge)](https://github.com/MithunSidhaarth/thebridge/commits)

<img src="docs/architecture.svg" alt="A remote caller reaches thebridge over an HTTPS tunnel; the bridge, bound to localhost and guarded by a token, spawns the claude CLI in plan mode, which reads and writes your sessions and allowed folders." width="880">

</div>

Claude Code is great until you want to use it from somewhere other than the terminal it is running in. **thebridge** is a single Node file that wraps the official `claude` CLI and puts it behind HTTP, so a remote assistant, a script, or your phone can list sessions, read replies, browse a project and send prompts — without opening a browser or touching the claude.ai website.

Everything runs through the official `claude` CLI on your own machine and your own plan. Nothing is scraped, automated or reverse-engineered. Zero dependencies, no build step, no accounts.

## What it does

- **List sessions.** Every Claude Code session in the folders you allow, newest first, with its summary and opening prompt.
- **Read a conversation.** The full message history of any session, tool chatter stripped out.
- **Start a session.** Send a prompt to a project folder and get the reply back as JSON.
- **Continue a session.** Follow up inside an existing conversation with `claude --resume`, so context carries over.
- **Browse files.** List a directory or read a file, confined to the folders you configure.
- **Carry its own tunnel.** Optionally start and manage a cloudflared tunnel for you, and print the public URL.

## Quick start

Requires Node 18+ and Claude Code logged into your Pro account.

```bash
# once: install Claude Code and log in
npm install -g @anthropic-ai/claude-code && claude

# then: clone and run
git clone https://github.com/MithunSidhaarth/thebridge.git
cd thebridge
node server.js
```

That's it. The first run writes a `config.json` for you — a fresh random token and a safe default `workspace/` folder — and prints the token:

```text
first run: wrote config.json with a fresh token.
token: 6dd1a8fc45e0d85f501dc5deee624a9fb6e37a6d71fa3e80
root:  /path/to/thebridge/workspace   (edit roots in config.json to use your own folder)

thebridge listening on http://127.0.0.1:4173
```

Point it at a real project by editing `roots` in `config.json`. Then check it:

```bash
curl -H "Authorization: Bearer <token>" http://127.0.0.1:4173/health
```

Send a prompt:

```bash
curl -X POST http://127.0.0.1:4173/sessions/new \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"cwd": "/path/to/thebridge/workspace", "prompt": "what does this folder do?"}'
```

### All the commands

```bash
# install Claude Code once, and log in
npm install -g @anthropic-ai/claude-code && claude

# get the code
git clone https://github.com/MithunSidhaarth/thebridge.git && cd thebridge

node server.js            # run (first run writes config.json with a token)
node server.js --tunnel   # run and start a public cloudflared tunnel
node server.js --init     # write a fresh config.json and exit
node server.js --help     # list the options
node test.js              # run the test suite
```

## Exposing it: the tunnel

thebridge binds to `127.0.0.1`, so on its own it is reachable only from your own machine. To use it from your phone or a remote assistant, put an HTTPS tunnel in front.

### Let the bridge do it

Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) once, then start the bridge with the tunnel turned on:

```bash
node server.js --tunnel
# or: npm run tunnel
# or: BRIDGE_TUNNEL=1 node server.js
# or set "tunnel": true in config.json
```

The bridge spawns a cloudflared quick tunnel, waits for the public URL, prints it, and tears the tunnel down when you stop the server:

```text
thebridge listening on http://127.0.0.1:4173
roots: /home/you/code/bridge-test
permission mode: plan
starting tunnel...

public URL: https://brave-sky-9271.trycloudflare.com
try it:     curl -H "Authorization: Bearer <token>" https://brave-sky-9271.trycloudflare.com/health
```

Quick tunnels need no Cloudflare account, and the URL changes every run. If `cloudflared` is not on your `PATH`, point `TUNNEL_BIN` at it; if it is missing entirely, the bridge says so and keeps serving locally.

### Or run your own

Leave `BRIDGE_TUNNEL` off and front it yourself with whatever you prefer:

```bash
cloudflared tunnel --url http://127.0.0.1:4173   # no account needed
# or
ngrok http 4173
```

Either way, closing the tunnel closes the door.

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

Settings come from `config.json` next to `server.js`. Each key has an environment-variable override, and the environment wins.

| Key | Env | Default | What it does |
| --- | --- | --- | --- |
| `token` | `BRIDGE_TOKEN` | none, required | Bearer token for every request |
| `port` | `BRIDGE_PORT` | `4173` | Port to listen on, localhost only |
| `roots` | `BRIDGE_ROOTS` | `~` | Comma-separated folders the bridge may touch. Sessions, prompts and file reads are all confined to these. Set it explicitly: the default is your **entire home directory** |
| `permissionMode` | `BRIDGE_PERMISSION_MODE` | `plan` | What a remote prompt may do: `plan` (read-only), `default`, `acceptEdits`, `bypassPermissions` |
| `allowedTools` | `BRIDGE_ALLOWED_TOOLS` | none | Optional comma-separated tool allowlist passed to `claude --allowedTools` |
| `timeoutMs` | `BRIDGE_TIMEOUT_MS` | `600000` | How long a single prompt may run before it is killed |
| `maxConcurrent` | `BRIDGE_MAX_CONCURRENT` | `4` | Most prompts allowed to run at once across all sessions; the overflow gets `429` |
| `tunnel` | `BRIDGE_TUNNEL` | `false` | Start and manage a cloudflared tunnel automatically |
| `tunnelBin` | `TUNNEL_BIN` | `cloudflared` | Path to the tunnel binary, if it is not on `PATH` |
| `claudeHome` | `CLAUDE_HOME` | `~/.claude` | Where sessions are read from |
| `claudeBin` | `CLAUDE_BIN` | `claude` | Path to the CLI, if it is not on `PATH` |

Paths may start with `~`. A missing token, or an out-of-range `port`, `timeoutMs` or `maxConcurrent`, stops the server at startup rather than running misconfigured.

Generate a token with `openssl rand -hex 24`.

## Security defaults

This server runs prompts on your machine, so the defaults are deliberately tight.

- **Read-only prompts.** Remote prompts run with `--permission-mode plan`: Claude can read and answer, but not edit files or run commands. Loosening that is a change in your `config.json`, never something a caller can ask for per request.
- **Roots are a hard boundary.** Sessions whose project folder sits outside `roots` are invisible, `cwd` outside `roots` is rejected with `403` (including `..` escapes and symlinks that point out of a root), and file browsing cannot leave them.
- **Token on everything.** Wrong or missing token, `401`, no information leaked. The token is never logged, and it is stripped from the environment of the `claude` child process.
- **Localhost only.** The process binds to `127.0.0.1`. The tunnel decides what gets out, so closing the tunnel closes the door.
- **One prompt per session, and a global cap.** Concurrent prompts on the same session are refused rather than interleaved, and `maxConcurrent` bounds how many `claude` processes can run at once.

Start with a single empty test folder and no secrets in it. Widen `roots` once you are comfortable, and run the server when you need it rather than leaving it up permanently.

## Tests

```bash
node test.js
```

51 checks against a stub `claude` binary and a fake `~/.claude`, exiting non-zero on the first failure: auth, session listing and filtering, root confinement in both directions (including `..` and symlink escapes), message reading, new and resumed prompts, the exact permission flags handed to the CLI, path-traversal rejection, file-read limits, malformed and oversized request bodies, the global concurrency cap, tunnel-URL parsing, and the first-run config bootstrap.

## Notes

- Sessions are read from Claude Code's own files in `~/.claude/projects/`, so anything done through the bridge also shows up in your normal `claude` history.
- Windows: run it under WSL or Git Bash.
- Anyone holding both the tunnel URL and the token can run prompts inside `roots`. Treat the token like a password: keep it in `config.json`, never in chat or a commit.

## Contributing

thebridge is deliberately one small, readable file, and the aim is to keep it that way.

- Found a bug, or a way around the root confinement? [Open an issue](https://github.com/MithunSidhaarth/thebridge/issues) — security reports especially welcome.
- Keep changes zero-dependency, and keep `node test.js` green.
- The pull requests that merge fastest are the ones that add a test for the thing they change.

## License

MIT © [Mithun Sidhaarth](https://github.com/MithunSidhaarth). Built with AI assistance.
