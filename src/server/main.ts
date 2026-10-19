import { APP_NAME } from "../shared/constants.js";
import { createServerContainer } from "./container.js";
import { errorMessage } from "./core/errors.js";

const container = createServerContainer({
  env: process.env,
  logSink: { write: (line) => process.stderr.write(line) },
});
const { config, http, logger, runs, database, skills, claude, leadSessions, jiraSession, crashSentinel } =
  container;

// Claude Code's sign-in (PLAN §10b): checked now and every 5 minutes (no model call, so no usage), and before
// every run.
const stopClaudeChecks = claude.start(5 * 60_000);

// Skill updates (PLAN §10c): checked shortly after start and then daily; runs keep the pinned version until you
// approve an update's diff on the Skills page.
const DAY_MS = 24 * 60 * 60_000;
const checkSkillUpdates = (): void => {
  skills.checkUpdates().catch((error: unknown) => {
    logger.warn("Skill update check failed", { error: errorMessage(error) });
  });
};
setTimeout(checkSkillUpdates, 60_000).unref();
// Warm the Find list so it shows at once: one listing per trusted source, read in the background.
setTimeout(() => {
  skills.search("").catch((error: unknown) => {
    logger.warn("Skill sources couldn't be read", { error: errorMessage(error) });
  });
}, 2000).unref();
setInterval(checkSkillUpdates, DAY_MS).unref();

const shutdown = async (signal: string): Promise<void> => {
  logger.info("Shutting down", { signal });
  // A clean exit: clear the marker so the next start doesn't report a crash.
  crashSentinel.disarm();
  stopClaudeChecks();
  leadSessions.closeAll();
  jiraSession.close();
  await runs.stopAll();
  await http.close();
  database.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

http.listen({ host: "127.0.0.1", port: config.port }).then(
  (address) => {
    process.stdout.write(`${APP_NAME} server listening on ${address} (local only)\n`);
    process.stdout.write(`Open the dashboard: http://localhost:${config.port}\n`);
  },
  (error: unknown) => {
    logger.error("Could not start the server", { error: errorMessage(error) });
    process.exit(1);
  },
);
