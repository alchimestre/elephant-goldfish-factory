import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ELEPHANT_TURN_TIMEOUT_MS } from "../limits.ts";
import { log } from "../log.ts";
import { loadModels } from "../models.ts";
import { loadRole } from "../roles.ts";
import { HermesHarness } from "../harness/hermes.ts";
import type { HarnessSession } from "../harness/harness.ts";
import { fillTemplate } from "../text.ts";
import type { FactoryEnv } from "../env.ts";
import {
  parseCodeReviewBatch, parseImplementerBatch, parsePlanReviewBatch, parseRubric,
  type CodeReviewDraft, type PlanReviewDraft,
} from "./draft-parse.ts";
import { benchHome, checkoutFixture, type Fixture } from "./fixture.ts";
import {
  CODE_REVIEW_CLEAN_CHANGES, CODE_REVIEW_DEFECTIVE_CHANGES, DRAFT_BATCH_MAX, DRAFT_REPLY_ATTEMPTS, HIDDEN_TESTS_DIR,
  IMPLEMENTER_TASKS, PLAN_REVIEW_CLEAN_LISTS, PLAN_REVIEW_DEFECTIVE_LISTS, TASK_SET_FILE,
} from "./limits.ts";
import { readTaskSet, writeTaskSet, type TaskSet } from "./task-set.ts";

const INITIAL_VERSION = 1;
const DEFECTIVE_SEEDING = "one or more seeded defects, each with a `description`.";
const CLEAN_SEEDING = "an empty list: the item is correct and has nothing a careful reviewer should report.";

export function batchSizes(total: number, batchMax: number): number[] {
  const batches = Math.ceil(total / batchMax);
  const base = Math.floor(total / batches);
  const larger = total % batches;
  return Array.from({ length: batches }, (_, index) => (index < larger ? base + 1 : base));
}

export async function draftTaskSet(env: FactoryEnv, repoUrl: string): Promise<TaskSet> {
  if (existsSync(TASK_SET_FILE) && readTaskSet().approved) throw new Error("the bench task set is approved and frozen; edit bench/task-set.yaml by hand to version it");
  const runDir = join(benchHome(env), "draft");
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const fixture = checkoutFixture(env, repoUrl, join(runDir, "fixture"));
  const drafter = new Drafter(env, runDir, fixture);
  try {
    const set = await draftAll(drafter, fixture, repoUrl, INITIAL_VERSION);
    writeTaskSet(set);
    log(`bench draft: the elephant spent $${drafter.costUsd.toFixed(2)}`);
    return set;
  } finally {
    await drafter.close();
  }
}

async function draftAll(drafter: Drafter, fixture: Fixture, repoUrl: string, version: number): Promise<TaskSet> {
  const globs = fixture.config.test_globs;
  const implementer = await drafter.collect(IMPLEMENTER_TASKS, (count) => drafter.ask(implementerPrompt(count, globs), (reply) => parseImplementerBatch(reply, count, globs)));
  const plan = await draftReviews(drafter, "plan-review", PLAN_REVIEW_DEFECTIVE_LISTS, PLAN_REVIEW_CLEAN_LISTS, globs, parsePlanReviewBatch);
  const code = await draftReviews(drafter, "code-review", CODE_REVIEW_DEFECTIVE_CHANGES, CODE_REVIEW_CLEAN_CHANGES, globs, parseCodeReviewBatch);
  const rubric = await drafter.ask(loadRole("elephant-bench-rubric"), parseRubric);
  return {
    version,
    approved: false,
    fixture: { repo: repoUrl, commit: fixture.commit },
    rubric,
    implementer_tasks: numbered("impl", implementer),
    plan_review_tasks: numbered("plan", plan),
    code_review_tasks: numbered("code", code),
  };
}

type ReviewDraft = PlanReviewDraft | CodeReviewDraft;
type ReviewParser<T extends ReviewDraft> = (reply: string, count: number, clean: boolean) => T[];

async function draftReviews<T extends ReviewDraft>(drafter: Drafter, kind: "plan-review" | "code-review", defective: number, clean: number, globs: readonly string[], parser: ReviewParser<T>): Promise<T[]> {
  const items: T[] = [];
  for (const [total, seeding, isClean] of [[defective, DEFECTIVE_SEEDING, false], [clean, CLEAN_SEEDING, true]] as const) {
    const drafted = await drafter.collect(total, (count) => {
      const prompt = fillTemplate(loadRole(`elephant-bench-${kind}`), { count: String(count), test_globs: globs.join(", "), seeding });
      return drafter.ask(prompt, (reply) => parser(reply, count, isClean));
    });
    items.push(...drafted);
  }
  return items;
}

function implementerPrompt(count: number, globs: readonly string[]): string {
  return fillTemplate(loadRole("elephant-bench-implementer"), { count: String(count), test_globs: globs.join(", "), hidden_dir: HIDDEN_TESTS_DIR });
}

function numbered<T>(prefix: string, items: T[]): (T & { id: string })[] {
  return items.map((item, index) => ({ ...item, id: `${prefix}-${String(index + 1).padStart(2, "0")}` }));
}

class Drafter {
  costUsd = 0;
  #session: HarnessSession;
  #first = true;

  constructor(env: FactoryEnv, runDir: string, fixture: Fixture) {
    const harness = new HermesHarness({ runDir, pythonLibs: join(env.home, "pylibs") });
    this.#session = harness.start({ worktree: fixture.dir, pin: loadModels().elephant, token: env.anthropicToken });
  }

  async collect<T>(total: number, askBatch: (count: number) => Promise<T[]>): Promise<T[]> {
    const items: T[] = [];
    for (const count of batchSizes(total, DRAFT_BATCH_MAX)) items.push(...(await askBatch(count)));
    return items;
  }

  async ask<T>(prompt: string, parse: (reply: string) => T): Promise<T> {
    let next = this.#first ? `${loadRole("elephant")}\n\n${prompt}` : prompt;
    this.#first = false;
    let problem = "";
    for (let attempt = 1; attempt <= DRAFT_REPLY_ATTEMPTS; attempt += 1) {
      const turn = await this.#session.send(next, { timeoutMs: ELEPHANT_TURN_TIMEOUT_MS });
      this.costUsd += turn.costUsd;
      if (turn.status !== "ok") throw new Error(`the elephant turn ${turn.status}: ${turn.detail ?? ""}`);
      try {
        return parse(turn.summary);
      } catch (error) {
        problem = (error as Error).message;
        log(`bench draft reply rejected: ${problem}`);
        next = `Your reply was rejected:\n${problem}\n\nReply again with the corrected reply in one fenced json block.`;
      }
    }
    throw new Error(`no valid reply after ${DRAFT_REPLY_ATTEMPTS} attempts: ${problem}`);
  }

  async close(): Promise<void> {
    await this.#session.close();
  }
}
