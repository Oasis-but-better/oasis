import SwiftUI

/// One task in a plan: the brief a worker receives when the plan starts.
struct PlanTask: Identifiable, Hashable {
    /// The task's slot in the plan, from 1. Stable across versions so versions can be compared.
    let id: Int
    var title: String
    var repo: String
    var goal: String
    var criteria: [String]
    var check: String
    var inScope: [String]
    var outScope: [String] = []
    var evidence: String?
    /// Findings and decisions from the conversation that the worker needs.
    var context: [String]
    var provider: Provider = .claude
    var budget: String = "40 turns"
    /// The slot this task waits for; nil runs at once.
    var after: Int?
    /// The worker task, once the plan has started.
    var taskID: Int?
}

/// A version of a plan. Your edits before Start change the version in place; every change
/// after Start is a new version with a note on why, so the plan's history stays readable.
struct PlanVersion: Hashable {
    var number: Int
    var time: String
    var note: String
    var tasks: [PlanTask]
}

/// A plan the agent proposed, as recorded by `oasis.propose_plan` and its revisions.
struct Plan {
    let id: String
    var workspace: String
    var versions: [PlanVersion]
    var current: PlanVersion { versions[versions.count - 1] }
}

extension AppStore {
    func isStarted(_ planID: String) -> Bool { startedPlans.contains(planID) }

    /// Changes the current version in place. Only for edits before Start.
    func editPlan(_ id: String, _ change: (inout PlanVersion) -> Void) {
        guard var plan = plans[id], !isStarted(id) else { return }
        change(&plan.versions[plan.versions.count - 1])
        plans[id] = plan
    }

    /// Adds a version after Start, carrying the current tasks forward with `change` applied.
    func revisePlan(_ id: String, time: String, note: String, _ change: (inout [PlanTask]) -> Void) {
        guard var plan = plans[id] else { return }
        var tasks = plan.current.tasks
        change(&tasks)
        plan.versions.append(PlanVersion(number: plan.current.number + 1, time: time, note: note, tasks: tasks))
        plans[id] = plan
    }

    /// `model` is the user's pick for this run's workers on the workspace's default CLI; nil = the workspace default.
    func startPlan(_ id: String, model: String? = nil) {
        guard !isStarted(id) else { return }
        if mode == .live, let plan = plans[id] {
            // The daemon marks the plan started; the card flips when its state frame arrives.
            live?.command("plan.start", .obj(["plan": .string(id), "version": .num(plan.current.number), "model": .str(model)]),
                          machine: machine(of: plan.workspace), label: "Start")
            return
        }
        withAnimation(.snappy) { _ = startedPlans.insert(id) }
        if id == Self.fulcrumPlanID { startFulcrumWorkers() }
    }
}

