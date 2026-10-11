import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function readWranglerConfig() {
  const jsonc = readFileSync(new URL("../../../wrangler.jsonc", import.meta.url), "utf8");
  return JSON.parse(jsonc.replace(/,(\s*[}\]])/g, "$1"));
}

test("the deployed Worker keeps a log and a trace of every invocation", () => {
  const { observability } = readWranglerConfig();
  assert.equal(observability.enabled, true);
  assert.deepEqual(observability.logs, { enabled: true, head_sampling_rate: 1, persist: true });
  assert.deepEqual(observability.traces, { enabled: true, head_sampling_rate: 1, persist: true });
});
