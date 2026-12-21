import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, type GitContext } from "./git.ts";

const FACTORY_DIR = ".factory";
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
const TREE_ENTRY = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/;

// Sessions can write anywhere in the worktree, `.factory/` included, so the run reads the factory's files from the commit it started from.
// Only regular files are copied: a symlink or a submodule entry in that directory is left out.
export function exportPinnedFactoryFiles(context: GitContext, sha: string, destination: string): void {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  const listing = git(context, ["ls-tree", "-r", "-z", "--full-tree", sha, "--", FACTORY_DIR]);
  for (const record of listing.split("\0").filter(Boolean)) {
    const entry = TREE_ENTRY.exec(record);
    if (!entry || entry[2] !== "blob" || !REGULAR_FILE_MODES.has(entry[1]!)) continue;
    const target = join(destination, entry[4]!);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, git(context, ["cat-file", "blob", entry[3]!]));
  }
}
