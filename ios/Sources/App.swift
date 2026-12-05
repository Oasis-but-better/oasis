import SwiftUI
import UIKit

@main
struct OasisApp: App {
    @State private var store = AppStore()

    init() {
        UIColor.useThemedSystemRed()
        UIWindow.appearance().backgroundColor = UIColor(T.canvas)
        Fonts.register()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .preferredColorScheme(store.appearance.colorScheme)
                .dynamicTypeSize(.xSmall ... .accessibility2)
        }
    }
}

// MARK: - Navigation

private struct PushKey: EnvironmentKey {
    static let defaultValue: (Route) -> Void = { _ in }
}

extension EnvironmentValues {
    var push: (Route) -> Void {
        get { self[PushKey.self] }
        set { self[PushKey.self] = newValue }
    }
}

/// Where `show` lands: the Workspace lane on its first workspace, or on a given one.
enum Screen: Equatable { case home, workspace(WorkspaceRef) }

/// Turns a bare id from an older build or a launch arg into a ref once the workspaces are known.
struct NavResolver {
    var workspace: (String) -> WorkspaceRef?
    var thread: (String) -> ThreadRef?
    static let none = NavResolver(workspace: { _ in nil }, thread: { _ in nil })
}

@MainActor
@Observable
final class Nav {
    static let workspaceKey = "oasis.workspace"
    static let composeKey = "oasis.inbox.composeWorkspace"

    var lane: Lane = .inbox {
        didSet { if oldValue != lane { Haptics.play(.selection) } }
    }
    /// The workspace the Workspace tab shows. Remembered between launches as `<mac>/<id>`.
    var currentWorkspace: WorkspaceRef? {
        didSet { defaults.set(currentWorkspace?.key, forKey: Self.workspaceKey) }
    }
    /// The last workspace a job was sent to: the Inbox compose chip's default.
    var composeWorkspace: WorkspaceRef? {
        didSet { defaults.set(composeWorkspace?.key, forKey: Self.composeKey) }
    }
    var initialRepos: [WorkspaceRef: String] = [:]
    var initialPRState: PRState = .open
    private var pendingQuotasLaunch = false
    /// A bare workspace id stored by an older build, and a launch arg with a bare id, wait here until the workspaces load.
    private var pendingBare: String?
    private var pendingStart: String?
    private let defaults: UserDefaults
    /// One navigation stack per lane, as in a native tab bar.
    private var paths: [Lane: [Route]] = [:]

    init(defaults: UserDefaults = .standard, start: String? = nil) {
        self.defaults = defaults
        if let stored = defaults.string(forKey: Self.workspaceKey) {
            if let r = WorkspaceRef(key: stored) { currentWorkspace = r } else { pendingBare = stored }
        }
        composeWorkspace = defaults.string(forKey: Self.composeKey).flatMap(WorkspaceRef.init(key:))
        guard let arg = start ?? defaults.string(forKey: "start") else { return }
        pendingStart = arg
        if apply(start: arg, resolve: .none) { pendingStart = nil }
    }

    /// Resolves what waited for the workspaces: a bare stored id (then rewritten as `<mac>/<id>`) and a bare launch arg.
    func resolvePending(_ resolve: NavResolver) {
        if let bare = pendingBare, let r = resolve.workspace(bare) {
            pendingBare = nil
            // A qualified launch arg already picked the workspace; the stored id only gets rewritten.
            if currentWorkspace == nil { currentWorkspace = r }
        }
        if let arg = pendingStart, apply(start: arg, resolve: resolve) { pendingStart = nil }
    }

