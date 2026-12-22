import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { recordGatewayStart, stopGateway } from "../src/harness/hermes.ts";
import { processStartTime } from "../src/process.ts";

const children: ChildProcess[] = [];
const homes: string[] = [];

afterEach(() => {
  children.splice(0).forEach((child) => child.kill("SIGKILL"));
  homes.splice(0).forEach((home) => rmSync(home, { recursive: true, force: true }));
});

// A process whose command line contains "hermes", standing in for a gateway.
async function fakeGateway(hermesHome: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()", "hermes"], { stdio: ["pipe", "ignore", "ignore"] });
  children.push(child);
  await once(child, "spawn");
  writeFileSync(join(hermesHome, "gateway.pid"), JSON.stringify({ pid: child.pid }));
  return child;
}

function hermesHome(): string {
  const home = mkdtempSync(join(tmpdir(), "egf-gateway-test-"));
  homes.push(home);
  return home;
}

test("a gateway whose start time was recorded is stopped", async () => {
  const home = hermesHome();
  const gateway = await fakeGateway(home);
  recordGatewayStart(home);
  assert.equal(stopGateway(home), gateway.pid);
});

test("a pid that now belongs to a process started later is left alone, even with hermes in its command line", async () => {
  const home = hermesHome();
  const gateway = await fakeGateway(home);
  recordGatewayStart(home);
  writeFileSync(join(home, "gateway.start"), JSON.stringify({ pid: gateway.pid, startedAt: `${processStartTime(gateway.pid!)} earlier` }));
  assert.equal(stopGateway(home), undefined);
});

test("a gateway not yet recorded is known by its command line", async () => {
  const home = hermesHome();
  const gateway = await fakeGateway(home);
  assert.equal(stopGateway(home), gateway.pid);
});
