import { bindings, defineConfig, defineContainer, defineWorker, exports } from "@cloudflare/config";

const podRuntime = defineContainer({
  name: "k8flare-containerd-spike",
  schedulingPolicy: "durable-object",
  images: { "pod-runtime": { dockerfile: "./image/pod-runtime/Dockerfile" } },
});

const worker = defineWorker({
  name: "k8flare-containerd-spike",
  compatibilityDate: "2026-09-30",
  entrypoint: "./src/index.ts",
  observability: { enabled: true },
  env: {
    POD: bindings.durableObject({ worker: "k8flare-containerd-spike", exportName: "PodSandbox" }),
    INTERCEPT: bindings.worker({ worker: "k8flare-containerd-spike", exportName: "Intercept" }),
  },
  exports: {
    PodSandbox: exports.durableObject({ storage: "sqlite", container: podRuntime }),
    Intercept: exports.worker(),
  },
});

export default defineConfig({ worker, containers: [podRuntime] });
