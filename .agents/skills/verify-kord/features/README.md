# KORD verification map

This directory is the maintained source for verifying the user-facing behavior of KORD. Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Launch an isolated KORD instance with `node .agents/skills/verify-kord/scripts/control-kord.mjs launch --run-id <run-id>`.
- Isolation uses disposable `.tmp-verify-kord/runs/<run-id>/data` (`KORD_DATA_DIR`), `.tmp-verify-kord/runs/<run-id>/user-data` (`KORD_USER_DATA_DIR`), `KORD_DISABLE_SYSTEM_PROXY=1`, and distinct ephemeral ports so concurrent runs and any production KORD process never share state.
- Confirm `node .agents/skills/verify-kord/scripts/control-kord.mjs doctor` exits `0`, reports title `KORD`, isolated ports, no visible error banner, and `bundledSingBoxExists: true`.
- Baseline config starts in `Выкл` (`monitor`) engine mode and `По правилам` (`split`) routing mode, with default apps (`Chrome`, `Discord`, `Telegram`), default rule presets (`Банки и сайты РФ`, `Twitch & YouTube`, `AI & Dev сервисы`), and `0` VPN sources/slots.
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions specify a prerequisite feature (such as an imported VPN slot).
- Prefer ARIA roles and accessible names (`--role`, `--name`) or stable element IDs (`--selector "#..."`) over coordinates or DOM order.
- Use `ui wait` for asynchronous UI transitions and debounced results rather than fixed sleeps.
- Pass `--accept-dialog` or `--dismiss-dialog` to `ui click` for actions that open a native browser `confirm(...)` dialog (deleting a source/slot/preset, or clicking `TUN` without administrator rights).
- Run `node .agents/skills/verify-kord/scripts/control-kord.mjs cleanup` after every run (including failed runs); never remove `.tmp-verify-kord/artifacts/<run-id>/` during cleanup.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- UI proof includes an ARIA snapshot (`ui snapshot --path ...`) and a PNG screenshot (`ui screenshot --path ...`) with `KORD` window chrome and statusbar visible.
- Mutation proof includes a read-only second view of stored state via `inspect-config` and/or a second UI tab reflecting the change.
- Record the `runId`, feature ID, and entry point used with every artifact.
- Report any unreachable path (such as elevated `TUN` mode or Windows Task Scheduler autostart) with the attempted command and the unmet precondition; never report a skipped path as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-kord` starts with `Preconditions:` and uses labeled bullets pairing each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [VPN subscriptions & slots](./vpn-subscriptions.md) covers importing VPN URIs/groups, server search/filtering, duplicating a VPN slot, switching active server, and deleting a source.
- [Patchbay map & app routing](./patchbay-routing.md) covers adding/editing/deleting app cards, routing apps to VPN slots via the slide-out inspector, toggling Global vs Split mode, and filtering active items.
- [Rules, presets & live route probe](./rules-and-probe.md) covers slot routing rules (exclude/only, torrent bypass, force rules), creating/editing/deleting reusable rule presets, and testing domains/processes in the live route probe.
- [Router engine Proxy mode & connections](./engine-proxy-and-connections.md) covers starting embedded `sing-box` in isolated Proxy mode, verifying compiled config and live logs, toggling Connections view controls, checking non-admin TUN gating, and stopping back to monitor mode.
