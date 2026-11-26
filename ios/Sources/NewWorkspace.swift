import SwiftUI

/// Creates a workspace on the Mac: a folder under the Oasis root that holds one or more repos.
/// The agent runs at that folder, so it sees every repo; each worker runs in one repo and
/// opens its PR there. Repos come from `gh repo list`, new repos from `gh repo create`.
struct NewWorkspaceSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var onCreated: (String) -> Void

    enum Source: Hashable { case repo, new, folder }
    @State private var name = "Fulcrum iOS"
    @State private var source: Source = .repo
    @State private var picked: [String] = ["you/fulcrum-ios"]
    @State private var search = ""
    @State private var privateRepo = true
    @State private var agent: LeadModel = .deepseekFlash
    @State private var workers: Provider = .claude
    @State private var chosenMachine: String?
    @State private var choosingRoot = false
    @State private var step = -1
    @State private var failed: String?

    /// The machine the workspace lands on: the one picked, else the first.
    private var machine: String { get { chosenMachine ?? store.primaryMachineName } nonmutating set { chosenMachine = newValue } }

    let repos = [("you/fulcrum-ios", "Swift · 2 weeks ago"), ("you/fulcrum", "Python · 3 days ago"),
                 ("you/pebble", "Swift · yesterday"), ("old-org/archive", "No access · shows an error")]

    var body: some View {
        NavigationStack {
            Group { if step < 0 { form } else { progress } }
                .floatingHeader(inSheet: true) {
                    CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
                } center: {
                    HeaderTitle(title: "New workspace")
                } trailing: {
                    if step < 0 { CircleButton(icon: "check", label: "Create", action: create).disabled(!canCreate).needsMac("Creating a workspace").environment(\.machine, machine) } else { HeaderSpacer() }
                }
        }
        .presentationDragIndicator(.visible)
        .sheet(isPresented: $choosingRoot) { FolderPicker(start: store.oasisRoot) { store.oasisRoot = $0 } }
    }

    private var canCreate: Bool { !name.isEmpty && (source != .repo || !picked.isEmpty) }
    private var slug: String { name.lowercased().replacingOccurrences(of: " ", with: "-") }
    private var folder: String { "\(store.oasisRoot)/\(slug)" }
    /// The repos the workspace ends up with, in clone order.
    private var finalRepos: [String] {
        switch source {
        case .repo: picked
        case .new: ["you/\(slug)"]
        case .folder: []
        }
    }
    private var available: [Provider] { store.listedProviders.filter { store.isConnected($0) } }
    private var missing: [Provider] { store.listedProviders.filter { !store.isConnected($0) } }

    // MARK: Form

    private var form: some View {
        Page {
            SectionLabel(text: "Name")
            TextField("Name", text: $name)
                .font(.sans(17))
                .padding(16)
                .background(T.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
            SectionLabel(text: "Start from")
            Segmented(options: [(.repo, "GitHub repos"), (.new, "New repo"), (.folder, "Empty folder")], selection: $source)
            switch source {
            case .repo: repoList
            case .new: newRepo
            case .folder:
                Card(padding: 16) {
                    Text("A folder with no git remote. Workers can edit files but cannot open pull requests.").font(.sans(15)).foregroundStyle(T.ink2)
                }
            }
            SectionLabel(text: "On \(machine)")
            Card {
                if store.machines.count > 1 {
                    Menu {
                        Picker("Machine", selection: Binding(get: { machine }, set: { machine = $0 })) {
                            ForEach(store.machines) { m in Text(m.label).tag(m.id) }
                        }
                        .pickerStyle(.inline)
                    } label: {
                        Row(icon: store.machines.first { $0.id == machine }?.icon ?? "sf.macmini", title: "Machine", detail: "The workspace stays on it") { ValueChevron(value: machine) }
                    }
                    .buttonStyle(.plain)
                    Hairline()
                }
                Button { choosingRoot = true } label: {
                    Row(icon: "folder", title: "Oasis folder", detail: "Holds every workspace") { ValueChevron(value: store.oasisRoot) }
                }
                .buttonStyle(.plain)
                Hairline()
                layout
            }
            if store.agentsOn {
                SectionLabel(text: "Runs on")
                Card {
                    Row(icon: agent.info.icon, title: "Agent", detail: "Plans with you") { LeadPicker(selection: $agent) }
                    Hairline()
                    providerRow("Workers", "One branch per task", $workers)
                }
            }
            if store.agentsOn && !missing.isEmpty {
                Text("Connect \(missing.map(\.title).joined(separator: " or ")) in Profile to run on \(missing.count > 1 ? "them" : "it").").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4).padding(.top, -16)
            }
        }
    }

    private var repoList: some View {
        VStack(alignment: .leading, spacing: 8) {
            Card {
                HStack(spacing: 10) {
                    Icon("search", size: 18)
                    TextField("Search your repos", text: $search).font(.sans(16))
                    if !picked.isEmpty { Text("\(picked.count) picked").font(.sans(13, .semibold)).foregroundStyle(T.accent) }
                }
                .padding(.horizontal, 16).padding(.vertical, 13)
                ForEach(repos.filter { search.isEmpty || $0.0.contains(search.lowercased()) }, id: \.0) { r in
                    Hairline()
                    Button { toggle(r.0) } label: {
                        HStack(spacing: 14) {
                            Icon("github", size: 20).frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(r.0).font(.mono(14)).foregroundStyle(T.ink)
                                Text(r.1).font(.sans(12)).foregroundStyle(T.ink2)
                            }
                            Spacer()
                            Icon(picked.contains(r.0) ? "check-circle" : "circle", size: 20, color: picked.contains(r.0) ? T.accent : T.ink3)
                        }
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            Text("Pick one or more. Listed by gh on \(machine).").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
        }
    }

    private var newRepo: some View {
        VStack(alignment: .leading, spacing: 8) {
            Card {
                Row(icon: "github", title: "Repo") { Text("you/\(slug)").font(.mono(13)).foregroundStyle(T.ink2) }
                Hairline()
                Row(icon: "lock", title: "Private") { Toggle("", isOn: $privateRepo).labelsHidden().tint(T.toggle) }
                Hairline()
                Row(icon: "page", title: "Start with") { Text("README, .gitignore").font(.sans(14)).foregroundStyle(T.ink2) }
            }
            Text("Oasis creates it on GitHub, then clones it into the workspace folder.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
        }
    }

    /// The folder tree this workspace will create, so the multi-repo layout is visible before Create.
    private var layout: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 14) {
                Icon("folder", size: 20, color: T.ink2).frame(width: 22)
                Text("\(slug)/").font(.mono(13)).foregroundStyle(T.ink)
                Spacer()
                Text(store.agentsOn ? "agent runs here" : "workspace folder").font(.sans(12)).foregroundStyle(T.ink3)
            }
            ForEach(Array(finalRepos.enumerated()), id: \.element) { i, r in
                HStack(spacing: 8) {
                    Text(i == finalRepos.count - 1 ? "└" : "├").font(.mono(13)).foregroundStyle(T.ink3)
                    Text(r.split(separator: "/").last.map(String.init) ?? r).font(.mono(13)).foregroundStyle(T.ink2)
                }
                .padding(.leading, 40)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
    }

    private func providerRow(_ title: String, _ detail: String, _ value: Binding<Provider>) -> some View {
        Menu {
            Picker(title, selection: value) {
                ForEach(available) { p in Text(p.title).tag(p) }
            }
            .pickerStyle(.inline)
        } label: {
            Row(icon: value.wrappedValue.icon, title: title, detail: detail) { ValueChevron(value: value.wrappedValue.title) }
        }
        .buttonStyle(.plain)
        .disabled(available.count < 2)
    }

    private func toggle(_ r: String) {
        if let i = picked.firstIndex(of: r) { picked.remove(at: i) } else { picked.append(r) }
        if picked.count == 1, let only = picked.first?.split(separator: "/").last {
            name = only.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
        }
    }

    // MARK: Progress

    private var steps: [String] {
        var out = ["Create \(folder)"]
        switch source {
        case .repo: out += picked.map { "Clone \($0)" }
        case .new: out += ["Create you/\(slug) on GitHub\(privateRepo ? " (private)" : "")", "Clone you/\(slug)"]
        case .folder: break
        }
        return out + (store.agentsOn ? ["Find the check command", "Start the agent on \(agent.model)", "Agent reads the \(finalRepos.count > 1 ? "repos" : "folder")"] : ["Find the check command"])
    }

    private var progress: some View {
        Page {
            VStack(alignment: .leading, spacing: 6) {
                Text(failed == nil ? "Setting up \(name)" : "Setup stopped").font(.serif(28)).foregroundStyle(T.ink)
                Text("On \(machine) · \(folder)").font(.mono(12)).foregroundStyle(T.ink2)
            }
            Card {
                ForEach(steps.indices, id: \.self) { i in
                    if i > 0 { Hairline() }
                    HStack(spacing: 14) {
                        Group {
                            if failed != nil && i == step { Icon("xmark-circle", size: 20, color: T.danger) }
                            else if i < step { Icon("check-circle", size: 20, color: T.success) }
                            else if i == step { ProgressView().controlSize(.small) }
                            else { Icon("circle", size: 18, color: T.ink3) }
                        }
                        .frame(width: 22)
                        Text(steps[i]).font(.sans(15)).foregroundStyle(i <= step ? T.ink : T.ink3).lineLimit(1)
                        Spacer()
                    }
                    .padding(.horizontal, 16).padding(.vertical, 13)
                }
            }
            if let failed {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .top, spacing: 10) {
                        Icon("warning-triangle", size: 18, color: T.danger)
                        Text(failed).font(.sans(14)).foregroundStyle(T.ink)
                    }
                    CodeBlock(text: "gh repo clone old-org/archive\nGraphQL: Could not resolve to a Repository", isError: true)
                    HStack(spacing: 8) {
                        Button("Drop that repo") { withAnimation { self.failed = nil; step = -1; picked.removeAll { $0 == "old-org/archive" } } }.buttonStyle(.oasis(.primary, compact: true))
                        Button("Retry") { withAnimation { self.failed = nil; step = -1 }; create() }.buttonStyle(.oasis(.secondary, compact: true))
                    }
                }
                .padding(16)
                .background(T.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
    }

    private func create() {
        let all = steps
        withAnimation { step = 0 }
        Task {
            for i in all.indices {
                try? await Task.sleep(for: .seconds(0.7))
                if source == .repo && all[i] == "Clone old-org/archive" {
                    withAnimation { step = i; failed = "gh could not clone old-org/archive. It does not exist, or your account has no access. The other repos are already cloned." }
                    return
                }
                withAnimation { step = i + 1 }
            }
            let id = store.createWorkspace(name: name, repos: finalRepos, agent: agent, workers: workers, machine: machine)
            dismiss()
            store.flash("\(name) is ready")
            try? await Task.sleep(for: .seconds(0.35))
            onCreated(id)
        }
    }
}

/// Browses folders on the Mac through the daemon and returns the one picked as the Oasis folder.
/// The stub lists a fixed tree; the daemon lists real directories under the home folder.
struct FolderPicker: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State var path: String
    var onPick: (String) -> Void

    init(start: String, onPick: @escaping (String) -> Void) {
        _path = State(initialValue: start)
        self.onPick = onPick
    }

    private let tree: [String: [String]] = [
        "~": ["Desktop", "Developer", "Documents", "Oasis", "Workspace"],
        "~/Developer": ["scratch", "tools"],
        "~/Documents": ["notes"],
        "~/Oasis": ["fulcrum", "pebble", "btw-erp"],
        "~/Workspace": ["fulcrum", "oasis", "zunius"],
        "~/Desktop": [],
    ]

    var body: some View {
        NavigationStack {
            Page {
                Text(path).font(.mono(14)).foregroundStyle(T.ink).padding(.horizontal, 4)
                Card {
                    if path != "~" {
                        Button { path = String(path[..<(path.lastIndex(of: "/") ?? path.endIndex)]) } label: {
                            Row(icon: "nav-arrow-left", title: "Up")
                        }
                        .buttonStyle(.plain)
                    }
                    ForEach(Array((tree[path] ?? []).enumerated()), id: \.element) { i, dir in
                        if i > 0 || path != "~" { Hairline(inset: 52) }
                        Button { path += "/\(dir)" } label: {
                            Row(icon: "folder", title: dir) { if tree["\(path)/\(dir)"] != nil { Chevron() } }
                        }
                        .buttonStyle(.plain)
                        .disabled(tree["\(path)/\(dir)"] == nil)
                    }
                    if (tree[path] ?? []).isEmpty {
                        Text("No folders inside").font(.sans(14)).foregroundStyle(T.ink3).padding(16)
                    }
                }
                Text("Workspace folders already in the old place stay there. New workspaces go here.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Oasis folder", subtitle: store.primaryMachineLabel)
            } trailing: {
                CircleButton(icon: "check", label: "Use this folder") { onPick(path); dismiss() }
            }
        }
        .presentationDragIndicator(.visible)
    }
}
