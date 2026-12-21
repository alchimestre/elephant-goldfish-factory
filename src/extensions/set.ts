import type { SandboxBackend } from "../container.ts";
import type { HarnessAdapter, PhaseHook, ToolSlot } from "./types.ts";

export interface Owned<T> {
  owner: string;
  value: T;
}

export interface ExtensionSet {
  owners: string[];
  tools: ToolSlot[];
  hooks: Owned<PhaseHook>[];
  roleAdditions: Map<string, string[]>;
  roleReplacements: Map<string, string>;
  decisionOptions: Map<string, Record<string, string>>;
  sandbox?: Owned<SandboxBackend>;
  harness?: Owned<HarnessAdapter>;
}

export const EMPTY_EXTENSIONS: ExtensionSet = {
  owners: [],
  tools: [],
  hooks: [],
  roleAdditions: new Map(),
  roleReplacements: new Map(),
  decisionOptions: new Map(),
};

// A run process executes one run, so the set it loaded at its start is process-wide; call sites such as role loading have no run context.
let active = EMPTY_EXTENSIONS;
let scratchDir = "";

export function activateExtensions(set: ExtensionSet, scratch: string): void {
  active = set;
  scratchDir = scratch;
}

export function activeExtensions(): ExtensionSet {
  return active;
}

export function activeScratchDir(): string {
  return scratchDir;
}
