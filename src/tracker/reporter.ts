import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { StepRow } from "../db.ts";
import type { FactoryEnv } from "../env.ts";
import type { ParkReason, Phase } from "../errors.ts";
import { log } from "../log.ts";
import { memoryStore, type StateStore } from "../run-state.ts";
import { TrackerApi, TrackerHttpError, type TrackerEvent } from "./api.ts";
import { EVALUATE_REPORT_FILE } from "../evaluate-report.ts";
import { HEARTBEAT_INTERVAL_MS } from "./constants.ts";
import { endEvents, messageEvents, runStartedEvent, stepEvents } from "./events.ts";
import { endBody, evaluateReportBody, specBody, statusBody } from "./posts.ts";
import { commentsSince } from "./review.ts";
import { runOutcome, type RunEnd, type Usage } from "./run-end.ts";

export class RunCanceledError extends Error {
  constructor() {
    super("the agent run was canceled in the tracker");
    this.name = "RunCanceledError";
  }
}

export interface RunReporter {
  readonly canceled: Promise<never>;
  assertNotCanceled(): void;
  start(): void;
  phase(phase: Phase): void;
  task(number: number, total: number): void;
  step(step: StepRow): void;
  spec(path: string, text: string, round: number): void;
  finish(end: RunEnd): Promise<void>;
}

export const noReporter: RunReporter = {
  canceled: new Promise<never>(() => {}),
  assertNotCanceled() {},
  start() {},
  phase() {},
  task() {},
  step() {},
  spec() {},
  finish: async () => {},
};

export interface AgentRunRef {
  id: number;
  attempt: number;
  issueId: number;
}

export interface ReporterInit {
  api: TrackerApi;
  agentRun: AgentRunRef;
  runId: string;
  runDir: string;
  branch: string;
  requesterMention: string;
  state?: StateStore;
}

const STATUS_LABELS: Record<Exclude<RunEnd["kind"], "parked">, string> = {
  merged: "merged",
  gave_up: "gave up",
  crashed: "crashed",
  canceled: "canceled",
};

const PARK_LABELS: Record<ParkReason, string> = {
  spec_review: "spec review",
  usage_window: "parked",
  repository_paused: "paused",
};

// Keyed by kind and by park, so a run that parks and later merges posts both.
function endPostKey(end: RunEnd): string {
  return end.kind === "parked" ? `${PARKED_KEY}_${end.ordinal}` : `${END_KEY}_${end.kind}`;
}

function statusLabel(end: RunEnd): string {
  return end.kind === "parked" ? PARK_LABELS[end.reason] : STATUS_LABELS[end.kind];
}

// The tracker answers these to a heartbeat when the attempt is no longer the leased one.
export const LEASE_LOST_STATUSES = [404, 409, 410];
const POSTED = "1";
const PENDING = "pending";
const STARTED_KEY = "tracker_started";
const SPEC_KEY = "tracker_spec_posted";
const PARKED_KEY = "tracker_parked_posted";
const AGENT_RUN_KEY = "tracker_agent_run";
const END_KEY = "tracker_end_posted";
const STATUS_COMMENT_KEY = "tracker_status_comment";
const EVENT_OFFSET_KEY = "tracker_event_offset";
const ORDINAL_KEY = "tracker_ordinal";
const REPORT_KEY = "tracker_last_report";
const ENDED_AGENT_RUN_KEY = "tracker_ended_agent_run";
const FIRST_FEED_ENTRY = 0;

export class TrackerReporter implements RunReporter {
  readonly canceled: Promise<never>;
  #init: ReporterInit;
  #state: StateStore;
  #rejectCanceled!: (error: Error) => void;
  #queue: Promise<void> = Promise.resolve();
  #heartbeat: NodeJS.Timeout | undefined;
  #silent = false;
  #agentRunEnded: boolean;
  #canceled = false;
  #eventOffset: number;
  #ordinal: number;
  #statusCommentId: number | undefined;
  #phase = "baseline";
  #task: { number: number; total: number } | undefined;
  #attempts = 0;
  #costUsd = 0;
  #usage: Usage = { inputTokens: 0, outputTokens: 0 };
  #lastReport: string;

  // What an earlier run process already posted is read back, so a resumed run continues the same transcript and comments.
  constructor(init: ReporterInit) {
    this.#init = init;
    this.#state = init.state ?? memoryStore();
    this.#startAgentRun();
    this.#agentRunEnded = this.#state.get(ENDED_AGENT_RUN_KEY) === String(init.agentRun.id);
    this.#eventOffset = Number(this.#state.get(EVENT_OFFSET_KEY) ?? 0);
    this.#ordinal = Number(this.#state.get(ORDINAL_KEY) ?? 0);
    const statusComment = this.#state.get(STATUS_COMMENT_KEY);
    this.#statusCommentId = statusComment === undefined ? undefined : Number(statusComment);
    this.#lastReport = this.#state.get(REPORT_KEY) ?? "";
    this.canceled = new Promise<never>((_resolve, reject) => {
      this.#rejectCanceled = reject;
    });
    this.canceled.catch(() => {});
  }

