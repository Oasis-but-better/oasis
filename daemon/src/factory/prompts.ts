// Oasis Factory role prompts, adapted from Sandcastle's parallel-planner-with-review templates.

export interface FactoryIssue {
  number: number;
  title: string;
  body?: string;
  labels?: string[];
}

export function buildPlanPrompt(issues: FactoryIssue[], repoId: string): string {
  const list = JSON.stringify(
    issues.map((i) => ({ id: String(i.number), title: i.title, labels: i.labels ?? [], body: (i.body ?? "").slice(0, 800) })),
    null,
    2,
  );
  return `# ISSUES (${repoId})

Here are the open GitHub issues in the repo:

<issues-json>
${list}
</issues-json>

# TASK

Analyze the open issues and build a dependency graph. For each issue, determine whether it **blocks** or **is blocked by** any other open issue.
An issue B is **blocked by** issue A if:
- B requires code or infrastructure that A introduces
- B and A modify overlapping files or modules, making concurrent work likely to produce merge conflicts
- B's requirements depend on a decision or API shape that A will establish

An issue is **unblocked** if it has zero blocking dependencies on other open issues.
For each unblocked issue, assign a branch name using the exact format \`oasis/issue-{id}\`.

# OUTPUT

Output your plan as a JSON object wrapped in \`<plan>\` tags:

<plan>
{"issues": [{"id": "42", "title": "Fix auth bug", "branch": "oasis/issue-42"}]}
</plan>

Include only unblocked issues. If every issue is blocked, include the single highest-priority candidate.
Always emit the \`<plan>\` tags, even when there is nothing to do (\`<plan>{"issues": []}</plan>\`).`;
}

export function buildImplementPrompt(issue: { number: number; title: string; body?: string }, branch: string, checkCmd?: string | null): string {
  const checks = checkCmd?.trim() ? `\`${checkCmd.trim()}\`` : "the repository's test and typecheck commands";
  return `# TASK

Implement GitHub issue #${issue.number}: ${issue.title}

<issue-body>
${issue.body ?? "(no body)"}
</issue-body>

Only work on issue #${issue.number}. Work on branch \`${branch}\`. Make commits and run tests.

# EXECUTION

1. Explore the relevant code and tests first.
2. Use test-driven development (RED -> GREEN -> REFACTOR) where applicable.
3. Before committing, run ${checks} and make sure all checks pass.
4. Commit your changes with a clear message referencing \`#${issue.number}\`.
5. Include \`<!-- oasis-agent -->\` in any GitHub comments you post. Do not close the issue.

Once complete, output <promise>COMPLETE</promise>.`;
}

export function buildReviewPrompt(issue: { number: number; title: string }, branch: string, baseBranch: string, checkCmd?: string | null): string {
  const checks = checkCmd?.trim() ? `\`${checkCmd.trim()}\`` : "the repository's test and typecheck commands";
  return `# TASK

Cold-review the code changes on branch \`${branch}\` against \`${baseBranch}\` for issue #${issue.number}: ${issue.title}.

# REVIEW PROCESS

1. Run \`git diff ${baseBranch}...${branch}\` and \`git log ${baseBranch}..${branch} --oneline\`.
2. Check correctness, edge cases, test coverage, security (no injection, credential leaks, or unsafe casts), and code clarity.
3. If you find concrete bugs or missing tests: fix them directly on \`${branch}\`, run ${checks} to verify everything passes, and commit the fixes.
4. If the code is clean and verified, make no unnecessary edits.

Once complete, output <promise>COMPLETE</promise>.`;
}