    /// Applies a `-start` value. Returns false when a bare id could not resolve yet (the lane is still set).
    @discardableResult
    func apply(start arg: String, resolve: NavResolver) -> Bool {
        var complete = true
        func ws(_ token: String) -> WorkspaceRef? {
            let r = WorkspaceRef(key: token) ?? resolve.workspace(token)
            if r == nil { complete = false }
            return r
        }
        switch arg {
        case "home": lane = .inbox
        case "settings", "profile": lane = .settings
        case "quotas": lane = .settings; pendingQuotasLaunch = true
        case let s where s.hasPrefix("lane:"):
            lane = Lane(rawValue: String(s.dropFirst(5))) ?? .inbox
        case let s where s.hasPrefix("tab:"):
            lane = .workspace
        case let s where s.hasPrefix("inbox:"):
            lane = .inbox
            if let r = ws(String(s.dropFirst(6))) { composeWorkspace = r }
        case let s where s.hasPrefix("thread:"):
            lane = .inbox
            let token = String(s.dropFirst(7))
            if let t = ThreadRef(key: token) ?? resolve.thread(token) { paths[.inbox] = [.thread(t)] } else { complete = false }
        case let s where s.hasPrefix("workspace:"):
            lane = .workspace
            if let r = ws(String(s.dropFirst(10))) { currentWorkspace = r }
        case let s where s.hasPrefix("repo:"):
            let parts = String(s.dropFirst(5)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                lane = .workspace
                if let r = ws(parts[0]) { currentWorkspace = r; initialRepos[r] = parts[1] }
            }
        case let s where s.hasPrefix("workspaceSettings:"):
            lane = .workspace
            if let r = ws(String(s.dropFirst(18))) {
                currentWorkspace = r
                paths[.workspace] = [.workspaceSettings(r)]
            }
        case let s where s.hasPrefix("files:"):
            lane = .workspace
            if let r = ws(String(s.dropFirst(6))) {
                currentWorkspace = r
                paths[.workspace] = [.files(workspace: r, path: "")]
            }
        case let s where s.hasPrefix("commitGraph:"):
            let parts = String(s.dropFirst(12)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                lane = .workspace
                if let r = ws(parts[0]) {
                    currentWorkspace = r
                    paths[.workspace] = [.commitGraph(workspace: r, repo: parts[1])]
                }
            }
        case let s where s.hasPrefix("repoPRs:"):
            let parts = String(s.dropFirst(8)).split(separator: "|", maxSplits: 2).map(String.init)
            if parts.count >= 2 {
                lane = .workspace
                if let r = ws(parts[0]) {
                    currentWorkspace = r
                    let st: PRState = parts.count > 2 && parts[2] == "merged" ? .merged : parts.count > 2 && parts[2] == "closed" ? .closed : .open
                    paths[.workspace] = [.repoPRs(workspace: r, repo: parts[1])]
                    if st != .open { initialPRState = st }
                }
            }
        default: break
        }
        return complete
    }

    /// The workspace the Inbox compose chip starts on: the last one sent to, else the Workspace tab's, else the first active.
    static func composeTarget(stored: WorkspaceRef?, current: WorkspaceRef?, active: [Workspace]) -> Workspace? {
        for r in [stored, current] {
            if let r, let w = active.first(where: { $0.ref == r }) { return w }
        }
        return active.first
    }

    func composeTarget(in store: AppStore) -> Workspace? {
        Self.composeTarget(stored: composeWorkspace, current: currentWorkspace, active: store.activeWorkspaces)
    }

    func path(_ lane: Lane) -> Binding<[Route]> { Binding(get: { self.paths[lane] ?? [] }, set: { self.paths[lane] = $0 }) }

    func consumeQuotasLaunch() -> Bool {
        defer { pendingQuotasLaunch = false }
        return pendingQuotasLaunch
    }

    func show(_ new: Screen) {
        withAnimation(.snappy(duration: 0.30, extraBounce: 0)) {
            switch new {
            case .home: currentWorkspace = nil; lane = .workspace
            case .workspace(let ref): currentWorkspace = ref; lane = .workspace
            }
            paths[lane] = []
        }
    }

    /// Opens a thread in the Inbox lane, on the Mac that holds it.
    func openThread(_ ref: ThreadRef) {
        withAnimation(.snappy(duration: 0.30, extraBounce: 0)) {
            lane = .inbox
            paths[.inbox] = [.thread(ref)]
        }
    }

    /// Opens a workspace or thread link. Toasts when the Mac is not paired or the target is not on it.
    func open(_ link: DeepLink, store: AppStore) {
        switch link {
        case .connect: break
        case .workspace(let mac, let id, let repo):
            guard store.machine(for: mac) != nil else { store.flash("That Mac is not paired", error: true); return }
            let ref = WorkspaceRef(machine: mac, id: id)
            guard store.workspace(ref) != nil else { store.flash("Not found on \(store.machineLabel(mac))", error: true); return }
            if let repo { initialRepos[ref] = repo }
            show(.workspace(ref))
        case .thread(let mac, let id):
            guard store.machine(for: mac) != nil else { store.flash("That Mac is not paired", error: true); return }
            let ref = ThreadRef(machine: mac, id: id)
            if store.inbox.threads[ref] != nil { openThread(ref); return }
            guard store.link(of: mac) == .live else { store.flash("\(store.machineLabel(mac)) is not connected", error: true); return }
            let failed = Flag()
            store.live?.read("inbox.thread", .obj(["thread": .string(id)]), machine: mac) { _ in failed.value = true }
            Task { @MainActor in
                for _ in 0..<50 {
                    if store.inbox.threads[ref] != nil { openThread(ref); return }
                    if failed.value { break }
                    try? await Task.sleep(for: .milliseconds(100))
                }
                store.flash("Not found on \(store.machineLabel(mac))", error: true)
            }
        }
    }

    func push(_ route: Route) {
        paths[lane, default: []].append(route)
    }
}

/// A flag a read's failure handler can set from a closure.
@MainActor private final class Flag { var value = false }