  assertNotCanceled(): void {
    if (this.#canceled) throw new RunCanceledError();
  }

  start(): void {
    this.#enqueue(() => this.#announceStart());
    this.#enqueue(() => this.#updateStatus());
    if (!this.#agentRunEnded) this.#heartbeat = setInterval(() => void this.#beat(), HEARTBEAT_INTERVAL_MS);
  }

  phase(phase: Phase): void {
    this.#phase = phase;
    this.#enqueue(() => this.#send(messageEvents(this.#nextId("phase"), `Phase: ${phase}`)));
    this.#enqueue(() => this.#postEvaluateReport());
    this.#enqueue(() => this.#updateStatus());
  }

  task(number: number, total: number): void {
    this.#task = { number, total };
    this.#attempts = 0;
    this.#enqueue(() => this.#updateStatus());
  }

  step(step: StepRow): void {
    this.#costUsd += step.costUsd ?? 0;
    this.#usage.inputTokens += step.inputTokens ?? 0;
    this.#usage.outputTokens += step.outputTokens ?? 0;
    if (step.role === "implementer" || step.role === "escalation") this.#attempts = step.attempt ?? 1;
    this.#enqueue(() => this.#send(stepEvents(this.#nextOrdinal(), step)));
    this.#enqueue(() => this.#updateStatus());
  }

  spec(path: string, text: string, round: number): void {
    const key = round === 0 ? SPEC_KEY : `${SPEC_KEY}_${round}`;
    this.#enqueue(() => this.#postOnce(key, specBody(path, text)));
  }

  async finish(end: RunEnd): Promise<void> {
    clearInterval(this.#heartbeat);
    if (end.kind === "canceled") return this.#finishCanceled(end);
    this.#phase = statusLabel(end);
    this.#enqueue(() => this.#postEvaluateReport());
    this.#enqueue(() => this.#postOnce(endPostKey(end), endBody(end, this.#endFacts())));
    this.#enqueue(() => this.#updateStatus());
    this.#enqueue(() => this.#send(endEvents(this.#nextId("end"), end)));
    await this.#queue;
    if (!this.#silent) await this.#postResult(end);
  }

  // A run resumed under a new agent run (after Spec review) starts that run's transcript afresh.
  #startAgentRun(): void {
    const id = String(this.#init.agentRun.id);
    const recorded = this.#state.get(AGENT_RUN_KEY);
    this.#state.set(AGENT_RUN_KEY, id);
    if (recorded === undefined || recorded === id) return;
    this.#state.set(EVENT_OFFSET_KEY, "0");
    this.#state.set(STARTED_KEY, "");
  }

  async #finishCanceled(end: RunEnd): Promise<void> {
    this.#silent = true;
    await this.#queue;
    try {
      await this.#comment(endBody(end, this.#endFacts()));
    } catch (error) {
      log(`tracker post failed: ${(error as Error).message}`);
    }
  }

  #endFacts() {
    return { branch: this.#init.branch, costUsd: this.#costUsd, requesterMention: this.#init.requesterMention, reportPosted: this.#lastReport !== "" };
  }

  #nextId(prefix: string): string {
    return `${prefix}-${this.#nextOrdinal()}`;
  }

  #nextOrdinal(): number {
    const ordinal = this.#ordinal++;
    this.#state.set(ORDINAL_KEY, String(this.#ordinal));
    return ordinal;
  }

  async #announceStart(): Promise<void> {
    if (this.#state.get(STARTED_KEY)) return;
    await this.#send([runStartedEvent(this.#init.agentRun.id.toString(), this.#init.runId)]);
    this.#state.set(STARTED_KEY, POSTED);
  }

  // The marker is pending while the post is in flight; a process that died then finds the comment, or its absence, on the issue.
  async #postOnce(key: string, body: string): Promise<void> {
    const recorded = this.#state.get(key);
    if (recorded === POSTED) return;
    if (recorded === PENDING && (await this.#alreadyPosted(body))) {
      this.#state.set(key, POSTED);
      return;
    }
    this.#state.set(key, PENDING);
    await this.#comment(body);
    this.#state.set(key, POSTED);
  }

  async #alreadyPosted(body: string): Promise<boolean> {
    const comments = await commentsSince(this.#init.api, this.#init.agentRun.issueId, FIRST_FEED_ENTRY);
    return comments.some((comment) => comment.trim() === body.trim());
  }

  #enqueue(task: () => Promise<unknown>): void {
    this.#queue = this.#queue.then(async () => {
      if (this.#silent) return;
      try {
        await task();
      } catch (error) {
        log(`tracker post failed: ${(error as Error).message}`);
      }
    });
  }

  async #beat(): Promise<void> {
    try {
      if (await this.#init.api.heartbeat(this.#init.agentRun.id, this.#init.agentRun.attempt)) this.#cancel();
    } catch (error) {
      log(`heartbeat failed: ${(error as Error).message}`);
      if (error instanceof TrackerHttpError && LEASE_LOST_STATUSES.includes(error.status)) this.#cancel();
    }
  }

  #cancel(): void {
    if (this.#silent) return;
    this.#silent = true;
    this.#canceled = true;
    clearInterval(this.#heartbeat);
    this.#rejectCanceled(new RunCanceledError());
  }

  // The tracker refuses events, heartbeats and results on an ended agent run, so a run resumed under one only comments.
  async #send(events: TrackerEvent[]): Promise<void> {
    if (this.#agentRunEnded) return;
    const { id, attempt } = this.#init.agentRun;
    const reply = await this.#init.api.postEvents(id, attempt, this.#eventOffset, events);
    this.#eventOffset = reply.nextOffset;
    this.#state.set(EVENT_OFFSET_KEY, String(this.#eventOffset));
    if (reply.canceled) this.#cancel();
  }

  #comment(body: string): Promise<number> {
    return this.#init.api.createComment(this.#init.agentRun.issueId, body);
  }

  async #updateStatus(): Promise<void> {
    const body = statusBody({
      runId: this.#init.runId,
      phase: this.#phase,
      task: this.#task,
      attempts: this.#attempts,
      costUsd: this.#costUsd,
      branch: this.#init.branch,
    });
    if (this.#statusCommentId === undefined) {
      this.#statusCommentId = await this.#comment(body);
      this.#state.set(STATUS_COMMENT_KEY, String(this.#statusCommentId));
    } else await this.#init.api.editComment(this.#statusCommentId, body);
  }

  async #postEvaluateReport(): Promise<void> {
    const file = join(this.#init.runDir, EVALUATE_REPORT_FILE);
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8").trim();
    if (!text || text === this.#lastReport) return;
    await this.#comment(evaluateReportBody(text));
    this.#lastReport = text;
    this.#state.set(REPORT_KEY, text);
  }

  async #postResult(end: RunEnd): Promise<void> {
    if (this.#agentRunEnded) return;
    try {
      await this.#init.api.postResult(this.#init.agentRun.id, this.#init.agentRun.attempt, runOutcome(end, this.#usage));
      this.#state.set(ENDED_AGENT_RUN_KEY, String(this.#init.agentRun.id));
    } catch (error) {
      log(`posting the agent run result failed: ${(error as Error).message}`);
    }
  }
}

