import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { assertWithinBudget } from "../budget.ts";
import { recordTurn, type Elephant, type RunContext, type Spec } from "../context.ts";
import { decideAlignGo } from "../decision-hooks.ts";
import { GiveUpError } from "../errors.ts";
import { changedFilesSince, commitSnapshot, headSha } from "../git.ts";
import { ELEPHANT_TURN_TIMEOUT_MS } from "../limits.ts";
import { formatMemoryForPrompt, memoryLocation, readMemory } from "../memory.ts";
import { routeNote } from "../reroute.ts";
import { loadRole } from "../roles.ts";
import { acceptanceIdsIn } from "../tasks.ts";
import { fillTemplate, slugify } from "../text.ts";

const GIVE_UP_REPLY = "GIVE-UP:";

export async function alignPhase(context: RunContext, elephant: Elephant): Promise<Spec> {
  const specPath = posix.join(context.config.spec_dir, `${context.request.key}-${slugify(context.request.title)}.md`);
  assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "align");
  const turn = await elephant.send(alignPrompt(context, specPath), { timeoutMs: ELEPHANT_TURN_TIMEOUT_MS });
  recordTurn(context, { phase: "align", role: "elephant", pin: context.models.elephant }, turn);
  if (turn.sessionId) context.db.updateRun(context.id, { elephantSessionId: turn.sessionId });
  if (turn.status !== "ok") throw new GiveUpError("align", `the elephant turn ${turn.status}: ${turn.detail ?? ""}`);
  if (turn.summary.startsWith(GIVE_UP_REPLY)) throw new GiveUpError("align", turn.summary);
  const spec = commitSpec(context, specPath);
  context.state.finishRevision();
  const decision = await decideAlignGo(context, elephant, readFileSync(join(context.worktree, specPath), "utf8"));
  if (decision.choice !== "proceed") {
    throw new GiveUpError("align", `the spec leaves a question open that changes what gets built (${decision.source} decision); the requester must answer it first`);
  }
  return spec;
}

function alignPrompt(context: RunContext, specPath: string): string {
  const feedback = context.state.specRevision();
  if (feedback) return fillTemplate(loadRole("elephant-align-revise"), { spec_path: specPath, feedback });
  const prompt = fillTemplate(loadRole("elephant-align"), {
    request_key: context.request.key,
    request_title: context.request.title,
    request_body: context.request.body,
    spec_path: specPath,
    memory: formatMemoryForPrompt(readMemory(memoryLocation(context).dir)),
  });
  return `${loadRole("elephant")}\n\n${prompt}${routeNote(context)}`;
}

function commitSpec(context: RunContext, specPath: string): Spec {
  const changed = changedFilesSince(context.git, headSha(context.git));
  if (changed.length !== 1 || changed[0] !== specPath) {
    throw new GiveUpError("align", `the elephant must change only ${specPath}; changed: ${changed.join(", ") || "nothing"}`);
  }
  const acceptanceIds = acceptanceIdsIn(readFileSync(join(context.worktree, specPath), "utf8"));
  if (acceptanceIds.size === 0) {
    throw new GiveUpError("align", `the spec ${specPath} holds no acceptance check (AC-1, AC-2, ...)`);
  }
  commitSnapshot(context.git, headSha(context.git), `Spec for ${context.request.key}`, [specPath]);
  context.db.updateRun(context.id, { specPath });
  return { path: specPath, acceptanceIds };
}
