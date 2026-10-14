import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { KEEPALIVE_INTERVAL_MS, PodKubelet, STATUS_POLL_INTERVAL_MS } from "../src/podkubelet/kubelet.ts";
import type { Pod, PodContainer } from "../src/podkubelet/spec.ts";

interface Deferred {
  resolve(): void;
  reject(err: unknown): void;
}

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out += new TextDecoder().decode(value);
  }
}

interface FakeCRIContainer {
  id: string;
  name: string;
  attempt: number;
  state: "CONTAINER_CREATED" | "CONTAINER_RUNNING" | "CONTAINER_EXITED";
  exitCode: number;
  config: Record<string, any>;
}

class FakeCRI {
  calls: string[] = [];
  files = new Map<string, string>();
  images = new Map<string, { id: string; repoDigests: string[] }>();
  pullAuths: Array<string | undefined> = [];
  failPulls = new Set<string>();
  failStarts = 0;
  containers: FakeCRIContainer[] = [];
  stopTimeouts: Record<string, number> = {};
  notReady = 0;
  execExit = 0;
  sandboxes = 0;
  private nextID = 1;

  byName(name: string): FakeCRIContainer {
    const found = [...this.containers].reverse().find((c) => c.name === name);
    if (!found) throw new Error(`no container ${name}`);
    return found;
  }

  exit(name: string, code: number): void {
    const c = this.byName(name);
    c.state = "CONTAINER_EXITED";
    c.exitCode = code;
  }

  handle(argv: string[]): { exitCode: number; stdout: string; stderr: string } {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const fail = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
    if (argv[0] === "sh") {
      if (argv[3] === "write") {
        const text = new TextDecoder().decode(Uint8Array.from(atob(argv[5]), (ch) => ch.charCodeAt(0)));
        const append = argv[2].includes(">>");
        this.files.set(argv[4], append ? (this.files.get(argv[4]) ?? "") + text : text);
        if (!append) this.calls.push(`write ${argv[4]}`);
      } else {
        this.calls.push(`volume ${argv[4]}`);
      }
      return ok();
    }
    const [, cmd, ...rest] = argv;
    switch (cmd) {
      case "version":
        if (this.notReady > 0) {
          this.notReady--;
          return fail("connection refused");
        }
        return ok("Version: 0.1.0");
      case "runp":
        this.calls.push("runp");
        this.sandboxes++;
        return ok(`sandbox-${this.sandboxes}`);
      case "stopp":
        this.calls.push("stopp");
        return ok();
      case "rmp":
        this.calls.push("rmp");
        return ok();
      case "inspecti": {
        const image = this.images.get(rest[rest.length - 1]);
        return image ? ok(JSON.stringify({ status: image })) : fail("image not found");
      }
      case "pull": {
        const image = rest[rest.length - 1];
        const auth = rest.indexOf("--auth") >= 0 ? rest[rest.indexOf("--auth") + 1] : undefined;
        this.calls.push(`pull ${image}`);
        this.pullAuths.push(auth);
        if (this.failPulls.has(image)) return fail(`failed to pull and unpack image "${image}": pull access denied`);
        this.images.set(image, { id: `sha256:id-${image}`, repoDigests: [`${image.split(":")[0]}@sha256:digest-${image}`] });
        return ok(`Image is up to date for ${image}`);
      }
      case "create": {
        const config = JSON.parse(this.files.get(rest[1])!);
        if (this.containers.some((c) => c.name === config.metadata.name && c.attempt === config.metadata.attempt)) return fail("name is reserved");
        const id = `c-${this.nextID++}`;
        this.containers.push({ id, name: config.metadata.name, attempt: config.metadata.attempt, state: "CONTAINER_CREATED", exitCode: 0, config });
        this.calls.push(`create ${config.metadata.name}`);
        return ok(id);
      }
      case "start": {
        const c = this.containers.find((x) => x.id === rest[0])!;
        if (this.failStarts > 0) {
          this.failStarts--;
          return fail("failed to start container: exec format error");
        }
        c.state = "CONTAINER_RUNNING";
        this.calls.push(`start ${c.name}`);
        return ok(c.id);
      }
      case "stop": {
        const c = this.containers.find((x) => x.id === rest[rest.length - 1])!;
        this.calls.push(`stop ${c.name}`);
        this.stopTimeouts[c.name] = Number(rest[rest.indexOf("--timeout") + 1]);
        if (c.state === "CONTAINER_RUNNING") {
          c.state = "CONTAINER_EXITED";
          c.exitCode = 143;
        }
        return ok(c.id);
      }
      case "rm":
        this.containers = this.containers.filter((c) => c.id !== rest[rest.length - 1]);
        return ok();
      case "ps":
        return ok(JSON.stringify({ containers: this.containers.map((c) => ({ id: c.id, state: c.state, metadata: { name: c.name, attempt: c.attempt } })) }));
      case "inspect": {
        const c = this.containers.find((x) => x.id === rest[rest.length - 1])!;
        return ok(JSON.stringify({ status: { state: c.state, exitCode: c.exitCode, reason: c.exitCode === 0 ? "Completed" : "Error", message: "", finishedAt: new Date().toISOString() } }));
      }
      case "exec":
        return { exitCode: this.execExit, stdout: "", stderr: "" };
    }
    return fail(`unexpected crictl ${cmd}`);
  }
}

class FakeProcess {
  readonly cmd: string[];
  readonly options: ContainerExecOptions;
  readonly stdin: WritableStream | null = null;
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null = null;
  readonly pid = 42;
  readonly isPty: boolean;
  readonly exitCode: Promise<number>;
  readonly stdinText: Promise<string> | null;
  resizes: Array<[number, number]> = [];
  killed: number[] = [];
  private exit!: (code: number) => void;
  private closeStdout = () => {};
  private readonly cri: FakeCRI;

