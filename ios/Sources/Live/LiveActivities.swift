import ActivityKit
import Foundation

/// Keeps one Live Activity per active worker task in step with live sync. Local updates only (no push token):
/// a task that starts gets an activity, each sync updates its state, and a task that finishes or stops ends it.
@MainActor
final class LiveActivities {
    static let shared = LiveActivities()
    /// The system shows only a few at once; the newest active tasks win.
    private let cap = 3
    /// Task ids repeat across Macs: an activity belongs to a machine and a task.
    private struct Key: Hashable { let machine: String; let task: Int }
    private var last: [Key: (state: TaskActivityAttributes.ContentState, at: Date)] = [:]

    /// `synced`: the machines whose snapshot has arrived. While a Mac is reconnecting its tasks are not known yet,
    /// so an empty list says nothing: activities of a machine not in `synced` are never ended.
    func sync(_ tasks: [WorkerTask], store: AppStore, synced: Set<String>) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let running = ActivityKit.Activity<TaskActivityAttributes>.activities
        func key(_ t: WorkerTask) -> Key { Key(machine: store.machine(of: t.workspace), task: t.id) }
        let active = tasks.filter { Self.isActive($0.status) }.sorted { $0.id > $1.id }.prefix(cap)
        let activeKeys = Set(active.map(key))
        let now = Date.now

        for t in active {
            let k = key(t)
            let state = Self.state(t, store: store)
            if let a = running.first(where: { $0.attributes.machine == k.machine && $0.attributes.task == k.task }) {
                // A state that did not change is still re-sent now and then, to move its stale date on.
                if let l = last[k], l.state == state, now.timeIntervalSince(l.at) < 300 { continue }
                last[k] = (state, now)
                Task { await a.update(ActivityContent(state: state, staleDate: Self.staleDate(state, now: now))) }
            } else {
                let attrs = TaskActivityAttributes(task: t.id, machine: k.machine, title: t.title, worker: t.provider.title,
                                                   workspace: store.workspace(t.workspace)?.name ?? t.workspace)
                if (try? ActivityKit.Activity<TaskActivityAttributes>.request(attributes: attrs, content: ActivityContent(state: state, staleDate: Self.staleDate(state, now: now)))) != nil {
                    last[k] = (state, now)
                }
            }
        }
        // Tasks that left the active set: end with their final state, so the Lock Screen shows how it ended.
        for a in running where synced.contains(a.attributes.machine) && !activeKeys.contains(Key(machine: a.attributes.machine, task: a.attributes.task)) {
            let k = Key(machine: a.attributes.machine, task: a.attributes.task)
            let final = tasks.first { key($0) == k }.map { Self.state($0, store: store) }
            last[k] = nil
            Task { await a.end(final.map { ActivityContent(state: $0, staleDate: nil) }, dismissalPolicy: .default) }
        }
    }

    /// When the system should call the activity out of date: a wait for a limit goes stale just after it should have
    /// resumed (the app is not there to update it after a restart); anything else half an hour after the last update.
    static func staleDate(_ s: TaskActivityAttributes.ContentState, now: Date) -> Date {
        if s.kind == .waitingLimit, let at = s.resumeAt, at > now { return at.addingTimeInterval(120) }
        return now.addingTimeInterval(30 * 60)
    }

    /// Ends every activity (sign-out, demo mode).
    func endAll() {
        last = [:]
        for a in ActivityKit.Activity<TaskActivityAttributes>.activities { Task { await a.end(nil, dismissalPolicy: .immediate) } }
    }

    static func isActive(_ s: TaskStatus) -> Bool {
        switch s {
        case .running, .retrying, .changesRequested, .waiting, .waitingLimit: true
        default: false
        }
    }

    static func state(_ t: WorkerTask, store: AppStore) -> TaskActivityAttributes.ContentState {
        let kind: TaskActivityAttributes.ContentState.Kind
        var resume: Date?
        switch t.status {
        case .running, .changesRequested: kind = .running
        case .retrying: kind = .fixing
        case .waiting: kind = .waitingForYou
        case .waitingLimit(let at): kind = .waitingLimit; resume = at
        case .queued: kind = .queued
        case .prReady, .merged: kind = .done
        case .stuck, .stopped: kind = .stopped
        }
        return .init(kind: kind, text: store.statusText(t), startedAt: t.sessionStart, resumeAt: resume)
    }
}
