import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { GiveUpError } from "../errors.ts";
import { log } from "../log.ts";
import { ownerOf, resolveExtensions, type ExtensionSource, type LoadedExtension } from "./resolve.ts";
import type { ExtensionSet } from "./set.ts";
import { typeCheck } from "./typecheck.ts";
import { assertToolFilesConfined, parseExtension } from "./validate.ts";

// `target` is the run's pinned copy of the repository's extensions, never the worktree.
export interface ExtensionDirs {
  factory: string;
  target: string;
}

interface ExtensionFile {
  name: string;
  source: ExtensionSource;
  path: string;
}

export function listExtensionFiles(dir: string, source: ExtensionSource): ExtensionFile[] {
  if (!existsSync(dir)) return [];
  const root = realpathSync(dir);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts"))
    .filter((entry) => realpathSync(join(dir, entry.name)).startsWith(`${root}${sep}`))
    .map((entry) => entry.name)
    .sort()
    .map((entry) => ({ name: basename(entry, ".ts"), source, path: join(dir, entry) }));
}

// A factory file that fails the type check is reported and left out. A repository's own extension that fails it gives the run up, so a check
// the repository relies on is never skipped; so does one that throws on import, is malformed or collides on a single slot.
export async function loadExtensions(dirs: ExtensionDirs): Promise<ExtensionSet> {
  const files = [...listExtensionFiles(dirs.factory, "factory"), ...listExtensionFiles(dirs.target, "target")];
  const rejected = await typeCheck(files.map((file) => file.path));
  const accepted = files.filter((file) => !rejected.has(file.path));
  for (const file of files.filter((candidate) => rejected.has(candidate.path))) {
    const complaint = `extension ${ownerOf(file)} fails the type check:\n${rejected.get(file.path)}`;
    if (file.source === "target") throw new GiveUpError("baseline", complaint);
    log(`${complaint}\nIt is not loaded.`);
  }
  const allowedRoots = [dirs.factory, dirname(dirs.target)];
  const loaded = await Promise.all(accepted.map((file) => importExtension(file, allowedRoots)));
  try {
    return resolveExtensions(loaded);
  } catch (error) {
    throw new GiveUpError("baseline", `extensions cannot load together: ${(error as Error).message}`);
  }
}

async function importExtension(file: ExtensionFile, allowedRoots: readonly string[]): Promise<LoadedExtension> {
  try {
    const module = (await import(pathToFileURL(file.path).href)) as { default?: unknown };
    const extension = parseExtension(module.default);
    assertToolFilesConfined(extension, allowedRoots);
    return { name: file.name, source: file.source, extension };
  } catch (error) {
    throw new GiveUpError("baseline", `extension ${ownerOf(file)} failed to load: ${(error as Error).message}`);
  }
}
