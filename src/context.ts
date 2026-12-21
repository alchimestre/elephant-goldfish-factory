import type { FactoryConfig } from "./config.ts";
import type { FactoryDb } from "./db.ts";
import type { FactoryEnv } from "./env.ts";
import type { GitContext } from "./git.ts";
import type { Harness, HarnessSession, TurnResult } from "./harness/harness.ts";
import type { ModelPin, Models } from "./models.ts";
import type { Phase } from "./errors.ts";
import type { Request } from "./request.ts";
import type { RunState } from "./run-state.ts";
import { assertAfterTurn } from "./turn-guards.ts";
import type { RunReporter } from "./tracker/reporter.ts";

export interface Harnesses {
  elephant: Harness;
  implementer: Harness;
  planReviewer: Harness;
  codeReviewer: Harness;
}

export interface RunBase {
  id: string;
  dir: string;
  worktree: string;
  repoUrl: string;
  request: Request;
  env: FactoryEnv;
  db: FactoryDb;
  state: RunState;
  git: GitContext;
  models: Models;
  harnesses: Harnesses;
  reporter: RunReporter;
}

export interface RunContext extends RunBase {
  config: FactoryConfig;
}

export interface Spec {
  path: string;
  acceptanceIds: ReadonlySet<string>;
}

export interface TurnRecord {
  phase: Phase;
  role: string;
  pin: ModelPin;
  attempt?: number;
}

// Records the turn's spend, then gives the run up or parks it when the turn left a limit crossed.
export function recordTurn(context: RunContext, record: TurnRecord, turn: TurnResult): void {
  context.db.recordStep({
    runId: context.id,
    phase: record.phase,
    role: record.role,
    model: record.pin.model,
    effort: record.pin.effort,
    attempt: record.attempt,
    status: turn.status,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    costUsd: turn.costUsd,
    durationMs: turn.durationMs,
    detail: turn.detail,
  });
  assertAfterTurn(context, record.phase, record.role, turn);
}

export type Elephant = HarnessSession;
