import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { recordTurn, type Elephant, type RunContext } from "./context.ts";
import type { FactoryDb } from "./db.ts";
import { MEMORY_CHARS_PER_TOKEN, CODEBASE_MAP_CAP_TOKENS, ELEPHANT_TURN_TIMEOUT_MS, LESSONS_CAP_TOKENS, MEMORY_REPLY_ATTEMPTS } from "./limits.ts";
import { lineDiff } from "./line-diff.ts";
import { log } from "./log.ts";
import { loadRole } from "./roles.ts";
import { fillTemplate } from "./text.ts";

export const MEMORY_CAPS_TOKENS = {
  "lessons.md": LESSONS_CAP_TOKENS,
  "codebase-map.md": CODEBASE_MAP_CAP_TOKENS,
} as const;

export type MemoryFile = keyof typeof MEMORY_CAPS_TOKENS;
export type MemoryContents = Record<MemoryFile, string>;

const MEMORY_FILES = Object.keys(MEMORY_CAPS_TOKENS) as MemoryFile[];
const EMPTY_MEMORY_MARKER = "(empty)";

export interface MemoryLocation {
  db: FactoryDb;
  runId: string;
  repo: string;
  dir: string;
}

export function memoryLocation(context: RunContext): MemoryLocation {
  const repo = basename(context.repoUrl, ".git");
  return { db: context.db, runId: context.id, repo, dir: join(context.env.home, "repos", repo) };
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / MEMORY_CHARS_PER_TOKEN);
}

export function readMemory(dir: string): MemoryContents {
  const contents = {} as MemoryContents;
  for (const file of MEMORY_FILES) {
    const path = join(dir, file);
    contents[file] = existsSync(path) ? readFileSync(path, "utf8") : "";
  }
  return contents;
}

export function formatMemoryForPrompt(contents: MemoryContents): string {
  return MEMORY_FILES.map((file) => `<${file}>\n${contents[file].trim() || EMPTY_MEMORY_MARKER}\n</${file}>`).join("\n\n");
}

export function recordOperatorEdits(location: MemoryLocation): void {
  const current = readMemory(location.dir);
  for (const file of MEMORY_FILES) {
    const recorded = location.db.lastMemoryContent(location.repo, file) ?? "";
    if (current[file] === recorded) continue;
    const diff = lineDiff(recorded, current[file]);
    location.db.recordMemoryChange({ runId: location.runId, repo: location.repo, file, source: "operator", diff, content: current[file] });
    log(`memory: operator edit to ${file} recorded`);
  }
}

export function writeMemory(location: MemoryLocation, next: MemoryContents): void {
  recordOperatorEdits(location);
  const current = readMemory(location.dir);
  mkdirSync(location.dir, { recursive: true });
  for (const file of MEMORY_FILES) {
    if (next[file] === current[file]) continue;
    writeFileSync(join(location.dir, file), next[file]);
    const diff = lineDiff(current[file], next[file]);
    location.db.recordMemoryChange({ runId: location.runId, repo: location.repo, file, source: "elephant", diff, content: next[file] });
  }
}

export function parseMemoryReply(reply: string): MemoryContents {
  const problems: string[] = [];
  const contents = {} as MemoryContents;
  for (const file of MEMORY_FILES) {
    const body = extractFile(reply, file)?.trim();
    if (body === undefined) {
      problems.push(`${file}: no <${file}> block in the reply`);
      continue;
    }
    const tokens = estimateTokens(body);
    if (tokens > MEMORY_CAPS_TOKENS[file]) problems.push(`${file}: about ${tokens} tokens, over the ${MEMORY_CAPS_TOKENS[file]} token cap`);
    contents[file] = body ? `${body}\n` : "";
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return contents;
}

function extractFile(reply: string, file: MemoryFile): string | undefined {
  const open = `<${file}>\n`;
  const close = `\n</${file}>`;
  const end = reply.lastIndexOf(close);
  if (end < 0) return undefined;
  const start = reply.lastIndexOf(open, end);
  return start < 0 ? undefined : reply.slice(start + open.length, end);
}

// A memory failure after the merge must not change the run's result, and the session is closed whatever happens.
export async function finishElephant(context: RunContext, elephant: Elephant, outcome: string | undefined): Promise<void> {
  try {
    if (outcome) await updateMemory(context, elephant, outcome);
  } catch (error) {
    log(`memory: update failed: ${(error as Error).message}`);
  } finally {
    await elephant.close();
  }
}

export async function updateMemory(context: RunContext, elephant: Elephant, outcome: string): Promise<void> {
  if (!context.db.elephantSessionId(context.id)) return;
  let prompt = fillTemplate(loadRole("elephant-memory"), {
    outcome,
    lessons_cap_tokens: String(LESSONS_CAP_TOKENS),
    map_cap_tokens: String(CODEBASE_MAP_CAP_TOKENS),
  });
  for (let attempt = 1; attempt <= MEMORY_REPLY_ATTEMPTS; attempt += 1) {
    const turn = await elephant.send(prompt, { timeoutMs: ELEPHANT_TURN_TIMEOUT_MS });
    recordTurn(context, { phase: "memory", role: "elephant", pin: context.models.elephant, attempt }, turn);
    if (turn.status !== "ok") return log(`memory: update skipped, the elephant turn ${turn.status}: ${turn.detail ?? ""}`);
    try {
      const files = parseMemoryReply(turn.summary);
      writeMemory(memoryLocation(context), files);
      return;
    } catch (error) {
      log(`memory: reply rejected: ${(error as Error).message}`);
      prompt = `Your memory files were rejected:\n${(error as Error).message}\n\nReply again with both files, compacted to fit, in the same format.`;
    }
  }
  log("memory: update skipped, no valid reply; the files are unchanged");
}
