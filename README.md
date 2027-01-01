# dsh-tameru

![Tameru (ためる): big tool outputs, kept small.](docs/assets/hero.png)

[![Version 0.1.0](https://img.shields.io/badge/version-v0.1.0-blue.svg)](CHANGELOG.md) [![Tested on DeepSeek Harness 0.2.2-rc.5, 0.2.3-alpha.2 and 0.2.3-alpha.3](https://img.shields.io/badge/Harness-0.2%2F0.3-8A2BE2.svg)](https://github.com/deepseek-ai/deepseek-harness) [![Tameru engine 1.10.0](https://img.shields.io/badge/engine-tameru_1.10.0-orange.svg)](https://github.com/0xWhiteMage/tameru-compaction-system) [![Apache 2.0 licence](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) [![Follow 0xWhiteMage on X](https://img.shields.io/badge/X-@0xWhiteMage-000000?logo=x&logoColor=white)](https://x.com/0xWhiteMage) [![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/0xwhitemage)

[Tameru](https://github.com/0xWhiteMage/tameru-compaction-system) for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): shortens bulky tool output before it fills the context, keeps every error, and lets you pin, keep and restore. Local, deterministic, no extra model calls.

> **Status: v0.1.0, Beta — the tag vendors engine v1.10.0 (`d37fd43`); `main` tracks later 1.10.0-line fixes (`VENDORED_FROM` names the exact commit).** The v0.1.0 Beta release is published as a GitHub prerelease. The default is the incumbent behaviour (stable channel: `every-step`, gate 0.7, activation 0.75); the `at-trigger` candidate stays beta-only because its holdout look failed gate 8. Built and tested against the real Harness packages and exercised in the real web client, but **no real model has run through it yet**. The plugin's own measurements were run on engine 1.9.0 and not redone for 1.10.0 — read them before relying on it: [per output](docs/MEASURED-VS-STOCK.md) · [whole sessions](docs/REPLAY-VS-STOCK.md) (**cost-neutral at shipped settings**). Engine-1.10.0 replay numbers: [CHANGELOG.md](CHANGELOG.md).

[Install](#install) · [Features](#features) · [Settings](#settings) · [Docs](#documentation)

## Install

Requires DeepSeek Harness **0.2.2-rc.5**, **0.2.3-alpha.2** or **0.2.3-alpha.3** (the exact versions it is tested on; the Harness refuses other versions) and Python 3.10+ (bundled with the Harness).

```bash
npm install -g "github:0xWhiteMage/dsh-tameru-plugin#v0.1.0"     # then enable it in the Harness's plugin settings
```

(A registry `npm install -g dsh-tameru` works once the package is published to npm; the git tag is the source of truth for now.)

Removing it leaves `<Harness home>/tameru/` (pins and settings) — `/tameru purge` empties it. The Harness sends the names of active plugins with requests to the official DeepSeek API.

## Features

- **Shortening** — at each step boundary past 75% of the point where the Harness itself would compact, large old tool results are replaced by the engine's query-aware extract, only when the engine accepts it and the change frees at least 35% of the tokens it makes the provider rewrite. Credential-shaped text is never applied.
- **A way back** — every shortened result names its original (`ref=N`); the model reads it back with the `tameru_read_original` tool, and you with `/tameru view N`.
- **Keep and Restore** — `/tameru keep N` shows the model the full original until `/tameru unkeep N`; `/tameru restore N` shows it for the next 3 replies.
- **Pins** — `/tameru pin TEXT` keeps a line of yours (up to 5) word for word in front of the model on every request — a system-prompt section no compaction replaces.
- **Artifact Trail** — after a compaction, one short note lists files touched, commands run (and which failed) and distinct errors, so the agent knows what it already did.
- **One bar** — the shared Tameru bar (same icons and words as the [Hermes plugin](https://github.com/0xWhiteMage/hermes-tameru-plugin)): state star, status phrase, context ring, strength menu, results and pins. A card floats above it; English and Chinese, light and dark, keyboard operable.
- **Fail-open** — the engine runs as an isolated worker (`python -I -B -S`) on the Harness's bundled Python; if Python is missing or the engine is slow or crashes, nothing in the chat changes.
- `enabled: false` turns the host half off entirely. `/tameru` shows versions, engine state and this chat's cleanups.

![A real Tameru interaction in DeepSeek Harness: typing a pin command, the pin count updating, the pins card opening and the strength menu opening](docs/images/real/dsh-tameru-ui.gif)

*A real capture in a throwaway Harness 0.2.2-rc.5 web client with the plugin installed. The pin and strength frames exercise local UI only; the compaction frames below come from a deterministic localhost OpenAI-compatible mock model driving real Harness `pwsh` tool results through the real plugin and engine. No external model or credentials were used. To make the short demonstration fit the window, the capture profile set `activation: 0.3` and `protectRecent: 1` rather than the shipped defaults. Individual pin/strength frames: [bar](docs/images/real/bar-after-pin.png), [pins card](docs/images/real/pins-card.png), [strength menu](docs/images/real/strength-menu.png), [custom strength editor](docs/images/real/strength-menu-custom.png).*

![Real shortened-results card with six compacted tool outputs, character reductions and Keep controls](docs/images/real/compaction-card.png)

![Real viewer showing the compacted text the model sees, including the retained database-error lines and the original-reference header](docs/images/real/compaction-viewer.png)

## Settings

Two channels. **`stable` (the default) runs the incumbent behaviour**: `every-step`, confidence gate 0.7 (Normal), activation 0.75, share 0.35, newest 4 protected, 6,000-char minimum, 24 per pass. **`beta`** honours `policy`; unset, it runs the unconfirmed `at-trigger` candidate. The bar shows a **Beta** badge on beta, and the card's last line names the channel, policy and gate in force.

The strength button opens one compact popover: four direct preset cards with their gates and one-line explanations, plus a **Customize** section for shortening, channel, policy and a continuous confidence-gate control. When the current settings do not match a preset, the popover is labelled **Custom** and puts the editor first so the actual controls are immediately visible; choosing Less, Normal or More writes `policy: every-step` as well as its gate, so a beta trigger policy cannot leave the chosen preset stuck on Custom. The card's **Strength** tab exposes the same settings and reset control.

This table is generated from `src/shared/settings-table.ts` (a test fails if it drifts):

| Setting | Default | Range | Channel | Meaning |
|---|---|---|---|---|
| `enabled` | `true` | boolean | both, profile only | `false` turns the host half off (the bar still loads but cannot reach it). |
| `pythonPath` | the Harness's bundled Python | string | both, profile only | A Python 3.10+ interpreter for the engine. On Windows this must be a full path: a bare name is resolved on the child PATH, where a planted `python.cmd` would win, so since 0.1.0 a bare name is no longer accepted there. On Linux and macOS a bare `python3` is still resolved on the PATH. On Windows there is no fallback to a bare `python`. |
| `shorten` | `true` | boolean | both | `false` stops shortening but keeps `/tameru` (the strength menu's Off). |
| `channel` | `stable` | `stable`, `beta` | both | `stable` always runs the incumbent behaviour (`every-step`, whatever `policy` says). `beta` honours `policy`; with no `policy` set it runs the unconfirmed round 1 candidate, `at-trigger` with no confidence gate (its holdout look failed gate 8). |
| `policy` | `every-step` (`at-trigger` on beta when unset) | `every-step`, `at-trigger`, `hybrid`, `plan` | beta | When to act (beta channel only). `every-step`: at every step boundary past `activation`, old results only, with the confidence gate. `at-trigger`: only where the Harness's own pruner is about to cut, the extract in place of its head/tail cut. `hybrid`: at the trigger, ordinary candidates, share rule beyond the stock cut. `plan`: at the trigger, the engine's `plan()` covers every result stock would cut — an extract when the EV rule accepts it, the stock cut otherwise. Measured in [docs/REPLAY-PLAN-P3.md](docs/REPLAY-PLAN-P3.md), replay only. |
| `priceProfile` | `deepseek-v4-pro` | `deepseek-flash`, `deepseek-v4-pro` | beta | The engine price profile `plan`'s EV rule prices rewrites with. The strength picks the EV strength instead of a confidence gate: Less `less`, Normal `normal`, More `more`. |
| `activation` | `0.75` | 0.3 to 0.95 | both | Start acting at this fraction of the Harness's own compaction trigger (`every-step` only; the trigger policies act at 1.0). |
| `minConfidence` | `0.7` (`0` for `at-trigger` on beta when unset) | 0 to 1 | both | The engine must be at least this confident in an extract, or the result is left alone. Less, Normal and More set 0.85, 0.7 and 0.55; any other stored value shows as Custom and is kept as a hard minimum. |
| `share` | `0.35` | 0.1 to 0.9 | both | A change must free at least this share of the tokens it makes the provider rewrite. |
| `protectRecent` | `4` | 0 to 100 (whole) | both | The newest read tool results always left as they are. |
| `minResultChars` | `6000` | 1000 to 1000000 (whole) | both | Results shorter than this are never touched. |
| `maxPerPass` | `24` | 1 to 100 (whole) | both | Most results shortened at one step boundary. |
| `lambdaMultiplier` | `1` | 0.001 to 1000 | beta | **Reserved.** For the expected-value rule (risk appetite): accepted and stored, not used yet. |

## How it stays out of the way

- One row in the Harness composition; **disables, replaces or wraps nothing** of the Harness or other plugins. Off or removed, the Harness is stock.
- Everything is named `tameru`: the command `/tameru`, the plugin `dsh-tameru`, the row `tameru`.
- The engine worker accepts a fixed short list of fields — it cannot be asked to write to disk, reach a network or run a model; a test proves it writes nothing under the home directory.

## Documentation

| I want to… | Go to |
|---|---|
| Per-output measurements vs stock | [docs/MEASURED-VS-STOCK.md](docs/MEASURED-VS-STOCK.md) |
| Whole-session replay vs stock | [docs/REPLAY-VS-STOCK.md](docs/REPLAY-VS-STOCK.md) |
| What is and isn't verified | [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) |
| How it fits the Harness | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Version history + replay results | [CHANGELOG.md](CHANGELOG.md) |
| The engine itself | [tameru-compaction-system](https://github.com/0xWhiteMage/tameru-compaction-system) |
| The Hermes sibling | [hermes-tameru-plugin](https://github.com/0xWhiteMage/hermes-tameru-plugin) |

## Development

```bash
npm install
npm test                 # protocol, fail-open client, shortening against real Harness sessions
node scripts/compare_stock.ts
npm run build            # bundles src/host to lib/host.js
python scripts/check_vendored.py --engine <path to tameru-compaction-system>
```

`vendor/tameru/` is the engine byte for byte; `VENDORED_FROM` names the exact engine commit — a later 1.10.0-line fix on `main`, the release commit `d37fd43` in the `v0.1.0` tag — and `check_vendored.py` proves the copy is identical. Release checklist: [docs/RELEASING.md](docs/RELEASING.md).

## Licence

Apache-2.0. See `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md`. Built by thewhitemage.
