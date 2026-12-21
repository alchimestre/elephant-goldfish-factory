import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { log } from "../log.ts";
import { MODELS_FILE } from "../paths.ts";
import { baseSessionEnv } from "../session-env.ts";
import { JSON_INDENT } from "../text.ts";
import { PI_VERSION_TIMEOUT_MS, STAMP_FILE } from "./limits.ts";

const stampSchema = z.strictObject({ models_sha256: z.string(), pi_version: z.string() });

export type BenchStamp = z.infer<typeof stampSchema>;

export function modelsHash(file: string = MODELS_FILE): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function piVersion(): string {
  const result = spawnSync("pi", ["--version"], { env: baseSessionEnv(homedir()), encoding: "utf8", timeout: PI_VERSION_TIMEOUT_MS });
  const version = `${result.stdout}${result.stderr}`.trim();
  if (result.status !== 0 || !version) throw new Error(`pi --version failed: ${version || result.error?.message}`);
  return version;
}

export function currentStamp(): BenchStamp {
  return { models_sha256: modelsHash(), pi_version: piVersion() };
}

export function readStamp(file: string = STAMP_FILE): BenchStamp | undefined {
  return existsSync(file) ? stampSchema.parse(JSON.parse(readFileSync(file, "utf8"))) : undefined;
}

export function writeStamp(stamp: BenchStamp, file: string = STAMP_FILE): void {
  writeFileSync(file, `${JSON.stringify(stamp, null, JSON_INDENT)}\n`);
}

export function staleReasons(recorded: BenchStamp | undefined, current: BenchStamp): string[] {
  if (!recorded) return ["the goldfish bench has not run"];
  const reasons: string[] = [];
  if (recorded.models_sha256 !== current.models_sha256) reasons.push("models.yaml changed since the bench ran");
  if (recorded.pi_version !== current.pi_version) reasons.push(`Pi changed from ${recorded.pi_version} to ${current.pi_version}`);
  return reasons;
}

export function benchStaleReasons(): string[] {
  return staleReasons(readStamp(), currentStamp());
}

export function warnIfBenchStale(): void {
  benchStaleReasons().forEach((reason) => log(`goldfish bench is stale: ${reason}; run \`factory bench pilot\` then \`factory bench run\``));
}
