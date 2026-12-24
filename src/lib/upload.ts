import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ZinnApi } from "./api.js";
import { ZinnectorError } from "./errors.js";
import { packTarGz, planPack, type PackPlan } from "./pack.js";

/**
 * Deploy a local folder with no git (owner idea 1, 2026-12-23): pack, upload straight to storage
 * with the engine's presigned grant, then build the upload (engine
 * `containers/source_upload.py`, `POST /v1/containers/{id}/uploads` + `builds {upload_id}`).
 * Shared by `zinnector apps deploy .` and `zinn deploy`.
 *
 * The folder's app link is `.zinn/app.json` (with a `.zinn/.gitignore` of `*`): local state,
 * never source, never packed.
 */

export interface AppLink {
  app_id: string;
  name: string;
  host: string;
}

export const LINK = join(".zinn", "app.json");

export async function readLink(dir: string): Promise<AppLink | null> {
  try {
    return JSON.parse(await readFile(join(dir, LINK), "utf8")) as AppLink;
  } catch {
    return null;
  }
}

export async function writeLink(dir: string, link: AppLink): Promise<void> {
  await mkdir(join(dir, ".zinn"), { recursive: true });
  await writeFile(join(dir, LINK), JSON.stringify(link, null, 2) + "\n");
  // Local link state, never source: keep it out of `git status` and out of commits.
  await writeFile(join(dir, ".zinn", ".gitignore"), "*\n");
}

export interface UploadGrant {
  upload_id: string;
  upload_url: string;
  method: string;
  headers: Record<string, string>;
  max_bytes: number;
}

/** The headers to send with the archive: the grant's own, minus the length fetch sets itself. */
export function uploadHeaders(grant: Pick<UploadGrant, "headers">): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(grant.headers ?? {})) {
    const key = k.toLowerCase();
    if (key !== "content-length" && key !== "host") out[k] = v;
  }
  return out;
}

export interface Uploaded<B> {
  build: B;
  plan: PackPlan;
  bytes: number;
}

/** Pack `dir`, upload it for `appId` and queue a build of it. */
export async function uploadAndBuild<B>(
  api: ZinnApi,
  appId: string,
  dir: string,
  dockerfile = "zinn:auto",
): Promise<Uploaded<B>> {
  const plan = await planPack(dir);
  if (!plan.files.length) {
    throw new ZinnectorError({
      message: `nothing to deploy in ${dir}`,
      remedy: "run it in your project folder, e.g. zinnector apps deploy .",
    });
  }
  const archive = packTarGz(dir, plan);
  const grant = await api.post<UploadGrant>(`/v1/containers/${appId}/uploads`, {
    size: archive.length,
  });
  const put = await fetch(grant.upload_url, {
    method: grant.method || "PUT",
    headers: uploadHeaders(grant),
    body: new Uint8Array(archive),
  });
  if (!put.ok) {
    throw new ZinnectorError({
      message: "the folder could not be uploaded",
      detail: `The store answered HTTP ${put.status}.`,
      remedy: "run the same command again",
    });
  }
  const build = await api.post<B>(`/v1/containers/${appId}/builds`, {
    upload_id: grant.upload_id,
    dockerfile,
    deploy: true,
  });
  return { build, plan, bytes: archive.length };
}

/** One line on what was packed and what was left out, for a person. */
export function packSummary(plan: PackPlan, bytes: number): string[] {
  const mb = (bytes / (1024 * 1024)).toFixed(1);
  const lines = [
    `packed ${plan.files.length} files (${mb} MB)${plan.viaGit ? ", as .gitignore says" : ""}`,
  ];
  if (plan.skipped.secrets.length) {
    lines.push(
      `left out ${plan.skipped.secrets.join(", ")} (secrets: set them as app environment variables)`,
    );
  }
  return lines;
}
