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
});

export const deploymentSchema = z.strictObject({
  repoId: z.string().min(1),
  url: z.url(),
});

export const environmentSchema = z.strictObject({
  kind: environmentKindSchema,
  access: environmentAccessSchema,
  deployments: z.array(deploymentSchema).default([]),
});

export const projectSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase id"),
    name: z.string().min(1),
    jiraProjectKey: z
      .string()
      .regex(/^[A-Z][A-Z0-9]+$/)
      .optional(),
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
      env.deployments.forEach((deployment, depIndex) => {
        if (!repoIds.has(deployment.repoId)) {
          ctx.addIssue({
            code: "custom",
            message: `unknown repo "${deployment.repoId}"`,
            path: ["environments", envIndex, "deployments", depIndex, "repoId"],
          });
        }
      });
    });
  });

export type RepoRole = z.infer<typeof repoRoleSchema>;
export type RepoStack = z.infer<typeof repoStackSchema>;
export type EnvironmentAccess = z.infer<typeof environmentAccessSchema>;
export type RepoDto = z.infer<typeof repoSchema>;
export type DeploymentDto = z.infer<typeof deploymentSchema>;
export type EnvironmentDto = z.infer<typeof environmentSchema>;
export type ProjectDto = z.infer<typeof projectSchema>;
