import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

export const INITIAL_MIGRATION_PATH = join(here, "../migrations/0001_init.sql");

export const CONTROL_PLANE_TABLES = [
  "users",
  "workspaces",
  "workspace_members",
  "workspace_groups",
  "workspace_group_members",
  "environments",
  "apps",
  "releases",
  "app_acl_grants",
  "connectors",
  "app_connector_bindings",
  "approval_requests",
  "audit_events",
] as const;
