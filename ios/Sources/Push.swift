import SwiftUI
import UserNotifications

/// Push notifications from the Mac (daemon/push.md). The Mac sends them to APNs when no app is connected.
/// This file holds the iOS side: permission, the device token, the Allow and Deny actions, and tap routes.
/// A pushed screen waiting for its root screen.
struct PendingPush: Equatable {
    let screen: Screen
    let route: Route
}

@MainActor
final class PushCenter {
    static let shared = PushCenter()

    private(set) weak var store: AppStore?
    private var token: String?
    /// Machines that already have this launch's token.
    private var registered: Set<String> = []
    /// Notification actions that arrived before the app finished loading.
    private var pending: [(String, [AnyHashable: Any])] = []

    static let approvalCategory = "APPROVAL"
    static let allow = "OASIS_ALLOW"
    static let deny = "OASIS_DENY"

    #if DEBUG
    static let environment = "development"
    #else
    static let environment = "production"
    #endif

    func attach(_ store: AppStore) {
        self.store = store
        let work = pending
        pending = []
        for (action, info) in work { handle(action: action, info: info) }
    }

    func registerCategories() {
        let allow = UNNotificationAction(identifier: Self.allow, title: "Allow once", options: [.foreground])
        let deny = UNNotificationAction(identifier: Self.deny, title: "Deny", options: [.foreground, .destructive])
        let approval = UNNotificationCategory(identifier: Self.approvalCategory, actions: [allow, deny], intentIdentifiers: [])
        UNUserNotificationCenter.current().setNotificationCategories([approval])
    }

    /// Asks iOS for permission and the device token. True when the user allowed notifications.
    func requestPermission() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted { UIApplication.shared.registerForRemoteNotifications() }
        return granted
    }

    /// The daemon says push is on: make sure this launch has registered a token (no prompt; only if already allowed).
    func sync(enabled: Bool) {
        guard enabled else { return }
        Task { @MainActor in
            let s = await UNUserNotificationCenter.current().notificationSettings()
            if s.authorizationStatus == .authorized { UIApplication.shared.registerForRemoteNotifications() }
        }
        sendRegistration()
    }

    func tokenReceived(_ data: Data) {
        token = data.map { String(format: "%02x", $0) }.joined()
        registered = []
        sendRegistration()
    }

    /// Sends `push.register` to each live Mac once per launch. Quiet when the link is down: the next snapshot retries.
    func sendRegistration() {
        guard let store, let live = store.live, let token, store.mode == .live else { return }
        for m in store.machines where !registered.contains(m.id) && store.link(of: m.id) == .live {
            registered.insert(m.id)
            live.command("push.register", .obj(["token": .string(token), "environment": .string(Self.environment)]), machine: m.id, label: "Notifications")
        }
    }

    func resetRegistration() { registered = [] }

    // MARK: Taps and actions

    func handle(action: String, info: [AnyHashable: Any]) {
        guard let store else { pending.append((action, info)); return }
        let route = info["route"] as? String
        switch action {
        case Self.allow, Self.deny:
            guard let task = (info["task"] as? NSNumber)?.intValue, let call = info["call"] as? String,
                  let live = store.live, let machine = store.machines.first?.id else { return }
            let cmd = action == Self.allow ? "approval.allow" : "approval.deny"
            live.markAnswered(call, by: live.command(cmd, .obj(["task": .num(task), "call": .string(call)]), machine: machine, label: "Your approval"))
        default:
            if let route { store.deepLink = route }
        }
    }
}

extension AppStore {
    /// Turns push on or off. On asks iOS first; the Mac gets `push_enabled` only when the user allows it.
    func setPush(_ on: Bool) {
        guard mode == .live, let live, let m = machines.first?.id else { return }
        Task { @MainActor in
            if on, !(await PushCenter.shared.requestPermission()) {
                flash("Allow notifications for Oasis in iOS Settings")
                return
            }
            pushEnabled = on
            live.command("settings.update", .obj(["push_enabled": .bool(on)]), machine: m, label: "Changing notifications")
            if on { PushCenter.shared.sendRegistration() }
        }
    }

    /// A route from a notification tap: `pr:<id>`, `task:<id>` or `workspace:<id>`. Opens the right workspace, then the screen.
    func open(deepLink raw: String) -> (screen: Screen, route: Route?)? {
        let parts = raw.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return nil }
        switch parts[0] {
        case "workspace": return workspace(parts[1]).map { (.workspace($0.id), nil) }
        case "task":
            guard let id = Int(parts[1]), let t = task(id) else { return nil }
            return (.workspace(t.workspace), .task(id))
        case "pr":
            guard let id = Int(parts[1]), let p = pr(id) else { return nil }
            return (.workspace(p.workspace), .pr(id))
        default: return nil
        }
    }

    /// Settings → Notifications row text.
    var pushNote: String {
        pushConfigured ? "Only when no Oasis screen is open on your iPhone" : "Needs an APNs key on the Mac (Apple developer account)"
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        Task { @MainActor in PushCenter.shared.registerCategories() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in PushCenter.shared.tokenReceived(deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // Without the Push Notifications entitlement (no developer account) this fails on every launch: stay quiet.
    }

    /// A notification that arrives while the app is open. The Mac does not send one then, so this is rare.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let action = response.actionIdentifier
        let info = response.notification.request.content.userInfo
        await MainActor.run { PushCenter.shared.handle(action: action, info: info) }
    }
}
