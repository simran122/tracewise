import { z } from "zod";

/** A failed Bitbucket pipeline run (one row in the failed-pipelines list). */
export const pipelineSummarySchema = z.object({
  /** Bitbucket pipeline UUID, e.g. `{abc-123}`. */
  uuid: z.string(),
  /** The repository slug the pipeline ran in. */
  repo: z.string(),
  buildNumber: z.number().int().nonnegative(),
  /** COMPLETED result: FAILED, STOPPED, ERROR, … (only non-successful ones are listed). */
  result: z.string().default(""),
  branch: z.string().default(""),
  /** Short commit hash. */
  commit: z.string().default(""),
  /** When it ran (ISO). */
  createdOn: z.string().optional(),
  /** Link to the pipeline in Bitbucket. */
  url: z.string().optional(),
});
export type PipelineSummary = z.infer<typeof pipelineSummarySchema>;

/** One pipeline's detail, fetched when you debug it: the failing step and a tail of its log. */
export const pipelineSchema = pipelineSummarySchema.extend({
  commitMessage: z.string().default(""),
  failedStep: z.string().default(""),
  logsExcerpt: z.string().default(""),
});
export type Pipeline = z.infer<typeof pipelineSchema>;

/** The Bitbucket connection status shown in Settings — never the token. */
export const bitbucketStatusSchema = z.strictObject({ configured: z.boolean() });
export type BitbucketStatus = z.infer<typeof bitbucketStatusSchema>;

/** Saving the Bitbucket connection (Settings → Bitbucket). The access token lives only in the Keychain. */
export const saveBitbucketTokenSchema = z.strictObject({ token: z.string().min(1, "Paste a Bitbucket access token") });
export type SaveBitbucketToken = z.infer<typeof saveBitbucketTokenSchema>;
