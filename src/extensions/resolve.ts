import type { Extension } from "./types.ts";
import type { ExtensionSet } from "./set.ts";

export type ExtensionSource = "factory" | "target";

export interface LoadedExtension {
  name: string;
  source: ExtensionSource;
  extension: Extension;
}

const SOURCE_ORDER: readonly ExtensionSource[] = ["factory", "target"];

export function ownerOf(entry: Pick<LoadedExtension, "name" | "source">): string {
  return `${entry.source}:${entry.name}`;
}

// List slots take everything, factory first, then target, each in name order; a single slot goes to the last filler, and two from one source fail.
export function resolveExtensions(loaded: readonly LoadedExtension[]): ExtensionSet {
  const ordered = [...loaded].sort(byLoadOrder);
  const set: ExtensionSet = {
    owners: ordered.map(ownerOf),
    tools: [],
    hooks: [],
    roleAdditions: new Map(),
    roleReplacements: new Map(),
    decisionOptions: new Map(),
  };
  const holders = new Map<string, LoadedExtension>();
  const claim = (slot: string, entry: LoadedExtension) => {
    const holder = holders.get(slot);
    if (holder?.source === entry.source) throw new Error(`${ownerOf(holder)} and ${ownerOf(entry)} both fill the single slot ${slot}`);
    holders.set(slot, entry);
  };
  for (const entry of ordered) {
    addLists(set, entry);
    addSingles(set, entry, claim);
  }
  return set;
}

function byLoadOrder(left: LoadedExtension, right: LoadedExtension): number {
  const bySource = SOURCE_ORDER.indexOf(left.source) - SOURCE_ORDER.indexOf(right.source);
  if (bySource !== 0) return bySource;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function addLists(set: ExtensionSet, entry: LoadedExtension): void {
  const { extension } = entry;
  const owner = ownerOf(entry);
  for (const tool of extension.tools ?? []) {
    if (set.tools.some((known) => known.name === tool.name)) throw new Error(`tool ${tool.name} is filled twice (${owner})`);
    set.tools.push(tool);
  }
  for (const hook of extension.phaseHooks ?? []) set.hooks.push({ owner, value: hook });
  for (const [role, text] of Object.entries(extension.rolePromptAdditions ?? {})) {
    set.roleAdditions.set(role, [...(set.roleAdditions.get(role) ?? []), text]);
  }
}

function addSingles(set: ExtensionSet, entry: LoadedExtension, claim: (slot: string, entry: LoadedExtension) => void): void {
  const { extension } = entry;
  const owner = ownerOf(entry);
  for (const [role, text] of Object.entries(extension.rolePromptReplacements ?? {})) {
    claim(`role prompt replacement ${role}`, entry);
    set.roleReplacements.set(role, text);
  }
  for (const [point, options] of Object.entries(extension.decisionPointOptions ?? {})) {
    claim(`decision point options ${point}`, entry);
    set.decisionOptions.set(point, options as Record<string, string>);
  }
  if (extension.sandboxBackend) {
    claim("sandbox backend", entry);
    set.sandbox = { owner, value: extension.sandboxBackend };
  }
  if (extension.harnessAdapter) {
    claim("harness adapter", entry);
    set.harness = { owner, value: extension.harnessAdapter };
  }
}
