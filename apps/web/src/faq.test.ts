import { describe, expect, test } from "bun:test";
import { FAQ, faqStructuredData } from "./faq.ts";

describe("FAQ structured data", () => {
  test("mirrors the visible FAQ entries", () => {
    const data = faqStructuredData() as { "@type": string; mainEntity: { name: string; acceptedAnswer: { text: string } }[] };
    expect(data["@type"]).toBe("FAQPage");
    expect(data.mainEntity.map((q) => q.name)).toEqual(FAQ.map((e) => e.question));
    expect(data.mainEntity.map((q) => q.acceptedAnswer.text)).toEqual(FAQ.map((e) => e.answer));
  });
});
