import SwiftUI

struct OnboardingView: View {
    enum Step: Int, CaseIterable {
        case welcome, mac, connect, checks, done
        static let names = ["welcome", "mac", "connect", "checks", "done"]
    }

    @Environment(AppStore.self) private var store
    @State private var step: Step
    @State private var forward = true
    @State private var connectModel = LivePairModel()

    init() {
        if let raw = UserDefaults.standard.string(forKey: "start"), let i = Step.names.firstIndex(of: raw) {
            _step = State(initialValue: Step(rawValue: i) ?? .welcome)
        } else {
            _step = State(initialValue: .welcome)
        }
    }

    var body: some View {
        Page(spacing: 24) {
            Group {
                switch step {
                case .welcome: welcome
                case .mac: mac
                case .connect: connectView
                case .checks: checksView
                case .done: done
                }
            }
            .id(step)
            .transition(
                .asymmetric(
                    insertion: .move(edge: forward ? .trailing : .leading).combined(with: .opacity),
                    removal: .move(edge: forward ? .leading : .trailing).combined(with: .opacity)
                )
            )
        }
        .clipped()
        .animation(.snappy(duration: 0.34), value: step)
        .safeAreaBar(edge: .top, spacing: 0) { header }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 10) { footer }
                .buttonStyleFullWidth()
                .padding(.horizontal, 20).padding(.top, 12).padding(.bottom, 10)
                .background(LinearGradient(stops: [.init(color: T.canvas.opacity(0), location: 0), .init(color: T.canvas, location: 0.35)],
                                           startPoint: .top, endPoint: .bottom))
                .animation(.snappy(duration: 0.25), value: step)
        }
        .background(T.canvas.ignoresSafeArea())
    }

    @ViewBuilder private var header: some View {
        HStack(spacing: 16) {
            if step != .welcome && step != .done {
                CircleButton(icon: "nav-arrow-left", label: "Back") {
                    if let prev = Step(rawValue: step.rawValue - 1) { go(prev) }
                }
            } else {
                HeaderSpacer()
            }
            progressBar
                .frame(maxWidth: 160)
                .frame(maxWidth: .infinity)
            if step == .checks {
                RefreshButton {
                    await store.refreshLive()
                }
            } else {
                HeaderSpacer()
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }

    private var progressBar: some View {
        let fraction = CGFloat(step.rawValue + 1) / CGFloat(Step.allCases.count)
        return GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(T.well)
                Capsule()
                    .fill(T.accent)
                    .frame(width: max(8, geo.size.width * fraction))
            }
        }
        .frame(height: 4)
        .animation(.snappy(duration: 0.34), value: step)
        .accessibilityLabel("Onboarding progress")
        .accessibilityValue("Step \(step.rawValue + 1) of \(Step.allCases.count)")
    }

    @ViewBuilder private var footer: some View {
        switch step {
        case .welcome:
            Button("Get started") { go(.mac) }.buttonStyle(.oasis(.primary))
        case .mac:
            Button("Continue") { go(.connect) }.buttonStyle(.oasis(.primary))
        case .connect:
            Button(action: connect) {
                if connectModel.busy { ProgressView().tint(T.onAccent) } else { Text("Connect") }
            }
            .buttonStyle(.oasis(.primary))
            .disabled(!connectModel.canSubmit)
            if !store.machines.isEmpty {
                Button("Skip") { go(.checks) }.buttonStyle(.oasis(.quiet))
            }
        case .checks:
            Button("Continue") { go(.done) }.buttonStyle(.oasis(.primary))
        case .done:
            Button("Create a workspace") { finish(newWorkspace: true) }.buttonStyle(.oasis(.primary))
            Button("Open Oasis") { finish(newWorkspace: false) }.buttonStyle(.oasis(.quiet))
        }
    }

    private var welcome: some View {
        VStack(alignment: .leading, spacing: 26) {
            VStack(alignment: .leading, spacing: 10) {
                Text("Oasis").font(.serif(46)).foregroundStyle(T.ink)
                Text("Give your coding agents work from your iPhone. They run on your Mac, and nothing goes through a server.")
                    .font(.sans(16)).foregroundStyle(T.ink2).lineSpacing(3)
            }
            Card {
                howRow("mail", "Ask an agent", "Tag Claude or Antigravity in the Inbox. You get one reply when the work is done.")
                Hairline()
                howRow("folder", "Workspaces and repos", "Clone GitHub repos or add local folders. Browse branches, pull requests and files.")
                Hairline()
                howRow("stats-up-square", "Your Mac at a glance", "See whether git, gh, Tailscale and the agent CLIs are ready, and how much quota is left.")
            }
            HStack(spacing: 10) {
                Icon("shield-check", size: 18)
                Text("Reaches your Macs directly over Tailscale.")
                    .font(.sans(13)).foregroundStyle(T.ink2)
            }
            .padding(.horizontal, 4)
        }
    }

    private var mac: some View {
        VStack(alignment: .leading, spacing: 20) {
            title("Set up your Mac", "Do this once on each Mac you want to manage.")
            numbered(1, "On your Mac, install Node and the GitHub CLI, then sign in to GitHub:")
            CodeBlock(text: "brew install node gh && gh auth login", copyable: true).padding(.leading, 38)
            numbered(2, "Install Oasis:")
            CodeBlock(text: "gh repo clone Oasis-but-better/oasis ~/.oasis/source && ~/.oasis/source/install.sh", copyable: true)
                .padding(.leading, 38)
            numbered(3, "Finish setup and start Oasis in the background:")
            CodeBlock(text: "oasis", copyable: true).padding(.leading, 38)
            numbered(4, "Show the QR code for this iPhone:")
            CodeBlock(text: "oasis pair", copyable: true).padding(.leading, 38)
            numbered(5, "Turn on Tailscale on your Mac and this iPhone, with the same account.")
        }
    }

    private var connectView: some View {
        VStack(alignment: .leading, spacing: 22) {
            title("Connect your Mac", "Scan the QR code from oasis pair, or pick or type the Mac's Tailscale name.")
            LivePairForm(model: connectModel, connect: connect)
        }
    }

    /// The Mac just connected. Onboarding is the one place that is about a single Mac before any workspace exists.
    private var mid: String { store.onboardingMachine?.id ?? "" }
    private var synced: Bool { store.liveSynced[mid] != nil }

    private var checksView: some View {
        let name = store.onboardingMachine?.label ?? connectModel.host
        return VStack(alignment: .leading, spacing: 20) {
            title("Checking \(name)", "Tools, workspace home, and agent CLIs reported by your Mac.")
            Card {
                Row(icon: store.onboardingMachine?.icon ?? "sf.macmini", title: "Oasis daemon",
                    detail: synced ? "Connected · \(store.macVersion(for: mid) ?? "")" : "Waiting for the Mac…") {
                    mark(synced ? true : nil)
                }
                Hairline()
                Row(icon: "folder", title: "Workspace home", detail: store.workspaceRoot(for: mid)?.abbreviatingHome ?? "~/Workspaces") {
                    mark(store.workspaceRoot(for: mid) != nil ? true : nil)
                }
                ForEach(orderedTools) { t in
                    Hairline()
                    Row(icon: toolIcon(t.name), title: t.name, detail: toolDetail(t)) {
                        mark(t.installed, optional: t.name == "xcodebuild")
                    }
                }
                ForEach(store.listedProviders(for: mid)) { p in
                    Hairline()
                    Row(icon: p.icon, title: p.title, detail: cliDetail(p)) {
                        mark(synced ? cliReady(p) : nil, optional: true)
                    }
                }
            }
            Text("Fix any missing items on your Mac with oasis, then tap refresh.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
        }
    }

    /// Required tools first; xcodebuild is optional and goes last.
    private var orderedTools: [MacTool] {
        let order = ["git", "gh", "tailscale"]
        return store.macTools(for: mid).sorted { (order.firstIndex(of: $0.name) ?? order.count) < (order.firstIndex(of: $1.name) ?? order.count) }
    }

    private func toolDetail(_ t: MacTool) -> String {
        let state = t.installed ? (t.version ?? "Installed") : "Not installed"
        return t.name == "xcodebuild" ? "\(state) · optional, for iOS builds" : state
    }

    private func toolIcon(_ name: String) -> String {
        switch name {
        case "gh": "github"
        case "tailscale": "shield-check"
        case "xcodebuild": "sf.hammer"
        default: "terminal"
        }
    }

    private func cliReady(_ p: Provider) -> Bool? {
        guard let w = store.workerClis(for: mid)[p] else { return false }
        return w.installed && w.signedIn
    }

    private func cliDetail(_ p: Provider) -> String {
        guard synced else { return "Waiting for the Mac…" }
        guard let w = store.workerClis(for: mid)[p], w.installed else {
            guard let w = store.workerClis(for: mid)[p], let app = w.appName else { return "Not installed" }
            return w.hint ?? "\(app) app installed, no CLI"
        }
        if !w.signedIn { return w.hint ?? "Not signed in" }
        return [w.email ?? w.account, w.plan ?? w.version].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private func mark(_ ok: Bool?, optional: Bool = false) -> some View {
        switch ok {
        case nil: ProgressView().controlSize(.small)
        case true?: Icon("check-circle", size: 20, color: T.success)
        case false?: Icon(optional ? "circle" : "xmark-circle", size: optional ? 18 : 20, color: optional ? T.ink3 : T.danger)
        }
    }

    private var done: some View {
        VStack(spacing: 14) {
            Spacer(minLength: 60)
            Icon("check-circle", size: 56, color: T.success)
                .padding(.bottom, 4)
            Text("You’re set.").font(.serif(40)).foregroundStyle(T.ink)
            Text("\(store.onboardingMachine?.label ?? "Your Mac") is connected. Ask an agent from the Inbox, or create a workspace.")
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

    // MARK: Actions

    private func connect() {
        Task { if await connectModel.submit(store, completeOnboarding: false) { go(.checks) } }
    }

    private func go(_ s: Step) {
        forward = s.rawValue >= step.rawValue
        withAnimation(.snappy(duration: 0.34)) { step = s }
    }

    private func finish(newWorkspace: Bool) {
        withAnimation(.snappy) { store.onboarded = true }
        if newWorkspace {
            Task { try? await Task.sleep(for: .seconds(0.5)); store.openNewWorkspace = true }
        }
    }
}

private extension View {
    func buttonStyleFullWidth() -> some View {
        self.environment(\.fullWidthButtons, true)
    }
}

extension EnvironmentValues {
    @Entry var fullWidthButtons = false
}
