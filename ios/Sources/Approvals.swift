import SwiftUI

/// Worker approvals. Each CLI runs in its own auto mode, where a classifier checks every tool
/// call; a CLI without one runs under the Oasis classifier. A blocked call goes back to the
/// worker, which tries a safer way. Only after repeated blocks does the action reach you.
extension AppStore {
    /// Pebble's worker needs SwiftGen to regenerate strings, and auto mode blocks installs.
    static let pebbleApproval = PendingAsk(id: "peb-a1", questions: [
        AskQuestion(text: "Allow task 31 to run brew install swiftgen?", options: ["Allow once", "Deny"]),
    ], approval: Approval(task: 31, action: "brew install swiftgen",
                          reason: "Installs software on mac-mini, outside the task's worktree.",
                          tried: ["brew install swiftgen", "mint install SwiftGen/SwiftGen"]))

    /// Runs the blocked action once and lets the worker go on. Auto mode still checks its later calls.
    func allowOnce(_ ws: String) {
        guard let a = workspace(ws)?.pendingAsk, let ap = a.approval else { return }
        if mode == .live, let live {
            live.markAnswered(a.id, by: live.command("approval.allow", .obj(["task": .num(ap.task), "call": .string(a.id)]),
                                                     machine: machine(of: ws), label: "Your approval"))
            return
        }
        resolveApproval(ws, a, answer: "Allowed once")
        guard link(of: machine(of: ws)) == .live else { waitForMac("Your approval for task \(ap.task)", on: machine(of: ws)) { $0.resumeAllowed(ap) }; return }
        resumeAllowed(ap)
    }

    private func resumeAllowed(_ ap: Approval) {
        updateTask(ap.task) { t in
            t.status = .running(.build)
            t.activity.append(Activity(phase: .build, icon: "shield-check", title: "Ran \(ap.action) · allowed once by you"))
        }
        flash("Task \(ap.task) is running again")
    }

    /// Keeps the action blocked and sends your note to the worker as its next instruction.
    func deny(_ ws: String, note: String) {
        guard let a = workspace(ws)?.pendingAsk, let ap = a.approval else { return }
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if mode == .live, let live {
            live.markAnswered(a.id, by: live.command("approval.deny", .obj(["task": .num(ap.task), "call": .string(a.id), "note": .str(trimmed.isEmpty ? nil : trimmed)]),
                                                     machine: machine(of: ws), label: "Your note"))
            return
        }
        resolveApproval(ws, a, answer: trimmed.isEmpty ? "Denied" : "Denied: \(trimmed)")
        guard link(of: machine(of: ws)) == .live else { waitForMac("Your note to task \(ap.task)", on: machine(of: ws)) { $0.resumeDenied(ap, trimmed) }; return }
        resumeDenied(ap, trimmed)
    }

    private func resumeDenied(_ ap: Approval, _ trimmed: String) {
        updateTask(ap.task) { t in
            t.status = .running(.build)
            t.activity.append(Activity(phase: .build, icon: "shield-xmark", title: trimmed.isEmpty ? "You denied \(ap.action)" : "You denied \(ap.action): \(trimmed)"))
        }
        flash("Task \(ap.task) has your note")
    }

    private func resolveApproval(_ ws: String, _ a: PendingAsk, answer: String) {
        guard let i = workspaces.firstIndex(where: { $0.id == ws }) else { return }
        withAnimation(.snappy) { workspaces[i].pendingAsk = nil }
        appendChat(ws, .answers([QA(question: a.questions[0].text, answer: answer)]), time: Self.clock())
    }
}

/// An escalated worker action in the composer's place: what it wants to run, why auto mode
/// blocked it, and what it tried first. Allow once, or deny with a note the worker reads.
struct ApprovalCard: View {
    @Environment(AppStore.self) private var store
    let ws: String
    let approval: Approval
    @State private var denying = false
    @State private var note = ""
    @FocusState private var noteFocused: Bool

    var body: some View {
        ChatCard {
            HStack(spacing: 6) {
                Icon("shield-question", size: 16, color: T.warning)
                Text("Task \(approval.task) needs your approval").font(.sans(13, .semibold)).foregroundStyle(T.warning)
            }
            Text(approval.action).font(.mono(15)).foregroundStyle(T.ink)
                .padding(.horizontal, 12).padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            Text(approval.reason).font(.sans(15)).foregroundStyle(T.ink)
            Text("Auto mode blocked \(approval.attempts) tries. Before asking, the worker also tried \(approval.tried.dropFirst().joined(separator: ", ")).")
                .font(.sans(14)).foregroundStyle(T.ink2)
            if denying {
                TextField("Tell the worker what to do instead", text: $note, axis: .vertical)
                    .font(.sans(16)).foregroundStyle(T.ink)
                    .lineLimit(1...4)
                    .focused($noteFocused)
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .transition(.opacity)
            }
            AdaptiveStack(spacing: 8) {
                if denying {
                    Button("Cancel") { withAnimation(.snappy) { denying = false; note = "" } }.buttonStyle(.oasis(.secondary, compact: true))
                    Spacer(minLength: 0)
                    Button("Send note") { store.deny(ws, note: note) }.buttonStyle(.oasis(.destructive, compact: true))
                } else {
                    Button("Deny with a note") { withAnimation(.snappy) { denying = true }; noteFocused = true }
                        .buttonStyle(.oasis(.destructive, compact: true))
                    Spacer(minLength: 0)
                    Button("Allow once") { store.allowOnce(ws) }.buttonStyle(.oasis(.primary, compact: true))
                }
            }
            .padding(.top, 4)
        }
        .shadow(color: .black.opacity(0.08), radius: 16, y: 4)
    }
}
