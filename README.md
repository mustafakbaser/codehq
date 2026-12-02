<div align="center">

<img src="public/logo.svg" alt="" width="96" height="96">

# CodeHQ

**Headquarters for your coding agents.**<br>
Start, follow and steer Claude Code, Codex, Cursor and OpenCode sessions on your own machine, from any device.

[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-453f3a)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/node-22%2B-453f3a?logo=nodedotjs&logoColor=white)](.nvmrc)
[![Based on CloudCLI UI](https://img.shields.io/badge/based%20on-CloudCLI%20UI-d97757)](https://github.com/siteboon/claudecodeui)

**English** · [Türkçe](docs/README.tr.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/screenshots/desktop-dark.webp">
  <img src="public/screenshots/desktop-light.webp" alt="CodeHQ on a desktop: projects and sessions on the left, a Claude conversation on the right" width="880">
</picture>

</div>

Your agents run where your code is. CodeHQ puts a browser interface on top: pick up a session you started in the
terminal, answer a permission prompt from your phone, review the diff, commit. There is no CodeHQ cloud in between: the
server is yours, and agents talk to their own providers with the configuration and subscriptions you already have.

> [!NOTE]
> CodeHQ is a modified version of **CloudCLI UI (https://github.com/siteboon/claudecodeui)**, maintained independently
> by [mustafakbaser](https://github.com/mustafakbaser). It is not the original project and is not endorsed by Siteboon.
> [NOTICE](NOTICE) lists what changed.

## Contents

[Highlights](#highlights) · [Quick start](#quick-start) · [Use it from your phone](#use-it-from-your-phone) ·
[Configuration](#configuration) · [Security](#security) · [Updating](#updating) · [Development](#development) ·
[License and origin](#license-and-origin)

## Highlights

### Added by CodeHQ

| | |
|---|---|
| **Unread sessions** | Know which sessions moved while you were away. Marks survive a reload and clear on every device. |
| **Context gauge** | See how full Claude's context window is, and compact it with one tap before it runs out. |
| **Terminal notifications** | Hear when a long Claude turn in a terminal or editor finishes, or has been waiting for you. Opt-in. |
| **Image markup** | Crop, annotate and redact a screenshot before an agent sees it. Redacted pixels and metadata are removed, not hidden. |
| **Fast reconnect** | The chat is back as soon as your phone or laptop wakes up. |
| **Complete Turkish interface** | Guarded by a test, so it stays complete. |

<div align="center">
<img src="public/screenshots/redact.webp" alt="The image editor with two secrets covered in black and an error framed in red" width="760">
</div>

### From CloudCLI UI

- **Chat** with Claude Code, Codex, Cursor and OpenCode: streaming, permission prompts, model and effort selection,
  queued and scheduled messages
- **Sessions** are discovered automatically; resume, fork, pin, search and archive them
- **Shell, files and editor**: a terminal, a file tree and a code editor next to the chat
- **Source control**: stage, commit, compare, switch branches and manage worktrees
- **MCP servers, skills and plugins** managed from the interface
- **Browser use** for agents, and **[TaskMaster](https://github.com/eyaltoledano/claude-task-master)** boards, both optional
- **HTTP API** to start agent runs from scripts, and webhooks for run events

<div align="center">
<img src="public/screenshots/mobile-sessions.webp" alt="Session list on a phone with unread counts" width="270">
&nbsp;&nbsp;
<img src="public/screenshots/mobile-chat.webp" alt="A conversation on a phone" width="270">
</div>

## Quick start

You need [Node.js](https://nodejs.org) 22 or later, Git, and at least one agent CLI installed and signed in, such as
[Claude Code](https://docs.anthropic.com/en/docs/claude-code).

```bash
git clone https://github.com/mustafakbaser/codehq.git
cd codehq
npm install
npm run build
npm run server
```

Open <http://localhost:3001>, create your account, and your existing sessions are there.

CodeHQ is not published to npm. Do not install a package called `codehq` from the registry.

<details>
<summary>The <code>codehq</code> command</summary>

Run `npm link` in the repository to get the command on your `PATH`:

```bash
codehq                 # start the server
codehq --port 8080     # on another port
codehq status          # configuration and data locations
codehq help            # everything else
```

</details>

## Use it from your phone

On the same network, open `http://<your-computer>:3001`.

Anywhere else, keep the server private and reach it over a VPN. With [Tailscale](https://tailscale.com), this also
gives you the HTTPS that push notifications and installing the app require:

```bash
tailscale serve --bg 3001
```

Open the address it prints, then add the page to your home screen.

## Configuration

Copy [`.env.example`](.env.example) to `.env` and change what you need. The defaults work without a file.

| Variable | Default | Purpose |
|---|---|---|
| `SERVER_PORT` | `3001` | Port of the interface and the API |
| `HOST` | `0.0.0.0` | Address to listen on; `127.0.0.1` keeps it on this computer |
| `DATABASE_PATH` | `~/.cloudcli/auth.db` | Account, preferences and session index |
| `CLOUDCLI_ALLOWED_ORIGINS` | none | Other web addresses whose pages may call the server, comma-separated, for example `https://code.example.com` |
| `CLOUDCLI_ALLOWED_HOSTS` | none | Host names at which the first account may be created, comma-separated |
| `CLAUDE_CLI_PATH` | `claude` | The Claude Code executable |
| `CONTEXT_WINDOW` | `160000` | Window size to assume until Claude reports the real one |

The data folder and the `CLOUDCLI_*` variables keep their original names, so an existing CloudCLI UI database works
unchanged. Behind a reverse proxy on a path prefix, start from
[`docs/nginx-subpath-template.conf`](docs/nginx-subpath-template.conf).

## Security

Agents run with **your** operating system permissions. Whoever can sign in to CodeHQ can read files and run commands
as you, so treat access to it like access to a shell.

- **Do not expose the port to the internet.** Use a VPN, or a reverse proxy with TLS.
- The server listens on **all interfaces** by default. Set `HOST=127.0.0.1` if only this computer needs it.
- There is one account, created by the first visitor. Create yours right after the first start, with a strong password
  of at least 12 characters. It can be created at `localhost`, at an IP address, or at a name listed in
  `CLOUDCLI_ALLOWED_HOSTS` or `CLOUDCLI_ALLOWED_ORIGINS`.
- Pages of other sites cannot call the server. A reverse proxy has to pass on the `Host` header with its port
  (`proxy_set_header Host $http_host;` in nginx); otherwise list its address in `CLOUDCLI_ALLOWED_ORIGINS`.
- Failed sign-ins are slowed down per address. A proxy on the same computer should set `X-Forwarded-For`, or all its
  visitors count as one address.
- The optional `API_KEY` covers requests to `/api` only. WebSockets (chat, terminal) rely on the sign-in token.
- Signing out ends that sign-in on the server and closes its open connections.
- A project can ship Claude settings that run commands by themselves: hooks, MCP servers, credential helpers. They load
  only after you trust the project. Until then Claude works there with your own settings, so without its `CLAUDE.md`,
  skills and `.mcp.json` too. Change the answer from the shield on the project's row. Cursor, Codex and OpenCode follow
  their own rules for project files.
- Permission modes that skip approval prompts belong in environments you can afford to lose.

Found a vulnerability? Please do not describe it in public; contact the maintainer through their
[GitHub profile](https://github.com/mustafakbaser).

## Updating

```bash
git pull
npm install
npm run build
```

Restart the server afterwards. Database migrations run on start; [CHANGELOG.md](CHANGELOG.md) names the ones that come
with a rollback script.

## Development

```bash
npm run dev           # interface on :5173 with hot reload, server on :3001
npm run typecheck
npm run lint
npm run test:client   # interface
npm test              # server
npm run icons         # redraw the icons after changing the SVG sources in public/
```

| Path | Contents |
|---|---|
| `src/` | React interface, one folder per feature in `src/modules` |
| `server/` | Express and WebSocket server, one folder per feature in `server/modules` |
| `shared/` | Code used by both |
| `public/` | Icons, web app manifest, service worker |

The rules both sides follow are in [AGENTS.md](AGENTS.md). [CONTRIBUTING.md](CONTRIBUTING.md) covers the workflow.

## License and origin

[AGPL-3.0-or-later](LICENSE), with the additional terms at the end of that file. If you let others use a modified
CodeHQ over a network, you have to offer them its source code.

CodeHQ is based on CloudCLI UI (https://github.com/siteboon/claudecodeui), Copyright Siteboon AI B.V. and contributors.
"CloudCLI" and "Siteboon" are names of their owner, used here only to describe the origin. The original's hosted
service, desktop app and Docker images are not part of CodeHQ. Claude, Codex, Cursor and OpenCode are names of their
respective owners; CodeHQ is not affiliated with them.
