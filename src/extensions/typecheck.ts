import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "../paths.ts";
import { startProcess } from "../process.ts";
import { JSON_INDENT } from "../text.ts";

const TSC_ENTRY = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_CHECK_TIMEOUT_MS = 120_000;
const ERROR_LINE = /^(.+?)\(\d+,\d+\): error /;

// Returns the files that fail, each with the compiler's complaints. The root tsconfig supplies the options and the `@factory/extensions` path; bundler resolution keeps a file's format from depending on the package.json it sits under.
export async function typeCheck(files: readonly string[]): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  if (files.length === 0) return failures;
  const scratch = mkdtempSync(join(tmpdir(), "egf-extension-check-"));
  try {
    const config = {
      extends: join(REPO_ROOT, "tsconfig.json"),
      compilerOptions: { module: "esnext", moduleResolution: "bundler", typeRoots: [join(REPO_ROOT, "node_modules", "@types")] },
      include: [],
      files,
    };
    const configPath = join(scratch, "tsconfig.json");
    writeFileSync(configPath, JSON.stringify(config, null, JSON_INDENT));
    const result = await startProcess(process.execPath, [TSC_ENTRY, "-p", configPath, "--pretty", "false"], {
      cwd: REPO_ROOT,
      env: {},
      timeoutMs: TYPE_CHECK_TIMEOUT_MS,
    }).result;
    if (result.code === 0 && !result.timedOut) return failures;
    const output = result.stdout + result.stderr;
    collectFailures(output, files, failures);
    if (failures.size === 0) files.forEach((file) => failures.set(file, output.trim() || "the type check did not finish"));
    return failures;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function collectFailures(output: string, files: readonly string[], failures: Map<string, string>): void {
  let current: string | undefined;
  for (const line of output.split("\n")) {
    const match = ERROR_LINE.exec(line);
    if (match) current = files.find((file) => file === resolve(REPO_ROOT, match[1]!));
    if (current) failures.set(current, `${failures.get(current) ?? ""}${line}\n`.trimStart());
  }
}
