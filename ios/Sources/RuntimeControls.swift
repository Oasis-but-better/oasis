import SwiftUI

/// The approval card for a live worker runtime. It shows only when the provider has the `approvals` capability
/// (`store.caps`), never by provider name.

/// What the runtime asks to do (a command, an edit, a permission, a tool) with one button per scope it takes, and Deny with a note.
struct RuntimeApprovalCard: View {
    @Environment(AppStore.self) private var store
    let task: Int
    let request: TaskRequest
    @State private var denying = false
    @State private var note = ""
    @FocusState private var noteFocused: Bool

    private var ask: String {
        switch request.kind { case .command: "Allow this command?"; case .edit: "Allow this edit?"; case .permission: "Allow this permission?"; case .tool: "Allow this tool?" }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                Icon("shield-question", size: 18, color: T.warning)
                VStack(alignment: .leading, spacing: 4) {
                    Text(ask).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    if let reason = request.reason { Text(reason).font(.sans(14)).foregroundStyle(T.ink2) }
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Icon(request.icon, size: 16, color: T.ink2)
                Text(request.title).font(.mono(14)).foregroundStyle(T.ink).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            if denying {
                TextField("Tell the worker what to do instead", text: $note, axis: .vertical)
                    .font(.sans(16)).foregroundStyle(T.ink)
                    .lineLimit(1...4)
                    .focused($noteFocused)
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .transition(.opacity)
                AdaptiveStack(spacing: 8) {
                    Button("Cancel") { withAnimation(.snappy) { denying = false; note = "" } }.buttonStyle(.oasis(.secondary, compact: true))
                    Spacer(minLength: 0)
                    Button("Deny") { store.deny(task: task, request: request.id, note: note) }.buttonStyle(.oasis(.destructive, compact: true))
                }
            } else {
                HStack(spacing: 8) {
                    let first = request.scopes.first ?? "once"
                    Button(TaskRequest.scopeTitle(first)) { store.approve(task: task, request: request.id, scope: first) }
                        .buttonStyle(.oasis(.primary, compact: true))
                    if request.scopes.count > 1 {
                        // Wider scopes go in a menu so the row stays one line at any text size.
                        Menu {
                            ForEach(request.scopes.dropFirst(), id: \.self) { scope in
                                Button(TaskRequest.scopeTitle(scope)) { store.approve(task: task, request: request.id, scope: scope) }
                            }
                        } label: { Text("More").lineLimit(1) }
                        .buttonStyle(.oasis(.secondary, compact: true))
                    }
                    Spacer(minLength: 0)
                    Button("Deny") { withAnimation(.snappy) { denying = true }; noteFocused = true }.buttonStyle(.oasis(.destructive, compact: true))
                }
            }
        }
        .padding(16)
        .background(T.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.warning.opacity(0.25), lineWidth: 0.5))
    }
}
