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

    /// "Synced 2:41 PM", for screens that show the cached snapshot.
    var syncedLabel: String { syncedLabel(of: primaryMachineName) }

    /// "Synced 8:40 AM" for one machine's cached snapshot.
    func syncedLabel(of machine: String) -> String {
        if mode == .live {
            guard let d = liveSynced[machine] else { return "Not synced yet" }
            return "Synced \(d.formatted(date: .omitted, time: .shortened))"
        }
        let d = machine == primaryMachineName ? lastSynced : Self.today(8, 40)
        return "Synced \(d.formatted(date: .omitted, time: .shortened))"
    }

    /// "6 days", "3 hours", "12 min": how long the first Mac's daemon has run, from `machine.started_at`.
    var macUptime: String? {
        guard let t = macStartedAt else { return nil }
        let s = max(0, Int(Date.now.timeIntervalSince(t)))
        if s >= 86_400 { let d = s / 86_400; return "\(d) \(d == 1 ? "day" : "days")" }
        if s >= 3600 { let h = s / 3600; return "\(h) \(h == 1 ? "hour" : "hours")" }
        return "\(max(1, s / 60)) min"
    }

    /// The detail line under the first Mac in Profile and Mac settings.
    var macDetail: String {
        switch link {
        case .live: macUptime.map { "Online · up \($0)" } ?? "Online"
        case .reconnecting: "Reconnecting · synced \(lastSynced.formatted(date: .omitted, time: .shortened))"
        case .unavailable: "Not answering · last seen \(lastSynced.formatted(date: .omitted, time: .shortened))"
        case .offline: "This iPhone is offline"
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
            strip(title: "\(machine) is not answering", detail: "Asleep or off Tailscale · \(synced.lowercasedFirst) · messages wait here", color: T.danger) {
                Icon("wifi-off", size: 18, color: T.danger)
            }
        case .offline:
            strip(title: "This iPhone is offline", detail: "\(synced) · messages wait here", color: T.ink2) {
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

    /// The reset time has passed, so `used` is the old window's number, not the current one.
    func isStale(now: Date = .now) -> Bool { resets <= now }
}

/// The quotas one provider's plan reports, read by the daemon from the CLI on the Mac.
struct PlanLimits: Identifiable {
    var id: Provider { provider }
    let provider: Provider
    /// The vendor plan as the limit reports it ("Max 20x", "AI Pro"); nil when the daemon sent none.
    var plan: String? = nil
    let windows: [LimitWindow]
    /// When the daemon last read the numbers.
    let updated: Date
    /// Read from the lead's own provider replies (`source: "lead"`), not from the worker CLI: its plan is the lead's, not the CLI's.
    var fromLead = false
}

extension AppStore {
    /// "Claude · Max 20x". A row the lead's replies made has its own plan only; a worker CLI row falls back to the
    /// CLI's plan.
    func limitTitle(_ l: PlanLimits) -> String {
        let plan = l.plan ?? (l.fromLead || mode != .live ? nil : workerClis[l.provider]?.plan)
        guard let plan, !plan.isEmpty else { return l.provider.limitVendor }
        return "\(l.provider.limitVendor) · \(plan)"
    }

    /// Plans of signed-in providers that report quotas. Antigravity reports none we can read yet.
    var planLimits: [PlanLimits] {
        if mode == .live { return livePlanLimits }
        let now = Date.now
        var out: [PlanLimits] = []
        if isConnected(.claude) {
            out.append(PlanLimits(provider: .claude, plan: "Max 20x", windows: [
                LimitWindow(label: "Current session", used: nearLimit ? 0.64 : 0.31, resets: now.addingTimeInterval(2 * 3600 + 10 * 60)),
                LimitWindow(label: "Current week", used: weeklyUsage, resets: Self.next(weekday: 2, hour: 9, minute: 0, after: now)),
            ], updated: now.addingTimeInterval(-120)))
        }
        if isConnected(.codex) {
            out.append(PlanLimits(provider: .codex, plan: "Pro", windows: [
                LimitWindow(label: "5h limit", used: 0.08, resets: now.addingTimeInterval(3 * 3600 + 40 * 60)),
                LimitWindow(label: "Weekly limit", used: 0.12, resets: Self.next(weekday: 5, hour: 14, minute: 20, after: now)),
            ], updated: now.addingTimeInterval(-25 * 60)))
        }
        if isConnected(.antigravity) {
            // Antigravity reports only the Gemini Models group.
            out.append(PlanLimits(provider: .antigravity, plan: "AI Pro", windows: [
                LimitWindow(label: "5-hour", group: "Gemini Models", used: 0.22, resets: now.addingTimeInterval(1 * 3600 + 50 * 60)),
                LimitWindow(label: "Weekly", group: "Gemini Models", used: 0.41, resets: Self.next(weekday: 6, hour: 8, minute: 0, after: now)),
            ], updated: now.addingTimeInterval(-9 * 60)))
        }
        return out
    }

    /// The next date after `now` on `weekday` (1 is Sunday) at the given time.
    static func next(weekday: Int, hour: Int, minute: Int, after now: Date) -> Date {
        Calendar.current.nextDate(after: now, matching: DateComponents(hour: hour, minute: minute, weekday: weekday),
                                  matchingPolicy: .nextTime) ?? now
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

/// One provider's quotas: each window's share used, a meter, and when it resets.
struct PlanLimitsBlock: View {
    @Environment(AppStore.self) private var store
    let limits: PlanLimits

    var body: some View {
        let windows = limits.windows
        let groupCount = Set(windows.compactMap(\.group)).count
        VStack(alignment: .leading, spacing: 14) {
            AdaptiveStack {
                HStack(spacing: 10) {
                    Icon(limits.provider.icon, size: 22)
                    Text(store.limitTitle(limits)).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                        .lineLimit(1).layoutPriority(1)
                }
                Spacer(minLength: 0)
                // Fresh readings say nothing; only an old one (or a link that is down) needs a note.
                if store.link != .live {
                    Text(store.syncedLabel).font(.sans(13)).foregroundStyle(T.ink3).multilineTextAlignment(.trailing)
                } else if Date.now.timeIntervalSince(limits.updated) > 3600 {
                    Text("Updated \(LimitText.ago(limits.updated))").font(.sans(13)).foregroundStyle(T.ink3).multilineTextAlignment(.trailing)
                }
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
    /// The most-used live window of one provider; a window already reset counts only when nothing else is left.
    func busiestWindow(_ l: PlanLimits) -> LimitWindow? {
        l.windows.filter { !$0.isStale() }.max { $0.used < $1.used } ?? l.windows.first
    }

    /// A one-line warning for the busiest window at 80% or more, from the real readings. Nil below that.
    /// The Mac queues a provider's tasks at 95%, so only then does the line say new tasks wait.
    var limitNotice: String? {
        let hot = planLimits.compactMap { l in busiestWindow(l).flatMap { $0.isStale() || $0.used < 0.8 ? nil : (l.provider, $0) } }
        guard let (p, w) = hot.max(by: { $0.1.used < $1.1.used }) else { return nil }
        let head = "\(p.shortName) \(w.label.lowercased()) \(Int((w.used * 100).rounded()))% · resets \(LimitText.resetsShort(w.resets))"
        return w.used >= 0.95 ? head + " · new tasks wait" : head
    }

    /// True when a queued task of the workspace waits on a provider whose window is nearly full.
    func waitingForLimit(_ ws: Workspace) -> Bool {
        tasks(in: ws.id).contains { t in
            guard case .queued = t.status, let l = planLimits.first(where: { $0.provider == t.provider }) else { return false }
            return l.windows.contains { !$0.isStale() && $0.used >= 0.8 }
        }
    }
}

/// Home's limit warning: one line, shown only above 80%. Opens the Usage sheet.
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
    @State private var open = false

    var body: some View {
        Button { open = true } label: {
            Card {
                if store.planLimits.isEmpty {
                    Text("No signed-in plan reports its limits.").font(.sans(15)).foregroundStyle(T.ink2).padding(16)
                }
                ForEach(Array(store.planLimits.enumerated()), id: \.element.id) { i, l in
                    if i > 0 { Hairline() }
                    row(l)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .sheet(isPresented: $open) { UsageSheet() }
    }

    private func row(_ l: PlanLimits) -> some View {
        let w = store.busiestWindow(l)
        let stale = w?.isStale() ?? true
        let used = stale ? 0 : (w?.used ?? 0)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Icon(l.provider.icon, size: 20, color: T.ink2).frame(width: 22)
                ViewThatFits(in: .horizontal) {
                    Text(w.map { "\(l.provider.shortName) · \($0.label.lowercased())" } ?? l.provider.shortName).lineLimit(1)
                    Text(l.provider.shortName).lineLimit(1)
                }
                .font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink)
                Spacer(minLength: 8)
                Text(stale ? "—" : "\(Int((used * 100).rounded()))%").font(.sans(15)).monospacedDigit()
                    .foregroundStyle(!stale && used >= 0.7 ? usageTint(used) : T.ink2)
                Chevron()
            }
            Meter(value: used, color: stale ? T.ink3 : usageTint(used), height: 3).padding(.leading, 32)
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
    }
}

/// Every connected plan's quotas in one card, with a note for providers that report none.
struct PlanLimitsCard: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(store.planLimits.enumerated()), id: \.element.id) { i, l in
                    if i > 0 { Hairline(inset: 0).padding(.vertical, 16) }
                    PlanLimitsBlock(limits: l)
                }
                if store.machines.count > 1 && !store.planLimits.isEmpty {
                    Text("Limits belong to your accounts, so every machine signed in to them draws from the same windows.")
                        .font(.sans(14)).foregroundStyle(T.ink2).padding(.top, 16)
                }
                if store.planLimits.isEmpty {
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
