import { z } from "zod";
import type { FactoryEnv } from "../env.ts";
import { TrackerApi } from "./api.ts";
import { SPEC_REVIEW_COLUMN } from "./columns.ts";
import { FEED_PAGE_SIZE } from "./constants.ts";

const NO_FEED_ENTRY = 0;
const CANCELED_STATE_TYPE = "canceled";
const COMMENT_KIND = "comment";

const issueSchema = z.object({ identifier: z.string(), columnId: z.number(), createdByUserId: z.string() });
const columnsSchema = z.object({ columns: z.array(z.object({ id: z.number(), name: z.string(), stateType: z.string() })) });
const feedSchema = z.object({ items: z.array(z.object({ id: z.number(), kind: z.string(), body: z.string().nullable() })) });

export interface TrackerApis {
  reader: TrackerApi;
  agent: TrackerApi;
}

export function trackerApis(env: FactoryEnv): TrackerApis {
  const { planUrl, planApiKey, planAgentApiKey } = env;
  if (!planUrl || !planApiKey || !planAgentApiKey) throw new Error("PLAN_URL, PLAN_API_KEY and PLAN_AGENT_API_KEY are needed for the Align gate");
  return { reader: new TrackerApi(planUrl, planApiKey), agent: new TrackerApi(planUrl, planAgentApiKey) };
}

export function projectKeyOf(identifier: string): string {
  return identifier.slice(0, identifier.lastIndexOf("-"));
}

// Assigning the requester and clearing the delegate lets the requester answer with one delegation: the tracker queues a run only when the delegate changes.
export async function moveToSpecReview(apis: TrackerApis, issueId: number): Promise<void> {
  const issue = await readIssue(apis.reader, issueId);
  const columns = await readColumns(apis.reader, issue.identifier);
  const target = columns.find((column) => column.name === SPEC_REVIEW_COLUMN);
  if (!target) throw new Error(`the tracker project has no column named ${SPEC_REVIEW_COLUMN}`);
  await apis.agent.updateIssue(issueId, { columnId: target.id, assigneeUserId: issue.createdByUserId, delegateUserId: null });
}

export async function isCanceled(reader: TrackerApi, issueId: number): Promise<boolean> {
  const issue = await readIssue(reader, issueId);
  const columns = await readColumns(reader, issue.identifier);
  return columns.some((column) => column.id === issue.columnId && column.stateType === CANCELED_STATE_TYPE);
}

export async function latestFeedId(reader: TrackerApi, issueId: number): Promise<number> {
  const [newest] = await readFeed(reader, issueId);
  return newest?.id ?? NO_FEED_ENTRY;
}

// Oldest first, so the elephant reads the requester's comments in the order they were written.
export async function commentsSince(reader: TrackerApi, issueId: number, marker: number): Promise<string[]> {
  const entries = await readFeed(reader, issueId);
  const comments = entries.filter((entry) => entry.kind === COMMENT_KIND && entry.id > marker && entry.body);
  return comments.map((entry) => entry.body as string).reverse();
}

async function readIssue(reader: TrackerApi, issueId: number) {
  return issueSchema.parse(await reader.get(`/issues/${issueId}`));
}

async function readColumns(reader: TrackerApi, identifier: string) {
  return columnsSchema.parse(await reader.get(`/projects/${projectKeyOf(identifier)}`)).columns;
}

async function readFeed(reader: TrackerApi, issueId: number) {
  return feedSchema.parse(await reader.get(`/issues/${issueId}/feed?limit=${FEED_PAGE_SIZE}`)).items;
}
