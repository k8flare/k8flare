# Custom Agent Design Document

## Overview

Replace the stock k3s agent with a custom Go binary that bootstraps from the
control plane using `/k3s/v1/` paths (instead of the k3s-native `/v1-k3s/`),
runs kubelet and containerd as external processes, and omits flannel,
kube-proxy, and all other k3s-specific controllers.

The goal is a single static binary under 20 MB that can register a Linux VM as
a Kubernetes node against the Cloudflare Workers control plane.

---

## 1. Path Migration: `/v1-k3s/` to `/k3s/v1/`

### 1.1 Why change the path prefix?

`/v1-k3s/` is an internal k3s convention that couples the server to the k3s
agent implementation. Switching to `/k3s/v1/` gives us:

- A conventional REST-style versioned prefix (`/k3s/v1/`).
- Freedom to introduce `/k3s/v2/` later without breaking existing agents.
- Cleaner URL routing on Cloudflare Workers (the `/v1-k3s/` prefix collides
  visually with `/api/v1/`).

### 1.2 Endpoint mapping

All endpoints currently registered in `pkg/apiserver/supervisor.go` need a
path change. The `/cacerts` endpoint is unauthenticated and has no prefix, so
it stays as-is.

| Current path                       | New path                              | Method | Auth           |
|------------------------------------|---------------------------------------|--------|----------------|
| `/cacerts`                         | `/cacerts`                            | GET    | None           |
| `/v1-k3s/config`                   | `/k3s/v1/config`                      | GET    | Token          |
| `/v1-k3s/client-ca.crt`            | `/k3s/v1/client-ca.crt`               | GET    | Token          |
| `/v1-k3s/server-ca.crt`            | `/k3s/v1/server-ca.crt`               | GET    | Token          |
| `/v1-k3s/serving-kubelet.crt`      | `/k3s/v1/serving-kubelet.crt`         | POST   | Token + Node   |
| `/v1-k3s/client-kubelet.crt`       | `/k3s/v1/client-kubelet.crt`          | POST   | Token + Node   |
| `/v1-k3s/client-kube-proxy.crt`    | `/k3s/v1/client-kube-proxy.crt`       | POST   | Token          |
| `/v1-k3s/client-k3s-controller.crt`| `/k3s/v1/client-k3s-controller.crt`   | POST   | Token          |
| `/v1-k3s/apiservers`              | `/k3s/v1/apiservers`                  | GET    | Token          |
| `/v1-k3s/readyz`                   | `/k3s/v1/readyz`                      | GET    | Token          |
| `/v1-k3s/tls-cert`                 | `/k3s/v1/tls-cert`                    | GET    | Token          |

### 1.3 Server-side changes (`pkg/apiserver/supervisor.go`)

Replace every `"/v1-k3s/"` prefix with `"/k3s/v1/"` in the
`RegisterSupervisorHandlers` function. This is a mechanical find-and-replace
on 10 route registrations. The handler bodies are unchanged.

Optionally, register both old and new paths during a transition period so
existing k3s agents keep working:

```go
for _, prefix := range []string{"/v1-k3s/", "/k3s/v1/"} {
    mux.HandleFunc("GET "+prefix+"config", supervisorAuth(tokenFn, configHandler))
    // ...
}
```

### 1.4 Agent-side changes

The custom agent will only ever call `/k3s/v1/` paths. The k3s stock agent
hard-codes `/v1-k3s/` via the `version.Program` variable
(`"/v1-" + version.Program + "/"` where `version.Program = "k3s"`).
Our custom agent does not import the k3s `version` package and constructs
paths directly.

### 1.5 TLS proxy changes (`cmd/tlsproxy/main.go`)

Update the two `fetchWithAuth` calls from `/v1-k3s/client-ca.crt` and
`/v1-k3s/tls-cert` to use `/k3s/v1/client-ca.crt` and `/k3s/v1/tls-cert`.

---

## 2. Minimal Agent Architecture

### 2.1 High-level design

