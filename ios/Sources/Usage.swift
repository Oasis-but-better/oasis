import SwiftUI

/// The header's context gauge, from apps/ios ContextRingButton: a ring inside the same
/// 44 pt glass circle as the other header controls. Accent below 70%, warning to 90%,
/// danger above. Tapping opens the Usage sheet.
struct ContextRingButton: View {
    let fraction: Double
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle().stroke(T.hairline, lineWidth: 2.5)
                Circle().trim(from: 0, to: min(1, max(0, fraction)))
                    .stroke(usageTint(fraction), style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 22, height: 22)
            .frame(width: 44, height: 44)
            .glass(22)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Context window, \(Int((fraction * 100).rounded())) percent used")
    }
}

func usageTint(_ fraction: Double) -> Color {
    fraction > 0.9 ? T.danger : fraction >= 0.7 ? T.warning : T.accent
}

/// The lead's usage: which agent runs it, how full its context window is and what fills it.
struct UsageSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var fresh = false
    var workspace: String? = nil

    private var ws: Workspace? { workspace.flatMap { store.workspace($0) } }
    private var model: LeadModel { ws?.agentModel ?? store.leadModel }
    private var used: Int { fresh ? 8_000 : store.leadContext.used }
    private var window: Int { store.contextWindow(ws) }
    private var fraction: Double { Double(used) / Double(window) }

    var body: some View {
        ScrollView {
        VStack(alignment: .leading, spacing: 14) {
            ZStack {
                Text("Usage").font(.sans(17, .semibold)).foregroundStyle(T.ink)
                HStack { CircleButton(icon: "xmark", label: "Close") { dismiss() }; Spacer() }
            }
            .padding(.bottom, 4)

            LeadLine(model: model)

            if store.isVendorLead(ws) {
                Card(padding: 18) {
                    Text("\(store.leadCatalog.first { $0.id == model.provider }?.title ?? "The CLI") runs this agent on your plan and keeps its own context, so there is nothing to compact here. Its limits are under Worker plans.")
                        .font(.sans(14)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
                }
            } else {
                Card(padding: 18) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .firstTextBaseline) {
                            Text("Context window").font(.sans(15)).foregroundStyle(T.ink)
                            Spacer()
                            Text("\(Int((fraction * 100).rounded()))% used").font(.sans(14)).foregroundStyle(T.ink2).monospacedDigit()
                        }
                        GeometryReader { g in
                            ZStack(alignment: .leading) {
                                Capsule().fill(T.well)
                                Capsule().fill(usageTint(fraction)).frame(width: g.size.width * fraction)
                            }
                        }
                        .frame(height: 6)
                        Text("\(k(used)) of \(k(window)) tokens").font(.sans(13)).foregroundStyle(T.ink2)
                        VStack(spacing: 6) {
                            row("Messages", fresh ? 0 : store.leadContext.messages)
                            row("Tool definitions", store.leadContext.tools)
                            row("System prompt", store.leadContext.system)
                        }
                        .padding(.top, 2)
                    }
                }

                UsageCard(usage: store.usageSummary(for: ws))

                Button("Compact now") { dismiss(); if let w = workspace { store.compact(w) } }
                    .buttonStyle(.oasis(.secondary))
                    .needsMac("Compacting")
                    .frame(maxWidth: .infinity)
            }

            // Workers run on CLI plans; these quotas decide when they can start.
            SectionLabel(text: "Worker plans").padding(.top, 10).padding(.bottom, 14)
            PlanLimitsCard()
        }
        .padding(.horizontal, 20).padding(.top, 20).padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
        .presentationDetents([.height(560), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }

    private func row(_ label: String, _ tokens: Int) -> some View {
        HStack {
            Text(label)
            Spacer()
            Text(k(tokens)).monospacedDigit()
        }
        .font(.sans(14)).foregroundStyle(T.ink2)
    }

    private func k(_ n: Int) -> String { n >= 1000 ? String(format: "%.1fk", Double(n) / 1000) : "\(n)" }
}
