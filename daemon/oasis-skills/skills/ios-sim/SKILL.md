---
name: ios-sim
description: Build an iOS app, run it on the simulator and take screenshots for evidence.
---

# iOS simulator

1. Find the project: an `.xcodeproj`, `.xcworkspace` or `project.yml` (run `xcodegen generate` first when there is one).
2. Pick a simulator: `xcrun simctl list devices available`. Boot it: `xcrun simctl boot <udid>`.
3. Build for it with a local derived data folder:
   `xcodebuild -scheme <scheme> -destination 'id=<udid>' -derivedDataPath build build`
4. Install and launch: `xcrun simctl install <udid> <path>.app`, then `xcrun simctl launch <udid> <bundle id>`.
5. Screenshot: `xcrun simctl io <udid> screenshot .oasis-pr/<name>.png`.
6. For dark mode: `xcrun simctl ui <udid> appearance dark`.

- Run simulator and Xcode commands one at a time, not chained or piped.
- If a command fails because of the sandbox (for example "CoreSimulatorService connection became invalid"), run it again with escalated permissions.
- Look at each screenshot before you use it as evidence.
