---
name: verify-kord
description: "Verify KORD (Windows Electron desktop VPN/Proxy patchbay router + embedded sing-box) end to end in an isolated instance. Use before declaring UI, routing, subscription, rule-preset, probe, or sing-box engine changes complete."
---

# Verify KORD

KORD is a Windows Electron desktop application (`electron/main.cjs`, `renderer/index.html`, `renderer/app.js`) backed by an embedded `sing-box` router engine (`core/singbox-engine.mjs`, `bin/sing-box.exe`, `bin/wintun.dll`).

This skill launches an isolated KORD instance side-by-side with any running production KORD process, checks its health, drives real user journeys over Chrome DevTools Protocol (CDP), captures proof artifacts, verifies disk/engine side effects, and tears down only what it started.

> **Platform constraint:** KORD is a Windows desktop application (`win32` / `x64`, `sing-box.exe`, `wintun.dll`, `tasklist.exe`, `netstat.exe`, `reg.exe`). Verification requires Windows with Node.js (v22+ for built-in `WebSocket` and `fetch`), installed project dependencies (`npm install`), and `bin/sing-box.exe`.

## Isolation contract

Production KORD holds an Electron single-instance lock in `%APPDATA%\ProxyRouterStudioApp`, stores config in `%APPDATA%\ProxyRouterStudio\router-config.json`, listens on default ports (`10800`, `10801`, `9095`), and manages Windows System Proxy.

**Never drive a pre-existing production KORD instance and never kill processes by name (`Kord.exe`, `sing-box.exe`).**

The checked-in helper starts a fully isolated instance using KORD's opt-in environment variables:

- `KORD_DATA_DIR`: disposable `.tmp-verify-kord/runs/<run-id>/data` (stores `router-config.json` and `singbox-active.json`)
- `KORD_USER_DATA_DIR`: disposable `.tmp-verify-kord/runs/<run-id>/user-data` (isolated Electron single-instance lock, Chromium cache, and `localStorage`)
- `KORD_DISABLE_SYSTEM_PROXY=1`: prevents isolated Proxy start/stop from modifying host Windows System Proxy (`HKCU\...\Internet Settings`)
- Distinct ephemeral TCP ports for CDP, `routerPort`, `testProxyPort`, and `clashApiPort` (never `10800`, `10801`, `9095`, `10808`, or `10818`)
- `ELECTRON_RUN_AS_NODE` unset in child environment so Electron launches as a GUI app even when invoked from an Electron-hosted terminal

## Launch

Start an isolated KORD verification instance from a fresh disposable data directory:

```bash
node .agents/skills/verify-kord/scripts/control-kord.mjs launch --run-id <run-id>
```

Omitting `--run-id` generates a unique ID and records it in `.tmp-verify-kord/current-run.json` so subsequent commands target that run automatically. If your command runner terminates detached child processes when a command exits, either pass `--foreground` in a dedicated background/daemon command or run `launch`, `doctor`, drive steps, and `cleanup` within one shell session.

What `launch` does and how readiness is determined:

1. Creates `.tmp-verify-kord/runs/<run-id>/data`, `.tmp-verify-kord/runs/<run-id>/user-data`, and `.tmp-verify-kord/artifacts/<run-id>/`.
2. Writes minimal port and `autostart.startupMode: "monitor"` overrides to `data/router-config.json` so KORD's own `normalizeConfig()` hydrates all defaults (default apps `Chrome`, `Discord`, `Telegram` and default presets `Банки и сайты РФ`, `Twitch & YouTube`, `AI & Dev сервисы`) without colliding with host ports. Pass `--empty-dir` to test completely empty-directory bootstrap (note: `--empty-dir` uses default ports and should only be used when no production KORD is using `10800`/`9095`).
3. Launches local Electron directly against the repository root with `--remote-debugging-port=<cdpPort>`.
4. Polls CDP until the `KORD` renderer window (`renderer/index.html`) reports `document.readyState === "complete"`, `window.proxyStudio` is present, `#sbMode` has finished `"Загрузка…"`, and `#appsList .card` has rendered.
5. Prints a JSON summary containing `runId`, `pid`, `cdpPort`, `routerPort`, `clashApiPort`, `dataDir`, and `artifactsDir`.

Always tear down after every run — including failed runs — with the `cleanup` command below.

## Doctor

Before driving any feature (and immediately whenever anything looks off), run the read-only health check:

```bash
node .agents/skills/verify-kord/scripts/control-kord.mjs doctor
```

Pass `--run-id <run-id>` when running multiple instances concurrently. `doctor` is strictly read-only and verifies:

- The launched Electron `pid` is alive.
- The CDP endpoint responds and exposes the `KORD` renderer window (`renderer/index.html`).
- `window.proxyStudio` preload bridge is loaded and no error banner (`#errorBanner`) is visible.
- `KORD_DATA_DIR/router-config.json` exists, parses as JSON, and matches the session's isolated `routerPort` and `clashApiPort`.
- Bundled `bin/sing-box.exe` exists on disk.

Exit code `0` means the instance is healthy and safe to drive; non-zero prints exact failure diagnostics.

## Drive

Read the feature map in [`features/README.md`](./features/README.md) before driving a feature. Drive KORD through real visible UI controls using ARIA roles, accessible names, and stable IDs/selectors — never call internal renderer functions or mutate `router-config.json` directly to fake a user action.

