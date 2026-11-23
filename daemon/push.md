# Push notifications

The Mac sends them straight to APNs (Apple's push service). No server in between. Everything is **off** until an APNs key is set up and the toggle is on; without a key the daemon does nothing and raises no error. Contract: [../docs/protocol.md](../docs/protocol.md) (`push.register`, `push.configure`, `settings.push`).

## Setup (once, needs a paid Apple developer account)

1. In Certificates, Identifiers & Profiles, Keys: create a key with Apple Push Notifications service. Download `AuthKey_XXXXXXXXXX.p8`; the 10 characters are the Key ID. The Team ID is in the account's Membership page.
2. Run `oasis`, then Settings, Push notifications, Set up the APNs key. Give the .p8 path, the Key ID, the Team ID and the bundle id (default `dev.oasis.stub`). The .p8 goes into the Keychain (`oasis` service, account `apns-key`). The ids go in the database. Nothing is shown again.
3. Pick sandbox APNs for Xcode builds (default) or production for TestFlight and App Store builds.
4. Build the app with the Push Notifications entitlement: see "Enable the entitlement" in [../ios/README.md](../ios/README.md).
5. In the app: Settings, Notifications, turn on. iOS asks for permission, the app registers and sends `push.register`.

The toggle can also be set with `settings.update {push_enabled}`. In the terminal UI: Push notifications, Turn push on.

## What is sent

Only while `push_enabled` is on, a key is set up, and **no phone app socket is open** (the terminal UI does not count). Title and one line, never code or diffs.

| Event | Title | Tap |
|---|---|---|
| Lead asks for an approval (`oasis.request_approval`) | Approval needed | Allow and Deny buttons; opens the task |
| Lead asks a question (`oasis.ask_user`) | workspace name | opens the workspace |
| PR opened (`pr_opened`) | PR ready | opens the PR |
| Task becomes stuck, or a worker provider error | Task stuck, Provider error | opens the task |
| Lead turn ends without waiting on you | workspace name | opens the workspace |

## How it works

- Code: `src/push/` (`apns.ts` transport and JWT, `service.ts` triggers and sending, `handlers.ts` commands).
- JWT: ES256, signed with `node:crypto`, cached 50 minutes, reset on a 403 or when the setup changes.
- Transport: `node:http2` to `api.push.apple.com`, or `api.sandbox.push.apple.com` in sandbox. Injected through `DaemonOptions.apns`, so tests never use the network.
- Devices are stored per pairing (hash of the token). A device whose environment does not match the sandbox setting is skipped. A 410, or 400 `BadDeviceToken`, removes the token; a revoked pairing stops receiving.
- The key is never in the database, a log, a frame or an error text.
