import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { CommandOutput, SandboxBackend } from "../../src/container.ts";
import { parseFactoryConfig } from "../../src/config.ts";
import type { Elephant, RunContext } from "../../src/context.ts";
import { FactoryDb } from "../../src/db.ts";
import { activateExtensions, EMPTY_EXTENSIONS } from "../../src/extensions/set.ts";
import { git, headSha, type GitContext } from "../../src/git.ts";
import type { Harness, TurnResult } from "../../src/harness/harness.ts";
import { loadModels } from "../../src/models.ts";
import { RunState } from "../../src/run-state.ts";

export const SPEC_PATH = "docs/specs/EGF-1-clamp.md";
export const SPEC_TEXT = "AC-1: clamps\n";
const CONFIDENT = 0.9;
const CONFIG_TEXT = `
tracker_project: EGF
test_command: npm test
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
diff_cap_lines: 20
`;

const created: string[] = [];
const closers: Array<() => void> = [];

export function cleanUp(): void {
  mock.restoreAll();
  activateExtensions(EMPTY_EXTENSIONS, "");
  closers.splice(0).forEach((close) => close());
  created.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
}

export const okTurn = (summary = "done", status: TurnResult["status"] = "ok"): TurnResult => ({ status, summary, costUsd: 0.01, inputTokens: 1, outputTokens: 1, durationMs: 1 });

export interface Fixture {
  context: RunContext;
  root: string;
  baseSha: string;
  specSha: string;
}

// A worktree holding main's commit and the spec commit, plus a run row; callers add harnesses.
export function runFixture(extra: Partial<RunContext> = {}, configText = CONFIG_TEXT): Fixture {
  const root = mkdtempSync(join(tmpdir(), "egf-fixture-"));
  created.push(root);
  const worktree = join(root, "worktree");
  mkdirSync(worktree);
  const repo: GitContext = { cwd: worktree, sshCommand: "" };
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(worktree, "README.md"), "x\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const baseSha = headSha(repo);
  mkdirSync(join(worktree, "docs/specs"), { recursive: true });
  writeFileSync(join(worktree, SPEC_PATH), SPEC_TEXT);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "Spec for EGF-1"]);
  const db = new FactoryDb(join(root, "factory.sqlite"));
  closers.push(() => db.close());
  db.createRun({ id: "run-1", repoUrl: "u", requestKey: "EGF-1", requestTitle: "Add clamp" });
  db.updateRun("run-1", { specPath: SPEC_PATH });
  const context = {
    id: "run-1",
    dir: root,
    worktree,
    git: repo,
    db,
    state: new RunState(db, "run-1"),
    request: { key: "EGF-1", title: "Add clamp", body: "" },
    models: loadModels(),
    env: { anthropicToken: "unused", jevApiKey: "test-key" },
    config: parseFactoryConfig(configText),
    ...extra,
  } as unknown as RunContext;
  return { context, root, baseSha, specSha: headSha(repo) };
}

export function sandbox(overrides: Partial<SandboxBackend> = {}, suiteResults: boolean[] = []): SandboxBackend {
  const output = (ok: boolean): CommandOutput => ({ ok, output: ok ? "ok" : "suite red", durationMs: 1, timedOut: false });
  let run = 0;
  return {
    ensureImage: async () => {},
    install: async () => output(true),
    test: async () => output(suiteResults[run++] ?? true),
    ...overrides,
  };
}

export function activateSandbox(backend: SandboxBackend): void {
  activateExtensions({ ...EMPTY_EXTENSIONS, sandbox: { owner: "test", value: backend } }, "");
}

// Jev answers each decision with the next choice of the queue, with high confidence.
export function stubJev(choices: string[]): { asked: () => number; bodies: string[] } {
  let asked = 0;
  const bodies: string[] = [];
  mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    bodies.push(init.body);
    const choice = choices[asked++] ?? choices.at(-1)!;
    const answers = { decision: { choice, confidence: CONFIDENT, probabilities: { [choice]: CONFIDENT } } };
    return new Response(JSON.stringify({ answers, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  return { asked: () => asked, bodies };
}

export function fakeElephant(reply: (prompt: string) => string): Elephant & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    send: async (prompt: string) => {
      sent.push(prompt);
      return okTurn(reply(prompt));
    },
    kill: async () => {},
    close: async () => {},
  };
}

export function fakeHarness(onSend: (spec: { worktree: string; model: string }, attempt: number) => TurnResult): Harness & { models: string[] } {
  const models: string[] = [];
  return {
    models,
    start: (spec) => {
      models.push(spec.pin.model);
      const attempt = models.length;
      return { send: async () => onSend({ worktree: spec.worktree, model: spec.pin.model }, attempt), kill: async () => {}, close: async () => {} };
    },
  };
}