```
┌──────────────────────────────────────────────┐
│              custom-agent binary             │
│                                              │
│  ┌─────────────────┐  ┌──────────────────┐   │
│  │   Bootstrap      │  │  Process Manager │   │
│  │   Client         │  │                  │   │
│  │                  │  │  ┌────────────┐  │   │
│  │  GET /cacerts    │  │  │ containerd │  │   │
│  │  GET /config     │  │  └────────────┘  │   │
│  │  GET /*.crt      │  │  ┌────────────┐  │   │
│  │  POST /*.crt     │  │  │  kubelet   │  │   │
│  │  kubeconfig gen  │  │  └────────────┘  │   │
│  └─────────────────┘  └──────────────────┘   │
│                                              │
│  ┌─────────────────┐  ┌──────────────────┐   │
│  │  Cert Renewal    │  │  Health Monitor  │   │
│  │  (periodic)      │  │  (watchdog)      │   │
│  └─────────────────┘  └──────────────────┘   │
└──────────────────────────────────────────────┘
         │                       │
    HTTPS to CF Worker      unix socket
    (supervisor API)        /run/containerd/containerd.sock
```

### 2.2 What the agent does

1. **Bootstrap** -- download CA certs, cluster config, sign kubelet certs,
   generate kubeconfig files.
2. **Start containerd** -- launch the containerd process (external binary).
3. **Start kubelet** -- launch kubelet with the generated kubeconfig pointing
   at the TLS proxy (or directly at the Cloudflare Worker).
4. **Monitor** -- watch for process exits and restart; periodically renew certs
   before they expire.

### 2.3 What the agent does NOT do

- **Flannel / CNI plugin installation** -- uses a static bridge CNI config.
- **kube-proxy** -- the control plane sets `DisableKubeProxy: true`.
- **k3s-controller** -- no ServiceLB, no Helm controller, no Traefik.
- **Load balancer proxy** -- no internal LB for apiserver; the agent talks
  directly to one endpoint.
- **Tunnel / websocket** -- no k3s tunnel; kubelet connects outbound via HTTPS.
- **Embedded containerd** -- containerd is a separate binary on the host.

### 2.4 Node authentication headers

The custom agent uses the same node authentication headers as the stock k3s
agent, but without the `version.Program` prefix indirection:

| Header              | Value                         |
|---------------------|-------------------------------|
| `K3s-Node-Name`     | hostname of the node          |
| `K3s-Node-Password` | random 32-hex-char password   |
| `K3s-Node-IP`       | comma-separated node IPs      |

These headers are already expected by `validateNodeAuth` in
`pkg/apiserver/supervisor.go`.

---

## 3. Implementation Plan

### Phase 1: Bootstrap client

Create `cmd/agent/bootstrap.go`:

```
func Bootstrap(ctx context.Context, cfg *AgentConfig) (*NodeCerts, error)
```

Steps:
1. `GET /cacerts` -- download server CA cert (unauthenticated, TLS with
   InsecureSkipVerify, then validate hash from K10 token).
2. Parse the K10 token to extract username, password, and CA hash.
3. `GET /k3s/v1/config` -- download cluster configuration JSON (with Basic Auth).
4. `GET /k3s/v1/server-ca.crt` -- save to `<data-dir>/agent/server-ca.crt`.
5. `GET /k3s/v1/client-ca.crt` -- save to `<data-dir>/agent/client-ca.crt`.
6. Generate ECDSA P-256 key for serving-kubelet, create CSR.
7. `POST /k3s/v1/serving-kubelet.crt` -- send CSR, save signed cert.
8. Generate ECDSA P-256 key for client-kubelet, create CSR.
9. `POST /k3s/v1/client-kubelet.crt` -- send CSR, save signed cert.
10. Generate kubeconfig files:
    - `kubelet.kubeconfig` -- uses `client-kubelet.{crt,key}`, points at
      apiserver URL, trusts `server-ca.crt`.

Files on disk after bootstrap:
```
<data-dir>/agent/
  server-ca.crt
  client-ca.crt
  serving-kubelet.crt
  serving-kubelet.key
  client-kubelet.crt
  client-kubelet.key
  kubelet.kubeconfig
  node-password.txt
```

Key decisions:
- CSR is sent as raw DER bytes in the POST body (matching the existing server
  implementation in `handleCertSign`).
