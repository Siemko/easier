import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { defaultHostedStackConfig, planHostedStack } from "./alchemy.run.ts";

describe("@easier/infra-alchemy", () => {
  test("plans hosted stack with lite-proxy default", async () => {
    const plan = await Effect.runPromise(planHostedStack(defaultHostedStackConfig));
    expect(plan.egressPreset).toBe("lite-proxy");
    expect(plan.defaultRuntime).toBe("auto");
  });
});
