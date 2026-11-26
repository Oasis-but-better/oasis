import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkChain, checkCommand, createBashTool, parseCommand, splitChain, type ArgvRunner } from "./bash.ts";
import { kit, tmpDir, writeFiles, type Kit } from "./testkit.ts";

let k: Kit;
afterEach(() => k?.close());

function scope() {
  k = kit();
  writeFiles(k.repos.app as string, { "a.txt": "hello\n", "src/b.ts": "x\n" });
  return { repos: k.ws.repos, cwd: k.repos.app as string };
}

function tool(calls: string[][] = []) {
  const run: ArgvRunner = async (argv) => {
    calls.push(argv);
    return { stdout: "out\n", stderr: "", code: 0 };
  };
  return createBashTool({ run, path: "/usr/bin:/bin", home: "/home/x" });
}

describe("parseCommand", () => {
  it("splits and unquotes", () => {
    expect(parseCommand(`git log --format="%h %s" -n 5`)).toEqual(["git", "log", "--format=%h %s", "-n", "5"]);
    expect(parseCommand(`rg 'a.*b' src`)).toEqual(["rg", "a.*b", "src"]);
    expect(parseCommand(`ls ""`)).toEqual(["ls", ""]);
  });

  it.each([
    ["pipe", "git log | sh"],
    ["and", "ls && rm -rf /"],
    ["or", "ls || id"],
    ["semicolon", "ls; id"],
    ["background", "ls &"],
    ["redirect out", "git log > /tmp/x"],
    ["redirect in", "cat < /etc/passwd"],
    ["subshell", "(ls)"],
    ["dollar-paren", "ls $(id)"],
    ["dollar var", "cat $HOME"],
    ["backtick", "ls `id`"],
    ["backtick in dq", 'ls "`id`"'],
    ["dollar in dq", 'ls "$HOME"'],
    ["backslash", "ls a\\ b"],
    ["newline", "ls\nid"],
    ["newline in sq", "ls 'a\nb'"],
    ["glob star", "cat *"],
    ["glob q", "cat a?"],
    ["brace", "cat {a,b}"],
    ["tilde", "cat ~/x"],
    ["tilde in dq", 'cat "~/x"x ~y'],
    ["bang", "ls !!"],
    ["comment", "ls # x"],
    ["unterminated", "ls 'abc"],
  ])("refuses %s", (_n, line) => {
    expect(() => parseCommand(line)).toThrow();
  });
});

describe("allowlist", () => {
  it("accepts the documented read-only commands and builds a hardened argv", () => {
    const s = scope();
    const git = checkCommand("git log --oneline -n 5", s);
    expect(git.slice(0, 3)).toEqual(["git", "-c", "core.fsmonitor=false"]);
    expect(git).toContain("--no-pager");
    expect(git).toContain("--no-ext-diff");
    for (const ok of [
      "git status", "git diff HEAD~1 --stat", "git log main..HEAD~2", "git show HEAD:a.txt", "git branch", "git branch -a", "git branch --list 'feat*'", "git branch --contains abc123",
      "gh pr view 12", "gh pr diff 12", "gh pr list --state open", "gh pr checks 12", "gh pr status",
      "ls", "ls -la src", "cat a.txt", "wc -l a.txt", "head -n 5 a.txt", "tail -5 a.txt",
      "rg --files", "rg --files src", "rg --files -g '*.ts'", "rg needle", "rg -n needle src", "rg -e needle -g '*.ts'", "rg needle a.txt",
    ]) {
      expect(() => checkCommand(ok, s), ok).not.toThrow();
    }
  });

  it.each([
    "rm a.txt", "mv a b", "cp a b", "curl http://x", "sh -c id", "bash", "python3 -c 1", "node -e 1", "env", "find . -delete", "sed -i s/a/b/ a.txt",
    "awk 1 a.txt", "tee x", "touch x", "chmod 777 a.txt", "npm install", "git",
    "/bin/ls", "./ls", "../../bin/cat a.txt",
  ])("refuses %s", (line) => {
    expect(() => checkCommand(line, scope())).toThrow();
  });

  it.each([
    "git commit -m x", "git push", "git checkout main", "git reset --hard", "git clean -fd", "git stash", "git config user.name x", "git remote add o u",
    "git fetch", "git pull", "git rebase main", "git merge x", "git tag v1", "git apply p", "git am p", "git grep x", "git ls-files",
    "git -c core.pager=sh log", "git -C /etc log", "git --git-dir=/etc log", "git --exec-path=/x log", "git --work-tree=/ status",
    "git diff --output=/tmp/x", "git log --output=/tmp/x", "git show --output /tmp/x", "git diff --ext-diff", "git diff --no-index /etc/passwd a.txt",
    "git log --exec=sh", "git diff -O/bin/sh", "git log --open-files-in-pager=sh",
    "git branch newbranch", "git branch -d main", "git branch -D main", "git branch -m old new", "git branch -c a b", "git branch --delete x",
    "git branch --set-upstream-to=origin/x", "git branch -u origin/x", "git branch -f x HEAD", "git branch --edit-description",
    "gh pr create", "gh pr merge 1", "gh pr close 1", "gh pr comment 1", "gh pr edit 1", "gh pr checkout 1", "gh pr view 1 --web", "gh pr view -w 1",
    "gh api /user", "gh auth token", "gh repo delete x", "gh issue list", "gh pr", "gh", "gh alias set x y", "gh extension install x", "gh pr diff 1 --edit",
    "ls -R --color=always",
    "tail -f a.txt", "tail --follow a.txt", "head", "cat", "wc",
    "rg --pre sh needle", "rg --pre=sh needle", "rg -z needle", "rg --search-zip needle", "rg -L needle", "rg --follow needle", "rg -f pats.txt", "rg --file=pats.txt",
    "rg --files /etc", "rg --files -- /etc", "rg --files ..", "rg --files src /etc", "rg --files -g '*.ts' /", "rg --type-list", "ls -RL .", "ls -R", "ls -L .", "ls -H .", "ls -laR", "ls -lL /",
    "rg --hostname-bin=sh x", "rg --type-add=x:y needle", "rg --ignore-file=/etc/x needle", "rg -uzn needle",
  ])("refuses %s", (line) => {
    expect(() => checkCommand(line, scope()), line).toThrow();
  });

  it("refuses paths outside the repos for every path-taking program", () => {
    const s = scope();
    const outside = tmpDir("oasis-d-out-");
    writeFiles(outside, { "s.txt": "secret" });
    symlinkSync(join(outside, "s.txt"), join(k.repos.app as string, "link"));
    for (const line of [
      "cat /etc/passwd", "cat ../x", "cat ../../etc/passwd", `cat ${join(outside, "s.txt")}`, "cat link", "cat a.txt link",
      "ls /", "ls ..", "ls ../..", "ls -la /etc", "wc -l /etc/passwd", "head -n 1 /etc/passwd", "tail -n 1 ../a", "rg x /etc", "rg x ..", "rg -e x /etc",
      "cat -- /etc/passwd", "ls -- /etc", `ls "/etc"`, `cat './../a'`,
    ]) {
      expect(() => checkCommand(line, s), line).toThrow(/outside the workspace repos|not found/);
    }
  });

  it("keeps a path that starts with a dash a path", () => {
    const s = scope();
    writeFiles(s.cwd, { "-weird.txt": "w" });
    expect(checkCommand("cat -- -weird.txt", s)).toEqual(["cat", "--", "-weird.txt"]);
  });
});