- Node password is generated once and persisted in `node-password.txt`.
- The bootstrap function is idempotent: if certs already exist and are valid,
  skip re-download.

### Phase 2: Kubelet wrapper

Create `cmd/agent/kubelet.go`:

```
func StartKubelet(ctx context.Context, cfg *AgentConfig, certs *NodeCerts) error
```

The agent writes a kubelet config drop-in file and launches kubelet as a
subprocess:

```yaml
# <data-dir>/agent/etc/kubelet.conf.d/00-defaults.conf
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
clusterDomain: cluster.local
authentication:
  x509:
    clientCAFile: <data-dir>/agent/client-ca.crt
  webhook:
    enabled: true
  anonymous:
    enabled: false
authorization:
  mode: Webhook
tlsCertFile: <data-dir>/agent/serving-kubelet.crt
tlsPrivateKeyFile: <data-dir>/agent/serving-kubelet.key
containerRuntimeEndpoint: unix:///run/containerd/containerd.sock
failSwapOn: false
cgroupDriver: systemd
```

Kubelet CLI args:
```
kubelet \
  --kubeconfig=<data-dir>/agent/kubelet.kubeconfig \
  --config-dir=<data-dir>/agent/etc/kubelet.conf.d \
  --hostname-override=<node-name> \
  --node-ip=<node-ip> \
  --read-only-port=0
```

The kubelet is launched as an `exec.Cmd` subprocess. The agent watches for
exit and restarts it with exponential backoff.

### Phase 3: Containerd integration

Create `cmd/agent/containerd.go`:

```
func StartContainerd(ctx context.Context, cfg *AgentConfig) error
```

Options (in order of preference):

**Option A: Use host containerd (recommended)**

If containerd is already running on the host (e.g., installed by the distro
package manager), the agent simply uses its socket at
`/run/containerd/containerd.sock`. No containerd management needed.

**Option B: Launch containerd**

If no system containerd exists, the agent writes a minimal containerd config
and starts the process:

```toml
# <data-dir>/agent/etc/containerd/config.toml
version = 2
[plugins."io.containerd.grpc.v1.cri"]
  [plugins."io.containerd.grpc.v1.cri".containerd]
    default_runtime_name = "runc"
    [plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runc]
      runtime_type = "io.containerd.runc.v2"
```

The agent waits for the containerd socket to become available before starting
kubelet.

### Phase 4: CNI setup (bridge network)

Create `cmd/agent/cni.go`:

```
func SetupCNI(cfg *AgentConfig) error
```

Write a minimal bridge CNI configuration:

```json
// /etc/cni/net.d/10-bridge.conflist
{
  "cniVersion": "1.0.0",
  "name": "bridge",
  "plugins": [
    {
      "type": "bridge",
      "bridge": "cni0",
      "isGateway": true,
      "ipMasq": true,
      "ipam": {
        "type": "host-local",
        "ranges": [[{"subnet": "10.42.0.0/24"}]],
        "routes": [{"dst": "0.0.0.0/0"}]
      }
    },
    {
      "type": "portmap",
      "capabilities": {"portMappings": true}
    },
    {
      "type": "loopback"
    }
  ]
}
```

The subnet should be derived from the `ClusterCIDR` in the config response.
Since our control plane does not currently return `ClusterCIDR`, we default
to `10.42.0.0/24` (single-node) and make it configurable via CLI flag.

CNI plugin binaries (`bridge`, `host-local`, `portmap`, `loopback`) are
expected to be pre-installed at `/opt/cni/bin/` or provided alongside the
agent.

---

## 4. Size and Dependency Analysis

### 4.1 Required Go packages

The custom agent is a pure orchestration layer. It does NOT import kubelet or
containerd as Go libraries. Instead, it calls them as external binaries.

| Package                       | Purpose                                   |
|-------------------------------|-------------------------------------------|
| `crypto/ecdsa`                | Generate keys for CSR                     |
| `crypto/x509`                 | Parse certs, create CSRs                  |
| `crypto/tls`                  | TLS client for supervisor API             |
| `encoding/pem`                | PEM encode/decode                         |
| `encoding/json`               | Parse config response                     |
| `net/http`                    | HTTP client for bootstrap                 |
| `os/exec`                     | Launch kubelet/containerd subprocesses    |
| `text/template` or `sigs.k8s.io/yaml` | Generate kubeconfig YAML         |

