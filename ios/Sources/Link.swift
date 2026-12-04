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

/// A strip above the composer while the link is down. The chat under it is the cached snapshot.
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

// MARK: - Plan limits

/// One rolling quota a CLI plan reports, such as the 5-hour session or the week.
struct LimitWindow: Identifiable {
    var id: String { (group ?? "") + label }
    /// The CLI's own name for the window.
    let label: String
    /// The model group the window belongs to, for a plan that limits groups separately (Antigravity).
    var group: String? = nil
    /// Share used, 0...1, as the CLI reports it.
    let used: Double
    let resets: Date

    /// Canonical display rank so windows always list chronologically: 5-hour -> Weekly -> 30-day.
    var orderRank: Int {
        switch label.lowercased() {
        case "5-hour": 0
        case "weekly": 1
        case "30-day": 2
        default: 3
        }
    }

    /// The reset time has passed, so `used` is the old window's number, not the current one.
    func isStale(now: Date = .now) -> Bool { resets <= now }
}

/// The quotas one provider's plan reports, read by the daemon from the CLI on the Mac.
struct PlanLimits: Identifiable {
    /// Provider + account; without a known account, provider + Mac, so it never merges across Macs.
    var id: String { "\(provider.rawValue)|" + (account.map { $0.lowercased() } ?? "@\(machines.first ?? "")") }
    let provider: Provider
    /// The vendor plan as the limit reports it ("Max 20x", "AI Pro"); nil when the daemon sent none.
    var plan: String? = nil
    /// The signed-in account (email) the daemon knows; nil for Antigravity and when unknown.
    var account: String? = nil
    /// The Macs (ids) that report this account's limits.
    var machines: [String] = []
    let windows: [LimitWindow]
    /// When the daemon last read the numbers.
    let updated: Date
}

extension AppStore {
    /// "Claude · Max 20x". The row's own plan, else the CLI's plan.
    func limitTitle(_ l: PlanLimits) -> String {
        let plan = l.plan ?? l.machines.lazy.compactMap { self.workerClis(for: $0)[l.provider]?.plan }.first
        guard let plan, !plan.isEmpty else { return l.provider.limitVendor }
        return "\(l.provider.limitVendor) · \(plan)"
    }
}

extension AppStore {
    /// "me@example.com · Mac mini, MacBook Pro": the account, then the Macs that report it.
    func limitSource(_ l: PlanLimits) -> String {
        let macs = l.machines.map { machine(for: $0)?.label ?? $0 }.joined(separator: ", ")
        return [l.account, macs.isEmpty ? nil : macs].compactMap { $0 }.joined(separator: " · ")
    }
}

extension String {
    /// "Synced 8:40 AM" → "synced 8:40 AM", for the middle of a sentence.
    var lowercasedFirst: String { prefix(1).lowercased() + dropFirst() }
}

enum LimitText {
    /// "Resets 4:12 PM · in 2 h 10 min" within five hours, then "Resets Monday 9:00 AM", then the date.
    static func resets(_ d: Date, now: Date = .now) -> String {
        if d <= now { return "Window reset" }
        let cal = Calendar.current
        let minutes = max(0, Int((d.timeIntervalSince(now) / 60).rounded(.up)))
        let time = d.formatted(date: .omitted, time: .shortened)
        if minutes < 5 * 60 {
            let day = cal.isDateInToday(d) ? "" : "tomorrow "
            return "Resets \(day)\(time) · in \(duration(minutes))"
        }
        if cal.isDateInTomorrow(d) { return "Resets tomorrow \(time)" }
        if minutes < 6 * 24 * 60 { return "Resets \(d.formatted(.dateTime.weekday(.wide))) \(time)" }
        return "Resets \(d.formatted(.dateTime.day().month(.abbreviated))) \(time)"
    }

    /// "in 2 h 10 min" within five hours, "tomorrow", then the short weekday ("Fri"), then the date. For one-line notices.
    static func resetsShort(_ d: Date, now: Date = .now) -> String {
        let cal = Calendar.current
        let minutes = max(0, Int((d.timeIntervalSince(now) / 60).rounded(.up)))
        if minutes < 5 * 60 { return "in \(duration(minutes))" }
        if cal.isDateInToday(d) { return "today" }
        if cal.isDateInTomorrow(d) { return "tomorrow" }
        if minutes < 6 * 24 * 60 { return d.formatted(.dateTime.weekday(.abbreviated)) }
        return d.formatted(.dateTime.day().month(.abbreviated))
    }

    static func duration(_ minutes: Int) -> String {
        if minutes < 60 { return "\(minutes) min" }
        return minutes % 60 == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(minutes % 60) min"
    }

