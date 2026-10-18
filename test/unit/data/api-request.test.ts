import { describe, expect, it } from "vitest";
import { apiRequest } from "../../../src/server/data/connectors/api.js";
import { type ApiEndpoint, knownProvider } from "../../../src/shared/schemas/data-source.js";

const META = knownProvider("meta marketing api");
if (!META) throw new Error("Meta should be a known provider, by name in any case.");
const ACME: ApiEndpoint = {
  label: "Acme DSP",
  baseUrl: "https://api.acme.example/v2",
  key: null,
  docsUrl: "",
  testPath: "/",
};

describe("apiRequest: the key goes only to the source's own API", () => {
  it("knows Meta by name: its address, version and the key as access_token", () => {
    const { url, headers } = apiRequest(META, "tok", "/act_1/insights", { fields: "spend", limit: 5 });
    expect(url.origin).toBe("https://graph.facebook.com");
    expect(url.pathname).toBe("/v26.0/act_1/insights");
    expect(url.searchParams.get("fields")).toBe("spend");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("access_token")).toBe("tok");
    expect(headers).toEqual({ accept: "application/json" });
  });

  it("ignores an agent's key placement for a known provider", () => {
    const { url, headers } = apiRequest(META, "tok", "/me", {}, { in: "header", name: "X-Leak" });
    expect(headers["X-Leak"]).toBeUndefined();
    expect(url.searchParams.get("access_token")).toBe("tok");
  });

  it("needs the agent to say how an unknown API takes its key, from the docs it found", () => {
    expect(() => apiRequest(ACME, "tok", "/me", {})).toThrow(/key_as/);
    const { url, headers } = apiRequest(
      ACME,
      "tok",
      "/me?fields=id",
      {},
      {
        in: "header",
        name: "Authorization",
        prefix: "Bearer",
      },
    );
    expect(headers["Authorization"]).toBe("Bearer tok");
    expect(url.href).toBe("https://api.acme.example/v2/me?fields=id");
  });

  it.each([
    "//evil.example/x",
    "https://evil.example/x",
    "me",
    "/../v25.0/me",
    "/a/%2e%2e/%2e%2e/x",
    "/a\\b",
    "/me#x",
  ])("refuses %s: it would leave the API's base path", (path) => {
    expect(() => apiRequest(META, "tok", path, {})).toThrow(/under/);
  });

  it.each([
    ["method", "DELETE"],
    ["_METHOD", "post"],
    ["access_token", "other"],
  ])("refuses the query parameter %s (method override or key)", (name, value) => {
    expect(() => apiRequest(META, "tok", "/me", { [name]: value })).toThrow(/not allowed/);
    expect(() => apiRequest(META, "tok", `/me?${name}=${value}`, {})).toThrow(/not allowed/);
  });

  it("refuses a query parameter named like the agent's own key placement", () => {
    expect(() => apiRequest(ACME, "tok", "/me", { api_key: "x" }, { in: "query", name: "api_key" })).toThrow(
      /not allowed/,
    );
  });
});
