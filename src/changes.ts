import type { FactoryConfig } from "./config.ts";
import type { Task } from "./tasks.ts";

export function allowedChanges(task: Task, config: FactoryConfig): Set<string> {
  const allowed = new Set(task.files);
  const listsManifest = config.manifest_paths.some((manifest) => task.files.includes(manifest));
  if (listsManifest) config.lockfile_paths.forEach((lockfile) => allowed.add(lockfile));
  return allowed;
}

export function changesOutsideTask(changed: readonly string[], allowed: ReadonlySet<string>): string[] {
  return changed.filter((file) => !allowed.has(file));
}

export function testsNotChanged(task: Task, changed: readonly string[]): string[] {
  return task.tests.filter((test) => !changed.includes(test));
}