  constructor(cmd: string[], options: ContainerExecOptions, cri: FakeCRI) {
    this.cmd = cmd;
    this.options = options;
    this.cri = cri;
    this.isPty = Boolean(options.pty);
    this.exitCode = new Promise<number>((resolve) => {
      this.exit = resolve;
    });
    this.stdinText = options.stdin instanceof ReadableStream ? readText(options.stdin) : null;
    this.stdout =
      options.stdout === "pipe"
        ? new ReadableStream<Uint8Array>({
            start: (c) => {
              c.enqueue(new TextEncoder().encode(cmd.join(" ")));
              this.closeStdout = () => c.close();
            },
          })
        : null;
  }

  finish(code: number): void {
    this.closeStdout();
    this.exit(code);
  }

  async output() {
    const result = this.cri.handle(this.cmd);
    this.finish(result.exitCode);
    return { exitCode: result.exitCode, stdout: new TextEncoder().encode(result.stdout).buffer as ArrayBuffer, stderr: new TextEncoder().encode(result.stderr).buffer as ArrayBuffer };
  }

  kill(signal = 15): void {
    this.killed.push(signal);
    this.finish(128 + signal);
  }

  resize(cols: number, rows: number): void {
    this.resizes.push([cols, rows]);
  }
}

class FakeContainer {
  running = false;
  starts: ContainerStartupOptions[] = [];
  destroyed = 0;
  intercepts: string[] = [];
  inactivity: number[] = [];
  exits: Deferred[] = [];
  images: Record<string, string> = { "pod-runtime": "registry.cloudflare.com/acct/pod-runtime@sha256:deadbeef" };
  probeStatus = 200;
  served: Array<{ port: number; url: string; host: string | null }> = [];
  sockets: Array<{ port: number; received: Promise<string>; close: () => void }> = [];
  processes: FakeProcess[] = [];
  readonly cri = new FakeCRI();

  start(options: ContainerStartupOptions): void {
    this.starts.push(options);
    this.running = true;
  }

  monitor(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.exits.push({
        resolve: () => {
          this.running = false;
          resolve();
        },
        reject: (err) => {
          this.running = false;
          reject(err);
        },
      });
    });
  }

  async destroy(): Promise<void> {
    this.destroyed++;
    this.running = false;
  }

  getTcpPort(port: number) {
    return {
      fetch: async (input: string | Request) => {
        const request = typeof input === "string" ? new Request(input) : input;
        this.served.push({ port, url: request.url, host: request.headers.get("Host") });
        return new Response(`hi from ${port}`, { status: this.probeStatus });
      },
      connect: () => {
        const input = new TransformStream<Uint8Array, Uint8Array>();
        const received = readText(input.readable);
        let closeOutput = () => {};
        const readable = new ReadableStream<Uint8Array>({
          start: (c) => {
            c.enqueue(new TextEncoder().encode(`echo ${port}`));
            closeOutput = () => c.close();
          },
        });
        this.sockets.push({ port, received, close: () => closeOutput() });
        return { opened: Promise.resolve({}), readable, writable: input.writable, close: async () => closeOutput() };
      },
      port,
    };
  }

  async exec(cmd: string[], options: ContainerExecOptions = {}) {
    const proc = new FakeProcess(cmd, options, this.cri);
    this.processes.push(proc);
    return proc;
  }

  async setInactivityTimeout(ms: number): Promise<void> {
    this.inactivity.push(ms);
  }

  async interceptAllOutboundHttp(): Promise<void> {
    this.intercepts.push("all-http");
  }

  async interceptOutboundHttps(addr: string): Promise<void> {
    this.intercepts.push(`https:${addr}`);
  }
}

class FakeStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;

  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.data.get(key)) as T | undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async deleteAll(): Promise<void> {
    this.data.clear();
  }

  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

class FakeLedger {
  released: string[] = [];
  running: Array<[string, boolean]> = [];

  async claim(uid: string, namespace: string, name: string, cidr: string) {
    return { uid, namespace, name, podIP: cidr.startsWith("10.42.255.") ? "10.42.255.2" : "10.42.0.2", running: false, updatedAt: 0 };
  }

  async setRunning(uid: string, running: boolean) {
    this.running.push([uid, running]);
  }

  async release(uid: string) {
    this.released.push(uid);
  }

  async byIP(podIP: string) {
    return podIP === "10.42.255.9" ? { uid: "uid-9", namespace: "default", name: "peer", podIP, running: true, updatedAt: 0 } : null;
  }
}

class FakeAPIServer {
  pod: Pod | null;
  node: Record<string, unknown> | null = null;
  configMaps: Record<string, Record<string, string>> = {};
  secrets: Record<string, Record<string, string>> = {};
  events: Array<{ type: string; reason: string; message: string }> = [];
  statuses: Pod["status"][] = [];
  deletes: Array<{ name: string; body: Record<string, unknown> }> = [];
  tokens = 0;
  requests: Array<{ method: string; path: string; auth: string | null }> = [];
  services: Record<string, Record<string, unknown>> = {};
  slices: Record<string, unknown>[] = [];

