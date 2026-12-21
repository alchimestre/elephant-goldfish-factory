import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLES_DIR } from "./paths.ts";

export function roleFilePath(name: string): string {
  return join(ROLES_DIR, `${name}.md`);
}

export function loadRole(name: string): string {
  return readFileSync(roleFilePath(name), "utf8").trim();
}