No `k8s.io/kubernetes` imports. No `k8s.io/client-go` dependency in the agent
binary itself.

### 4.2 Binary size estimate

| Approach                         | Estimated size | Notes                  |
|----------------------------------|---------------|------------------------|
| Custom agent (bootstrap + exec)  | 5--8 MB       | Pure Go stdlib + YAML  |
| kubelet (standalone, stripped)    | 70--90 MB     | k8s.io/kubernetes      |
| containerd (standalone, stripped) | 25--35 MB     | containerd.io          |
| **Total on disk**                | **100--133 MB** | Three separate binaries |

The custom agent binary itself is small. The overall disk footprint is
dominated by kubelet and containerd, which are unavoidable. However, these
are standard binaries available from distro packages or upstream releases.

### 4.3 Can kubelet be compiled to a standalone binary?

Yes. Kubelet can be built standalone from the `k8s.io/kubernetes` repository:

```bash
cd kubernetes
make WHAT=cmd/kubelet
```

The resulting binary is ~90 MB unstripped, ~70 MB stripped. It cannot be
meaningfully reduced further because it links against the full Kubernetes
API machinery.

### 4.4 Alternative: embed kubelet as a Go library

It is technically possible to import `k8s.io/kubernetes/cmd/kubelet/app` and
call `kubelet.Run()` from Go code. This is what k3s does. However:

- It requires importing the entire `k8s.io/kubernetes` module (~2M lines).
- The kubelet binary alone dominates the size; embedding it saves no space.
- Build times increase dramatically (30+ minutes).
- Version coupling: upgrading Kubernetes requires rebuilding the agent.

**Recommendation:** Keep kubelet as a separate binary. The agent is the
orchestration layer only.

---

## 5. Comparison with k3s agent

| Feature                | k3s agent           | Custom agent                |
|------------------------|---------------------|-----------------------------|
| **Binary size**        | ~60 MB (all-in-one) | ~6 MB agent + external bins |
| **Supervisor path**    | `/v1-k3s/`          | `/k3s/v1/`                  |
| **Flannel**            | Yes (built-in)      | No (bridge CNI)             |
| **kube-proxy**         | Optional (built-in) | No                          |
| **containerd**         | Embedded            | External binary             |
| **kubelet**            | Embedded            | External binary             |
| **Tunnel (websocket)** | Yes                 | No                          |
| **Helm controller**    | Yes                 | No                          |
| **ServiceLB**          | Yes                 | No                          |
| **Cloud controller**   | Optional            | No                          |
| **Cert rotation**      | Via k3s-controller  | Built-in renewal loop       |
| **Node password**      | Same protocol       | Same protocol               |
| **Config source**      | k3s server          | CF Workers supervisor API   |
| **Upgradeable**        | k3s binary swap     | kubelet package upgrade     |
| **Go module deps**     | k8s.io/kubernetes   | stdlib + encoding/yaml      |
| **Build time**         | 30+ min             | <10 sec                     |

---

## 6. Agent CLI Interface

```
custom-agent \
  --server=https://k3s.example.workers.dev \
  --token=K10<hash>::node:<password> \
  --data-dir=/var/lib/k3s \
  --node-name=worker-1 \
  --node-ip=192.168.64.5 \
  --kubelet-bin=/usr/bin/kubelet \
  --containerd-sock=/run/containerd/containerd.sock \
  --cni-bin-dir=/opt/cni/bin \
  --cluster-cidr=10.42.0.0/24
```

Required flags:
- `--server` -- supervisor API URL (Cloudflare Worker or TLS proxy)
- `--token` -- K10 join token

Optional flags with defaults:
- `--data-dir` -- `/var/lib/k3s`
- `--node-name` -- `$(hostname)`
- `--node-ip` -- auto-detected
- `--kubelet-bin` -- `kubelet` (found in PATH)
- `--containerd-sock` -- `/run/containerd/containerd.sock`
- `--cni-bin-dir` -- `/opt/cni/bin`
- `--cluster-cidr` -- `10.42.0.0/24`

