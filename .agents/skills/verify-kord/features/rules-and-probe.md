# Rules, presets & live route probe

Rules, presets & live route probe lets a user configure per-slot routing rules (`Всё, кроме исключений`, `Только по фильтру`, torrent bypass, and force-to-VPN lists), create/edit/delete reusable rule presets, and immediately test how any domain, IP, port, or `.exe` process will be routed using the live `Проверить адрес` probe.

## Sub-features

- `rules-preset-create` creates a new reusable rule preset from `+ Пресет`, saves domains/IPs/processes/ports, and updates the `Правила` tab counter.
- `rules-preset-global-direct` toggles `Глобально Напрямую` on a preset so matching domains bypass every VPN slot.
- `rules-slot-edit` switches a VPN slot between `Всё, кроме исключений` and `Только по фильтру`, toggles torrent bypass (`#srBypassTorrents`), and saves slot rules.
- `rules-probe-evaluate` evaluates a domain/host:port and optional `.exe` process name in real time and shows the matched rule and destination target.
- `rules-preset-delete` deletes a preset after confirmation and updates `router-config.json`.

## How to get to it (user POV)

- Click the `Правила` tab in the top navigation bar.
- Click `⚙ Правила` on any VPN slot card on the `Карта` tab to jump directly to that slot's rules editor.
- Click `+ Пресет` in the `Правила` sidebar to create a preset, or select an existing slot/preset item in the sidebar.
- Enter a domain, IP, `host:port`, or process name into `Проверить адрес` (`#probeAddrInput` / `#probeProcInput`) in the bottom-left probe dock.

## Driving it with control-kord

Preconditions:

- Isolated KORD instance is running and `node .agents/skills/verify-kord/scripts/control-kord.mjs doctor` exits `0`.
- Baseline default presets (`Банки и сайты РФ`, `Twitch & YouTube`, `AI & Dev сервисы`) are present (`#rulesCount` is `3`).

- **Open Rules tab.** Click `Правила`. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role tab --name "Правила"` and `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#probeAddrInput"`. The Rules sidebar, editor pane, and live probe dock become visible.
- **Create and save a custom Global Direct preset.** Click `+ Пресет`, wait for the newly created `Новый пресет` item to finish saving and select in the sidebar, fill name and domains, enable `Глобально Напрямую`, and save. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnNewPreset"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#rulesPresetsList" --text "Новый пресет"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#prNameInput" --value "Corp Local Bypass"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#prDomains" --value "intranet.example.test"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "label.chk-inline:has(#prGlobalDirect)"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role button --name "Сохранить пресет"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#rulesPresetsList" --text "Corp Local Bypass"`
  `#rulesCount` increments to `4` and `Corp Local Bypass` appears in `#rulesPresetsList` with badge `ГЛОБ`.
- **Evaluate address in live probe.** Enter `intranet.example.test` in `#probeAddrInput`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#probeAddrInput" --value "intranet.example.test"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#probeVerdict .to" --text "Напрямую"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui state`
  `#probeVerdict` displays the match reason citing `Corp Local Bypass` and destination `Напрямую`.
- **Confirm persistence and capture proof.** Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs inspect-config`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui snapshot --path .tmp-verify-kord/artifacts/<run-id>/rules-and-probe/rules.aria.txt`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui screenshot --path .tmp-verify-kord/artifacts/<run-id>/rules-and-probe/rules.png`
  `router-config.json` contains preset `Corp Local Bypass` with `globalDirect: true` and `domains: ["intranet.example.test"]`; both artifacts show `KORD`, the saved preset, and the live probe verdict.
- **Delete test preset.** Click `Удалить пресет` with confirmation. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "[data-del-preset]" --accept-dialog`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#rulesPresetsList" --text "Corp Local Bypass" --hidden`
  `#rulesCount` returns to `3` and `Corp Local Bypass` is removed from `router-config.json`.

## Gotchas

- Clicking `+ Пресет` saves asynchronously before selecting the new preset and re-rendering `#rulesEditor`. Because an existing preset's `#prNameInput` is already in the DOM, wait for `#rulesPresetsList` to contain `Новый пресет` before filling the form; otherwise the async re-render overwrites your input.
- The live probe debounces input by `180ms`; always wait for `#probeVerdict .to` rather than reading `#probeVerdict` immediately after `ui fill`.
- `#prGlobalDirect` is rendered inside a styled `.switch` wrapper whose `<input>` is visually hidden (`opacity: 0`); click the enclosing `label.chk-inline:has(#prGlobalDirect)` (same pattern for `#srBypassTorrents` via `label.torrent-opt-card`).
- Deleting a preset triggers a native `window.confirm(...)`; pass `--accept-dialog`.
- `↓ Из v2rayN` opens an OS native file picker dialog unless an explicit DB path is supplied; do not click `#btnImportV2rayN` in unattended runs.
