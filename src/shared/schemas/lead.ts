import { z } from "zod";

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
});

export type LeadAnswer = z.infer<typeof leadAnswerSchema>;