/// The plan card in the chat. Tap it to open the full plan.
struct PlannedCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let id: String
    @State private var open = false

    var body: some View {
        if let plan = store.plans[id] {
            let v = plan.current
            Button { open = true } label: {
                ChatCard {
                    AdaptiveStack {
                        HStack(spacing: 6) { Icon("list", size: 16); Text("Plan · \(v.tasks.count) task\(v.tasks.count == 1 ? "" : "s")").font(.sans(13, .semibold)).foregroundStyle(T.ink2) }
                        Spacer(minLength: 0)
                        if plan.versions.count > 1 { Tag(text: "v\(v.number)", color: T.accent) }
                        if v.tasks.count > 1 && v.tasks.allSatisfy({ $0.after == nil }) { Tag(text: "Run together") }
                    }
                    ForEach(v.tasks) { t in
                        HStack(alignment: .top, spacing: 12) {
                            Text("\(t.id)").font(.mono(12, .medium)).foregroundStyle(T.ink2).frame(width: 24, height: 24).background(T.well, in: Circle())
                            VStack(alignment: .leading, spacing: 2) {
                                Text(t.title).font(.sans(15, .semibold)).foregroundStyle(T.ink).multilineTextAlignment(.leading)
                                Text("\(t.repo.repoName) · \(t.criteria.count) checks to pass · \(t.provider.title)").font(.sans(13)).foregroundStyle(T.ink3).lineLimit(1)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    AdaptiveStack(spacing: 8) {
                        if store.isStarted(id) {
                            HStack(spacing: 8) { Icon("check-circle", size: 16, color: T.success); Text("Workers started").font(.sans(14)).foregroundStyle(T.success) }
                            Spacer(minLength: 0)
                            Text("View plan").font(.sans(14, .semibold)).foregroundStyle(T.accent)
                        } else {
                            Text("Open to review or edit").font(.sans(14)).foregroundStyle(T.ink3)
                            Spacer(minLength: 0)
                            Button(v.tasks.count > 1 ? "Start all" : "Start") { store.startPlan(id) }.buttonStyle(.oasis(.primary, compact: true)).needsMac("Start")
                        }
                    }
                    .padding(.top, 4)
                }
            }
            .buttonStyle(.plain)
            .sheet(isPresented: $open) {
                PlanSheet(id: id) { route in
                    open = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { push(route) }
                }
            }
        }
    }
}

/// The full plan: every task's brief, version history, and edits before Start.
struct PlanSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let id: String
    var openRoute: (Route) -> Void
    @State private var shown: Int?
    @State private var drafts: [Int: String] = [:]
    /// The model picked for this start; nil = the workspace's default.
    @State private var model: String?
    /// Tasks whose full "Done when" list is open; long lists show their first few.
    @State private var expanded: Set<Int> = []

    var body: some View {
        NavigationStack {
            if let plan = store.plans[id] {
                page(plan)
                    .floatingHeader(inSheet: true) {
                        CircleButton(icon: "xmark", label: "Close") { dismiss() }
                    } center: {
                        HeaderTitle(title: "Plan", subtitle: "v\(shown ?? plan.current.number) · \(plan.current.tasks.count) task\(plan.current.tasks.count == 1 ? "" : "s")")
                    } trailing: {
                        HeaderSpacer()
                    }
            }
        }
        .presentationDragIndicator(.visible)
    }

    private func page(_ plan: Plan) -> some View {
        let started = store.isStarted(id)
        let number = shown ?? plan.current.number
        let v = plan.versions[number - 1]
        let prior = number > 1 ? plan.versions[number - 2] : nil
        let editable = !started && number == plan.current.number
        return Page {
            if plan.versions.count > 1 {
                Segmented(options: plan.versions.map { ($0.number, "v\($0.number)") }, selection: Binding(get: { number }, set: { shown = $0 }))
            }
            // Why this version exists; a first version with no note needs no card.
            if !v.note.isEmpty {
                Card(padding: 16) {
                    HStack(alignment: .top, spacing: 10) {
                        Icon(number == 1 ? "list" : "edit-pencil", size: 18, color: T.ink2)
                        VStack(alignment: .leading, spacing: 3) {
                            let time = ChatDate.clock(v.time)
                            Text(time.isEmpty ? "Version \(number)" : "Version \(number) · \(time)").font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                            Text(v.note).font(.sans(15)).foregroundStyle(T.ink)
                        }
                    }
                }
            }
            ForEach(v.tasks) { t in
                taskCard(t, prior: prior?.tasks.first { $0.id == t.id }, editable: editable, number: number)
            }
            if editable, let ws = store.workspace(plan.workspace), store.caps(ws.workerProvider).modelChoice {
                let p = ws.workerProvider
                Card {
                    Row(icon: "cpu", title: "Worker model", detail: "For \(p.title) tasks") {
                        WorkerModelPicker(provider: p, selection: $model, inherited: ws.workerModels[p] != nil ? ("Workspace default", ws.workerModels[p]) : ("Mac default", store.macWorkerModels[p]))
                    }
                }
            }
            if editable {
                Button("Start \(v.tasks.count) task\(v.tasks.count == 1 ? "" : "s")") { store.startPlan(id, model: model) }
                    .buttonStyle(.oasis(.primary))
                    .needsMac("Start")
                    .frame(maxWidth: .infinity)
            }
        }
    }

    @ViewBuilder private func taskCard(_ t: PlanTask, prior: PlanTask?, editable: Bool, number: Int) -> some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .top, spacing: 12) {
                    Text("\(t.id)").font(.mono(12, .medium)).foregroundStyle(T.ink2).frame(width: 24, height: 24).background(T.well, in: Circle())
                    VStack(alignment: .leading, spacing: 8) {
                        Text(t.title).font(.sans(17, .semibold)).foregroundStyle(T.ink).fixedSize(horizontal: false, vertical: true)
                        HStack(spacing: 8) {
                            providerControl(t, editable: editable, changed: prior.map { $0.provider != t.provider } ?? false)
                            Text(([t.repo.repoName, t.budget] + (t.after.map { ["after task \($0)"] } ?? [])).joined(separator: " · "))
                                .font(.sans(13)).foregroundStyle(T.ink3).lineLimit(1)
                        }
                    }
                }
                if !t.goal.isEmpty { Markdown(text: Self.tidy(t.goal), size: 15, color: T.ink2) }

                group("Done when", count: t.criteria.count) {
                    let open = expanded.contains(t.id) || t.criteria.count <= 4
                    ForEach(Array(t.criteria.enumerated().prefix(open ? t.criteria.count : 3)), id: \.offset) { i, c in
                        HStack(alignment: .top, spacing: 10) {
                            Text("\(i + 1)").font(.mono(11, .medium)).foregroundStyle(T.ink3)
                                .frame(width: 20, height: 20).background(T.well, in: Circle()).padding(.top, 1)
                            VStack(alignment: .leading, spacing: 6) {
                                Markdown(text: Self.tidy(c), size: 15, color: T.ink)
                                if let prior, !prior.criteria.contains(c) { Tag(text: "New in v\(number)", color: T.accent) }
                            }
                            if editable && t.criteria.count > 1 {
                                Button { store.editPlan(id) { $0.tasks[index(t, $0)].criteria.remove(at: i) } } label: { Icon("xmark", size: 13, color: T.ink3).frame(width: 28, height: 28) }
                                    .buttonStyle(.plain).accessibilityLabel("Remove criterion")
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    if !open {
                        Button { withAnimation(.snappy) { _ = expanded.insert(t.id) } } label: {
                            Text("Show all \(t.criteria.count)").font(.sans(14, .semibold)).foregroundStyle(T.accent)
                        }
                        .buttonStyle(.plain).padding(.leading, 30)
                    }
                    if let prior {
                        ForEach(prior.criteria.filter { !t.criteria.contains($0) }, id: \.self) { c in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text("•").foregroundStyle(T.ink3)
                                Text(c).font(.sans(15)).foregroundStyle(T.ink3).strikethrough()
                            }
                        }
                    }
                    if editable {
                        HStack(spacing: 8) {
                            TextField("Add a criterion", text: Binding(get: { drafts[t.id] ?? "" }, set: { drafts[t.id] = $0 }))
                                .font(.sans(15)).submitLabel(.done).onSubmit { add(t) }
                            Button { add(t) } label: { Icon("plus", size: 18, color: T.accent) }
                                .buttonStyle(.plain).disabled((drafts[t.id] ?? "").isEmpty).accessibilityLabel("Add criterion")
                        }
                        .padding(.horizontal, 12).frame(height: 40)
                        .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
                if !t.check.isEmpty {
                    group("Check") {
                        Text(t.check).font(.mono(12.5)).foregroundStyle(T.codeInk).lineSpacing(2)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(T.codeBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .textSelection(.enabled)
                    }
                }
                if !t.inScope.isEmpty || !t.outScope.isEmpty {
                    group("Files") {
                        FlowChips(items: t.inScope.map { ($0, false) } + t.outScope.map { ("not \($0)", true) })
                    }
                }
                if let e = t.evidence, !e.isEmpty { group("Evidence") { Markdown(text: Self.tidy(e), size: 15, color: T.ink) } }
                if !t.context.isEmpty {
                    group("Context from the agent") {
                        ForEach(t.context, id: \.self) { c in
                            HStack(alignment: .firstTextBaseline, spacing: 8) { Text("•").foregroundStyle(T.ink3); Markdown(text: Self.tidy(c), size: 15, color: T.ink2) }
                        }
                    }
                }
                if let task = t.taskID, !editable {
                    Button("Open task \(task)") { openRoute(.task(task)) }.buttonStyle(.oasis(.secondary, compact: true))
                } else if editable && (store.plans[id]?.current.tasks.count ?? 0) > 1 {
                    Button("Remove from plan") { store.editPlan(id) { $0.tasks.removeAll { $0.id == t.id } } }.buttonStyle(.oasis(.destructive, compact: true))
                }
            }
        }
    }

    @ViewBuilder private func providerControl(_ t: PlanTask, editable: Bool, changed: Bool) -> some View {
        let label = HStack(spacing: 5) {
            Icon(t.provider.icon, size: 14, color: changed ? T.accent : T.ink2)
            Text(t.provider.title).font(.sans(13, .medium)).foregroundStyle(changed ? T.accent : T.ink2)
            if editable { Icon("nav-arrow-down", size: 11, color: T.ink3) }
        }
        .padding(.horizontal, 10).frame(height: 28)
        .background(changed ? T.accentSoft : T.well, in: Capsule())
        if editable {
            Menu {
                ForEach(Provider.allCases.filter { store.isConnected($0) }, id: \.self) { p in
                    Button(p.title) { store.editPlan(id) { $0.tasks[index(t, $0)].provider = p } }
                }
            } label: { label }
        } else {
            label
        }
    }

    private func group<C: View>(_ title: String, count: Int? = nil, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text(title).font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                if let count, count > 1 { Text("\(count)").font(.mono(11)).foregroundStyle(T.ink3) }
            }
            content()
        }
    }

    /// Absolute paths read as noise on a phone: each becomes its file name in a code chip.
    static func tidy(_ s: String) -> String {
        guard let re = try? NSRegularExpression(pattern: "(?<![`\\w])/(?:[\\w.@-]+/)+([\\w.@-]+?)(?=[.,;:)]?(?:\\s|$))") else { return s }
        let ns = s as NSString
        var out = s
        for m in re.matches(in: s, range: NSRange(location: 0, length: ns.length)).reversed() {
            // Saved attachments are "<uuid>-name": the uuid only matters to the Mac.
            let name = ns.substring(with: m.range(at: 1)).replacingOccurrences(of: "^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}-", with: "", options: .regularExpression)
            out = (out as NSString).replacingCharacters(in: m.range, with: "`\(name)`")
        }
        // The sheet bullets and numbers rows itself; the agent's own "- " or "1. " would nest a second marker.
        return out.withoutListMarker
    }

    private func index(_ t: PlanTask, _ v: PlanVersion) -> Int { v.tasks.firstIndex { $0.id == t.id } ?? 0 }

    private func add(_ t: PlanTask) {
        let text = (drafts[t.id] ?? "").trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        store.editPlan(id) { $0.tasks[index(t, $0)].criteria.append(text) }
        drafts[t.id] = ""
    }
}

