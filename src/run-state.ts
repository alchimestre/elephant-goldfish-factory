import { z } from "zod";
import type { FactoryDb, StoredRun } from "./db.ts";
import type { AgentRunRef } from "./tracker/reporter.ts";

export const STEP_ORDER = ["baseline", "align", "plan", "implement", "evaluate", "merge"] as const;
export type Step = (typeof STEP_ORDER)[number];

const PROCESS_GROUP_PREFIX = "pgid:";
const FIRST_TASK_INDEX = 0;
const FIRST_ATTEMPT = 1;

const agentRunSchema = z.object({ id: z.number(), attempt: z.number(), issueId: z.number() });

export interface StateStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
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

export function deadRuns(runs: readonly StoredRun[], alive: (pid: number) => boolean = isProcessAlive): StoredRun[] {
  return runs.filter((run) => run.status === "running" && !alive(run.pid));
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
    if (agentRun) this.set("agent_run", JSON.stringify(agentRun));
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

  resumeTask(): ResumeTask {
    return { attempt: Number(this.get("attempt") ?? FIRST_ATTEMPT), feedback: this.get("feedback") ?? "" };
  }

  tasksDone(): number {
    return Number(this.get("tasks_done") ?? FIRST_TASK_INDEX);
  }

  completeTask(taskIndex: number): void {
    this.set("tasks_done", String(taskIndex + 1));
  }

  startAttempt(attempt: number): void {
    this.set("attempt", String(attempt));
  }

  recordFeedback(feedback: string): void {
    this.set("feedback", feedback);
  }

  trackedProcessGroups(): number[] {
    return this.#db.stateKeys(this.#runId, PROCESS_GROUP_PREFIX).map((key) => Number(key.slice(PROCESS_GROUP_PREFIX.length)));
  }

  forgetProcessGroup(pid: number): void {
    this.#db.deleteState(this.#runId, `${PROCESS_GROUP_PREFIX}${pid}`);
  }

  groupTracker() {
    return { started: (pid: number) => this.set(`${PROCESS_GROUP_PREFIX}${pid}`, "1"), ended: (pid: number) => this.forgetProcessGroup(pid) };
  }
}
