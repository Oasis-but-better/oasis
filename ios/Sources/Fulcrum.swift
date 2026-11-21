import SwiftUI

/// The scripted Fulcrum run: two questions before planning, a versioned plan, and a pushback
/// when you ask to drop the 90 s fallback. Every step uses the same ask card and plan card as
/// any other workspace.
extension AppStore {
    static let fulcrumPlanID = "ful-p1"

    /// The agent's questions before it plans the rest timer.
    static let fulcrumAsk = PendingAsk(id: "ful-q1", questions: [
        AskQuestion(text: "What should the default rest length be?",
                    options: ["Per exercise, else 90 s", "90 s for every exercise", "Whatever I used last time"]),
        AskQuestion(text: "Should the timer keep running when the app is closed?",
                    options: ["Yes, and notify me at the end", "No, pause it"]),
    ])

    /// The pushback, as a one-question ask after the agent's reason.
    static let fulcrumPushback = PendingAsk(id: "ful-q2", question: "Keep the 90 s fallback?",
                                            options: ["Keep the 90 s fallback", "Drop it anyway"])

    /// Answers the first ask with a plan of two tasks that run together.
    func proposeFulcrumPlan(_ answers: [QA]) {
        setLeadBusy("fulcrum", true)
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            setLeadBusy("fulcrum", false)
            appendChat("fulcrum", .lead("Got it. The model and the screen touch different files, so two workers can run at the same time."), time: Self.clock())
            let picked = answers.map { "\($0.question) \($0.answer)." }.joined(separator: " ")
            plans[Self.fulcrumPlanID] = Plan(id: Self.fulcrumPlanID, workspace: "fulcrum", versions: [PlanVersion(number: 1, time: Self.clock(),
                note: "Two tasks with no shared files, so they run together. \(picked)", tasks: [
                    PlanTask(id: 1, title: "Rest timer model and defaults", repo: "you/fulcrum",
                             goal: "Add a RestTimer that starts when a set is logged, with a rest length per exercise.",
                             criteria: ["Each exercise stores its own rest length", "A missing value falls back to 90 s", "The timer starts when a set is logged"],
                             check: "pytest -k rest_timer",
                             inScope: ["timer/rest_timer.py", "sets/signals.py", "tests/test_rest_timer.py"],
                             outScope: ["app/ActiveSet/"],
                             context: ["Sets are logged through sets/signals.py; start the timer there, not in a view.",
                                       "Rest length is a new nullable field on Exercise; old rows read as null."]),
                    PlanTask(id: 2, title: "Timer on the active set screen", repo: "you/fulcrum",
                             goal: "Show the countdown under the logged set and buzz when it ends.",
                             criteria: ["Countdown shows under the set row", "Buzz and notify at zero"],
                             check: "pytest -k active_set",
                             inScope: ["app/ActiveSet/ActiveSetView.swift", "tests/test_active_set.py"],
                             outScope: ["timer/"],
                             evidence: "A recording of logging a set and the countdown starting",
                             context: ["Task 1 adds RestTimer; read its state and do not change it."]),
                ])])
            appendChat("fulcrum", .planned(id: Self.fulcrumPlanID))
        }
    }

    /// Starts the plan's two workers and links them to its tasks.
    func startFulcrumWorkers() {
        tasks.append(WorkerTask(id: 14, workspace: "fulcrum", title: "Rest timer model and defaults", branch: "task/14-rest-timer",
                                checkCommand: "pytest -k rest_timer", status: .running(.plan), turn: 1,
                                criteria: [Criterion(text: "Each exercise stores its own rest length", done: false),
                                           Criterion(text: "A missing value falls back to 90 s", done: false),
                                           Criterion(text: "The timer starts when a set is logged", done: false)],
                                activity: []))
        tasks.append(WorkerTask(id: 15, workspace: "fulcrum", title: "Timer on the active set screen", branch: "task/15-active-set-timer",
                                checkCommand: "pytest -k active_set", status: nearLimit ? .queued : .running(.plan), turn: 1,
                                criteria: [Criterion(text: "Countdown shows under the set row", done: false),
                                           Criterion(text: "Buzz and notify at zero", done: false)],
                                activity: []))
        if var p = plans[Self.fulcrumPlanID] {
            p.versions[p.versions.count - 1].tasks[0].taskID = 14
            p.versions[p.versions.count - 1].tasks[1].taskID = 15
            plans[Self.fulcrumPlanID] = p
        }
        appendChat("fulcrum", .worker(14), time: Self.clock())
        appendChat("fulcrum", .worker(15))
        flash("2 workers started")
        runSimulation()
    }

    /// You asked to drop the fallback after Start. Gentle does it; Balanced and Firm give a reason and ask.
    func pushBack() {
        fulcrumPushedBack = true
        if pushback == .gentle { dropFallback(); return }
        appendChat("fulcrum", .lead(pushback == .firm
            ? "I would not drop it. Most of your exercises have no rest length yet, so they would show no timer at all, and you picked \u{201C}Per exercise, else 90 s\u{201D} for that case."
            : "Dropping it means exercises without a rest length show no timer. That is most of your older ones."), time: Self.clock())
        ask("fulcrum", Self.fulcrumPushback)
    }

    /// Applies your answer to the pushback. Skipping keeps the plan as it is.
    func resolvePushback(_ answer: String) {
        if answer == Self.fulcrumPushback.questions[0].options[1] { dropFallback(); return }
        appendChat("fulcrum", .lead("Keeping the 90 s fallback. The plan stays as it is."), time: Self.clock())
    }

    /// Removes the fallback from task 1's brief as a new plan version and messages the worker.
    private func dropFallback() {
        revisePlan(Self.fulcrumPlanID, time: Self.clock(), note: "You dropped the 90 s fallback; exercises without a rest length show no timer.") { tasks in
            tasks[0].criteria[1] = "A missing rest length shows no timer"
        }
        updateTask(14) { t in
            if t.criteria.indices.contains(1) { t.criteria[1] = Criterion(text: "A missing rest length shows no timer", done: false) }
        }
        appendChat("fulcrum", .action(icon: "chat-bubble", title: "Messaged task 14",
                                      detail: "oasis.message_worker(task: 14)\n\u{2192} Brief updated: a missing rest length shows no timer."), time: Self.clock())
        appendChat("fulcrum", .lead("Dropped the fallback. Plan v2 has the change, and task 14 has the new brief."))
    }
}
