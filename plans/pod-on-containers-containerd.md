# Pod on Containers v2: containerd inside the PodKubelet container

Revision of `plans/pod-on-containers.md`. The `PodKubelet` Durable Object
stays the kubelet, the virtual Node `cloudflare`, the placement pass, the
`PodLedger`, egress routing and the kubectl stream front stay as they are.
What changes is what runs inside the one container a Pod gets: instead of
the Pod's own image, it is a fixed containerd image, and the Pod's
containers run inside it through CRI.

## Why

v1 can only start images declared in the deployment config or digest-pinned in
`registry.cloudflare.com`, because the `durable_object` scheduling policy
pulls nothing else (FINDINGS.md #1b, image-management docs). It also
rejects every Pod with more than one container, init containers or
volumes, and cannot serve `kubectl logs`. Running containerd in the
container moves image pulls and container lifecycle inside it, where
Docker Hub, tags, sidecars and logs all work.

## Configuration: `cloudflare.config.ts`

The project moves from `wrangler.jsonc` to `cloudflare.config.ts` (cf CLI,
`@cloudflare/config`) before this work, and every config below is written
in that form. `cf migrate --dry-run` (cf 1.0.0-beta.12, 2026-10-14) does
not carry the parts this plan depends on and lists them as required
manual follow-ups: the `containers` entry, all eight Durable Object
bindings, and the Durable Object `migrations` (replaced by `exports`
lifecycle declarations).

The container is declared with `defineContainer` and attached to the
`PodKubelet` export:

```ts
const podRuntime = defineContainer({
  name: "k8flare-pod-runtime",
  schedulingPolicy: "durable-object",
  images: { "pod-runtime": { dockerfile: "./images/pod-runtime/Dockerfile" } },
});

exports: {
  PodKubelet: exports.durableObject({ storage: "sqlite", container: podRuntime }),
}
```

Spelling differs from Wrangler: `schedulingPolicy: "durable-object"`
(hyphen), not `scheduling_policy: "durable_object"`. cf rejects preview
deployments for `durable-object` containers, so every platform check uses
a full deployment (`cf build`, `cf deploy --dry-run`, then `cf deploy`
after approval).

## Decisions

- **One Pod, one container, one containerd.** The `PodKubelet` DO starts
  one `durable_object` container from a single declared image
  (`images/pod-runtime`: containerd with its CRI plugin, runc and
  `crictl`, nothing Pod-specific), built at deploy time. containerd
  rather than `dockerd`: it is what the kubelet itself drives, CRI
  already has Pod sandboxes, image pulls with auth and kubelet-format
  container logs, and it carries no second daemon. The Pod's image is no longer the container's image.
- **The Pod sandbox uses the node network namespace.** Cloudflare
  Containers do not allow iptables (Sandbox Docker-in-Docker guide), so
  there is no CNI: the sandbox is created with
  `NamespaceOption.network: NODE`, which needs no CNI plugin. All containers of
  the Pod share the outer container's network stack, which is exactly a
  Pod's shared network namespace: sidecars reach each other on
  `localhost`.
- **Ports inside a Pod must not collide.** The placement pass rejects
  (Pending + Warning Event) a Pod in which two containers declare the
  same `containerPort` and protocol. Upstream only warns; this compute
  class rejects, because the collision is certain. An undeclared
  collision fails at bind time inside the container and surfaces as
  that container's crash and CrashLoopBackOff, as on a real node.
- **The DO drives CRI through `crictl` over `exec`.** CRI is gRPC on a
  unix socket, which `getTcpPort().fetch` (HTTP/1.1) cannot speak, so the
  DO runs `crictl ... -o json` with `ctx.container.exec` (16–43 ms per
  call, FINDINGS #4) and parses the output. No port is opened. Streaming
  calls (`exec`, `attach`, `logs -f`) run `crictl` under `exec` with
  `pty` or piped stdio. If `exec` round trips turn out too slow, a small
  HTTP shim inside the image is the fallback, decided in step 0.
- **Images are pulled by containerd.** Any reference containerd accepts
  (Docker Hub, tags, other registries) works. `imagePullSecrets` become
  `crictl pull --creds` / `--auth`. `imagePullPolicy` follows the kubelet
  rules. Pulled images live on the container's disk and are lost when
  the container stops; there is no cache across Pods in this version.
- **Container ordering follows the kubelet.**
  1. Init containers run one at a time; each must exit 0 before the next.
     A failure restarts the sequence under the Pod's `restartPolicy`.
  2. Native sidecars (`initContainers` with `restartPolicy: Always`)
     start in declaration order; the next starts once the sidecar is
     running and its `startupProbe`, if any, has passed. They keep
     running and restart on exit.
  3. App containers start together.
  4. On deletion: app containers get SIGTERM, then sidecars in reverse
     order, all within `terminationGracePeriodSeconds`, then `destroy()`.
- **Volumes become directories inside the container.** `emptyDir` is a
  directory under `/var/lib/k8flare/pods/<uid>/volumes/` bind-mounted into
  every container that mounts it. ConfigMap, Secret, downwardAPI and
  projected volumes (including the ServiceAccount token) are written there
  by the DO through `exec` before the containers start
  and rewritten when they change. This lifts v1's token-file limitation,
  so `rest.InClusterConfig` works. `hostPath` and persistent volumes stay
  rejected.
- **Logs and attach come from containerd.** CRI writes each container's
  log in the kubelet format under the sandbox's log directory, and keeps
  the previous instance's file, so `kubectl logs` (`-c`, `--previous`,
  `--since`, `-f`) reads those files. `attach` is `crictl attach`. This
  removes FINDINGS #19 and the stdout-symlink failure (#2c), because the
  inner containers' stdio belongs to containerd, not the platform.
- **Instance shape includes the runtime's overhead.** The Pod's summed
  requests (max of request and limit, as in v1) plus a fixed
  containerd allowance become the instance. The allowance is measured in
  step 0, not guessed. If it does not fit in `lite`, `lite` is no longer
  offered.
- **Networking is unchanged and stays in the DO.** Egress interception,
  ClusterIP / Pod IP routing between Pod DOs, ingress through
  `getTcpPort(port)` and `port-forward` keep working as in v1, on the
  assumption that host-network inner containers are seen by the platform
  as the outer container. That assumption is checked in step 0.

## Rejected after this change (Pending + Event)

`hostNetwork`, `hostPID`, `hostIPC`, `privileged`, `hostPath`,
persistent volumes, duplicate declared ports within a Pod, a shape
outside the instance limits, egress to Services over anything but
HTTP/HTTPS (unchanged from v1).

## Removed from v1

The image allowlist (`CONTAINERS_IMAGES`, `images.generated.ts`,
`scripts/genimages.mjs`, the `containers.k8flare.com/image` annotation),
the recorded ENTRYPOINT/CMD metadata, the single-container and no-volume
rejections, the `logs` and `attach` refusals.

## Steps and how each is checked

Platform checks need a Cloudflare deployment; each one is asked for
before it runs and deleted afterwards.

| # | Step | Check |
|---|---|---|
| M | Migrate the repo to `cloudflare.config.ts` (separate change, first) | `cf migrate`, resolve every `[required]` item, then `cf build`, `cf deploy --dry-run`, `make gen`, Unit/E2E/Conformance green; `wrangler dev` in `scripts/ci/e2e.sh` becomes `cf dev`; `wrangler.jsonc` deleted |
| 0 | Spike: containerd in a `durable_object` container | Extend `experiments/do-kubelet-spike`, moved to `cloudflare.config.ts`. Locally first (`cf dev` + Docker), then one approved deployment. Record in FINDINGS.md: (a) containerd with runc starts (cgroups, overlayfs or the native snapshotter); (b) `crictl runp` with a NODE network sandbox succeeds without CNI; (c) `crictl pull nginx:1.27` from Docker Hub and the start-to-ready time; (d) two containers in the sandbox talk over `localhost`; (e) the DO reaches an inner container's port via `getTcpPort`; (f) `interceptAllOutboundHttp` still sees inner containers' egress; (g) containerd's idle memory; (h) latency of `crictl` through `exec`, to decide on the shim |
| 1 | Pure rules: ordering, port collision, shape with allowance, volume plan | Go/TS unit tables: Pod spec → start plan or rejection with reason |
| 2 | Placement pass update | host test: duplicate-port Pod stays Pending with the Event; a multi-container Pod with an `emptyDir` and Docker Hub image is bound |
| 3 | `PodKubelet` drives CRI: pull, init, sidecars, apps, status, restart, delete | unit tests with `crictl` output faked; then local `cf dev` if step 0 shows it runs `durable_object` containers |
| 4 | Volumes: emptyDir, ConfigMap, Secret, projected token | unit tests; on the deployment, a Pod using `rest.InClusterConfig` lists Pods |
| 5 | Logs and attach through CRI | `kubectl logs -c`, `--previous`, `-f` and `kubectl attach` against the deployment |
| 6 | e2e: nginx + a sidecar that `wget`s `localhost`, reached through a Service from another `cloudflare` Pod | on the deployment, with approval |
| 7 | Remove the v1 image allowlist and metadata; update the v1 plan and README | `make gen`, unit tests, full CI green |

## Open questions

- Whether `cf dev` runs `durable-object` containers locally (v1 left
  this unverified for `wrangler dev`; cf's local runtime contains
  handling for the policy, not yet exercised). If not, steps 3 to 6 are checked only on the
  deployment, which raises the number of deployments to ask for.
- Docker Hub's pull rate limits apply per pull with no cache. A shared
  pull-through cache is out of scope for this version.
- Start latency: container start (about 0.6 s measured) plus containerd
  start plus the image pull. Step 0 measures it.

## Progress: step 3 (PodKubelet drives CRI, 2026-10-14)

Code: `packages/control-plane-worker/src/podkubelet/` (`cri.ts` new: pure CRI
config builders and the `crictl` wrapper; `spec.ts`: types, `planFor`,
pull policy and pull credentials, per-container `buildPodStatus`;
`kubelet.ts`: the DO), image `packages/control-plane-worker/images/pod-runtime`,
declared in `cloudflare.config.ts` under the `PodKubelet` container as
`images: { "pod-runtime": ... }` (the v1 `httpd` image is gone). Tests:
`test/kubelet.test.ts` (an in-memory CRI behind `container.exec`) and
`test/podkubelet.test.ts`.

- **Flow.** `reconcile()` only reads the Pod and arms an immediate alarm;
  the work (start the runtime container with the `instance` annotation,
  wait for `crictl version`, create the sandbox with `NamespaceOption.network:
  NODE` and the log directory, pull, create/start per `planFor`) runs in the
  alarm handler, serialised by a promise chain. Reason: image pulls take
  tens of seconds and the wake path awaits `reconcile()` with
  `maxConcurrency` 1, so a long reconcile would stall every other Pod.
- **Sandbox failures** (runtime exit, `runp`, containerd not ready within
  60 s) back off 5 s doubling to 5 min under `startRetry`, as capacity
  errors did in v1; a platform validation error reported by `monitor()`
  (`Invalid custom instance`, ...) is still terminal.
- **Ordering and restarts.** Init containers run one at a time. A failing
  init container is restarted on its own (immediately the first time, then
  CrashLoopBackOff 10 s doubling to 5 min, `planRestart`), the finished
  ones stay finished; this is upstream's behaviour and differs from the
  plan's "restart sequence" wording. Only a lost sandbox (the runtime
  container exits) re-runs all init containers. `restartPolicy: Never`
  with a failed init container fails the Pod. Sidecars wait for `running`
  plus their startup probe. Apps are created together after the last
  phase; each restarts under the Pod's policy with its own backoff.
  Container attempts are numbered by `restartCount`, and attempt n-2 is
  removed after restart n.
