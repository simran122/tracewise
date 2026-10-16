import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

/** PLAN §4a: route chunks < 150 kB gzip. Fails the check when any built chunk is over budget. */
const BUDGET_KB = 150;
const assets = join(import.meta.dirname, "..", "dist", "web", "assets");

const chunks = readdirSync(assets)
  .filter((file) => file.endsWith(".js"))
  .map((file) => ({ file, kb: gzipSync(readFileSync(join(assets, file))).length / 1024 }))
  .sort((a, b) => b.kb - a.kb);

const over = chunks.filter((chunk) => chunk.kb > BUDGET_KB);
for (const chunk of chunks.slice(0, 5)) {
  process.stdout.write(`${chunk.kb.toFixed(1).padStart(7)} kB gz  ${chunk.file}\n`);
}
if (over.length > 0) {
  process.stderr.write(`Over the ${BUDGET_KB} kB gzip budget: ${over.map((c) => c.file).join(", ")}\n`);
  process.exit(1);
}
process.stdout.write(`All ${chunks.length} chunks within ${BUDGET_KB} kB gzip.\n`);
