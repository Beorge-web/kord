# Patchbay map & app routing

Patchbay map & app routing lets a user add, edit, and remove desktop applications on the `Карта` canvas, assign an application's traffic to a VPN slot (or Block/Direct) through the slide-out inspector, switch between `По правилам` (Split) and `Глобально` routing modes, and filter inactive apps or unused VPN slots.

## Sub-features

- `map-app-add` creates a new application card via the `+` modal and persists its `.exe` processes and type.
- `map-app-route` opens the slide-out inspector for an app and changes its target to a VPN slot or `direct`.
- `map-app-edit` updates an existing app's name or process list via `Изменить`.
- `map-app-delete` deletes an app card via `Удалить` and updates `#appsN`.
- `map-routing-mode` switches between `По правилам` (Split) and `Глобально`, updating the global banner and statusbar.
- `map-active-filters` toggles `Активные` filters for apps (`#btnHideInactive`) and VPN profiles (`#btnHideInactiveSlots`).

## How to get to it (user POV)

- Open the `Карта` tab (default landing view).
- Click `+` (`#btnAddApp`) in the `Приложения` column header to add an application.
- Click any application card (`.card.app`) to open the right-hand slide-out inspector (`#inspector`).
- Click `По правилам` or `Глобально` in the top titlebar segmented control, or click `Глобально` on a VPN slot card.
- Click `Активные` in either column header to filter inactive apps or unused VPN slots.

## Driving it with control-kord

Preconditions:

- Isolated KORD instance is running and `node .agents/skills/verify-kord/scripts/control-kord.mjs doctor` exits `0`.
- At least one VPN slot (for example `Demo VPN`) has been imported so an app can be routed to a VPN slot and Global mode can be activated.

- **Add application card.** Open the modal and create `Demo Game`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnAddApp"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#appOv.open"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#appNameInput" --value "Demo Game"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#appProcsInput" --value "demo-game.exe"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui select --selector "#appKindInput" --value "game"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#appSubmitBtn"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#appOv.open" --hidden`
  `Demo Game` appears in `#appsList` and `#appsN` increments by `1`.
- **Route app in slide-out inspector.** Click `Demo Game` and assign it to `Demo VPN`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector ".card.app" --text "Demo Game"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#inspector.is-open"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui select --selector "#inspector select[data-route-key]" --value "Demo VPN"`
  The inspector stays open with `Demo VPN` selected, the toast confirms `Demo Game → Demo VPN`, and the cable updates.
- **Toggle Global mode and return to Split.** Click `Глобально` in the titlebar, then click `Вернуться в Split`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role radio --name "Глобально"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#globalBanner:not([hidden])"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui state`
  `#globalBanner` becomes visible naming the active global slot and `#sbRouting` reads `Глобально → Demo VPN`. Then run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnBackToSplit"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#globalBanner" --hidden`
  `#sbRouting` returns to `Режим: По правилам`.
- **Confirm persistence and capture proof.** Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs inspect-config`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui snapshot --path .tmp-verify-kord/artifacts/<run-id>/patchbay-routing/map.aria.txt`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui screenshot --path .tmp-verify-kord/artifacts/<run-id>/patchbay-routing/map.png`
  `router-config.json` contains `Demo Game` with `processes: ["demo-game.exe"]`, `kind: "game"`, and `target: "slot:<id>"`; the ARIA snapshot and screenshot show `Demo Game` and the open inspector.
- **Delete test app.** Click `Удалить` in the inspector footer. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnDeleteApp"` and `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#inspector.is-open" --hidden`. `Demo Game` disappears from `#appsList` and `router-config.json`.

## Gotchas

- Clicking `Глобально` when `0` VPN slots exist does not enter Global mode; it opens the `Добавить VPN или подписку` modal with a warning toast instead.
- App cards without a running Windows process show `Не запущено` and are hidden if `#btnHideInactive` (`Активные`) is toggled on.
- App deletion via `#btnDeleteApp` does not prompt a `confirm(...)` dialog, unlike slot/source/preset deletion.
- Dragging a patchbay plug (`.jack`) directly onto a slot card is an alternative user entry point; the inspector `<select data-route-key>` uses the exact same `updateLinkRoute` save path.
