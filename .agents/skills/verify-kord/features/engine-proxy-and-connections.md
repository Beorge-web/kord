# Router engine Proxy mode & connections

Router engine Proxy mode & connections lets a user start and stop KORD's embedded `sing-box` router in `Proxy` mode (or inspect administrator gating for `TUN` mode), view compiled routing state, monitor live connections and the `sing-box` log stream on the `Соединения` tab, and toggle pause or log visibility.

## Sub-features

- `engine-proxy-start` validates and compiles `singbox-active.json`, launches `bin/sing-box.exe` on the isolated ports, and updates the header radio and statusbar to `Proxy`.
- `engine-connections-ui` opens the `Соединения` tab, verifies the live `sing-box` log stream (`в эфире`), and toggles `Пауза` and `Журнал`.
- `engine-proxy-stop` switches back to `Выкл` (`monitor`), cleanly stops the child `sing-box.exe`, and updates `#sbMode` to `Выкл · только мониторинг`.
- `engine-tun-gating` verifies that non-admin runs display the `UAC` badge on `TUN` and prompt before elevation without starting TUN when dismissed.

## How to get to it (user POV)

- Click `Выкл`, `Proxy`, or `TUN` in the top titlebar `Режим движка` radio group.
- Click the `Соединения` tab to inspect live routed connections and the `Журнал sing-box` side panel.
- Click `Пауза`, `Журнал`, or `Сбросить` in the `Соединения` header.

## Driving it with control-kord

Preconditions:

- Isolated KORD instance is running with `KORD_DISABLE_SYSTEM_PROXY=1` and non-default ephemeral ports (`routerPort`, `testProxyPort`, `clashApiPort`), and `node .agents/skills/verify-kord/scripts/control-kord.mjs doctor` exits `0` with `bundledSingBoxExists: true`.
- Engine starts in `Выкл` (`monitor`) mode.

- **Start Proxy mode.** Click the `Proxy` radio button and wait for `#sbMode.active`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role radio --name "Proxy"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#sbMode.active" --timeout 12000`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui state`
  `engineMode` becomes `proxy`, `#sbMode` shows `Proxy · 127.0.0.1:<routerPort>`, and no error banner appears.
- **Inspect compiled sing-box config.** Run `node .agents/skills/verify-kord/scripts/control-kord.mjs inspect-config`. `singboxActive` is non-null, lists the `mixed-in` inbound on the isolated `routerPort` and `test-in` on `testProxyPort`, and includes the compiled route rules.
- **Open Connections tab and verify live engine log.** Switch to `Соединения` and verify `#logLiveBadge` reads `в эфире`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role tab --name "Соединения"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#logLiveBadge" --text "в эфире"`
  `#engineLogs` contains `sing-box` startup output and the isolated system-proxy skip notice, while `#connsBody` renders the live connections table (or empty filter message when no traffic is sent through the isolated port).
- **Toggle Pause and Log drawer.** Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnPauseConns"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#btnPauseConns" --text "Продолжить"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnPauseConns"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnToggleLog"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#logSide.is-collapsed"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnToggleLog"`
  Both controls toggle cleanly and restore the log panel.
- **Capture proof while Proxy is active.** Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui snapshot --path .tmp-verify-kord/artifacts/<run-id>/engine-proxy/conns.aria.txt`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui screenshot --path .tmp-verify-kord/artifacts/<run-id>/engine-proxy/conns.png`
  Both artifacts show `KORD`, active `Proxy` mode with the isolated port in the statusbar, and `Журнал sing-box` `в эфире`.
- **Check non-admin TUN gating (when not elevated).** If `#tunLockTag` is visible, click `TUN` while dismissing the elevation confirmation dialog. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role radio --name "TUN" --dismiss-dialog`. The returned `dialogs` array captures the administrator prompt and KORD remains in `Proxy` mode without spawning a UAC prompt.
- **Stop back to monitor mode.** Click `Выкл`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role radio --name "Выкл"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#sbMode" --text "Выкл · только мониторинг"`
  `engineMode` returns to `monitor` and `#logLiveBadge` switches to `остановлен`.

## Gotchas

- Isolated runs set `KORD_DISABLE_SYSTEM_PROXY=1` so the host Windows System Proxy (`HKCU\...\Internet Settings`) is never modified. Report that Windows System Proxy registry mutation was intentionally bypassed by isolation.
- Do not test live `TUN` activation unless running elevated on a dedicated test machine where creating a Wintun adapter (`ProxyRouterTun`) will not disrupt active host networking.
- Starting `Proxy` mode requires `bin/sing-box.exe` (ignored by git and bundled locally); if missing, `doctor` reports `bundledSingBoxExists: false` and `Proxy` start will fail with an error banner.
- Stopping KORD via `cleanup` invokes `quitApp()`, which shuts down the isolated child `sing-box.exe`; never run `taskkill /IM sing-box.exe` because a production KORD instance may own another `sing-box.exe`.
