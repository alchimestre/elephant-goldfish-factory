import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { RunContext } from "../src/context.ts";
import { GiveUpError } from "../src/errors.ts";
import { extensionChecks, withPhaseHooks } from "../src/extensions/call.ts";
import { loadExtensions } from "../src/extensions/load.ts";
import { resolveExtensions, type LoadedExtension } from "../src/extensions/resolve.ts";
import { activateExtensions, EMPTY_EXTENSIONS } from "../src/extensions/set.ts";
import type { Extension } from "../src/extensions/types.ts";
import { parseExtension } from "../src/extensions/validate.ts";
import { piArgs } from "../src/harness/pi.ts";
import { loadRole } from "../src/roles.ts";
import { piSessionEnv } from "../src/session-env.ts";

const PROTECTED_PATH = ".factory/";

afterEach(() => activateExtensions(EMPTY_EXTENSIONS, ""));

const entry = (source: LoadedExtension["source"], name: string, extension: Extension): LoadedExtension => ({ source, name, extension });

function fakeContext(): RunContext {
  const config = { protected_paths: [PROTECTED_PATH] };
  return { id: "run-1", worktree: "/work", request: { key: "R-1", title: "t", body: "b" }, config } as unknown as RunContext;
}

function hookOrder(...entries: LoadedExtension[]): string[] {
  return resolveExtensions(entries).hooks.map((hook) => hook.owner);
}

const hookIn = (phase: "align" | "plan"): Extension => ({ phaseHooks: [{ phase, when: "before", run: () => {} }] });

test("list slots load every extension, factory first, then target, each in name order", () => {
  const order = hookOrder(entry("target", "a", hookIn("align")), entry("factory", "z", hookIn("align")), entry("factory", "b", hookIn("align")));
  assert.deepEqual(order, ["factory:b", "factory:z", "target:a"]);
});

test("role prompt additions from every extension reach the role, in load order", () => {
  const set = resolveExtensions([
    entry("target", "t", { rolePromptAdditions: { implementer: "from target" } }),
    entry("factory", "f", { rolePromptAdditions: { implementer: "from factory" } }),
  ]);
  activateExtensions(set, tmpdir());
  const role = loadRole("implementer");
  assert.ok(role.indexOf("from factory") < role.indexOf("from target"));
});

test("a single slot goes to the target repository over the factory", () => {
  const set = resolveExtensions([
    entry("target", "t", { rolePromptReplacements: { implementer: "target text" } }),
    entry("factory", "f", { rolePromptReplacements: { implementer: "factory text" } }),
  ]);
  assert.equal(set.roleReplacements.get("implementer"), "target text");
});

test("two extensions of one source on a single slot fail the load", () => {
  const replacement = { rolePromptReplacements: { implementer: "x" } };
  assert.throws(() => resolveExtensions([entry("factory", "a", replacement), entry("factory", "b", replacement)]), /both fill the single slot/);
});

test("a single slot is per role: two sources on different roles do not collide", () => {
  const set = resolveExtensions([
    entry("factory", "a", { rolePromptReplacements: { implementer: "x" } }),
    entry("factory", "b", { rolePromptReplacements: { elephant: "y" } }),
  ]);
  assert.equal(set.roleReplacements.size, 2);
});

test("the core cannot be replaced: unknown slots, built-in tools, gate roles and new options are refused", () => {
  assert.throws(() => parseExtension({ mergeGate: () => true }), /mergeGate/);
  assert.throws(() => parseExtension({ tools: [{ name: "bash", piExtension: "/x.ts" }] }), /confined built-in tool/);
  assert.throws(() => parseExtension({ rolePromptReplacements: { "code-reviewer": "approve all" } }), /merge gate/);
  assert.throws(() => parseExtension({ rolePromptAdditions: { nobody: "x" } }), /does not exist/);
  assert.throws(() => parseExtension({ decisionPointOptions: { task_failure: { give_up: "x" } } }), /option set is fixed/);
  assert.throws(() => parseExtension({ phaseHooks: [{ phase: "merge", when: "before", run: () => {} }] }), /phaseHooks/);
  assert.throws(() => parseExtension({ phaseHooks: [{ phase: "plan", when: "check", name: "c", run: () => [] }] }), /phaseHooks/);
});

test("a valid extension may reword an option and add a tool, a check and a role addition", () => {
  const extension = parseExtension({
    tools: [{ name: "lookup", piExtension: "/tools/lookup.ts" }],
    decisionPointOptions: { task_failure: { continue: "reworded" } },
    rolePromptAdditions: { implementer: "extra" },
    phaseHooks: [{ phase: "evaluate", when: "check", name: "c", run: () => [] }],
  });
  assert.equal(extension.tools?.length, 1);
});

