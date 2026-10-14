import assert from "node:assert/strict";
import { test } from "node:test";
import { Crictl, type ExecResult } from "../src/podkubelet/cri.ts";

test("writeFile sends large content in chunks that each fit one exec argument and reassemble exactly", async () => {
  const files = new Map<string, Uint8Array[]>();
  const sizes: number[] = [];
  const crictl = new Crictl(async (argv: string[]): Promise<ExecResult> => {
    sizes.push(Math.max(...argv.map((a) => new TextEncoder().encode(a).length)));
    const script = argv[2];
    const bytes = Uint8Array.from(atob(argv[5]), (c) => c.charCodeAt(0));
    if (script.includes(">>")) files.get(argv[4])!.push(bytes);
    else files.set(argv[4], [bytes]);
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  const content = "{\"value\":\"" + "é€😀x".repeat(100_000) + "\"}";
  assert.ok(new TextEncoder().encode(content).length > 128 * 1024);
  await crictl.writeFile("/var/lib/k8flare/config/big.json", content);
  const parts = files.get("/var/lib/k8flare/config/big.json")!;
  assert.ok(parts.length > 1);
  assert.ok(Math.max(...sizes) < 128 * 1024);
  const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    joined.set(p, at);
    at += p.length;
  }
  assert.equal(new TextDecoder().decode(joined), content);
});

test("writeFile of empty content still creates the file", async () => {
  const calls: string[][] = [];
  const crictl = new Crictl(async (argv) => {
    calls.push(argv);
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  await crictl.writeFile("/x", "");
  assert.equal(calls.length, 1);
});
