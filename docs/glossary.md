# Glossary

| Term | Definition |
| --- | --- |
| **Small Software** | Purpose-built applications, prototypes, dashboards, and workflows serving 1 to ~500 users (typically a single person or team). |
| **App** | A single deployable unit (static site, full-stack web app, or job/webhook service) with its own isolated origin, storage, auth ACL, and release history. |
| **Environment** | A target AWS deployment boundary (an AWS account + region + VPC/network + policy profile). Can be Hosted (managed by Easier) or BYOC (customer's AWS account). |
| **Connector** | An org-configured, scoped integration (e.g., read-only Postgres replica, Snowflake, Slack bot, internal REST API) that apps can bind to without handling raw master credentials. |
| **Identity-Aware Proxy (IAP)** | The platform-managed reverse proxy sitting in front of every App that enforces authentication and sharing permissions before traffic ever reaches app code. |
| **Control Plane** | Easier's central API, UI, auth broker, ACL store, build orchestrator, and metadata database. |
| **Data Plane** | The AWS infrastructure inside an Environment where builds run, apps execute, and app data/files are stored. |
