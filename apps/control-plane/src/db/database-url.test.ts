import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { databaseUrlFromEnv } from "./database-url.ts";

const RDS = "postgresql://easier_admin@easier-hosted-dev-cp-db.abc.eu-west-1.rds.amazonaws.com:5432/easier?sslmode=require";

describe("databaseUrlFromEnv", () => {
  test("no DATABASE_URL (or an empty one) means no database URL: SQLite", () => {
    expect(databaseUrlFromEnv({})).toBeUndefined();
    expect(databaseUrlFromEnv({ DATABASE_URL: "", PGPASSWORD: "x" })).toBeUndefined();
  });

  test("a URL without PGPASSWORD is used as it is (Aurora's, with its password inside; local ones)", () => {
    const aurora = "postgresql://easier_admin:secret@cluster.example:5432/easier?sslmode=require";
    expect(databaseUrlFromEnv({ DATABASE_URL: aurora })).toBe(aurora);
    expect(databaseUrlFromEnv({ DATABASE_URL: RDS })).toBe(RDS);
  });

  test("PGPASSWORD becomes the password of a URL that has none, percent-encoded", () => {
    const password = "p@ss:w/rd%x?#&= +ü'\"\\";
    const url = databaseUrlFromEnv({ DATABASE_URL: RDS, PGPASSWORD: password })!;
    const parsed = new URL(url);
    expect(decodeURIComponent(parsed.password)).toBe(password);
    expect(parsed.username).toBe("easier_admin");
    expect(parsed.host).toBe("easier-hosted-dev-cp-db.abc.eu-west-1.rds.amazonaws.com:5432");
    expect(parsed.pathname).toBe("/easier");
    expect(parsed.search).toBe("?sslmode=require");
    // The driver reads back exactly the password (no connection is made).
    const sql = new SQL(url);
    expect([sql.options.password, sql.options.username, sql.options.hostname, sql.options.database]).toEqual([
      password,
      "easier_admin",
      "easier-hosted-dev-cp-db.abc.eu-west-1.rds.amazonaws.com",
      "easier",
    ]);
  });

  test("the generated password (letters and digits) appears unchanged", () => {
    const url = databaseUrlFromEnv({ DATABASE_URL: RDS, PGPASSWORD: "Abc123xyz" })!;
    expect(url).toBe(
      "postgresql://easier_admin:Abc123xyz@easier-hosted-dev-cp-db.abc.eu-west-1.rds.amazonaws.com:5432/easier?sslmode=require",
    );
  });

  test("a password already in the URL wins over PGPASSWORD", () => {
    const url = "postgresql://easier_admin:inline@db.example/easier";
    expect(databaseUrlFromEnv({ DATABASE_URL: url, PGPASSWORD: "other" })).toBe(url);
  });

  test("a value that isn't a URL is left to the driver, with a warning that shows none of it", () => {
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    const value = "host=db.internal user=easier_admin password=s3cret";
    expect(databaseUrlFromEnv({ DATABASE_URL: value, PGPASSWORD: "x" }, warn)).toBe(value);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("DATABASE_URL");
    expect(warnings[0]).toContain("PGPASSWORD");
    for (const leak of ["s3cret", "db.internal", "easier_admin", value]) expect(warnings[0]).not.toContain(leak);
    // Without PGPASSWORD nothing needs parsing: no warning.
    expect(databaseUrlFromEnv({ DATABASE_URL: value }, warn)).toBe(value);
    expect(warnings).toHaveLength(1);
  });

  test("parsed URLs don't warn", () => {
    const warnings: string[] = [];
    databaseUrlFromEnv({ DATABASE_URL: RDS, PGPASSWORD: "x" }, (m) => warnings.push(m));
    databaseUrlFromEnv({ DATABASE_URL: RDS }, (m) => warnings.push(m));
    expect(warnings).toEqual([]);
  });
});

// On RDS the task definition's DATABASE_URL has no password: everything that opens the database must go through it.
test("the control plane and every scripts/ops tool read the database URL through databaseUrlFromEnv", async () => {
  const root = new URL("../../../../", import.meta.url);
  const files = ["apps/control-plane/src/index.ts"];
  for await (const f of new Bun.Glob("scripts/ops/*.ts").scan({ cwd: root.pathname })) files.push(f);
  let readers = 0;
  for (const file of files) {
    const text = await Bun.file(new URL(file, root)).text();
    expect({ file, raw: /env\[["']DATABASE_URL["']\]|env\.DATABASE_URL/.test(text) }).toEqual({ file, raw: false });
    if (text.includes("databaseUrlFromEnv()")) readers++;
  }
  expect(readers).toBeGreaterThanOrEqual(11);
});
