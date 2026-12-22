import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hermesSessionEnv } from "../session-env.ts";
import { commandLineOf, onShutdown, processStartTime, startProcess, type ProcessHandle, type ProcessResult } from "../process.ts";
import { NO_USAGE, readSessionTotals, usageDelta, type UsageTotals } from "./hermes-usage.ts";
import { GIT_LOCAL_TIMEOUT_MS, SPEND_POLL_MS } from "../limits.ts";
import type { Harness, HarnessSession, SendOptions, SessionSpec, TurnResult } from "./harness.ts";

const DENY_FOREIGN_PROCESS_INFO = "(deny process-info* (target others))";
const SANDBOX_EXEC = "sandbox-exec";
export const HERMES_HOME_DIR = "hermes";

export interface HermesLayout {
  runDir: string;
  pythonLibs: string;
}

export interface SandboxProfileInput {
  operatorHome: string;
  readable: string[];
  writable: string[];
  readOnly: string[];
}

const sbplString = (path: string) => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const subpaths = (paths: string[]) => paths.map((path) => `(subpath ${sbplString(path)})`).join(" ");

export function hermesSandboxProfile(input: SandboxProfileInput): string {
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read-data ${subpaths([input.operatorHome])})`,
    `(allow file-read-data ${subpaths(input.readable)})`,
    `(deny file-write* ${subpaths([input.operatorHome])})`,
    `(allow file-write* ${subpaths(input.writable)})`,
    `(deny file-write* ${subpaths(input.readOnly)})`,
    DENY_FOREIGN_PROCESS_INFO,
    "",
  ].join("\n");
}

const usageFileSchema = z.object({
  estimated_cost_usd: z.number().nullish(),
  input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  session_id: z.string().nullish(),
  completed: z.boolean().optional(),
  failed: z.boolean().optional(),
  failure: z.string().nullish(),
});

type UsageFile = z.infer<typeof usageFileSchema>;
const pidFileSchema = z.object({ pid: z.number() });
const gatewayStartSchema = z.object({ pid: z.number(), startedAt: z.string() });

const GATEWAY_COMMAND_MARK = "hermes";
const GATEWAY_START_FILE = "gateway.start";

// The pid file outlives the gateway, and its pid may now belong to another process, even another run's gateway.
// The start time recorded beside it in a sidecar tells the two apart; a gateway not yet recorded is known only by its command line.
export function stopGateway(hermesHome: string): number | undefined {
  const pidFile = join(hermesHome, "gateway.pid");
  if (!existsSync(pidFile)) return undefined;
  try {
    const { pid } = pidFileSchema.parse(JSON.parse(readFileSync(pidFile, "utf8")));
    if (!isRecordedGateway(hermesHome, pid)) return undefined;
    process.kill(pid, "SIGTERM");
    return pid;
  } catch {
    return undefined;
  }
}

function isRecordedGateway(hermesHome: string, pid: number): boolean {
  const recorded = readGatewayStart(hermesHome);
  if (recorded?.pid === pid) return processStartTime(pid) === recorded.startedAt;
  return commandLineOf(pid)?.includes(GATEWAY_COMMAND_MARK) === true;
}

function readGatewayStart(hermesHome: string): z.infer<typeof gatewayStartSchema> | undefined {
  try {
    return gatewayStartSchema.parse(JSON.parse(readFileSync(join(hermesHome, GATEWAY_START_FILE), "utf8")));
  } catch {
    return undefined;
  }
}

// Called while the gateway runs, so the start time is the gateway's own.
export function recordGatewayStart(hermesHome: string): void {
  try {
    const { pid } = pidFileSchema.parse(JSON.parse(readFileSync(join(hermesHome, "gateway.pid"), "utf8")));
    const startedAt = processStartTime(pid);
    if (startedAt && commandLineOf(pid)?.includes(GATEWAY_COMMAND_MARK)) writeFileSync(join(hermesHome, GATEWAY_START_FILE), JSON.stringify({ pid, startedAt }));
  } catch {
    // no gateway is running
  }
}

export class HermesHarness implements Harness {
  #layout: HermesLayout;

  constructor(layout: HermesLayout) {
    this.#layout = layout;
  }

  start(spec: SessionSpec): HarnessSession {
    return new HermesSession(this.#layout, spec);
  }
}

class HermesSession implements HarnessSession {
  #spec: SessionSpec;
  #env: Record<string, string>;
  #profile: string;
  #hermesHome: string;
  #current: ProcessHandle | undefined;
  #sessionId: string | undefined;
  #discardPending: boolean;
  #turn = 0;
  #seen: UsageTotals = NO_USAGE;

  constructor(layout: HermesLayout, spec: SessionSpec) {
    const worktree = realpathSync(spec.worktree);
    const emptyHome = join(layout.runDir, "home-empty");
    this.#hermesHome = join(layout.runDir, HERMES_HOME_DIR);
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(this.#hermesHome, { recursive: true });
    this.#spec = spec;
    this.#sessionId = spec.resume?.sessionId;
    this.#discardPending = spec.resume?.interrupted ?? false;
    this.#seen = spec.resume?.spent ?? NO_USAGE;
    this.#env = hermesSessionEnv({ emptyHome, hermesHome: this.#hermesHome, pythonLibs: layout.pythonLibs, writeRoot: worktree, token: spec.token });
    this.#profile = join(layout.runDir, "factory.sb");
    const profile = hermesSandboxProfile({
      operatorHome: homedir(),
      readable: [this.#hermesHome, layout.pythonLibs, worktree, emptyHome],
      writable: [this.#hermesHome, worktree, emptyHome],
      readOnly: [join(worktree, ".git")],
    });
    if (!profile.includes(DENY_FOREIGN_PROCESS_INFO)) throw new Error("refusing to start Hermes without the process-information deny");
    writeFileSync(this.#profile, profile);
    onShutdown(() => this.#stopDaemon());
  }

  async send(prompt: string, options: SendOptions): Promise<TurnResult> {
    this.#turn += 1;
    if (this.#discardPending) {
      this.#discardPending = false;
      await this.#discardInterruptedTurn();
    }
    const usageFile = join(this.#hermesHome, `usage-${this.#turn}.json`);
    rmSync(usageFile, { force: true });
    const { pin } = this.#spec;
    const args = [
      "-f", this.#profile, "hermes", "--safe-mode", "-z", prompt,
      ...(this.#sessionId ? ["--resume", this.#sessionId] : []),
      "--provider", pin.provider, "-m", pin.model, "--reasoning", pin.effort,
      "-t", "file", "--usage-file", usageFile,
    ];
    this.#current = startProcess(SANDBOX_EXEC, args, {
      cwd: this.#spec.worktree,
      env: this.#env,
      timeoutMs: options.timeoutMs,
      reapGroupOnExit: false,
    });
    const endWatch = this.#watchSpend(options.maxCostUsd);
    const result = await this.#current.result;
    recordGatewayStart(this.#hermesHome);
    const crossedBudget = endWatch();
    const usage = existsSync(usageFile) ? usageFileSchema.parse(JSON.parse(readFileSync(usageFile, "utf8"))) : undefined;
    this.#sessionId ??= usage?.session_id ?? undefined;
    if (result.timedOut || crossedBudget) await this.#discardInterruptedTurn();
    return this.#turnResult(result, usage, crossedBudget ? "the session crossed the run budget" : undefined);
  }

  // `hermes -z` reports nothing until it exits, so a turn's growing spend is read from the session store. Returns a function that stops the watch and says whether it killed the turn.
  #watchSpend(maxCostUsd: number | undefined): () => boolean {
    let crossed = false;
    const timer =
      maxCostUsd === undefined
        ? undefined
        : setInterval(() => {
            const total = readSessionTotals(join(this.#hermesHome, "state.db"));
            if (!total || usageDelta(total, this.#seen).costUsd < maxCostUsd) return;
            crossed = true;
            this.#current?.kill();
          }, SPEND_POLL_MS);
    return () => {
      clearInterval(timer);
      return crossed;
    };
  }

  // A usage file covers only its own process (observed: a resumed turn's file is smaller than the first's), and a killed client writes none.
  // The session store holds the running total, so a turn's usage is the growth of that total; the file is the fallback.
  #turnUsage(usage?: UsageFile): UsageTotals {
    const total = readSessionTotals(join(this.#hermesHome, "state.db"));
    if (!total) {
      return { costUsd: usage?.estimated_cost_usd ?? 0, inputTokens: usage?.input_tokens ?? 0, outputTokens: usage?.output_tokens ?? 0 };
    }
    const turn = usageDelta(total, this.#seen);
    this.#seen = total;
    return turn;
  }

  #turnResult(result: ProcessResult, usage?: UsageFile, stoppedBy?: string): TurnResult {
    const killed = result.timedOut || stoppedBy !== undefined;
    const succeeded = result.code === 0 && usage?.completed === true && usage.failed !== true && !killed;
    const status = killed ? "killed" : succeeded ? "ok" : "failed";
    const detail = status === "ok" ? undefined : (stoppedBy ?? usage?.failure ?? `exit ${result.code}: ${result.stderr.trim()}`);
    return {
      status,
      summary: result.stdout.trim(),
      ...this.#turnUsage(usage),
      durationMs: result.durationMs,
      sessionId: this.#sessionId,
      detail,
    };
  }

  async kill(): Promise<void> {
    this.#current?.kill();
    this.#stopDaemon();
  }

  async close(): Promise<void> {
    this.#stopDaemon();
  }

  #stopDaemon(): void {
    stopGateway(this.#hermesHome);
  }

  async #discardInterruptedTurn(): Promise<void> {
    this.#stopDaemon();
    if (!this.#sessionId) return;
    await startProcess("hermes", ["sessions", "discard", this.#sessionId, "--yes"], { env: this.#env, timeoutMs: GIT_LOCAL_TIMEOUT_MS }).result;
  }
}
