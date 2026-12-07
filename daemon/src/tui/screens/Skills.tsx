// Skills: check, link or unlink the skills repo for Claude Code, Antigravity and Codex (`oasis skills`).

import { Box, Text } from "ink";
import { existsSync } from "node:fs";
import { runCli } from "../../cli/main.ts";
import { skillsRepo } from "../data.ts";
import { runCommand, runJob, useServices } from "../services.ts";
import { Dim, Legend, Title, useKeys } from "../ui.tsx";

export function Skills() {
  const svc = useServices();
  const repo = skillsRepo(svc.ctx);
  const there = existsSync(repo);
  useKeys((input) => {
    if (input === "c") void runCommand(svc, "Skills: check", ["skills", "--check"]);
    if (input === "i") void runCommand(svc, "Skills: install", ["skills", "install"]);
    if (input === "x")
      void runJob(svc, "Skills: uninstall", async (ctx) => {
        if (!(await ctx.io.confirm("Remove the skills links from every agent?", false))) return (ctx.io.say("nothing removed"), true);
        return runCli(["skills", "--uninstall"], ctx);
      });
  });
  return (
    <Box flexDirection="column">
      <Title>Skills</Title>
      <Text>
        <Dim>{"Repo   "}</Dim>
        {repo}
        {there ? null : <Text color="yellow">  not found</Text>}
      </Text>
      <Dim>Check reports drift and changes nothing. Install links the repo into the agents. Results show below.</Dim>
      <Box marginTop={1}>
        <Legend keys={[["c", "check"], ["i", "install"], ["x", "uninstall"]]} />
      </Box>
    </Box>
  );
}
