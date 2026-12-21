import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashTool, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { CONFINE_FAILED_MARKER, CONFINE_READY_MARKER } from "./confine-marker.ts";
import { BUILTIN_TOOLS, FACTORY_TOOLS_ENV } from "./tool-names.ts";

const PATH_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
const BASH_ENV_NAMES = new Set(["PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "USER", "SHELL"]);
const BASH_ENV_PREFIXES = ["GIT_AUTHOR_", "GIT_COMMITTER_", "PI_SESSION", "PI_MODEL", "PI_PROVIDER", "PI_REASONING"];
const BASH_ENV_FIXED = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: "/var/empty" };
const SANDBOX_SHELL = "/bin/bash";
// Pi starts each command in its own process group and never reaps what a command left behind; the outer shell does, keeping the command's exit code.
const SWEEP_GROUP_AFTER_COMMAND = '; code=$?; for pid in $(pgrep -g $$); do [ "$pid" != "$$" ] && kill -KILL "$pid" 2>/dev/null; done; exit $code';
// srt's profile lets any process read every same-user process's env via sysctl KERN_PROCARGS2; this closes it.
const DENY_FOREIGN_PROCESS_INFO = "(deny process-info* (target others))\n(allow process-info* (target same-sandbox))";
const UNREADABLE_ROOTS = [homedir(), "/tmp", "/private/tmp", "/private/var/folders"];

const gitPath = (cwd: string, flag: string) =>
	realpathSync(execFileSync("git", ["rev-parse", "--path-format=absolute", flag], { cwd }).toString().trim());

const realpathWithMissingTail = (target: string): string => {
	let existing = target;
	const missing: string[] = [];
	while (!existsSync(existing)) {
		missing.unshift(existing.slice(dirname(existing).length + 1));
		existing = dirname(existing);
	}
	return join(realpathSync(existing), ...missing);
};

const resolveToolPath = (raw: string, cwd: string): string => {
	let path = raw.replace(/^@/, "");
	if (path === "~" || path.startsWith("~/")) path = join(homedir(), path.slice(1));
	return realpathWithMissingTail(isAbsolute(path) ? resolve(path) : resolve(cwd, path));
};

// srt passes the seatbelt profile as one single-quoted argument just before the shell; append rules there (last rule wins).
const withForeignProcessInfoDenied = (wrapped: string): string => {
	const marker = `' ${SANDBOX_SHELL} -c `;
	const profileEnd = wrapped.lastIndexOf(marker);
	if (profileEnd < 0) throw new Error("srt wrapper format changed; refusing to run unhardened");
	return `${wrapped.slice(0, profileEnd)}\n${DENY_FOREIGN_PROCESS_INFO}${wrapped.slice(profileEnd)}`;
};

const isInside = (path: string, root: string) => path === root || path.startsWith(root + sep);

// The /usr/bin/git shim writes an xcrun cache under $TMPDIR, which the sandbox forbids; the real binary does not.
const realDeveloperBinDir = (): string => join(execFileSync("xcode-select", ["-p"]).toString().trim(), "usr", "bin");

const scrubbedEnv = (env: NodeJS.ProcessEnv, developerBinDir: string): NodeJS.ProcessEnv => {
	const kept: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) {
		if (BASH_ENV_NAMES.has(name) || BASH_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) kept[name] = value;
	}
	// A PATH entry the sandbox cannot read (Pi's own bin dir under the agent dir) makes npm's script runner exit 255.
	const readableEntries = (kept.PATH ?? "").split(delimiter).filter((entry) => entry && !UNREADABLE_ROOTS.some((root) => isInside(entry, root)));
	const path = [developerBinDir, ...readableEntries].join(delimiter);
	return { ...kept, ...BASH_ENV_FIXED, PATH: path };
};

export default async function (pi: ExtensionAPI) {
	const worktree = realpathSync(process.cwd());
	const gitDirs = existsSync(join(worktree, ".git")) ? [...new Set([gitPath(worktree, "--git-dir"), gitPath(worktree, "--git-common-dir")])] : [];
	// Config and hooks stay read-only: a command must not repoint a remote or plant a hook.
	const gitReadOnly = gitDirs.flatMap((dir) => [join(dir, "config"), join(dir, "config.worktree"), join(dir, "hooks")]);
	// A linked worktree's .git file names its gitdir; trusted git runs outside the sandbox must not be redirected.
	const gitPointerFile = existsSync(join(worktree, ".git")) && statSync(join(worktree, ".git")).isFile() ? [join(worktree, ".git")] : [];
	const roots = [worktree, ...gitDirs];
	const developerBinDir = realDeveloperBinDir();
	const factoryTools = new Set((process.env[FACTORY_TOOLS_ENV] ?? "").split(",").filter(Boolean));

	try {
		await SandboxManager.initialize({
			network: { allowedDomains: [], deniedDomains: [] },
			filesystem: { denyRead: UNREADABLE_ROOTS, allowRead: roots, allowWrite: roots, denyWrite: [...gitReadOnly, ...gitPointerFile] },
		});
	} catch (error) {
		process.stderr.write(`${CONFINE_FAILED_MARKER} ${String(error)}\n`);
		process.exit(1);
	}

	const localOperations = createLocalBashOperations();
	const sandboxedBash = createBashTool(worktree, {
		operations: {
			exec: async (command, cwd, options) => {
				const wrapped = withForeignProcessInfoDenied(await SandboxManager.wrapWithSandbox(command, SANDBOX_SHELL));
				return localOperations.exec(`${wrapped}${SWEEP_GROUP_AFTER_COMMAND}`, cwd, { ...options, env: scrubbedEnv(options.env ?? process.env, developerBinDir) });
			},
		},
	});
	pi.registerTool({ ...sandboxedBash, execute: (id, params, signal, onUpdate, ctx) => sandboxedBash.execute(id, params, signal, onUpdate, ctx) });

	pi.on("tool_call", (event, ctx) => {
		if (!BUILTIN_TOOLS.has(event.toolName) && !factoryTools.has(event.toolName)) return { block: true, reason: `tool ${event.toolName} is not permitted` };
		if (!PATH_TOOLS.has(event.toolName)) return undefined;
		const raw = (event.input as { path?: string }).path ?? ".";
		const resolved = resolveToolPath(raw, ctx.cwd);
		if (!roots.some((root) => isInside(resolved, root))) return { block: true, reason: `path ${raw} resolves outside the run worktree` };
		if (WRITE_TOOLS.has(event.toolName) && [...gitReadOnly, ...gitPointerFile].some((path) => isInside(resolved, path))) {
			return { block: true, reason: `path ${raw} is read-only repo configuration` };
		}
		return undefined;
	});
	process.stderr.write(`${CONFINE_READY_MARKER}\n`);
}
