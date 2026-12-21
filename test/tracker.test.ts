import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { TrackerApi } from "../src/tracker/api.ts";
import { EVALUATE_REPORT_FILE } from "../src/evaluate-report.ts";
import { stepEvents } from "../src/tracker/events.ts";
import { endBody } from "../src/tracker/posts.ts";
import { RunCanceledError, TrackerReporter } from "../src/tracker/reporter.ts";
import { runOutcome } from "../src/tracker/run-end.ts";
import { memoryStore, type StateStore } from "../src/run-state.ts";

interface Call {
  method: string;
  path: string;
  body: any;
}

const AGENT_RUN = { id: 7, attempt: 2, issueId: 99 };
const NO_CONTENT = 204;
let calls: Call[];
let runDir: string;
let cancelEvents: boolean;

beforeEach(() => {
  calls = [];
  cancelEvents = false;
  runDir = mkdtempSync(join(tmpdir(), "egf-tracker-test-"));
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api/, "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), path, body });
    if (path.endsWith("/events")) return Response.json({ nextOffset: body.offset + body.events.length, truncated: false, canceled: cancelEvents });
    if (path.endsWith("/result")) return new Response(null, { status: NO_CONTENT });
    return Response.json({ id: 500 + calls.length, canceled: false });
  });
});

afterEach(() => {
  mock.restoreAll();
  rmSync(runDir, { recursive: true, force: true });
});

function newReporter(): TrackerReporter {
  return new TrackerReporter({
    api: new TrackerApi("https://tracker.example", "agent-key"),
    agentRun: AGENT_RUN,
    runId: "run-1",
    runDir,
    branch: "factory/run-1",
    requesterMention: "@requester",
  });
}

const eventTypes = (call: Call) => call.body.events.map((event: { type: string }) => event.type);
const eventCalls = () => calls.filter((call) => call.path === "/agent-runs/7/events");
const commentBodies = () => calls.filter((call) => call.path === "/issues/99/comments").map((call) => call.body.body as string);

test("a step becomes one tool call whose result carries status, tokens and the failure tail", () => {
  const events = stepEvents(3, { runId: "r", phase: "implement", role: "implementer", model: "haiku", attempt: 2, status: "failed", inputTokens: 10, outputTokens: 5, detail: "suite red" });
  assert.deepEqual(events.map((event) => event.type), ["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT"]);
  assert.equal(events[0]?.toolCallName, "implementer");
  assert.equal(JSON.parse(String(events[1]?.delta)).attempt, 2);
  assert.match(String(events[3]?.content), /status: failed\ntokens: 10 in, 5 out\nsuite red/);
  assert.ok(events.every((event) => event.toolCallId === "step-3"));
});

test("a merged run streams its events in order, keeps one status comment and reports token usage", async () => {
  const reporter = newReporter();
  reporter.start();
  reporter.phase("align");
  reporter.spec("docs/specs/EGF-9-x.md", "the spec text", 0);
  reporter.task(1, 3);
  reporter.step({ runId: "run-1", phase: "implement", role: "implementer", status: "ok", attempt: 1, inputTokens: 100, outputTokens: 40, costUsd: 0.25 });
  reporter.step({ runId: "run-1", phase: "implement", role: "container-test", status: "ok", inputTokens: 5 });
  await reporter.finish({ kind: "merged", sha: "abc123" });

  const offsets = eventCalls().map((call) => call.body.offset);
  assert.deepEqual(offsets, [0, 1, 4, 8, 12]);
  assert.deepEqual(eventTypes(eventCalls()[0]!), ["RUN_STARTED"]);
  assert.equal(eventCalls().at(-1)?.body.events.at(-1).type, "RUN_FINISHED");
  assert.ok(eventCalls().every((call) => call.body.attempt === 2));

  const statusCreates = calls.filter((call) => call.method === "POST" && call.path === "/issues/99/comments" && call.body.body.startsWith("Factory run"));
  assert.equal(statusCreates.length, 1);
  const edits = calls.filter((call) => call.method === "PATCH");
  assert.equal(new Set(edits.map((call) => call.path)).size, 1);
  assert.match(edits.at(-1)?.body.body, /\| Phase \| merged \|/);
  assert.match(edits.at(-1)?.body.body, /\| Task \| 1 of 3 \|/);
  assert.match(edits.at(-1)?.body.body, /\| Spend \| \$0\.25 \|/);
  assert.ok(commentBodies().some((body) => body.startsWith("## Spec") && body.includes("the spec text")));
  assert.ok(commentBodies().some((body) => body.includes("Merged `abc123`")));

  const result = calls.find((call) => call.path === "/agent-runs/7/result");
  assert.deepEqual(result?.body, { attempt: 2, status: "success", output: "Merged abc123.", usage: { inputTokens: 105, outputTokens: 40 } });
});

