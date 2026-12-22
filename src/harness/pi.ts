import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ToolSlot } from "../extensions/types.ts";
import { piSessionEnv } from "../session-env.ts";
import { startProcess, type ProcessHandle } from "../process.ts";
import { CONFINE_READY_MARKER } from "./pi/confine-marker.ts";
import type { Harness, HarnessEvent, HarnessSession, SendOptions, SessionSpec, TurnResult } from "./harness.ts";

const GOLDFISH_TOOLS = "bash,read,edit,write,grep,find,ls";
const FORBIDDEN_AGENT_DIR_ENTRIES = ["AGENTS.md", "APPEND_SYSTEM.md", "SYSTEM.md", "skills", "extensions", "prompts", "settings.json"];
const ISOLATION_FLAGS = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-themes"];

export interface PiLayout {
  agentDir: string;
  confineExtension: string;
  tools?: readonly ToolSlot[];
}

export function piArgs(layout: PiLayout, spec: SessionSpec, prompt: string): string[] {
  const { pin, roleFile } = spec;
  const tools = layout.tools ?? [];
  return [
    "-p", "--mode", "json", "--no-session", "--no-approve",
    "--agent-dir", layout.agentDir,
    ...ISOLATION_FLAGS,
    "-e", layout.confineExtension,
    ...tools.flatMap((tool) => ["-e", tool.piExtension]),
    "--model", `${pin.provider}/${pin.model}`,
    "--thinking", pin.effort,
    ...(roleFile ? ["--append-system-prompt", roleFile] : []),
    "--tools", [GOLDFISH_TOOLS, ...tools.map((tool) => tool.name)].join(","),
    "--", prompt,
  ];
}

const eventSchema = z.looseObject({ type: z.string() });

const assistantMessageEndSchema = z.looseObject({
  type: z.literal("message_end"),
  message: z.looseObject({
    role: z.literal("assistant"),
    content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).default([]),
    usage: z.looseObject({
      input: z.number(),
      output: z.number(),
      cacheRead: z.number(),
      cacheWrite: z.number(),
      cost: z.looseObject({ total: z.number() }),
    }),
  }),
});

export function parseEvent(line: string): HarnessEvent | undefined {
  try {
    const parsed = eventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function assistantMessage(event: HarnessEvent) {
  const parsed = assistantMessageEndSchema.safeParse(event);
  if (!parsed.success) return undefined;
  const { content, usage } = parsed.data.message;
  const text = content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
  return { text, usage };
}

export function eventCostUsd(event: HarnessEvent): number {
  return assistantMessage(event)?.usage.cost.total ?? 0;
}

export class PiHarness implements Harness {
  #layout: PiLayout;

  constructor(layout: PiLayout) {
    this.#layout = layout;
  }

  start(spec: SessionSpec): HarnessSession {
    mkdirSync(this.#layout.agentDir, { recursive: true });
    const stray = FORBIDDEN_AGENT_DIR_ENTRIES.filter((entry) => existsSync(join(this.#layout.agentDir, entry)));
    if (stray.length > 0) throw new Error(`Pi agent directory must not hold ${stray.join(", ")}`);
    return new PiSession(this.#layout, spec);
  }
}

class PiSession implements HarnessSession {
  #layout: PiLayout;
  #spec: SessionSpec;
  #current: ProcessHandle | undefined;

  constructor(layout: PiLayout, spec: SessionSpec) {
    this.#layout = layout;
    this.#spec = spec;
  }

  async send(prompt: string, options: SendOptions): Promise<TurnResult> {
    const totals = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
    let summary = "";
    let settled = false;
    let confined = false;
    let refused = false;
    let turns = 0;
    let stoppedBy: string | undefined;
    const stop = (reason: string) => {
      stoppedBy ??= reason;
      this.#current?.kill();
    };
    const onStderrLine = (line: string) => {
      if (line.includes(CONFINE_READY_MARKER)) confined = true;
    };
    const onStdoutLine = (line: string) => {
      const event = parseEvent(line);
      if (!event) return;
      if (event.type === "turn_start" && !confined && !refused) {
        refused = true;
        this.#current?.kill();
      }
      if (event.type === "turn_start") turns += 1;
      if (event.type === "turn_start" && options.maxTurns !== undefined && turns > options.maxTurns) stop(`the session reached its limit of ${options.maxTurns} turns`);
      options.onEvent?.(event);
      if (event.type === "agent_settled") settled = event.aborted !== true;
      const message = assistantMessage(event);
      if (!message) return;
      summary = message.text || summary;
      totals.costUsd += message.usage.cost.total;
      totals.inputTokens += message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
      totals.outputTokens += message.usage.output;
      if (options.maxCostUsd !== undefined && totals.costUsd >= options.maxCostUsd) stop("the session crossed the run budget");
    };
    const env = piSessionEnv({ home: homedir(), token: this.#spec.token, extraTools: (this.#layout.tools ?? []).map((tool) => tool.name) });
    this.#current = startProcess("pi", piArgs(this.#layout, this.#spec, prompt), { cwd: this.#spec.worktree, env, timeoutMs: options.timeoutMs, onStdoutLine, onStderrLine });
    const result = await this.#current.result;
    const killed = result.timedOut || stoppedBy !== undefined;
    const succeeded = result.code === 0 && settled && confined && !killed;
    const status = killed ? "killed" : succeeded ? "ok" : "failed";
    const refusal = confined ? "" : "the confine extension did not load, so the session was refused; ";
    const detail = status === "ok" ? undefined : `${stoppedBy ?? refusal}exit ${result.code ?? result.signal}, settled ${settled}: ${result.stderr.trim()}`;
    return { status, summary, ...totals, durationMs: result.durationMs, turns, detail };
  }

  async kill(): Promise<void> {
    this.#current?.kill();
  }

  async close(): Promise<void> {}
}
