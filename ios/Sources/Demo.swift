import SwiftUI

/// The Cadence workspace: days of seeded history, then a scripted live run that shows how a
/// long conversation behaves at runtime. Launch with `-start workspace:cadence -demo 1`, or use
/// "Play the run-through" in the workspace menu. `-demoSpeed 2` plays twice as fast.
extension AppStore {
    static let demoWorkspace = "cadence"

    /// What the agent recorded in the Cadence run-through, each tied to a message you wrote.
    static var demoDecisions: [Decision] {[
        Decision(id: "d1", title: "Weekly rules store the weekday",
                 decision: "A weekly recurrence rule stores the weekday it repeats on, not an offset in days from the start date.",
                 why: "An offset drifts when an event is edited to another day, and the repeat picker shows weekdays.",
                 rejected: ["Store a 7-day offset", "Store one row per occurrence"],
                 date: at(2026, 11, 17, 9, 12), source: "Add recurring events. Daily and weekly first."),
        Decision(id: "d2", title: "Expand occurrences on read",
                 decision: "Occurrences are computed when events are read. Nothing is stored per occurrence.",
                 why: "CloudKit sync stays small, and a changed rule needs no cleanup of stored copies.",
                 rejected: ["Materialize 12 months of occurrences"],
                 date: at(2026, 11, 17, 9, 12), source: "Add recurring events. Daily and weekly first."),
        Decision(id: "d3", title: "Step weeks with Calendar",
                 decision: "Date stepping uses Calendar.date(byAdding:), never addingTimeInterval with a fixed number of seconds.",
                 why: "A fixed 7 days is one hour off across a clock change, which moved late events to the next day.",
                 date: at(2026, 11, 19, 8, 47), source: "Weekly events show on the wrong day after the clocks changed."),
        Decision(id: "d4", title: "Monthly rules wait",
                 decision: "Monthly and yearly rules are out of scope until daily and weekly ship.",
                 why: "They need an end-of-month rule that the product has not settled.",
                 date: at(2026, 11, 17, 9, 12), retired: true, note: "Monthly is next sprint", source: "Add recurring events. Daily and weekly first."),
    ]}

