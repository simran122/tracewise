import { APP_NAME } from "../src/shared/constants.js";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { loadAppConfig } from "../src/server/core/config.js";
import { AccountStore } from "../src/server/persistence/account-store.js";
import { Database } from "../src/server/persistence/database.js";

/**
 * Forgot the password: removes the account, its Touch ID passkeys and every session.
 * Projects, runs and RCAs are kept. The next visit to the dashboard shows "Create your account".
 */
const config = loadAppConfig(process.env);
const prompt = createInterface({ input: process.stdin, output: process.stdout });
const answer = await prompt.question(
  `This removes your ${APP_NAME} sign-in (projects and runs stay). Type RESET to continue: `,
);
prompt.close();
if (answer.trim() !== "RESET") {
  process.stdout.write("Nothing changed.\n");
  process.exit(1);
}
const database = new Database(join(config.homeDir, "runs.db"));
new AccountStore(database).reset();
database.close();
process.stdout.write(`Account removed. Open http://localhost:${config.port} to create it again.\n`);
