import { WorkerEntrypoint } from "cloudflare:workers";
import { componentToken } from "./componenttoken.ts";
import { loadWasmWorker } from "@k8flare/loader-kit";
import { Trace } from "./otel.ts";

export interface CollectResult {
  items: number;
  deleted: number;
  patched: number;
  pending: number;
  failed: number;
  remaining: number;
}

export class GarbageCollector extends WorkerEntrypoint<Env> {
  async collect(traceparent?: string): Promise<CollectResult | null> {
    const trace = Trace.start(this.env, "gc", traceparent);
    const root = trace.root("gc.collect", traceparent);
    try {
      return await root.measure(async () => {
        const worker = await loadWasmWorker(this.env.LOADER, this.env.ASSETS, "gc", {
          APISERVER: this.env.APISERVER,
          STORAGE: this.env.STORAGE_SVC,
          API_TOKEN: await componentToken(this.env, "gc"),
        }, this.env.APISERVER);
        const headers = new Headers();
        headers.set("traceparent", trace.traceparent(root.context));
        const resp = await worker.fetch("https://gc.internal/collect", { method: "POST", headers });
        const text = await resp.text();
        if (resp.status !== 200) {
          console.log(`gc: status=${resp.status} ${text.slice(0, 200)}`);
          return null;
        }
        return JSON.parse(text) as CollectResult;
      });
    } finally {
      await trace.flush();
    }
  }
}
