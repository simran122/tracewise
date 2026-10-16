import { describe, expect, it } from "vitest";
import { UnsafeSqlError, checkSelect } from "../../../src/server/data/connectors/sql-guard.js";

describe("checkSelect", () => {
  it.each([
    "SELECT * FROM orders WHERE id = 1",
    "select count(*) from orders;",
    "WITH recent AS (SELECT * FROM orders) SELECT * FROM recent",
    "SELECT 'insert into x; drop table y' AS note", // keywords inside a string are just text
    'SELECT "update" FROM t', // quoted identifier
    "SELECT 1 -- ; delete from t",
  ])("allows %s", (sql) => {
    expect(() => checkSelect(sql)).not.toThrow();
  });

  it.each([
    ["DELETE FROM orders", /Only SELECT/],
    ["SELECT 1; DELETE FROM orders", /one statement/],
    ["SELECT * INTO backup FROM orders", /INTO/],
    ["SELECT * FROM orders FOR UPDATE", /Row locks/],
    ["WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d", /write or DDL/],
    ["SELECT pg_terminate_backend(123)", /pg_terminate_backend\(\) is not allowed/],
    ["SELECT pg_read_file('/etc/passwd')", /pg_read_file/],
    ["SELECT * FROM dblink('host=x', 'select 1') AS t(a int)", /dblink/],
    ["SELECT set_config('statement_timeout', '0', false)", /set_config/],
    ["  ", /Empty/],
  ])("rejects %s", (sql, reason) => {
    expect(() => checkSelect(sql)).toThrow(UnsafeSqlError);
    expect(() => checkSelect(sql)).toThrow(reason);
  });
});