    static func ago(_ d: Date, now: Date = .now) -> String {
        let minutes = Int(now.timeIntervalSince(d) / 60)
        return minutes < 1 ? "just now" : "\(duration(minutes)) ago"
    }
}

func usageTint(_ u: Double) -> Color {
    u >= 0.9 ? T.danger : (u >= 0.7 ? T.warning : T.accent)
}

/// One provider's quotas: each window's share used, a meter, and when it resets.
struct PlanLimitsBlock: View {
    @Environment(AppStore.self) private var store
    let limits: PlanLimits

    var body: some View {
        let windows = limits.windows.sorted {
            if ($0.group ?? "") != ($1.group ?? "") { return false }
            return $0.orderRank < $1.orderRank
        }
        let groupCount = Set(windows.compactMap(\.group)).count
        VStack(alignment: .leading, spacing: 14) {
            AdaptiveStack {
                HStack(spacing: 10) {
                    Icon(limits.provider.icon, size: 22)
                    Text(store.limitTitle(limits)).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                        .lineLimit(1).layoutPriority(1)
                }
                Spacer(minLength: 0)
                if Date.now.timeIntervalSince(limits.updated) > 3600 {
                    Text("Read \(LimitText.ago(limits.updated))").font(.sans(13)).foregroundStyle(T.ink3).multilineTextAlignment(.trailing)
                }
            }
            let source = store.limitSource(limits)
            if !source.isEmpty {
                Text(source).font(.sans(13)).foregroundStyle(T.ink3).padding(.top, -8)
            }
            ForEach(Array(windows.enumerated()), id: \.element.id) { i, w in
                if groupCount > 1, let g = w.group, i == 0 || windows[i - 1].group != g {
                    Text(g).font(.sans(13, .semibold)).foregroundStyle(T.ink2).padding(.top, i == 0 ? 0 : 4)
                }
                VStack(alignment: .leading, spacing: 6) {
                    AdaptiveStack(alignment: .firstTextBaseline) {
                        Text(w.label).font(.sans(15, .medium)).foregroundStyle(T.ink)
                        Spacer(minLength: 0)
                        if w.isStale() {
                            Text("—").font(.sans(15)).foregroundStyle(T.ink3)
                        } else {
                            Text("\(Int((w.used * 100).rounded()))% used").font(.sans(15)).monospacedDigit()
                                .foregroundStyle(w.used >= 0.7 ? usageTint(w.used) : T.ink2)
                        }
                    }
                    Meter(value: w.used, color: w.isStale() ? T.ink3 : usageTint(w.used)).opacity(w.isStale() ? 0.35 : 1)
                    if !w.isStale() { Text(LimitText.resets(w.resets)).font(.sans(14)).foregroundStyle(T.ink2) }
                }
            }
        }
    }
}

extension AppStore {
    /// Uniform Profile summary window: prefers live Weekly quotas so every provider compares on the same horizon,
    /// falling back cleanly to 30-day then 5-hour when no weekly window is reported.
    func summaryWindow(_ l: PlanLimits) -> LimitWindow? {
        let live = l.windows.filter { !$0.isStale() }
        let pool = live.isEmpty ? l.windows : live
        if let w = pool.filter({ $0.label.caseInsensitiveCompare("Weekly") == .orderedSame }).max(by: { $0.used < $1.used }) {
            return w
        }
        if let m = pool.filter({ $0.label.caseInsensitiveCompare("30-day") == .orderedSame }).max(by: { $0.used < $1.used }) {
            return m
        }
        return pool.max { $0.used < $1.used }
    }

    /// The most-used live window of one provider; a window already reset counts only when nothing else is left.
    func busiestWindow(_ l: PlanLimits) -> LimitWindow? {
        l.windows.filter { !$0.isStale() }.max { $0.used < $1.used } ?? l.windows.first
    }

    /// A one-line warning for the busiest window at 80% or more, from the real readings. Nil below that.
    var limitNotice: String? {
        let hot = usageGroups.compactMap { l in busiestWindow(l).flatMap { $0.isStale() || $0.used < 0.8 ? nil : (l.provider, $0) } }
        guard let (p, w) = hot.max(by: { $0.1.used < $1.1.used }) else { return nil }
        return "\(p.shortName) \(w.label.lowercased()) \(Int((w.used * 100).rounded()))% · resets \(LimitText.resetsShort(w.resets))"
    }
}

/// The limit warning above Settings › Agent quotas: one line, shown only above 80%. Opens the Usage sheet.
struct LimitNotice: View {
    @Environment(AppStore.self) private var store
    @State private var open = false

