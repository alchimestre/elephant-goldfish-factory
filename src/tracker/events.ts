import type { StepRow } from "../db.ts";
import type { TrackerEvent } from "./api.ts";
import { MS_PER_SECOND } from "../limits.ts";
import { MAX_MESSAGE_DELTA_CHARS, MAX_TOOL_RESULT_CHARS, STEP_DETAIL_CHARS } from "./constants.ts";
import { endSummary, type RunEnd } from "./run-end.ts";

export function runStartedEvent(runId: string, threadId: string): TrackerEvent {
  return { type: "RUN_STARTED", runId, threadId };
}

export function messageEvents(messageId: string, text: string): TrackerEvent[] {
  return [
    { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId, delta: text.slice(0, MAX_MESSAGE_DELTA_CHARS) },
    { type: "TEXT_MESSAGE_END", messageId },
  ];
}

export function stepEvents(ordinal: number, step: StepRow): TrackerEvent[] {
  const toolCallId = `step-${ordinal}`;
  const args = { phase: step.phase, attempt: step.attempt ?? 1, model: step.model, effort: step.effort };
  return [
    { type: "TOOL_CALL_START", toolCallId, toolCallName: step.role },
    { type: "TOOL_CALL_ARGS", toolCallId, delta: JSON.stringify(args) },
    { type: "TOOL_CALL_END", toolCallId },
    { type: "TOOL_CALL_RESULT", messageId: `${toolCallId}-result`, toolCallId, role: "tool", content: stepResultText(step).slice(0, MAX_TOOL_RESULT_CHARS) },
  ];
}

export function endEvents(messageId: string, end: RunEnd): TrackerEvent[] {
  const finished = end.kind === "merged" || end.kind === "parked";
  const closing = finished ? { type: "RUN_FINISHED" } : { type: "RUN_ERROR", message: endSummary(end) };
  return [...messageEvents(messageId, endSummary(end)), closing];
}

function stepResultText(step: StepRow): string {
  const facts = [`status: ${step.status}`];
  if (step.durationMs) facts.push(`duration: ${Math.round(step.durationMs / MS_PER_SECOND)} s`);
  if (step.inputTokens || step.outputTokens) facts.push(`tokens: ${step.inputTokens ?? 0} in, ${step.outputTokens ?? 0} out`);
  if (step.detail) facts.push(step.detail.slice(-STEP_DETAIL_CHARS));
  return facts.join("\n");
}
