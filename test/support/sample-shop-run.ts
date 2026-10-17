import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SPECIALIST_NAMES, type SpecialistName, TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import type { ProjectDto } from "../../src/shared/schemas/project.js";
import { type FakeSession, type PromptDecision, init, result, toolResult, toolUse } from "./fake-claude.js";
import { sampleFindings, sampleRcaNarrative, sampleTriagePlan } from "./samples.js";

/** The sample-shop fixture as a dashboard project, and a scripted run over it (integration + E2E tests). */
const FIXTURE = resolve(import.meta.dirname, "../fixtures/sample-shop");

export const sampleShopProject: ProjectDto = {
  id: "sample-shop",
  name: "Sample Shop",
  repos: [
    {
      id: "shop-web",
      name: "Shop Web",
      role: "frontend",
      stack: "react",
      localPath: join(FIXTURE, "shop-web"),
      primary: true,
    },
    {
      id: "shop-api",
      name: "Shop API",
      role: "backend",
      stack: "node",
      localPath: join(FIXTURE, "shop-api"),
      primary: false,
    },
  ],
  environments: [
    {
      kind: "local",
      access: "readWrite",
      urls: [{ label: "Web app", url: "http://localhost:5173" }],
    },
  ],
};

const specialistOf = (agent: string | null): SpecialistName =>
  SPECIALIST_NAMES.find((name) => name === agent) ?? "dbg-debugger";

/** Every approval decision the fake CLI received, in order. */
export const decisions: PromptDecision[] = [];

/** Triage asks to run a reproduction (needs approval), then everything completes with valid structured output. */
export async function* sampleShopBehaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
  yield init(session);
  // Your chat comes first: a compact chat Lead is a new session, like triage, but its prompt is your message.
  if (session.agent === TRIAGE_AGENT_NAME && session.prompt.includes("Check everything")) {
    // An answer that would call tools on and on: the app stops it at the chat's tool limit.
    for (let n = 0; n < 200; n += 1) yield toolUse(`toolu_check_${String(n)}`, "Read", { file_path: "/x" });
    await session.untilKilled();
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME && session.prompt.includes("tool limit")) {
    // The app's wrap-up message after that stop: the Lead answers from what it found.
    const answer = "Here is what I found so far.";
    yield {
      type: "assistant",
      session_id: session.sessionId,
      message: { content: [{ type: "text", text: answer }] },
    };
    yield { ...result(session, undefined), result: answer };
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME && session.prompt.includes("Crash now")) {
    // The claude process dies mid-answer.
    session.crash();
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME && session.prompt.includes("Take your time")) {
    // A long answer you stop: the Lead keeps thinking until its process is killed.
    await session.untilKilled();
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME && session.prompt.includes("# Message from the user")) {
    const answer = "The cart total is null because the price API returns null.";
    // While agents run, the Lead answers in its schema (it may forward notes); afterwards in plain, streamed text.
    if (session.spec.args.includes("--json-schema")) {
      yield result(session, { answer, forward: [], openQuestion: null });
      return;
    }
    yield {
      type: "assistant",
      session_id: session.sessionId,
      message: { content: [{ type: "text", text: answer }] },
    };
    yield { ...result(session, undefined), result: answer };
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME && session.resume === null) {
    yield toolUse("toolu_repro", "Bash", { command: "node repro.js" });
    const decision = await session.ask("Bash", { command: "node repro.js" });
    decisions.push(decision);
    yield toolResult(
      "toolu_repro",
      decision.behavior === "allow" ? "NaN" : (decision.message ?? "denied"),
      decision.behavior === "deny",
    );
    yield result(session, sampleTriagePlan());
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME) {
    yield result(session, sampleRcaNarrative());
    return;
  }
  if (session.prompt.includes("# Fix — apply the RCA's change")) {
    // The RCA's change for shop-web: rename quantity → qty, through an Edit the permission chain decides.
    const repoId = session.spec.cwd.endsWith("shop-web") ? "shop-web" : "shop-api";
    const file = join(session.spec.cwd, "src/api/quote.js");
    const edit = { file_path: file, old_string: "quantity: line.count", new_string: "qty: line.count" };
    yield toolUse("toolu_edit", "Edit", edit);
    const decision = await session.ask("Edit", edit);
    decisions.push(decision);
    const allowed = decision.behavior === "allow";
    if (allowed) writeFileSync(file, readFileSync(file, "utf8").replace(edit.old_string, edit.new_string));
    yield toolResult("toolu_edit", allowed ? "Edited" : (decision.message ?? "denied"), !allowed);
    yield result(session, {
      repoId,
      outcome: allowed ? "applied" : "failed",
      summary: allowed ? "Send qty instead of quantity." : "The edit was denied.",
      checks: allowed ? [{ kind: "test", command: "npm test", passed: true, summary: "3 passed" }] : [],
      uiVerification: null,
      machineActions: [],
      rollback: ["git checkout -- src/api/quote.js"],
      risks: [],
    });
    return;
  }
  const repoId = session.spec.cwd.endsWith("shop-web") ? "shop-web" : "shop-api";
  yield result(session, sampleFindings(repoId, specialistOf(session.agent)));
}