- **Pulls** happen when a container is first created, per container, with
  the kubelet's default policy (`Always` for no tag or `:latest`,
  otherwise `IfNotPresent`); `ErrImagePull` then `ImagePullBackOff`
  (10 s doubling) and `ErrImageNeverPull` are reported. A restart
  goes through the same policy, so `Always` pulls again. `imagePullSecrets` are read from
  `.dockerconfigjson`; the entry matching the image's registry host
  (Docker Hub aliases included) is passed as `crictl pull --auth <base64>`
  (not `--creds`, which would show in `ps` inside the container).
- **Status.** `containerStatuses`, `initContainerStatuses` (state,
  lastState, restartCount, `containerd://` IDs, `imageID` from the first
  repo digest), `Initialized` False with the incomplete list while init
  runs, phase per kubelet rules. Polling is folded into the `keepalive`
  alarm: 2 s while a plan phase or a restart is pending, 5 s once steady
  (`STATUS_POLL_INTERVAL_MS`), and `setInactivityTimeout` is renewed every
  60 s (`KEEPALIVE_INTERVAL_MS`). Probes are per container
  (`probe:<name>:<kind>` alarms); exec probes use `crictl exec`, HTTP/TCP
  probes use `getTcpPort` since the sandbox shares the outer network. A
  liveness/startup failure runs `crictl stop` and the restart follows
  the normal path.
