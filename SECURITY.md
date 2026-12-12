# Security policy

Easier runs other people's code and holds their secrets, so we take reports seriously and are grateful for them.

## Reporting a vulnerability

Please report vulnerabilities **privately** through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability** ([direct link](https://github.com/Siemko/easier/security/advisories/new)). Don't open a
public issue, pull request or discussion for a security problem.

Include what you can: the affected component (control plane, IAP, runtime shim, CLI `easier-sh`, MCP server
`easier-sh-mcp`, dashboard, CloudFormation templates), steps to reproduce or a proof of concept, and the impact you
see. We'll acknowledge the report within 3 business days, keep you posted while we fix it, and credit you in the
advisory unless you'd rather stay anonymous.

## Scope

In scope: this repository's code and templates, the published npm packages, and the hosted service at `easier.sh`
(`www.`, `api.`) and apps' hostnames (`*.easierapps.online`) as far as the platform's isolation, sign-in and sharing
are concerned.

When testing the hosted service, use only your own accounts and apps; don't access other people's data, degrade the
service (no load or denial-of-service tests) or use social engineering. Vulnerabilities in an app someone deployed on
Easier belong to that app's owner, unless the platform's isolation fails to contain them.

## Supported versions

Security fixes go into the latest release of the CLI and MCP server and into the hosted service. Self-hosted (BYOC)
deployments should run the latest templates and images.
