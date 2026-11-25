import SwiftUI

// MARK: - Task detail

struct TaskDetailView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let id: Int
    @State private var showMessage = false
    @State private var confirmStop = false
    @State private var note = ""
    /// The model chosen for a retry; nil = the task's current one.
    @State private var retryModel: String?
    @State private var showAll = false

    var body: some View {
        if let t = store.task(id) {
            Page(spacing: 24) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(t.title).font(.sans(24, .bold, relativeTo: .title)).foregroundStyle(T.ink)
                    Text(([t.branch, "turn \(t.turn)"] + [t.model.map { store.workerModelName(t.provider, $0) }].compactMap { $0 }).joined(separator: " · "))
                        .font(.mono(12)).foregroundStyle(T.ink2)
                }
                VStack(spacing: 8) {
                    PhaseBar(status: t.status)
                    HStack(spacing: 4) {
                        ForEach(Phase.allCases, id: \.self) { p in
                            Text(p.title).font(.sans(12, p == t.status.phase ? .semibold : .regular))
                                .foregroundStyle(p == t.status.phase ? T.ink : T.ink3)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }

                if case .stuck = t.status {} else { WorkerStatusCard(task: t) }

                if case .stuck(let reason) = t.status {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(alignment: .top, spacing: 10) {
                            Icon("warning-triangle", size: 18, color: T.danger)
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Worker stopped").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                                Text(reason).font(.sans(14)).foregroundStyle(T.ink2)
                            }
                        }
                        if store.caps(t.provider).modelChoice {
                        Row(icon: "cpu", title: "Worker model", detail: "For the retry") {
                            WorkerModelPicker(provider: t.provider, selection: Binding(get: { retryModel ?? t.model }, set: { retryModel = $0 ?? "" }),
                                              inherited: store.workspace(t.workspace)?.workerModels[t.provider] != nil
                                                  ? ("Workspace default", store.workspace(t.workspace)?.workerModels[t.provider])
                                                  : ("Mac default", store.macWorkerModels[t.provider]))
                        }
                        }
                        AdaptiveStack(spacing: 8) {
                            Button("Retry") { store.retry(id, model: retryModel) }.buttonStyle(.oasis(.primary, compact: true)).needsMac("Retry")
                            Button("Retry with hint") { store.retry(id, note: "Start the timer from the set-logged signal", model: retryModel) }.buttonStyle(.oasis(.secondary, compact: true)).needsMac("Retry")
                            Button("My own note") { showMessage = true }.buttonStyle(.oasis(.secondary, compact: true))
                        }
                        Text("Workers stop after 3 failed checks so they do not burn your plan.").font(.sans(12)).foregroundStyle(T.ink3)
                    }
                    .padding(16)
                    .background(T.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.danger.opacity(0.25), lineWidth: 0.5))
                }
                if case .waiting = t.status, let r = t.request, store.caps(t.provider).approvals {
                    RuntimeApprovalCard(task: id, request: r)
                } else if case .waiting = t.status, let ap = store.workspace(t.workspace)?.pendingAsk?.approval, ap.task == id {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(alignment: .top, spacing: 10) {
                            Icon("shield-question", size: 18, color: T.warning)
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Waiting for you").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                                Text("Auto mode blocked \(ap.action) \(ap.attempts) times. \(ap.reason)").font(.sans(14)).foregroundStyle(T.ink2)
                            }
                        }
                        HStack(spacing: 8) {
                            Button("Allow once") { store.allowOnce(t.workspace) }.buttonStyle(.oasis(.primary, compact: true))
                            Button("Answer in chat") { push(.workspace(t.workspace)) }.buttonStyle(.oasis(.secondary, compact: true))
                        }
                    }
                    .padding(16)
                    .background(T.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.warning.opacity(0.25), lineWidth: 0.5))
                }
                if case .prReady(let n) = t.status {
                    Button { push(.pr(n)) } label: {
                        Row(icon: "git-pull-request", title: "Review PR \(store.prLabel(n))", detail: "Checks passed") { Chevron() }
                    }
                    .buttonStyle(.plain)
                    .background(T.success.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                }

                if !t.criteria.isEmpty {
                    SectionLabel(text: "Done when")
                    Card {
                        ForEach(Array(t.criteria.enumerated()), id: \.element.id) { i, c in
                            if i > 0 { Hairline() }
                            HStack(spacing: 14) {
                                Icon(c.done ? "check-circle" : "circle", size: 20, color: c.done ? T.success : T.ink3).frame(width: 22)
                                Text(c.text.withoutListMarker).font(.sans(15)).foregroundStyle(c.done ? T.ink : T.ink2)
                                Spacer()
                            }
                            .padding(.horizontal, 16).padding(.vertical, 13)
                        }
                    }
                }

                if !t.runs.isEmpty { RunsSection(task: t) }

                SectionLabel(text: "Check")
                CodeBlock(text: "$ \(t.checkCommand)")

                SectionLabel(text: "What the worker did", actionTitle: "Transcript") { push(.transcript(id)) }
                Card {
                    let items = WorkItem.fold(t.activity)
                    let shown = showAll ? items : Array(items.suffix(10))
                    if t.activity.isEmpty { Text("Starting up").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
                    if shown.count < items.count {
                        Button("Show \(items.count - shown.count) earlier") { withAnimation(.snappy) { showAll = true } }
                            .font(.sans(14, .semibold)).foregroundStyle(T.accent)
                            .padding(.horizontal, 16).padding(.top, 13)
                    }
                    ForEach(Array(shown.enumerated()), id: \.element.id) { i, item in
                        if i > 0 || shown.count < items.count { Hairline() }
                        Group {
                            switch item {
                            case .group(let g): WorkGroupRow(steps: g)
                            case .single(let a): activityRow(a)
                            }
                        }
                        .padding(.horizontal, 16).padding(.vertical, 11)
                    }
                }
            }
            .animation(.snappy, value: t.activity.count)
            .floatingHeader { BackButton() } center: { HeaderTitle(title: "Task \(id)", subtitle: [store.workspace(t.workspace)?.name, store.repoName(t)].compactMap { $0 }.joined(separator: " · ")) } trailing: {
                CircleMenu(icon: "more-horiz", label: "Task actions", items: [
                    MenuItem(title: "Copy branch", icon: "copy") { UIPasteboard.general.string = t.branch; store.flash("Branch copied") },
                ] + (isActive(t.status) ? [MenuItem(title: "Stop worker", icon: "xmark-circle", destructive: true) { confirmStop = true }] : []))
            }
            .safeAreaInset(edge: .bottom) {
                if isActive(t.status) {
                    HStack(spacing: 10) {
                        Button { showMessage = true } label: {
                            HStack(spacing: 8) { Icon("message-text", size: 18, color: T.ink2); Text("Message the worker").font(.sans(15)).foregroundStyle(T.ink2); Spacer() }
                                .padding(.horizontal, 16).frame(height: 50)
                                .glass(25)
                        }
                        .buttonStyle(.plain)
                        // With `interrupt`, pause ends only the turn and keeps the session (a message resumes it);
                        // without it, the one way to halt is a full stop, so it asks first. Full stop stays in the menu.
                        if store.caps(t.provider).interrupt, isRunning(t.status) {
                            Button { store.interrupt(task: id) } label: { CircleFace(icon: "pause") }.buttonStyle(.glass).buttonBorderShape(.circle).accessibilityLabel("Pause the worker").needsMac("Pause")
                        } else {
                            Button { confirmStop = true } label: { CircleFace(icon: "pause") }.buttonStyle(.glass).buttonBorderShape(.circle).accessibilityLabel("Stop").needsMac("Stop")
                        }
                    }
                    .padding(.horizontal, 12).padding(.bottom, 4)
                }
            }
            .confirmSheet("Stop this worker?", isPresented: $confirmStop, message: "The worktree stays so you or another worker can pick it up.", confirm: "Stop and keep the branch") { store.stop(id) }
            .sheet(isPresented: $showMessage) {
                NoteSheet(title: "Message the worker", placeholder: "Tell the worker what to try", text: $note) {
                    let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
                    // A runtime with `steer` takes the message into the running turn; otherwise it is a note for the next run.
                    if !text.isEmpty {
                        if store.caps(t.provider).steer, isRunning(t.status) { store.steer(task: id, text: text) } else { store.note(id, text) }
                    }
                    note = ""
                }
            }
        } else {
            EmptyState(icon: "cpu", title: "Not found", detail: "This task was removed.")
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    /// One unfolded line: a run marker or phase as a small label, the worker's words as a quote, anything else as a step.
    @ViewBuilder private func activityRow(_ a: Activity) -> some View {
        if a.divider {
            let restart = a.title == "Worker resumed" || a.title == "Worker started"
            HStack(spacing: 10) {
                Icon(restart ? "refresh-double" : a.icon, size: 16, color: restart ? T.accent : T.ink3).frame(width: 22)
                Text(a.title).font(.sans(13, .semibold)).foregroundStyle(restart ? T.accent : T.ink3).textCase(.uppercase).lineLimit(1)
                Spacer(minLength: 0)
                if let at = a.at { Text(at.formatted(date: .omitted, time: .shortened)).font(.mono(11)).foregroundStyle(T.ink3) }
            }
        } else if a.prose {
            HStack(alignment: .top, spacing: 10) {
                Icon("chat-bubble", size: 16, color: T.ink3).frame(width: 22)
                Text(a.title).font(.sans(15)).foregroundStyle(T.ink).lineLimit(3)
            }
        } else if a.icon == "brain" {
            ThoughtRow(title: a.title, text: a.output)
        } else {
            StepRow(icon: a.icon, title: a.title, output: a.output, failed: a.isError)
        }
    }

    private func isActive(_ s: TaskStatus) -> Bool {
        switch s { case .running, .retrying, .queued: return true; default: return false }
    }
    /// A turn is in flight, so `task.steer` and `task.interrupt` apply (the Mac refuses both otherwise).
    private func isRunning(_ s: TaskStatus) -> Bool {
        switch s { case .running, .retrying: return true; default: return false }
    }
}

