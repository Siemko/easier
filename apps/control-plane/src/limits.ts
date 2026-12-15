const KiB = 1024;
const MiB = 1024 * KiB;

/** Request and deploy size limits. Body limits count bytes actually read, not the declared Content-Length. */
export const LIMITS = {
  /** Default for JSON API bodies. */
  jsonBodyBytes: 1 * MiB,
  /** HTML form posts (auth pages). */
  formBodyBytes: 64 * KiB,
  /** GitHub webhook payloads (GitHub caps deliveries at 25MB). */
  webhookBodyBytes: 25 * MiB,
  /** JSON deploy request (files map, base64 inflates binaries by ~33%). */
  deployBodyBytes: 25 * MiB,
  /** A GitHub repository's zip archive at one commit (GitHub App deploys); extracted within `releaseBytes`. */
  githubArchiveBytes: 50 * MiB,
  /** Zip archive upload. */
  zipBytes: 10 * MiB,
  /** Total uncompressed size of a release, however it was uploaded (files map, zip or git clone). */
  releaseBytes: 50 * MiB,
  /** Number of files in a release. */
  releaseFiles: 5_000,
  /** Serialized size of a shared control document (secrets, config); must match the IAP's maxDocumentBytes. */
  controlDocumentBytes: 1 * MiB,
  /** Hard cap enforced by Bun.serve before any handler runs; must exceed every per-route limit. */
  serverRequestBytes: 26 * MiB,
} as const;

export function formatBytes(bytes: number): string {
  return bytes >= MiB ? `${Math.round(bytes / MiB)}MB` : `${Math.round(bytes / KiB)}KB`;
}