- **Deletion.** `crictl stop --timeout <remaining grace>`: apps in
  parallel, then sidecars one by one in reverse, then `stopp`/`rmp`, then
  `destroy()`; the `terminate` alarm restarts the sequence if the DO was
  evicted. The v1 `kill` alarm is gone because `crictl stop` escalates to
  SIGKILL itself. When all apps have ended and will not restart (Never/
  OnFailure), the same stop plan runs for the sidecars and the runtime
  container is destroyed.
- **Removed from the DO:** `IMAGE_ANNOTATION`/`parseImageRef`,
  `composeEntrypoint`/`imageEnv` (CRI applies the image's ENTRYPOINT/CMD;
  `command`/`args` are passed separately after `$(VAR)` expansion), the
  `declaredImages` import. `images.generated.ts`, `genimages.mjs`,
  `CONTAINERS_IMAGES` are untouched (step 7); `make gen` would now
  `docker build` the pod-runtime image to record metadata nobody reads.
- **Mounts.** The inner containers get `/etc/cloudflare/certs` read-only
  (the interception CA only exists in the runtime container, and
  `SSL_CERT_FILE` points at it). `emptyDir` is a host directory
  `/var/lib/k8flare/pods/<uid>/volumes/<name>` (0777) bind-mounted into
  each container; any other volume kind named by a `volumeMount` fails
  that container with `CreateContainerConfigError` until step 4.