  constructor(pod: Pod) {
    this.pod = pod;
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    this.requests.push({ method: request.method, path, auth: request.headers.get("Authorization") });
    if (request.method === "GET" && /\/pods\/[^/]+$/.test(path)) return this.pod ? Response.json(this.pod) : new Response("nf", { status: 404 });
    if (request.method === "GET" && path.startsWith("/api/v1/nodes/")) return this.node ? Response.json(this.node) : new Response("nf", { status: 404 });
    if (request.method === "GET" && path.includes("/configmaps/")) {
      const cm = this.configMaps[path.split("/").pop()!];
      return cm ? Response.json({ data: cm }) : new Response("nf", { status: 404 });
    }
    if (request.method === "GET" && path.includes("/secrets/")) {
      const secret = this.secrets[path.split("/").pop()!];
      return secret ? Response.json({ data: Object.fromEntries(Object.entries(secret).map(([k, v]) => [k, btoa(v)])) }) : new Response("nf", { status: 404 });
    }
    if (request.method === "GET" && /\/services\/[^/]+$/.test(path)) {
      const svc = this.services[path.split("/").pop()!];
      return svc ? Response.json(svc) : new Response("nf", { status: 404 });
    }
    if (request.method === "GET" && path === "/api/v1/services") {
      const ip = url.searchParams.get("fieldSelector")?.replace("spec.clusterIP=", "");
      return Response.json({ kind: "ServiceList", items: Object.values(this.services).filter((s) => (s.spec as { clusterIP?: string }).clusterIP === ip) });
    }
    if (request.method === "GET" && path.endsWith("/endpointslices")) {
      const name = url.searchParams.get("labelSelector")?.replace("kubernetes.io/service-name=", "");
      return Response.json({ kind: "EndpointSliceList", items: this.slices.filter((s) => (s.metadata as { labels: Record<string, string> }).labels["kubernetes.io/service-name"] === name) });
    }
    if (request.method === "PUT" && path.endsWith("/status")) {
      if (!this.pod) return new Response("nf", { status: 404 });
      const body = (await request.json()) as Pod;
      this.pod = { ...this.pod, status: body.status };
      this.statuses.push(body.status);
      return Response.json(this.pod);
    }
    if (request.method === "DELETE") {
      this.deletes.push({ name: path.split("/").pop()!, body: (await request.json()) as Record<string, unknown> });
      this.pod = null;
      return Response.json({ kind: "Status", status: "Success" });
    }
    if (request.method === "POST" && path.endsWith("/events")) {
      const ev = (await request.json()) as { type: string; reason: string; message: string };
      this.events.push({ type: ev.type, reason: ev.reason, message: ev.message });
      return Response.json(ev, { status: 201 });
    }
    if (request.method === "POST" && path.endsWith("/token")) {
      this.tokens++;
      return Response.json({ status: { token: `sa-token-${this.tokens}`, expirationTimestamp: new Date(Date.now() + 3600_000).toISOString() } });
    }
    if (path === "/api/v1/namespaces/default/pods" || path.startsWith("/api/")) return Response.json({ kind: "PodList", items: [] });
    return new Response("unexpected", { status: 500 });
  }
}

const realNow = Date.now;
let clockOffset = 0;

afterEach(() => {
  Date.now = realNow;
  clockOffset = 0;
});

function makePod(overrides: Partial<Pod["spec"]> = {}, metadata: Partial<Pod["metadata"]> = {}): Pod {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "web", namespace: "default", uid: "uid-1", annotations: { "containers.k8flare.com/instance": "lite" }, ...metadata },
    spec: { nodeName: "cloudflare", serviceAccountName: "web-sa", containers: [{ name: "app", image: "nginx:1.27", env: [{ name: "GREETING", valueFrom: { configMapKeyRef: { name: "cm", key: "hello" } } }] }], ...overrides },
  };
}

async function harness(pod: Pod) {
  Date.now = () => realNow() + clockOffset;
  const container = new FakeContainer();
  const cri = container.cri;
  const storage = new FakeStorage();
  const ledger = new FakeLedger();
  const api = new FakeAPIServer(pod);
  api.configMaps.cm = { hello: "world" };
  const waits: Promise<unknown>[] = [];
  const peers: Array<{ uid: string; port: number; url: string; host: string | null }> = [];
  const podKubelet = {
    idFromName: (n: string) => n,
    get: (id: unknown) => ({
      fetch: async () => new Response("self"),
      ingress: async (port: number, request: Request) => {
        peers.push({ uid: String(id), port, url: request.url, host: request.headers.get("Host") });
        return new Response(`peer ${id}:${port}`);
      },
    }),
  };
  const ctx = {
    id: { name: pod.metadata.uid },
    exports: { PodKubelet: podKubelet },
    storage,
    container,
    blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  };
  const env = {
    CLUSTER_UID: "",
    CLUSTER: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({ revision: 1, kv: { key: "/vault/component-key", value: btoa("component-key"), modRevision: 1 } }) }) },
    POD_LEDGER: { idFromName: (n: string) => n, get: () => ledger },
    __apiserver: (request: Request) => api.handle(request),
  };
  const kubelet = new PodKubelet(ctx as unknown as DurableObjectState, env as unknown as Env);
  await new Promise((r) => setImmediate(r));
  const settle = async () => {
    while (waits.length > 0) await waits.splice(0).reduce((p, w) => p.then(() => w), Promise.resolve() as Promise<unknown>);
  };
  const exit = async (err?: unknown) => {
    const d = container.exits.shift()!;
    if (err === undefined) d.resolve();
    else d.reject(err);
    await new Promise((r) => setTimeout(r, 0));
    await settle();
  };
  const tick = async (ms: number) => {
    clockOffset += ms;
    await kubelet.alarm();
    await settle();
  };
  const reconcile = async () => {
    await kubelet.reconcile({ namespace: "default", name: pod.metadata.name });
    await kubelet.alarm();
    await settle();
  };
  return { container, cri, storage, ledger, api, kubelet, settle, exit, tick, reconcile, peers };
}

function endpointSlice(service: string, endpoints: Array<Record<string, unknown>>, port = 8080, name = "http"): Record<string, unknown> {
  return { metadata: { name: `${service}-x`, namespace: "default", labels: { "kubernetes.io/service-name": service } }, addressType: "IPv4", endpoints, ports: [{ name, port }] };
}

const latest = <T>(items: T[]): T => items[items.length - 1];

