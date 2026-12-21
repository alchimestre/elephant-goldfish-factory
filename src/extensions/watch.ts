import { mkdirSync, watch, type FSWatcher } from "node:fs";
import { log } from "../log.ts";
import { listExtensionFiles } from "./load.ts";
import { ownerOf } from "./resolve.ts";
import { typeCheck } from "./typecheck.ts";

const SETTLE_MS = 500;

// Each change is type-checked once edits settle; a failing file is reported and every later run leaves it out.
export function watchExtensions(dir: string): FSWatcher {
  mkdirSync(dir, { recursive: true });
  let pending: NodeJS.Timeout | undefined;
  const watcher = watch(dir, { recursive: true }, () => {
    clearTimeout(pending);
    pending = setTimeout(() => void checkExtensions(dir), SETTLE_MS);
  });
  void checkExtensions(dir);
  return watcher;
}

async function checkExtensions(dir: string): Promise<void> {
  const files = listExtensionFiles(dir, "factory");
  const rejected = await typeCheck(files.map((file) => file.path));
  for (const file of files) {
    const problems = rejected.get(file.path);
    log(problems ? `extension ${ownerOf(file)} is rejected and will not load:\n${problems}` : `extension ${ownerOf(file)} type-checks`);
  }
}
