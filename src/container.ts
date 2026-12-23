import { join } from "node:path";
import { CONTAINER_CPUS, CONTAINER_MEMORY, CONTAINER_PIDS_LIMIT, IMAGE_PULL_TIMEOUT_MS, INSTALL_TIMEOUT_MS, TEST_TIMEOUT_MS } from "./limits.ts";
import { startProcess } from "./process.ts";

const CONTAINER_WORKDIR = "/work";
const CONTAINER_HOME = "/tmp";
const IMAGE_INSPECT_TIMEOUT_MS = 30_000;

export interface CommandOutput {
  ok: boolean;
  output: string;
  durationMs: number;
  timedOut: boolean;
  exitCode?: number | null;
}

export interface ContainerJob {
  image: string;
  worktree: string;
  name: string;
  command: string;
}

const DOCKER_CLI_ENV_NAMES = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"];

export function dockerCliEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const entries = DOCKER_CLI_ENV_NAMES.map((name) => [name, env[name]] as const);
  return Object.fromEntries(entries.filter((entry): entry is [string, string] => entry[1] !== undefined));
}

const hostEnv = () => dockerCliEnv(process.env);

async function docker(args: string[], timeoutMs: number, onTimeout?: () => void): Promise<CommandOutput> {
  const result = await startProcess("docker", args, { env: hostEnv(), timeoutMs, onTimeout }).result;
  return { ok: result.code === 0 && !result.timedOut, output: result.stdout + result.stderr, durationMs: result.durationMs, timedOut: result.timedOut, exitCode: result.code };
}

export async function ensureImage(image: string): Promise<void> {
  const inspected = await docker(["image", "inspect", image], IMAGE_INSPECT_TIMEOUT_MS);
  if (inspected.ok) return;
  const pulled = await docker(["pull", image], IMAGE_PULL_TIMEOUT_MS);
  if (!pulled.ok) throw new Error(`image ${image} does not pull:\n${pulled.output}`);
}

// The worktree is the only mount; its .git is read-only so a command cannot repoint the remote or plant a hook.
function containerArgs(job: ContainerJob, network: boolean): string[] {
  return [
    "run", "--rm", "--name", job.name,
    "--user", `${process.getuid?.()}:${process.getgid?.()}`,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", String(CONTAINER_PIDS_LIMIT),
    "--cpus", CONTAINER_CPUS,
    "--memory", CONTAINER_MEMORY,
    ...(network ? [] : ["--network", "none"]),
    "-e", `HOME=${CONTAINER_HOME}`,
    "-v", `${job.worktree}:${CONTAINER_WORKDIR}`,
    "-v", `${join(job.worktree, ".git")}:${CONTAINER_WORKDIR}/.git:ro`,
    "-w", CONTAINER_WORKDIR,
    job.image, "sh", "-c", job.command,
  ];
}

export function offlineContainerArgs(job: ContainerJob): string[] {
  return containerArgs(job, false);
}

function runJob(job: ContainerJob, network: boolean, timeoutMs: number): Promise<CommandOutput> {
  const kill = () => void startProcess("docker", ["kill", job.name], { env: hostEnv(), timeoutMs: IMAGE_INSPECT_TIMEOUT_MS });
  return docker(containerArgs(job, network), timeoutMs, kill);
}

export function runInstall(job: ContainerJob): Promise<CommandOutput> {
  return runJob(job, true, INSTALL_TIMEOUT_MS);
}

export function runTestCommand(job: ContainerJob): Promise<CommandOutput> {
  return runJob(job, false, TEST_TIMEOUT_MS);
}

export async function killRunContainers(runId: string): Promise<void> {
  const listed = await docker(["ps", "-q", "--filter", `name=egf-${runId}-`], IMAGE_INSPECT_TIMEOUT_MS);
  const ids = listed.output.split("\n").map((line) => line.trim()).filter(Boolean);
  if (listed.ok && ids.length > 0) await docker(["kill", ...ids], IMAGE_INSPECT_TIMEOUT_MS);
}

export interface SandboxBackend {
  ensureImage(image: string): Promise<void>;
  install(job: ContainerJob): Promise<CommandOutput>;
  test(job: ContainerJob): Promise<CommandOutput>;
}

export const dockerBackend: SandboxBackend = { ensureImage, install: runInstall, test: runTestCommand };
