const MAX_LENGTH = 48;

/**
 * Name → id that satisfies the project/repo id rule (`^[a-z0-9][a-z0-9-]*$`):
 * "Sample Shop" → "sample-shop", "Café API v2" → "cafe-api-v2". Empty when the name has no letters or digits.
 */
export const toSlug = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, MAX_LENGTH)
    .replace(/-+$/, "");

/**
 * A slug of `name` not in `taken`: "billing-service", then "billing-service-2", "-3", …
 * Empty when the name has no letters or digits.
 */
export const uniqueSlug = (name: string, taken: ReadonlySet<string>): string => {
  const base = toSlug(name);
  if (!base || !taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, MAX_LENGTH - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
};
