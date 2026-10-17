import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InstalledSkillFolder } from "./skill-catalog.js";

/** The app-managed plugin approved skills are loaded from; the CLI names them `tracewise-skills:<skill>`. */
export const SKILL_PLUGIN = "tracewise-skills";

/**
 * Writes one session's plugin: only the skills its agent was given, copied from their pinned folders (the CLI's
 * `AgentDefinition.skills` doesn't limit a main-thread agent, so the folder itself is the assignment; spike #13).
 */
export const writeSkillPlugin = (root: string, skills: readonly InstalledSkillFolder[]): string => {
  const dir = join(root, SKILL_PLUGIN);
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: SKILL_PLUGIN, version: "1.0.0", description: "Skills you approved in Tracewise" }),
  );
  for (const skill of skills) cpSync(skill.dir, join(dir, "skills", skill.name), { recursive: true });
  return dir;
};