Common UI driving commands:

```bash
# Inspect current top-level UI state (read-only)
node .agents/skills/verify-kord/scripts/control-kord.mjs ui state

# Switch tabs (Карта, Подписки, Правила, Соединения)
node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role tab --name "Подписки"
node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role tab --name "Правила"
node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role tab --name "Соединения"
node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role tab --name "Карта"

# Click buttons or radios by role + accessible name, or stable CSS selector
node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role button --name "+ Добавить VPN / Подписку"
node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role radio --name "Proxy"
node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role radio --name "Выкл"

# Fill inputs / textareas and select dropdown options
node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#vpnInput" --value "vless://11111111-1111-1111-1111-111111111111@198.51.100.10:443?security=none&type=tcp#Demo-DE"
node .agents/skills/verify-kord/scripts/control-kord.mjs ui select --selector "#appKindInput" --value "game"

# Wait for observable UI state instead of fixed sleeps
node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --text "Demo-DE"
node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#vpnOv.open" --hidden

# Press keyboard keys (e.g. Escape to close modal/inspector)
node .agents/skills/verify-kord/scripts/control-kord.mjs ui press --key Escape
```

### Offline & safety boundaries

- **VPN test nodes:** Use synthetic RFC 5737 TEST-NET URIs (`198.51.100.x`) when proving import, slot duplication, routing rules, live probe, and local `sing-box` Proxy startup. Do not rely on personal VPN credentials or live external subscriptions.
- **System Proxy (`KORD_DISABLE_SYSTEM_PROXY=1`):** Isolated runs skip writing `HKCU\...\Internet Settings`. Verify Proxy mode via the statusbar (`#sbMode`), `sing-box` logs (`#engineLogs`), compiled `singbox-active.json` (`inspect-config`), and live Clash API (`http://127.0.0.1:<clashApiPort>/version`). Never claim Windows System Proxy registry mutation was verified in an isolated run.
- **TUN mode & Autostart:** TUN mode requires administrator elevation (`isAdmin: true`) and modifies host routing tables via Wintun; Autostart modifies the Windows Task Scheduler task `ProxyRouterStudio_AutoStart`. Do not mutate host TUN or Scheduled Tasks during normal isolated verification unless explicitly requested on a dedicated test machine; verify the UI gating/status readout honestly and report the unmet precondition if skipped.

## Evidence

Store all proof artifacts under `.tmp-verify-kord/artifacts/<run-id>/<feature>/` (ignored by `.gitignore` via `.tmp-*` and preserved by `cleanup`).

Proof standards:

1. **Exercise the real user path** through visible buttons, forms, tabs, radios, and dialogs — never internal setters or bypassing validation.
2. **Capture the action and the resulting state**, not only the final screen.
3. **UI proof** includes both an ARIA accessibility snapshot (`ui snapshot --path ...`) and a PNG screenshot (`ui screenshot --path ...`) with the `KORD` window identity and relevant statusbar/view visible.
4. **Side-effect proof** includes a read-only second view of persisted state:
   - `node .agents/skills/verify-kord/scripts/control-kord.mjs inspect-config` to verify `router-config.json` (and `singbox-active.json` when Proxy mode was started).
   - Re-navigating or checking a second UI tab (for example, importing a VPN on `Подписки` and verifying its slot card appears on `Карта` and in `Правила`).
5. **Honest reporting:** Record the `runId`, feature ID, entry point exercised, surviving artifact paths, and any preconditions that were not exercised (such as TUN elevation or real Windows System Proxy writes).

Capture commands:

```bash
node .agents/skills/verify-kord/scripts/control-kord.mjs ui snapshot --path .tmp-verify-kord/artifacts/<run-id>/<feature>/state.aria.txt
node .agents/skills/verify-kord/scripts/control-kord.mjs ui screenshot --path .tmp-verify-kord/artifacts/<run-id>/<feature>/state.png
node .agents/skills/verify-kord/scripts/control-kord.mjs inspect-config > .tmp-verify-kord/artifacts/<run-id>/<feature>/config.json
```

## Cleanup

Tear down the isolated instance after every run (including failed attempts):

```bash
node .agents/skills/verify-kord/scripts/control-kord.mjs cleanup
```

Pass `--run-id <run-id>` if cleaning a specific run. `cleanup` does the following:

1. Requests a graceful exit via `window.proxyStudio.quitApp()` over CDP so KORD's `before-quit` stops any child `sing-box.exe` it started and removes its tray icon.
2. Waits for the exact launched `pid` to exit; only if it hangs, terminates that exact `pid` tree (`taskkill /PID <pid> /T /F`) — never kills by process name.
3. Deletes `.tmp-verify-kord/runs/<run-id>/` (disposable `data`, `user-data`, `session.json`).
4. **Preserves `.tmp-verify-kord/artifacts/<run-id>/`** and prints the surviving artifact paths in its JSON output.

After cleanup, confirm the expected files still exist inside `.tmp-verify-kord/artifacts/<run-id>/`.

## Helpers

- [`scripts/control-kord.mjs`](./scripts/control-kord.mjs): zero-dependency Node.js CLI harness. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs help` for all subcommands (`launch`, `doctor`, `ui`, `inspect-config`, `cleanup`).
- [`features/README.md`](./features/README.md): maintained user-facing feature verification map and per-feature recipes.
