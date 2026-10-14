import { DurableObject } from "cloudflare:workers";
import { clusterName } from "../clusterid.ts";
import { apiserverFetch } from "../loader.ts";
import { PodAPI } from "./api.ts";
import { resolveClusterTarget } from "./cluster.ts";
import { Crictl, CONFIG_ROOT, containerConfig, podLogDirectory, sandboxConfig, volumeDirectory, type ContainerConfig, type ExecResult } from "./cri.ts";
import { routeEgress, unreachable, type ClusterFetcher } from "./egress.ts";
import type { PodLedger } from "./ledger.ts";
import { encodeStatus, exitStatus, internalErrorStatus, parseTerminalSize } from "./protocol.ts";
import { podKubeletStub } from "./wake.ts";
import {
  API_HOST,
  DEFAULT_POD_CIDR,
  INITIAL_START_BACKOFF_MS,
  INSTANCE_ANNOTATION,
  MAX_START_BACKOFF_MS,
  VIRTUAL_NODE,
  buildPodStatus,
  classifyStartFailure,
  expandCommand,
  formatDuration,
  gatewayIP,
  isSidecar,
  parseInstance,
  planFor,
  planRestart,
  platformEnv,
  probePort,
  probeSpec,
  pullAuth,
  pullPolicy,
  resolveEnv,
  shouldRestart,
  stepProbe,
  terminatedReason,
  terminationGraceMs,
  type BackoffEntry,
  type ContainerRun,
  type ContainerState,
  type ContainerStateTerminated,
  type Pod,
  type PodContainer,
  type Probe,
  type ProbeKind,
  type ProbeResult,
  type ProbeState,
  type RunState,
} from "./spec.ts";

export const KEEPALIVE_INTERVAL_MS = 60_000;
export const STATUS_POLL_INTERVAL_MS = 5_000;
export const TRANSITION_POLL_INTERVAL_MS = 2_000;
const RUNTIME_READY_TIMEOUT_MS = 60_000;
const RUNTIME_READY_POLL_MS = 500;
const INACTIVITY_TIMEOUT_MS = 6 * 3600_000;
const TOKEN_TTL_S = 3600;
const TOKEN_REFRESH_MARGIN_MS = 300_000;
const RETRY_INITIAL_MS = 10_000;
const RETRY_MAX_MS = 300_000;
const SANDBOX_CONFIG_PATH = `${CONFIG_ROOT}/sandbox.json`;
const DOCKER_CONFIG_KEY = ".dockerconfigjson";

type Phase = "idle" | "starting" | "running" | "startfailed" | "terminating" | "finished";
type Kind = "init" | "sidecar" | "app";

interface CtrState {
  id?: string;
  imageID: string;
  restartCount: number;
  launched: boolean;
  completed: boolean;
  final: boolean;
  state: ContainerState;
  lastState?: ContainerState;
  ready: boolean;
  started: boolean;
  crashBackoff?: BackoffEntry;
  nextStartAt?: number;
  retryMs?: number;
  killReason?: string;
  probes: Partial<Record<ProbeKind, ProbeState>>;
}

interface KubeletState {
  ref?: { namespace: string; name: string };
  pod?: Pod;
  phase: Phase;
  generation: number;
  podIP?: string;
  hostIP?: string;
  startTime?: string;
  terminal?: "Succeeded" | "Failed";
  startBackoffMs?: number;
  sandboxId?: string;
  sandboxReady: boolean;
  stage: number;
  containers: Record<string, CtrState>;
  lastKeepaliveAt: number;
  alarms: Record<string, number>;
  reported?: string;
}

export interface ExecOptions {
  stdin: ReadableStream<Uint8Array> | null;
  stdout: boolean;
  stderr: boolean;
  tty: boolean;
  cols?: number;
  rows?: number;
  control: ReadableStream<Uint8Array>;
}

export interface ExecStreams {
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  status: ReadableStream<Uint8Array>;
}

const platformFailure = /no container instance that can be provided|temporarily unavailable|Invalid custom instance|Image reference must be digest-pinned|exceeds account limits|internal error|has not been started|failed to start|failed to pull|not found in|invalid image/i;

function initialState(): KubeletState {
  return { phase: "idle", generation: 0, sandboxReady: false, stage: 0, containers: {}, lastKeepaliveAt: 0, alarms: {} };
}

