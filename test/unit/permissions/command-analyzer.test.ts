import { describe, expect, it } from "vitest";
import { CommandAnalyzer } from "../../../src/server/permissions/command-analyzer.js";

const analyze = (command: string) => new CommandAnalyzer().analyze(command);
const programs = (command: string): string[] => analyze(command).commands.map((c) => c.program);

describe("CommandAnalyzer", () => {
  it.each([
    ["ls -la src", ["ls"]],
    ["git log --oneline -n 5 && git status", ["git", "git"]],
    ["cat a.txt | grep foo | wc -l", ["cat", "grep", "wc"]],
    ["FOO=1 BAR=2 node script.js", ["node"]],
    ["/usr/bin/security find-generic-password", ["security"]],
    ["echo 'a; ssh host' ; ls", ["echo", "ls"]],
    ['echo "x | y" && pwd', ["echo", "pwd"]],
    ["npm test 2>&1 | tail -20", ["npm", "tail"]],
    ["a; b\nc", ["a", "b", "c"]],
  ])("finds the programs in %j", (command, expected) => {
    expect(programs(command)).toEqual(expected);
  });

  it.each([
    ["sudo -u root rm -rf /", ["sudo", "rm"]],
    ["env FOO=1 printenv", ["env", "printenv"]],
    ["env", ["env"]],
    ["nohup timeout 5 ssh host", ["nohup", "timeout", "ssh"]],
  ])("reports wrappers and every program they might run in %j", (command, expected) => {
    expect(programs(command)).toEqual(expect.arrayContaining(expected));
  });

  it("keeps the real program's arguments after a wrapper", () => {
    const rm = analyze("sudo -u root rm -rf /").commands.find((c) => c.program === "rm");
    expect(rm?.args).toEqual(["-rf", "/"]);
  });

  it.each([
    "echo $(cat ~/.ssh/id_rsa)",
    "echo `whoami`",
    'echo "$(printenv)"',
    "diff <(ls a) <(ls b)",
    "bash -c 'ssh host'",
    "sh -c ls",
    "eval ls",
    "source ./script.sh",
    "echo 'unterminated",
  ])("marks %j as dynamic execution", (command) => {
    expect(analyze(command).hasDynamicExecution).toBe(true);
  });

  it("does not treat quoted metacharacters in single quotes as dynamic", () => {
    expect(analyze("echo '$(not run)'").hasDynamicExecution).toBe(false);
  });

  it.each([
    ["echo hi > out.txt", true],
    ["echo hi >> out.txt", true],
    ["ls &> all.txt", true],
    ["ls | tee out.txt", true],
    ["npm test 2>&1", false],
    ["ls -la", false],
  ])("detects file writes in %j", (command, writes) => {
    expect(analyze(command).writesFiles).toBe(writes);
  });
});