struct RootView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var phase
    @State private var nav = Nav()

    var body: some View {
        Group {
            if store.onboarded {
                Shell().transition(.opacity)
            } else {
                OnboardingView().transition(.opacity)
            }
        }
        .animation(.smooth(duration: 0.35), value: store.onboarded)
        .environment(nav)
        .onOpenURL { url in
            if let link = DeepLink.parse(url), !link.isConnect { nav.open(link, store: store) } else { store.handleOpenURL(url) }
        }
        .onChange(of: phase) { _, now in
            if now == .active {
                Task { await store.refreshLive() }
            }
        }
    }
}

// MARK: - Shell

struct Shell: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @State private var newWorkspace = false

    var body: some View {
        ScreenStack()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(T.canvas.ignoresSafeArea())
            .overlay(alignment: .bottom) {
                if let text = store.toast {
                    ToastBanner(text: text, isError: store.toastIsError)
                        .padding(.horizontal, 20).padding(.bottom, 22)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .sheet(isPresented: $newWorkspace) {
                NewWorkspaceSheet { ref in nav.show(.workspace(ref)) }
            }
            .onChange(of: store.openNewWorkspace) { _, open in
                if open { store.openNewWorkspace = false; newWorkspace = true }
            }
            .onAppear { nav.resolvePending(store.navResolver) }
            .onChange(of: store.workspaces) { nav.resolvePending(store.navResolver) }
            .onChange(of: store.inbox.threads.count) { nav.resolvePending(store.navResolver) }
    }
}

private struct ToastBanner: View {
    let text: String
    let isError: Bool

    var body: some View {
        HStack(spacing: 10) {
            Icon(isError ? "warning-triangle" : "check-circle", size: 18, color: isError ? T.danger : T.success)
            Text(text).font(.sans(14, .medium)).foregroundStyle(T.ink).lineLimit(3)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .background(T.card, in: Capsule())
        .overlay(Capsule().strokeBorder(isError ? T.danger.opacity(0.35) : T.hairline, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.14), radius: 14, y: 6)
    }
}

struct ScreenStack: View {
    @Environment(Nav.self) private var nav
    @Environment(AppStore.self) private var store

    var body: some View {
        @Bindable var nav = nav
        let ws = nav.currentWorkspace.flatMap { store.workspace($0) } ?? store.activeWorkspaces.first
        // The Workspace tab's Mac. Settings and the Inbox name their own Mac where they need one.
        let machine = nav.lane == .workspace ? (ws?.machine ?? "your Mac") : "your Mac"
        // Inbox, Workspace and Settings are a native tab bar. Each lane keeps its own navigation stack.
        TabView(selection: $nav.lane) {
            ForEach(Lane.allCases, id: \.self) { lane in
                Tab(lane.title, image: lane.icon, value: lane) {
                    NavigationStack(path: nav.path(lane)) {
                        ZStack {
                            T.canvas.ignoresSafeArea()
                            LanesView(lane: lane)
                                .tabFadeIn(active: nav.lane == lane)
                        }
                        .containerBackground(T.canvas, for: .navigation)
                        .navigationDestination(for: Route.self) { route in
                                switch route {
                                case .workspaceSettings(let ref): WorkspaceSettingsView(ref: ref)
                                case .repoPRs(let ws, let repo): RepoPRsView(workspace: ws, repo: repo, initialState: nav.initialPRState)
                                case .ghPR(let ws, let repo, let number): GhPRDetailView(workspace: ws, repo: repo, number: number)
                                case .files(let ws, let path): FileBrowserView(workspace: ws, path: path)
                                case .terminal(let ws): TerminalScreen(workspace: ws)
                                case .file(let ws, let path): FilePreviewView(workspace: ws, path: path)
                                case .commitGraph(let ws, let repo): CommitGraphView(workspace: ws, repo: repo)
                                case .commit(let ws, let repo, let sha): CommitDetailView(workspace: ws, repo: repo, sha: sha)
                                case .settings(let page): SettingsPageView(page: page)
                                case .thread(let ref): InboxThreadView(id: ref)
                                }
                            }
                    }
                }
                .badge(lane == .inbox ? store.inbox.totalUnread : lane == .settings ? store.macsNeedingAttention : 0)
            }
        }
        .tint(T.accent)
        .environment(\.push) { nav.push($0) }
        .environment(\.machine, machine)
    }
}

/// A tab's content fades in when the tab is selected, so switching tabs is not a hard cut.
private struct TabFadeIn: ViewModifier {
    let active: Bool
    @State private var shown = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0.2)
            .scaleEffect(shown || reduceMotion ? 1 : 0.985)
            .onChange(of: active) { _, now in
                guard now else { return }
                shown = false
                withAnimation(.easeOut(duration: reduceMotion ? 0.12 : 0.25)) { shown = true }
            }
    }
}

extension View {
    func tabFadeIn(active: Bool) -> some View { modifier(TabFadeIn(active: active)) }
}