const requesterSchema = z.object({ createdByUserId: z.string() });
const projectMembersSchema = z.object({ assignees: z.array(z.object({ userId: z.string(), username: z.string() })) });

export async function requesterMention(reader: TrackerApi, issueId: number, projectKey: string): Promise<string> {
  try {
    const issue = requesterSchema.parse(await reader.get(`/issues/${issueId}`));
    const project = projectMembersSchema.parse(await reader.get(`/projects/${projectKey}`));
    const requester = project.assignees.find((member) => member.userId === issue.createdByUserId);
    return requester ? `@${requester.username}` : "";
  } catch (error) {
    log(`could not find the requester to mention: ${(error as Error).message}`);
    return "";
  }
}

export interface OpenReporterInput {
  env: FactoryEnv;
  agentRun: AgentRunRef;
  runId: string;
  runDir: string;
  branch: string;
  projectKey: string;
}

// The tracker lookups happen here and can fail; the reporter is built by the returned function, because building it records state.
export async function prepareTrackerReporter(input: OpenReporterInput): Promise<(state: StateStore) => TrackerReporter> {
  const { planUrl, planApiKey, planAgentApiKey } = input.env;
  if (!planUrl || !planApiKey || !planAgentApiKey) throw new Error("PLAN_URL, PLAN_API_KEY and PLAN_AGENT_API_KEY are needed to report to the tracker");
  const mention = await requesterMention(new TrackerApi(planUrl, planApiKey), input.agentRun.issueId, input.projectKey);
  const api = new TrackerApi(planUrl, planAgentApiKey);
  const { agentRun, runId, runDir, branch } = input;
  return (state) => new TrackerReporter({ api, agentRun, runId, runDir, branch, requesterMention: mention, state });
}
