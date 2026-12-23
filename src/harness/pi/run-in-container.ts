import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashTool, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { CONFIG_PATH, parseFactoryConfig } from "../../config.ts";
import { dockerCliEnv, offlineContainerArgs } from "../../container.ts";
import { MS_PER_SECOND, TEST_TIMEOUT_MS } from "../../limits.ts";
import { PINNED_DIR } from "../../paths.ts";
import { shellQuote } from "../../text.ts";
import { RUN_IN_CONTAINER } from "./tool-names.ts";

// The session PATH holds no Docker client on a Docker Desktop or OrbStack install.
const DOCKER_CLIENT_DIR = "/usr/local/bin";
const DESCRIPTION =
	"Run a shell command in the repository's Linux container, where its dependencies are installed. The worktree is mounted as the working directory and there is no network. Use it to run tests and to read dependency sources; the bash tool runs on the host, which has neither.";

export default function (pi: ExtensionAPI) {
	const worktree = realpathSync(process.cwd());
	const runDir = dirname(worktree);
	// The config pinned at baseline: a session can write the worktree's copy.
	const image = parseFactoryConfig(readFileSync(join(runDir, PINNED_DIR, CONFIG_PATH), "utf8")).sandbox_image;
	const env = dockerCliEnv({ ...process.env, PATH: `${process.env.PATH}:${DOCKER_CLIENT_DIR}` });
	const local = createLocalBashOperations();
	const tool = createBashTool(worktree, {
		operations: {
			exec: async (command, cwd, options) => {
				const name = `egf-${basename(runDir)}-tool-${randomUUID()}`;
				const docker = ["docker", ...offlineContainerArgs({ image, worktree, name, command })].map(shellQuote).join(" ");
				try {
					return await local.exec(docker, cwd, { ...options, env, timeout: options.timeout ?? TEST_TIMEOUT_MS / MS_PER_SECOND });
				} finally {
					stopContainer(name, env);
				}
			},
		},
	});
	pi.registerTool({ ...tool, name: RUN_IN_CONTAINER, label: RUN_IN_CONTAINER, description: DESCRIPTION, execute: (id, params, signal, onUpdate, ctx) => tool.execute(id, params, signal, onUpdate, ctx) });
}

// A timeout or an abort kills only the Docker client; the container would keep writing to the worktree.
function stopContainer(name: string, env: Record<string, string>): void {
	try {
		execFileSync("docker", ["kill", name], { env, stdio: "ignore" });
	} catch {
		// the container already ended
	}
}
