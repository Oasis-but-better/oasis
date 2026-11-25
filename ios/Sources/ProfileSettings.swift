import SwiftUI

// MARK: - Profile

struct ProfileView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @State private var editing = false
    @State private var confirmSignOut = false
    @State private var week = false

    var body: some View {
        Page {
            VStack(spacing: 10) {
                Avatar(name: store.name, size: 76)
                Text(store.name).font(.serif(30)).foregroundStyle(T.ink)
                HStack(spacing: 6) {
                    Icon("github", size: 15)
                    Text("@\(store.github)").font(.mono(13)).foregroundStyle(T.ink2)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 8)

            // Capacity first: it decides whether new work can start.
            SectionLabel(text: "Plan limits")
            PlanLimitsSummary()

            SectionLabel(text: "This week")
            Button { week = true } label: {
                Card {
                    HStack(spacing: 8) {
                        ViewThatFits(in: .horizontal) {
                            Text(store.weekStats.map(\.short).joined(separator: " · ")).lineLimit(1)
                            Text(store.weekStats.prefix(2).map(\.short).joined(separator: " · ")).lineLimit(1)
                        }
                        .font(.sans(15, relativeTo: .body)).foregroundStyle(T.ink)
                        Spacer(minLength: 8)
                        Chevron()
                    }
                    .padding(.horizontal, 16).padding(.vertical, 14)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            // Everything Oasis signs in to, in one place; each row opens the page that manages it.
            SectionLabel(text: "Connections")
            Card {
                ForEach(Array(Connection.all.enumerated()), id: \.element) { i, c in
                    if i > 0 { Hairline() }
                    ConnectionRow(connection: c)
                }
            }

            SectionLabel(text: "Devices")
            MachinesCard()
            if AppStore.demoAllowed { DataSourceCard() }

            Card {
                Button { push(.settingsHome) } label: {
                    Row(icon: "settings", title: "Settings", detail: "Appearance, agents, review, alerts") { Chevron() }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.top, 8)

            DangerRow(icon: "log-out", title: "Sign out") { confirmSignOut = true }
        }
        .floatingHeader {
            MenuButton()
        } center: {
            HeaderTitle(title: "Profile")
        } trailing: {
            CircleButton(icon: "edit-pencil", label: "Edit profile") { editing = true }
        }
        .confirmSheet("Sign out of Oasis?", isPresented: $confirmSignOut, message: "This iPhone forgets every Mac. Workers keep running on the Macs.", confirm: "Sign out") { store.signOut() }
        .sheet(isPresented: $editing) { EditProfileSheet() }
        .sheet(isPresented: $week) { WeekSheet() }
    }

    private func link<Label: View>(_ page: SettingsPage, @ViewBuilder _ label: () -> Label) -> some View {
        Button { push(.settings(page)) } label: { label().contentShape(Rectangle()) }.buttonStyle(.plain)
    }
}

/// One week figure: a short form for the Profile row, a label and value for the week view.
struct WeekStat: Identifiable {
    let id: String
    let value: String
    let label: String
    let short: String
}

extension AppStore {
    var weekStats: [WeekStat] {
        let prs = mergedThisWeek, tasks = self.tasks.count + 9
        return [
            WeekStat(id: "prs", value: "\(prs)", label: "PRs merged", short: "\(prs) \(prs == 1 ? "PR" : "PRs")"),
            WeekStat(id: "tasks", value: "\(tasks)", label: "Tasks run", short: "\(tasks) tasks"),
            WeekStat(id: "time", value: "11.5 h", label: "Worker time", short: "11.5 h"),
            WeekStat(id: "first", value: "78%", label: "Checks passed first try", short: "78% first try"),
        ]
    }
}

/// The week in full: the same figures as Profile's row, one per line.
struct WeekSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Page {
                Card {
                    ForEach(Array(store.weekStats.enumerated()), id: \.element.id) { i, s in
                        if i > 0 { Hairline() }
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(s.label).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                            Spacer(minLength: 8)
                            Text(s.value).font(.mono(17, .medium)).foregroundStyle(T.ink).lineLimit(1).fixedSize()
                        }
                        .padding(.horizontal, 16).padding(.vertical, 14)
                    }
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "This week")
            } trailing: {
                HeaderSpacer()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }
}

struct EditProfileSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""

    var body: some View {
        NavigationStack {
            Page {
                Avatar(name: name.isEmpty ? "?" : name, size: 64).frame(maxWidth: .infinity)
                SectionLabel(text: "Name")
                TextField("Your name", text: $name)
                    .font(.sans(17))
                    .padding(16)
                    .background(T.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                Text("Agents use this name when they talk to you.").font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Edit profile")
            } trailing: {
                CircleButton(icon: "check", label: "Save") { store.name = name; dismiss() }
            }
        }
        .onAppear { name = store.name }
        .presentationDetents([.medium])
    }
}

// MARK: - Settings

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    /// True when opened from Profile; the header then goes back instead of opening the sidebar.
    var pushed = false

    var body: some View {
        @Bindable var store = store
        Page {
            SectionLabel(text: "Appearance")
            Segmented(options: Appearance.allCases.map { ($0, $0.rawValue) }, selection: $store.appearance)
            Card {
                Row(icon: "flash", title: "Haptics", detail: "Taps and alerts") {
                    Toggle("", isOn: $store.haptics).labelsHidden().tint(T.toggle)
                }
            }

            SectionLabel(text: "Agents")
            Card {
                link("chat-bubble", "Agent", store.pushback.rawValue, .lead)
                Hairline()
                link("cpu", "Workers", "\(store.maxWorkers) at once", .workers)
                Hairline()
                link("key", "API keys", "\(store.apiKeys.values.filter(\.isSet).count) set", .keys)
                Hairline()
                link("sf.macmini", "Mac", store.macOffline ? store.link.short.capitalized : store.primaryMachineName, .mac)
            }

            SectionLabel(text: "Review")
            Card {
                link("github", "GitHub", store.mergeMethod.rawValue, .github)
                Hairline()
                link("bell", "Notifications", store.notifyOnPR ? "On" : "Off", .notifications)
            }

            SectionLabel(text: "Developer")
            Card {
                if AppStore.demoAllowed {
                    link("warning-triangle", "Simulate errors", activeSims, .simulate)
                    Hairline()
                    Button { store.reset(); store.flash("Demo reset") } label: { Row(icon: "refresh-double", title: "Reset the demo") }
                        .buttonStyle(.plain)
                    Hairline()
                }
                Button { store.signOut() } label: { Row(icon: "play", title: AppStore.demoAllowed ? "Replay onboarding" : "Forget Macs and set up again") }
                    .buttonStyle(.plain)
            }
            Card {
                link("help-circle", "About", "0.1 stub", .about)
            }
        }
        .floatingHeader {
            if pushed { BackButton() } else { MenuButton() }
        } center: {
            HeaderTitle(title: "Settings")
        } trailing: {
            HeaderSpacer()
        }
    }

    private var activeSims: String {
        let n = [store.macOffline, store.claudeSignedOut, store.nearLimit, store.mergeConflict].filter { $0 }.count
        return n == 0 ? "Off" : "\(n) on"
    }

    private func link(_ icon: String, _ title: String, _ value: String, _ page: SettingsPage) -> some View {
        Button { push(.settings(page)) } label: {
            Row(icon: icon, title: title) { ValueChevron(value: value) }
        }
        .buttonStyle(.plain)
    }
}

