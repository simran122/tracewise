import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../constants.js";

export const repoRoleSchema = z.enum(["frontend", "backend", "worker", "shared"]);
export const repoStackSchema = z.enum([
  "angular",
  "react",
  "vue",
  "node",
  "python",
  "go",
  "java",
  "php",
  "ruby",
  "dotnet",
  "static",
  "other",
]);
export const environmentKindSchema = z.enum(ENVIRONMENT_KINDS);
export const environmentAccessSchema = z.enum(["readWrite", "readOnly"]);

export const repoSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase id"),
  name: z.string().min(1),
  role: repoRoleSchema,
  stack: repoStackSchema,
  localPath: z.string().min(1),
  primary: z.boolean().default(false),
  /** Bitbucket repository slug (under the project's workspace), for pulling this repo's failed pipelines. */
  bitbucketRepo: z.string().optional(),
});

/** An address where the project's app runs in an environment, and what runs there ("Storefront", "Admin panel", "API"). */
export const appUrlSchema = z.strictObject({
  label: z.string().trim().min(1, "Say what runs here").max(60),
  url: z.url("Enter a full URL, e.g. http://localhost:3000"),
});

export const environmentSchema = z.strictObject({
  kind: environmentKindSchema,
  access: environmentAccessSchema,
  urls: z.array(appUrlSchema).default([]),
});

export const projectSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase id"),
    name: z.string().min(1),
    jiraProjectKey: z
      .string()
      .regex(/^[A-Z][A-Z0-9]+$/)
      .optional(),
    /** Bitbucket workspace slug (e.g. `silverpush`); repos' `bitbucketRepo` slugs live under it. */
    bitbucketWorkspace: z.string().optional(),
    repos: z.array(repoSchema).min(1),
    environments: z.array(environmentSchema).min(1),
  })
  .superRefine((project, ctx) => {
    const repoIds = new Set(project.repos.map((repo) => repo.id));
    if (repoIds.size !== project.repos.length) {
      ctx.addIssue({ code: "custom", message: "repo ids must be unique", path: ["repos"] });
    }
    const kinds = new Set(project.environments.map((env) => env.kind));
    if (kinds.size !== project.environments.length) {
      ctx.addIssue({ code: "custom", message: "one environment per kind", path: ["environments"] });
    }
    project.environments.forEach((env, envIndex) => {
      if (env.kind === "production" && env.access !== "readOnly") {
        ctx.addIssue({
          code: "custom",
          message: "production is always read-only",
          path: ["environments", envIndex, "access"],
        });
      }
      const seen = new Set<string>();
      env.urls.forEach((appUrl, urlIndex) => {
        const key = appUrl.label.toLowerCase();
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            message: "each URL needs its own label",
            path: ["environments", envIndex, "urls", urlIndex, "label"],
          });
        }
        seen.add(key);
      });
    });
  });

export type RepoRole = z.infer<typeof repoRoleSchema>;

export type RepoStack = z.infer<typeof repoStackSchema>;
export type EnvironmentAccess = z.infer<typeof environmentAccessSchema>;
export type RepoDto = z.infer<typeof repoSchema>;
export type AppUrlDto = z.infer<typeof appUrlSchema>;
export type EnvironmentDto = z.infer<typeof environmentSchema>;
export type ProjectDto = z.infer<typeof projectSchema>;
