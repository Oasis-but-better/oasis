import SwiftUI

// MARK: - Link to the Mac

/// How this iPhone reaches a Mac over Tailscale. Every state other than `live` shows the
/// last synced snapshot from the on-device cache and queues messages until the link is back.
enum LinkState: String, CaseIterable {
    /// Connected; events stream in.
    case live
    /// The socket dropped a moment ago; the app retries with backoff and keeps the snapshot on screen.
    case reconnecting
    /// The iPhone has a network but the Mac does not answer: asleep, off, or off the tailnet.
    case unavailable
    /// The iPhone itself has no network.
    case offline

    /// The label in the Simulate picker.
    var title: String {
        switch self {
        case .live: "Live"
        case .reconnecting: "Retrying"
        case .unavailable: "Mac away"
        case .offline: "No network"
        }
    }

    /// The word after the Mac name in status lines.
    var short: String {
        switch self {
        case .live: "online"
        case .reconnecting: "reconnecting"
        case .unavailable: "unavailable"
        case .offline: "iPhone offline"
        }
    }

    var color: Color {
        switch self {
        case .live: T.success
        case .reconnecting: T.warning
        case .unavailable: T.danger
        case .offline: T.ink3
        }
    }
}

extension AppStore {
    /// The app's marketing version, "0.1".
    var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1" }
    /// "0.1 (1)": version and build.
    var appVersionLong: String {
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        return build.map { "\(appVersion) (\($0))" } ?? appVersion
    }

    /// "Synced 8:40 AM" for one machine's cached snapshot.
    func syncedLabel(of machine: String) -> String {
        guard let d = liveSynced[machine] else { return "Not synced yet" }
        return "Synced \(d.formatted(date: .omitted, time: .shortened))"
    }

    /// "6 days", "3 hours", "12 min": how long one Mac's daemon has run, from `machine.started_at`.
    func macUptime(forDaemon m: String) -> String? {
        guard let t = macStartedAt(for: m) else { return nil }
        let s = max(0, Int(Date.now.timeIntervalSince(t)))
        if s >= 86_400 { let d = s / 86_400; return "\(d) \(d == 1 ? "day" : "days")" }
        if s >= 3600 { let h = s / 3600; return "\(h) \(h == 1 ? "hour" : "hours")" }
        return "\(max(1, s / 60)) min"
    }

    /// The detail line under a Mac on its page.
    func macDetail(for m: String) -> String {
        let last = (liveSynced[m] ?? .distantPast).formatted(date: .omitted, time: .shortened)
        switch link(of: m) {
        case .live: return macUptime(forDaemon: m).map { "Online · up \($0)" } ?? "Online"
        case .reconnecting: return "Reconnecting · synced \(last)"
        case .unavailable: return "Not answering · last seen \(last)"
        case .offline: return "This iPhone is offline"
        }
    }
}

/// A strip while the link is down. The screen under it is the cached snapshot.
struct LinkBanner: View {
    @Environment(AppStore.self) private var store
    @Environment(\.machine) private var machine

    var body: some View {
        switch store.link(of: machine) {
        case .live:
            EmptyView()
        case .reconnecting:
            strip(title: "Reconnecting to \(machine)", detail: synced, color: T.ink2) {
                ProgressView().controlSize(.small).tint(T.ink2)
            }
        case .unavailable:
            strip(title: "\(machine) is not answering", detail: "Asleep or off Tailscale · \(synced.lowercasedFirst)", color: T.danger) {
                Icon("wifi-off", size: 18, color: T.danger)
            }
        case .offline:
            strip(title: "This iPhone is offline", detail: synced, color: T.ink2) {
                Icon("wifi-off", size: 18, color: T.ink2)
            }
        }
    }

    private var synced: String { store.syncedLabel(of: machine) }

    private func strip<I: View>(title: String, detail: String, color: Color, @ViewBuilder icon: () -> I) -> some View {
        HStack(alignment: .center, spacing: 10) {
            icon().frame(width: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                Text(detail).font(.sans(14)).foregroundStyle(T.ink2)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .glassEffect(.regular.tint(color.opacity(0.08)), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }
}

extension String {
    /// "Synced 8:40 AM" → "synced 8:40 AM", for the middle of a sentence.
    var lowercasedFirst: String { prefix(1).lowercased() + dropFirst() }
}

// MARK: - Actions that need the Mac

extension LinkState {
    /// Why an action cannot run now, as the end of "Merge needs <Mac>, which …".
    var blockedReason: String {
        switch self {
        case .live: ""
        case .reconnecting: "Oasis is reconnecting to it"
        case .unavailable: "is not answering"
        case .offline: "this iPhone is offline"
        }
    }
}

/// Dims a control that changes state on the Mac while the link is down. A tap says why instead
/// of acting, because the cached snapshot may be behind what the Mac would act on.
private struct NeedsMac: ViewModifier {
    @Environment(AppStore.self) private var store
    @Environment(\.machine) private var machine
    let action: String

    func body(content: Content) -> some View {
        let blocked = store.link(of: machine) != .live
        // An overlay, not a ZStack, so the tap layer takes the control's size instead of all free width.
        content
            .opacity(blocked ? 0.4 : 1)
            .allowsHitTesting(!blocked)
            .overlay {
                if blocked {
                    Rectangle().fill(Color.white.opacity(0.001))
                        .highPriorityGesture(TapGesture().onEnded { store.flash(message) })
                        .accessibilityElement()
                        .accessibilityLabel("\(action), unavailable")
                        .accessibilityHint("Needs \(machine)")
                        .accessibilityAddTraits(.isButton)
                }
            }
    }

    private var message: String { store.blockedMessage(action, on: machine) }
}

extension AppStore {
    /// "Merge needs macbook-pro, which is not answering".
    func blockedMessage(_ action: String, on machine: String) -> String {
        let l = link(of: machine)
        return l == .unavailable ? "\(action) needs \(machine), which \(l.blockedReason)" : "\(action) needs \(machine): \(l.blockedReason)"
    }

    /// True when `machine` is live; otherwise says why `action` cannot run. For menu items, where `needsMac` cannot dim the control.
    func reachable(_ action: String, on machine: String) -> Bool {
        if link(of: machine) == .live { return true }
        flash(blockedMessage(action, on: machine))
        return false
    }
}

extension View {
    /// Marks a control whose action runs on the Mac; it is dimmed and explains itself while the link is down.
    func needsMac(_ action: String) -> some View { modifier(NeedsMac(action: action)) }
}