---

## 7. Bootstrap Sequence Diagram

```
Agent                        TLS Proxy / CF Worker
  │                                │
  │  GET /cacerts                  │
  │ ─────────────────────────────> │
  │  <── server CA cert (PEM)      │
  │                                │
  │  validate CA hash from K10     │
  │                                │
  │  GET /k3s/v1/config            │
  │  Auth: Basic node:<password>   │
  │ ─────────────────────────────> │
  │  <── cluster config JSON       │
  │                                │
  │  GET /k3s/v1/server-ca.crt     │
  │ ─────────────────────────────> │
  │  <── server CA cert            │
  │                                │
  │  GET /k3s/v1/client-ca.crt     │
  │ ─────────────────────────────> │
  │  <── client CA cert            │
  │                                │
  │  [generate ECDSA key + CSR]    │
  │                                │
  │  POST /k3s/v1/serving-kubelet.crt │
  │  Body: CSR (DER)              │
  │  K3s-Node-Name: worker-1      │
  │  K3s-Node-Password: <pwd>     │
  │  K3s-Node-IP: 192.168.64.5    │
  │ ─────────────────────────────> │
  │  <── signed serving cert (PEM) │
  │                                │
  │  [generate ECDSA key + CSR]    │
  │                                │
  │  POST /k3s/v1/client-kubelet.crt │
  │  Body: CSR (DER)              │
  │  K3s-Node-Name: worker-1      │
  │  K3s-Node-Password: <pwd>     │
  │ ─────────────────────────────> │
  │  <── signed client cert (PEM)  │
  │                                │
  │  [write kubeconfig]            │
  │  [write CNI config]            │
  │  [start containerd]            │
  │  [wait for CRI socket]         │
  │  [start kubelet]               │
  │                                │
```

---

## 8. Cert Renewal

Certificates issued by the CA Manager have a 1-year validity period
(`certValidityDuration` in `pkg/apiserver/certmanager.go`). The agent should
check cert expiry on startup and periodically (e.g., every 12 hours), and
re-run the CSR signing flow when the cert is within 30 days of expiry.

Steps:
1. Read `serving-kubelet.crt` and `client-kubelet.crt`.
2. Parse `NotAfter` from the x509 certificate.
3. If `time.Until(cert.NotAfter) < 30 * 24 * time.Hour`, generate a new key
   and CSR, POST to the supervisor, and replace the cert files.
4. Signal kubelet to reload TLS config (kubelet watches cert files by default
   when using `--tls-cert-file` and `--tls-private-key-file`).

---

## 9. File Layout

```
cmd/agent/
  main.go          -- CLI entry point (flag parsing, signal handling)
  bootstrap.go     -- Bootstrap client (phases 1)
  kubelet.go       -- Kubelet subprocess management (phase 2)
  containerd.go    -- Containerd detection/launch (phase 3)
  cni.go           -- CNI config writer (phase 4)
  certrenew.go     -- Periodic cert renewal
  config.go        -- AgentConfig struct and defaults
```

The agent is built with:
```bash
CGO_ENABLED=0 go build -o bin/custom-agent ./cmd/agent/
```

---

## 10. Open Questions

1. **Should the agent manage containerd, or require it pre-installed?**
   Recommendation: require it pre-installed for v1. Managing containerd
   lifecycle adds complexity for little gain on typical Linux VMs.

2. **Should we keep backward compatibility with `/v1-k3s/` paths?**
   If we still want to support the stock k3s agent during transition, the
   server should register both path prefixes. This can be removed once all
   nodes run the custom agent.

3. **Cluster CIDR distribution.**
   The current `clusterConfig` struct does not include `ClusterCIDR` or
   `ServiceCIDR`. These need to be added to the config endpoint so that
   the agent can configure CNI correctly. Until then, the agent uses a
   hardcoded default.

4. **DNS.**
   Kubelet needs `--cluster-dns` to resolve service names. The current
   config response does not include `ClusterDNS`. For single-node setups
   without CoreDNS, this can be omitted, but multi-node clusters will
   need it.
