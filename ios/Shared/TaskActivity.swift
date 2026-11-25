import ActivityKit
import Foundation

/// A running worker task on the Lock Screen and in the Dynamic Island. Shared by the app (which starts and updates
/// it from live sync) and the widget extension (which draws it). No push token: updates are local only.
struct TaskActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        enum Kind: String, Codable, Hashable { case running, fixing, waitingForYou, waitingLimit, queued, done, stopped }
        var kind: Kind
        /// "Build · turn 3", "Waiting for the usage limit · resumes 3:00 PM", "PR #8 ready".
        var text: String
        /// When the current run started; the elapsed timer counts from here.
        var startedAt: Date?
        /// When a task waiting for a usage limit restarts.
        var resumeAt: Date?
    }

    var task: Int
    /// The Mac the task runs on: task ids repeat across Macs.
    var machine: String
    var title: String
    /// The worker CLI's name, for example "Claude Code".
    var worker: String
    var workspace: String
}