- **`kubectl exec`** now runs `crictl exec [-i] [-t] <id>` in the first app
  container. TODO (steps 5-6): `-c <container>` and `--container` default
  annotation are not threaded from `streams.ts` into `PodKubelet.exec`;
  `attach`, `logs`, `port-forward` rewiring and the `ATTACH_UNAVAILABLE` /
  logs refusals are still the v1 ones.
- **Image changes.** The spike's `snapshotter = "native"` under
  `...cri.v1.runtime.containerd` is an unknown key and was ignored
  (containerd logs "Ignoring unknown key in TOML"), so the spike ran with
  overlayfs. The entrypoint now probes whether an overlay mount works on
  `/var/lib/containerd` and writes `config.toml` from `config.toml.in`
  with `overlayfs` or `native` (under `cri.v1.images` plus
  `transfer.v1.local.unpack_config`, without which pulls fail with "no
  unpack platforms defined"). The sandbox config has no `hostname` (runc
  refuses it without a private UTS namespace, which NODE mode shares).
  `NoNewKeyring = true` is set. The entrypoint also `exec`s containerd so
  `monitor()` sees it die. When `/sys/fs/cgroup` is mounted read-only (local
  Docker) it remounts rw and moves processes into `init`, as docker-in-
  docker does; nothing changes where it is already rw. The platform has
  not seen these image changes yet.