function restartAlarm(h: Awaited<ReturnType<typeof harness>>): number {
  return (h.storage.data.get("state") as { alarms: Record<string, number> }).alarms.restart;
}

function appStatus(h: Awaited<ReturnType<typeof harness>>, name = "app") {
  return latest(h.api.statuses)!.containerStatuses!.find((c) => c.name === name)!;
}

function initStatus(h: Awaited<ReturnType<typeof harness>>, name: string) {
  return latest(h.api.statuses)!.initContainerStatuses!.find((c) => c.name === name)!;
}

test("a bound Pod gets a sandbox, pulls its image, starts the container with the mapped config and reports Running/Ready", async () => {
  const pod = makePod({
    volumes: [{ name: "scratch", emptyDir: {} }],
    containers: [
      {
        name: "app",
        image: "nginx:1.27",
        command: ["nginx"],
        args: ["-g", "daemon off; # $(GREETING)"],
        workingDir: "/srv",
        securityContext: { runAsUser: 101, runAsGroup: 102 },
        env: [{ name: "GREETING", valueFrom: { configMapKeyRef: { name: "cm", key: "hello" } } }],
        volumeMounts: [{ name: "scratch", mountPath: "/data" }],
      },
    ],
  });
  const h = await harness(pod);
  await h.reconcile();
  assert.equal(h.container.starts.length, 1);
  const start = h.container.starts[0];
  assert.equal(start.image, "registry.cloudflare.com/acct/pod-runtime@sha256:deadbeef");
  assert.equal(start.instance, "lite");
  assert.equal(start.enableInternet, true);
  assert.deepEqual(h.container.intercepts, ["all-http", "https:kubernetes.default.svc:443"]);
  assert.deepEqual(h.container.inactivity, [6 * 3600_000]);
  assert.deepEqual(
    h.cri.calls.filter((c) => !c.startsWith("volume")),
    ["write /var/lib/k8flare/config/sandbox.json", "runp", "pull nginx:1.27", "write /var/lib/k8flare/config/app-0.json", "create app", "start app"],
  );
  assert.ok(h.cri.calls.includes("volume /var/lib/k8flare/pods/uid-1/volumes/scratch"));
  const sandbox = JSON.parse(h.cri.files.get("/var/lib/k8flare/config/sandbox.json")!);
  assert.deepEqual(sandbox.metadata, { name: "web", namespace: "default", uid: "uid-1", attempt: 0 });
  assert.equal(sandbox.log_directory, "/var/log/pods/default_web_uid-1");
  assert.equal(sandbox.linux.security_context.namespace_options.network, 2);
  const config = h.cri.byName("app").config;
  assert.deepEqual(config.command, ["nginx"]);
  assert.deepEqual(config.args, ["-g", "daemon off; # world"]);
  assert.equal(config.working_dir, "/srv");
  assert.deepEqual(config.linux.security_context, { run_as_user: { value: 101 }, run_as_group: { value: 102 } });
  assert.equal(config.log_path, "app/0.log");
  assert.deepEqual(config.envs.find((e: { key: string }) => e.key === "GREETING"), { key: "GREETING", value: "world" });
  assert.ok(config.envs.some((e: { key: string; value: string }) => e.key === "KUBERNETES_SERVICE_HOST" && e.value === "kubernetes.default.svc"));
  assert.ok(config.mounts.some((m: { container_path: string; host_path: string }) => m.container_path === "/data" && m.host_path === "/var/lib/k8flare/pods/uid-1/volumes/scratch"));
  assert.ok(config.mounts.some((m: { container_path: string; readonly: boolean }) => m.container_path === "/etc/cloudflare/certs" && m.readonly));
  const status = latest(h.api.statuses)!;
  assert.equal(status.phase, "Running");
  assert.equal(status.podIP, "10.42.255.2");
  assert.equal(status.hostIP, "10.42.255.1");
  const app = appStatus(h);
  assert.equal(app.ready, true);
  assert.equal(app.state.running !== undefined, true);
  assert.equal(app.containerID, "containerd://c-1");
  assert.equal(app.image, "nginx:1.27");
  assert.equal(app.imageID, "nginx@sha256:digest-nginx:1.27");
  assert.equal(status.conditions?.find((c) => c.type === "Ready")?.status, "True");
  assert.deepEqual(h.api.events.map((e) => e.reason), ["SandboxCreated", "Pulling", "Pulled", "Started"]);
  assert.deepEqual(h.ledger.running, [["uid-1", true]]);
  assert.ok(h.storage.alarm !== null && h.storage.alarm <= Date.now() + STATUS_POLL_INTERVAL_MS);
  assert.equal(h.api.requests[0].auth?.startsWith("Bearer component:podkubelet:"), true);
});

test("the status poll renews the inactivity timeout once a keep-alive interval has passed", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  await h.tick(STATUS_POLL_INTERVAL_MS + 100);
  assert.equal(h.container.inactivity.length, 1);
  await h.tick(KEEPALIVE_INTERVAL_MS);
  assert.equal(h.container.inactivity.length, 2);
});

test("containerd that is not ready yet is waited for before the sandbox is created", async () => {
  const h = await harness(makePod());
  h.cri.notReady = 2;
  await h.reconcile();
  assert.equal(h.cri.sandboxes, 1);
  assert.equal(latest(h.api.statuses)!.phase, "Running");
});

