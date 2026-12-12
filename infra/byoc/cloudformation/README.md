# Easier BYOC 1-Click CloudFormation Template

Compiled, auditable AWS CloudFormation template mirroring `infra/byoc/terraform` for 5-minute 1-click onboarding into a customer AWS account ([RFC-001](../../../docs/rfc/RFC-001-data-plane-and-byoc.md)).

## App domain, certificate and DNS

Apps are served at `<slug>.<AppDomain>` through the IAP's ALB (with `IapImageUri` set). Two ways to wire TLS and DNS:

- **Managed (`AppHostedZoneId`):** the Route 53 hosted zone holding `AppDomain`. The stack requests the certificate
  for `AppDomain` and `*.AppDomain`, validated by DNS in that zone (creation waits until the zone is the domain's
  delegated one), makes it the HTTPS listener's default, and creates the `*.AppDomain` alias (A) to the ALB. A
  `CertificateArn` stays on the listener as an additional certificate (e.g. the previous domain's while apps move).
  The stack's service role needs ACM and Route 53 permissions for this.
- **External (default, `AppHostedZoneId` empty):** pass an ACM certificate covering `*.AppDomain` as `CertificateArn`,
  and point a wildcard record `*.AppDomain` at the `IapAlbDnsName` output in your own DNS.

The hosted environment uses the managed way for `easierapps.online` ([App domain](../../../docs/operations/app-domain.md)).
