import { z } from "zod";
import { RUN_MODES } from "../constants.js";

const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** App-wide settings edited on the Settings page. Secrets never live here. */
export const appSettingsSchema = z.strictObject({
  defaultModel: z.enum(["opus", "sonnet"]),
  defaultMode: z.enum(RUN_MODES),
  sandboxByDefault: z.boolean(),
  timeZone: z.string().min(1).max(64).refine(isTimeZone, "must be an IANA time zone, e.g. Asia/Kolkata"),
});

export type AppSettings = z.infer<typeof appSettingsSchema>;
