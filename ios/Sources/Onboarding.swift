import SwiftUI

/// First run: what Oasis is, set up the Mac, connect to a real daemon, then the Mac's own checks.
struct OnboardingView: View {
    @Environment(AppStore.self) private var store

    enum Step: Int, CaseIterable {
        case welcome, how, mac, connect, checks, done
        static let names = ["welcome", "how", "mac", "connect", "checks", "done"]
    }
    @State private var step: Step = Step(rawValue: Step.names.firstIndex(of: UserDefaults.standard.string(forKey: "start") ?? "") ?? 0) ?? .welcome
    @State private var connectModel = LivePairModel()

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
            .scrollDismissesKeyboard(.interactively)
            bottomBar
        }
        .background(T.canvas.ignoresSafeArea())
    }

    // MARK: Chrome

    private var topBar: some View {
        HStack(spacing: 12) {
            if step != .welcome, step != .checks, step != .done {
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
                Button("I already run Oasis on a Mac") { go(.connect) }.buttonStyle(.oasis(.quiet))
            case .how:
                Button("Continue") { go(.mac) }.buttonStyle(.primary)
            case .mac:
                Button("Oasis runs on my Mac") { go(.connect) }.buttonStyle(.primary)
            case .connect:
                Button { Task { if await connectModel.submit(store) { go(.checks) } } } label: {
                    if connectModel.busy { ProgressView().tint(T.onAccent) } else { Text("Connect") }
                }
                .buttonStyle(.primary).disabled(!connectModel.canSubmit)
            case .checks:
                Button("Continue") { go(.done) }.buttonStyle(.primary).disabled(!synced)
            case .done:
                Button("Create your first workspace") { finish(newWorkspace: true) }.buttonStyle(.primary)
                Button("Not now") { finish(newWorkspace: false) }.buttonStyle(.oasis(.quiet))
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
        case .connect: connectView
        case .checks: checksView
        case .done: done
        }
    }

    private var welcome: some View {
        VStack(alignment: .leading, spacing: 18) {
            Spacer(minLength: 60)
            Text("Your Mac does the work.\nYour phone runs it.").font(.serif(38)).foregroundStyle(T.ink)
            Text(store.agentsOn
                 ? "Oasis runs coding agents on your Mac. You plan with an agent, workers build in their own branches, and you review and merge from here."
                 : "Oasis keeps an eye on your Mac. It guides the setup, tracks your workspaces and their GitHub repos, and shows your agent CLIs and their usage.")
                .font(.sans(16)).foregroundStyle(T.ink2).lineSpacing(3)
        }
    }

    private var how: some View {
        VStack(alignment: .leading, spacing: 22) {
            title("How Oasis works", store.agentsOn ? "Three roles. You only do the last one." : "Everything stays on your Mac. This phone looks in.")
            if store.agentsOn { Card {
                howRow("chat-bubble", "One agent for each workspace", "Talks with you, asks what is unclear, pushes back, and splits work into tasks.")
                Hairline(inset: 64)
                howRow("cpu", "Workers in their own branches", "Each task gets a worker that plans, builds, runs your checks and opens a PR.")
                Hairline(inset: 64)
                howRow("git-pull-request", "You review and merge", "Read the summary and diff, ask for changes, or merge. All from this phone.")
            } } else { Card {
                howRow("check-circle", "Set up the Mac", "GitHub, Xcode and your agent CLIs, each with the step that fixes it.")
                Hairline(inset: 64)
                howRow("folder", "Browse your workspaces", "Files, pull requests, branches and the commit graph of every repo.")
                Hairline(inset: 64)
                howRow("stats-up-square", "Track your agent CLIs", "Which account each one uses, and how much of its plan is left.")
            } }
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
            title("Set up your Mac", "Do this once, at the Mac that stays on.")
            numbered(1, "On the Mac: install Oasis and run oasis. It walks you through setup and shows the Mac's name.")
            CodeBlock(text: "oasis", copyable: true).padding(.leading, 38)
            numbered(2, "Turn Tailscale on here and on the Mac, signed in to the same account.")
            Text("Works anywhere Tailscale is on, at home or away. Nothing goes through a server, and nothing is reachable from the internet.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.leading, 38)
        }
    }

    private var connectView: some View {
        VStack(alignment: .leading, spacing: 22) {
            title("Connect your Mac", "Pick your Mac, or type its name. Any other Mac with Oasis on your tailnet joins on its own.")
            LivePairForm(model: connectModel)
        }
    }

    // MARK: Checks, read from the Mac's snapshot

    private var synced: Bool { store.mode == .live && !store.liveSynced.isEmpty }

    private var checksView: some View {
        let name = store.machines.first?.id ?? connectModel.host
        return VStack(alignment: .leading, spacing: 20) {
            title("Checking \(name)", "What the Mac reports about its tools.")
            Card {
                Row(icon: store.machines.first?.icon ?? "sf.macmini", title: "Oasis", detail: synced ? "Connected · \(store.machines.first?.version ?? "")" : "Waiting for the Mac…") {
                    mark(synced ? true : nil)
                }
                if store.agentsOn {
                    Hairline()
                    Row(icon: leadProvider?.icon ?? "sparks", title: "Workspace agent", detail: leadDetail) { mark(synced ? leadProvider?.ready : nil) }
                }
                ForEach(store.listedProviders) { p in
                    Hairline()
                    Row(icon: p.icon, title: p.title, detail: cliDetail(p)) { mark(synced ? cliReady(p) : nil, optional: true) }
                }
            }
            Text(store.agentsOn ? "Fix anything missing on the Mac with oasis, then pull to refresh later. You need the workspace agent and at least one worker."
                 : "Fix anything missing on the Mac with oasis, then pull to refresh later. The Mac page lists each step.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
        }
    }

    private var leadProvider: LeadProvider? { store.leadCatalog.first { $0.id == store.leadModel.provider } }

    private var leadDetail: String {
        guard synced else { return "Waiting for the Mac…" }
        guard let p = leadProvider else { return "No agent chosen · run oasis on the Mac" }
        return p.ready == true ? "\(p.title) · \(store.leadModel.model)" : "\(p.title) · \(p.vendor ? "not signed in" : "no key") on the Mac"
    }

    private func cliReady(_ p: Provider) -> Bool? {
        guard let w = store.workerClis[p] else { return false }
        return w.installed && w.signedIn
    }

    private func cliDetail(_ p: Provider) -> String {
        guard synced else { return "Waiting for the Mac…" }
        guard let w = store.workerClis[p], w.installed else { return "Not installed" }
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
            Text("\(store.machines.first?.id ?? "Your Mac") is connected. Create a workspace from a GitHub repo, a new repo, or an empty folder.")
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

    private func go(_ s: Step) {
        withAnimation(.snappy(duration: 0.32)) { step = s }
    }

    private func finish(newWorkspace: Bool) {
        withAnimation(.snappy) { store.onboarded = true }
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