function initialContainer(): CtrState {
  return { imageID: "", restartCount: 0, launched: false, completed: false, final: false, state: { waiting: { reason: "ContainerCreating" } }, ready: false, started: false, probes: {} };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeKinds(): ProbeKind[] {
  return ["startup", "readiness", "liveness"];
}

export class PodKubelet extends DurableObject<Env> {
  private state: KubeletState = initialState();
  private readonly api: PodAPI;
  private token?: { token: string; expiresAt: number };
  private monitoring = false;
  private chain: Promise<void> = Promise.resolve();
  private terminating?: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.api = new PodAPI(env);
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get<KubeletState>("state")) ?? initialState();
      if (this.container?.running && this.state.phase !== "idle" && this.state.phase !== "finished") this.attachMonitor();
    });
  }

  private get container(): Container | undefined {
    return this.ctx.container;
  }

  private get uid(): string {
    return this.ctx.id.name ?? "";
  }

  private get cri(): Crictl {
    return new Crictl((argv) => this.run(argv));
  }

  private ledger(): DurableObjectStub<PodLedger> {
    return this.env.POD_LEDGER.get(this.env.POD_LEDGER.idFromName(clusterName(this.env))) as DurableObjectStub<PodLedger>;
  }

  private async save(): Promise<void> {
    await this.ctx.storage.put("state", this.state);
  }

  private log(message: string): void {
    const ref = this.state.ref ? `${this.state.ref.namespace}/${this.state.ref.name}` : this.uid;
    console.log(`podkubelet ${ref}: ${message}`);
  }

  private async run(argv: string[]): Promise<ExecResult> {
    const container = this.container;
    if (!container) throw new Error("PodKubelet has no container binding");
    const proc = await container.exec(argv, { stdout: "pipe", stderr: "pipe" });
    const out = await proc.output();
    const decoder = new TextDecoder();
    return { exitCode: out.exitCode, stdout: decoder.decode(out.stdout), stderr: decoder.decode(out.stderr) };
  }

  async reconcile(ref: { namespace: string; name: string }): Promise<{ phase: Phase }> {
    if (!this.state.ref) {
      this.state.ref = ref;
      await this.save();
    }
    await this.sync();
    return { phase: this.state.phase };
  }

  async status(): Promise<{ phase: Phase; running: boolean; podIP?: string; restartCount: number }> {
    const restarts = Object.values(this.state.containers).reduce((sum, c) => sum + c.restartCount, 0);
    return { phase: this.state.phase, running: Boolean(this.container?.running), podIP: this.state.podIP, restartCount: restarts };
  }

  async fetch(request: Request): Promise<Response> {
    return routeEgress(request, {
      apiFetch: (req) => apiserverFetch(this.env, req),
      serviceAccountToken: () => this.serviceAccountToken(),
      clusterTarget: (host, port) => this.clusterTarget(host, port),
    });
  }

  private async clusterTarget(host: string, port: number): Promise<ClusterFetcher | null> {
    const pod = this.state.pod;
    if (!pod) return null;
    const ledger = this.ledger();
    try {
      const target = await resolveClusterTarget(host, port, pod.metadata.namespace, {
        service: (namespace, name) => this.api.getService(namespace, name),
        serviceByClusterIP: (ip) => this.api.serviceByClusterIP(ip),
        endpointSlices: (namespace, service) => this.api.endpointSlices(namespace, service),
        podByIP: (ip) => ledger.byIP(ip),
      });
      if (!target) return null;
      if (target.kind === "unreachable") return { fetch: async () => unreachable(target.status, target.reason) };
      if (target.uid === this.uid) return { fetch: (req) => this.ingress(target.port, req) };
      const stub = podKubeletStub(this.ctx.exports.PodKubelet, target.uid);
      return { fetch: (req) => stub.ingress(target.port, req) };
    } catch (err) {
      const message = `resolving ${host}:${port} in the cluster failed: ${errorText(err)}`;
      this.log(message);
      return { fetch: async () => unreachable(502, message) };
    }
  }

  private runningContainer(): Container {
    const container = this.container;
    const ref = this.state.ref ? `${this.state.ref.namespace}/${this.state.ref.name}` : this.uid;
    if (!container?.running || this.state.phase !== "running" || !this.state.sandboxId) throw new Error(`pod ${ref} has no running container on ${VIRTUAL_NODE}`);
    return container;
  }

  async ingress(port: number, request: Request): Promise<Response> {
    let container: Container;
    try {
      container = this.runningContainer();
    } catch (err) {
      return unreachable(503, errorText(err));
    }
    return container.getTcpPort(port).fetch(request);
  }

  async exec(command: string[], options: ExecOptions): Promise<ExecStreams> {
    const container = this.runningContainer();
    const pod = this.state.pod;
    const target = pod ? pod.spec.containers.map((c) => this.state.containers[c.name]).find((c) => c?.id && c.state.running) : undefined;
    if (!target?.id) throw new Error(`pod ${pod?.metadata.name ?? this.uid} has no running container to exec in`);
    const argv = this.cri.execArgv(target.id, command, { stdin: Boolean(options.stdin), tty: options.tty });
    const proc = await container.exec(argv, {
      stdin: options.stdin ?? undefined,
      stdout: options.stdout ? "pipe" : "ignore",
      stderr: options.stderr ? "pipe" : "ignore",
      pty: options.tty ? (options.cols && options.rows ? { cols: options.cols, rows: options.rows } : true) : false,
    });
    const status = new TransformStream<Uint8Array, Uint8Array>();
    const writer = status.writable.getWriter();
    let exited = false;
    proc.exitCode
      .then(
        (code) => writer.write(encodeStatus(exitStatus(code))),
        (err) => writer.write(encodeStatus(internalErrorStatus(errorText(err)))),
      )
      .finally(() => {
        exited = true;
        return writer.close().catch(() => {});
      });
    this.ctx.waitUntil(
      (async () => {
        const reader = options.control.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const size = value ? parseTerminalSize(value) : null;
            if (size) proc.resize(size.cols, size.rows);
          }
        } catch {}
        if (!exited) {
          try {
            proc.kill(15);
          } catch {}
        }
      })(),
    );
    return { stdout: proc.stdout, stderr: proc.stderr, status: status.readable };
  }

  async connectPort(port: number, input: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
    const container = this.runningContainer();
    const socket = container.getTcpPort(port).connect(`pod:${port}`);
    await socket.opened;
    this.ctx.waitUntil(input.pipeTo(socket.writable).catch(() => socket.close().catch(() => {})));
    return socket.readable;
  }

  private async serviceAccountToken(): Promise<string | null> {
    const pod = this.state.pod;
    if (!pod) return null;
    if (this.token && this.token.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) return this.token.token;
    const minted = await this.api.serviceAccountToken(pod, TOKEN_TTL_S).catch((err) => {
      this.log(`token request failed: ${errorText(err)}`);
      return null;
    });
    if (!minted) return null;
    this.token = minted;
    return minted.token;
  }

  private async sync(): Promise<void> {
    const ref = this.state.ref;
    if (!ref) return;
    const pod = await this.api.getPod(ref.namespace, ref.name);
    if (!pod || pod.metadata.uid !== this.uid) {
      await this.podGone();
      return;
    }
    if (pod.spec.nodeName !== VIRTUAL_NODE) return;
    this.state.pod = pod;
    if (pod.metadata.deletionTimestamp) {
      await this.beginTermination(pod);
      return;
    }
    if (this.state.phase === "finished") {
      await this.writeStatus(pod);
      return;
    }
    if (this.state.phase === "startfailed" && this.state.alarms.startRetry !== undefined) {
      await this.writeStatus(pod);
      return;
    }
    await this.kick();
  }

  private async kick(): Promise<void> {
    this.state.alarms.keepalive = Math.min(this.state.alarms.keepalive ?? Infinity, Date.now());
    await this.save();
    await this.scheduleAlarm();
  }

  private async podGone(): Promise<void> {
    this.log("pod is gone, destroying container");
    this.state.generation++;
    await this.destroyContainer();
    await this.ledger().release(this.uid).catch(() => {});
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.state = initialState();
  }

  private async destroyContainer(): Promise<void> {
    if (!this.container) return;
    try {
      await this.container.destroy();
    } catch (err) {
      this.log(`destroy: ${errorText(err)}`);
    }
  }

  private async ensureNetwork(pod: Pod): Promise<void> {
    if (this.state.podIP && this.state.hostIP) return;
    const node = await this.api.getNode(VIRTUAL_NODE);
    const cidr = node?.spec?.podCIDR ?? node?.spec?.podCIDRs?.[0] ?? DEFAULT_POD_CIDR;
    const entry = await this.ledger().claim(this.uid, pod.metadata.namespace, pod.metadata.name, cidr);
    this.state.podIP = entry.podIP;
    this.state.hostIP = node?.status?.addresses?.find((a) => a.type === "InternalIP")?.address ?? gatewayIP(cidr);
  }

  private exclusive(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(task);
    this.chain = run.catch(() => {});
    return run;
  }

  private advance(): Promise<void> {
    return this.exclusive(() => this.advanceOnce());
  }

  private containerOf(pod: Pod, name: string): { spec: PodContainer; kind: Kind } {
    const init = pod.spec.initContainers?.find((c) => c.name === name);
    if (init) return { spec: init, kind: isSidecar(init) ? "sidecar" : "init" };
    const app = pod.spec.containers.find((c) => c.name === name);
    if (!app) throw new Error(`container ${name} is not in the Pod spec`);
    return { spec: app, kind: "app" };
  }

  private ctr(name: string): CtrState {
    return (this.state.containers[name] ??= initialContainer());
  }

  private fieldPath(pod: Pod, name: string): string {
    return `spec.${this.containerOf(pod, name).kind === "app" ? "containers" : "initContainers"}{${name}}`;
  }

  private async advanceOnce(): Promise<void> {
    const pod = this.state.pod;
    if (!pod || this.state.phase === "terminating" || this.state.phase === "finished") return;
    if (!(await this.ensureRuntime(pod))) return;
    if (this.state.phase !== "running") return;
    await this.observe(pod);
    await this.supervise(pod);
    await this.settle(pod);
    await this.armAlarms(pod);
    await this.writeStatus(pod);
  }

  private async ensureRuntime(pod: Pod): Promise<boolean> {
    const container = this.container;
    if (!container) throw new Error("PodKubelet has no container binding");
    if (this.state.sandboxId && container.running) return true;
    this.state.phase = "starting";
    this.state.terminal = undefined;
    delete this.state.alarms.startRetry;
    await this.save();
    try {
      await this.ensureNetwork(pod);
      const instance = parseInstance(pod.metadata.annotations?.[INSTANCE_ANNOTATION]);
      if (!container.running) await this.startOuter(container, instance);
      await this.awaitRuntimeReady(container);
      await this.createSandbox(pod);
    } catch (err) {
      const message = errorText(err);
      await this.failStart(pod, "CreateContainerError", message, true);
      return false;
    }
    this.state.phase = "running";
    this.state.sandboxReady = true;
    this.state.startTime ??= new Date().toISOString();
    this.state.startBackoffMs = undefined;
    await this.save();
    return true;
  }

  private async startOuter(container: Container, instance: ReturnType<typeof parseInstance>): Promise<void> {
    const image = container.images["pod-runtime"];
    if (!image) throw new Error("image pod-runtime is not declared in this deployment");
    container.start({ image, enableInternet: true, instance: instance as ContainerStartupOptions["instance"] });
    this.state.generation++;
    this.state.lastKeepaliveAt = Date.now();
    await this.save();
    this.attachMonitor();
    await this.ledger().setRunning(this.uid, true).catch(() => {});
    const self = this.ctx.exports.PodKubelet.get(this.ctx.id) as unknown as Fetcher;
    try {
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      await container.interceptAllOutboundHttp(self);
      await container.interceptOutboundHttps(`${API_HOST}:443`, self);
    } catch (err) {
      this.log(`container setup: ${errorText(err)}`);
    }
    this.log(`started runtime generation ${this.state.generation}`);
  }

  private async awaitRuntimeReady(container: Container): Promise<void> {
    const deadline = Date.now() + RUNTIME_READY_TIMEOUT_MS;
    while (!(await this.cri.ready())) {
      if (!container.running) throw new Error("the pod runtime container exited while waiting for containerd");
      if (Date.now() >= deadline) {
        this.state.generation++;
        await this.destroyContainer();
        throw new Error("containerd did not become ready");
      }
      await sleep(RUNTIME_READY_POLL_MS);
    }
  }

  private async createSandbox(pod: Pod): Promise<void> {
    const cri = this.cri;
    for (const volume of pod.spec.volumes ?? []) {
      if (volume.emptyDir) await cri.makeVolume(volumeDirectory(pod, volume.name));
    }
    await cri.makeVolume(podLogDirectory(pod));
    await cri.writeFile(SANDBOX_CONFIG_PATH, JSON.stringify(sandboxConfig(pod)));
    this.state.sandboxId = await cri.runPodSandbox(SANDBOX_CONFIG_PATH);
    this.log(`sandbox ${this.state.sandboxId}`);
    await this.api.event(pod, "Normal", "SandboxCreated", `Created pod sandbox ${this.state.sandboxId}`).catch(() => {});
  }

  private async failStart(pod: Pod, reason: string, message: string, transient: boolean): Promise<void> {
    this.state.phase = "startfailed";
    this.state.sandboxId = undefined;
    this.state.sandboxReady = false;
    for (const name of Object.keys(this.state.containers)) {
      const c = this.ctr(name);
      c.state = { waiting: { reason, message } };
      c.ready = false;
      c.started = false;
    }
    this.state.reported = undefined;
    if (transient) {
      const delay = this.state.startBackoffMs ? Math.min(this.state.startBackoffMs * 2, MAX_START_BACKOFF_MS) : INITIAL_START_BACKOFF_MS;
      this.state.startBackoffMs = delay;
      this.state.alarms.startRetry = Date.now() + delay;
      await this.api.event(pod, "Warning", "FailedCreatePodSandBox", `Failed to create pod sandbox: ${message} (retrying in ${formatDuration(delay)})`).catch(() => {});
    } else {
      delete this.state.alarms.startRetry;
      await this.api.event(pod, "Warning", "Failed", `Error: ${message}`).catch(() => {});
    }
    await this.save();
    await this.scheduleAlarm();
    this.log(`start failed (${reason}, transient=${transient}): ${message}`);
    await this.writeStatus(pod);
  }

  private attachMonitor(): void {
    const container = this.container;
    if (!container || this.monitoring) return;
    const generation = this.state.generation;
    this.monitoring = true;
    container.monitor().then(
      () => this.exited(generation, undefined),
      (err) => this.exited(generation, err),
    );
  }

  private exited(generation: number, err: unknown): void {
    this.monitoring = false;
    if (generation !== this.state.generation) return;
    this.ctx.waitUntil(this.onRuntimeExit(err).catch((e) => this.log(`onRuntimeExit: ${errorText(e)}`)));
  }

  private async onRuntimeExit(err: unknown): Promise<void> {
    const pod = this.state.pod;
    const message = err === undefined ? "" : errorText(err);
    await this.ledger().setRunning(this.uid, false).catch(() => {});
    delete this.state.alarms.keepalive;
    if (this.state.phase === "terminating" || this.state.phase === "finished") return;
    await this.chain;
    if (message && !/exit/i.test(message) && platformFailure.test(message)) {
      this.resetRuntime("ContainerStatusUnknown", message);
      if (pod) await this.failStart(pod, "CreateContainerError", message, classifyStartFailure(message) === "transient");
      return;
    }
    this.log(`runtime exited: ${message || "no error"}`);
    this.resetRuntime("ContainerStatusUnknown", message || "the pod runtime container exited");
    this.state.phase = "idle";
    await this.save();
    if (pod) await this.advance();
  }

  private resetRuntime(reason: string, message: string): void {
    const finishedAt = new Date().toISOString();
    this.state.sandboxId = undefined;
    this.state.sandboxReady = false;
    this.state.stage = 0;
    for (const c of Object.values(this.state.containers)) {
      if (c.launched) {
        c.restartCount++;
        c.lastState = { terminated: { exitCode: 137, reason, message, finishedAt, containerID: this.containerID(c.id) } };
      }
      c.id = undefined;
      c.launched = false;
      c.completed = false;
      c.final = false;
      c.ready = false;
      c.started = false;
      c.probes = {};
      c.nextStartAt = undefined;
      c.state = { waiting: { reason: "ContainerCreating" } };
    }
    for (const key of Object.keys(this.state.alarms)) {
      if (key.startsWith("probe:") || key === "restart") delete this.state.alarms[key];
    }
  }

  private containerID(id: string | undefined): string | undefined {
    return id ? `containerd://${id}` : undefined;
  }

  private async observe(pod: Pod): Promise<void> {
    const sandboxId = this.state.sandboxId;
    if (!sandboxId) return;
    const listed = await this.cri.list(sandboxId);
    for (const [name, c] of Object.entries(this.state.containers)) {
      if (!c.id || !c.state.running) continue;
      if (listed.find((l) => l.id === c.id)?.state === "CONTAINER_EXITED") await this.recordExit(name, c);
    }
  }

  private async recordExit(name: string, c: CtrState): Promise<void> {
    const exit = await this.cri.inspect(c.id!);
    if (c.state.terminated) return;
    const startedAt = c.state.running?.startedAt ?? exit.startedAt;
    const terminated: ContainerStateTerminated = {
      exitCode: exit.exitCode,
      reason: c.killReason ? terminatedReason(exit.exitCode) : exit.reason || terminatedReason(exit.exitCode),
      message: c.killReason ?? (exit.message || undefined),
      startedAt,
      finishedAt: exit.finishedAt ?? new Date().toISOString(),
      containerID: this.containerID(c.id),
    };
    c.state = { terminated };
    c.lastState = { terminated };
    c.ready = false;
    c.started = false;
    c.probes = {};
    c.killReason = undefined;
    for (const kind of probeKinds()) delete this.state.alarms[`probe:${name}:${kind}`];
    this.log(`${name} exited code=${exit.exitCode} restarts=${c.restartCount}`);
  }

  private async supervise(pod: Pod): Promise<void> {
    const plan = planFor(pod);
    for (let i = 0; i < plan.start.length; i++) {
      const phase = plan.start[i];
      for (const name of phase.containers) {
        if (this.state.phase !== "running") return;
        await this.superviseOne(pod, name);
      }
      if (i < this.state.stage) continue;
      if (!this.waitSatisfied(phase.wait, phase.containers)) break;
      this.state.stage = i + 1;
      await this.save();
    }
  }

  private waitSatisfied(wait: "succeeded" | "started" | "none", names: string[]): boolean {
    return names.every((name) => {
      const c = this.ctr(name);
      if (wait === "succeeded") return c.completed;
      if (wait === "started") return Boolean(c.state.running) && c.started;
      return true;
    });
  }

  private policyFor(pod: Pod, kind: Kind): "Always" | "OnFailure" | "Never" {
    return kind === "sidecar" ? "Always" : pod.spec.restartPolicy ?? "Always";
  }

  private async superviseOne(pod: Pod, name: string): Promise<void> {
    const c = this.ctr(name);
    const { kind } = this.containerOf(pod, name);
    if (c.completed || c.final) return;
    const now = Date.now();
    if (c.state.running) return;
    if (!c.launched) {
      if (c.nextStartAt === undefined || now >= c.nextStartAt) await this.launch(pod, name);
      return;
    }
    const exit = c.state.terminated;
    if (exit) {
      if (kind === "init" && exit.exitCode === 0) {
        c.completed = true;
        await this.save();
        return;
      }
      if (!shouldRestart(this.policyFor(pod, kind), exit.exitCode)) {
        c.final = true;
        await this.save();
        return;
      }
      const plan = planRestart(c.crashBackoff, now, now);
      c.crashBackoff = plan.entry;
      if (plan.startAtMs > now) {
        c.state = { waiting: { reason: "CrashLoopBackOff", message: `back-off ${formatDuration(plan.backoffMs)} restarting failed container=${name} pod=${pod.metadata.name}_${pod.metadata.namespace}(${pod.metadata.uid})` } };
        c.nextStartAt = plan.startAtMs;
        await this.save();
        await this.api.event(pod, "Warning", "BackOff", `Back-off restarting failed container ${name} in pod ${pod.metadata.name}_${pod.metadata.namespace}(${pod.metadata.uid})`, this.fieldPath(pod, name)).catch(() => {});
        return;
      }
      c.restartCount++;
      await this.launch(pod, name);
      return;
    }
    if (c.nextStartAt !== undefined && now >= c.nextStartAt) {
      c.nextStartAt = undefined;
      if (c.state.waiting?.reason === "CrashLoopBackOff") c.restartCount++;
      await this.launch(pod, name);
    }
  }

  private async retryLater(pod: Pod, name: string, reason: string, message: string): Promise<void> {
    const c = this.ctr(name);
    const delay = c.retryMs ? Math.min(c.retryMs * 2, RETRY_MAX_MS) : RETRY_INITIAL_MS;
    c.retryMs = delay;
    c.nextStartAt = Date.now() + delay;
    c.state = { waiting: { reason, message } };
    await this.save();
    this.log(`${name}: ${reason}: ${message}`);
  }

  private async pullSecrets(pod: Pod): Promise<string[]> {
    const configs: string[] = [];
    for (const ref of pod.spec.imagePullSecrets ?? []) {
      const data = await this.api.secretData(pod.metadata.namespace, ref.name).catch(() => null);
      if (data?.[DOCKER_CONFIG_KEY]) configs.push(data[DOCKER_CONFIG_KEY]);
    }
    return configs;
  }

  private async ensureImage(pod: Pod, spec: PodContainer, name: string): Promise<string | null> {
    const cri = this.cri;
    const policy = pullPolicy(spec);
    const fieldPath = this.fieldPath(pod, name);
    let image = policy === "Always" ? null : await cri.imageStatus(spec.image);
    if (!image && policy === "Never") {
      await this.retryLater(pod, name, "ErrImageNeverPull", `Container image "${spec.image}" is not present with pull policy of Never`);
      return null;
    }
    if (!image) {
      await this.api.event(pod, "Normal", "Pulling", `Pulling image "${spec.image}"`, fieldPath).catch(() => {});
      try {
        await cri.pull(spec.image, pullAuth(spec.image, await this.pullSecrets(pod)));
        image = await cri.imageStatus(spec.image);
        if (!image) throw new Error(`image ${spec.image} is not present after the pull`);
      } catch (err) {
        const backoff = this.ctr(name).retryMs !== undefined;
        await this.api.event(pod, "Warning", "Failed", `Failed to pull image "${spec.image}": ${errorText(err)}`, fieldPath).catch(() => {});
        await this.retryLater(pod, name, backoff ? "ImagePullBackOff" : "ErrImagePull", backoff ? `Back-off pulling image "${spec.image}"` : errorText(err));
        return null;
      }
      await this.api.event(pod, "Normal", "Pulled", `Successfully pulled image "${spec.image}"`, fieldPath).catch(() => {});
    }
    return image.repoDigests[0] ?? image.id;
  }

  private async launch(pod: Pod, name: string): Promise<void> {
    const c = this.ctr(name);
    const { spec } = this.containerOf(pod, name);
    const sandboxId = this.state.sandboxId;
    if (!sandboxId) return;
    c.nextStartAt = undefined;
    c.state = { waiting: { reason: "ContainerCreating" } };
    let config: ContainerConfig;
    const attempt = c.restartCount;
    try {
      const podEnv = await resolveEnv({ pod, container: spec, podIP: this.state.podIP!, hostIP: this.state.hostIP! }, {
        configMap: (n) => this.api.configMapData(pod.metadata.namespace, n),
        secret: (n) => this.api.secretData(pod.metadata.namespace, n),
      });
      const env = { ...platformEnv(), ...podEnv };
      const { command, args } = expandCommand(spec, env);
      config = containerConfig(pod, spec, attempt, command, args, env);
    } catch (err) {
      await this.api.event(pod, "Warning", "Failed", `Error: ${errorText(err)}`, this.fieldPath(pod, name)).catch(() => {});
      await this.retryLater(pod, name, "CreateContainerConfigError", errorText(err));
      return;
    }
    let imageID: string | null;
    try {
      imageID = await this.ensureImage(pod, spec, name);
    } catch (err) {
      await this.retryLater(pod, name, "ErrImagePull", errorText(err));
      return;
    }
    if (!imageID || this.state.phase !== "running") return;
    let created: string | undefined;
    try {
      const cri = this.cri;
      const path = `${CONFIG_ROOT}/${name}-${attempt}.json`;
      await cri.writeFile(path, JSON.stringify(config));
      created = await cri.createContainer(sandboxId, path, SANDBOX_CONFIG_PATH);
      await cri.startContainer(created);
      c.id = created;
    } catch (err) {
      if (created) await this.cri.removeContainer(created).catch(() => {});
      await this.api.event(pod, "Warning", "Failed", `Error: ${errorText(err)}`, this.fieldPath(pod, name)).catch(() => {});
      await this.retryLater(pod, name, "CreateContainerError", errorText(err));
      return;
    }
    c.imageID = imageID;
    c.launched = true;
    c.retryMs = undefined;
    const startedAt = new Date().toISOString();
    c.state = { running: { startedAt } };
    c.started = !spec.startupProbe;
    c.ready = c.started && !spec.readinessProbe;
    this.armProbes(name, spec, Date.now());
    await this.save();
    await this.api.event(pod, "Normal", "Started", `Started container ${name}`, this.fieldPath(pod, name)).catch(() => {});
    await this.removeStale(name, c);
  }

  private async removeStale(name: string, c: CtrState): Promise<void> {
    const sandboxId = this.state.sandboxId;
    if (!sandboxId || c.restartCount < 2) return;
    try {
      const stale = (await this.cri.list(sandboxId)).filter((l) => l.name === name && l.attempt < c.restartCount - 1);
      for (const s of stale) await this.cri.removeContainer(s.id);
    } catch (err) {
      this.log(`removing stale ${name}: ${errorText(err)}`);
    }
  }

  private async settle(pod: Pod): Promise<void> {
    const initFailed = (pod.spec.initContainers ?? []).some((spec) => !isSidecar(spec) && this.ctr(spec.name).final);
    const apps = pod.spec.containers.map((spec) => this.ctr(spec.name));
    const appsDone = this.state.stage >= planFor(pod).start.length && apps.length > 0 && apps.every((a) => a.final);
    if (!initFailed && !appsDone) return;
    const failed = initFailed || apps.some((a) => a.state.terminated?.exitCode !== 0);
    this.state.terminal = failed ? "Failed" : "Succeeded";
    await this.stopPlan(pod, Date.now() + terminationGraceMs(pod));
    await this.finishRun(pod);
  }

  private async finishRun(pod: Pod): Promise<void> {
    this.state.phase = "finished";
    this.state.generation++;
    for (const key of Object.keys(this.state.alarms)) delete this.state.alarms[key];
    await this.save();
    await this.cleanupSandbox();
    await this.destroyContainer();
    await this.ledger().setRunning(this.uid, false).catch(() => {});
    await this.scheduleAlarm();
    await this.writeStatus(pod);
  }

  private async cleanupSandbox(): Promise<void> {
    const sandboxId = this.state.sandboxId;
    if (!sandboxId || !this.container?.running) return;
    try {
      await this.cri.stopPodSandbox(sandboxId);
      await this.cri.removePodSandbox(sandboxId);
    } catch (err) {
      this.log(`removing sandbox: ${errorText(err)}`);
    }
  }

  private async stopPlan(pod: Pod, deadlineMs: number): Promise<void> {
    if (!this.state.sandboxId || !this.container?.running) return;
    for (const names of planFor(pod).stop) {
      const running = names.map((n) => ({ name: n, c: this.ctr(n) })).filter(({ c }) => c.id && !c.state.terminated);
      await Promise.all(
        running.map(async ({ name, c }) => {
          try {
            await this.cri.stopContainer(c.id!, (deadlineMs - Date.now()) / 1000);
            await this.recordExit(name, c);
          } catch (err) {
            this.log(`stopping ${name}: ${errorText(err)}`);
          }
        }),
      );
    }
  }

  private async beginTermination(pod: Pod): Promise<void> {
    if (this.state.phase === "terminating") {
      if (!this.terminating) this.terminating = this.terminate(pod);
      await this.writeStatus(pod);
      return;
    }
    const grace = terminationGraceMs(pod);
    this.state.phase = "terminating";
    delete this.state.alarms.restart;
    delete this.state.alarms.startRetry;
    for (const key of Object.keys(this.state.alarms)) {
      if (key.startsWith("probe:")) delete this.state.alarms[key];
    }
    for (const c of Object.values(this.state.containers)) c.ready = false;
    this.state.alarms.terminate = Date.now() + grace + 30_000;
    await this.save();
    this.log(`terminating (grace=${grace}ms)`);
    for (const spec of [...(pod.spec.initContainers ?? []), ...pod.spec.containers]) {
      if (this.ctr(spec.name).id) await this.api.event(pod, "Normal", "Killing", `Stopping container ${spec.name}`, this.fieldPath(pod, spec.name)).catch(() => {});
    }
    await this.scheduleAlarm();
    this.terminating = this.terminate(pod);
    this.ctx.waitUntil(this.terminating);
  }

  private async terminate(pod: Pod): Promise<void> {
    try {
      await this.chain;
      const deadline = Date.now() + terminationGraceMs(pod);
      await this.stopPlan(pod, deadline);
      await this.finalizeTermination(pod);
    } catch (err) {
      this.log(`terminate: ${errorText(err)}`);
    } finally {
      this.terminating = undefined;
    }
  }

  private async finalizeTermination(pod: Pod): Promise<void> {
    const ref = this.state.ref;
    const now = new Date().toISOString();
    for (const c of Object.values(this.state.containers)) {
      if (c.state.terminated) continue;
      const exit: ContainerStateTerminated = { exitCode: 137, reason: "Error", message: "pod deleted before the container started", finishedAt: now, containerID: this.containerID(c.id) };
      c.state = { terminated: c.lastState?.terminated ?? exit };
    }
    const exitCodes = pod.spec.containers.map((s) => this.ctr(s.name).state.terminated?.exitCode ?? 137);
    this.state.terminal = exitCodes.every((code) => code === 0) ? "Succeeded" : "Failed";
    this.state.phase = "finished";
    this.state.generation++;
    await this.save();
    await this.cleanupSandbox();
    await this.destroyContainer();
    await this.writeStatus(pod).catch((err) => this.log(`final status: ${errorText(err)}`));
    if (ref) await this.api.deletePod(ref.namespace, ref.name, this.uid).catch((err) => this.log(`final delete: ${errorText(err)}`));
    await this.ledger().release(this.uid).catch(() => {});
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.state = initialState();
    this.log("terminated and removed");
  }

  private async killContainer(pod: Pod, name: string, reason: string): Promise<void> {
    const c = this.ctr(name);
    if (!c.id || c.state.terminated) return;
    c.killReason = reason;
    for (const kind of probeKinds()) delete this.state.alarms[`probe:${name}:${kind}`];
    c.probes = {};
    await this.save();
    try {
      await this.cri.stopContainer(c.id, terminationGraceMs(pod) / 1000);
    } catch (err) {
      this.log(`stopping ${name}: ${errorText(err)}`);
    }
    await this.observe(pod);
  }

  private armProbes(name: string, spec: PodContainer, nowMs: number): void {
    const c = this.ctr(name);
    const arm = (kind: ProbeKind, probe: Probe | undefined) => {
      if (!probe) return;
      const p = probeSpec(probe);
      c.probes[kind] = { resultRun: 0, nextAtMs: nowMs + p.initialDelayMs };
      this.state.alarms[`probe:${name}:${kind}`] = nowMs + p.initialDelayMs;
    };
    arm("startup", spec.startupProbe);
    if (!spec.startupProbe) {
      arm("readiness", spec.readinessProbe);
      arm("liveness", spec.livenessProbe);
    }
  }

  private async runProbe(name: string, kind: ProbeKind, pod: Pod): Promise<void> {
    const { spec } = this.containerOf(pod, name);
    const c = this.ctr(name);
    const probe = spec[`${kind}Probe` as const];
    const state = c.probes[kind];
    if (!probe || !state || this.state.phase !== "running" || !c.state.running || c.killReason) return;
    const p = probeSpec(probe);
    const result = await this.probeOnce(probe, spec, c, p.timeoutMs);
    const step = stepProbe(state, result.result, p, Date.now());
    c.probes[kind] = step.state;
    this.state.alarms[`probe:${name}:${kind}`] = step.state.nextAtMs;
    if (step.settled === undefined) {
      await this.save();
      return;
    }
    const fieldPath = this.fieldPath(pod, name);
    if (step.settled === "failure") {
      await this.api.event(pod, "Warning", "Unhealthy", `${kind[0].toUpperCase()}${kind.slice(1)} probe failed: ${result.message}`, fieldPath).catch(() => {});
    }
    if (kind === "readiness") {
      c.ready = step.settled === "success" && c.started;
    } else if (kind === "startup") {
      if (step.settled === "success") {
        c.started = true;
        c.ready = !spec.readinessProbe;
        delete c.probes.startup;
        delete this.state.alarms[`probe:${name}:startup`];
        const now = Date.now();
        const arm = (k: ProbeKind, pr: Probe | undefined) => {
          if (!pr) return;
          c.probes[k] = { resultRun: 0, nextAtMs: now };
          this.state.alarms[`probe:${name}:${k}`] = now;
        };
        arm("readiness", spec.readinessProbe);
        arm("liveness", spec.livenessProbe);
      } else {
        await this.api.event(pod, "Normal", "Killing", `Container ${name} failed startup probe, will be restarted`, fieldPath).catch(() => {});
        await this.killContainer(pod, name, "startup probe failed");
      }
    } else if (step.settled === "failure") {
      await this.api.event(pod, "Normal", "Killing", `Container ${name} failed liveness probe, will be restarted`, fieldPath).catch(() => {});
      await this.killContainer(pod, name, "liveness probe failed");
    }
    await this.save();
  }

  private async probeOnce(probe: Probe, spec: PodContainer, c: CtrState, timeoutMs: number): Promise<{ result: ProbeResult; message: string }> {
    const container = this.container;
    if (!container) return { result: "unknown", message: "no container" };
    try {
      if (probe.httpGet) {
        const port = probePort(probe.httpGet.port, spec);
        const headers = new Headers({ "User-Agent": "kube-probe/1.0", Accept: "*/*" });
        for (const h of probe.httpGet.httpHeaders ?? []) headers.set(h.name, h.value);
        const resp = await container.getTcpPort(port).fetch(`http://${probe.httpGet.host ?? "pod"}:${port}${probe.httpGet.path ?? "/"}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
        const body = (await resp.text()).slice(0, 10 * 1024);
        if (resp.status >= 200 && resp.status < 400) return { result: "success", message: body };
        return { result: "failure", message: `HTTP probe failed with statuscode: ${resp.status}` };
      }
      if (probe.tcpSocket) {
        const port = probePort(probe.tcpSocket.port, spec);
        const socket = container.getTcpPort(port).connect(`pod:${port}`);
        await Promise.race([socket.opened, new Promise((_, reject) => setTimeout(() => reject(new Error("dial timeout")), timeoutMs))]);
        await socket.close();
        return { result: "success", message: "" };
      }
      if (probe.exec) {
        if (!c.id) return { result: "unknown", message: "container is not created" };
        const out = await this.cri.exec(c.id, probe.exec.command, Math.max(1, Math.ceil(timeoutMs / 1000)));
        const text = out.stdout + out.stderr;
        if (out.exitCode === 0) return { result: "success", message: text };
        return { result: "failure", message: text.trim() || `command exited with ${out.exitCode}` };
      }
      return { result: "unknown", message: "probe has no handler" };
    } catch (err) {
      return { result: "failure", message: errorText(err) };
    }
  }

  private transitioning(pod: Pod): boolean {
    if (this.state.stage < planFor(pod).start.length) return true;
    return Object.values(this.state.containers).some((c) => !c.state.running && !c.final && !c.completed && c.nextStartAt === undefined);
  }

  private async armAlarms(pod: Pod): Promise<void> {
    const now = Date.now();
    if (this.state.phase === "running") {
      this.state.alarms.keepalive = now + (this.transitioning(pod) ? TRANSITION_POLL_INTERVAL_MS : STATUS_POLL_INTERVAL_MS);
    }
    const due = Object.values(this.state.containers).map((c) => c.nextStartAt).filter((t): t is number => t !== undefined);
    if (due.length > 0) this.state.alarms.restart = Math.min(...due);
    else delete this.state.alarms.restart;
    await this.save();
    await this.scheduleAlarm();
  }

  private async keepalive(): Promise<void> {
    const container = this.container;
    if (!container) return;
    if (this.state.phase === "running") {
      if (Date.now() - this.state.lastKeepaliveAt >= KEEPALIVE_INTERVAL_MS) {
        try {
          await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
          this.state.lastKeepaliveAt = Date.now();
        } catch (err) {
          this.log(`keepalive: ${errorText(err)}`);
        }
      }
      if (!container.running) {
        if (!this.monitoring) await this.onRuntimeExit(new Error("container is not running: ContainerStatusUnknown"));
        return;
      }
    }
    if (this.state.phase === "startfailed" && this.state.alarms.startRetry !== undefined) return;
    await this.advance();
  }

  private async scheduleAlarm(): Promise<void> {
    const times = Object.values(this.state.alarms);
    if (times.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...times)));
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const due = Object.entries(this.state.alarms).filter(([, at]) => at <= now).map(([name]) => name);
    const pod = this.state.pod;
    for (const name of due) {
      if (name === "keepalive") {
        delete this.state.alarms.keepalive;
        await this.keepalive();
      } else if (name === "restart" || name === "startRetry") {
        delete this.state.alarms[name];
        await this.save();
        if (name === "startRetry") this.state.phase = "idle";
        await this.sync();
      } else if (name === "terminate" && pod) {
        delete this.state.alarms.terminate;
        await this.save();
        if (this.state.phase === "terminating" && !this.terminating) this.terminating = this.terminate(pod);
      } else if (name.startsWith("probe:") && pod) {
        const [, container, kind] = name.split(":");
        await this.exclusive(() => this.runProbe(container, kind as ProbeKind, pod));
        await this.writeStatus(pod);
      } else {
        delete this.state.alarms[name];
        await this.save();
      }
    }
    await this.scheduleAlarm();
  }

  private runOf(pod: Pod, spec: PodContainer): ContainerRun {
    const c = this.ctr(spec.name);
    const waiting = !c.launched && !c.state.terminated && !c.state.running && c.state.waiting?.reason === "ContainerCreating" && this.state.sandboxReady;
    return {
      name: spec.name,
      image: spec.image,
      imageID: c.imageID,
      containerID: this.containerID(c.id),
      state: waiting ? { waiting: { reason: "PodInitializing" } } : c.state,
      lastState: c.lastState,
      restartCount: c.restartCount,
      ready: c.ready,
      started: c.started,
    };
  }

  private runState(pod: Pod): RunState {
    return {
      phase: this.state.terminal,
      podIP: this.state.podIP,
      hostIP: this.state.hostIP,
      startTime: this.state.startTime,
      initContainers: (pod.spec.initContainers ?? []).map((s) => this.runOf(pod, s)),
      containers: pod.spec.containers.map((s) => this.runOf(pod, s)),
      initialized: this.state.stage >= (pod.spec.initContainers ?? []).length,
      sandboxReady: this.state.sandboxReady,
    };
  }

  private async writeStatus(pod: Pod): Promise<void> {
    const status = buildPodStatus(pod, this.runState(pod), new Date().toISOString());
    const encoded = JSON.stringify(status);
    if (encoded === this.state.reported) return;
    const written = await this.api.putStatus(pod, status);
    if (!written) return;
    this.state.pod = written;
    this.state.reported = encoded;
    await this.save();
  }
}