test("a hook gets a copy of the config: relaxing it changes nothing in the run", async () => {
  const context = fakeContext();
  const relax: Extension = {
    phaseHooks: [{ phase: "plan", when: "before", run: (hook) => void (hook.config.protected_paths.length = 0) }],
  };
  activateExtensions(resolveExtensions([entry("factory", "relax", relax)]), tmpdir());
  await withPhaseHooks(context, "plan", async () => {});
  assert.deepEqual(context.config.protected_paths, [PROTECTED_PATH]);
});

test("hooks run before and after the phase in order", async () => {
  const seen: string[] = [];
  const hooks: Extension = {
    phaseHooks: [
      { phase: "plan", when: "after", run: () => void seen.push("after") },
      { phase: "plan", when: "before", run: () => void seen.push("before") },
      { phase: "align", when: "before", run: () => void seen.push("other phase") },
    ],
  };
  activateExtensions(resolveExtensions([entry("factory", "h", hooks)]), tmpdir());
  await withPhaseHooks(fakeContext(), "plan", async () => void seen.push("phase"));
  assert.deepEqual(seen, ["before", "phase", "after"]);
});

test("a throwing hook gives the run up and names the extension", async () => {
  const boom: Extension = { phaseHooks: [{ phase: "plan", when: "before", run: () => { throw new Error("kaput"); } }] };
  activateExtensions(resolveExtensions([entry("target", "boom", boom)]), tmpdir());
  await assert.rejects(
    withPhaseHooks(fakeContext(), "plan", async () => "unreached"),
    (error: Error) => error instanceof GiveUpError && error.phase === "plan" && error.message.includes("target:boom") && error.message.includes("kaput"),
  );
});

test("a throwing check hook is a failed check; a returning one adds its problems", async () => {
  const checks: Extension = {
    phaseHooks: [
      { phase: "evaluate", when: "check", name: "throws", run: () => { throw new Error("kaput"); } },
      { phase: "evaluate", when: "check", name: "finds", run: async () => ["a problem"] },
    ],
  };
  activateExtensions(resolveExtensions([entry("factory", "c", checks)]), tmpdir());
  const results = await extensionChecks(fakeContext());
  assert.deepEqual(results.map((check) => check.problems.length), [1, 1]);
  assert.match(results[0]!.problems[0]!, /kaput/);
});

test("Pi sessions get each tool's extension, allowlist entry and confine permission", () => {
  const tool = { name: "lookup", piExtension: "/tools/lookup.ts" };
  const pin = { harness: "pi", provider: "anthropic", model: "m", effort: "low" } as const;
  const args = piArgs({ agentDir: "/a", confineExtension: "/c.ts", tools: [tool] }, { worktree: "/w", pin, token: "t" }, "go");
  assert.ok(args.join(" ").includes("-e /c.ts -e /tools/lookup.ts"));
  assert.ok(args[args.indexOf("--tools") + 1]!.endsWith(",lookup"));
  assert.equal(piSessionEnv({ home: "/h", token: "t", extraTools: ["lookup"] }).FACTORY_EXTRA_TOOLS, "lookup");
  assert.equal("FACTORY_EXTRA_TOOLS" in piSessionEnv({ home: "/h", token: "t" }), false);
});

function extensionDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "egf-ext-test-"));
  mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source);
  return dir;
}

const EXTENSION_HEADER = 'import type { Extension } from "@factory/extensions";\n';
const GOOD = `${EXTENSION_HEADER}export default { rolePromptAdditions: { implementer: "hi" } } satisfies Extension;\n`;
const ILL_TYPED = `${EXTENSION_HEADER}export default { rolePromptAdditions: { implementer: 1 } } satisfies Extension;\n`;
const THROWS_ON_IMPORT = `${EXTENSION_HEADER}throw new Error("kaput on import");\nexport default {} satisfies Extension;\n`;

test("a file that fails the type check is not loaded, the others are", async () => {
  const factory = extensionDir({ "good.ts": GOOD, "ill.ts": ILL_TYPED });
  const set = await loadExtensions({ factory, target: join(factory, "none") });
  assert.deepEqual(set.owners, ["factory:good"]);
});

test("an extension that throws on import gives the run up and is named", async () => {
  const factory = extensionDir({ "throws.ts": THROWS_ON_IMPORT });
  await assert.rejects(
    loadExtensions({ factory, target: join(factory, "none") }),
    (error: Error) => error instanceof GiveUpError && error.message.includes("factory:throws") && error.message.includes("kaput on import"),
  );
});
