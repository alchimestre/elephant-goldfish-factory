import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FactoryDb } from "./db.ts";
import { HERMES_HOME_DIR } from "./harness/hermes.ts";
import { RETENTION_MS } from "./limits.ts";
import { log } from "./log.ts";

const WORKTREE_DIRS = ["worktree", "verify"];
const SESSION_DIRS = [HERMES_HOME_DIR, "home-empty"];

export function retentionCutoff(now: Date): string {
  return new Date(now.getTime() - RETENTION_MS).toISOString();
}

// Task lists, reports and event logs stay; database rows and tracker posts are never touched.
export function collectGarbage(home: string, db: FactoryDb, now = new Date()): string[] {
  const cleaned: string[] = [];
  for (const run of db.runsEndedBefore(retentionCutoff(now))) {
    const runDir = join(home, "runs", run.id);
    const present = [...WORKTREE_DIRS, ...SESSION_DIRS].map((name) => join(runDir, name)).filter((path) => existsSync(path));
    present.forEach((path) => rmSync(path, { recursive: true, force: true }));
    if (present.length > 0) cleaned.push(run.id);
  }
  cleaned.forEach((id) => log(`gc: removed the worktree and sessions of run ${id}`));
  return cleaned;
}
