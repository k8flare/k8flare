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

test("an API request exports a root span with safe request attributes", async () => {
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
    assert.equal(collector.spans.length, 1);
    const span = collector.spans[0];
    assert.equal(span.name, "PATCH /apps/v1/deployments/{name}");
    assert.equal(span.parentSpanId, undefined);
    assert.deepEqual(attributes(span), {
      "http.request.method": "PATCH",
      "k8s.verb": "PATCH",
      "k8s.resource": "deployments",
      "k8s.namespace": "default",
      "user_agent.original": "kubectl/test",
      "http.status_code": "201",
      "http.response.status_code": "201",
      "http.server.request.duration": attributes(span)["http.server.request.duration"],
    });
    assert.equal(Number.isNaN(Number(attributes(span)["http.server.request.duration"])), false);
    assert.equal(collector.rawBodies.join("\n").includes("secret-header-token"), false);
    assert.equal(collector.rawBodies.join("\n").includes("secret-query-token"), false);
    assert.equal(collector.rawBodies.join("\n").includes("secret-body"), false);
  } finally {
    await collector.close();
  }
});
