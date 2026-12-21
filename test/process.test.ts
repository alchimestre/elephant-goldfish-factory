import assert from "node:assert/strict";
import { test } from "node:test";
import { startProcess } from "../src/process.ts";

const ENV = { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" };
const SETTLE_MS = 3000;
const POLL_MS = 50;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean): Promise<boolean> {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return condition();
}

function firstPid(stdout: string): number {
  return Number.parseInt(stdout.trim().split("\n")[0] ?? "", 10);
}

test("a timeout returns promptly and kills the background commands in the group", async () => {
  const handle = startProcess("sh", ["-c", "sleep 61 & echo $!; wait"], { env: ENV, timeoutMs: 300 });
  const result = await handle.result;
  const background = firstPid(result.stdout);
  assert.equal(result.timedOut, true);
  assert.ok(result.durationMs < SETTLE_MS, `returned after ${result.durationMs} ms`);
  assert.equal(await waitUntil(() => !isAlive(background)), true);
});

test("a command that exits normally leaves no background descendant", async () => {
  const result = await startProcess("sh", ["-c", "sleep 62 & echo $!"], { env: ENV, timeoutMs: SETTLE_MS }).result;
  assert.equal(await waitUntil(() => !isAlive(firstPid(result.stdout))), true);
});
