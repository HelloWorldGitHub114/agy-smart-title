<p align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Smart Title Logo" />
</p>

<h1 align="center">Smart Title for Google Antigravity</h1>

<p align="center">
  Automatic, multilingual conversation title generation and follow-up updates for Google Antigravity.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.3.3-2563eb" alt="Version 0.3.3" />
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-0f766e" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/license-MIT-475569" alt="MIT License" />
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

---

## What It Solves

- **Missing initial titles**: When the initial title request fails or times out, Antigravity leaves the entire raw first prompt as the fallback title.
- **Wrong-language titles**: Chinese or multilingual chats frequently receive English titles by default.
- **Stale titles on evolving chats**: Long sessions gain major new topics while one-shot titles stay frozen on the opening message.

## Three Selectable Engines

Switch engines anytime in the **Smart Title** side panel—all changes auto-save immediately:

| Engine Mode | How It Works | Data Destination | External API Key |
| :--- | :--- | :--- | :--- |
| **Main Model (MCP Tool)** (default) | Appends a lightweight tail reminder on cooldown; the active model calls the local `set_conversation_title` MCP tool (exposed only in this mode) | Stays within your normal Antigravity main chat—no third-party endpoint | Not required |
| **Google Gemini API** | Background `Stop` hook worker calls Gemini via the `x-goog-api-key` header with zero main-chat token cost | Cleaned conversation excerpt sent to the configured Gemini endpoint | Required (free-tier supported) |
| **OpenAI-Compatible API** | Background worker calls any `/v1/chat/completions` endpoint | Cleaned conversation excerpt sent to the configured endpoint (local Ollama stays local) | Required (optional for local Ollama) |

## Key Features

- **Official public APIs only**: Reads and writes titles strictly through Antigravity's `ConversationService` (`GetConversation`, `ListConversations`, `UpdateConversation`).
- **KV-cache friendly**: Main-model mode appends reminders only at the trajectory tail on cooldown; external API modes run entirely out-of-band in the Sidecar and hide the MCP tool.
- **All-language support & unified title length**: Language-adaptive prompts and single-pass LLM fallback review cover all languages and mixed-script titles through a single **Title Length** tier (**Short / Medium / Long**) backed by grapheme-aware display-width clamping; the side panel auto-renders Chinese or English based on locale.
- **Live model discovery & origin-scoped credentials**: Fetch available models into searchable comboboxes with optional same-key fallback on HTTP `429`/`5xx`; changing a provider's URL origin automatically clears inherited keys and custom headers.
- **Security & concurrency guardrails**: Refuses sending credentials over plain remote HTTP, blocks automatic redirects, verifies host `UI_TOKEN` and loopback `Host` headers, re-checks titles and user locks before writing, and preserves user locks across session pruning.
- **Automatic proxy detection**: Zero-dependency detection of `HTTPS_PROXY`/`HTTP_PROXY` and Windows system proxy settings (compatible with TUN and system-proxy clients) while always bypassing `127.0.0.1` and `localhost`.
- **Zero dependencies & clean lifecycle**: Pure Node.js 20+ ESM with isolated persistent storage (`0600` config / `0700` dir on POSIX) and clean uninstall support.

## How It Works

### Path A: Main Model (Default)

1. When cooldown elapses, `hooks/pre-invocation-hook.mjs` appends a short reminder at the trajectory tail.
2. While completing your task, the active model calls the local stdio MCP tool `set_conversation_title` (`mcp/server.mjs`), which is exposed only while enabled in Main Model mode and enforces host active-conversation binding when provided.
3. The MCP server forwards the update to the Sidecar's `/internal/set-title`, which re-checks enablement, mode, locks, session caps, and polarity-aware similarity before calling `ConversationService/UpdateConversation`.

### Path B: Background External API

1. After each normal turn ends, `hooks/stop-hook.mjs` enqueues a small JSON job and wakes the Sidecar in a few milliseconds without blocking the UI.
2. The Sidecar (`sidecars/smart_title/main.mjs`) claims queued files atomically via rename, enforces locks, cooldowns, per-session update caps, and pre-counted rate budgets.
3. It reads validated `.jsonl` transcripts (full read up to 16 MiB, bounded head/tail slicing above that), packs them strictly within the configured character limit, generates the title, and re-verifies title and lock state before writing back.

