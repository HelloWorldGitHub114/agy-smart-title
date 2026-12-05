# Changelog

All notable changes to **agy-smart-title** are documented in this file.

## [0.3.2] - 2026-12-05

### Changed
- **All-language single-pass fallback review**: Replaced fixed script-list heuristics in `fallback-only` mode with a single LLM review pass (`currentTitle` + cleaned transcript capped at 4,000 chars) returning either `KEEP` or a corrected title in any language, then recording `fallbackChecked` so subsequent turns make zero extra calls.
- **Main-model `fallback-only` refinement**: Updated `hooks/pre-invocation-hook.mjs` to issue a direct title-setting reminder and stop injecting on all subsequent turns once `lastAutoTitle` or `fallbackChecked` is recorded.

## [0.3.1] - 2026-12-05

### Changed
- **Universal wrong-language rescue**: Replaced the redundant Chinese-only "Rewrite English auto-titles on Chinese chats" checkbox with built-in cross-script mismatch detection covering Chinese, Japanese, Korean, Cyrillic, and Arabic conversations automatically.

## [0.3.0] - 2026-12-04

### Added
- **Main-Model inline update mode (`main-model`, new default)**: Added `hooks/pre-invocation-hook.mjs` (`PreInvocation` hook) and zero-dependency stdio MCP server `mcp/server.mjs` (`set_conversation_title`, exposed only while enabled in Main-Model mode) backed by Sidecar `POST /internal/set-title`, enabling zero-key, full-context title updates while preserving KV cache prefixes.
- **Vector plugin branding**: Added `assets/logo.svg`, wired `plugin.json` (`author`, `logo`, `keywords`, `suggestedPrompts`), and exposed `/logo.svg` & `/favicon.ico` from the Sidecar.
- **Floating auto-dismissing notifications**: Replaced sticky top feedback banners with a bottom floating toast featuring auto-dismiss, hover-to-pause, and manual dismiss; reserved the top banner strictly for persistent configuration readiness notices.
- **Unified multilingual title length & auto-localized UI**: Replaced separate language counters with a single cross-language `titleLength` (`short` / `medium` / `long`) tier and grapheme-aware display-width clamping; added language-adaptive prompts across all languages and automatic zh/en localization for the Aux Pane UI.
- **Custom context budget & smart model controls**: Added configurable `maxTranscriptChars`, `maxOutputTokens`, and `maxAutoUpdatesPerSession` (blank = unlimited), searchable model comboboxes, and inline masked API Key display with one-click clear.

### Changed
- **Security & reliability hardening**:
  - Scoped saved API keys, env-var references, and custom headers to provider URL origins (preventing credential leakage when switching presets/URLs), required HTTPS for remote endpoints, and disabled automatic redirects.
  - Enforced host `UI_TOKEN` and loopback `Host` checks on Sidecar HTTP routes, caught malformed request URLs cleanly (`400`), restricted sensitive config/state/runtime files to `0600` on POSIX, and redacted internal tokens from `npm run status`.
  - Hardened MCP writes to re-check enablement, engine mode, session update caps, and active conversation verification (via host `_meta` or recent `PreInvocation` host heartbeat), emit `notifications/tools/list_changed` on mode changes, and store per-session reminders without injecting untrusted prior titles into system prompts.
  - Hardened background updates with atomic queue claiming (preserving in-flight tasks across hot reloads), graceful in-flight draining on shutdown, per-HTTP-request budget accounting, total request deadlines with stream-abort handling, session-scoped `.jsonl` transcript confinement, fail-closed pre-write re-verification, and non-evicting user locks.
  - Hardened `install-cli.mjs` so symlink uninstalls only remove the link itself, uninstall waits for Sidecar exit, and `--purge-data` only removes plugin-owned files after strict ownership verification; removed raw PID `process.kill` fallback.
  - Updated `package.json` test script to `node --test` for cross-platform Node 20+ compatibility.
- **Gemini API & prompting**: Switched authentication to official `x-goog-api-key` header, added generation-aware thinking step-down caching, relaxed safety thresholds (`BLOCK_ONLY_HIGH`), filtered non-chat models, updated defaults to `gemini-3.5-flash-lite` + `gemini-3.1-flash-lite`, and added polarity/number-shift protection to similarity deduplication.

### Removed
- Removed the experimental `agy -p` headless CLI engine to eliminate sub-agent tool execution risk and OS command-line length limits.

## [0.2.0] - 2026-12-03

### Added
- Live model list fetching (`/api/models`) across Gemini API and OpenAI-compatible APIs.
- Same-key fallback model support for automatic failover on HTTP `429` / `5xx`.
- Sidecar `/internal/restart` endpoint and Windows lock-safe materialized directory installer (`lib/install-cli.mjs`).
- Zero-dependency proxy auto-detection covering environment variables and Windows system proxy settings.

## [0.1.0] - 2026-12-03

### Added
- Initial release with `Stop` hook queue producer (`hooks/stop-hook.mjs`), Sidecar HTTP server & worker (`sidecars/smart_title/main.mjs`), Aux Pane UI (`ui.html`), official `ConversationService` client, manual-rename lock detection, and Gemini / OpenAI-compatible title generation.
