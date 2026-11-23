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
                        HStack(spacing: 6) { Icon("list", size: 16); Text("Plan · \(v.tasks.count) tasks").font(.sans(13, .semibold)).foregroundStyle(T.ink2) }
                        Spacer(minLength: 0)
                        if plan.versions.count > 1 { Tag(text: "v\(v.number)", color: T.accent) }
                        if v.tasks.count > 1 && v.tasks.allSatisfy({ $0.after == nil }) { Tag(text: "Run together") }
                    }
                    ForEach(v.tasks) { t in
                        HStack(alignment: .top, spacing: 12) {
                            Text("\(t.id)").font(.mono(12, .medium)).foregroundStyle(T.ink2).frame(width: 24, height: 24).background(T.well, in: Circle())
                            VStack(alignment: .leading, spacing: 2) {
                                Text(t.title).font(.sans(15, .semibold)).foregroundStyle(T.ink).multilineTextAlignment(.leading)
                                Text("\(t.criteria.count) criteria · \(t.check)").font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1)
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

    var body: some View {
        NavigationStack {
            if let plan = store.plans[id] {
                page(plan)
                    .floatingHeader(inSheet: true) {
                        CircleButton(icon: "xmark", label: "Close") { dismiss() }
                    } center: {
                        HeaderTitle(title: "Plan", subtitle: "v\(shown ?? plan.current.number) · \(plan.current.tasks.count) tasks")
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
            Card(padding: 16) {
                HStack(alignment: .top, spacing: 10) {
                    Icon(number == 1 ? "list" : "edit-pencil", size: 18, color: T.ink2)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Version \(number) · \(ChatDate.clock(v.time))").font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                        Text(v.note).font(.sans(15)).foregroundStyle(T.ink)
                    }
                }
            }
            ForEach(v.tasks) { t in
                taskCard(t, prior: prior?.tasks.first { $0.id == t.id }, editable: editable, number: number)
            }
            if editable, let ws = store.workspace(plan.workspace) {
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
            Text("Each version is a session event on mac-mini, so the agent and you see the same plan.")
                .font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
        }
    }

    @ViewBuilder private func taskCard(_ t: PlanTask, prior: PlanTask?, editable: Bool, number: Int) -> some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .top, spacing: 12) {
                    Text("\(t.id)").font(.mono(12, .medium)).foregroundStyle(T.ink2).frame(width: 24, height: 24).background(T.well, in: Circle())
                    VStack(alignment: .leading, spacing: 3) {
                        Text(t.title).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                        Text("\(t.repo.repoName) · \(t.budget)" + (t.after.map { " · after task \($0)" } ?? "")).font(.mono(12)).foregroundStyle(T.ink3)
                    }
                    Spacer(minLength: 0)
                    providerControl(t, editable: editable, changed: prior.map { $0.provider != t.provider } ?? false)
                }
                Text(t.goal).font(.sans(15)).foregroundStyle(T.ink2).lineSpacing(2)

                group("Done when") {
                    ForEach(Array(t.criteria.enumerated()), id: \.offset) { i, c in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("•").foregroundStyle(T.ink3)
                            Text(c).font(.sans(15)).foregroundStyle(T.ink)
                            if let prior, !prior.criteria.contains(c) { Tag(text: "New in v\(number)", color: T.accent) }
                            Spacer(minLength: 0)
                            if editable && t.criteria.count > 1 {
                                Button { store.editPlan(id) { $0.tasks[index(t, $0)].criteria.remove(at: i) } } label: { Icon("xmark-circle", size: 18, color: T.ink3) }
                                    .buttonStyle(.plain).accessibilityLabel("Remove criterion")
                            }
                        }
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
                group("Check") {
                    Text("$ \(t.check)").font(.mono(13)).foregroundStyle(T.ink)
                        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                        .background(T.well.opacity(0.7), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                group("Files") {
                    ForEach(t.inScope, id: \.self) { Text($0).font(.mono(13)).foregroundStyle(T.ink) }
                    ForEach(t.outScope, id: \.self) { Text("not \($0)").font(.mono(13)).foregroundStyle(T.ink3) }
                }
                if let e = t.evidence { group("Evidence") { Text(e).font(.sans(15)).foregroundStyle(T.ink) } }
                group("Context from the agent") {
                    ForEach(t.context, id: \.self) { c in
                        HStack(alignment: .firstTextBaseline, spacing: 8) { Text("•").foregroundStyle(T.ink3); Text(c).font(.sans(15)).foregroundStyle(T.ink2) }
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

    private func group<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.sans(13, .semibold)).foregroundStyle(T.ink3)
            content()
        }
    }

    private func index(_ t: PlanTask, _ v: PlanVersion) -> Int { v.tasks.firstIndex { $0.id == t.id } ?? 0 }

    private func add(_ t: PlanTask) {
        let text = (drafts[t.id] ?? "").trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        store.editPlan(id) { $0.tasks[index(t, $0)].criteria.append(text) }
        drafts[t.id] = ""
    }
}
