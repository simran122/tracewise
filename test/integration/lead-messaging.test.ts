import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SPECIALIST_NAMES, type SpecialistName, TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import type { RunEventDto } from "../../src/shared/schemas/events.js";
import type { ProjectDto } from "../../src/shared/schemas/project.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { FakeClaudeLauncher, type FakeSession, init, result } from "../support/fake-claude.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { sampleFindings, sampleRca, sampleTriagePlan } from "../support/samples.js";

let AUTH: { readonly cookie: string } = { cookie: "" };
const FIXTURE = resolve(import.meta.dirname, "../fixtures/sample-shop");
const project: ProjectDto = {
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
  environments: [{ kind: "local", access: "readWrite", urls: [] }],
};

const specialistOf = (agent: string | null): SpecialistName =>
  SPECIALIST_NAMES.find((name) => name === agent) ?? "dbg-debugger";

interface Transcript {
  apiAnswer: string;
  webInbox: string[];
  extraAnswers: string[];
  leadPrompts: string[];
}
const transcript: Transcript = { apiAnswer: "", webInbox: [], extraAnswers: [], leadPrompts: [] };

/**
 * shop-api asks the Lead; the Lead forwards a note to shop-web; shop-web reads it from its inbox.
 * Neither agent ever sees the other's session.
 */
async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
  yield init(session);
  if (session.agent === TRIAGE_AGENT_NAME && session.resume === null) {
    yield result(session, sampleTriagePlan());
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME && session.prompt.includes("# Question from")) {
    transcript.leadPrompts.push(session.prompt);
    yield result(session, {
      answer: "Triage saw the web client send `quantity` (shop-web:src/api/quote.js:6).",
      forward: [
        {
          repoId: "shop-web",
          message: "shop-api multiplies by item.qty; confirm what toQuoteRequest sends.",
        },
      ],
      openQuestion: "When was `quantity` introduced?",
    });
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME) {
    yield result(session, sampleRca());
    return;
  }
  const repoId = session.spec.cwd.endsWith("shop-web") ? "shop-web" : "shop-api";
  if (repoId === "shop-api") {
    transcript.apiAnswer = await session.askLead("Does the frontend send qty or quantity?");
    for (let i = 0; i < 3; i++) transcript.extraAnswers.push(await session.askLead(`Follow-up ${i}?`));
  } else {
    for (let i = 0; i < 200 && transcript.webInbox.length === 0; i++) {
      transcript.webInbox = await session.checkMessages();
      if (transcript.webInbox.length === 0) await new Promise((r) => setTimeout(r, 10));
    }
  }
  yield result(session, sampleFindings(repoId, specialistOf(session.agent)));
}

let server: ServerContainer | null = null;

const start = async (): Promise<ServerContainer> => {
  transcript.apiAnswer = "";
  transcript.webInbox = [];
  transcript.extraAnswers = [];
  transcript.leadPrompts = [];
  const launcher = new FakeClaudeLauncher(behaviour);
  const container = createServerContainer({
    env: {
      DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-lead-")),
      DEBUG_AGENT_LOG_LEVEL: "error",
      DEBUG_AGENT_CROSS_CHECK: "0",
      DEBUG_AGENT_LEAD_QUESTIONS: "3",
      PATH: process.env["PATH"],
    },
    logSink: { write: () => undefined },
    launcher,
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
  });
  const post = async <T>(url: string, token: string, payload: Record<string, unknown>): Promise<T> =>
    (
      await container.http.inject({ method: "POST", url, headers: { "x-dbg-session": token }, payload })
    ).json<T>();
  launcher.attach(
    async (token, toolName, input) =>
      post("/internal/permission", token, { toolName, input, toolUseId: null }),
    {
      ask: async (token, question) =>
        (await post<{ answer: string }>("/internal/ask-lead", token, { question })).answer,
      messages: async (token) =>
        (await post<{ messages: string[] }>("/internal/lead-messages", token, {})).messages,
    },
  );
  AUTH = await setUpAccount(container.http);
  await container.http.inject({
    method: "PUT",
    url: "/api/projects/sample-shop",
    headers: AUTH,
    payload: project,
  });
  server = container;
  return container;
};

const startRun = async (
  container: ServerContainer,
  mode = "approve",
): Promise<{ id: string; statusCode: number }> => {
  const response = await container.http.inject({
    method: "POST",
    url: "/api/runs",
    headers: AUTH,
    payload: {
      projectId: "sample-shop",
      environment: "local",
      problem: "Cart crashes",
      mode,
      sandbox: false,
    },
  });
  return {
    id: response.statusCode === 201 ? response.json<{ id: string }>().id : "",
    statusCode: response.statusCode,
  };
};

afterEach(async () => {
  await server?.runs.stopAll();
  await server?.http.close();
  server = null;
});

describe("way A: agents talk only to their own run's Lead", () => {
  it("routes a question to the Lead, answers it, and forwards a note to the other agent's inbox", async () => {
    const container = await start();
    const { id } = await startRun(container);
    await container.runs.settled(id);

    expect(transcript.apiAnswer).toContain("quantity");
    expect(transcript.apiAnswer).toContain("also asked shop-web");
    expect(transcript.webInbox).toEqual([
      "shop-api multiplies by item.qty; confirm what toQuoteRequest sends.",
    ]);

    // The Lead got the question fenced as data, with the shared brief, and nothing else from shop-api's session.
    expect(transcript.leadPrompts[0]).toContain(
      "<question>\nDoes the frontend send qty or quantity?\n</question>",
    );
    expect(transcript.leadPrompts[0]).toContain("Shared run brief");

    const messages = container.facade
      .eventsSince(id, 0)
      .flatMap<Extract<RunEventDto, { type: "agentMessage" }>>((s) =>
        s.event.type === "agentMessage" ? [s.event] : [],
      );
    expect(
      messages.map((m) => `${m.from.role}:${m.from.repoId ?? "-"}->${m.to.role}:${m.to.repoId ?? "-"}`),
    ).toEqual(
      expect.arrayContaining([
        "specialist:shop-api->lead:-",
        "lead:-->specialist:shop-web",
        "lead:-->specialist:shop-api",
      ]),
    );
    expect(messages.every((m) => m.from.role === "lead" || m.to.role === "lead")).toBe(true);

    const detail = container.facade.getRun(id);
    expect(detail.status).toBe("succeeded");
    expect(detail.brief?.openQuestions).toContain("When was `quantity` introduced?");
  });

  it("limits how often one agent may ask", async () => {
    const container = await start();
    const { id } = await startRun(container);
    await container.runs.settled(id);
    expect(transcript.extraAnswers.slice(0, 2).every((a) => !a.startsWith("Question limit"))).toBe(true);
    expect(transcript.extraAnswers[2]).toMatch(/^Question limit reached/);
  });

  it("never lets a session reach another run's Lead or inbox", async () => {
    const container = await start();
    expect(await container.facade.askLead("forged", "hello?")).toBe("Unknown session.");
    expect(container.facade.leadMessages("forged")).toEqual([]);
  });
});

describe("runs are independent teams", () => {
  it("refuses a second run that could edit the same repos, but allows an investigation-only run", async () => {
    const container = await start();
    const first = await startRun(container, "approve");
    expect(first.statusCode).toBe(201);
    expect((await startRun(container, "autoEdits")).statusCode).toBe(400);
    const readOnly = await startRun(container, "investigate");
    expect(readOnly.statusCode).toBe(201);
    await container.runs.settled(first.id);
    await container.runs.settled(readOnly.id);
  });
});