test("imagePullPolicy decides whether an image is pulled: IfNotPresent reuses it, Never fails when it is missing, a pull error backs off", async () => {
  const pod = makePod({
    containers: [
      { name: "cached", image: "busybox:1.37" },
      { name: "never", image: "private/never:1", imagePullPolicy: "Never" },
      { name: "broken", image: "private/broken:1" },
    ],
  });
  const h = await harness(pod);
  h.cri.images.set("busybox:1.37", { id: "sha256:bb", repoDigests: [] });
  h.cri.failPulls.add("private/broken:1");
  await h.reconcile();
  assert.deepEqual(h.cri.calls.filter((c) => c.startsWith("pull")), ["pull private/broken:1"]);
  assert.equal(appStatus(h, "cached").state.running !== undefined, true);
  assert.equal(appStatus(h, "cached").imageID, "sha256:bb");
  assert.equal(appStatus(h, "never").state.waiting?.reason, "ErrImageNeverPull");
  assert.equal(appStatus(h, "broken").state.waiting?.reason, "ErrImagePull");
  assert.ok(h.api.events.some((e) => e.reason === "Failed" && /Failed to pull image "private\/broken:1"/.test(e.message)));
  await h.tick(11_000);
  assert.equal(appStatus(h, "broken").state.waiting?.reason, "ImagePullBackOff");
  h.cri.failPulls.delete("private/broken:1");
  await h.tick(21_000);
  assert.equal(appStatus(h, "broken").state.running !== undefined, true);
});

test("imagePullSecrets become pull credentials for the image's registry", async () => {
  const pod = makePod({
    imagePullSecrets: [{ name: "regcred" }],
    containers: [
      { name: "hub", image: "acme/api:2" },
      { name: "ghcr", image: "ghcr.io/acme/web:3" },
      { name: "other", image: "quay.io/acme/job:1" },
    ],
  });
  const h = await harness(pod);
  h.api.secrets.regcred = { ".dockerconfigjson": JSON.stringify({ auths: { "https://index.docker.io/v1/": { auth: btoa("hubuser:hubpass") }, "ghcr.io": { username: "gh", password: "tok" } } }) };
  await h.reconcile();
  assert.deepEqual(h.cri.calls.filter((c) => c.startsWith("pull")), ["pull acme/api:2", "pull ghcr.io/acme/web:3", "pull quay.io/acme/job:1"]);
  assert.deepEqual(h.cri.pullAuths, [btoa("hubuser:hubpass"), btoa("gh:tok"), undefined]);
});

test("init containers run one at a time; a failing one restarts at once, then under CrashLoopBackOff, and the apps wait for it", async () => {
  const pod = makePod({ initContainers: [{ name: "migrate", image: "busybox:1.37" }] });
  const h = await harness(pod);
  await h.reconcile();
  assert.deepEqual(h.cri.calls.filter((c) => c.startsWith("create") || c.startsWith("start")), ["create migrate", "start migrate"]);
  let status = latest(h.api.statuses)!;
  assert.equal(status.phase, "Pending");
  assert.equal(status.conditions?.find((c) => c.type === "Initialized")?.status, "False");
  assert.equal(appStatus(h).state.waiting?.reason, "PodInitializing");
  h.cri.exit("migrate", 1);
  await h.tick(2_500);
  assert.equal(h.cri.byName("migrate").attempt, 1);
  assert.equal(initStatus(h, "migrate").restartCount, 1);
  assert.equal(initStatus(h, "migrate").lastState.terminated?.exitCode, 1);
  h.cri.exit("migrate", 1);
  await h.tick(2_500);
  assert.equal(initStatus(h, "migrate").state.waiting?.reason, "CrashLoopBackOff");
  assert.match(initStatus(h, "migrate").state.waiting?.message ?? "", /back-off 10s restarting failed container=migrate/);
  assert.equal(latest(h.api.events).reason, "BackOff");
  assert.equal(h.cri.containers.some((c) => c.name === "app"), false);
  assert.ok(restartAlarm(h) > Date.now() + 9_000);
  await h.tick(11_000);
  assert.equal(h.cri.byName("migrate").attempt, 2);
  assert.equal(initStatus(h, "migrate").restartCount, 2);
  h.cri.exit("migrate", 0);
  await h.tick(2_500);
  assert.deepEqual(h.cri.calls.filter((c) => c.startsWith("start")).slice(-1), ["start app"]);
  status = latest(h.api.statuses)!;
  assert.equal(status.phase, "Running");
  assert.equal(status.conditions?.find((c) => c.type === "Initialized")?.status, "True");
  assert.equal(initStatus(h, "migrate").state.terminated?.exitCode, 0);
});

test("a failed init container with restartPolicy Never fails the Pod without starting the apps", async () => {
  const h = await harness(makePod({ restartPolicy: "Never", initContainers: [{ name: "migrate", image: "busybox:1.37" }] }));
  await h.reconcile();
  h.cri.exit("migrate", 3);
  await h.tick(2_500);
  assert.equal(latest(h.api.statuses)!.phase, "Failed");
  assert.equal(h.cri.containers.some((c) => c.name === "app"), false);
  assert.equal(h.container.destroyed, 1);
  assert.equal(h.storage.alarm, null);
});

test("sidecars start in order and each waits for the previous one's startup probe before the apps start", async () => {
  const probe: PodContainer["startupProbe"] = { exec: { command: ["true"] }, periodSeconds: 1 };
  const pod = makePod({
    initContainers: [
      { name: "proxy", image: "envoy:1", restartPolicy: "Always", startupProbe: probe },
      { name: "logs", image: "busybox:1.37", restartPolicy: "Always" },
    ],
  });
  const h = await harness(pod);
  h.cri.execExit = 1;
  await h.reconcile();
  const started = () => h.cri.calls.filter((c) => c.startsWith("start"));
  assert.deepEqual(started(), ["start proxy"]);
  await h.tick(2_500);
  assert.deepEqual(started(), ["start proxy"]);
  assert.equal(initStatus(h, "proxy").started, false);
  assert.equal(latest(h.api.statuses)!.phase, "Pending");
  h.cri.execExit = 0;
  await h.tick(2_500);
  await h.tick(2_500);
  assert.deepEqual(started(), ["start proxy", "start logs", "start app"]);
  const status = latest(h.api.statuses)!;
  assert.equal(status.phase, "Running");
  assert.equal(initStatus(h, "proxy").started, true);
  assert.equal(initStatus(h, "logs").state.running !== undefined, true);
  assert.equal(status.conditions?.find((c) => c.type === "Initialized")?.status, "True");
});

