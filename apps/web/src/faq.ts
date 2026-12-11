/** Landing-page FAQ. Rendered on the page and as FAQPage structured data, so both always say the same thing. */
export interface FaqEntry {
  readonly question: string;
  readonly answer: string;
}

export const FAQ: readonly FaqEntry[] = [
  {
    question: "What is Easier?",
    answer:
      "Easier is an open-source cloud for internal tools on AWS. It deploys a web app built by you or your AI agent in one command, puts sign-in in front of it, and lets you share it by email, company domain or public link.",
  },
  {
    question: "Do I need to write login code?",
    answer:
      "No. Every app runs behind an identity-aware proxy that signs people in and checks access before a request reaches your app. Your code reads the signed-in user's email from the X-Easier-User-Email header.",
  },
  {
    question: "Which AI agents work with Easier?",
    answer:
      "Any agent that supports MCP, including Claude Code, Codex, Cursor, VS Code, Gemini CLI, OpenCode, Windsurf, Zed and Claude Desktop. Agents can deploy, read logs and roll back, but widening who can open an app always needs your approval.",
  },
  {
    question: "Can I run Easier in my own AWS account?",
    answer:
      "Yes. Start on the hosted cloud, or deploy the open-source CloudFormation stack into your own AWS account on the Team BYOC plan.",
  },
  {
    question: "Do the people I share apps with have to pay?",
    answer:
      "No. Viewers are always free. You pay per builder, so sharing a link with your whole team never costs extra.",
  },
];

/** schema.org FAQPage for the landing page's FAQ section. */
export function faqStructuredData(entries: readonly FaqEntry[] = FAQ): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: entries.map((e) => ({
      "@type": "Question",
      name: e.question,
      acceptedAnswer: { "@type": "Answer", text: e.answer },
    })),
  };
}
