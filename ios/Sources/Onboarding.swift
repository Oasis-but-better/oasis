import SwiftUI

/// First run: what Oasis is, set up the Mac, pair, check tools, notifications.
struct OnboardingView: View {
    @Environment(AppStore.self) private var store

    enum Step: Int, CaseIterable {
        case welcome, how, mac, find, pair, checks, notify, done
        static let names = ["welcome", "how", "mac", "find", "pair", "checks", "notify", "done"]
    }
    @State private var step: Step = Step(rawValue: Step.names.firstIndex(of: UserDefaults.standard.string(forKey: "start") ?? "") ?? 0) ?? .welcome

    // Find
    @State private var scanning = true
    // Pair
    @State private var code = "481906"
    @State private var pairing = false
    @State private var pairError: String?
    /// Pair a real daemon (address and code) instead of the demo's scripted one.
    @State private var real = false
    @State private var pairModel = LivePairModel()
    // Checks
    @State private var checks: [CheckState] = Array(repeating: .waiting, count: 5)
    @State private var ghFixed = false
    @State private var checking = false

    enum CheckState: Equatable { case waiting, running, ok(String), failed(String), skipped }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            ScrollView {
                VStack(alignment: .leading, spacing: 22) { content }
                    .padding(.horizontal, 24)
                    .padding(.top, 20)
                    .padding(.bottom, 24)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .id(step)
                    .transition(.asymmetric(insertion: .move(edge: .trailing).combined(with: .opacity),
                                            removal: .move(edge: .leading).combined(with: .opacity)))
            }
            .scrollBounceBehavior(.basedOnSize)
            bottomBar
        }
        .background(T.canvas.ignoresSafeArea())
    }

    // MARK: Chrome

    private var topBar: some View {
        HStack(spacing: 12) {
            if step != .welcome {
                CircleButton(icon: "nav-arrow-left", label: "Back") { go(Step(rawValue: step.rawValue - 1)!) }
            } else {
                HeaderSpacer()
            }
            HStack(spacing: 4) {
                ForEach(Step.allCases.dropFirst(), id: \.self) { s in
                    Capsule().fill(s.rawValue <= step.rawValue ? T.accent : T.hairline).frame(height: 3)
                }
            }
            .opacity(step == .welcome ? 0 : 1)
            HeaderSpacer()
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
    }

    @ViewBuilder private var bottomBar: some View {
        VStack(spacing: 6) {
            switch step {
            case .welcome:
                Button("Get started") { go(.how) }.buttonStyle(.primary)
                Button("I already run Oasis on a Mac") { go(.find) }.buttonStyle(.oasis(.quiet))
            case .how:
                Button("Continue") { go(.mac) }.buttonStyle(.primary)
            case .mac:
                Button("I ran these on my Mac") { go(.find) }.buttonStyle(.primary)
            case .find:
                Text(scanning ? "Looking on your tailnet…" : "Tap your Mac to pair it.")
                    .font(.sans(13)).foregroundStyle(T.ink2).frame(minHeight: 50)
            case .pair:
                Button { pair() } label: {
                    if pairing || pairModel.busy { ProgressView().tint(T.onAccent) } else { Text("Pair this iPhone") }
                }
                .buttonStyle(.primary).disabled(real ? !pairModel.canSubmit : (pairing || code.count != 6))
            case .checks:
                if checks.contains(where: { if case .failed = $0 { return true }; return false }) {
                    Button("Check again") { runChecks() }.buttonStyle(.primary).disabled(checking)
                    Button("Skip GitHub for now") { checks[2] = .skipped; go(.notify) }.buttonStyle(.oasis(.quiet))
                } else {
                    Button("Continue") { go(.notify) }.buttonStyle(.primary).disabled(checking)
                }
            case .notify:
                Button("Turn on notifications") { store.notifyOnPR = true; go(.done) }.buttonStyle(.primary)
                Button("Not now") { store.notifyOnPR = false; go(.done) }.buttonStyle(.oasis(.quiet))
            case .done:
                Button("Create your first workspace") { finish(newWorkspace: true) }.buttonStyle(.primary)
                Button("Look around the demo first") { finish(newWorkspace: false) }.buttonStyle(.oasis(.quiet))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 24)
        .padding(.bottom, 8)
        .buttonStyleFullWidth()
    }

    // MARK: Steps

    @ViewBuilder private var content: some View {
        switch step {
        case .welcome: welcome
        case .how: how
        case .mac: mac
        case .find: find
        case .pair: pairView
        case .checks: checksView
        case .notify: notify
        case .done: done
        }
    }

    private var welcome: some View {
        VStack(alignment: .leading, spacing: 18) {
            Spacer(minLength: 60)
            Text("Your Mac does the work.\nYour phone runs it.").font(.serif(38)).foregroundStyle(T.ink)
            Text("Oasis runs Claude Code on your Mac. You plan with an agent, workers build in their own branches, and you review and merge from here.")
                .font(.sans(16)).foregroundStyle(T.ink2).lineSpacing(3)
        }
    }

    private var how: some View {
        VStack(alignment: .leading, spacing: 22) {
            title("How Oasis works", "Three roles. You only do the last one.")
            Card {
                howRow("chat-bubble", "One agent for each workspace", "Talks with you, asks what is unclear, pushes back, and splits work into tasks.")
                Hairline(inset: 64)
                howRow("cpu", "Workers in their own branches", "Each task gets a worker that plans, builds, runs your checks and opens a PR.")
                Hairline(inset: 64)
                howRow("git-pull-request", "You review and merge", "Read the summary and diff, ask for changes, or merge. All from this phone.")
            }
            HStack(spacing: 10) {
                Icon("shield-check", size: 18)
                Text("Code stays on your Mac. This iPhone reaches it over Tailscale, not a server.")
                    .font(.sans(13)).foregroundStyle(T.ink2)
            }
            .padding(.horizontal, 4)
        }
    }

    private var mac: some View {
        VStack(alignment: .leading, spacing: 20) {
            title("Set up your Mac", "Do this once on the Mac that stays on.")
            numbered(1, "Install Tailscale on the Mac and on this iPhone, and sign in to the same account.")
            numbered(2, "Install Oasis and start it.")
            CodeBlock(text: "brew install oasis\noasis start", copyable: true).padding(.leading, 38)
            numbered(3, "Make sure Claude Code and GitHub are signed in on the Mac.")
            CodeBlock(text: "claude login\ngh auth login", copyable: true).padding(.leading, 38)
            ShareLink(item: "brew install oasis && oasis start") {
                HStack(spacing: 8) { Icon("open-new-window", size: 16, color: T.accent); Text("Send these to my Mac") }
                    .font(.sans(14, .semibold)).foregroundStyle(T.accent)
            }
            .padding(.leading, 38)
        }
    }

    private var find: some View {
        VStack(alignment: .leading, spacing: 20) {
            title("Pick your Mac", "Macs on your tailnet that run Oasis.")
            Card {
                if scanning {
                    HStack(spacing: 12) { ProgressView(); Text("Searching").font(.sans(15)).foregroundStyle(T.ink2) }
                        .padding(16)
                } else {
                    Button { go(.pair) } label: {
                        Row(icon: "sf.macmini", title: "mac-mini", detail: "100.84.12.7 · Oasis 0.1.0") {
                            StatusDot(color: T.success); Chevron()
                        }
                    }
                    .buttonStyle(.plain)
                    Hairline()
                    Row(icon: "sf.laptopcomputer", title: "macbook-air", detail: "Oasis is not running") { Tag(text: "Offline") }
                        .opacity(0.55)
                }
            }
            Text("Not seeing your Mac? Check that Tailscale is on for both devices and that oasis start is still running.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
        }
        .task {
            scanning = true
            try? await Task.sleep(for: .seconds(1.4))
            withAnimation { scanning = false }
        }
    }

    @ViewBuilder private var pairView: some View {
        if real {
            VStack(alignment: .leading, spacing: 22) {
                title("Pair your Mac", "Run oasis pair on the Mac. It shows a pairing code.")
                LivePairForm(model: pairModel)
                Button("Use the demo instead") { withAnimation { real = false } }.buttonStyle(.oasis(.quiet))
            }
        } else {
            demoPairView
        }
    }

    private var demoPairView: some View {
        VStack(alignment: .leading, spacing: 22) {
            title("Enter the code", "Run oasis pair on mac-mini. It shows a pairing code.")
            ZStack {
                HStack(spacing: 8) {
                    ForEach(0..<6, id: \.self) { i in
                        let chars = Array(code)
                        Text(i < chars.count ? String(chars[i]) : "")
                            .font(.mono(26, .medium)).foregroundStyle(T.ink)
                            .frame(maxWidth: .infinity, minHeight: 58)
                            .background(T.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(pairError != nil ? T.danger : (i == chars.count ? T.accent : T.hairline), lineWidth: i == chars.count || pairError != nil ? 1.5 : 0.5))
                    }
                }
                TextField("", text: $code)
                    .keyboardType(.numberPad)
                    .textContentType(.oneTimeCode)
                    .foregroundStyle(.clear).tint(.clear)
                    .onChange(of: code) { code = String(code.filter(\.isNumber).prefix(6)); pairError = nil }
            }
            if let pairError {
                HStack(spacing: 8) { Icon("warning-triangle", size: 16, color: T.danger); Text(pairError).font(.sans(13)).foregroundStyle(T.danger) }
            } else {
                Text("Demo: 481906 pairs. Any other code shows the error.").font(.sans(13)).foregroundStyle(T.ink3)
            }
            Button("Pair a real Mac instead") { withAnimation { real = true } }.buttonStyle(.oasis(.quiet))
        }
    }

    private var checksView: some View {
        let rows: [(String, String, String)] = [
            ("sf.macmini", "Oasis on mac-mini", "Daemon and task board"),
            ("claude", "Claude Code", "Runs the agents and workers"),
            ("github", "GitHub CLI", "Clones repos and opens PRs"),
            ("git-branch", "git", "Worktrees for each worker"),
            ("code", "Xcode", "Optional, for iOS projects")]
        return VStack(alignment: .leading, spacing: 20) {
            title("Checking mac-mini", "Oasis needs these tools on the Mac.")
            Card {
                ForEach(rows.indices, id: \.self) { i in
                    if i > 0 { Hairline() }
                    Row(icon: rows[i].0, title: rows[i].1, detail: detail(i, rows[i].2)) { checkMark(checks[i]) }
                }
            }
            if case .failed = checks[2] {
                CodeBlock(text: "gh auth login", copyable: true)
                Text("Run this on mac-mini, then check again. You can skip it, but workers cannot open PRs until it is done.")
                    .font(.sans(13)).foregroundStyle(T.ink2)
            }
        }
        .task { if checks.allSatisfy({ $0 == .waiting }) { runChecks() } }
    }

    private var notify: some View {
        VStack(alignment: .leading, spacing: 22) {
            title("Know when it matters", "Oasis only notifies you when something needs you.")
            VStack(spacing: 8) {
                preview("help-circle", T.warning, "Fulcrum · Agent", "Asks 2 questions before planning")
                preview("git-pull-request", T.success, "Fulcrum · PR #52", "Ready to review · checks green")
                preview("warning-triangle", T.danger, "BTW ERP · Worker", "Stuck after 3 failed checks")
            }
            Text("You can change each kind later in Settings.").font(.sans(13)).foregroundStyle(T.ink2)
        }
    }

    private var done: some View {
        VStack(spacing: 14) {
            Spacer(minLength: 60)
            Icon("check-circle", size: 56, color: T.success)
                .padding(.bottom, 4)
            Text("You’re set.").font(.serif(40)).foregroundStyle(T.ink)
            Text("mac-mini is paired and ready. Create a workspace from a GitHub repo, a new repo, or an empty folder.")
                .font(.sans(16)).foregroundStyle(T.ink2).lineSpacing(3)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
    }

    // MARK: Pieces

    private func title(_ t: String, _ sub: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(t).font(.sans(28, .bold, relativeTo: .title)).foregroundStyle(T.ink)
            Text(sub).font(.sans(16)).foregroundStyle(T.ink2)
        }
    }

    private func howRow(_ icon: String, _ t: String, _ d: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Icon(icon, size: 22).frame(width: 34, height: 34).background(T.well, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(t).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                Text(d).font(.sans(14)).foregroundStyle(T.ink2)
            }
        }
        .padding(16)
    }

    private func numbered(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(n)").font(.mono(13, .medium)).foregroundStyle(T.ink2)
                .frame(width: 26, height: 26).background(T.well, in: Circle())
            Text(text).font(.sans(15)).foregroundStyle(T.ink).padding(.top, 3)
        }
    }

    private func preview(_ icon: String, _ tint: Color, _ who: String, _ what: String) -> some View {
        HStack(spacing: 12) {
            Icon(icon, size: 18, color: tint).frame(width: 34, height: 34).background(tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 1) {
                HStack { Text("OASIS").font(.mono(10)).foregroundStyle(T.ink3); Spacer(); Text("now").font(.mono(10)).foregroundStyle(T.ink3) }
                Text(who).font(.sans(14, .semibold)).foregroundStyle(T.ink)
                Text(what).font(.sans(13)).foregroundStyle(T.ink2)
            }
        }
        .padding(12)
        .glass(18)
    }

    private func detail(_ i: Int, _ fallback: String) -> String {
        switch checks[i] {
        case .ok(let s): return s
        case .failed(let s): return s
        case .skipped: return "Skipped · PRs are off"
        default: return fallback
        }
    }

    @ViewBuilder private func checkMark(_ s: CheckState) -> some View {
        switch s {
        case .waiting: Icon("circle", size: 18, color: T.ink3)
        case .running: ProgressView().controlSize(.small)
        case .ok: Icon("check-circle", size: 20, color: T.success)
        case .failed: Icon("xmark-circle", size: 20, color: T.danger)
        case .skipped: Icon("circle", size: 18, color: T.ink3)
        }
    }

    // MARK: Actions

    private func go(_ s: Step) {
        withAnimation(.snappy(duration: 0.32)) { step = s }
    }

    private func pair() {
        if real {
            Task { if await pairModel.submit(store) { go(.notify) } }
            return
        }
        pairing = true
        pairError = nil
        Task {
            try? await Task.sleep(for: .seconds(1))
            pairing = false
            if code == "481906" { go(.checks) } else { withAnimation { pairError = "That code did not match. Run oasis pair again for a new one." } }
        }
    }

    private func runChecks() {
        checking = true
        let results: [CheckState] = [.ok("Running · up 6 days"), .ok("Signed in · Max plan"),
                                     ghFixed ? .ok("Signed in as @you") : .failed("Not signed in"),
                                     .ok("2.47"), .ok("Xcode 27 · 3 simulators")]
        ghFixed = true
        Task {
            for i in results.indices {
                checks[i] = .running
                try? await Task.sleep(for: .seconds(0.45))
                withAnimation { checks[i] = results[i] }
            }
            checking = false
        }
    }

    private func finish(newWorkspace: Bool) {
        withAnimation(.snappy) { store.onboarded = true }
        store.flash("Paired with mac-mini")
        if newWorkspace {
            Task { try? await Task.sleep(for: .seconds(0.5)); store.openNewWorkspace = true }
        }
    }
}

private extension View {
    /// Primary buttons in the bottom bar fill the width.
    func buttonStyleFullWidth() -> some View {
        self.environment(\.fullWidthButtons, true)
    }
}

extension EnvironmentValues {
    @Entry var fullWidthButtons = false
}
