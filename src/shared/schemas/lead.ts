import { z } from "zod";

/** How you stop one agent: `wrapUp` asks it to report what it found now, `stop` ends it at once. */
export const STOP_HOWS = ["wrapUp", "stop"] as const;
export type StopHow = (typeof STOP_HOWS)[number];
export const stopAgentRequestSchema = z.strictObject({ how: z.enum(STOP_HOWS) });

/** The Lead's reply to an agent's mid-run question (PLAN §8a-bis, way A). */
export const leadAnswerSchema = z.strictObject({
  answer: z
    .string()
    .min(1)
    .max(4000)
    .describe("Direct answer to the asking agent, citing evidence references"),
  forward: z
    .array(
      z.strictObject({
        repoId: z.string().min(1).describe("Another repository's investigation that should act on this"),
        message: z.string().min(1).max(1500),
      }),
    )
    .max(3)
    .describe("Notes for other agents of this run; delivered to their inbox"),
  openQuestion: z.string().max(400).nullable().describe("A question to add to the shared brief, if any"),
  /** Missing on answers from before it existed; the chat after the run reads these (run 97dbc07c lost them). */
  conclusion: z
    .string()
    .max(400)
    .nullable()
    .default(null)
    .describe("Answering the user: what this exchange established, in one line; null if nothing new"),
  /** Only on the user's request (never on an agent's question), for an agent of this run that is still working. */
  stop: z
    .array(
      z.strictObject({
        repoId: z.string().min(1).describe("The running agent's repository"),
        how: z
          .enum(STOP_HOWS)
          .describe(
            "wrapUp: it reports what it found now · stop: it ends at once (listed as an evidence gap)",
          ),
      }),
    )
    .max(4)
    .default([])
    .describe("Agents the user asked you to stop; empty unless the user asked"),
});

export type LeadAnswer = z.infer<typeof leadAnswerSchema>;