    func seedCadence() {
        let ws = Self.demoWorkspace
        workspaces.append(Workspace(id: ws, name: "Cadence", repo: "you/cadence", chat: [
            ChatItem(kind: .day(Self.at(2026, 11, 3, 18, 40))),
            ChatItem(kind: .user("Read the repo and tell me what you see."), time: "18:40"),
            ChatItem(kind: .tools(["Read 48 files", "git log --oneline -20", "xcodebuild -list", "xcodebuild test"])),
            ChatItem(kind: .lead("""
                Cadence is a SwiftUI calendar and journal.

                - **Events** live in `EventStore`, **journal entries** in `JournalStore`. Both sync through CloudKit.
                - `xcodebuild test` passes on main with 112 tests.
                - There is no recurrence yet: every event is a single occurrence.
                """), time: "18:42"),
            ChatItem(kind: .day(Self.at(2026, 11, 17, 9, 12))),
            ChatItem(kind: .user("Add recurring events. Daily and weekly first."), time: "09:12"),
            ChatItem(kind: .planned(id: "cad-p1")),
            ChatItem(kind: .worker(41)),
            ChatItem(kind: .worker(42)),
            ChatItem(kind: .taskReady(task: 41, pr: 58), time: "10:04"),
            ChatItem(kind: .taskReady(task: 42, pr: 59), time: "10:31"),
            ChatItem(kind: .status("You merged PR #58 and PR #59"), time: "10:34"),
            // 15 minutes with no message and the prompt cache still warm: compacting now reuses the cached prefix.
            ChatItem(kind: .compacted(turns: 41, idleMinutes: 15, summary: """
                ### Project
                SwiftUI calendar and journal. Events in `EventStore`, entries in `JournalStore`, CloudKit sync. 112 tests on main.

                ### Shipped
                - Recurrence rules model (#58)
                - Repeat picker in the event editor (#59)

                ### Decisions
                - Weekly rules store the **weekday**, not a date offset.
                - Expansion runs on read; nothing is stored per occurrence.
                - Monthly and yearly rules are out of scope for now.

                ### Conventions
                - One worker per file area, so plans can run together.
                - UI tasks need before and after screenshots.

                ### Open
                Nothing.
                """), time: "10:49"),
            ChatItem(kind: .day(Self.at(2026, 11, 19, 8, 47))),
            ChatItem(kind: .user("Weekly events show on the wrong day after the clocks changed."), time: "08:47"),
            ChatItem(kind: .tools(["Read RecurrenceRule.swift", "Read EventStore+Expand.swift", "grep -n \"addingTimeInterval\""])),
            ChatItem(kind: .lead("""
                Found it. Expansion adds a fixed number of seconds per week:

                ```
                start.addingTimeInterval(7 * 86_400)
                ```

                A week that crosses a clock change lands **one hour off**, so late-evening events slip to the next day. The fix is to step with `Calendar.date(byAdding: .weekOfYear, value: 1, to:)`. I started one worker.
                """), time: "08:49"),
            ChatItem(kind: .worker(43)),
            ChatItem(kind: .taskReady(task: 43, pr: 60), time: "09:30"),
            ChatItem(kind: .status("You merged PR #60")),
            ChatItem(kind: .status("Decision recorded: Step weeks with Calendar"), time: "09:31"),
            ChatItem(kind: .day(Self.today(14, 2))),
        ], repos: ["you/cadence"]))

        plans["cad-p1"] = Plan(id: "cad-p1", workspace: ws, versions: [PlanVersion(number: 1, time: "09:14",
            note: "Two tasks with no shared files, so they run together.", tasks: [
                PlanTask(id: 1, title: "Recurrence rules model", repo: "you/cadence",
                         goal: "Add a RecurrenceRule type for daily and weekly repeats, and expand events into occurrences when they are read.",
                         criteria: ["Daily and weekly rules expand into occurrences", "Weekly rules store the weekday", "Existing single events are unchanged"],
                         check: "xcodebuild test -only-testing RecurrenceTests",
                         inScope: ["Sources/Events/RecurrenceRule.swift", "Sources/Events/EventStore+Expand.swift", "Tests/RecurrenceTests.swift"],
                         outScope: ["Sources/Editor/"],
                         context: ["Events live in EventStore and sync through CloudKit; add the rule as an optional field so old records still decode.",
                                   "Monthly and yearly rules are out of scope."],
                         taskID: 41),
                PlanTask(id: 2, title: "Repeat picker in the event editor", repo: "you/cadence",
                         goal: "Let the event editor set None, Daily or Weekly, and save it as the event's rule.",
                         criteria: ["The editor shows None, Daily and Weekly", "The picked rule saves with the event"],
                         check: "xcodebuild test -only-testing EditorTests",
                         inScope: ["Sources/Editor/EventEditorView.swift", "Tests/EditorTests.swift"],
                         outScope: ["Sources/Events/"],
                         evidence: "Before and after screenshots of the editor",
                         context: ["Task 1 adds RecurrenceRule; use its public init and do not change the type."],
                         taskID: 42),
            ])])
        startedPlans.insert("cad-p1")

        let merged: [(Int, Int, String, String, String, String, Int, Int)] = [
            (41, 58, "Recurrence rules model", "task/41-recurrence-model",
             "Adds RecurrenceRule (daily, weekly) and expands events into occurrences on read. Old records decode with no rule.",
             "Sources/Events/RecurrenceRule.swift", 142, 6),
            (42, 59, "Repeat picker in the event editor", "task/42-repeat-picker",
             "The event editor gets a Repeat row with None, Daily and Weekly. The pick saves as the event's rule.",
             "Sources/Editor/EventEditorView.swift", 58, 9),
            (43, 60, "Step weekly events by calendar week", "task/43-dst-weekly",
             "Weekly expansion steps with Calendar.date(byAdding: .weekOfYear) instead of adding 7 × 86 400 seconds, so events keep their day across a clock change.",
             "Sources/Events/EventStore+Expand.swift", 11, 4),
        ]
        for (id, pr, title, branch, summary, file, added, removed) in merged {
            tasks.append(WorkerTask(id: id, workspace: ws, title: title, branch: branch, checkCommand: "xcodebuild test", status: .merged(pr), turn: 18,
                                    criteria: [Criterion(text: "Tests cover the change", done: true)],
                                    activity: [Activity(phase: .plan, icon: "page", title: "Read the brief and 9 files"),
                                               Activity(phase: .build, icon: "edit-pencil", title: "Edited 4 files +126 −18"),
                                               Activity(phase: .check, icon: "check-circle", title: "xcodebuild test · 118 passed"),
                                               Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #\(pr)")]))
            prs.append(PullRequest(id: pr, workspace: ws, taskID: id, title: title, branch: branch, summary: summary, oasisCheck: "118/118 passed",
                                   actions: "2/2 green", files: [FileChange(path: file, added: added, removed: removed, diff: [])], state: .merged))
        }
        // The DST fix failed its check once before passing; the card and transcript keep that.
        updateTask(43) {
            $0.activity.insert(Activity(phase: .check, icon: "xmark-circle", title: "xcodebuild test · 1 failed",
                                        output: "testWeeklyAcrossDST: expected 2026-11-03 18:00, got 2026-11-03 19:00", isError: true), at: 2)
            $0.activity.insert(Activity(phase: .build, icon: "edit-pencil", title: "Used the event's time zone for the step"), at: 3)
        }
    }

    // MARK: Live run

    /// Plays the live part of the Cadence run. Safe to call again: it resets the workspace first.
    func playDemo() async {
        let ws = Self.demoWorkspace
        let speed = max(0.25, UserDefaults.standard.double(forKey: "demoSpeed").nonZero ?? 1)
        func wait(_ s: Double) async { try? await Task.sleep(for: .seconds(s / speed)) }

        // Back to the end of the seeded history.
        tasks.removeAll { $0.workspace == ws && $0.id >= 44 }
        prs.removeAll { $0.workspace == ws && $0.id >= 61 }
        if let i = workspaces.firstIndex(where: { $0.id == ws }),
           let today = workspaces[i].chat.lastIndex(where: { if case .day = $0.kind { return true }; return false }) {
            workspaces[i].chat.removeSubrange((today + 1)...)
            workspaces[i].pendingAsk = nil
        }
        picks["cad-q1"] = nil; startedPlans.remove("cad-p2"); plans["cad-p2"] = nil

        await wait(1.2)
        appendChat(ws, .user("Journal entries should show the events of that day at the top."), time: "14:02")
        await wait(0.6)
        setLeadBusy(ws, true)
        await wait(1.6)
        appendChat(ws, .tools(["Read JournalEntryView.swift", "Read EventStore.swift", "grep -rn \"JournalEntry(\" Sources"]))
        await wait(1.2)
        setLeadBusy(ws, false)
        await stream(ws, "Entries and events are not linked yet, so this needs a query by day plus a new header in the entry view. One thing changes the design:", time: "14:02", wait: wait)
        await wait(0.5)
        ask(ws, PendingAsk(id: "cad-q1", question: "Which events count for an entry?", options: ["Events on the entry's date", "Events on the date, plus all-day events that span it", "Only events I attended"]))
        // Waits for your answer; picks for you after a few seconds if you leave it.
        for _ in 0..<26 where workspace(ws)?.pendingAsk != nil { await wait(0.2) }
        if workspace(ws)?.pendingAsk != nil {
            withAnimation(.snappy) { picks["cad-q1"] = 1 }
            await wait(0.9)
            answerAsk(ws, time: "14:03")
        }
        await wait(0.6)
        setLeadBusy(ws, true)
        await wait(1.4)
        setLeadBusy(ws, false)
        await stream(ws, "Good. The query and the view do not touch the same files, so two workers can run at the same time.", time: "14:03", wait: wait)
        plans["cad-p2"] = Plan(id: "cad-p2", workspace: ws, versions: [PlanVersion(number: 1, time: "14:03",
            note: "The query and the header touch different files, so they run together. You picked: events on the date, plus all-day events that span it.", tasks: [
                PlanTask(id: 1, title: "Events-for-day query", repo: "you/cadence",
                         goal: "Add EventStore.events(on:) that returns the events of one day.",
                         criteria: ["Returns events that start on the day", "Includes all-day events that span it", "Expands recurring events"],
                         check: "xcodebuild test -only-testing EventQueryTests",
                         inScope: ["Sources/Events/EventStore+Day.swift", "Tests/EventQueryTests.swift"],
                         outScope: ["Sources/Journal/"],
                         context: ["Expansion runs on read; reuse expand(in:) from EventStore+Expand.swift.",
                                   "Step by calendar units, never by seconds (see PR #60)."]),
                PlanTask(id: 2, title: "Event header in journal entries", repo: "you/cadence",
                         goal: "Show the day's events as chips at the top of a journal entry.",
                         criteria: ["Header lists the day's events", "No header when the day has no events"],
                         check: "xcodebuild test -only-testing JournalTests",
                         inScope: ["Sources/Journal/JournalEntryView.swift", "Sources/Journal/EventChips.swift", "Tests/JournalTests.swift"],
                         outScope: ["Sources/Events/"],
                         evidence: "Before and after screenshots, and a recording if the chips respond to taps",
                         context: ["Task 1 adds events(on:); call it and do not change it.",
                                   "Entries and events are not linked; match by the entry's date."]),
            ])])
        appendChat(ws, .planned(id: "cad-p2"))
        await wait(2.4)
        startPlan("cad-p2")
        if var p = plans["cad-p2"] {
            p.versions[0].tasks[0].taskID = 44; p.versions[0].tasks[1].taskID = 45
            plans["cad-p2"] = p
        }

        // Two workers start.
        let q = WorkerTask(id: 44, workspace: ws, title: "Events-for-day query", branch: "task/44-events-for-day", checkCommand: "xcodebuild test -only-testing EventQueryTests",
                           status: .running(.plan), turn: 1,
                           criteria: [Criterion(text: "Returns events that start on the day", done: false),
                                      Criterion(text: "Includes all-day events that span the day", done: false),
                                      Criterion(text: "Expands recurring events", done: false)],
                           activity: [Activity(phase: .plan, icon: "page", title: "Read the brief")])
        let v = WorkerTask(id: 45, workspace: ws, title: "Event header in journal entries", branch: "task/45-entry-header", checkCommand: "xcodebuild test -only-testing JournalTests",
                           status: .running(.plan), turn: 1,
                           criteria: [Criterion(text: "Header lists the day's events", done: false),
                                      Criterion(text: "No header when the day has no events", done: false)],
                           activity: [Activity(phase: .plan, icon: "page", title: "Read the brief")])
        tasks.append(q); tasks.append(v)
        appendChat(ws, .worker(44), time: "14:04")
        appendChat(ws, .worker(45))

        await wait(1.4)
        step(44, .plan, "search", "Read EventStore.swift and 6 more")
        await wait(0.8)
        step(45, .plan, "search", "Read JournalEntryView.swift and 3 more")
        await wait(1.2)
        step(44, .build, "edit-pencil", "Editing EventStore+Day.swift")
        await wait(0.9)
        step(45, .build, "edit-pencil", "Editing JournalEntryView.swift")

        // You add to the request while workers run; the agent folds it into a brief instead of a new task.
        await wait(1.4)
        appendChat(ws, .user("Also make the event chips tappable. Open the event."), time: "14:07")
        await wait(0.5)
        setLeadBusy(ws, true)
        await wait(1.3)
        setLeadBusy(ws, false)
        revisePlan("cad-p2", time: "14:07", note: "You asked for tappable chips while task 2 was building, so it joined task 2's brief instead of becoming a new task.") {
            $0[1].criteria.append("Tapping a chip opens the event")
        }
        appendChat(ws, .action(icon: "message-text", title: "Messaged task 45",
                               detail: "oasis.message_worker task=45\n  brief += \"Tapping a chip opens the event.\"\n  criteria += \"Tapping a chip opens the event\"\n→ queued for its next turn"))
        await stream(ws, "Task 45 is building that header right now, so I added this to its brief instead of starting a new worker. It picks it up on its next turn.", time: "14:07", wait: wait)
        updateTask(45) { $0.criteria.append(Criterion(text: "Tapping a chip opens the event", done: false)) }

        await wait(1.2)
        step(44, .build, "edit-pencil", "Edited 3 files +84 −12")
        await wait(0.8)
        step(44, .check, "terminal", "Running xcodebuild test")
        await wait(1.0)
        step(45, .build, "edit-pencil", "Edited 2 files +61 −4")
        await wait(1.2)
        // Task 44's first check fails; the worker reads the failure and fixes it without you.
        updateTask(44) {
            $0.activity.append(Activity(phase: .check, icon: "xmark-circle", title: "xcodebuild test · 1 failed",
                                        output: "testAllDaySpanningEvent: expected 1 event, got 0", isError: true))
            $0.status = .retrying(attempt: 2)
        }
        await wait(1.6)
        step(44, .build, "edit-pencil", "Compared all-day events by day, not by instant")
        await wait(0.9)
        step(45, .check, "terminal", "Running xcodebuild test")
        await wait(1.0)
        step(44, .check, "check-circle", "xcodebuild test · 121 passed")
        await wait(0.8)
        step(45, .check, "camera", "Captured the header in the simulator")
        await wait(1.0)
        finish(44, pr: 61, ui: false)
        appendChat(ws, .taskReady(task: 44, pr: 61), time: "14:16")
        await wait(1.6)
        step(45, .check, "check-circle", "xcodebuild test · 7 passed")
        await wait(0.8)
        finish(45, pr: 62, ui: true)
        appendChat(ws, .taskReady(task: 45, pr: 62), time: "14:19")
        await wait(0.8)
        setLeadBusy(ws, true)
        await wait(0.9)
        appendChat(ws, .tools(["gh pr diff 61", "gh pr diff 62", "Read PR #62 evidence"]))
        await wait(0.8)
        setLeadBusy(ws, false)
        await stream(ws, "Both PRs are ready and I read both diffs. #62 changes UI, so it has a recording and before and after screenshots. Merge #61 first: #62 builds on its query.", time: "14:20", wait: wait)

        // You ask the agent to merge #61; the merge is its own row. Then a change on #62 after Claude Code runs out.
        await wait(1.6)
        appendChat(ws, .user("Merge 61."), time: "14:24")
        await wait(0.5)
        setLeadBusy(ws, true)
        await wait(1.0)
        setLeadBusy(ws, false)
        merge(61)
        appendChat(ws, .action(icon: "git-merge", title: "Merged PR #61 into main",
                               detail: "gh pr merge 61 --squash --delete-branch\n✓ Squashed and merged · 2/2 checks green\n✓ Deleted task/44-events-for-day\n→ worktree removed on mac-mini"))
        await wait(1.6)
        appendChat(ws, .user("On #62, put the chips on one line and scroll sideways."), time: "14:26")
        await wait(0.8)
        appendChat(ws, .error("Claude Code hit the plan limit. It resets at **18:00**. The worker on task 45 stopped with its branch saved."))
        await wait(1.2)
        step(45, .build, "edit-pencil", "Editing JournalEntryView.swift")

        // You add to the request while workers run; the agent folds it into a brief instead of a new task.
        await wait(1.4)
        appendChat(ws, .user("Also make the event chips tappable. Open the event."), time: "14:07")
        await wait(0.5)
        setLeadBusy(ws, true)
        await wait(1.3)
        setLeadBusy(ws, false)
        revisePlan("cad-p2", time: "14:07", note: "You asked for tappable chips while task 2 was building, so it joined task 2's brief instead of becoming a new task.") {
            $0[1].criteria.append("Tapping a chip opens the event")
        }
        appendChat(ws, .action(icon: "message-text", title: "Messaged task 45",
                               detail: "oasis.message_worker task=45\n  brief += \"Tapping a chip opens the event.\"\n  criteria += \"Tapping a chip opens the event\"\n→ queued for its next turn"))
        await stream(ws, "Task 45 is building that header right now, so I added this to its brief instead of starting a new worker. It picks it up on its next turn.", time: "14:07", wait: wait)
        updateTask(45) { $0.criteria.append(Criterion(text: "Tapping a chip opens the event", done: false)) }

        await wait(1.2)
        step(44, .build, "edit-pencil", "Edited 3 files +84 −12")
        await wait(0.8)
        step(44, .check, "terminal", "Running xcodebuild test")
        await wait(1.0)
        step(45, .build, "edit-pencil", "Edited 2 files +61 −4")
        await wait(1.2)
        // Task 44's first check fails; the worker reads the failure and fixes it without you.
        updateTask(44) {
            $0.activity.append(Activity(phase: .check, icon: "xmark-circle", title: "xcodebuild test · 1 failed",
                                        output: "testAllDaySpanningEvent: expected 1 event, got 0", isError: true))
            $0.status = .retrying(attempt: 2)
        }
        await wait(1.6)
        step(44, .build, "edit-pencil", "Compared all-day events by day, not by instant")
        await wait(0.9)
        step(45, .check, "terminal", "Running xcodebuild test")
        await wait(1.0)
        step(44, .check, "check-circle", "xcodebuild test · 121 passed")
        await wait(0.8)
        step(45, .check, "camera", "Captured the header in the simulator")
        await wait(1.0)
        finish(44, pr: 61, ui: false)
        appendChat(ws, .taskReady(task: 44, pr: 61), time: "14:16")
        await wait(1.6)
        step(45, .check, "check-circle", "xcodebuild test · 7 passed")
        await wait(0.8)
        finish(45, pr: 62, ui: true)
        appendChat(ws, .taskReady(task: 45, pr: 62), time: "14:19")
        await wait(0.8)
        setLeadBusy(ws, true)
        await wait(0.9)
        appendChat(ws, .tools(["gh pr diff 61", "gh pr diff 62", "Read PR #62 evidence"]))
        await wait(0.8)
        setLeadBusy(ws, false)
        await stream(ws, "Both PRs are ready and I read both diffs. #62 changes UI, so it has a recording and before and after screenshots. Merge #61 first: #62 builds on its query.", time: "14:20", wait: wait)

        // You ask the agent to merge #61; the merge is its own row. Then a change on #62 after Claude Code runs out.
        await wait(1.6)
        appendChat(ws, .user("Merge 61."), time: "14:24")
        await wait(0.5)
        setLeadBusy(ws, true)
        await wait(1.0)
        setLeadBusy(ws, false)
        merge(61)
        appendChat(ws, .action(icon: "git-merge", title: "Merged PR #61 into main",
                               detail: "gh pr merge 61 --squash --delete-branch\n✓ Squashed and merged · 2/2 checks green\n✓ Deleted task/44-events-for-day\n→ worktree removed on mac-mini"))
        await wait(1.6)
        appendChat(ws, .user("On #62, put the chips on one line and scroll sideways."), time: "14:26")
        await wait(0.8)
        appendChat(ws, .error("Claude Code hit the plan limit. It resets at **18:00**. The worker on task 45 stopped with its branch saved."))
        await wait(1.2)
        await stream(ws, "Antigravity is connected. I can hand task 45 to Antigravity: it starts a new session from the brief, the branch diff and a summary of what Claude Code did. Or it can wait until 18:00.", time: "14:26", wait: wait)
        await wait(1.8)
        appendChat(ws, .user("Hand it to Antigravity."), time: "14:27")
        await wait(0.6)
        updateTask(45) {
            $0.activity.append(Activity(phase: .build, icon: "refresh-double", title: "Handoff: Claude Code to Antigravity",
                                        output: "Brief: Event header in journal entries\nBranch: task/45-entry-header (git diff main...task/45-entry-header)\nPrevious session: summary of \($0.activity.count) steps\nReview note: put the chips on one line and scroll sideways"))
            $0.provider = .codex
            $0.status = .changesRequested(62)
        }
        revisePlan("cad-p2", time: "14:27", note: "Claude Code hit its plan limit, so task 2 moved to Antigravity with your review note as a new criterion.") {
            $0[1].provider = .codex
            $0[1].criteria.append("Chips sit on one line and scroll sideways")
        }
        appendChat(ws, .action(icon: "refresh-double", title: "Handed task 45 to Antigravity",
                               detail: "oasis.handoff task=45 to=antigravity\n  brief: Event header in journal entries (3 criteria)\n  diff: git diff main...task/45-entry-header (+61 −4)\n  summary: 9 steps by Claude Code\n  note: chips on one line, scroll sideways\n→ Antigravity session started on task/45-entry-header"))
        await wait(1.4)
        step(45, .build, "edit-pencil", "Wrapped the chips in a horizontal ScrollView", keep: .changesRequested(62))
        await wait(1.2)
        step(45, .check, "check-circle", "xcodebuild test · 7 passed", keep: .changesRequested(62))
        await wait(1.0)
        updateTask(45) {
            $0.activity.append(Activity(phase: .pr, icon: "arrow-up", title: "Pushed changes to PR #62"))
            $0.status = .prReady(62)
        }
        appendChat(ws, .taskReady(task: 45, pr: 62), time: "14:33")
        await wait(2.2)
        merge(62)
        appendChat(ws, .status("You merged PR #62 · branch deleted"), time: "14:35")
        await wait(1.0)
        await stream(ws, "Done. Journal entries now show the day's events, and each chip opens its event. Task 45 finished on Antigravity; its transcript keeps both sessions.", time: "14:35", wait: wait)
    }

    private func stream(_ ws: String, _ text: String, time: String? = nil, wait: (Double) async -> Void) async {
        appendChat(ws, .lead(""), time: time)
        var shown = ""
        for word in text.split(separator: " ") {
            shown += (shown.isEmpty ? "" : " ") + word
            replaceLastChat(ws, .lead(shown))
            await wait(0.045)
        }
    }

    private func step(_ id: Int, _ phase: Phase, _ icon: String, _ title: String, keep: TaskStatus? = nil) {
        updateTask(id) {
            $0.activity.append(Activity(phase: phase, icon: icon, title: title))
            $0.status = keep ?? .running(phase)
            $0.turn += 2
        }
    }

    private func finish(_ id: Int, pr: Int, ui: Bool) {
        guard let t = task(id) else { return }
        updateTask(id) {
            $0.activity.append(Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #\(pr)"))
            $0.status = .prReady(pr)
            for i in $0.criteria.indices { $0.criteria[i].done = true }
        }
        var evidence: [Evidence] = [Evidence(kind: .log(command: t.checkCommand, output: ui ? "Executed 7 tests, with 0 failures" : "Executed 121 tests, with 0 failures", passed: true),
                                             title: "Focused tests", caption: "Run by Oasis on mac-mini")]
        if ui {
            let before = MockScreen(title: "Thursday 20 Nov", rows: ["Slept badly, long day", "Gym at 7", "Notes from standup"], mark: nil, good: false)
            let after = MockScreen(title: "Thursday 20 Nov", rows: ["Standup 09:30 · Gym 19:00", "Slept badly, long day", "Gym at 7"], mark: 0)
            evidence = [Evidence(kind: .screenshot(before), title: "Before", caption: "No events on the entry"),
                        Evidence(kind: .screenshot(after), title: "After", caption: "The day's events as chips"),
                        Evidence(kind: .recording(after, seconds: 12), title: "Tap a chip", caption: "The chip opens the event")] + evidence
        }
        prs.append(PullRequest(id: pr, workspace: Self.demoWorkspace, taskID: id, title: t.title, branch: t.branch,
                               summary: ui ? "Journal entries show the day's events as chips above the text. Tapping a chip opens the event."
                                           : "Adds EventStore.events(on:), which returns events that start on a day plus all-day events that span it, with recurring events expanded.",
                               oasisCheck: ui ? "7/7 passed" : "121/121 passed", actions: "2/2 green",
                               files: [FileChange(path: ui ? "Sources/Journal/JournalEntryView.swift" : "Sources/Events/EventStore+Day.swift", added: ui ? 61 : 84, removed: ui ? 4 : 12,
                                                  diff: ui ? ["+ EventChips(events: store.events(on: entry.date))", "+     .padding(.bottom, 8)"]
                                                           : ["+ func events(on day: Date) -> [Event] {", "+     expand(in: calendar.dateInterval(of: .day, for: day)!)"])],
                               state: .open, touchesUI: ui, evidence: evidence,
                               proofs: t.criteria.map { CriterionProof(criterion: $0.text, proof: ui ? "Recording · After screenshot" : "EventQueryTests") }))
    }
}

private extension Double {
    var nonZero: Double? { self == 0 ? nil : self }
}
