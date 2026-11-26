---
name: xcode
description: Build, test and run Apple apps with Xcode's command-line tools on any Mac. iOS, iPadOS, watchOS, tvOS, visionOS and macOS; simulators and real devices; screenshots, video and logs for evidence.
---

# Xcode and simulators

One way for every agent: plain `xcodebuild`, `xcrun simctl` and `xcrun devicectl`. No MCP server or editor plugin is needed. Run the commands one at a time, not chained or piped, so each result is clear.

## 1. Check the Mac

- `xcode-select -p` names the active Xcode. If it is the Command Line Tools folder, the user runs `sudo xcode-select -s /Applications/Xcode.app` (it needs their password; do not run it).
- `xcodebuild -version` and `xcrun simctl list runtimes` show what is installed. A missing platform is added in Xcode, Settings, Components.

## 2. Find the project

- `project.yml` means XcodeGen: run `xcodegen generate` first. `Package.swift` alone means a Swift package: `swift build` and `swift test` work for code without UI.
- Prefer an `.xcworkspace` over an `.xcodeproj` when both exist.
- `xcodebuild -list -project <name>.xcodeproj` (or `-workspace`) lists schemes. Read the repo's README or AGENTS.md for its own build command first; use it when it has one.

## 3. Build

Always pass `-derivedDataPath build` so the output is in a known place, and `-quiet` to keep the log short (drop it to read errors in full).

| Target | Destination |
|---|---|
| Any simulator, no device needed | `-destination 'generic/platform=iOS Simulator'` (or watchOS, tvOS, visionOS Simulator) |
| One simulator | `-destination 'id=<udid>'` |
| Mac app | `-destination 'platform=macOS'` |
| Real device | `-destination 'generic/platform=iOS' -allowProvisioningUpdates` with the team the repo names |

`xcodebuild -scheme <scheme> -destination <dest> -derivedDataPath build build`. The app is in `build/Build/Products/<config>-<platform>/<Name>.app`.

Signing: a simulator build needs none. A device build needs a signed-in Apple account in Xcode; a free team works for the user's own devices. Never add or change signing credentials.

## 4. Test

`xcodebuild test -scheme <scheme> -destination 'id=<udid>' -derivedDataPath build`. Add `-only-testing:<Target>/<Class>/<method>` for one test. Report the summary line and the names of failing tests.

## 5. Simulators

- List: `xcrun simctl list devices available`. Pick one that is booted, else the newest iPhone.
- Boot: `xcrun simctl boot <udid>`. Open the window only if the user wants to watch: `open -a Simulator`.
- Install and launch: `xcrun simctl install <udid> <path>.app`, then `xcrun simctl launch --terminate-running-process <udid> <bundle id> [launch args]`. Find the bundle id with `/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' <path>.app/Info.plist`.
- Deep link: `xcrun simctl openurl <udid> <url>`.
- Reset an app: `xcrun simctl uninstall <udid> <bundle id>`; a whole device: `xcrun simctl erase <udid>` (shut it down first).
- Simulate: `xcrun simctl push <udid> <bundle id> <payload.json>`, `xcrun simctl location <udid> set <lat>,<lon>`, `xcrun simctl privacy <udid> grant photos <bundle id>`.
- Clean status bar for screenshots: `xcrun simctl status_bar <udid> override --time 9:41 --batteryLevel 100`.

`simctl` cannot tap or type. When the user must see an interaction, use launch arguments or deep links to reach the screen, or ask the user.

## 6. Evidence

- Screenshot: wait until the screen has loaded (a few seconds after launch), then `xcrun simctl io <udid> screenshot <file>.png`. Look at every screenshot before you use it.
- Dark mode: `xcrun simctl ui <udid> appearance dark`. Large text: `xcrun simctl ui <udid> content_size accessibility-extra-large`. Set both back after (`light`, `large`).
- Video: `xcrun simctl io <udid> recordVideo <file>.mp4`, stop with Ctrl-C.
- Logs: `xcrun simctl spawn <udid> log stream --level debug --predicate 'subsystem == "<bundle id>"'`, or `log show --last 2m` with the same predicate.
- Put evidence where the task says (for an Oasis task, `.oasis-pr/`).

## 7. Real devices

- `xcrun devicectl list devices` lists paired iPhones and iPads (over USB or the network).
- Install: `xcrun devicectl device install app --device <id> <path>.app`. Launch: `xcrun devicectl device process launch --device <id> <bundle id>`.
- A device must be unlocked and trusted; Developer Mode must be on. Ask the user when it is not.

## When something fails

- "CoreSimulatorService connection became invalid" or a sandbox error: run the same command again with the permissions it needs.
- "Unable to find a destination": the runtime is missing or the name is wrong; list devices and use an id.
- A build that fails with "exit code 0" and no message is a known `xcodebuild` glitch: run it again without `-quiet` and look for `BUILD SUCCEEDED`.
- Never delete DerivedData, simulators or provisioning profiles outside this repo's `build` folder without asking.
