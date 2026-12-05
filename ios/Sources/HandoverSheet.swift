import SwiftUI

/// Hand over a workspace to its twin on another Mac: pick the note and the agent, then watch each step.
struct HandoverSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    let source: WorkspaceRef
    let target: WorkspaceRef

    @State private var noteThread: ThreadRef?
    @State private var agent: Provider?
    @State private var seeded = false
    @State private var flow: HandoverFlow?
    @State private var task: Task<Void, Never>?

    private var sourceWs: Workspace? { store.workspace(source) }
    private var targetWs: Workspace? { store.workspace(target) }
    private var targetLabel: String { store.machineLabel(target.machine) }
    private var sourceLabel: String { store.machineLabel(source.machine) }
    private var candidates: [InboxThread] {
        store.inbox.all.filter { $0.workspaceRef == source && !$0.done }.sorted { $0.updatedAt > $1.updatedAt }
    }
    private var enabled: [Provider] { targetWs.map { store.enabledAgents(in: $0) } ?? [] }
    private var blocked: String? { store.notConnected(source.machine, target.machine).map { "\($0) is not connected" } }

    var body: some View {
        NavigationStack {
            Page(spacing: 22) {
                if let flow { stepsView(flow) } else { form }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { task?.cancel(); flow?.answer(false); dismiss() }
            } center: {
                HeaderTitle(title: "Hand over", subtitle: "\(sourceLabel) to \(targetLabel)")
            } trailing: {
                HeaderSpacer()
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
        .interactiveDismissDisabled(flow?.running == true)
        .onAppear { seed() }
    }

    private func seed() {
        guard !seeded else { return }
        seeded = true
        store.loadWorkspaceStatus(source)
        let newest = HandoverMath.defaultNoteThread(store.inbox.all, workspace: source)
        noteThread = newest?.ref
        agent = HandoverMath.defaultAgent(sourceThreadAgent: newest?.agent, enabled: enabled)
    }

    // MARK: Form

    @ViewBuilder private var form: some View {
        SectionLabel(text: "From \(sourceLabel)")
        Card {
            let repos = store.workspaceStatuses[source]?.repos ?? []
            if repos.isEmpty {
                Row(icon: "git-branch", title: sourceWs?.name ?? source.id, detail: "Reading branches and changes")
            }
            ForEach(Array(repos.enumerated()), id: \.element.repo) { i, r in
                if i > 0 { Hairline() }
                Row(icon: "git-branch", title: r.repo.repoName, detail: "\(r.branchLabel) · \(r.changedTotal) changed")
            }
        }

        SectionLabel(text: "Agent note from")
        Card {
            ForEach(candidates, id: \.ref) { t in
                radio(selected: noteThread == t.ref, title: t.title, detail: "\(t.agent.shortName) · \(t.updatedAt.inboxStamp)") { noteThread = t.ref }
                Hairline(inset: 16)
            }
            radio(selected: noteThread == nil, title: "No agent note", detail: "Start the new thread without one") { noteThread = nil }
        }

        SectionLabel(text: "Continue with")
        Card {
            if enabled.isEmpty {
                Row(icon: "warning-triangle", title: "No agent is on in \(targetWs?.name ?? "this workspace")", detail: "Turn one on in Workspace settings on \(targetLabel)")
            }
            ForEach(Array(enabled.enumerated()), id: \.element) { i, p in
                if i > 0 { Hairline(inset: 16) }
                radio(selected: agent == p, title: p.title, detail: p.agentRole, avatar: p) { agent = p }
            }
        }

        if let blocked { Text(blocked).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4) }
        Button { start() } label: { Text("Hand over") }
            .buttonStyle(.oasis(.primary))
            .disabled(agent == nil || blocked != nil || sourceWs == nil || targetWs == nil)
            .environment(\.fullWidthButtons, true)
    }

    private func radio(selected: Bool, title: String, detail: String, avatar: Provider? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                if let avatar { AgentAvatar(provider: avatar, size: 28) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.sans(16)).foregroundStyle(T.ink).lineLimit(1)
                    Text(detail).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1)
                }
                Spacer(minLength: 8)
                Icon(selected ? "check-circle" : "circle", size: 20, color: selected ? T.accent : T.ink3)
            }
            .padding(.horizontal, 16).padding(.vertical, 12).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: Steps

    @ViewBuilder private func stepsView(_ flow: HandoverFlow) -> some View {
        Card {
            ForEach(Array(flow.steps.enumerated()), id: \.element) { i, s in
                if i > 0 { Hairline(inset: 54) }
                stepRow(s, flow.state(s), flow)
            }
        }
        if let prompt = flow.prompt { promptCard(prompt, flow) }
        if let warning = flow.warning { Text(warning).font(.sans(14)).foregroundStyle(T.warning).padding(.horizontal, 4) }
        if case .failed = flow.outcome {
            VStack(spacing: 10) {
                Button("Try again") { start() }.buttonStyle(.oasis(.primary))
                Button("Close") { dismiss() }.buttonStyle(.oasis(.quiet))
            }
            .environment(\.fullWidthButtons, true)
        } else if flow.outcome == .cancelled {
            Button("Close") { dismiss() }.buttonStyle(.oasis(.secondary)).environment(\.fullWidthButtons, true)
        }
    }

    private func stepRow(_ s: HandoverStep, _ st: HandoverStepState, _ flow: HandoverFlow) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Group {
                switch st {
                case .pending, .skipped: Icon("circle", size: 20, color: T.ink3)
                case .running: ProgressView().controlSize(.small).tint(T.accent)
                case .done: Icon("check-circle", size: 20, color: T.success)
                case .failed: Icon("warning-triangle", size: 20, color: T.danger)
                }
            }
            .frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 3) {
                Text(s.title).font(.sans(16)).foregroundStyle(st == .pending ? T.ink3 : T.ink)
                if let d = detail(s, st, flow) { Text(d).font(.sans(13)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true) }
                if case .failed(let text) = st {
                    Text(text).font(.sans(14)).foregroundStyle(T.danger).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
        .accessibilityElement(children: .combine)
    }

    private func detail(_ s: HandoverStep, _ st: HandoverStepState, _ flow: HandoverFlow) -> String? {
        switch (s, st) {
        case (.note, .running): "Waiting for the agent to write it"
        case (.note, .skipped): "Skipped"
        case (.save, .running): "Saving the work on \(sourceLabel) to a branch on GitHub"
        case (.save, .done): "Pushed from \(sourceLabel)"
        case (.checkout, .running): "Checking out the branch on \(targetLabel)"
        case (.checkout, .done): flow.carrierDeleted == false ? "Checked out. The handoff branch stays on GitHub" : "Checked out on \(targetLabel)"
        case (.newThread, .running): "Starting the thread on \(targetLabel)"
        default: nil
        }
    }

    private func promptCard(_ p: HandoverPrompt, _ flow: HandoverFlow) -> some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 12) {
                switch p {
                case .dirty(let mac, let repos):
                    Text("Save \(mac)'s uncommitted work as a branch first?").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                    ForEach(repos, id: \.repo) { r in
                        Text("\(r.repo.repoName)\(r.branch.map { " on \($0)" } ?? ""): \(r.changed + r.untracked) changed")
                            .font(.sans(13)).foregroundStyle(T.ink2)
                    }
                    HStack(spacing: 10) {
                        Button("Yes") { flow.answer(true) }.buttonStyle(.oasis(.primary, compact: true))
                        Button("No") { flow.answer(false) }.buttonStyle(.oasis(.secondary, compact: true))
                    }
                case .noteFailed(let text):
                    Text("The note did not arrive").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                    Text(text).font(.sans(13)).foregroundStyle(T.ink2)
                    HStack(spacing: 10) {
                        Button("Continue without note") { flow.answer(true) }.buttonStyle(.oasis(.primary, compact: true))
                        Button("Stop") { flow.answer(false) }.buttonStyle(.oasis(.secondary, compact: true))
                    }
                }
            }
        }
    }

    // MARK: Run

    private func start() {
        guard let targetWs, let agent else { return }
        let f = HandoverFlow(request: HandoverRequest(source: source, target: target, sourceLabel: sourceLabel, targetLabel: targetLabel,
                                                      targetRepos: targetWs.allRepos, sourceThread: noteThread, agent: agent),
                             backend: store.makeHandoverBackend())
        flow = f
        task = Task { @MainActor in
            let result = await f.run()
            guard case .finished(let new) = result else { return }
            Haptics.play(.success)
            // Read both statuses, make the target workspace current and open the new thread.
            store.loadWorkspaceStatus(source)
            store.loadWorkspaceStatus(target)
            store.loadInboxThread(new)
            try? await Task.sleep(for: .milliseconds(700))
            // Dismiss before the workspace changes: the change swaps the view that presents this sheet.
            dismiss()
            try? await Task.sleep(for: .milliseconds(400))
            nav.currentWorkspace = target
            nav.openThread(new)
        }
    }
}
