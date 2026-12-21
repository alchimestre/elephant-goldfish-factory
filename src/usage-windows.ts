import { z } from "zod";
import { stringEnv } from "./env.ts";
import { USAGE_EXHAUSTED_PERCENT, USAGE_PARK_FALLBACK_MS, USAGE_READ_TIMEOUT_MS } from "./limits.ts";
import { log } from "./log.ts";
import { startProcess } from "./process.ts";

const usageSchema = z.object({
  windows: z.array(z.object({ label: z.string(), used_percent: z.number(), resets_at: z.string().nullish() })),
});

export type UsageCommand = () => Promise<string>;

export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetsAt: Date | undefined;
}

export const readHermesUsage: UsageCommand = async () => {
  const result = await startProcess("hermes", ["usage", "--provider", "anthropic", "--json"], { env: stringEnv(process.env), timeoutMs: USAGE_READ_TIMEOUT_MS }).result;
  if (result.code !== 0) throw new Error(`hermes usage exited ${result.code ?? result.signal}: ${result.stderr.trim()}`);
  return result.stdout;
};

export function parseUsageWindows(json: string): UsageWindow[] {
  const { windows } = usageSchema.parse(JSON.parse(json));
  return windows.map((window) => ({
    label: window.label,
    usedPercent: window.used_percent,
    resetsAt: window.resets_at ? new Date(window.resets_at) : undefined,
  }));
}

// A run waits for every exhausted window, so the latest reset wins.
export function exhaustedUntil(windows: readonly UsageWindow[], now: number): Date | undefined {
  const exhausted = windows.filter((window) => window.usedPercent >= USAGE_EXHAUSTED_PERCENT);
  if (exhausted.length === 0) return undefined;
  const resets = exhausted.map((window) => window.resetsAt?.getTime() ?? now + USAGE_PARK_FALLBACK_MS);
  return new Date(Math.max(...resets));
}

// An unreadable usage report does not stop the run; a usage-limit error from a session still parks it.
async function readWindows(command: UsageCommand): Promise<UsageWindow[]> {
  try {
    return parseUsageWindows(await command());
  } catch (error) {
    log(`usage windows unreadable: ${(error as Error).message}`);
    return [];
  }
}

// A window can read 100% while calls still succeed, so the reading never parks a run; only a usage-limit error does.
export async function logExhaustedWindows(command: UsageCommand, now: () => number = Date.now): Promise<void> {
  const until = exhaustedUntil(await readWindows(command), now());
  if (until) log(`an Anthropic usage window reads exhausted until ${until.toISOString()}; the run continues until a session hits a usage-limit error`);
}

// Read after a usage-limit error: the reset of the exhausted window, or a named backoff when no window reads exhausted.
export async function usageResetAt(command: UsageCommand, now: () => number = Date.now): Promise<Date> {
  return exhaustedUntil(await readWindows(command), now()) ?? new Date(now() + USAGE_PARK_FALLBACK_MS);
}
