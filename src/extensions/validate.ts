import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { z } from "zod";
import { DECISION_POINTS, optionsOf, type DecisionPointId } from "../decision-points.ts";
import { BUILTIN_TOOLS } from "../harness/pi/tool-names.ts";
import { ROLES_DIR } from "../paths.ts";
import { EXTENSION_PHASES, type Extension } from "./types.ts";

// Their text decides what reviewers accept; a replacement could wave changes through the merge gate.
export const GATE_ROLES: readonly string[] = ["code-reviewer", "code-reviewer-task"];
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

const text = z.string().min(1);
const callable = z.custom<(...args: never[]) => unknown>((value) => typeof value === "function", "must be a function");

const toolSchema = z.strictObject({ name: z.string().regex(TOOL_NAME), piExtension: text.refine(isAbsolute, "must be an absolute path") });

const phaseHookSchema = z.union([
  z.strictObject({ phase: z.enum(EXTENSION_PHASES), when: z.enum(["before", "after"]), run: callable }),
  z.strictObject({ phase: z.literal("evaluate"), when: z.literal("check"), name: text, run: callable }),
]);

// Unknown keys fail the parse: an extension cannot carry a merge gate, cap or tracker post for the core to pick up.
const extensionSchema = z.strictObject({
  tools: z.array(toolSchema).optional(),
  phaseHooks: z.array(phaseHookSchema).optional(),
  rolePromptAdditions: z.record(text, text).optional(),
  rolePromptReplacements: z.record(text, text).optional(),
  decisionPointOptions: z.record(text, z.record(text, text)).optional(),
  sandboxBackend: z.strictObject({ ensureImage: callable, install: callable, test: callable }).optional(),
  harnessAdapter: callable.optional(),
});

export function parseExtension(value: unknown): Extension {
  const result = extensionSchema.safeParse(value);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`not a valid extension:\n${problems.join("\n")}`);
  }
  const extension = result.data as Extension;
  assertFixedCore(extension);
  return extension;
}

function assertFixedCore(extension: Extension): void {
  for (const tool of extension.tools ?? []) {
    if (BUILTIN_TOOLS.has(tool.name)) throw new Error(`tool ${tool.name} would replace a confined built-in tool`);
  }
  for (const role of [...Object.keys(extension.rolePromptAdditions ?? {}), ...Object.keys(extension.rolePromptReplacements ?? {})]) {
    if (!existsSync(join(ROLES_DIR, `${role}.md`))) throw new Error(`role ${role} does not exist`);
  }
  for (const role of [...Object.keys(extension.rolePromptAdditions ?? {}), ...Object.keys(extension.rolePromptReplacements ?? {})]) {
    if (GATE_ROLES.includes(role)) throw new Error(`role ${role} feeds the merge gate; its prompt cannot be added to or replaced`);
  }
  for (const [point, options] of Object.entries(extension.decisionPointOptions ?? {})) {
    assertKnownOptions(point, Object.keys(options));
  }
}

// Pi loads these files into an unconfined process, so each must be a regular file under a directory the run's sessions cannot write.
export function assertToolFilesConfined(extension: Extension, allowedRoots: readonly string[]): void {
  const roots = allowedRoots.filter(existsSync).map((root) => realpathSync(root));
  for (const tool of extension.tools ?? []) {
    const real = existsSync(tool.piExtension) ? realpathSync(tool.piExtension) : undefined;
    if (!real || !statSync(real).isFile()) throw new Error(`tool ${tool.name}: ${tool.piExtension} is not a file`);
    if (!roots.some((root) => real.startsWith(`${root}${sep}`))) throw new Error(`tool ${tool.name}: ${tool.piExtension} lies outside the factory extensions and the pinned .factory directory`);
  }
}

function assertKnownOptions(point: string, options: string[]): void {
  if (!(point in DECISION_POINTS)) throw new Error(`decision point ${point} does not exist`);
  const known: string[] = optionsOf(point as DecisionPointId);
  const unknown = options.filter((option) => !known.includes(option));
  if (unknown.length > 0) throw new Error(`decision point ${point} has no option ${unknown.join(", ")}; the option set is fixed`);
}
