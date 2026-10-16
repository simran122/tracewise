import { describe, expect, it } from "vitest";
import { repoSchema } from "../../../src/shared/schemas/project.js";
import { toSlug, uniqueSlug } from "../../../src/shared/slug.js";

describe("toSlug", () => {
  it.each([
    ["Sample Shop", "sample-shop"],
    ["  Café API v2!! ", "cafe-api-v2"],
    ["--Shop__Web--", "shop-web"],
    ["!!!", ""],
  ])("%s → %s", (name, slug) => {
    expect(toSlug(name)).toBe(slug);
  });

  it("always produces a valid id for a non-empty result, within 48 characters", () => {
    const slug = toSlug(`Very ${"long ".repeat(20)}name`);
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug.endsWith("-")).toBe(false);
    expect(repoSchema.shape.id.safeParse(slug).success).toBe(true);
  });
});

describe("uniqueSlug", () => {
  it("adds the first free number when the slug is taken", () => {
    expect(uniqueSlug("Billing Service", new Set())).toBe("billing-service");
    expect(uniqueSlug("Billing Service", new Set(["billing-service"]))).toBe("billing-service-2");
    expect(uniqueSlug("Billing Service", new Set(["billing-service", "billing-service-2"]))).toBe(
      "billing-service-3",
    );
    expect(uniqueSlug("!!!", new Set([""]))).toBe("");
  });
});