test("an app container that exits is restarted with a higher restart count, then CrashLoopBackOff", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  h.cri.exit("app", 1);
  await h.tick(5_500);
  assert.equal(h.cri.byName("app").attempt, 1);
  assert.equal(appStatus(h).restartCount, 1);
  assert.equal(appStatus(h).lastState.terminated?.exitCode, 1);
  assert.equal(appStatus(h).lastState.terminated?.reason, "Error");
  assert.equal(appStatus(h).state.running !== undefined, true);
  h.cri.exit("app", 1);
  await h.tick(5_500);
  assert.equal(appStatus(h).state.waiting?.reason, "CrashLoopBackOff");
  assert.match(appStatus(h).state.waiting?.message ?? "", /back-off 10s restarting failed container=app/);
  assert.equal(latest(h.api.statuses)!.phase, "Running");
  assert.equal(appStatus(h).ready, false);
  assert.equal(latest(h.api.events).reason, "BackOff");
  assert.equal(h.cri.calls.filter((c) => c === "create app").length, 2);
  await h.tick(11_000);
  assert.equal(appStatus(h).restartCount, 2);
  assert.equal(h.cri.byName("app").attempt, 2);
  assert.equal(h.cri.containers.some((c) => c.name === "app" && c.attempt === 0), false);
});

test("restartPolicy Never ends the Pod when the container exits and frees the runtime", async () => {
  const h = await harness(makePod({ restartPolicy: "Never" }));
  await h.reconcile();
  h.cri.exit("app", 0);
  await h.tick(5_500);
  assert.equal(h.container.destroyed, 1);
  const status = latest(h.api.statuses)!;
  assert.equal(status.phase, "Succeeded");
  assert.equal(appStatus(h).state.terminated?.exitCode, 0);
  assert.equal(appStatus(h).state.terminated?.reason, "Completed");
  assert.equal(status.conditions?.find((c) => c.type === "Ready")?.reason, "PodCompleted");
  assert.equal(h.storage.alarm, null);
  assert.deepEqual(h.ledger.running.slice(-1), [["uid-1", false]]);
});

test("a platform validation failure of the runtime container is terminal: waiting reason, Warning Event, no retry alarm", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  await h.exit(new Error("Invalid custom instance: memoryMib must be at least 3072 per vcpu"));
  assert.equal(h.container.starts.length, 1);
  assert.equal(appStatus(h).state.waiting?.reason, "CreateContainerError");
  assert.equal(latest(h.api.events).type, "Warning");
  assert.equal(h.storage.alarm, null);
});

test("a capacity failure retries on an alarm with backoff after a Warning Event", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  await h.exit(new Error("There is no container instance that can be provided at this time"));
  assert.equal(latest(h.api.events).reason, "FailedCreatePodSandBox");
  assert.equal(appStatus(h).state.waiting?.reason, "CreateContainerError");
  assert.ok(h.storage.alarm !== null && h.storage.alarm > Date.now() + 4_000);
  await h.tick(6_000);
  await h.tick(0);
  assert.equal(h.container.starts.length, 2);
  assert.equal(h.cri.sandboxes, 2);
});

test("when the runtime container exits unexpectedly the sandbox is rebuilt after a backoff and the containers restart", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  await h.exit(new Error("container exited with code 1"));
  assert.equal(h.container.starts.length, 1);
  assert.equal(latest(h.api.events).reason, "FailedCreatePodSandBox");
  assert.equal(appStatus(h).state.waiting?.reason, "ContainerStatusUnknown");
  assert.ok(h.storage.alarm !== null && h.storage.alarm > Date.now() + 4_000);
  await h.tick(6_000);
  await h.tick(0);
  assert.equal(h.container.starts.length, 2);
  assert.equal(h.cri.sandboxes, 2);
  assert.equal(appStatus(h).restartCount, 1);
  assert.equal(appStatus(h).lastState.terminated?.reason, "ContainerStatusUnknown");
  assert.equal(latest(h.api.statuses)!.phase, "Running");
  await h.exit(new Error("container exited with code 1"));
  assert.ok(h.storage.alarm !== null && h.storage.alarm > Date.now() + 4_000);
});

test("a container whose start fails is removed and created again on the next try", async () => {
  const h = await harness(makePod());
  h.cri.failStarts = 1;
  await h.reconcile();
  assert.equal(appStatus(h).state.waiting?.reason, "CreateContainerError");
  assert.equal(h.cri.containers.length, 0);
  await h.tick(11_000);
  assert.equal(appStatus(h).state.running !== undefined, true);
  assert.equal(h.cri.byName("app").attempt, 0);
});

test("a volumeMount of a kind the runtime does not support yet is a CreateContainerConfigError", async () => {
  const pod = makePod({
    volumes: [{ name: "conf", configMap: { name: "cm" } }],
    containers: [{ name: "app", image: "nginx:1.27", volumeMounts: [{ name: "conf", mountPath: "/etc/conf" }] }],
  });
  const h = await harness(pod);
  await h.reconcile();
  assert.equal(appStatus(h).state.waiting?.reason, "CreateContainerConfigError");
  assert.match(appStatus(h).state.waiting?.message ?? "", /volume conf is not supported by the containerd runtime yet/);
  assert.equal(h.cri.containers.length, 0);
});

