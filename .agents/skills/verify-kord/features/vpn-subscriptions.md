# VPN subscriptions & slots

VPN subscriptions & slots lets a user import a subscription URL or proxy URI group into KORD's built-in client, inspect and filter imported servers, clone a source into multiple independent VPN slots on the Map, switch a slot's active server, and remove a source with its slots.

## Sub-features

- `vpn-import-open` opens the import dialog from the Map empty CTA, Map header button, or Subscriptions tab button.
- `vpn-import-save` imports a multi-URI group into a new source and creates its primary Map slot.
- `vpn-server-filter` searches servers and toggles table vs grid view inside the Subscriptions tab.
- `vpn-slot-duplicate` clones an existing VPN slot on the Map so each slot can pick its own server and rules.
- `vpn-server-switch` changes a slot's selected server and persists the selection.
- `vpn-source-delete` removes a VPN source and its linked Map slots after confirmation.

## How to get to it (user POV)

- Click `+ Добавить VPN / Подписку` in the empty VPN-profiles card on the `Карта` tab.
- Click `+ VPN` in the `VPN-профили` column header on the `Карта` tab.
- Switch to the `Подписки` tab and click `+ Добавить VPN / Подписку`.

## Driving it with control-kord

Preconditions:

- Isolated KORD instance is running and `node .agents/skills/verify-kord/scripts/control-kord.mjs doctor` exits `0`.
- The disposable config has `0` sources and `0` slots.
- Use offline synthetic RFC 5737 TEST-NET URIs (`198.51.100.10` / `198.51.100.11`) so no external subscription network call is required.

- **Open import modal from Map.** Click `+ VPN`. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnAddVpnMap"`. Dialog `#vpnOv.open` titled `Добавить VPN или подписку` appears.
- **Import two-server URI group.** Fill the URI box and name, then submit. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#vpnInput" --value "vless://11111111-1111-1111-1111-111111111111@198.51.100.10:443?security=none&type=tcp#Demo-DE\nvless://22222222-2222-2222-2222-222222222222@198.51.100.11:443?security=none&type=tcp#Demo-NL"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#vpnNameInput" --value "Demo VPN"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "#btnVpnSubmit"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#vpnOv.open" --hidden`
  The modal closes, the `Подписки` tab badge updates to `1`, and a `Demo VPN` slot card appears on `Карта`.
- **Switch active server on Map.** Change the slot's server selector to `Demo-NL`. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs ui select --selector ".slot-srv-sel" --value "Demo-NL"`. The selected option becomes `Demo-NL`.
- **Duplicate VPN slot.** Click `⧉ Дубл.` on the slot card. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "[data-dup-slot]"` and `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --text "Demo VPN (копия)"`. A second slot card named `Demo VPN (копия)` with badge `копия` appears and `#slotsN` reads `2`.
- **Verify in Subscriptions tab & filter servers.** Switch to `Подписки` and search for `NL`. Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --role tab --name "Подписки"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --selector "#srvSearchInput"`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui fill --selector "#srvSearchInput" --value "NL"`
  The server list filters to `Demo-NL` and shows assignment pills for both `Demo VPN` and `Demo VPN (копия)`.
- **Confirm disk persistence.** Run `node .agents/skills/verify-kord/scripts/control-kord.mjs inspect-config`. `config.sources` contains `Demo VPN` with 2 servers, and `config.slots` contains both `Demo VPN` (with `Demo-NL` selected) and `Demo VPN (копия)`.
- **Capture proof.** Run:
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui snapshot --path .tmp-verify-kord/artifacts/<run-id>/vpn-subscriptions/vpns.aria.txt`
  - `node .agents/skills/verify-kord/scripts/control-kord.mjs ui screenshot --path .tmp-verify-kord/artifacts/<run-id>/vpn-subscriptions/vpns.png`
  Both artifacts show `KORD`, `Demo VPN`, and `Demo-NL`.
- **Delete source.** Click `Удалить` and confirm the native dialog. Run `node .agents/skills/verify-kord/scripts/control-kord.mjs ui click --selector "[data-del-source]" --accept-dialog` and `node .agents/skills/verify-kord/scripts/control-kord.mjs ui wait --text "Встроенный VPN-клиент"`. The source and both cloned slots disappear from `Подписки`, `Карта`, and `router-config.json`.

## Gotchas

- Single-line `https://...` inputs without `@` or `#` trigger a real network fetch; use `vless://`, `socks://`, or multi-line URI payloads for deterministic offline verification.
- In PowerShell, `\n` inside double quotes is passed literally; construct a real newline (`` `n `` in PowerShell or `$'\n'` in POSIX shells) when passing multi-line URIs to `--value`.
- Deleting a source triggers a native `window.confirm(...)`; always pass `--accept-dialog` so the command does not block.
- Live server switching while `sing-box` is running requires Clash API; in `Выкл` (`monitor`) mode the selection saves directly to `router-config.json`.
