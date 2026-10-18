import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { server } from "../../test/msw.js";
import { errorText, request } from "./http.js";

describe("request", () => {
  it("says the app can't be reached, not the browser's 'Failed to fetch', when the server is down", async () => {
    server.use(http.get("/api/ping", () => HttpResponse.error()));
    const failure = await request("/api/ping", z.object({})).catch((error: unknown) => error);
    expect(errorText(failure)).toBe("Can't reach Tracewise (it may be restarting). Try again in a moment.");
  });
});
