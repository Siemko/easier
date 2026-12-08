#!/usr/bin/env bun
import { scanTextForSecrets } from "@easier/varlock-bridge";

export const CLI_VERSION = "0.0.1";

export function formatHelp(): string {
  return [
    `easier v${CLI_VERSION} — Deploy and share Small Software on AWS like a Google Doc`,
    "",
    "Commands:",
    "  easier login                Authenticate via SSO / Magic Link",
    "  easier deploy               Scan with Varlock, build, and deploy current directory (Private by default)",
    "  easier share <principal>    Share app with email, group:<slug>, or --org",
    "  easier env set KEY=VAL      Zero-knowledge secret write to Environment AWS Secrets Manager",
    "  easier logs [--follow]      Stream redacted runtime & HTTP logs",
    "  easier rollback             Roll back to previous release",
    "  easier version              Print CLI version",
  ].join("\n");
}

export function runCli(args: readonly string[]): { readonly exitCode: number; readonly output: string } {
  const [cmd] = args;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    return { exitCode: 0, output: formatHelp() };
  }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    return { exitCode: 0, output: `easier v${CLI_VERSION}` };
  }
  if (cmd === "scan-sample") {
    const findings = scanTextForSecrets(args[1] ?? "");
    return {
      exitCode: findings.length > 0 ? 3 : 0,
      output: JSON.stringify({ findings }),
    };
  }
  return {
    exitCode: 1,
    output: `Command '${cmd}' is not implemented in v0.0.1 scaffold yet.\n\n${formatHelp()}`,
  };
}

if (import.meta.main) {
  const res = runCli(process.argv.slice(2));
  console.log(res.output);
  process.exit(res.exitCode);
}
