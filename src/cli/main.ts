import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  ENVIRONMENT_KINDS,
  type EnvironmentKind,
  SPECIALIST_NAMES,
  type SpecialistName,
} from "../shared/constants.js";
import { createContainer } from "../server/container.js";
import { errorMessage } from "../server/core/errors.js";
import { RunRequestBuilder } from "../server/domain/run/run-request.js";
import { ConsoleTimeline } from "./console-timeline.js";

const USAGE = `Usage: npm run cli -- --project <project.json> [--env local|dev|staging|production] [--model opus]
                      [--specialist <name>] [--sandbox] "<problem description>"`;

const isEnvironment = (value: string): value is EnvironmentKind =>
  (ENVIRONMENT_KINDS as readonly string[]).includes(value);
const isSpecialist = (value: string): value is SpecialistName =>
  (SPECIALIST_NAMES as readonly string[]).includes(value);

const main = async (): Promise<number> => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string" },
      env: { type: "string", default: "local" },
      model: { type: "string" },
      specialist: { type: "string" },
      sandbox: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const problem = positionals.join(" ").trim();
  if (values.help || !values.project || !problem) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  if (!isEnvironment(values.env)) throw new Error(`--env must be one of ${ENVIRONMENT_KINDS.join(", ")}`);
  if (values.specialist !== undefined && !isSpecialist(values.specialist)) {
    throw new Error(`--specialist must be one of ${SPECIALIST_NAMES.join(", ")}`);
  }

  const container = createContainer({
    env: process.env,
    logSink: { write: (line) => process.stderr.write(line) },
  });
  const project = await container.projects.load(values.project);
  const builder = new RunRequestBuilder()
    .forProject(project)
    .inEnvironment(values.env)
    .withProblem(problem)
    .triggeredBy({ kind: "cli" })
    .usingModel(values.model ?? container.config.defaultModel)
    .withSandbox(values.sandbox);
  if (values.specialist !== undefined && isSpecialist(values.specialist))
    builder.pinSpecialist(values.specialist);

  container.events.subscribe(
    new ConsoleTimeline((line) => {
      console.log(line);
    }),
  );
  const controller = new AbortController();
  process.once("SIGINT", () => {
    console.log("\nStopping run…");
    controller.abort();
  });

  const run = container.orchestrator.create(builder.build());
  console.log(`Run ${run.id} · project ${project.name} · ${values.env}\n`);
  await container.orchestrator.execute(run, controller.signal);

  const outDir = join(container.config.homeDir, "runs", run.id);
  await mkdir(outDir, { recursive: true });
  const investigations = run.investigations.map((inv) => ({
    repoId: inv.repoId,
    specialist: inv.specialist,
    status: inv.status,
    findings: inv.findings,
    failure: inv.failure,
  }));
  await writeFile(join(outDir, "investigations.json"), JSON.stringify(investigations, null, 2));
  if (run.triagePlan) await writeFile(join(outDir, "triage.json"), JSON.stringify(run.triagePlan, null, 2));

  if (!run.rca) {
    console.log(`\nRun ended as ${run.status}: ${run.failure ?? "no RCA produced"}\nArtifacts: ${outDir}`);
    return 1;
  }
  const markdown = container.markdown.render(run.rca);
  await writeFile(join(outDir, "rca.json"), JSON.stringify(run.rca, null, 2));
  await writeFile(join(outDir, "rca.md"), markdown);
  console.log(`\n${markdown}\nArtifacts: ${outDir}`);
  return 0;
};

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`Error: ${errorMessage(error)}`);
    process.exitCode = 1;
  },
);
