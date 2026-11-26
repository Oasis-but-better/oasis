# AGENTS.md

Oasis: a daemon on each Mac drives agent CLIs; the iPhone app is the only interface. Read [README.md](README.md) first, then the folder you work in.

## Layout

- `ios/` — SwiftUI app: live on the paired Mac, with a demo mode on mock data. [ios/README.md](ios/README.md)
- `daemon/` — Mac backend. [daemon/README.md](daemon/README.md)
- `docs/` — the daemon–app contract. [docs/README.md](docs/README.md)

## Rules

- Do not commit, push or branch unless the user asks.
- `docs/` is the contract. A change to an event, command or link behavior updates the doc in the same change.
- Anything a model sees must be reconstructable from the session log.
- Mock and seed values must be possible in real use.
- Never commit credentials. Provider keys stay on the Mac.
- The old harness lives only on GitHub (`Oasis-but-better/oasis-deprecated`): read it there for reference, never import from it.

## Skills

Playbooks and skills come from agent-kit (`Oasis-but-better/agent-kit`, installed into `~/.agents/skills`). Use them by name: `feature`, `bugfix`, `hotfix`, `refactor`, `review`, `investigate`, `docs`, `chore` for the task; `xcode` for builds, simulators and devices; `design-system` for any UI. This file keeps only what is this project's own.

## App design rules

- Fonts: Plus Jakarta Sans, DM Mono and Bitter; the Bitter serif only for greetings and empty states. Tokens follow the global design system (the `design-system` skill in `~/agent-kit`).
- Icons: grey Iconoir. Accent: marine in light mode, butter in dark mode. Pastel red for destructive actions.
- No tab bar. Native Liquid Glass for header circles and menus.
- Main text 16 pt; every font scales with Dynamic Type, capped at xSmall to accessibility2.

## Build the app

```sh
cd ios && xcodegen generate
xcodebuild -project Oasis.xcodeproj -scheme Oasis -destination 'generic/platform=iOS Simulator' -derivedDataPath build build -quiet
```
