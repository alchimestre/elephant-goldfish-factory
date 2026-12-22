import { z } from "zod";
import type { FactoryDb, StoredRun } from "./db.ts";
import type { ParkReason } from "./errors.ts";
import { RunCaps } from "./caps.ts";
import { processStartTime } from "./process.ts";
import type { AgentRunRef } from "./tracker/reporter.ts";

export const STEP_ORDER = ["baseline", "align", "plan", "implement", "evaluate", "merge"] as const;
export type Step = (typeof STEP_ORDER)[number];

export const PARKED_UNTIL_KEY = "parked_until";
export const PARK_REASON_KEY = "park_reason";
const PARK_COUNT_KEY = "park_count";
const PROCESS_START_KEY = "process_start";
const MAIN_SHA_KEY = "main_sha";
const EVALUATE_BASE_KEY = "evaluate_base";
const EVALUATED_HEAD_KEY = "evaluated_head";
const EVALUATED_TREE_KEY = "evaluated_tree";
const RESERVE_RELEASED_KEY = "reserve_released";
const PROCESS_GROUP_PREFIX = "pgid:";
const FIRST_TASK_INDEX = 0;
const NO_TASK_INDEX = -1;
const FIRST_ATTEMPT = 1;
const TRUE = "1";

const agentRunSchema = z.object({ id: z.number(), attempt: z.number(), issueId: z.number() });

export interface StateStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export function parkReasonOf(db: FactoryDb, runId: string): ParkReason | undefined {
  return db.getState(runId, PARK_REASON_KEY) as ParkReason | undefined;
}

export function parkedRunsFor(db: FactoryDb, reason: ParkReason): StoredRun[] {
  return db.runsWithStatus("parked").filter((run) => parkReasonOf(db, run.id) === reason);
}

export function memoryStore(): StateStore {
  const values = new Map<string, string>();
  return { get: (key) => values.get(key), set: (key, value) => void values.set(key, value) };
}

export function stepToResume(completed: string | undefined): Step {
  const index = STEP_ORDER.indexOf(completed as Step);
  if (!completed || index < 0) return STEP_ORDER[0];
  return STEP_ORDER[Math.min(index + 1, STEP_ORDER.length - 1)]!;
}