### Checks run

`pnpm exec cf workers types`, `pnpm exec tsc --noEmit`, the Unit
workflow's command in `packages/control-plane-worker` (99 tests), `cf
build`, `CLOUDFLARE_ACCOUNT_ID=... cf deploy --dry-run` all pass.

### Local `cf dev` (2026-10-14, Apple silicon, OrbStack)

`make wasm` was needed first (the checked-in `assets/wasm` predated steps
1-2: the scheduler wasm still said "initContainers are not supported").
`cf dev --mode dev --port 18787` starts the PodKubelet container locally
(the runtime image builds, `exec` works, containerd comes up with the
`native` snapshotter, `crictl pull` of the pause image succeeds). A Pod
with an nginx:1.27 app and a busybox native sidecar was bound, got a Pod
IP and reported `ContainerCreating`/`CreateContainerError` with backoff,
but **never reached Running**: `crictl runp` fails in runc with
`unable to start container process: can't get final child's PID from pipe:
EOF`; run by hand, runc dies in container init with `operation not
permitted` after the keyring and cgroup problems above were worked
around. Measured discriminator, running the same built image directly
with Docker (linux/amd64 on this arm64 host, so under Rosetta): with
`--privileged` or `--cap-add ALL` runc, `crictl runp` (NODE network),
`crictl pull nginx:1.27` and two containers in the sandbox all work;
with only `--cap-add SYS_ADMIN --security-opt apparmor=unconfined` (what
`cf dev` gives the container) they fail as above, with or without
`seccomp=unconfined` or `systempaths=unconfined`; adding `NET_ADMIN` makes a
manual `runc run` succeed but not `crictl runp`. So Rosetta is ruled out and
the cause is a capability that `cf dev`'s container lacks and the
platform's has; which one is not isolated. Everything above `runp` is
exercised locally; everything from `runp` on is checked by the unit tests
here and, outside `cf dev`, by hand with `docker run --cap-add ALL`.

Found while driving it (all fixed in the follow-up commits):

- The placement pass could not create the virtual Node (`nodes is
  forbidden: User "system:kube-scheduler"`): the scheduler component
  identity only has the stock kube-scheduler role and v1 never granted
  node creation. Fixed in `packages/apiserver-authz/components.go`: a
  ClusterRole `system:k8flare:scheduler-virtual-node` (create `nodes`,
  update `nodes/status`) bound to `system:kube-scheduler`, covered by
  `TestComponentIdentitiesGetOnlyTheirUpstreamRoles`.
- `basic` is not accepted by `ctx.container.start({instance})` (the
  Workers types list `lite | standard-1..4` or a custom shape; the local
  runtime answers `Invalid container instance type.`). `packages/containers`
  now offers only `standard-1` below 1 vCPU (500m, 4 GiB, 8000M); with
  the 384 MiB allowance a Pod fits it up to 3712 MiB of requests.
- DaemonSet Pods landed on the virtual Node because node-proxy tolerates
  everything. Its node affinity now excludes `type=virtual-kubelet`;
  `TestPackagedDaemonSetsStayOffVirtualNodes` requires that of every
  packaged DaemonSet. User DaemonSets that tolerate everything are not
  covered.
- A runtime container that exits is now handled like other start
  failures: the sandbox state is reset and the restart waits 5 s doubling
  to 5 min (the backoff resets only when a start succeeds, so a runtime
  that comes up and dies at once is retried at the 5 s minimum).
- `writeFile` sends content as base64 in 64 KiB chunks (`printf | base64
  -d`, appending after the first), so no `exec` argument approaches the
  128 KiB limit (`test/cri.test.ts`).

Known limits left in step 3: `reconcile()` now returns `phase` before the
alarm has run, and nothing in the wake path reads it.
