import type { CodeCheck } from "../code-checks.ts";
import { dockerBackend, type SandboxBackend } from "../container.ts";
import type { Harnesses, RunContext } from "../context.ts";
import { GiveUpError, type Phase } from "../errors.ts";
import { log } from "../log.ts";
import { activeExtensions, type ExtensionSet } from "./set.ts";
import type { ExtensionPhase, HookContext } from "./types.ts";

// Every call into an extension goes through here: whatever it throws gives the run up, naming the extension.
export async function guarded<T>(owner: string, phase: Phase, body: () => T | Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    throw failureOf(owner, phase, error);
  }
}

function failureOf(owner: string, phase: Phase, error: unknown): GiveUpError {
  return new GiveUpError(phase, `extension ${owner} threw: ${error instanceof Error ? error.message : String(error)}`);
}

export async function withPhaseHooks<T>(context: RunContext, phase: ExtensionPhase, body: () => Promise<T>): Promise<T> {
  await runHooks(context, phase, "before");
  const result = await body();
  await runHooks(context, phase, "after");
  return result;
}

async function runHooks(context: RunContext, phase: ExtensionPhase, when: "before" | "after"): Promise<void> {
  for (const { owner, value } of activeExtensions().hooks) {
    if (value.phase !== phase || value.when !== when) continue;
    await guarded(owner, phase, () => value.run(hookContext(context, owner, phase)));
  }
}

// A check that throws is a failed check, not a give-up.
export async function extensionChecks(context: RunContext): Promise<CodeCheck[]> {
  const checks: CodeCheck[] = [];
  for (const { owner, value } of activeExtensions().hooks) {
    if (value.when !== "check") continue;
    const name = `${value.name} (extension ${owner})`;
    try {
      checks.push({ name, problems: await value.run(hookContext(context, owner, "evaluate")) });
    } catch (error) {
      checks.push({ name, problems: [failureOf(owner, "evaluate", error).message] });
    }
  }
  return checks;
}

// The extension gets copies: nothing it changes reaches the run's config, caps or request.
function hookContext(context: RunContext, owner: string, phase: ExtensionPhase): HookContext {
  return {
    runId: context.id,
    phase,
    worktree: context.worktree,
    request: structuredClone(context.request),
    config: structuredClone(context.config),
    log: (message) => log(`extension ${owner}: ${message}`),
  };
}

export function sandboxFor(phase: Phase): SandboxBackend {
  const sandbox = activeExtensions().sandbox;
  if (!sandbox) return dockerBackend;
  const { owner, value } = sandbox;
  return {
    ensureImage: (image) => guarded(owner, phase, () => value.ensureImage(image)),
    install: (job) => guarded(owner, phase, () => value.install(job)),
    test: (job) => guarded(owner, phase, () => value.test(job)),
  };
}

export function adaptHarnesses(extensions: ExtensionSet, defaults: Harnesses): Harnesses {
  if (!extensions.harness) return defaults;
  const { owner, value } = extensions.harness;
  try {
    const replaced = Object.entries(value(defaults)).filter(([, harness]) => harness !== undefined);
    return { ...defaults, ...Object.fromEntries(replaced) };
  } catch (error) {
    throw failureOf(owner, "baseline", error);
  }
}
