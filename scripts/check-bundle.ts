import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { z } from "zod";

/** PLAN §4a: route chunks < 150 kB gzip. Fails the check when any built chunk is over budget. */
const BUDGET_KB = 150;
const web = join(import.meta.dirname, "..", "dist", "web");

// This build's files only: previous builds' assets stay a week for pages opened before a rebuild.
const manifest = z
  .record(z.string(), z.object({ file: z.string() }))
  .parse(JSON.parse(readFileSync(join(web, ".vite", "manifest.json"), "utf8")));
const chunks = [...new Set(Object.values(manifest).map((entry) => entry.file))]
  .filter((file) => file.endsWith(".js"))
  .map((file) => ({ file, kb: gzipSync(readFileSync(join(web, file))).length / 1024 }))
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
