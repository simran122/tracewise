import { APP_NAME } from "../shared/constants.js";
import { createServerContainer } from "./container.js";
import { errorMessage } from "./core/errors.js";

const container = createServerContainer({
  env: process.env,
  logSink: { write: (line) => process.stderr.write(line) },
});
const { config, http, logger, runs, database } = container;

const shutdown = async (signal: string): Promise<void> => {
  logger.info("Shutting down", { signal });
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
