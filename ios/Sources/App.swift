import SwiftUI
import UIKit

@main
struct OasisApp: App {
    @State private var store = AppStore()

    init() {
        UIColor.useThemedSystemRed()
        Fonts.register()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .preferredColorScheme(store.appearance.colorScheme)
                .dynamicTypeSize(.xSmall ... .accessibility2)
                .onOpenURL { store.handleOpenURL($0) }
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
enum Screen: Equatable { case home, workspace(String) }

@MainActor
@Observable
final class Nav {
    var lane: Lane = .inbox {
        didSet { if oldValue != lane { Haptics.play(.selection) } }
    }
    /// The workspace the Workspace and Inbox lanes show. Remembered between launches.
    var currentWorkspace: String? = UserDefaults.standard.string(forKey: "oasis.workspace") {
        didSet { UserDefaults.standard.set(currentWorkspace, forKey: "oasis.workspace") }
    }
    var initialRepos: [String: String] = [:]
    var initialPRState: PRState = .open
    private var pendingQuotasLaunch = false
    /// One navigation stack per lane, as in a native tab bar.
    private var paths: [Lane: [Route]] = [:]

    init() {
        guard let arg = UserDefaults.standard.string(forKey: "start") else { return }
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
            currentWorkspace = String(s.dropFirst(6))
        case let s where s.hasPrefix("thread:"):
            lane = .inbox
            paths[.inbox] = [.thread(String(s.dropFirst(7)))]
        case let s where s.hasPrefix("workspace:"):
            lane = .workspace
            currentWorkspace = String(s.dropFirst(10))
        case let s where s.hasPrefix("repo:"):
            let parts = String(s.dropFirst(5)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                lane = .workspace
                currentWorkspace = parts[0]
                initialRepos[parts[0]] = parts[1]
            }
        case let s where s.hasPrefix("workspaceSettings:"):
            let id = String(s.dropFirst(18))
            lane = .workspace
            currentWorkspace = id
            paths[.workspace] = [.workspaceSettings(id)]
        case let s where s.hasPrefix("files:"):
            let id = String(s.dropFirst(6))
            lane = .workspace
            currentWorkspace = id
            paths[.workspace] = [.files(workspace: id, path: "")]
        case let s where s.hasPrefix("commitGraph:"):
            let parts = String(s.dropFirst(12)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                lane = .workspace
                currentWorkspace = parts[0]
                paths[.workspace] = [.commitGraph(workspace: parts[0], repo: parts[1])]
            }
        case let s where s.hasPrefix("repoPRs:"):
            let parts = String(s.dropFirst(8)).split(separator: "|", maxSplits: 2).map(String.init)
            if parts.count >= 2 {
                lane = .workspace
                currentWorkspace = parts[0]
                let st: PRState = parts.count > 2 && parts[2] == "merged" ? .merged : parts.count > 2 && parts[2] == "closed" ? .closed : .open
                paths[.workspace] = [.repoPRs(workspace: parts[0], repo: parts[1])]
                if st != .open { initialPRState = st }
            }
        default: break
        }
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
            case .workspace(let id): currentWorkspace = id; lane = .workspace
            }
            paths[lane] = []
        }
    }

    /// Opens a thread in the Inbox lane of its workspace.
    func openThread(_ id: String, workspace: String) {
        withAnimation(.snappy(duration: 0.30, extraBounce: 0)) {
            currentWorkspace = workspace
            lane = .inbox
            paths[.inbox] = [.thread(id)]
        }
    }

    func push(_ route: Route) {
        paths[lane, default: []].append(route)
    }
}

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
                NewWorkspaceSheet { id in nav.show(.workspace(id)) }
            }
            .onChange(of: store.openNewWorkspace) { _, open in
                if open { store.openNewWorkspace = false; newWorkspace = true }
            }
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
        let ws = nav.currentWorkspace ?? store.activeWorkspaces.first?.id
        let machine = nav.lane == .settings ? store.selectedMachineID : store.machine(of: ws ?? "")
        // Inbox, Workspace and Settings are a native tab bar. Each lane keeps its own navigation stack.
        TabView(selection: $nav.lane) {
            ForEach(Lane.allCases, id: \.self) { lane in
                Tab(lane.title, image: lane.icon, value: lane) {
                    NavigationStack(path: nav.path(lane)) {
                        LanesView(lane: lane)
                            .tabFadeIn(active: nav.lane == lane)
                            .navigationDestination(for: Route.self) { route in
                                switch route {
                                case .workspaceSettings(let id): WorkspaceSettingsView(id: id)
                                case .repoPRs(let ws, let repo): RepoPRsView(workspace: ws, repo: repo, initialState: nav.initialPRState)
                                case .ghPR(let ws, let repo, let number): GhPRDetailView(workspace: ws, repo: repo, number: number)
                                case .files(let ws, let path): FileBrowserView(workspace: ws, path: path)
                                case .terminal(let ws): TerminalScreen(workspace: ws)
                                case .file(let ws, let path): FilePreviewView(workspace: ws, path: path)
                                case .commitGraph(let ws, let repo): CommitGraphView(workspace: ws, repo: repo)
                                case .commit(let ws, let repo, let sha): CommitDetailView(workspace: ws, repo: repo, sha: sha)
                                case .settings(let page): SettingsPageView(page: page)
                                case .thread(let id): InboxThreadView(id: id)
                                }
                            }
                    }
                }
                .badge(lane == .inbox ? (ws.map { store.inbox.unreadCount(workspace: $0) } ?? 0) : lane == .settings ? store.macsNeedingAttention : 0)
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
