import { matchesGlob } from "node:path";
import { allowedChanges, changesOutsideTask } from "./changes.ts";
import type { FactoryConfig } from "./config.ts";
import type { FileDiff } from "./git.ts";
import { acceptanceIdsIn, ALWAYS_PROTECTED_PATH, isUnderPath, type Task } from "./tasks.ts";

export interface CodeCheck {
  name: string;
  problems: string[];
}

export function isTestFile(path: string, testGlobs: readonly string[]): boolean {
  return testGlobs.some((glob) => matchesGlob(path, glob));
}

export function filesOutsideTaskList(paths: readonly string[], tasks: readonly Task[], config: FactoryConfig, specPath: string): string[] {
  const allowed = new Set([specPath, ...tasks.flatMap((task) => [...allowedChanges(task, config)])]);
  return changesOutsideTask(paths, allowed);
}

export function protectedPathChanges(paths: readonly string[], config: FactoryConfig): string[] {
  const protectedPaths = [ALWAYS_PROTECTED_PATH, ...config.protected_paths];
  return paths.filter((path) => protectedPaths.some((protectedPath) => isUnderPath(path, protectedPath)));
}

export function codeLinesChanged(diff: readonly FileDiff[], specPath: string, testGlobs: readonly string[]): number {
  return diff
    .filter((file) => file.path !== specPath && !isTestFile(file.path, testGlobs))
    .reduce((total, file) => total + file.added + file.removed, 0);
}

export function testRemovals(diff: readonly FileDiff[], testGlobs: readonly string[], tasks: readonly Task[]): string[] {
  const listed = new Set(tasks.flatMap((task) => task.files));
  const problems: string[] = [];
  for (const file of diff) {
    if (!isTestFile(file.path, testGlobs) || listed.has(file.path)) continue;
    if (file.deleted) problems.push(`${file.path} is deleted`);
    else if (file.removed > 0) problems.push(`${file.path} loses ${file.removed} line(s)`);
  }
  return problems;
}

const CONFLICT_MARKER_LINE = /^(<{7,}|>{7,}|={7,})( |$)/;
const DIFF_FILE_HEADER = "diff --git ";
const DIFF_NEW_PATH_HEADER = "+++ ";
const DIFF_HUNK_HEADER = "@@";

// Lines the diff adds that look like merge conflict markers, from a patch made with `git diff`.
export function addedConflictMarkers(patch: string): string[] {
  const found: string[] = [];
  let path = "";
  let inHeader = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith(DIFF_FILE_HEADER)) inHeader = true;
    else if (inHeader && line.startsWith(DIFF_NEW_PATH_HEADER)) path = line.slice(DIFF_NEW_PATH_HEADER.length);
    else if (line.startsWith(DIFF_HUNK_HEADER)) inHeader = false;
    else if (!inHeader && line.startsWith("+") && CONFLICT_MARKER_LINE.test(line.slice(1))) found.push(`${path}: ${line.slice(1)}`);
  }
  return found;
}

export function acceptanceIdsNotNamed(required: Iterable<string>, testTexts: readonly string[]): string[] {
  const named = new Set(testTexts.flatMap((text) => [...acceptanceIdsIn(text)]));
  return [...new Set(required)].filter((id) => !named.has(id));
}
