import { CONTAINERS_CA_DIR, type Pod, type PodContainer } from "./spec.ts";

const NAMESPACE_MODE_NODE = 2;
const WRITE_CHUNK_CHARS = 64 * 1024;

export const POD_LOG_ROOT = "/var/log/pods";
export const POD_VOLUME_ROOT = "/var/lib/k8flare/pods";
export const CONFIG_ROOT = "/var/lib/k8flare/config";

export interface CRIMount {
  container_path: string;
  host_path: string;
  readonly: boolean;
}

export interface SandboxConfig {
  metadata: { name: string; namespace: string; uid: string; attempt: number };
  log_directory: string;
  labels: Record<string, string>;
  linux: { security_context: { namespace_options: { network: number } } };
}

export interface ContainerConfig {
  metadata: { name: string; attempt: number };
  image: { image: string };
  command?: string[];
  args?: string[];
  working_dir?: string;
  envs: Array<{ key: string; value: string }>;
  mounts: CRIMount[];
  log_path: string;
  labels: Record<string, string>;
  linux: { security_context: { run_as_user?: { value: number }; run_as_group?: { value: number } } };
}

export function podLogDirectory(pod: Pod): string {
  return `${POD_LOG_ROOT}/${pod.metadata.namespace}_${pod.metadata.name}_${pod.metadata.uid}`;
}

export function volumeDirectory(pod: Pod, volume: string): string {
  return `${POD_VOLUME_ROOT}/${pod.metadata.uid}/volumes/${volume}`;
}

export function sandboxConfig(pod: Pod): SandboxConfig {
  return {
    metadata: { name: pod.metadata.name, namespace: pod.metadata.namespace, uid: pod.metadata.uid, attempt: 0 },
    log_directory: podLogDirectory(pod),
    labels: { "io.kubernetes.pod.name": pod.metadata.name, "io.kubernetes.pod.namespace": pod.metadata.namespace, "io.kubernetes.pod.uid": pod.metadata.uid },
    linux: { security_context: { namespace_options: { network: NAMESPACE_MODE_NODE } } },
  };
}

export function containerMounts(pod: Pod, container: PodContainer): CRIMount[] {
  const mounts: CRIMount[] = [{ container_path: CONTAINERS_CA_DIR, host_path: CONTAINERS_CA_DIR, readonly: true }];
  for (const mount of container.volumeMounts ?? []) {
    const volume = pod.spec.volumes?.find((v) => v.name === mount.name);
    if (!volume) throw new Error(`volumeMount ${mount.name} of container ${container.name} names no volume`);
    if (!volume.emptyDir) throw new Error(`volume ${mount.name} is not supported by the containerd runtime yet: only emptyDir is`);
    const host = volumeDirectory(pod, mount.name);
    mounts.push({ container_path: mount.mountPath, host_path: mount.subPath ? `${host}/${mount.subPath}` : host, readonly: Boolean(mount.readOnly) });
  }
  return mounts;
}

export function containerConfig(pod: Pod, container: PodContainer, attempt: number, command: string[], args: string[], env: Record<string, string>): ContainerConfig {
  const security = container.securityContext;
  const config: ContainerConfig = {
    metadata: { name: container.name, attempt },
    image: { image: container.image },
    envs: Object.entries(env).map(([key, value]) => ({ key, value })),
    mounts: containerMounts(pod, container),
    log_path: `${container.name}/${attempt}.log`,
    labels: { "io.kubernetes.container.name": container.name, "io.kubernetes.pod.name": pod.metadata.name, "io.kubernetes.pod.namespace": pod.metadata.namespace, "io.kubernetes.pod.uid": pod.metadata.uid },
    linux: { security_context: {} },
  };
  if (command.length > 0) config.command = command;
  if (args.length > 0) config.args = args;
  if (container.workingDir) config.working_dir = container.workingDir;
  if (security?.runAsUser !== undefined) config.linux.security_context.run_as_user = { value: security.runAsUser };
  if (security?.runAsGroup !== undefined) config.linux.security_context.run_as_group = { value: security.runAsGroup };
  return config;
}

export type CRIContainerState = "CONTAINER_CREATED" | "CONTAINER_RUNNING" | "CONTAINER_EXITED" | "CONTAINER_UNKNOWN";

export interface CRIContainer {
  id: string;
  name: string;
  attempt: number;
  state: CRIContainerState;
}

export interface CRIExit {
  state: CRIContainerState;
  exitCode: number;
  reason: string;
  message: string;
  startedAt?: string;
  finishedAt?: string;
  imageRef?: string;
}

