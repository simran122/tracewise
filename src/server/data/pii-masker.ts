const MASK = "[pii]";

/** Luhn check, so long digit runs that aren't card numbers (ids, timestamps) are left alone. */
const luhn = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};

/** Digit groups that look like phone numbers but are dates/times (2026-10-16 12, 16.10.2026) or IPv4 addresses. */
const NOT_A_PHONE =
  /^\d{4}[-./]\d{1,2}[-./]\d{1,2}(?:\D|$)|^\d{1,2}[-./]\d{1,2}[-./]\d{4}(?:\D|$)|^\d{1,3}(?:\.\d{1,3}){3}$/;

type Detector = (text: string) => string;

/** Built-in detectors (PLAN §10), most specific first. */
const DETECTORS: readonly Detector[] = [
  // JWTs
  (t) => t.replace(/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}\b/g, MASK),
  // Well-known API key shapes (Stripe, AWS, GitHub, Slack, generic sk-)
  (t) =>
    t.replace(
      /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bxox[abpr]-[A-Za-z0-9-]{10,}\b|\bsk-[A-Za-z0-9]{20,}\b/g,
      MASK,
    ),
  // Email addresses
  (t) => t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, MASK),
  // Card numbers (13–19 digits, optional spaces/dashes, Luhn-valid)
  (t) =>
    t.replace(/\b\d(?:[ -]?\d){12,18}\b/g, (match) => {
      const digits = match.replace(/[ -]/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? MASK : match;
    }),
  // Phone numbers: +country or separated digit groups (e.g. +91 98765 43210, (020) 2612-3456), 9–15 digits.
  // A bare digit run without "+" or separators is an id or a timestamp, not a phone number.
  (t) =>
    t.replace(
      /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,5}\)[\s.-]?)?\d{2,5}(?:[\s.-]\d{2,5}){1,4}|\+\d{9,15}\b/g,
      (match) => {
        const digits = match.replace(/\D/g, "").length;
        return digits >= 9 && digits <= 15 && /^\+|[\s.()-]/.test(match) && !NOT_A_PHONE.test(match)
          ? MASK
          : match;
      },
    ),
];

/**
 * Masks personal data in query results before an agent sees them: values under listed field names (or dotted
 * paths like `user.address`) are replaced whole; every other string goes through the detectors.
 */
export class PiiMasker {
  private readonly fields: ReadonlySet<string>;

  constructor(fields: readonly string[]) {
    this.fields = new Set(fields.map((f) => f.toLowerCase()));
  }

  mask(value: unknown, path = ""): unknown {
    if (typeof value === "string") return DETECTORS.reduce((text, detect) => detect(text), value);
    if (Array.isArray(value)) return value.map((item) => this.mask(item, path));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => {
        const keyPath = path ? `${path}.${key}` : key;
        const listed = this.fields.has(key.toLowerCase()) || this.fields.has(keyPath.toLowerCase());
        return [key, listed && inner !== null ? MASK : this.mask(inner, keyPath)];
      }),
    );
  }
}