test("a give-up mentions the requester, fails the agent run and points at an Evaluate report already posted", async () => {
  const reporter = newReporter();
  reporter.start();
  writeFileSync(join(runDir, EVALUATE_REPORT_FILE), "verdict: block\n");
  reporter.phase("merge");
  await reporter.finish({ kind: "gave_up", phase: "merge", message: "the suite is red" });

  const bodies = commentBodies();
  assert.ok(bodies.some((body) => body.startsWith("## Evaluate report") && body.includes("verdict: block")));
  const giveUp = bodies.find((body) => body.startsWith("@requester"));
  assert.match(giveUp ?? "", /^@requester .*\n[\s\S]*Phase reached: merge[\s\S]*Evaluate report: posted above[\s\S]*the suite is red/);
  const result = calls.find((call) => call.path === "/agent-runs/7/result");
  assert.equal(result?.body.status, "failed");
  assert.match(result?.body.error, /^Gave up in merge: the suite is red/);
});

test("an unchanged Evaluate report is posted once", async () => {
  const reporter = newReporter();
  reporter.start();
  writeFileSync(join(runDir, EVALUATE_REPORT_FILE), "first");
  reporter.phase("evaluate" as never);
  reporter.phase("merge");
  await reporter.finish({ kind: "merged", sha: "s" });
  assert.equal(commentBodies().filter((body) => body.startsWith("## Evaluate report")).length, 1);
});

test("a pause posts the failing output and ends the agent run as parked success", async () => {
  const paused = { kind: "parked", reason: "repository_paused", message: "main is red", ordinal: 1, round: 0 } as const;
  const body = endBody(paused, { branch: "b", costUsd: 0, requesterMention: "@requester", reportPosted: false });
  assert.match(body, /^@requester The repository is paused/);
  assert.match(body, /main is red/);
  assert.equal(runOutcome(paused, { inputTokens: 0, outputTokens: 0 }).status, "success");
});

test("a cancel reported on an events reply rejects the cancel promise and silences later posts", async () => {
  const reporter = newReporter();
  cancelEvents = true;
  reporter.start();
  await assert.rejects(reporter.canceled, RunCanceledError);
  assert.throws(() => reporter.assertNotCanceled(), RunCanceledError);
  const callsAtCancel = calls.length;
  reporter.phase("plan");
  await reporter.finish({ kind: "canceled" });
  const afterCancel = calls.slice(callsAtCancel);
  assert.deepEqual(afterCancel.map((call) => call.path), ["/issues/99/comments"]);
  assert.match(afterCancel[0]?.body.body, /canceled/);
  assert.equal(calls.some((call) => call.path.endsWith("/result")), false);
});

test("the heartbeat request names the leased attempt", async () => {
  const canceled = await new TrackerApi("https://tracker.example", "k").heartbeat(7, 2);
  assert.equal(canceled, false);
  assert.deepEqual(calls[0], { method: "POST", path: "/agent-runs/7/heartbeat", body: { attempt: 2 } });
});

const PARKED_END = { kind: "parked", reason: "usage_window", message: "window exhausted", ordinal: 1, round: 0 } as const;

function reporterOn(state: StateStore): TrackerReporter {
  return new TrackerReporter({
    api: new TrackerApi("https://tracker.example", "agent-key"),
    agentRun: AGENT_RUN,
    runId: "run-1",
    runDir,
    branch: "factory/run-1",
    requesterMention: "@requester",
    state,
  });
}

test("a run resumed under an agent run that already ended only comments: no heartbeat, events or result", async () => {
  const state = memoryStore();
  const parking = reporterOn(state);
  parking.start();
  await parking.finish(PARKED_END);
  calls.length = 0;
  const resumed = reporterOn(state);
  resumed.start();
  await resumed.finish({ kind: "merged", sha: "abc123" });
  assert.deepEqual(calls.filter((call) => /\/(events|result|heartbeat)$/.test(call.path)), []);
  assert.ok(commentBodies().some((body) => body.includes("Merged `abc123`")));
});

test("an end post whose marker is still pending is not posted again when the comment is already on the issue", async () => {
  const state = memoryStore();
  const body = endBody({ kind: "merged", sha: "abc123" }, { branch: "factory/run-1", costUsd: 0, requesterMention: "@requester", reportPosted: false });
  state.set("tracker_end_posted_merged", "pending");
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api/, "");
    calls.push({ method: String(init.method), path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path.endsWith("/feed")) return Response.json({ items: [{ id: 1, kind: "comment", body }] });
    if (path.endsWith("/events")) return Response.json({ nextOffset: 1, truncated: false, canceled: false });
    return Response.json({ id: 500, canceled: false });
  });
  const reporter = reporterOn(state);
  await reporter.finish({ kind: "merged", sha: "abc123" });
  assert.equal(commentBodies().filter((posted) => posted.includes("Merged `abc123`")).length, 0);
  assert.equal(state.get("tracker_end_posted_merged"), "1");
});

test("a paused run's end post does not stop the merged post later", async () => {
  const state = memoryStore();
  await reporterOn(state).finish(PARKED_END);
  await reporterOn(state).finish({ kind: "merged", sha: "abc123" });
  assert.ok(commentBodies().some((body) => body.includes("continues by itself")));
  assert.ok(commentBodies().some((body) => body.includes("Merged `abc123`")));
});
