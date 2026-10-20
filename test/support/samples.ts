import type { SpecialistName } from "../../src/shared/constants.js";
import type { RcaNarrative, RcaReport, RepoFindings, TriagePlan } from "../../src/shared/schemas/rca.js";
import { Project } from "../../src/server/domain/project/project.js";
import type { RepoFix } from "../../src/shared/schemas/fix.js";
import { RunRequestBuilder, type RunRequest } from "../../src/server/domain/run/run-request.js";

export const sampleProject = (): Project =>
  new Project({
    id: "sample-shop",
    name: "Sample Shop",
    repos: [
      {
        id: "shop-web",
        name: "Shop Web",
        role: "frontend",
        stack: "react",
        localPath: "/repos/shop-web",
        primary: true,
      },
      {
        id: "shop-api",
        name: "Shop API",
        role: "backend",
        stack: "node",
        localPath: "/repos/shop-api",
        primary: false,
      },
    ],
    environments: [{ kind: "local", access: "readWrite", urls: [] }],
  });

export const sampleRequest = (project: Project = sampleProject()): RunRequest =>
  new RunRequestBuilder()
    .forProject(project)
    .inEnvironment("local")
    .withProblem("Cart page crashes: Cannot read properties of null (reading 'toFixed')")
    .usingModel("opus")
    .build();

export const sampleTriagePlan = (overrides: Partial<TriagePlan> = {}): TriagePlan => ({
  summary: "Cart total crashes because quote.total is null.",
  symptomClass: "crash",
  assignments: [
    { repoId: "shop-web", specialist: "dbg-frontend-debugger", focus: "What the cart sends and renders" },
    { repoId: "shop-api", specialist: "dbg-api-debugger", focus: "How /api/orders/quote computes total" },
  ],
  hypotheses: ["Request payload does not match the API contract"],
  evidenceWindow: {},
  initialEvidence: [],
  likelyCause: {
    statement: "shop-web sends quantity but shop-api reads qty",
    location: "shop-web:src/api/quote.js:6",
    confidence: "medium",
  },
  ...overrides,
});

export const sampleFindings = (repoId: string, specialist: SpecialistName): RepoFindings => ({
  repoId,
  specialist,
  summary: `Findings for ${repoId}`,
  rootCauseCandidate: { location: `${repoId}:src/file.js:3`, mechanism: "Field name mismatch" },
  evidence: [
    { kind: "code", source: repoId, reference: `${repoId}:src/file.js:3`, excerpt: "quantity: line.count" },
  ],
  proposedFix: { description: "Send qty", verification: ["Quote returns a number"] },
  ruledOut: [],
  openQuestions: [],
  askOtherRepos: [],
  confidence: "high",
});

export const sampleRca = (overrides: Partial<RcaReport> = {}): RcaReport => ({
  title: "Cart total crashes: frontend sends quantity, API expects qty",
  summary:
    "The web client sends `quantity`; the API multiplies by `qty`, gets NaN, which serializes to null.",
  impact: { environment: "local", affected: "Every cart quote", severity: "sev2" },
  timeline: [{ event: "User opens cart; quote request sent with quantity" }],
  reproduction: { steps: ["Add an item to the cart", "Open the cart"] },
  evidence: [
    {
      kind: "code",
      source: "shop-web",
      reference: "shop-web:src/api/quote.js:6",
      excerpt: "quantity: line.count,",
    },
  ],
  rootCause: {
    kind: "found",
    location: "shop-web:src/api/quote.js:6",
    mechanism: "Violates the documented `qty` contract",
    summary: "The web client sends `quantity` where the API reads `qty`, so cart totals come back null.",
  },
  contributingFactors: ["API does not validate qty"],
  fix: {
    status: "proposed",
    changes: [
      {
        repoId: "shop-web",
        kind: "code",
        description: "Rename to qty",
        diff: "-      quantity: line.count,\n+      qty: line.count,",
      },
    ],
    verification: ["Quote total is a number"],
  },
  prevention: ["Validate request bodies in the API"],
  related: [],
  ruledOut: [{ hypothesis: "Pricing arithmetic bug", how: "calculateTotal is correct for valid input" }],
  evidenceGaps: [],
  confidence: "high",
  openQuestions: [],
  ...overrides,
});

/** What the Lead writes for the RCA; evidence, specialists' ruled-out and open questions are added in code. */
export const sampleRcaNarrative = (overrides: Partial<RcaNarrative> = {}): RcaNarrative => {
  const rca = sampleRca();
  return {
    title: rca.title,
    summary: rca.summary,
    impact: rca.impact,
    timeline: rca.timeline,
    reproduction: rca.reproduction,
    rootCause: {
      kind: "found",
      location: rca.rootCause.location,
      mechanism: rca.rootCause.mechanism,
      summary: rca.rootCause.summary ?? "The client and API disagree on `qty`.",
    },
    contributingFactors: rca.contributingFactors,
    fix: {
      status: "proposed",
      changes: [{ repoId: "shop-web", kind: "code", description: "Rename to qty" }],
      verification: ["Quote total is a number"],
    },
    prevention: rca.prevention,
    ruledOut: rca.ruledOut,
    evidenceGaps: [],
    confidence: rca.confidence,
    openQuestions: [],
    ...overrides,
  };
};

export const sampleRepoFix = (overrides: Partial<RepoFix> = {}): RepoFix => ({
  repoId: "shop-web",
  outcome: "applied",
  summary: "Send qty instead of quantity in the quote request.",
  checks: [{ kind: "test", command: "npm test", passed: true, summary: "12 passed" }],
  uiVerification: null,
  machineActions: [],
  rollback: ["git checkout -- src/api/quote.js"],
  risks: [],
  preExistingFailures: [],
  remaining: [],
  diff: "-      quantity: line.count,\n+      qty: line.count,\n",
  filesChanged: ["src/api/quote.js"],
  finishedAt: "2026-10-17T10:00:00.000Z",
  ...overrides,
});
