import { assertWithinBudget } from "./budget.ts";
import { recordTurn, type Elephant, type RunContext } from "./context.ts";
import { DECISION_POINTS, optionsOf, type DecisionPointId, type OptionOf } from "./decision-points.ts";
import { GiveUpError, type Phase } from "./errors.ts";
import { activeExtensions } from "./extensions/set.ts";
import { askJev, JEV_MODEL, JevError, type JevAnswer, type JevQuestion } from "./jev.ts";
import {
  DECISION_STATE_MAX_TOKENS,
  ELEPHANT_CHOICE_ATTEMPTS,
  ELEPHANT_TURN_TIMEOUT_MS,
  ESTIMATED_CHARS_PER_TOKEN,
  JEV_CONFIDENCE_FLOOR,
} from "./limits.ts";
import { log } from "./log.ts";

const STATE_MAX_CHARS = DECISION_STATE_MAX_TOKENS * ESTIMATED_CHARS_PER_TOKEN;
const ELISION_MARKER = "\n[... middle of the state left out to fit the input cap ...]\n";
const HALF = 2;
const CHOICE_LINE = /^\s*CHOICE:\s*`?([A-Za-z_]+)`?\s*$/gim;

export type DecisionSource = "only_option" | "jev" | "elephant";

export interface Decision<Option extends string> {
  choice: Option;
  source: DecisionSource;
}

export interface DecisionRequest<Point extends DecisionPointId> {
  point: Point;
  phase: Phase;
  state: string;
  options?: readonly OptionOf<Point>[];
}

// A removed option (spent cap, rung already used) leaves the others in the spec's order; none left gives the run up.
export async function decide<Point extends DecisionPointId>(
  context: RunContext,
  elephant: Elephant,
  request: DecisionRequest<Point>,
): Promise<Decision<OptionOf<Point>>> {
  const options = optionsOf(request.point).filter((option) => (request.options ?? optionsOf(request.point)).includes(option));
  const row = { runId: context.id, point: request.point, phase: request.phase, options };
  if (options.length === 0) throw new GiveUpError(request.phase, `no option is left at the ${request.point} decision point`);
  if (options.length === 1) {
    context.db.recordDecision({ ...row, fallback: false, choice: options[0]!, source: "only_option" });
    return { choice: options[0]!, source: "only_option" };
  }
  const state = capState(request.state);
  const question = questionFor(request.point, options);
  const jev = await tryJev(context, request.phase, state, question);
  if (jev.answer && jev.answer.confidence >= JEV_CONFIDENCE_FLOOR) {
    const { choice, confidence, probabilities } = jev.answer;
    context.db.recordDecision({ ...row, jevChoice: choice, jevConfidence: confidence, jevProbabilities: probabilities, fallback: false, choice, source: "jev" });
    return { choice: choice as OptionOf<Point>, source: "jev" };
  }
  log(`${request.point}: ${jev.answer ? `Jev confidence ${jev.answer.confidence} is below the floor` : jev.error}; the elephant answers`);
  const elephantChoice = await askElephant(context, elephant, request.phase, state, question);
  context.db.recordDecision({
    ...row,
    jevChoice: jev.answer?.choice,
    jevConfidence: jev.answer?.confidence,
    jevProbabilities: jev.answer?.probabilities,
    jevError: jev.error,
    fallback: true,
    elephantChoice,
    choice: elephantChoice,
    source: "elephant",
  });
  return { choice: elephantChoice as OptionOf<Point>, source: "elephant" };
}

export function capState(state: string): string {
  if (state.length <= STATE_MAX_CHARS) return state;
  const keep = Math.floor((STATE_MAX_CHARS - ELISION_MARKER.length) / HALF);
  return `${state.slice(0, keep)}${ELISION_MARKER}${state.slice(state.length - keep)}`;
}

export function parseChoice(reply: string, options: readonly string[]): string | undefined {
  const named = [...reply.matchAll(CHOICE_LINE)].at(-1)?.[1];
  return named && options.includes(named) ? named : undefined;
}

function questionFor(point: DecisionPointId, options: readonly string[]): JevQuestion {
  const { instructions, criteria } = DECISION_POINTS[point];
  const reworded = activeExtensions().decisionOptions.get(point);
  const described = options.map((option) => [option, reworded?.[option] ?? (criteria as Record<string, string>)[option]!] as const);
  return { instructions, criteria: Object.fromEntries(described) };
}

async function tryJev(
  context: RunContext,
  phase: Phase,
  state: string,
  question: JevQuestion,
): Promise<{ answer?: JevAnswer; error?: string }> {
  try {
    const answer = await askJev(context.env.jevApiKey, state, question);
    context.db.recordStep({
      runId: context.id, phase, role: "jev", model: JEV_MODEL, status: "ok",
      inputTokens: answer.inputTokens, outputTokens: answer.outputTokens, costUsd: answer.costUsd,
    });
    return { answer };
  } catch (error) {
    if (!(error instanceof JevError)) throw error;
    return { error: error.message };
  }
}

async function askElephant(context: RunContext, elephant: Elephant, phase: Phase, state: string, question: JevQuestion): Promise<string> {
  const options = Object.keys(question.criteria);
  let prompt = elephantPrompt(state, question);
  for (let attempt = 1; attempt <= ELEPHANT_CHOICE_ATTEMPTS; attempt += 1) {
    assertWithinBudget(context.db, context.id, context.config.run_budget_usd, phase);
    const turn = await elephant.send(prompt, { timeoutMs: ELEPHANT_TURN_TIMEOUT_MS });
    recordTurn(context, { phase, role: "elephant", pin: context.models.elephant, attempt }, turn);
    if (turn.status !== "ok") throw new GiveUpError(phase, `the elephant turn ${turn.status}: ${turn.detail ?? ""}`);
    const choice = parseChoice(turn.summary, options);
    if (choice) return choice;
    prompt = `Your reply named no listed option. Reply with one line, \`CHOICE: <option>\`, where <option> is one of: ${options.join(", ")}.`;
  }
  throw new GiveUpError(phase, `the elephant named no listed option after ${ELEPHANT_CHOICE_ATTEMPTS} replies`);
}

function elephantPrompt(state: string, question: JevQuestion): string {
  const described = Object.entries(question.criteria).map(([option, description]) => `- ${option}: ${description}`);
  return [
    `Decision: ${question.instructions}`,
    `Options:\n${described.join("\n")}`,
    `State:\n${state}`,
    "Pick the one option that fits best. Reply with one line, `CHOICE: <option>`. Write no file and change nothing.",
  ].join("\n\n");
}
