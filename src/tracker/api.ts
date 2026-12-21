import { z } from "zod";
import { TRACKER_TIMEOUT_MS } from "../limits.ts";

const NO_CONTENT = 204;
const ERROR_BODY_CHARS = 300;

const claimedRunSchema = z.object({
  id: z.number(),
  attempts: z.number(),
  issueId: z.number().nullable(),
  issueIdentifier: z.string().nullable(),
});

const claimSchema = z.object({ run: claimedRunSchema.nullable() });
const heartbeatSchema = z.object({ canceled: z.boolean() });
const eventsSchema = z.object({ nextOffset: z.number(), canceled: z.boolean() });
const runStatusSchema = z.object({ status: z.string() });
const commentSchema = z.object({ id: z.number() });

export class TrackerHttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "TrackerHttpError";
    this.status = status;
  }
}

export type ClaimedRun = z.infer<typeof claimedRunSchema>;

export interface TrackerEvent {
  type: string;
  [field: string]: unknown;
}

export interface IssueUpdate {
  columnId?: number;
  assigneeUserId?: string | null;
  delegateUserId?: string | null;
}

export interface RunOutcome {
  status: "success" | "failed";
  output?: string;
  error?: string;
  usage: { inputTokens: number; outputTokens: number };
}

export class TrackerApi {
  #url: string;
  #apiKey: string;

  constructor(url: string, apiKey: string) {
    this.#url = url;
    this.#apiKey = apiKey;
  }

  async claim(): Promise<ClaimedRun | null> {
    return claimSchema.parse(await this.#call("POST", "/agent-runs/claim")).run;
  }

  async heartbeat(runId: number, attempt: number): Promise<boolean> {
    return heartbeatSchema.parse(await this.#call("POST", `/agent-runs/${runId}/heartbeat`, { attempt })).canceled;
  }

  async postEvents(runId: number, attempt: number, offset: number, events: TrackerEvent[]): Promise<{ nextOffset: number; canceled: boolean }> {
    return eventsSchema.parse(await this.#call("POST", `/agent-runs/${runId}/events`, { attempt, offset, events }));
  }

  async postResult(runId: number, attempt: number, outcome: RunOutcome): Promise<void> {
    await this.#call("POST", `/agent-runs/${runId}/result`, { attempt, ...outcome });
  }

  async runStatus(runId: number): Promise<string> {
    return runStatusSchema.parse(await this.get(`/agent-runs/${runId}`)).status;
  }

  get(path: string): Promise<unknown> {
    return this.#call("GET", path);
  }

  async createComment(issueId: number, body: string): Promise<number> {
    return commentSchema.parse(await this.#call("POST", `/issues/${issueId}/comments`, { body })).id;
  }

  async editComment(commentId: number, body: string): Promise<void> {
    await this.#call("PATCH", `/comments/${commentId}`, { body });
  }

  async updateIssue(issueId: number, fields: IssueUpdate): Promise<void> {
    await this.#call("PATCH", `/issues/${issueId}`, fields);
  }

  async #call(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${this.#url}/api${path}`, {
      method,
      headers: { "x-api-key": this.#apiKey, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(TRACKER_TIMEOUT_MS),
    });
    if (!response.ok) throw new TrackerHttpError(response.status, `tracker answered ${response.status} for ${method} ${path}: ${(await response.text()).slice(0, ERROR_BODY_CHARS)}`);
    return response.status === NO_CONTENT ? undefined : response.json();
  }
}