test("missing env sources keep the container in CreateContainerConfigError and nothing is created", async () => {
  const h = await harness(makePod());
  delete h.api.configMaps.cm;
  await h.reconcile();
  assert.equal(h.cri.containers.length, 0);
  assert.equal(appStatus(h).state.waiting?.reason, "CreateContainerConfigError");
  assert.match(appStatus(h).state.waiting?.message ?? "", /configmap "cm" not found/);
});

test("deletion stops the apps, then the sidecars in reverse order, within the grace period, then removes the sandbox and the Pod", async () => {
  const pod = makePod({
    terminationGracePeriodSeconds: 20,
    initContainers: [
      { name: "proxy", image: "envoy:1", restartPolicy: "Always" },
      { name: "logs", image: "busybox:1.37", restartPolicy: "Always" },
    ],
    containers: [{ name: "web", image: "nginx:1.27" }, { name: "worker", image: "busybox:1.37" }],
  });
  const h = await harness(pod);
  await h.reconcile();
  h.cri.calls.length = 0;
  h.api.pod = { ...h.api.pod!, metadata: { ...h.api.pod!.metadata, deletionTimestamp: new Date().toISOString(), deletionGracePeriodSeconds: 20 } };
  await h.reconcile();
  assert.deepEqual(h.cri.calls, ["stop web", "stop worker", "stop logs", "stop proxy", "stopp", "rmp"]);
  assert.ok(h.cri.stopTimeouts.web <= 20 && h.cri.stopTimeouts.web >= 19);
  assert.equal(h.api.events.filter((e) => e.reason === "Killing").length, 4);
  assert.equal(h.container.destroyed, 1);
  assert.equal(latest(h.api.statuses)!.phase, "Failed");
  assert.deepEqual(h.api.deletes, [{ name: "web", body: { apiVersion: "v1", kind: "DeleteOptions", gracePeriodSeconds: 0, preconditions: { uid: "uid-1" } } }]);
  assert.deepEqual(h.ledger.released, ["uid-1"]);
  assert.equal(h.storage.data.size, 0);
});

test("a Pod deleted before its containers exist is removed without touching containerd", async () => {
  const h = await harness(makePod());
  h.api.pod = { ...h.api.pod!, metadata: { ...h.api.pod!.metadata, deletionTimestamp: new Date().toISOString() } };
  await h.reconcile();
  assert.deepEqual(h.cri.calls, []);
  assert.equal(h.container.destroyed, 1);
  assert.equal(h.api.deletes.length, 1);
  assert.equal(h.storage.data.size, 0);
});

test("a Pod that vanished destroys its container and releases its ledger entry", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  h.api.pod = null;
  await h.reconcile();
  assert.equal(h.container.destroyed, 1);
  assert.deepEqual(h.ledger.released, ["uid-1"]);
  assert.equal(h.storage.data.size, 0);
});

test("probes gate readiness and a failed liveness probe stops the container so it restarts", async () => {
  const pod = makePod();
  pod.spec.containers[0].readinessProbe = { httpGet: { path: "/healthz", port: 8080 }, periodSeconds: 1, failureThreshold: 1 };
  pod.spec.containers[0].livenessProbe = { exec: { command: ["true"] }, periodSeconds: 1, failureThreshold: 2 };
  const h = await harness(pod);
  await h.reconcile();
  assert.equal(appStatus(h).ready, false);
  await h.kubelet.alarm();
  assert.equal(appStatus(h).ready, true);
  assert.ok(h.cri.calls.includes("stop app") === false);
  h.container.probeStatus = 500;
  h.cri.execExit = 1;
  clockOffset += 1_100;
  await h.kubelet.alarm();
  assert.equal(appStatus(h).ready, false);
  assert.equal(h.api.events.some((e) => e.reason === "Unhealthy" && /Readiness probe failed: HTTP probe failed with statuscode: 500/.test(e.message)), true);
  assert.equal(h.cri.calls.includes("stop app"), false);
  clockOffset += 1_100;
  await h.kubelet.alarm();
  assert.equal(h.cri.calls.includes("stop app"), true);
  assert.equal(h.api.events.some((e) => e.reason === "Killing" && /failed liveness probe/.test(e.message)), true);
  h.cri.execExit = 0;
  await h.tick(5_500);
  assert.equal(h.cri.byName("app").attempt, 1);
  assert.equal(appStatus(h).lastState.terminated?.message, "liveness probe failed");
});

test("outbound requests to the API server carry a bound ServiceAccount token", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  const before = h.api.requests.length;
  const res = await h.kubelet.fetch(new Request("https://kubernetes.default.svc/api/v1/namespaces/default/pods"));
  assert.equal(res.status, 200);
  const tokenRequest = h.api.requests.slice(before).find((r) => r.path.endsWith("/serviceaccounts/web-sa/token"));
  assert.ok(tokenRequest);
  const apiCall = latest(h.api.requests);
  assert.equal(apiCall.path, "/api/v1/namespaces/default/pods");
  assert.equal(apiCall.auth, "Bearer sa-token-1");
  await h.kubelet.fetch(new Request("https://kubernetes.default.svc/api/v1/nodes"));
  assert.equal(h.api.tokens, 1);
});

