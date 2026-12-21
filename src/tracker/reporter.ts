import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { StepRow } from "../db.ts";
import type { FactoryEnv } from "../env.ts";
import type { Phase } from "../errors.ts";
import { log } from "../log.ts";
import { TrackerApi, type TrackerEvent } from "./api.ts";
import { EVALUATE_REPORT_FILE } from "../evaluate-report.ts";
import { HEARTBEAT_INTERVAL_MS } from "./constants.ts";
import { endEvents, messageEvents, runStartedEvent, stepEvents } from "./events.ts";
import { endBody, evaluateReportBody, specBody, statusBody } from "./posts.ts";
import { runOutcome, type RunEnd, type Usage } from "./run-end.ts";

export class RunCanceledError extends Error {
  constructor() {
    super("the agent run was canceled in the tracker");
    this.name = "RunCanceledError";
  }
}

export interface RunReporter {
  readonly canceled: Promise<never>;
  start(): void;
  phase(phase: Phase): void;
  task(number: number, total: number): void;
  step(step: StepRow): void;
  spec(path: string, text: string): void;
  finish(end: RunEnd): Promise<void>;
}

export const noReporter: RunReporter = {
  canceled: new Promise<never>(() => {}),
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
}

const STATUS_LABELS: Record<RunEnd["kind"], string> = {
  merged: "merged",
  gave_up: "gave up",
  paused: "paused",
  crashed: "crashed",
  canceled: "canceled",
};

export class TrackerReporter implements RunReporter {
  readonly canceled: Promise<never>;
  #init: ReporterInit;
  #rejectCanceled!: (error: Error) => void;
  #queue: Promise<void> = Promise.resolve();
  #heartbeat: NodeJS.Timeout | undefined;
  #silent = false;
  #eventOffset = 0;
  #ordinal = 0;
  #statusCommentId: number | undefined;
  #phase = "baseline";
  #task: { number: number; total: number } | undefined;
  #attempts = 0;
  #costUsd = 0;
  #usage: Usage = { inputTokens: 0, outputTokens: 0 };
  #lastReport = "";

  constructor(init: ReporterInit) {
    this.#init = init;
    this.canceled = new Promise<never>((_resolve, reject) => {
      this.#rejectCanceled = reject;
    });
    this.canceled.catch(() => {});
  }

  start(): void {
    this.#enqueue(() => this.#send([runStartedEvent(this.#init.agentRun.id.toString(), this.#init.runId)]));
    this.#enqueue(() => this.#updateStatus());
    this.#heartbeat = setInterval(() => void this.#beat(), HEARTBEAT_INTERVAL_MS);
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
    if (step.role === "implementer") this.#attempts = step.attempt ?? 1;
    this.#enqueue(() => this.#send(stepEvents(this.#ordinal++, step)));
    this.#enqueue(() => this.#updateStatus());
  }

  spec(path: string, text: string): void {
    this.#enqueue(() => this.#comment(specBody(path, text)));
  }

  async finish(end: RunEnd): Promise<void> {
    clearInterval(this.#heartbeat);
    if (end.kind === "canceled") return this.#finishCanceled(end);
    this.#phase = STATUS_LABELS[end.kind];
    this.#enqueue(() => this.#postEvaluateReport());
    this.#enqueue(() => this.#comment(endBody(end, this.#endFacts())));
    this.#enqueue(() => this.#updateStatus());
    this.#enqueue(() => this.#send(endEvents(this.#nextId("end"), end)));
    await this.#queue;
    if (!this.#silent) await this.#postResult(end);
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
    return `${prefix}-${this.#ordinal++}`;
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
    }
  }

  #cancel(): void {
    if (this.#silent) return;
    this.#silent = true;
    clearInterval(this.#heartbeat);
    this.#rejectCanceled(new RunCanceledError());
  }

  async #send(events: TrackerEvent[]): Promise<void> {
    const { id, attempt } = this.#init.agentRun;
    const reply = await this.#init.api.postEvents(id, attempt, this.#eventOffset, events);
    this.#eventOffset = reply.nextOffset;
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
    if (this.#statusCommentId === undefined) this.#statusCommentId = await this.#comment(body);
    else await this.#init.api.editComment(this.#statusCommentId, body);
  }

  async #postEvaluateReport(): Promise<void> {
    const file = join(this.#init.runDir, EVALUATE_REPORT_FILE);
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8").trim();
    if (!text || text === this.#lastReport) return;
    await this.#comment(evaluateReportBody(text));
    this.#lastReport = text;
  }

  async #postResult(end: RunEnd): Promise<void> {
    try {
      await this.#init.api.postResult(this.#init.agentRun.id, this.#init.agentRun.attempt, runOutcome(end, this.#usage));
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

export async function openTrackerReporter(input: OpenReporterInput): Promise<TrackerReporter> {
  const { planUrl, planApiKey, planAgentApiKey } = input.env;
  if (!planUrl || !planApiKey || !planAgentApiKey) throw new Error("PLAN_URL, PLAN_API_KEY and PLAN_AGENT_API_KEY are needed to report to the tracker");
  const mention = await requesterMention(new TrackerApi(planUrl, planApiKey), input.agentRun.issueId, input.projectKey);
  return new TrackerReporter({
    api: new TrackerApi(planUrl, planAgentApiKey),
    agentRun: input.agentRun,
    runId: input.runId,
    runDir: input.runDir,
    branch: input.branch,
    requesterMention: mention,
  });
}
