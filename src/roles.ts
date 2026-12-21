import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activeExtensions, activeScratchDir } from "./extensions/set.ts";
import { ROLES_DIR } from "./paths.ts";

const ROLE_PART_SEPARATOR = "\n\n";

function factoryRolePath(name: string): string {
  return join(ROLES_DIR, `${name}.md`);
}

function isCustomized(name: string): boolean {
  const { roleReplacements, roleAdditions } = activeExtensions();
  return roleReplacements.has(name) || roleAdditions.has(name);
}

// Sessions read the role from a file; an extension's text is written beside the run.
export function roleFilePath(name: string): string {
  if (!isCustomized(name)) return factoryRolePath(name);
  const file = join(activeScratchDir(), `${name}.md`);
  mkdirSync(activeScratchDir(), { recursive: true });
  writeFileSync(file, loadRole(name));
  return file;
}

export function loadRole(name: string): string {
  const { roleReplacements, roleAdditions } = activeExtensions();
  const base = roleReplacements.get(name) ?? readFileSync(factoryRolePath(name), "utf8");
  return [base.trim(), ...(roleAdditions.get(name) ?? [])].join(ROLE_PART_SEPARATOR);
}