struct SettingsPageView: View {
    @Environment(AppStore.self) private var store
    let page: SettingsPage

    var body: some View {
        Page { content }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: title) } trailing: { HeaderSpacer() }
    }

    private var title: String {
        switch page {
        case .lead: return "Agent"
        case .keys: return "API keys and balances"
        case .workers: return "Workers"
        case .github: return "GitHub"
        case .notifications: return "Notifications"
        case .mac: return "Mac"
        case .simulate: return "Simulate errors"
        case .about: return "About"
        }
    }

    @ViewBuilder private var content: some View {
        @Bindable var store = store
        switch page {
        case .lead:
            Card {
                Row(icon: store.leadModel.info.icon, title: "Agent", detail: store.leadModel.info.title) {
                    LeadPicker(selection: $store.leadModel)
                }
            }
            SectionLabel(text: "How hard the agent pushes back")
            Segmented(options: Pushback.allCases.map { ($0, $0.rawValue) }, selection: $store.pushback)
            Text(pushbackNote).font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)
            Card {
                toggle("Ask before planning", "The agent asks what is unclear before it splits work", $store.askFirst)
            }
            SectionLabel(text: "Long conversations")
            Card {
                Menu {
                    ForEach([30, 40, 50, 60, 70], id: \.self) { n in Button("\(n)% of context") { store.compactPrune = n } }
                } label: { Row(icon: nil, title: "Drop old tool output at", detail: "No model call; the agent can run a tool again") { ValueChevron(value: "\(store.compactPrune)%") } }
                .buttonStyle(.plain)
                Hairline(inset: 16)
                Menu {
                    ForEach([70, 80, 90], id: \.self) { n in Button("\(n)% of context") { store.compactSummary = max(n, store.compactPrune + 5) } }
                } label: { Row(icon: nil, title: "Summarize older turns at", detail: "Decisions are saved first") { ValueChevron(value: "\(store.compactSummary)%") } }
                .buttonStyle(.plain)
                Hairline(inset: 16)
                Menu {
                    ForEach([4, 6, 10, 15, 20], id: \.self) { n in Button("\(n) turns") { store.compactKeep = n } }
                } label: { Row(icon: nil, title: "Keep word for word", detail: "Your latest messages stay as written") { ValueChevron(value: "\(store.compactKeep) turns") } }
                .buttonStyle(.plain)
                Hairline(inset: 16)
                Menu {
                    Button("Same as the agent") { store.compactModel = "" }
                    ForEach(LeadProvider.all.filter { $0.ready != false }) { p in
                        Menu(p.title) {
                            ForEach(p.models, id: \.id) { m in Button(m.name ?? m.id) { store.compactModel = "\(p.id)/\(m.id)" } }
                        }
                    }
                } label: { Row(icon: nil, title: "Summary model") { ValueChevron(value: store.compactModel.isEmpty ? "Same as the agent" : String(store.compactModel.split(separator: "/", maxSplits: 1).last ?? "")) } }
                .buttonStyle(.plain)
                Hairline(inset: 16)
                toggle("Keep decisions in the repo", "Workers update docs/decisions.md in their PRs", $store.decisionsExport)
            }
            SectionLabel(text: "Skills the agent loads")
            Card {
                skill("oasis-lead", "Plans, delegates and reports")
                Hairline(inset: 16)
                skill("pr-writer", "Writes PR summaries")
                Hairline(inset: 16)
                skill("test-first", "Asks for a failing check before a fix")
            }

        case .workers:
            Card {
                Row(icon: store.workerProvider.icon, title: "Agent", detail: "Builds each task in its own branch") {
                    ProviderPicker(selection: $store.workerProvider)
                }
                Hairline()
                Row(icon: "cpu", title: "At most at once") {
                    Stepper("", value: $store.maxWorkers, in: 1...6).labelsHidden().fixedSize()
                    Text("\(store.maxWorkers)").font(.mono(15)).frame(width: 18)
                }
                Hairline()
                Row(icon: "refresh-double", title: "Retries before stopping") {
                    Stepper("", value: $store.retryLimit, in: 1...5).labelsHidden().fixedSize()
                    Text("\(store.retryLimit)").font(.mono(15)).frame(width: 18)
                }
                Hairline()
                Menu {
                    ForEach([5, 10, 20, 40], id: \.self) { n in Button("\(n) min") { store.checkTimeout = n } }
                } label: { Row(icon: "timer", title: "Check timeout") { ValueChevron(value: "\(store.checkTimeout) min") } }
                .buttonStyle(.plain)
            }
            Card {
                ForEach(Array(Provider.allCases.filter { store.mode == .demo || store.workerClis[$0]?.installed == true }.enumerated()), id: \.element) { i, p in
                    if i > 0 { Hairline() }
                    Row(icon: p.icon, title: "Default model", detail: p.title) {
                        WorkerModelPicker(provider: p, selection: Binding(
                            get: { store.macWorkerModels[p] },
                            set: { store.macWorkerModels[p] = $0 }))
                    }
                }
            }
            Text("Used when a workspace or task picks no model. \"CLI default\" passes no model flag.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)
            Text("More workers finish sooner but use your plan faster. A worker that fails its check \(store.retryLimit) times stops and asks you.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)
            Card {
                toggle("Open a PR when checks pass", "Otherwise the worker waits for you", $store.autoOpenPR)
                Hairline(inset: 16)
                Row(icon: nil, title: "Run checks on the Mac", detail: "Oasis runs them itself, never the worker") { Icon("lock", size: 16, color: T.ink3) }
            }

        case .github:
            Card {
                Row(icon: "github", title: "@\(store.github)", detail: "Signed in with gh on \(store.primaryMachineName)") { StatusDot(color: T.success) }
                Hairline()
                Row(icon: "open-new-window", title: "Open links in") { ValueChevron(value: "Oasis") }
            }
            SectionLabel(text: "Merge with")
            Segmented(options: MergeMethod.allCases.map { ($0, $0 == .merge ? "Merge" : $0.rawValue) }, selection: $store.mergeMethod)
            Card {
                toggle("Delete the branch after merge", "Also removes the worker's worktree", $store.deleteBranch)
                Hairline(inset: 16)
                toggle("Rebase open PRs after a merge", "Their workers rebase on the new main and re-run the check", $store.autoRebase)
                Hairline(inset: 16)
                toggle("Wait for GitHub Actions", "Merge stays off until Actions pass", $store.requireActions)
                Hairline(inset: 16)
                Row(icon: nil, title: "Open PRs as", detail: "Ready for review, never draft") { Icon("lock", size: 16, color: T.ink3) }
            }

        case .notifications:
            Card {
                Row(icon: nil, title: "Push notifications", detail: store.pushNote) {
                    Toggle("", isOn: Binding(get: { store.pushEnabled && store.pushConfigured }, set: { store.setPush($0) }))
                        .labelsHidden().tint(T.toggle)
                        .disabled(!store.pushConfigured || store.mode != .live)
                }
            }
            Card {
                toggle("An agent asks a question", nil, $store.notifyQuestions)
                Hairline(inset: 16)
                toggle("A PR is ready", nil, $store.notifyOnPR)
                Hairline(inset: 16)
                toggle("A worker is stuck", nil, $store.notifyStuck)
                Hairline(inset: 16)
                toggle("A PR is merged", nil, $store.notifyMerged)
            }
            Card {
                toggle("Quiet hours", "22:00 to 08:00 · only stuck workers break through", $store.quietHours)
            }

        case .mac:
            MacSettings()

        case .keys:
            APIKeysView()

        case .simulate:
            Card {
                Row(icon: nil, title: "Link to \(store.primaryMachineName)", detail: "Cached snapshot, queued messages") { EmptyView() }
                Segmented(options: LinkState.allCases.map { ($0, $0.title) }, selection: $store.link)
                    .padding(.horizontal, 12).padding(.bottom, 12)
                Hairline(inset: 16)
                toggle("Claude Code signed out", "Agent replies fail with a fix", $store.claudeSignedOut)
                Hairline(inset: 16)
                toggle("Plan limit near full", "Workers queue, plan warns", $store.nearLimit)
                Hairline(inset: 16)
                toggle("Next merge conflicts", "Merge is blocked with a fix", $store.mergeConflict)
            }
            Text("Turn these on, then walk the app to see each error state.").font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)

        case .about:
            VStack(spacing: 8) {
                Text("Oasis").font(.serif(34)).foregroundStyle(T.ink)
                Text("0.1 · throwaway stub").font(.mono(13)).foregroundStyle(T.ink2)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 12)
            Card {
                Row(icon: "page", title: "Plus Jakarta Sans, DM Mono", detail: "SIL Open Font License")
                Hairline()
                Row(icon: "box-iso", title: "Iconoir", detail: "MIT License")
            }
        }
    }

    private var pushbackNote: String {
        switch store.pushback {
        case .gentle: return "Flags conflicts, then does what you ask."
        case .balanced: return "Stops and asks when a request undoes an earlier choice or risks the plan."
        case .firm: return "Questions scope, asks for a check first, and argues for the simpler plan."
        }
    }

    private func toggle(_ title: String, _ detail: String?, _ on: Binding<Bool>) -> some View {
        Row(icon: nil, title: title, detail: detail) {
            Toggle("", isOn: on).labelsHidden().tint(T.toggle)
        }
    }

    private func skill(_ name: String, _ detail: String) -> some View {
        Row(icon: nil, title: name, detail: detail) { Icon("check", size: 16, color: T.success) }
    }
}

