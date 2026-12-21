import { existsSync, readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { z } from "zod";
import { TRACKER_TIMEOUT_MS } from "./limits.ts";
import { safeKey } from "./text.ts";

const issueSchema = z.object({ identifier: z.string().optional(), title: z.string(), description: z.string().nullish() });

export interface Request {
  key: string;
  title: string;
  body: string;
}

export interface TrackerAccess {
  url: string | undefined;
  apiKey: string | undefined;
}

const ISSUE_KEY = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;
const ISSUE_ID = /^\d+$/;

export async function loadRequest(argument: string, tracker: TrackerAccess): Promise<Request> {
  if (existsSync(argument)) return requestFromFile(argument);
  return requestFromTracker(argument, tracker);
}

function requestFromFile(file: string): Request {
  const text = readFileSync(file, "utf8").trim();
  if (!text) throw new Error(`request file ${file} is empty`);
  const [titleLine = "", ...bodyLines] = text.split("\n");
  const title = titleLine.replace(/^#+\s*/, "").trim();
  const key = safeKey(basename(file, extname(file)));
  return { key, title, body: bodyLines.join("\n").trim() };
}

function issueEndpoint(reference: string): string {
  const keyMatch = ISSUE_KEY.exec(reference);
  if (keyMatch) return `/api/projects/${keyMatch[1]}/issues/${keyMatch[2]}`;
  if (ISSUE_ID.test(reference)) return `/api/issues/${reference}`;
  throw new Error(`request ${reference} is neither a file nor an issue key or id`);
}

async function requestFromTracker(reference: string, tracker: TrackerAccess): Promise<Request> {
  const endpoint = issueEndpoint(reference);
  if (!tracker.url || !tracker.apiKey) throw new Error("PLAN_URL and PLAN_API_KEY are needed to read a tracker issue");
  const response = await fetch(`${tracker.url}${endpoint}`, {
    headers: { "x-api-key": tracker.apiKey },
    redirect: "error",
    signal: AbortSignal.timeout(TRACKER_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`tracker answered ${response.status} for ${endpoint}`);
  const issue = issueSchema.parse(await response.json());
  return { key: safeKey(issue.identifier ?? reference), title: issue.title, body: issue.description?.trim() ?? "" };
}