## Install, Update & Uninstall

Requires **Node.js 20+**.

### Option 1: Install via AGY Market (Recommended)

In the [AGY Market](https://github.com/azwosile/agy-market) sidebar, click **Add URL** and paste this repository URL, or run:

```bash
npx --yes github:azwosile/agy-market add https://github.com/HelloWorldGitHub114/agy-smart-title
```

### Option 2: Install Locally from Source

```bash
# Install or sync into ~/.gemini/config/plugins/agy-smart-title
# Uses a materialized directory for Windows Sidecar discovery and notifies the running Sidecar to exit via authenticated handshake
npm run install:local

# Check install & runtime status (internal tokens are omitted from output)
npm run status

# Clean uninstall (keeps user config by default; pass -- --purge-data to remove plugin config & logs)
npm run uninstall:local
```

After installation, open **Smart Title** from the `+` menu in Antigravity's Auxiliary Pane, or click [Smart Title](sidecar://agy-smart-title/smart_title/).

## Configuration & Data Storage

- All settings auto-save on change (header pill flashes **Saved** briefly), and the UI adapts automatically between Chinese and English.
- **Title Length** offers **Short / Medium / Long** across all languages; optional numeric limits (**Context Limit**, **Max Output Tokens**, **Max Updates / Session**) treat blank inputs as unlimited.
- Persistent storage resolves in order: `AGY_SMART_TITLE_DATA_DIR` > host `PLUGIN_DATA` > default directory:
  - Windows: `%USERPROFILE%\.gemini\antigravity\plugin_data\<plugin-dir>\`
  - macOS / Linux: `~/.gemini/antigravity/plugin_data/<plugin-dir>/`
- **API Key storage**: Keys entered in the panel are stored locally as plain JSON inside `config.json` (`0600` owner-only permissions on macOS / Linux; masked in UI responses). If you prefer not to store keys on disk, leave the key field empty and provide an environment variable name instead (e.g. `GEMINI_API_KEY`).

## Project Structure

```text
agy-smart-title/
├── assets/logo.svg               # Vector plugin logo & Sidecar favicon
├── hooks/
│   ├── pre-invocation-hook.mjs   # PreInvocation hook (main-model reminder)
│   └── stop-hook.mjs             # Stop hook (external API queue producer)
├── lib/
│   ├── config.mjs                # Config loading, validation, origin-scoped credentials
│   ├── conversation-api.mjs      # Official ConversationService local RPC client
│   ├── install-cli.mjs           # Cross-platform install / uninstall / status CLI
│   ├── paths.mjs                 # Isolated data paths, transcript confinement, atomic I/O
│   ├── providers.mjs             # Gemini and OpenAI-compatible engines
│   ├── proxy-fetch.mjs           # Proxy detection, total-deadline & redirect-safe fetch
│   ├── state.mjs                 # Session state, persistent user locks, rate budgets
│   ├── title-engine.mjs          # Scheduling, double-checked locks, polarity-aware dedup
│   └── transcript.mjs            # Transcript parsing & strict budget packing
├── mcp/server.mjs                # Zero-dependency stdio MCP server
├── sidecars/smart_title/
│   ├── main.mjs                  # Sidecar HTTP server & atomic queue worker
│   ├── sidecar.json              # Sidecar manifest & Aux Pane view declaration
│   └── ui.html                   # Auto zh/en light/dark settings & session UI
├── skills/agy-smart-title/       # Bundled assistant skill
├── test/                         # Offline Node.js unit & integration tests
├── hooks.json                    # Lifecycle hook manifest
├── mcp_config.json               # MCP server manifest
└── plugin.json                   # Plugin manifest
```

## Testing & Validation

```bash
# Run offline unit & integration tests (consumes no external API quota)
npm test

# Run official Antigravity strict plugin validation
agy plugin validate . --strict
```

## License

[MIT](./LICENSE)