struct NoteSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let placeholder: String
    @Binding var text: String
    var footnote = "The same worker gets this note, fixes its branch and pushes again."
    /// Code the note is about, shown above the field.
    var quote: String? = nil
    var onSend: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Page {
                if let quote {
                    Text(quote).font(.mono(14)).foregroundStyle(T.ink)
                        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                        .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                TextField(placeholder, text: $text, axis: .vertical)
                    .focused($focused)
                    .onAppear { focused = true }
                    .font(.sans(16))
                    .lineLimit(4...8)
                    .padding(16)
                    .background(T.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                Text(footnote).font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: title)
            } trailing: {
                CircleButton(icon: "arrow-up", label: "Send") { onSend(); dismiss() }
            }
        }
        .presentationDetents([.medium])
    }
}

// MARK: - PR review

struct ReviewView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @Environment(\.dismiss) private var dismiss
    let number: Int
    @State private var confirmMerge = false
    @State private var showChanges = false
    @State private var conflict = false
    @State private var merging = false
    @State private var open: Set<String> = []
    @State private var note = ""
    @State private var agent: Provider?
    @State private var comments: [LineComment] = []
    /// The diff line being commented on, and the draft.
    @State private var commenting: LineComment?
    @State private var commentDraft = ""
    @State private var confirmClose = false
    @State private var showDescription = false

    /// The description without its image lines (the screenshots show in Evidence) and HTML comments.
    static func prose(_ md: String) -> String {
        md.split(separator: "\n", omittingEmptySubsequences: false)
            .filter { l in
                let t = l.trimmingCharacters(in: .whitespaces)
                return !(t.hasPrefix("![") || t.hasPrefix("<img") || t.hasPrefix("<!--"))
            }
            .joined(separator: "\n")
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    enum Segment { case text(String), photo(Evidence) }

    /// The description split at its image lines; each image becomes the matching screenshot from the Mac.
    static func segments(_ md: String, _ evidence: [Evidence]) -> [Segment] {
        var out: [Segment] = []
        var buf: [Substring] = []
        func flush() {
            let t = prose(buf.joined(separator: "\n"))
            if !t.isEmpty { out.append(.text(t)) }
            buf = []
        }
        for line in md.split(separator: "\n", omittingEmptySubsequences: false) {
            let refs = line.matches(of: /(?:\]\(\s*<?|src=["'])([^)\s>"']+)/).map { String($0.1).split(separator: "/").last.map(String.init) ?? "" }
            let shots = refs.compactMap { name in evidence.first { e in
                if case .photo = e.kind { return e.caption == name } else { return false } } }
            if shots.isEmpty { buf.append(line); continue }
            flush()
            out += shots.map(Segment.photo)
        }
        flush()
        return out
    }

    private func checkColor(_ c: String?) -> Color {
        switch c { case "failing": T.danger; case "pending": T.warning; default: T.success }
    }

    var body: some View {
        if let pr = store.pr(number) {
            Page(spacing: 24) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        Tag(text: pr.state.title, color: pr.state.color)
                        Text("task \(pr.taskID)").font(.mono(12)).foregroundStyle(T.ink3)
                    }
                    Text(pr.title).font(.sans(24, .bold, relativeTo: .title)).foregroundStyle(T.ink)
                    HStack(spacing: 6) {
                        Icon("git-branch", size: 14, color: T.ink3)
                        Text("\(pr.branch) → \(pr.base ?? "main")").font(.mono(12)).foregroundStyle(T.ink2)
                    }
                }

                if let body = pr.body, !Self.prose(body).isEmpty {
                    // The description as it reads on GitHub, with its screenshots where the worker put them.
                    SectionLabel(text: "Description")
                    Card(padding: 16) {
                        VStack(alignment: .leading, spacing: 0) {
                            VStack(alignment: .leading, spacing: 14) {
                                ForEach(Array(Self.segments(body, pr.evidence).enumerated()), id: \.offset) { _, seg in
                                    switch seg {
                                    case .text(let t): Markdown(text: t, size: 15)
                                    case .photo(let e): PhotoTile(evidence: e)
                                    }
                                }
                            }
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxHeight: showDescription ? nil : 460, alignment: .top)
                            .clipped()
                            .overlay(alignment: .bottom) {
                                if !showDescription {
                                    LinearGradient(colors: [T.card.opacity(0), T.card], startPoint: .top, endPoint: .bottom).frame(height: 70).allowsHitTesting(false)
                                }
                            }
                            Button(showDescription ? "Show less" : "Show all") { withAnimation(.snappy) { showDescription.toggle() } }
                                .font(.sans(14, .semibold)).foregroundStyle(T.accent).padding(.top, 10)
                        }
                    }
                } else {
                    SectionLabel(text: "Summary from the agent")
                    Card(padding: 16) {
                        Text(pr.summary.trimmingCharacters(in: .whitespacesAndNewlines)).font(.sans(15)).foregroundStyle(T.ink).lineSpacing(3)
                    }
                }

                builtBy(pr)

                EvidenceSection(pr: pr, photosInline: pr.body.map { b in Self.segments(b, pr.evidence).contains { if case .photo = $0 { true } else { false } } } ?? false)

                SectionLabel(text: "Checks")
                Card {
                    // "Passed: <command>" from the Mac: the verdict on the right, the command under the title.
                    let verdict = pr.oasisCheck.split(separator: ":", maxSplits: 1).first.map(String.init) ?? pr.oasisCheck
                    let command = pr.oasisCheck.split(separator: ":", maxSplits: 1).dropFirst().first.map { $0.trimmingCharacters(in: .whitespaces) }
                    Row(icon: "shield-check", title: "Oasis check", detail: command.map { String($0.prefix(90)) } ?? "Run on your Mac, not by the worker") {
                        Text(command == nil ? pr.oasisCheck : verdict).font(.mono(13, .medium)).foregroundStyle(verdict.hasPrefix("Failed") ? T.danger : T.success)
                    }
                    if store.live == nil || pr.githubChecks != nil {
                        Hairline()
                        Row(icon: "cloud-sync", title: "GitHub checks") {
                            Text(pr.githubChecks?.capitalized ?? pr.actions).font(.mono(13, .medium)).foregroundStyle(checkColor(pr.githubChecks))
                        }
                    }
                    if let r = pr.review {
                        Hairline()
                        Row(icon: r == "approved" ? "check-circle" : "eye", title: "Review on GitHub") {
                            Text(r.replacingOccurrences(of: "_", with: " ").capitalized).font(.mono(13, .medium))
                                .foregroundStyle(r == "approved" ? T.success : r == "changes_requested" ? T.danger : T.ink2)
                        }
                    }
                    if store.mergeConflict && pr.state == .open {
                        Hairline()
                        Row(icon: "warning-triangle", title: "Conflicts with main", detail: "sets/models.py", iconColor: T.warning)
                    }
                }

                SectionLabel(text: "\(pr.files.count) files · +\(pr.files.map(\.added).reduce(0, +)) −\(pr.files.map(\.removed).reduce(0, +))")
                Card {
                    if pr.files.isEmpty { Text("No file list for this PR").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
                    ForEach(Array(pr.files.enumerated()), id: \.element.id) { i, f in
                        if i > 0 { Hairline(inset: 16) }
                        VStack(alignment: .leading, spacing: 10) {
                            Button { withAnimation(.snappy) { if open.contains(f.path) { open.remove(f.path) } else { open.insert(f.path) } } } label: {
                                HStack(spacing: 8) {
                                    Icon("page", size: 16).frame(width: 18)
                                    Text(f.path).font(.mono(13)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                                    Spacer()
                                    Text("+\(f.added)").font(.mono(12)).foregroundStyle(T.success)
                                    Text("−\(f.removed)").font(.mono(12)).foregroundStyle(T.danger)
                                    Icon("nav-arrow-down", size: 14, color: T.ink3).rotationEffect(.degrees(open.contains(f.path) ? 180 : 0))
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            if open.contains(f.path) {
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(Array(f.diff.enumerated()), id: \.offset) { li, line in
                                        let add = line.hasPrefix("+"), del = line.hasPrefix("-")
                                        Text(line)
                                            .font(.mono(11.5))
                                            .foregroundStyle(add ? T.success : (del ? T.danger : T.ink))
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .padding(.horizontal, 10).padding(.vertical, 3)
                                            .background(add ? T.success.opacity(0.1) : (del ? T.danger.opacity(0.1) : .clear))
                                            .contentShape(Rectangle())
                                            .onTapGesture {
                                                guard pr.state == .open else { return }
                                                let existing = comments.first { $0.path == f.path && $0.line == li }
                                                commentDraft = existing?.text ?? ""
                                                commenting = existing ?? LineComment(path: f.path, line: li, code: line, text: "")
                                            }
                                            .accessibilityAddTraits(pr.state == .open ? .isButton : [])
                                            .accessibilityHint(pr.state == .open ? "Comment on this line" : "")
                                        ForEach(comments.filter { $0.path == f.path && $0.line == li }) { c in
                                            commentBubble(c)
                                        }
                                    }
                                }
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                        }
                        .padding(16)
                    }
                }
                .onAppear { if let first = pr.files.first { open.insert(first.path) } }
            }
            // Live mode asks the Mac for the diff lines; the reply arrives as a `pr_diff` state frame.
            .task {
                store.live?.read("pr.diff", .obj(["pr": .num(number)]), machine: store.machine(of: pr.workspace))
                store.live?.read("evidence.get", .obj(["pr": .num(number)]), machine: store.machine(of: pr.workspace))
            }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: "PR \(pr.label)", subtitle: [store.workspace(pr.workspace)?.name, store.task(pr.taskID).flatMap(store.repoName)].compactMap { $0 }.joined(separator: " · ")) } trailing: {
                CircleMenu(icon: "more-horiz", label: "PR actions", items: [
                    MenuItem(title: "Open on GitHub", icon: "open-new-window") { UIApplication.shared.open(pr.url ?? URL(string: "https://github.com")!) },
                ] + (pr.state == .open ? [MenuItem(title: "Close PR", icon: "xmark-circle", destructive: true) { if store.reachable("Close PR", on: store.machine(of: pr.workspace)) { confirmClose = true } }] : []))
            }
            .safeAreaInset(edge: .bottom) {
                if pr.state == .open && showChanges {
                    Composer(placeholder: comments.isEmpty ? "What should change?" : "Anything else? (optional)", text: $note, autoFocus: true,
                             onDismiss: { withAnimation(.snappy) { showChanges = false } },
                             sendsEmpty: !comments.isEmpty,
                             onSend: { _ in
                                 store.requestChanges(number, note: changeRequest, agent: agent)
                                 note = ""
                                 agent = nil
                                 comments = []
                                 withAnimation(.snappy) { showChanges = false }
                             }) {
                        workerPicker(pr)
                    } caption: {
                        if !comments.isEmpty {
                            Text("\(comments.count) line comment\(comments.count == 1 ? "" : "s") go with this request").font(.sans(13)).foregroundStyle(T.ink2)
                        }
                    }
                    .transition(.blurReplace)
                } else if pr.state == .open {
                    HStack(spacing: 10) {
                        Button(comments.isEmpty ? "Request changes" : "Send \(comments.count) comment\(comments.count == 1 ? "" : "s")") { withAnimation(.snappy) { showChanges = true } }.buttonStyle(.secondary)
                        Button { confirmMerge = true } label: {
                            if merging { ProgressView().tint(T.onAccent) } else { Text("Merge") }
                        }
                        .buttonStyle(.primary)
                        .needsMac("Merge")
                    }
                    .environment(\.fullWidthButtons, true)
                    .padding(10)
                    .glass(32)
                    .padding(.horizontal, 12).padding(.bottom, 4)
                    .transition(.blurReplace)
                }
            }
            .confirmationDialog("Merge PR \(store.prLabel(number)) into \(pr.base ?? "main")?", isPresented: $confirmMerge, titleVisibility: .visible) {
                // The setting's method comes first; the others override it for this PR only.
                ForEach([store.mergeMethod] + MergeMethod.allCases.filter { $0 != store.mergeMethod }, id: \.self) { m in
                    Button(m.action) { merge(m) }
                }
            } message: { Text(mergeMessage(pr)) }
            .confirmationDialog("Close PR \(store.prLabel(number)) without merging?", isPresented: $confirmClose, titleVisibility: .visible) {
                Button("Close and delete branch", role: .destructive) { store.close(number, deleteBranch: true) }
                Button("Close, keep branch") { store.close(number, deleteBranch: false) }
            } message: { Text("Deleting the branch also removes the worker's worktree on \(store.machineName(for: pr.workspace)).") }
            .sheet(item: $commenting) { c in
                NoteSheet(title: "\(c.path.split(separator: "/").last.map(String.init) ?? c.path) · line \(c.line + 1)", placeholder: "Comment on this line", text: $commentDraft,
                          footnote: "Line comments collect on the PR. Request changes sends them to the worker together.", quote: c.code) {
                    saveComment(c)
                }
            }
            .alert("Merge blocked", isPresented: $conflict) {
                Button("Ask the worker to rebase") { store.requestChanges(number, note: "Rebase on \(pr.base ?? "main") and fix the conflict") }
                Button("Cancel", role: .cancel) { }
            } message: { Text("This branch conflicts with \(pr.base ?? "main").") }
        } else {
            EmptyState(icon: "git-pull-request", title: "Not found", detail: "This pull request was removed.")
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    /// The worker behind this PR: its task page and its session transcript.
    @ViewBuilder private func builtBy(_ pr: PullRequest) -> some View {
        if let t = store.task(pr.taskID) {
            SectionLabel(text: "Built by")
            Card {
                Button { push(.task(t.id)) } label: {
                    Row(icon: t.provider.icon, title: "Task \(t.id) worker", detail: ["\(t.provider.title)", t.model.map { store.workerModelName(t.provider, $0) }, "turn \(t.turn)"].compactMap { $0 }.joined(separator: " · ")) { Chevron() }
                }
                .buttonStyle(.plain)
                Hairline()
                Button { push(.transcript(t.id)) } label: {
                    Row(icon: "message-text", title: "Transcript", detail: "\(t.activity.count) steps") { Chevron() }
                }
                .buttonStyle(.plain)
            }
        }
    }

    /// Picks which agent takes the review note. The current one is the default; a connected
    /// other agent can take over the branch when the current plan is used up.
    private func workerPicker(_ pr: PullRequest) -> some View {
        let current = store.task(pr.taskID)?.provider ?? .claude
        let chosen = agent ?? current
        return Menu {
            Picker("Send to", selection: Binding(get: { chosen }, set: { agent = $0 })) {
                ForEach(Provider.allCases.filter { $0 == current || store.isConnected($0) }, id: \.self) { p in
                    Text(p.title).tag(p)
                }
            }
            .pickerStyle(.inline)
        } label: {
            HStack(spacing: 4) {
                Icon(chosen.icon, size: 14, color: T.ink2)
                Text(chosen.title).font(.sans(13, .semibold)).foregroundStyle(T.ink)
                Icon("nav-arrow-down", size: 12, color: T.ink2)
            }
            .padding(.horizontal, 10).frame(height: 30)
            .background(T.well, in: Capsule())
        }
    }

    private func merge(_ method: MergeMethod) {
        if store.mergeConflict { conflict = true; return }
        merging = true
        Task {
            try? await Task.sleep(for: .seconds(1))
            merging = false
            store.merge(number, method: method)
            dismiss()
        }
    }

    private func mergeMessage(_ pr: PullRequest) -> String {
        var parts = ["\(store.mergeMethod.action) is your default.", store.deleteBranch ? "Oasis removes the worktree and branch after." : "The branch stays after merging."]
        let stale = store.openPRs(after: pr).count
        if store.autoRebase && stale > 0 { parts.append("\(stale) other open PR\(stale == 1 ? "" : "s") will rebase on the new main.") }
        return parts.joined(separator: " ")
    }

    /// Line comments, then your note, as the one message the worker receives.
    private var changeRequest: String {
        let lines = comments.map { "\($0.path) line \($0.line + 1): \($0.text)" }
        let extra = note.trimmingCharacters(in: .whitespacesAndNewlines)
        return (lines + (extra.isEmpty ? [] : [extra])).joined(separator: "\n")
    }

    private func saveComment(_ c: LineComment) {
        let text = commentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        comments.removeAll { $0.id == c.id }
        if !text.isEmpty {
            var saved = c; saved.text = text
            withAnimation(.snappy) { comments.append(saved) }
        }
        commentDraft = ""
    }

    private func commentBubble(_ c: LineComment) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Icon("message-text", size: 15, color: T.accent)
            Text(c.text).font(.sans(15)).foregroundStyle(T.ink).frame(maxWidth: .infinity, alignment: .leading)
            Button { withAnimation(.snappy) { comments.removeAll { $0.id == c.id } } } label: { Icon("xmark", size: 13, color: T.ink3) }
                .buttonStyle(.plain).accessibilityLabel("Remove comment")
        }
        .padding(10)
        .background(T.accentSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .padding(.horizontal, 6).padding(.vertical, 4)
    }
}


// MARK: - Runs

/// Each run's checkpoint: tap one for the files it changed, and revert the worktree to it (with a confirmation).
/// The Mac refuses a revert while the worker runs, so the action is hidden then.
struct RunsSection: View {
    @Environment(AppStore.self) private var store
    let task: WorkerTask
    @State private var open: Int?
    @State private var openFile: String?
    @State private var reverting: Int?

    private var busy: Bool {
        switch task.status { case .running, .retrying, .changesRequested: true; default: false }
    }

    var body: some View {
        SectionLabel(text: task.runs.count == 1 ? "1 run" : "\(task.runs.count) runs")
        Card {
            ForEach(Array(task.runs.reversed().enumerated()), id: \.element.id) { i, r in
                if i > 0 { Hairline(inset: 16) }
                VStack(alignment: .leading, spacing: 10) {
                    Button {
                        withAnimation(.snappy) { open = open == r.run ? nil : r.run }
                        if open == r.run { store.loadRunDiff(task.id, r.run) }
                    } label: {
                        HStack(spacing: 8) {
                            Icon("git-commit", size: 16).frame(width: 18)
                            Text("Run \(r.run)").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                            if let at = r.at { Text(at.formatted(date: .omitted, time: .shortened)).font(.mono(12)).foregroundStyle(T.ink3) }
                            Spacer()
                            if let files = store.runDiffs["\(task.id):\(r.run)"] {
                                Text("+\(files.map(\.added).reduce(0, +))").font(.mono(12)).foregroundStyle(T.success)
                                Text("−\(files.map(\.removed).reduce(0, +))").font(.mono(12)).foregroundStyle(T.danger)
                            }
                            Icon("nav-arrow-down", size: 14, color: T.ink3).rotationEffect(.degrees(open == r.run ? 180 : 0))
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if open == r.run { detail(r) }
                }
                .padding(16)
            }
        }
        .confirmSheet("Revert to run \(reverting ?? 0)?", isPresented: Binding(get: { reverting != nil }, set: { if !$0 { reverting = nil } }),
                      message: "The worktree goes back to how it was after run \(reverting ?? 0). The Mac saves the current state first on a hidden ref.",
                      confirm: "Revert") { if let r = reverting { store.revert(task.id, to: r) } }
    }

    @ViewBuilder private func detail(_ r: RunCheckpoint) -> some View {
        if let files = store.runDiffs["\(task.id):\(r.run)"] {
            if files.isEmpty { Text("No file changes in this run").font(.sans(14)).foregroundStyle(T.ink2) }
            ForEach(files) { f in
                VStack(alignment: .leading, spacing: 6) {
                    Button { withAnimation(.snappy) { openFile = openFile == f.path ? nil : f.path } } label: {
                        HStack(spacing: 8) {
                            Icon("page", size: 14).frame(width: 16)
                            Text(f.path).font(.mono(12)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                            Spacer()
                            Text("+\(f.added)").font(.mono(11)).foregroundStyle(T.success)
                            Text("−\(f.removed)").font(.mono(11)).foregroundStyle(T.danger)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if openFile == f.path {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(f.diff.enumerated()), id: \.offset) { _, line in
                                let add = line.hasPrefix("+"), del = line.hasPrefix("-")
                                Text(line).font(.mono(11.5))
                                    .foregroundStyle(add ? T.success : (del ? T.danger : T.ink))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, 10).padding(.vertical, 3)
                                    .background(add ? T.success.opacity(0.1) : (del ? T.danger.opacity(0.1) : .clear))
                            }
                        }
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
            }
        } else if store.runDiffFailed.contains("\(task.id):\(r.run)") {
            HStack(spacing: 8) {
                Text("The Mac could not read this run's diff").font(.sans(14)).foregroundStyle(T.ink2)
                Spacer(minLength: 0)
                Button("Try again") { store.loadRunDiff(task.id, r.run) }.font(.sans(14, .semibold)).foregroundStyle(T.accent)
            }
        } else {
            HStack(spacing: 8) { ProgressView().controlSize(.mini); Text("Reading the diff").font(.sans(14)).foregroundStyle(T.ink2) }
        }
        if !busy {
            Button { reverting = r.run } label: {
                HStack(spacing: 8) {
                    Icon("refresh-double", size: 16, color: T.danger)
                    Text("Revert to this run").font(.sans(15, .semibold)).foregroundStyle(T.danger)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .needsMac("Revert")
        }
    }
}
