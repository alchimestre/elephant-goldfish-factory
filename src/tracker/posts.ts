import { COST_DECIMALS, MAX_COMMENT_CHARS } from "./constants.ts";
import type { RunEnd } from "./run-end.ts";

export interface StatusFacts {
  runId: string;
  phase: string;
  task?: { number: number; total: number };
  attempts: number;
  costUsd: number;
  branch: string;
}

export interface EndFacts {
  branch: string;
  costUsd: number;
  requesterMention: string;
  reportPosted: boolean;
}

function clip(body: string): string {
  return body.slice(0, MAX_COMMENT_CHARS);
}

function dollars(costUsd: number): string {
  return `$${costUsd.toFixed(COST_DECIMALS)}`;
}

function codeBlock(text: string): string {
  return `\`\`\`\n${text.replaceAll("```", "'''")}\n\`\`\``;
}

export function statusBody(facts: StatusFacts): string {
  const task = facts.task ? `${facts.task.number} of ${facts.task.total}` : "none yet";
  return [
    `Factory run \`${facts.runId}\``,
    "",
    "| | |",
    "|---|---|",
    `| Phase | ${facts.phase} |`,
    `| Task | ${task} |`,
    `| Attempts | ${facts.attempts} |`,
    `| Spend | ${dollars(facts.costUsd)} |`,
    `| Branch | \`${facts.branch}\` |`,
  ].join("\n");
}

export function specBody(path: string, text: string): string {
  return clip(`## Spec\n\n\`${path}\`\n\n${text}`);
}

export function evaluateReportBody(text: string): string {
  return clip(`## Evaluate report\n\n${text}`);
}

export function endBody(end: RunEnd, facts: EndFacts): string {
  switch (end.kind) {
    case "merged":
      return `Merged \`${end.sha}\` to main. Spend ${dollars(facts.costUsd)}.`;
    case "gave_up":
      return clip(giveUpBody(end.phase, end.message, facts));
    case "paused":
      return clip(`${facts.requesterMention} The repository is paused: main is red.\n\n${codeBlock(end.message)}`.trim());
    case "crashed":
      return clip(`${facts.requesterMention} The run process crashed.\n\n${codeBlock(end.message)}`.trim());
    case "canceled":
      return "The agent run was canceled; the run ended.";
  }
}

function giveUpBody(phase: string, message: string, facts: EndFacts): string {
  const lines = [
    `${facts.requesterMention} The factory gave up on this request.`.trim(),
    "",
    `- Phase reached: ${phase}`,
    `- Branch: \`${facts.branch}\``,
    `- Spend: ${dollars(facts.costUsd)}`,
  ];
  if (facts.reportPosted) lines.push("- Evaluate report: posted above");
  return `${lines.join("\n")}\n\n${codeBlock(message)}`;
}
