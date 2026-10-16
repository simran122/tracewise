import { z } from "zod";

/**
 * Converts a zod schema into the JSON Schema dialect `claude --json-schema` accepts:
 * draft-07, without a `$schema` key (the 2020-12 meta-schema URI is rejected by the CLI's validator).
 */
export const toCliJsonSchema = (schema: z.ZodType): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(z.toJSONSchema(schema, { target: "draft-7" })).filter(([key]) => key !== "$schema"),
  );