    var body: some View {
        if let text = store.limitNotice {
            Button { open = true } label: {
                HStack(spacing: 10) {
                    Icon("warning-triangle", size: 18, color: T.warning)
                    Text(text).font(.sans(14, relativeTo: .footnote)).foregroundStyle(T.ink).lineLimit(2).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    Chevron()
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(T.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
            .buttonStyle(.plain)
            .sheet(isPresented: $open) { UsageSheet() }
        }
    }
}

/// Profile's plan limits: one row per provider with its busiest window and a thin bar. Opens the Usage sheet for the rest.
struct PlanLimitsSummary: View {
    @Environment(AppStore.self) private var store
    @State private var internalOpen = false
    var externalOpen: Binding<Bool>? = nil

    private var isOpen: Binding<Bool> {
        externalOpen ?? $internalOpen
    }

    var body: some View {
        // Each plan shows its 5-hour and weekly quotas inline. The full Usage pane opens only from a launch argument here.
        Card {
            if store.usageGroups.isEmpty {
                Text("No signed-in plan reports its limits.").font(.sans(15)).foregroundStyle(T.ink2).padding(16)
            }
            ForEach(Array(store.usageGroups.enumerated()), id: \.element.id) { i, l in
                if i > 0 { Hairline() }
                row(l)
            }
        }
        .sheet(isPresented: isOpen) { UsageSheet() }
    }

    /// The 5-hour and weekly windows (busiest model group of each); else the one summary window.
    private func windows(_ l: PlanLimits) -> [LimitWindow] {
        let picked = ["5-hour", "Weekly"].compactMap { label in
            l.windows.filter { $0.label.caseInsensitiveCompare(label) == .orderedSame }.max { $0.used < $1.used }
        }
        if !picked.isEmpty { return picked }
        return store.summaryWindow(l).map { [$0] } ?? []
    }

    private func row(_ l: PlanLimits) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Icon(l.provider.icon, size: 20, color: T.ink2).frame(width: 22)
                VStack(alignment: .leading, spacing: 1) {
                    Text(l.provider.shortName).font(.sans(16, .medium, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(1)
                    let source = store.limitSource(l)
                    if !source.isEmpty {
                        Text(source).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink3).lineLimit(1)
                    }
                }
            }
            ForEach(windows(l)) { w in windowLine(w) }
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
    }

    private func windowLine(_ w: LimitWindow) -> some View {
        let stale = w.isStale()
        let used = stale ? 0 : w.used
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Text(w.label).font(.sans(13, .medium, relativeTo: .footnote)).foregroundStyle(T.ink2)
                Spacer(minLength: 8)
                Text(stale ? "Reset" : "resets \(LimitText.resetsShort(w.resets))")
                    .font(.sans(12, relativeTo: .caption)).foregroundStyle(T.ink3).lineLimit(1)
                Text("\(Int((used * 100).rounded()))%")
                    .font(.sans(14, .semibold)).monospacedDigit()
                    .foregroundStyle(!stale && used >= 0.7 ? usageTint(used) : T.ink)
                    .frame(minWidth: 38, alignment: .trailing)
            }
            Meter(value: used, color: stale ? T.ink3 : usageTint(used), height: 3)
        }
        .padding(.leading, 32)
    }
}

/// Every connected plan's quotas in one card, with a note for providers that report none.
struct PlanLimitsCard: View {
    @Environment(AppStore.self) private var store

    /// The Macs that are not live, each with its last sync, since their quotas are cached readings.
    private var staleNote: String? {
        let away = store.machines.filter { store.link(of: $0.id) != .live }
        guard !away.isEmpty else { return nil }
        return away.map { store.multiMac ? "\($0.label): \(store.syncedLabel(of: $0.id))" : store.syncedLabel(of: $0.id) }.joined(separator: " · ")
    }

    var body: some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(store.usageGroups.enumerated()), id: \.element.id) { i, l in
                    if i > 0 { Hairline(inset: 0).padding(.vertical, 16) }
                    PlanLimitsBlock(limits: l)
                }
                if !store.usageGroups.isEmpty, let note = staleNote {
                    Text(note)
                        .font(.sans(13)).foregroundStyle(T.ink3).padding(.top, 14)
                }
                if store.usageGroups.isEmpty {
                    Text("No signed-in plan reports its limits.").font(.sans(15)).foregroundStyle(T.ink2)
                }
            }
        }
    }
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

/// Full plan quota view for signed-in AI coding CLIs on the Mac.
struct UsageSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Page {
                PlanLimitsCard()
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "Agent Quotas")
            } trailing: {
                RefreshButton { await store.refreshLive() }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }
}