test("egress to a Service name or ClusterIP reaches the endpoint Pod's Durable Object on the target port", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  h.api.services.api = { metadata: { name: "api", namespace: "default" }, spec: { clusterIP: "10.43.0.20", ports: [{ name: "http", port: 80, targetPort: 8080 }] } };
  h.api.slices.push(endpointSlice("api", [{ addresses: ["10.42.255.9"], conditions: { ready: true }, nodeName: "cloudflare", targetRef: { kind: "Pod", namespace: "default", name: "peer", uid: "uid-9" } }]));
  const byName = await h.kubelet.fetch(new Request("http://api.default.svc.cluster.local/v1/items", { headers: { Host: "api.default.svc.cluster.local" } }));
  assert.equal(await byName.text(), "peer uid-9:8080");
  assert.deepEqual(h.peers, [{ uid: "uid-9", port: 8080, url: "http://api.default.svc.cluster.local/v1/items", host: "api.default.svc.cluster.local" }]);
  const byIP = await h.kubelet.fetch(new Request("http://10.43.0.20/v1/items"));
  assert.equal(await byIP.text(), "peer uid-9:8080");
  const byPodIP = await h.kubelet.fetch(new Request("http://10.42.255.9:8080/direct"));
  assert.equal(await byPodIP.text(), "peer uid-9:8080");
  assert.equal(h.peers.length, 3);
});

test("egress to a Service whose endpoints are on a real node is a 502 that names the node; a Service to itself is served locally", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  h.api.services.db = { metadata: { name: "db", namespace: "default" }, spec: { clusterIP: "10.43.0.30", ports: [{ name: "pg", port: 5432 }] } };
  h.api.slices.push(endpointSlice("db", [{ addresses: ["10.42.0.4"], conditions: { ready: true }, nodeName: "node-a", targetRef: { kind: "Pod", namespace: "default", name: "db-0", uid: "uid-db" } }], 5432, "pg"));
  const res = await h.kubelet.fetch(new Request("http://db.default.svc:5432/"));
  assert.equal(res.status, 502);
  assert.match(await res.text(), /endpoints of service default\/db are on node-a/);
  h.api.services.self = { metadata: { name: "self", namespace: "default" }, spec: { clusterIP: "10.43.0.40", ports: [{ name: "http", port: 80 }] } };
  h.api.slices.push(endpointSlice("self", [{ addresses: ["10.42.255.2"], conditions: { ready: true }, nodeName: "cloudflare", targetRef: { kind: "Pod", namespace: "default", name: "web", uid: "uid-1" } }]));
  const own = await h.kubelet.fetch(new Request("http://self/healthz"));
  assert.equal(await own.text(), "hi from 8080");
  assert.deepEqual(h.container.served, [{ port: 8080, url: "http://self/healthz", host: null }]);
  assert.equal(h.peers.length, 0);
});

test("ingress forwards to the container port while running and is 503 otherwise", async () => {
  const h = await harness(makePod());
  const early = await h.kubelet.ingress(8080, new Request("http://10.42.255.2:8080/"));
  assert.equal(early.status, 503);
  assert.match(await early.text(), /has no running container on cloudflare/);
  await h.reconcile();
  const res = await h.kubelet.ingress(8080, new Request("http://10.42.255.2:8080/index.html", { headers: { Host: "web.example.com" } }));
  assert.equal(await res.text(), "hi from 8080");
  assert.deepEqual(h.container.served, [{ port: 8080, url: "http://10.42.255.2:8080/index.html", host: "web.example.com" }]);
});

test("exec runs the command in the app container through crictl with piped stdio, relays resizes from the control stream and ends with the exit Status", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const control = new TransformStream<Uint8Array, Uint8Array>();
  const streams = await h.kubelet.exec(["sh"], { stdin: stdin.readable, stdout: true, stderr: false, tty: true, cols: 80, rows: 24, control: control.readable });
  const proc = h.container.processes.filter((p) => p.cmd[1] === "exec").pop()!;
  assert.deepEqual(proc.cmd, ["crictl", "exec", "-i", "-t", "c-1", "sh"]);
  assert.deepEqual(proc.options.pty, { cols: 80, rows: 24 });
  assert.equal(proc.options.stdout, "pipe");
  assert.equal(proc.options.stderr, "ignore");
  const controlWriter = control.writable.getWriter();
  await controlWriter.write(new TextEncoder().encode('{"Width":120,"Height":40}'));
  const stdinWriter = stdin.writable.getWriter();
  await stdinWriter.write(new TextEncoder().encode("exit 3\n"));
  await stdinWriter.close();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(proc.resizes, [[120, 40]]);
  assert.equal(await proc.stdinText, "exit 3\n");
  proc.finish(3);
  assert.equal(await readText(streams.stdout!), "crictl exec -i -t c-1 sh");
  const status = JSON.parse(await readText(streams.status));
  assert.equal(status.status, "Failure");
  assert.deepEqual(status.details, { causes: [{ reason: "ExitCode", message: "3" }] });
  await controlWriter.close();
  await h.settle();
  assert.deepEqual(proc.killed, []);
});

test("a client that goes away before the command exits gets it SIGTERMed; exec without a running container is refused", async () => {
  const h = await harness(makePod());
  await assert.rejects(h.kubelet.exec(["ls"], { stdin: null, stdout: true, stderr: true, tty: false, control: new ReadableStream() }), /has no running container on cloudflare/);
  await h.reconcile();
  const control = new TransformStream<Uint8Array, Uint8Array>();
  await h.kubelet.exec(["sleep", "100"], { stdin: null, stdout: true, stderr: true, tty: false, control: control.readable });
  await control.writable.close();
  await h.settle();
  assert.deepEqual(h.container.processes.filter((p) => p.cmd[1] === "exec").pop()!.killed, [15]);
});

test("connectPort pipes the client bytes into the container port and returns what the port writes back", async () => {
  const h = await harness(makePod());
  await h.reconcile();
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const readable = await h.kubelet.connectPort(8080, input.readable);
  const writer = input.writable.getWriter();
  await writer.write(new TextEncoder().encode("GET / HTTP/1.0\r\n\r\n"));
  await writer.close();
  const socket = h.container.sockets[0];
  assert.equal(socket.port, 8080);
  assert.equal(await socket.received, "GET / HTTP/1.0\r\n\r\n");
  socket.close();
  assert.equal(await readText(readable), "echo 8080");
});
