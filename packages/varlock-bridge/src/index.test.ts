import { describe, expect, test } from "bun:test";
import { parseEnvSchema, scanTextForSecrets } from "./index.ts";

describe("@easier/varlock-bridge", () => {
  test("parses .env.schema defaults, decorators, and connectors", () => {
    const schema = parseEnvSchema(`
# @defaultSensitive=true
# @defaultRequired=true
# ---

# @type=string @sensitive=false @buildArg=true
# Public UI header
APP_TITLE="Sprint Tracker"

# @type=string @sensitive=true
GITHUB_WEBHOOK_SECRET=

# @connector=analytics-warehouse @sensitive=false
ANALYTICS_DB_URL=
`);

    expect(schema.defaultSensitive).toBe(true);
    expect(schema.entries).toHaveLength(3);
    expect(schema.entries[0]?.buildArg).toBe(true);
    expect(schema.entries[0]?.defaultValue).toBe("Sprint Tracker");
    expect(schema.entries[1]?.sensitive).toBe(true);
    expect(schema.entries[1]?.required).toBe(true);
    expect(schema.entries[2]?.connector).toBe("analytics-warehouse");
  });

  test("detects high-confidence hardcoded secrets", () => {
    const findings = scanTextForSecrets("const key = 'AKIAIOSFODNN7EXAMPLE';\n");
    expect(findings).toEqual([{ pattern: "AWS_ACCESS_KEY_ID", line: 1 }]);
  });
});
