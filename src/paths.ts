import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "..");
export const ROLES_DIR = join(REPO_ROOT, "roles");
export const MODELS_FILE = join(REPO_ROOT, "models.yaml");
export const EXTENSIONS_DIR = join(REPO_ROOT, "extensions");
export const PINNED_DIR = "pinned";
export const TARGET_EXTENSIONS_PATH = join(".factory", "extensions");
export const CONFINE_EXTENSION = join(REPO_ROOT, "src", "harness", "pi", "confine.ts");
export const CONTAINER_TOOL_EXTENSION = join(REPO_ROOT, "src", "harness", "pi", "run-in-container.ts");

const DEFAULT_FACTORY_DIRNAME = ".egf";

export function defaultFactoryHome(): string {
  return join(homedir(), DEFAULT_FACTORY_DIRNAME);
}