describe("Bash tool", () => {
  it("runs the checked argv with a minimal env and no secrets", async () => {
    scope();
    process.env.OASIS_TEST_SECRET = "s3cret";
    try {
      const calls: string[][] = [];
      let seenEnv: Record<string, string> = {};
      const run: ArgvRunner = async (argv, o) => {
        calls.push(argv);
        seenEnv = o.env;
        return { stdout: "ok\n", stderr: "", code: 0 };
      };
      const t = createBashTool({ run, path: "/usr/bin:/bin", home: "/home/x" });
      const r = await t.run({ command: "ls -la" }, k.ctx());
      expect(r.ok).toBe(true);
      expect(calls[0]).toEqual(["ls", "-la", "--", "."]);
      expect(Object.keys(seenEnv).sort()).toEqual(["GH_PROMPT_DISABLED", "GIT_PAGER", "GIT_TERMINAL_PROMPT", "HOME", "LANG", "NO_COLOR", "PATH"]);
      expect(JSON.stringify(seenEnv)).not.toContain("s3cret");
    } finally {
      delete process.env.OASIS_TEST_SECRET;
    }
  });

  it("returns a failed result for a refused command and never runs it", async () => {
    scope();
    const calls: string[][] = [];
    const t = tool(calls);
    for (const command of ["git log | sh", "rm -rf /", "cat /etc/passwd", "git push", ""]) {
      const r = await t.run({ command }, k.ctx());
      expect(r.ok, command).toBe(false);
    }
    expect((await t.run({}, k.ctx())).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("reports non-zero exits as failures with the output", async () => {
    scope();
    const t = createBashTool({ run: async () => ({ stdout: "", stderr: "fatal: bad", code: 128 }) });
    const r = await t.run({ command: "git status" }, k.ctx());
    expect(r.ok).toBe(false);
    expect(r.output).toContain("fatal: bad");
  });

  it("is readOnly so the loop collapses it", () => {
    expect(tool().effect).toBe("readOnly");
  });

  it("really runs read-only git and ls in a temp repo", async () => {
    scope();
    const dir = k.repos.app as string;
    const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
    execFileSync("git", ["add", "."], { cwd: dir, env });
    execFileSync("git", ["commit", "-m", "first commit"], { cwd: dir, env });
    const t = createBashTool();
    const log = await t.run({ command: "git log --oneline" }, k.ctx());
    expect(log.ok).toBe(true);
    expect(log.output).toContain("first commit");
    const ls = await t.run({ command: "ls" }, k.ctx());
    expect(ls.output).toContain("a.txt");
    const cat = await t.run({ command: "cat a.txt" }, k.ctx());
    expect(cat.output).toBe("hello\n");
  });
});

describe("chains (vendor lead only)", () => {
  it("splits at && and ; outside quotes", () => {
    expect(splitChain(`echo "a && b" && git status; ls`)).toEqual([`echo "a && b"`, "git status", "ls"]);
  });
  it("checks every part: git -C inside the repos, worktree list, echo", () => {
    const s = scope();
    expect(() => checkChain(`echo "== app ==" && git -C ${s.cwd} status && git -C ${s.cwd} worktree list && git -C ${s.cwd} branch -vv`, s)).not.toThrow();
    expect(checkCommand(`git -C ${s.cwd} worktree list --porcelain`, s).slice(0, 3)).toEqual(["git", "-C", expect.stringContaining("")]);
  });
  it.each([
    ["a bad part", "git status && rm -rf x"],
    ["a pipe in a part", "git log | sh && ls"],
    ["git -C outside the repos", "git -C / status"],
    ["worktree add", "git worktree add ../x"],
    ["an empty part", "git status && && ls"],
    ["|| (not a chain we allow)", "git status || id"],
  ])("refuses %s", (_n, line) => {
    expect(() => checkChain(line, scope())).toThrow();
  });
});
