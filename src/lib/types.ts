/**
 * The response shapes this CLI reads.
 *
 * Hand-written on purpose, and narrow on purpose. The generated SDK
 * (`@zinn/sdk-ts`) types all 875 operations from the spec, but it is a PRIVATE
 * workspace package — it does not exist on the public registry, so it can be a
 * build-time convenience and never a runtime dependency of a published binary.
 * These interfaces name only the fields the CLI actually renders; anything the
 * engine adds arrives and is ignored, which is what lets an old CLI keep
 * working against a newer API.
 *
 * ⛔ Every optional-looking field below that is `| null` is null-MEANING in the
 * spec: "nothing to show", never zero and never an epoch. Render it as a dash.
 */

export interface Me {
  id?: string;
  email?: string;
  name?: string;
  org_id?: string;
  org_name?: string;
  locale?: string;
  currency?: string;
  permissions?: string[];
  /** Org memberships, for a PERSON. A `site_collaborator` role means "narrowed to shared sites". */
  memberships?: { org_id: string; role: string }[];
}

/** `GET /v1/me` as the engine actually shapes it for a user session (spec `Principal`). */
export interface PrincipalResponse {
  user?: { id?: string; email?: string; name?: string; locale?: string };
  memberships?: { org_id: string; role: string }[];
  capabilities?: Record<string, boolean>;
}

export type SiteCollaboratorRole = "viewer" | "editor" | "manager";

export interface SiteCollaborator {
  id: string;
  site_id: string;
  user_id: string | null;
  email: string;
  role: SiteCollaboratorRole;
  reason: string;
  granted_by: string;
  created_at: string;
  expires_at: string | null;
  active: boolean;
  status: "pending" | "active" | "expired" | "revoked";
}

export interface Invitation {
  id: string;
  org_id: string;
  org_name: string;
  email: string;
  role: string;
  status: string;
  expires_at: string;
  created_at: string;
  site_grants: { site_id: string; primary_domain: string; role: SiteCollaboratorRole }[];
}

export type SiteStatus = string;

export interface Site {
  id: string;
  org_id: string;
  name: string;
  primary_domain: string;
  product_line: string;
  stack_type: string;
  runtime: string;
  php_version: string;
  status: SiteStatus;
  region: string;
  deploy_target: string;
  cdn_vendor?: string;
  dns_vendor?: string;
  plan_name?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface Paged<T> {
  results?: T[];
  items?: T[];
  data?: T[];
  /** The engine's cursor envelope (`PageMeta` in the spec). */
  page?: { next_cursor?: string | null; has_more?: boolean };
}

export interface SitePhpVersion {
  version: string;
  available: string[];
  applied?: boolean;
}

export interface SiteHosting {
  deploy_target: string;
  package_type: string;
  package_type_label?: string;
  location: string;
  features: string[];
  allowances: Record<string, unknown>;
  ready: boolean;
}

export interface SiteQuota {
  disk_used_mb: number | null;
  disk_limit_mb: number | null;
  inodes_used: number | null;
  inodes_limit: number | null;
  db_used_mb: number | null;
  db_limit_mb: number | null;
  disk_allowance_gb: number | null;
  inodes_allowance: number | null;
  disk_allowance_authority?: "plan" | "per_site";
  inodes_allowance_authority?: "plan" | "per_site";
}

export interface SiteDatabase {
  available: boolean;
  reason?: string;
  reason_code?: string;
  size_mb: number | null;
  tables: number | null;
  phpmyadmin_sso_url: string | null;
  filemanager_sso_url: string | null;
}

export type DeployStatus = string;

export interface SiteDeploy {
  site_id: string;
  target: string | null;
  status: DeployStatus;
  last_deployed_at: string | null;
  live_url: string | null;
  repo: string | null;
  commit: string | null;
  message: string | null;
  can_deploy: boolean;
}

export interface SiteDeployment {
  id: string;
  site_id: string;
  target: string;
  status: DeployStatus;
  trigger: string;
  repo: string | null;
  branch: string | null;
  commit: string | null;
  commit_message: string | null;
  live_url: string | null;
  message: string | null;
  requested_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface SiteRepo {
  site_id: string;
  provider: string;
  owner: string;
  repo: string;
  full_name: string;
  branch: string;
  build_mode: string;
  build_command: string;
  output_dir: string;
  publish_branch: string;
  auto_deploy: boolean;
  webhook_url: string;
  webhook_registered: boolean;
  last_delivery_at: string | null;
  last_delivery_note: string;
  connected_account: string;
}

export interface SiteWordPress {
  installed: boolean;
  version: string;
  is_latest: boolean | null;
  is_multisite: boolean;
  update_available: boolean;
  update_version: string;
  site_url: string;
  unavailable_reason: string;
  capabilities: Record<string, boolean>;
}

export interface SiteWordPressCliResult {
  argv: string[];
  exit_code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface SiteWebLogs {
  access: string;
  error: string;
  truncated: boolean;
  unreadable: boolean;
  /** Per-stream readability (W43-54). Absent on an older API — treat as true. */
  access_available?: boolean;
  error_available?: boolean;
}

export interface SiteSshKey {
  handle: string;
  key: string;
  algorithm: string;
  comment: string;
}

export interface SiteSshAccess {
  permitted: boolean;
  can_create: boolean;
  keys: SiteSshKey[];
  ip_allowlist: string[];
  ip_restricted: boolean;
  ip_allowlist_editable: boolean;
}

export interface PhpVersionCatalogEntry {
  version: string;
  /** `active`, `hardened_legacy` (past upstream support, patched by CloudLinux) or `eol`. */
  status?: string;
  is_default?: boolean;
  product_lines?: string[];
}

export interface DomainSummary {
  id: string;
  fqdn?: string;
  name?: string;
  domain?: string;
  status?: string;
  /** `registered` through us, or `connected` (registered elsewhere, served by us). */
  ownership_mode?: string;
  expires_at?: string | null;
  auto_renew?: boolean;
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content?: string;
  value?: string;
  ttl?: number;
  priority?: number | null;
  proxied?: boolean;
}

export interface AssistantConversation {
  id: string;
  title?: string;
  created_at?: string;
}

export interface AssistantAnswer {
  id?: string;
  answer?: string;
  content?: string;
  message?: string;
  body?: string;
  citations?: { title?: string; url?: string }[];
}

export interface BackupEntry {
  id: string;
  status?: string;
  kind?: string;
  size_bytes?: number | null;
  created_at?: string;
  expires_at?: string | null;
}

/** `GET /v1/sites/{siteId}/repo/sync` — two-way sync settings, state and recent runs. */
export interface SiteRepoSync {
  site_id: string;
  enabled: boolean;
  available: boolean;
  unavailable_reason: string | null;
  subdir: string;
  state: "idle" | "synced" | "conflict" | "adopt" | "error" | string;
  branch: string;
  repository: string | null;
  conflict_commit: string | null;
  last_sync_at: string | null;
  last_sync_note: string | null;
  runs: {
    id: string;
    direction: string;
    state: string;
    changed: number;
    commit?: string | null;
    created_at: string;
  }[];
}