/// File names as code chips that wrap onto new lines. Struck-through items are out of scope.
private struct FlowChips: View {
    let items: [(String, Bool)]
    var body: some View {
        FlowLayout(spacing: 6) {
            ForEach(items.indices, id: \.self) { i in
                Text(items[i].0).font(.mono(12)).foregroundStyle(items[i].1 ? T.ink3 : T.codeInk)
                    .strikethrough(items[i].1)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(items[i].1 ? T.well : T.codeBg, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
        }
    }
}

/// Lays children left to right and wraps to a new line when the row is full.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(subviews, width: proposal.width ?? .infinity)
        return CGSize(width: proposal.width ?? rows.map(\.width).max() ?? 0, height: rows.last.map { $0.y + $0.height } ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for row in arrange(subviews, width: bounds.width) {
            var x = bounds.minX
            for i in row.items {
                let size = subviews[i].sizeThatFits(.unspecified)
                subviews[i].place(at: CGPoint(x: x, y: bounds.minY + row.y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
        }
    }

    private struct Row { var items: [Int] = []; var y: CGFloat = 0; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func arrange(_ subviews: Subviews, width: CGFloat) -> [Row] {
        var rows = [Row()]
        for i in subviews.indices {
            let size = subviews[i].sizeThatFits(.unspecified)
            if !rows[rows.count - 1].items.isEmpty, rows[rows.count - 1].width + spacing + size.width > width {
                let last = rows[rows.count - 1]
                rows.append(Row(y: last.y + last.height + spacing))
            }
            var r = rows[rows.count - 1]
            r.width += (r.items.isEmpty ? 0 : spacing) + size.width
            r.height = max(r.height, size.height)
            r.items.append(i)
            rows[rows.count - 1] = r
        }
        return rows
    }
}
