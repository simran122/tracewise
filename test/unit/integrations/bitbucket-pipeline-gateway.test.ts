import { describe, expect, it } from "vitest";
import {
  BitbucketPipelineGateway,
  type BitbucketToken,
  type FetchLike,
} from "../../../src/server/integrations/bitbucket-pipeline-gateway.js";
import { ValidationError } from "../../../src/server/core/errors.js";

const token: BitbucketToken = { token: () => Promise.resolve("tok-123") };
const noToken: BitbucketToken = { token: () => Promise.resolve(null) };

/** A fake Bitbucket API: returns a canned Response for each URL pattern, and records what was requested. */
const fakeApi = (routes: Record<string, { status?: number; body: unknown }>): { fetchFn: FetchLike; calls: string[] } => {
  const calls: string[] = [];
  const fetchFn: FetchLike = (url, init) => {
    calls.push(url);
    expect(init?.headers?.["authorization"]).toBe("Bearer tok-123");
    const match = Object.keys(routes).find((pattern) => url.includes(pattern));
    const route = match ? routes[match] : { status: 404, body: {} };
    const status = route?.status ?? 200;
    const payload = typeof route?.body === "string" ? route.body : JSON.stringify(route?.body);
    return Promise.resolve(new Response(payload, { status }));
  };
  return { fetchFn, calls };
};

const pipelineValue = (buildNumber: number, resultName: string) => ({
  uuid: `{uuid-${String(buildNumber)}}`,
  build_number: buildNumber,
  state: { name: "COMPLETED", result: { name: resultName } },
  target: { ref_name: "main", commit: { hash: "abcdef1234567890", message: "fix: thing" } },
  created_on: "2026-10-19T00:00:00Z",
});

describe("BitbucketPipelineGateway", () => {
  it("lists only non-successful pipelines and builds their fields", async () => {
    const { fetchFn } = fakeApi({
      "/pipelines/?sort": {
        body: { values: [pipelineValue(5, "FAILED"), pipelineValue(4, "SUCCESSFUL"), pipelineValue(3, "STOPPED")] },
      },
    });
    const failed = await new BitbucketPipelineGateway(token, fetchFn).failedPipelines("acme", "web");

    expect(failed.map((p) => p.buildNumber)).toEqual([5, 3]);
    expect(failed[0]).toMatchObject({ repo: "web", result: "FAILED", branch: "main", commit: "abcdef12" });
    expect(failed[0]?.url).toBe("https://bitbucket.org/acme/web/pipelines/results/5");
  });

  it("returns a pipeline's failing step and a log tail", async () => {
    // Most-specific first: the log URL also contains the steps path, which also contains the pipeline path.
    const { fetchFn } = fakeApi({
      "/steps/%7Bs2%7D/log": { body: "line1\nline2\nBOOM failed" },
      "/pipelines/%7Buuid-5%7D/steps/": {
        body: {
          values: [
            { uuid: "{s1}", name: "build", state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } } },
            { uuid: "{s2}", name: "test", state: { name: "COMPLETED", result: { name: "FAILED" } } },
          ],
        },
      },
      "/pipelines/%7Buuid-5%7D": { body: pipelineValue(5, "FAILED") },
    });
    const pipeline = await new BitbucketPipelineGateway(token, fetchFn).pipeline("acme", "web", "{uuid-5}");

    expect(pipeline?.failedStep).toBe("test");
    expect(pipeline?.logsExcerpt).toContain("BOOM failed");
    expect(pipeline?.commitMessage).toBe("fix: thing");
  });

  it("treats a missing pipeline as null", async () => {
    const { fetchFn } = fakeApi({});
    const pipeline = await new BitbucketPipelineGateway(token, fetchFn).pipeline("acme", "web", "{gone}");
    expect(pipeline).toBeNull();
  });

  it("refuses without a token", async () => {
    const { fetchFn } = fakeApi({});
    await expect(new BitbucketPipelineGateway(noToken, fetchFn).failedPipelines("acme", "web")).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("surfaces a rejected token clearly", async () => {
    const { fetchFn } = fakeApi({ "/pipelines/?sort": { status: 401, body: {} } });
    await expect(new BitbucketPipelineGateway(token, fetchFn).failedPipelines("acme", "web")).rejects.toThrow(
      /rejected the token/,
    );
  });
});
