import { z } from "zod";
import { SPECIALIST_NAMES, TRIAGE_AGENT_NAME } from "../constants.js";

/**
 * Debugging skills from online sources (PLAN §10c): found in trusted GitHub repos, reviewed by you, pinned to a
 * commit, and given to the agents you choose. Nothing from the internet reaches a run without your review.
 */

/** A trusted source: a GitHub repository, e.g. "obra/superpowers". */
export const skillSourceSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, "Use owner/repo, e.g. obra/superpowers");

export const DEFAULT_SKILL_SOURCES = ["anthropics/skills", "obra/superpowers"] as const;

/** Where a SKILL.md you add from a file is recorded (it has no repo; it's never checked for updates). */
export const UPLOADED_SKILL_SOURCE = "upload";
export const MAX_UPLOADED_SKILL_BYTES = 256 * 1024;

/** A skill's name as its SKILL.md declares it (also its folder name in the app's plugin). */
export const skillNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a lowercase skill name");

/** Who gets a skill: every agent, or the ones listed. */
export const SKILL_AGENTS = [TRIAGE_AGENT_NAME, ...SPECIALIST_NAMES] as const;
export const skillAgentsSchema = z.union([z.literal("all"), z.array(z.enum(SKILL_AGENTS)).min(1)]);

export const skillCandidateSchema = z.strictObject({
  /** `owner/repo:path/to/skill-dir`. */
  id: z.string(),
  source: z.string(),
  /** The skill's folder in the repo. */
  path: z.string(),
  name: z.string(),
  description: z.string(),
  stars: z.number().int().nullable(),
  updatedAt: z.string().nullable(),
  installed: z.boolean(),
});

export const skillSearchResultSchema = z.strictObject({
  candidates: z.array(skillCandidateSchema),
  /** Sources that couldn't be read now, one line each. */
  problems: z.array(z.string()),
});

export const skillFileSchema = z.strictObject({
  path: z.string(),
  size: z.number().int(),
  /** Null for files that aren't text (shown by name and size only). */
  text: z.string().nullable(),
  /** A script (by extension, shebang or executable bit): agents may run it, through the permission chain. */
  script: z.boolean(),
});

/** Everything you see before installing: the exact commit, SKILL.md and every bundled file. */
export const skillReviewSchema = z.strictObject({
  candidate: skillCandidateSchema,
  commitSha: z.string(),
  files: z.array(skillFileSchema),
  hasScripts: z.boolean(),
});

export const installSkillRequestSchema = z.strictObject({
  id: z.string().min(1),
  /** The commit you reviewed: installing refuses anything else. */
  commitSha: z.string().regex(/^[0-9a-f]{40}$/),
  agents: skillAgentsSchema,
});

export const installedSkillSchema = z.strictObject({
  name: z.string(),
  source: z.string(),
  path: z.string(),
  description: z.string(),
  commitSha: z.string(),
  enabled: z.boolean(),
  agents: skillAgentsSchema,
  hasScripts: z.boolean(),
  installedAt: z.string(),
  /** A newer commit changed this skill: approve its diff to move to it. */
  update: z.strictObject({ commitSha: z.string(), checkedAt: z.string() }).nullable(),
});

/** Your own SKILL.md, added from a file: its front matter names and describes it. */
export const uploadSkillRequestSchema = z.strictObject({
  content: z
    .string()
    .min(1, "Choose a SKILL.md file")
    .max(MAX_UPLOADED_SKILL_BYTES, "SKILL.md must be 256 KB or smaller"),
  agents: skillAgentsSchema,
});

export const updateSkillRequestSchema = z.strictObject({
  enabled: z.boolean().optional(),
  agents: skillAgentsSchema.optional(),
});

/** "Check for updates": every installed skill (with `update` set where one waits) and sources it couldn't ask. */
export const skillUpdateCheckSchema = z.strictObject({
  skills: z.array(installedSkillSchema),
  problems: z.array(z.string()),
});

export const skillUpdateReviewSchema = z.strictObject({
  name: z.string(),
  fromSha: z.string(),
  toSha: z.string(),
  /** Unified diff of the skill's folder between the two commits. */
  diff: z.string(),
});

export const approveUpdateRequestSchema = z.strictObject({ toSha: z.string().regex(/^[0-9a-f]{40}$/) });

/** An agent hit a gap during a run and asked for a skill (`skill_suggest`). You decide on the Skills page. */
export const skillSuggestionSchema = z.strictObject({
  id: z.number().int(),
  runId: z.string(),
  query: z.string(),
  reason: z.string(),
  createdAt: z.string(),
});

export type SkillSearchResult = z.infer<typeof skillSearchResultSchema>;
export type SkillCandidate = z.infer<typeof skillCandidateSchema>;
export type SkillFile = z.infer<typeof skillFileSchema>;
export type SkillReview = z.infer<typeof skillReviewSchema>;
export type InstallSkillRequest = z.infer<typeof installSkillRequestSchema>;
export type InstalledSkill = z.infer<typeof installedSkillSchema>;
export type SkillAgents = z.infer<typeof skillAgentsSchema>;
export type UploadSkillRequest = z.infer<typeof uploadSkillRequestSchema>;
export type UpdateSkillRequest = z.infer<typeof updateSkillRequestSchema>;
export type SkillUpdateCheck = z.infer<typeof skillUpdateCheckSchema>;
export type SkillUpdateReview = z.infer<typeof skillUpdateReviewSchema>;
export type SkillSuggestion = z.infer<typeof skillSuggestionSchema>;
