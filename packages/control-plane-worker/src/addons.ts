import { loadWasmWorker } from "@k8flare/loader-kit";
import { componentToken } from "./componenttoken.ts";
import { Trace } from "./otel.ts";

const DEPLOY_TIMEOUT_MS = 120_000;
const HELM_TIMEOUT_MS = 300_000;

async function userManifests(bucket: R2Bucket): Promise<Record<string, string>> {
  const manifests: Record<string, string> = {};
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ cursor });
    for (const object of listed.objects) {
      const body = await bucket.get(object.key);
      if (body) manifests[object.key] = await body.text();
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return manifests;
}

async function addonsWorker(env: Env): Promise<Fetcher> {
  return loadWasmWorker(env.LOADER, env.ASSETS, "addons", {
    APISERVER: env.APISERVER,
    API_TOKEN: await componentToken(env, "addons"),
    DISABLE: env.DISABLE,
    OUTBOUND: env.OUTBOUND,
  }, env.APISERVER);
}

export async function deployAddons(env: Env, traceparent?: string): Promise<boolean> {
  const trace = Trace.start(env, "addons", traceparent);
  const root = trace.root("addons.deploy", traceparent);
  try {
    return await root.measure(async () => {
      const worker = await addonsWorker(env);
      const headers = new Headers();
      headers.set("traceparent", trace.traceparent(root.context));
      const resp = await worker.fetch("https://addons.internal/deploy", {
        method: "POST",
        headers,
        body: JSON.stringify(await userManifests(env.MANIFESTS_R2)),
        signal: AbortSignal.timeout(DEPLOY_TIMEOUT_MS),
      });
      const text = await resp.text();
      if (resp.status !== 200) console.log(`addons: deploy status=${resp.status} ${text.slice(0, 200)}`);
      return resp.status === 200;
    });
  } catch (err) {
    console.log(`addons: deploy failed: ${String(err)}`);
    return false;
  } finally {
    await trace.flush();
  }
}

export async function reconcileHelm(env: Env, traceparent?: string): Promise<{ ok: boolean; nextMs: number }> {
  const trace = Trace.start(env, "addons", traceparent);
  const root = trace.root("helm.reconcile", traceparent);
  try {
    return await root.measure(async () => {
      const worker = await addonsWorker(env);
      const headers = new Headers();
      headers.set("traceparent", trace.traceparent(root.context));
      const resp = await worker.fetch("https://addons.internal/helm", {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(HELM_TIMEOUT_MS),
      });
      const text = await resp.text();
      if (resp.status !== 200) {
        console.log(`helm: reconcile status=${resp.status} ${text.slice(0, 200)}`);
        return { ok: false, nextMs: 0 };
      }
      return { ok: true, nextMs: (JSON.parse(text) as { nextMs?: number }).nextMs ?? 0 };
    });
  } catch (err) {
    console.log(`helm: reconcile failed: ${String(err)}`);
    return { ok: false, nextMs: 0 };
  } finally {
    await trace.flush();
  }
}