export interface CRIImage {
  id: string;
  repoDigests: string[];
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type RunCommand = (argv: string[]) => Promise<ExecResult>;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export class CrictlError extends Error {
  readonly exitCode: number;
  readonly stderr: string;

  constructor(argv: string[], result: ExecResult) {
    super(`crictl ${argv.slice(0, 2).join(" ")} exited ${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
    this.exitCode = result.exitCode;
    this.stderr = result.stderr;
  }
}

function parseJSON<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`crictl ${what} returned invalid JSON: ${text.slice(0, 200)}`);
  }
}

export class Crictl {
  private readonly run: RunCommand;

  constructor(run: RunCommand) {
    this.run = run;
  }

  private async crictl(args: string[]): Promise<string> {
    const argv = ["crictl", ...args];
    const result = await this.run(argv);
    if (result.exitCode !== 0) throw new CrictlError(args, result);
    return result.stdout;
  }

  async ready(): Promise<boolean> {
    try {
      const result = await this.run(["crictl", "version"]);
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  async writeFile(path: string, content: string): Promise<void> {
    const encoded = toBase64(new TextEncoder().encode(content));
    for (let offset = 0; offset === 0 || offset < encoded.length; offset += WRITE_CHUNK_CHARS) {
      const append = offset > 0;
      const script = append
        ? 'printf %s "$2" | base64 -d >> "$1"'
        : 'umask 077; mkdir -p "$(dirname "$1")" && printf %s "$2" | base64 -d > "$1"';
      const result = await this.run(["sh", "-c", script, "write", path, encoded.slice(offset, offset + WRITE_CHUNK_CHARS)]);
      if (result.exitCode !== 0) throw new Error(`writing ${path} failed: ${result.stderr.trim()}`);
    }
  }

  async makeVolume(path: string): Promise<void> {
    const result = await this.run(["sh", "-c", 'mkdir -p "$1" && chmod 0777 "$1"', "volume", path]);
    if (result.exitCode !== 0) throw new Error(`creating ${path} failed: ${result.stderr.trim()}`);
  }

  async runPodSandbox(configPath: string): Promise<string> {
    return (await this.crictl(["runp", configPath])).trim();
  }

  async stopPodSandbox(id: string): Promise<void> {
    await this.crictl(["stopp", id]);
  }

  async removePodSandbox(id: string): Promise<void> {
    await this.crictl(["rmp", "--force", id]);
  }

  async pull(image: string, auth?: string): Promise<void> {
    await this.crictl(["pull", ...(auth ? ["--auth", auth] : []), image]);
  }

  async imageStatus(image: string): Promise<CRIImage | null> {
    const result = await this.run(["crictl", "inspecti", "-o", "json", image]);
    if (result.exitCode !== 0) return null;
    const parsed = parseJSON<{ status?: { id?: string; repoDigests?: string[] } }>(result.stdout, "inspecti");
    if (!parsed.status?.id) return null;
    return { id: parsed.status.id, repoDigests: parsed.status.repoDigests ?? [] };
  }

  async createContainer(sandboxId: string, containerPath: string, sandboxPath: string): Promise<string> {
    return (await this.crictl(["create", sandboxId, containerPath, sandboxPath])).trim();
  }

  async startContainer(id: string): Promise<void> {
    await this.crictl(["start", id]);
  }

  async stopContainer(id: string, timeoutSeconds: number): Promise<void> {
    await this.crictl(["stop", "--timeout", String(Math.max(0, Math.floor(timeoutSeconds))), id]);
  }

  async removeContainer(id: string): Promise<void> {
    await this.crictl(["rm", "--force", id]);
  }

  async list(sandboxId: string): Promise<CRIContainer[]> {
    const parsed = parseJSON<{ containers?: Array<{ id: string; state: CRIContainerState; metadata?: { name?: string; attempt?: number } }> }>(await this.crictl(["ps", "-a", "--pod", sandboxId, "-o", "json"]), "ps");
    return (parsed.containers ?? []).map((c) => ({ id: c.id, name: c.metadata?.name ?? "", attempt: c.metadata?.attempt ?? 0, state: c.state }));
  }

  async inspect(id: string): Promise<CRIExit> {
    const parsed = parseJSON<{ status?: { state?: CRIContainerState; exitCode?: number; reason?: string; message?: string; startedAt?: string; finishedAt?: string; imageRef?: string } }>(await this.crictl(["inspect", "-o", "json", id]), "inspect");
    const status = parsed.status ?? {};
    return {
      state: status.state ?? "CONTAINER_UNKNOWN",
      exitCode: status.exitCode ?? 0,
      reason: status.reason ?? "",
      message: status.message ?? "",
      startedAt: status.startedAt,
      finishedAt: status.finishedAt,
      imageRef: status.imageRef,
    };
  }

  execArgv(id: string, command: string[], options: { stdin?: boolean; tty?: boolean; timeoutSeconds?: number } = {}): string[] {
    return ["crictl", "exec", ...(options.timeoutSeconds ? ["--timeout", String(options.timeoutSeconds)] : []), ...(options.stdin ? ["-i"] : []), ...(options.tty ? ["-t"] : []), id, ...command];
  }

  async exec(id: string, command: string[], timeoutSeconds: number): Promise<ExecResult> {
    return this.run(this.execArgv(id, command, { timeoutSeconds }));
  }
}
