import { describe, expect, test } from "bun:test";
import { listenForEscape } from "./modal.ts";

const key = (k: string) => Object.assign(new Event("keydown", { cancelable: true }), { key: k });

describe("listenForEscape", () => {
  test("closes on Escape only, and stops after removal", () => {
    const target = new EventTarget();
    let closed = 0;
    const remove = listenForEscape(target, () => closed++);
    target.dispatchEvent(key("Enter"));
    expect(closed).toBe(0);
    target.dispatchEvent(key("Escape"));
    expect(closed).toBe(1);
    remove();
    target.dispatchEvent(key("Escape"));
    expect(closed).toBe(1);
  });

  test("leaves Escape alone when something else already handled it", () => {
    const target = new EventTarget();
    let closed = 0;
    target.addEventListener("keydown", (e) => e.preventDefault());
    listenForEscape(target, () => closed++);
    target.dispatchEvent(key("Escape"));
    expect(closed).toBe(0);
  });
});
