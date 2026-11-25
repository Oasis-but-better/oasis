import ActivityKit
import SwiftUI
import WidgetKit

@main
struct OasisWidgets: WidgetBundle {
    var body: some Widget { TaskActivityWidget() }
}

/// The Live Activity for a worker task: title, worker, elapsed time and state (a usage-limit wait shows its reset).
struct TaskActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TaskActivityAttributes.self) { ctx in
            LockScreenView(a: ctx.attributes, s: ctx.state)
                .padding(16)
                .activityBackgroundTint(T.canvas)
        } dynamicIsland: { ctx in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Icon(TaskActivityStyle.icon(ctx.state.kind), size: 20, color: TaskActivityStyle.color(ctx.state.kind))
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ElapsedText(s: ctx.state).font(.mono(14)).foregroundStyle(T.ink2).padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(ctx.attributes.title).font(.sans(15, .semibold)).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Text("\(ctx.attributes.worker) · \(ctx.state.text)").font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1)
                }
            } compactLeading: {
                Icon(TaskActivityStyle.icon(ctx.state.kind), size: 16, color: TaskActivityStyle.color(ctx.state.kind))
            } compactTrailing: {
                ElapsedText(s: ctx.state).font(.mono(12)).frame(maxWidth: 52)
            } minimal: {
                Icon(TaskActivityStyle.icon(ctx.state.kind), size: 16, color: TaskActivityStyle.color(ctx.state.kind))
            }
        }
    }
}

private struct LockScreenView: View {
    let a: TaskActivityAttributes
    let s: TaskActivityAttributes.ContentState

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Icon(TaskActivityStyle.icon(s.kind), size: 22, color: TaskActivityStyle.color(s.kind))
            VStack(alignment: .leading, spacing: 4) {
                Text(a.title).font(.sans(16, .semibold)).foregroundStyle(T.ink).lineLimit(2)
                Text("\(a.worker) · \(a.workspace)").font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1)
                Text(s.text).font(.sans(13, .medium)).foregroundStyle(TaskActivityStyle.color(s.kind)).lineLimit(1)
            }
            Spacer(minLength: 8)
            ElapsedText(s: s).font(.mono(14)).foregroundStyle(T.ink2)
        }
    }
}

/// Counts up from the run's start while it works; counts down to the reset while it waits for a limit.
private struct ElapsedText: View {
    let s: TaskActivityAttributes.ContentState
    var body: some View {
        if s.kind == .waitingLimit, let at = s.resumeAt, at > .now {
            Text(timerInterval: Date.now...at, countsDown: true).monospacedDigit().multilineTextAlignment(.trailing)
        } else if let start = s.startedAt, [.running, .fixing].contains(s.kind) {
            Text(start, style: .timer).monospacedDigit().multilineTextAlignment(.trailing)
        } else {
            Text("")
        }
    }
}

enum TaskActivityStyle {
    static func icon(_ k: TaskActivityAttributes.ContentState.Kind) -> String {
        switch k {
        case .running: "play"
        case .fixing: "refresh-double"
        case .waitingForYou: "shield-question"
        case .waitingLimit: "clock"
        case .queued: "hourglass"
        case .done: "git-pull-request"
        case .stopped: "pause"
        }
    }
    static func color(_ k: TaskActivityAttributes.ContentState.Kind) -> Color {
        switch k {
        case .running, .fixing: T.accent
        case .waitingForYou, .waitingLimit, .queued: T.warning
        case .done: T.success
        case .stopped: T.ink3
        }
    }
}
