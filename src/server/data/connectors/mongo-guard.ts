/**
 * First wall for MongoDB (the second: the driver only exposes read methods here; the third: a read-only user).
 * Write stages and server-side JavaScript are refused anywhere in a filter, projection, sort or pipeline.
 */
const FORBIDDEN: Readonly<Record<string, string>> = {
  $out: "$out writes to a collection",
  $merge: "$merge writes to a collection",
  $where: "$where runs JavaScript on the server",
  $function: "$function runs JavaScript on the server",
  $accumulator: "$accumulator runs JavaScript on the server",
};

export class UnsafeMongoError extends Error {
  override readonly name = "UnsafeMongoError";
}

export const checkMongo = (value: unknown, path = "query"): void => {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      checkMongo(item, `${path}[${index}]`);
    });
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, inner] of Object.entries(value)) {
    const reason = FORBIDDEN[key];
    if (reason) throw new UnsafeMongoError(`Not allowed at ${path}: ${reason}.`);
    checkMongo(inner, `${path}.${key}`);
  }
};
