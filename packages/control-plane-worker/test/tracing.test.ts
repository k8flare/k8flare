import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import worker from "../src/index.ts";

interface Span {
  traceId: string;
  parentSpanId?: string;
  name: string;
  attributes: { key: string; value: { intValue?: string; stringValue?: string } }[];
}

function startCollector(): Promise<{ endpoint: string; spans: Span[]; rawBodies: string[]; close: () => Promise<void> }> {
  const spans: Span[] = [];
  const rawBodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      rawBodies.push(body);
      const trace = JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] };
      spans.push(...trace.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)));
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        spans,
        rawBodies,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function context() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil(promise: Promise<unknown>) { pending.push(promise); }, passThroughOnException() {} },
    drain: () => Promise.all(pending),
  };
}

function attributes(span: Span): Record<string, string> {
  return Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? ""]));
}

test("an API request exports a root span with safe request attributes and child hops", async () => {
  const collector = await startCollector();
  try {
    const { ctx, drain } = context();
    const response = await worker.fetch(new Request("https://api.example/apis/apps/v1/namespaces/default/deployments/demo?token=secret-query-token", {
      method: "PATCH",
      headers: { Authorization: "Bearer secret-header-token", "User-Agent": "kubectl/test" },
      body: "secret-body",
    }), { OTEL_ENDPOINT: collector.endpoint, __apiserver: async () => new Response(null, { status: 201 }) } as Env, ctx as ExecutionContext);
    assert.equal(response.status, 201);
    await drain();
    assert.equal(collector.spans.length, 2);
    const root = collector.spans.find((s) => s.parentSpanId === undefined)!;
    const hop = collector.spans.find((s) => s.parentSpanId !== undefined)!;
    assert.equal(root.name, "PATCH /apps/v1/deployments/{name}");
    assert.equal(hop.name, "worker.fetch");
    assert.equal(hop.traceId, root.traceId);
    assert.equal(hop.parentSpanId, root.spanId);
    assert.deepEqual(attributes(root), {
      "http.request.method": "PATCH",
      "k8s.verb": "PATCH",
      "k8s.resource": "deployments",
      "k8s.namespace": "default",
      "user_agent.original": "kubectl/test",
      "http.status_code": "201",
      "http.response.status_code": "201",
      "http.server.request.duration": attributes(root)["http.server.request.duration"],
    });
    assert.equal(Number.isNaN(Number(attributes(root)["http.server.request.duration"])), false);
    assert.equal(collector.rawBodies.join("\n").includes("secret-header-token"), false);
    assert.equal(collector.rawBodies.join("\n").includes("secret-query-token"), false);
    assert.equal(collector.rawBodies.join("\n").includes("secret-body"), false);
  } finally {
    await collector.close();
  }
});

test("a controller pass yields a span", async () => {
  const collector = await startCollector();
  try {
    const env = {
      OTEL_ENDPOINT: collector.endpoint,
      CLUSTER: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({ revision: 1, kv: { key: "/vault/component-key", value: btoa("component-key"), modRevision: 1 } }) }) },
      LOADER: { load: async () => ({ fetch: async () => new Response(JSON.stringify({ items: 0, deleted: 0, patched: 0, pending: 0, failed: 0, remaining: 0 }), { status: 200 }) }) },
      ASSETS: {},
    } as unknown as Env;
    const { GarbageCollector } = await import("../src/gc.ts");
    const gc = new GarbageCollector({} as any, env);
    await gc.collect();
    assert.equal(collector.spans.length, 1);
    assert.equal(collector.spans[0].name, "gc.collect");
  } finally {
    await collector.close();
  }
});

test("an audit record relayed through tail is one parseable audit.k8s.io/v1 Event line", () => {
  const logged: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => { logged.push(msg); };
  try {
    const auditRecord = {
      kind: "Event",
      apiVersion: "audit.k8s.io/v1",
      level: "Metadata",
      auditID: "f9d34208-96c2-48a0-9c2b-e1c8b3687391",
      stage: "ResponseComplete",
      requestURI: "/api/v1/namespaces/default/pods",
      verb: "get",
      user: { username: "admin" },
      sourceIPs: ["127.0.0.1"],
      objectRef: { resource: "pods", namespace: "default", apiVersion: "v1" },
      responseStatus: { metadata: {}, code: 200 },
    };
    worker.tail([
      {
        scriptName: "control-plane",
        outcome: "ok",
        cpuTime: 10,
        wallTime: 20,
        logs: [{ message: [`noise before\n${JSON.stringify(auditRecord)}\nnoise after`] }],
      } as any,
    ]);
    const eventLines = logged.filter((l) => l.startsWith('{"kind":"Event","apiVersion":"audit.k8s.io/v1"'));
    assert.equal(eventLines.length, 1);
    const parsed = JSON.parse(eventLines[0]);
    assert.equal(parsed.kind, "Event");
    assert.equal(parsed.apiVersion, "audit.k8s.io/v1");
    assert.equal(parsed.verb, "get");
  } finally {
    console.log = originalLog;
  }
});
