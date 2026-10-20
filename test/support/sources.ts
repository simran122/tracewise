import type { FastifyInstance } from "fastify";
import { expect } from "vitest";

/**
 * Runs whose data sources point at closed ports pause at the pre-flight ("Can't reach: …"): wait for that question
 * and answer Continue without, as you would with the VPN off.
 */
export const continueWithoutSources = async (
  http: FastifyInstance,
  headers: Readonly<Record<string, string>>,
  runId: string,
): Promise<void> => {
  for (let attempt = 0; attempt < 1500; attempt++) {
    const { status } = (await http.inject({ method: "GET", url: `/api/runs/${runId}`, headers })).json<{
      status: string;
    }>();
    if (status === "awaitingSourceCheck") {
      const answered = await http.inject({
        method: "POST",
        url: `/api/runs/${runId}/sources`,
        headers,
        payload: { action: "continue" },
      });
      expect(answered.statusCode).toBe(204);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The run never asked about its data sources");
};
