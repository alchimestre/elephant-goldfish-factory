import { execFileSync, spawn } from "node:child_process";
import { KILL_GRACE_MS } from "./limits.ts";

const STREAM_DRAIN_MS = 500;

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface ProcessOptions {
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onTimeout?: () => void;
  // Kill the whole process group when the child exits, so background descendants do not outlive it.
  reapGroupOnExit?: boolean;
}

export interface ProcessHandle {
  result: Promise<ProcessResult>;
  kill: () => void;
}

export interface GroupTracker {
  started(pid: number): void;
  ended(pid: number): void;
}

let groupTracker: GroupTracker | undefined;

// Lets a run record the process groups it started, so a resume can kill the ones a SIGKILLed run process left behind.
export function trackProcessGroups(tracker: GroupTracker | undefined): void {
  groupTracker = tracker;
}

const shutdownHooks = new Set<() => void>();

export function onShutdown(hook: () => void): () => void {
  shutdownHooks.add(hook);
  return () => shutdownHooks.delete(hook);
}

export function runShutdownHooks(): void {
  [...shutdownHooks].forEach((hook) => hook());
}

const PS_ENV = { LC_ALL: "C", PATH: process.env.PATH ?? "" };

// When a process started, as `ps` prints it; with the pid it tells a process from a later one that reused the pid.
export function processStartTime(pid: number): string | undefined {
  try {
    const started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: PS_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return started || undefined;
  } catch {
    return undefined;
  }
}

export function commandLineOf(pid: number): string | undefined {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { env: PS_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

// A leader that is gone leaves the group safe to signal: no new process can take a pid that a live group still uses.
export function killRecordedGroup(pid: number, startedAt: string, signal: NodeJS.Signals): void {
  const leaderStart = processStartTime(pid);
  if (leaderStart !== undefined && leaderStart !== startedAt) return;
  killGroup(pid, signal);
}

export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // the group is already gone
  }
}

function lineSplitter(onLine: ((line: string) => void) | undefined): (text: string) => void {
  let pending = "";
  return (text) => {
    if (!onLine) return;
    const lines = (pending + text).split("\n");
    pending = lines.pop() ?? "";
    lines.filter((line) => line.trim()).forEach(onLine);
  };
}

export function startProcess(command: string, args: string[], options: ProcessOptions): ProcessHandle {
  const startedAt = Date.now();
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const reapGroupOnExit = options.reapGroupOnExit ?? true;
  const trackedPid = child.pid;
  if (trackedPid !== undefined) groupTracker?.started(trackedPid);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const splitStdout = lineSplitter(options.onStdoutLine);
  const splitStderr = lineSplitter(options.onStderrLine);
  const { promise: result, resolve } = Promise.withResolvers<ProcessResult>();
  let timedOut = false;
  let finished = false;
  let escalation: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;

  const kill = () => {
    killGroup(child.pid, "SIGTERM");
    escalation ??= setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
  };
  const forget = onShutdown(() => killGroup(child.pid, "SIGKILL"));
  const timer = setTimeout(() => {
    timedOut = true;
    options.onTimeout?.();
    kill();
  }, options.timeoutMs);

  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (finished) return;
    finished = true;
    [timer, escalation, drain].forEach(clearTimeout);
    forget();
    if (trackedPid !== undefined) groupTracker?.ended(trackedPid);
    resolve({ code, signal, stdout: stdout.join(""), stderr: stderr.join(""), timedOut, durationMs: Date.now() - startedAt });
  };

  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stdout.push(text);
    splitStdout(text);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stderr.push(text);
    splitStderr(text);
  });
  child.on("error", (error) => {
    stderr.push(String(error));
    finish(null, null);
  });
  child.on("exit", (code, signal) => {
    if (reapGroupOnExit) killGroup(child.pid, "SIGKILL");
    drain = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      finish(code, signal);
    }, STREAM_DRAIN_MS);
  });
  child.on("close", finish);
  return { result, kill };
}
