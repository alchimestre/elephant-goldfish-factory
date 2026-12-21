import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { GiveUpError } from "../errors.ts";
import { log } from "../log.ts";
import { ownerOf, resolveExtensions, type ExtensionSource, type LoadedExtension } from "./resolve.ts";
import type { ExtensionSet } from "./set.ts";
import { typeCheck } from "./typecheck.ts";
import { parseExtension } from "./validate.ts";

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
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".d.ts"))
    .sort()
    .map((entry) => ({ name: basename(entry, ".ts"), source, path: join(dir, entry) }));
}

// A file that fails the type check is reported and left out; one that throws on import, is malformed or collides on a single slot gives the run up.
export async function loadExtensions(dirs: ExtensionDirs): Promise<ExtensionSet> {
  const files = [...listExtensionFiles(dirs.factory, "factory"), ...listExtensionFiles(dirs.target, "target")];
  const rejected = await typeCheck(files.map((file) => file.path));
  const accepted = files.filter((file) => !rejected.has(file.path));
  for (const file of files.filter((candidate) => rejected.has(candidate.path))) {
    log(`extension ${ownerOf(file)} fails the type check and is not loaded:\n${rejected.get(file.path)}`);
  }
  const loaded = await Promise.all(accepted.map(importExtension));
  try {
    return resolveExtensions(loaded);
  } catch (error) {
    throw new GiveUpError("baseline", `extensions cannot load together: ${(error as Error).message}`);
  }
}

async function importExtension(file: ExtensionFile): Promise<LoadedExtension> {
  try {
    const module = (await import(pathToFileURL(file.path).href)) as { default?: unknown };
    return { name: file.name, source: file.source, extension: parseExtension(module.default) };
  } catch (error) {
    throw new GiveUpError("baseline", `extension ${ownerOf(file)} failed to load: ${(error as Error).message}`);
  }
}