/// The Mac's connection, agents and tools.
struct MacSettings: View {
    @Environment(AppStore.self) private var store
    @State private var confirmDisconnect = false

    var body: some View {
        Card {
            Row(icon: "sf.macmini", title: store.primaryMachineName, detail: store.macDetail) {
                StatusDot(color: store.link.color)
            }
            Hairline()
            Row(icon: "tailscale", title: "Tailscale") { Text(store.machines.first?.address ?? "—").font(.mono(13)).foregroundStyle(T.ink2) }
            Hairline()
            Row(icon: "cpu", title: "Workers busy") { Text("\(store.busyWorkers) of \(store.maxWorkers)").font(.mono(13)).foregroundStyle(T.ink2) }
        }
        SectionLabel(text: "Agents")
        Card {
            ForEach(Array(Provider.allCases.enumerated()), id: \.element) { i, p in
                if i > 0 { Hairline() }
                Row(icon: p.icon, title: p.title, detail: store.isConnected(p) ? "\(p.version) · \(p.plan)" : (p == .claude ? "Run claude login on the Mac" : "\(p.version) · not signed in")) {
                    if store.isConnected(p) { StatusDot(color: T.success) } else { Tag(text: p == .claude ? "Signed out" : "Off", color: p == .claude ? T.danger : T.ink2) }
                }
            }
        }
        SectionLabel(text: "Tools")
        Card {
            tool("github", "gh", "Signed in as @\(store.github)")
            Hairline()
            tool("git-branch", "git", "2.47")
            Hairline()
            tool("code", "xcodebuild", "Xcode 27 · 3 simulators")
        }
        DangerRow(icon: "wifi-off", title: "Disconnect this iPhone") { confirmDisconnect = true }
            .confirmSheet("Disconnect from \(store.primaryMachineName)?", isPresented: $confirmDisconnect, message: "Workers keep running on the Mac. Connect again to see them.", confirm: "Disconnect") { store.signOut() }
    }

    private func tool(_ icon: String, _ name: String, _ detail: String) -> some View {
        HStack(spacing: 14) {
            Icon(icon, size: 20).frame(width: 22)
            Text(name).font(.mono(15)).foregroundStyle(T.ink)
            Spacer()
            Text(detail).font(.sans(13)).foregroundStyle(T.ink2)
            Icon("check-circle", size: 16, color: T.success)
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
    }
}
