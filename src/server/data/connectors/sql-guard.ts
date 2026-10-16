/**
 * First wall for PostgreSQL queries (the second is `BEGIN READ ONLY`, the third a read-only DB user).
 * Only one SELECT / WITH statement; nothing that locks rows, creates tables, or calls functions that act on the
 * server even inside a read-only transaction.
 */

/** Functions with side effects that READ ONLY doesn't stop (sessions, server files, config, other databases). */
const FORBIDDEN_FUNCTIONS = [
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "pg_promote",
  "pg_switch_wal",
  "pg_create_restore_point",
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
  "pg_stat_file",
  "lo_import",
  "lo_export",
  "lo_get",
  "dblink",
  "dblink_exec",
  "set_config",
  "pg_advisory_lock",
  "pg_try_advisory_lock",
  "pg_advisory_xact_lock",
  "pg_sleep",
  "pg_notify",
  "txid_current",
  "nextval",
  "setval",
] as const;

const FORBIDDEN_CALL = new RegExp(`\\b(?:${FORBIDDEN_FUNCTIONS.join("|")})\\s*\\(`, "i");

export class UnsafeSqlError extends Error {
  override readonly name = "UnsafeSqlError";
}

/** Blanks out comments, quoted strings and quoted identifiers, so the checks see only real SQL keywords. */
export const stripLiterals = (sql: string): string =>
  sql
    .replace(/\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g, " '' ") // dollar-quoted bodies
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, " '' ")
    .replace(/"(?:[^"]|"")*"/g, ' "x" ');

/** Returns the statement without trailing semicolons, or throws with a plain-language reason. */
export const checkSelect = (sql: string): string => {
  const statement = sql.trim().replace(/;\s*$/, "").trim();
  const bare = stripLiterals(statement).trim();
  if (!bare) throw new UnsafeSqlError("Empty query.");
  if (bare.includes(";")) throw new UnsafeSqlError("Only one statement is allowed.");
  if (!/^(select|with)\b/i.test(bare))
    throw new UnsafeSqlError("Only SELECT (or WITH … SELECT) queries are allowed.");
  if (/\binto\b/i.test(bare)) throw new UnsafeSqlError("SELECT … INTO is not allowed.");
  if (/\bfor\s+(?:update|share|no\s+key\s+update|key\s+share)\b/i.test(bare)) {
    throw new UnsafeSqlError("Row locks (FOR UPDATE / FOR SHARE) are not allowed.");
  }
  if (
    /\b(?:insert|update|delete|merge|truncate|create|alter|drop|grant|revoke|copy|call|do|lock|vacuum|refresh)\b/i.test(
      bare,
    )
  ) {
    throw new UnsafeSqlError("Only reads are allowed: the query contains a write or DDL keyword.");
  }
  const call = FORBIDDEN_CALL.exec(bare);
  if (call) throw new UnsafeSqlError(`${call[0].replace(/\s*\($/, "")}() is not allowed.`);
  return statement;
};
