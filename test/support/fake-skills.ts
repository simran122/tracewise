import {
  type SkillSourceAdapter,
  SkillSourceLimitError,
  type SourceSkill,
} from "../../src/server/skills/github-skill-source.js";

/** A GitHub stand-in for E2E: two sources, enough skills to page, one bundling 40 files including a script. */
const SHA = "e2e0000000000000000000000000000000000000";
const NAMES = [
  "systematic-debugging",
  "root-cause-tracing",
  "flaky-test-hunting",
  "memory-leak-triage",
  "api-contract-checks",
  "log-correlation",
  "race-condition-review",
  "sql-query-tuning",
  "docker-health",
  "kubernetes-crashloops",
  "frontend-hydration",
  "timezone-bugs",
];

const skillsOf = (source: string): SourceSkill[] =>
  NAMES.filter((_, i) => (source === "obra/superpowers" ? i % 2 === 0 : i % 2 === 1)).map((name) => ({
    path: `skills/${name}`,
    name,
    description: `Use when debugging: ${name.replaceAll("-", " ")}, step by step from the evidence.`,
  }));

export const fakeSkillSource: SkillSourceAdapter = {
  listing: (source) =>
    Promise.resolve({ source, commitSha: SHA, stars: 1200, updatedAt: null, skills: skillsOf(source) }),
  files: (_source, _sha, dir) => {
    const name = dir.slice(dir.lastIndexOf("/") + 1);
    // One skill GitHub won't serve now, to show how a review that can't load looks.
    if (name === "timezone-bugs") {
      return Promise.reject(
        new SkillSourceLimitError(
          "GitHub's hourly limit for unauthenticated requests was reached. Try again later.",
        ),
      );
    }
    const manifest = {
      path: "SKILL.md",
      content: Buffer.from(
        `---\nname: ${name}\ndescription: Use when debugging.\n---\n# ${name}\n\n1. Reproduce.\n2. Find the origin.\n3. Fix it there.\n`,
      ),
      executable: false,
    };
    const extras = Array.from({ length: 39 }, (_, i) => ({
      path: i === 0 ? "scripts/find-polluter.sh" : `notes/step-${String(i)}.md`,
      content: Buffer.from(i === 0 ? "#!/bin/sh\nnpm test -- --bail\n" : `Step ${String(i)} notes.\n`),
      executable: i === 0,
    }));
    return Promise.resolve([
      manifest,
      { path: "LICENSE.txt", content: Buffer.from("Apache License 2.0\n".repeat(200)), executable: false },
      ...extras,
    ]);
  },
  folderId: () => Promise.resolve("folder"),
  diff: () => Promise.resolve(""),
};
