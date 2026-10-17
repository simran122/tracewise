import { z } from "zod";
import { EFFORT_LEVELS, RUN_MODES } from "../constants.js";

export const BROWSER_CHOICES = ["chrome", "off"] as const;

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
  /** Model effort for every session (`--effort`); null leaves it to the CLI. */
  effort: z.enum(EFFORT_LEVELS).nullable().default(null),
  sandboxByDefault: z.boolean(),
  timeZone: z.string().min(1).max(64).refine(isTimeZone, "must be an IANA time zone, e.g. Asia/Kolkata"),
  /** Claude in Chrome for frontend work (your Chrome with its logins), or no browser. Older saved settings: on. */
  browser: z.enum(BROWSER_CHOICES).default("chrome"),
});

export type AppSettings = z.infer<typeof appSettingsSchema>;