export function isPending(from: Step, step: Step): boolean {
  return STEP_ORDER.indexOf(step) >= STEP_ORDER.indexOf(from);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A pid that a later process reused is not the run process: the start time recorded with the run must match.
// A start time that is missing, recorded empty or unreadable now is unknown, and unknown never proves the run dead.
export function runProcessAlive(db: FactoryDb, run: StoredRun): boolean {
  if (!isProcessAlive(run.pid)) return false;
  const recorded = db.getState(run.id, PROCESS_START_KEY);
  if (!recorded) return true;
  const current = processStartTime(run.pid);
  return current === undefined || current === recorded;
}

// `ps` can fail once under load; an empty record would make the run look reused-pid dead forever.
function startTimeOf(pid: number): string {
  return processStartTime(pid) ?? processStartTime(pid) ?? "";
}

export function deadRuns(db: FactoryDb, runs: readonly StoredRun[]): StoredRun[] {
  return runs.filter((run) => run.status === "running" && !runProcessAlive(db, run));
}

export interface TrackedGroup {
  pid: number;
  startedAt: string;
}

export interface ResumeTask {
  attempt: number;
  feedback: string;
}

export class RunState implements StateStore {
  #db: FactoryDb;
  #runId: string;

  constructor(db: FactoryDb, runId: string) {
    this.#db = db;
    this.#runId = runId;
  }

  get(key: string): string | undefined {
    return this.#db.getState(this.#runId, key);
  }

  set(key: string, value: string): void {
    this.#db.setState(this.#runId, key, value);
  }

  completedStep(): Step | undefined {
    return this.get("completed_step") as Step | undefined;
  }

  completeStep(step: Step): void {
    this.set("completed_step", step);
  }

  requestArgument(): string {
    const argument = this.get("request_argument");
    if (!argument) throw new Error(`run ${this.#runId} has no recorded request`);
    return argument;
  }

  agentRun(): AgentRunRef | undefined {
    const recorded = this.get("agent_run");
    return recorded ? agentRunSchema.parse(JSON.parse(recorded)) : undefined;
  }

  recordStart(requestArgument: string, agentRun: AgentRunRef | undefined): void {
    this.set("request_argument", requestArgument);
    if (agentRun) this.recordAgentRun(agentRun);
  }

  recordAgentRun(agentRun: AgentRunRef): void {
    this.set("agent_run", JSON.stringify(agentRun));
  }

  mainSha(): string | undefined {
    return this.get(MAIN_SHA_KEY) || undefined;
  }

  recordMainSha(sha: string): void {
    this.set(MAIN_SHA_KEY, sha);
  }

  // What Evaluate passed: Merge refuses any other commit or tree.
  evaluated(): { head: string; tree: string } | undefined {
    const head = this.get(EVALUATED_HEAD_KEY);
    const tree = this.get(EVALUATED_TREE_KEY);
    return head && tree ? { head, tree } : undefined;
  }

  // The main Evaluate last synced the branch with.
  evaluateBase(): string | undefined {
    return this.get(EVALUATE_BASE_KEY) || undefined;
  }

  recordEvaluateBase(sha: string): void {
    this.set(EVALUATE_BASE_KEY, sha);
  }

  recordEvaluated(head: string, tree: string): void {
    this.set(EVALUATED_HEAD_KEY, head);
    this.set(EVALUATED_TREE_KEY, tree);
  }

  parkCount(): number {
    return Number(this.get(PARK_COUNT_KEY) ?? 0);
  }

  recordPark(ordinal: number): void {
    this.set(PARK_COUNT_KEY, String(ordinal));
  }

  specApproved(): boolean {
    return this.get("spec_approved") === TRUE;
  }

  approveSpec(): void {
    this.set("spec_approved", TRUE);
    this.set("spec_review_marker", "");
  }

  // A re-aligned spec is a new spec: the requester approves it again.
  withdrawSpecApproval(): void {
    this.set("spec_approved", "");
  }

  specRounds(): number {
    return new RunCaps(this).used("spec_review_rounds");
  }

  specRevision(): string | undefined {
    return this.get("spec_revision") || undefined;
  }

  // The run goes back to Align: that step is no longer completed.
  requestRevision(feedback: string): void {
    new RunCaps(this).record("spec_review_rounds");
    this.set("spec_revision", feedback);
    this.set("spec_review_marker", "");
    this.completeStep("baseline");
  }

  finishRevision(): void {
    this.set("spec_revision", "");
  }

  parkedSha(): string | undefined {
    return this.get("spec_parked_sha") || undefined;
  }

  recordParkedSha(sha: string): void {
    this.set("spec_parked_sha", sha);
  }

  // The newest tracker feed entry when the run parked; later comments are the requester's answer.
  specReviewMarker(): number | undefined {
    const marker = this.get("spec_review_marker");
    return marker ? Number(marker) : undefined;
  }

  recordSpecReviewMarker(feedId: number): void {
    this.set("spec_review_marker", String(feedId));
  }

  elephantTurnOpen(): boolean {
    return this.get("elephant_turn_open") === "1";
  }

  setElephantTurnOpen(open: boolean): void {
    this.set("elephant_turn_open", open ? "1" : "0");
  }

  // A task is started once; a resume finds its recorded base commit and attempt.
  taskBase(taskIndex: number): string | undefined {
    return this.get("task_index") === String(taskIndex) ? this.get("task_base") : undefined;
  }

  startTask(taskIndex: number, base: string): void {
    this.set("task_index", String(taskIndex));
    this.set("task_base", base);
    this.set("attempt", String(FIRST_ATTEMPT));
    this.set("feedback", "");
  }

  // The commit a passed task ended at; a resume skips the task only when the branch is still there.
  recordTaskDone(taskIndex: number, head: string): void {
    this.set("task_done_index", String(taskIndex));
    this.set("task_done_head", head);
  }

  taskDoneHead(taskIndex: number): string | undefined {
    return this.get("task_done_index") === String(taskIndex) ? this.get("task_done_head") : undefined;
  }

  resumeTask(): ResumeTask {
    return { attempt: Number(this.get("attempt") ?? FIRST_ATTEMPT), feedback: this.get("feedback") ?? "" };
  }

  tasksDone(): number {
    return Number(this.get("tasks_done") ?? FIRST_TASK_INDEX);
  }

  completeTask(taskIndex: number): void {
    this.set("tasks_done", String(taskIndex + 1));
  }

  // A re-plan or re-align starts the task list over; no task index matches, so no task counts as started.
  resetTasks(): void {
    this.set("tasks_done", String(FIRST_TASK_INDEX));
    this.set("task_index", String(NO_TASK_INDEX));
  }

  setReserveReleased(released: boolean): void {
    this.set(RESERVE_RELEASED_KEY, released ? "1" : "0");
  }

  reserveReleased(): boolean {
    return this.get(RESERVE_RELEASED_KEY) === "1";
  }

  startAttempt(attempt: number): void {
    this.set("attempt", String(attempt));
  }

  recordFeedback(feedback: string): void {
    this.set("feedback", feedback);
  }

  recordProcessStart(): void {
    this.set(PROCESS_START_KEY, startTimeOf(process.pid));
  }

  trackedProcessGroups(): TrackedGroup[] {
    return this.#db.stateKeys(this.#runId, PROCESS_GROUP_PREFIX).map((key) => ({
      pid: Number(key.slice(PROCESS_GROUP_PREFIX.length)),
      startedAt: this.get(key) ?? "",
    }));
  }

  forgetProcessGroup(pid: number): void {
    this.#db.deleteState(this.#runId, `${PROCESS_GROUP_PREFIX}${pid}`);
  }

  groupTracker() {
    return { started: (pid: number) => this.set(`${PROCESS_GROUP_PREFIX}${pid}`, startTimeOf(pid)), ended: (pid: number) => this.forgetProcessGroup(pid) };
  }
}
