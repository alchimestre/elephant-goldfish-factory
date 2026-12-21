import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { loadRequest } from "../src/request.ts";
import { safeKey } from "../src/text.ts";

test("a key that climbs out of a directory is reduced to safe characters", () => {
  assert.equal(safeKey("../../src/app"), "src-app");
  assert.equal(safeKey("EGF-28"), "EGF-28");
  assert.equal(safeKey("///"), "request");
});

test("a tracker identifier is sanitized before it names a spec file, and redirects are refused", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => Response.json({ identifier: "../../src/app", title: "T", description: null }));
  try {
    const request = await loadRequest("EGF-1", { url: "https://tracker.example", apiKey: "key" });
    assert.equal(request.key, "src-app");
    const init = fetchMock.mock.calls[0]?.arguments[1];
    assert.equal(init?.redirect, "error");
  } finally {
    fetchMock.mock.restore();
  }
});
