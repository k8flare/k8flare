import goWorker from "./build/worker.mjs";

/**
 * Map a Kubernetes API URL pathname to a kine storage prefix.
 *
 *   /api/v1/namespaces                        → /registry/namespaces/
 *   /api/v1/namespaces/{ns}/pods              → /registry/pods/{ns}/
 *   /api/v1/pods                              → /registry/pods/
 *   /apis/coordination.k8s.io/v1/namespaces/{ns}/leases → /registry/leases/{ns}/
 */
function urlToStoragePrefix(pathname) {
  let path;
  if (pathname.startsWith("/api/v1/")) {
    path = pathname.slice(8); // strip "/api/v1/"
  } else if (pathname.startsWith("/apis/")) {
    const parts = pathname.split("/");
    // /apis/{group}/{version}/...  →  parts[4..]
    path = parts.slice(4).join("/");
  } else {
    return null;
  }

  // Remove trailing slash
  path = path.replace(/\/$/, "");

  const parts = path.split("/");

  // namespaces/{ns}/{resource} → /registry/{resource}/{ns}/
  if (parts[0] === "namespaces" && parts.length >= 3) {
    return "/registry/" + parts[2] + "/" + parts[1] + "/";
  }

  // {resource} → /registry/{resource}/
  if (parts.length === 1 && parts[0] !== "") {
    return "/registry/" + parts[0] + "/";
  }

  return null;
}

/**
 * Convert a kine event (from DO WebSocket) to a Kubernetes WatchEvent.
 */
function kineEventToWatchEvent(kineEvent) {
  let type;
  if (kineEvent.create) {
    type = "ADDED";
  } else if (kineEvent.delete) {
    type = "DELETED";
  } else {
    type = "MODIFIED";
  }

  let object = {};
  if (kineEvent.kv && kineEvent.kv.value) {
    try {
      object = JSON.parse(atob(kineEvent.kv.value));
    } catch (_) {
      // If value is not valid JSON, wrap it as-is
      object = { rawValue: kineEvent.kv.value };
    }
  }

  // Ensure metadata exists and set resourceVersion
  if (!object.metadata) {
    object.metadata = {};
  }
  object.metadata.resourceVersion = String(kineEvent.kv.modRevision);

  return { type, object };
}

/**
 * Handle a watch request by opening a WebSocket to the KineStore DO and
 * streaming Kubernetes WatchEvent JSON lines back to the client.
 */
async function handleWatch(req, env, url, ctx) {
  const token = env.K3S_TOKEN || "k3s-on-cloudflare-token";
  // Authenticate (accept both Bearer token and Basic Auth)
  const authHeader = req.headers.get("Authorization") || "";
  let authenticated = false;
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7) === token) {
    authenticated = true;
  } else if (authHeader.startsWith("Basic ")) {
    try {
      const decoded = atob(authHeader.slice(6));
      const password = decoded.split(":").slice(1).join(":");
      if (password === token) authenticated = true;
    } catch (_) {}
  }
  if (!authenticated) {
    return new Response(JSON.stringify({ kind: "Status", apiVersion: "v1", status: "Failure", message: "Unauthorized", code: 401 }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Determine storage prefix from the URL path
  const prefix = urlToStoragePrefix(url.pathname);
  if (!prefix) {
    return new Response(JSON.stringify({ kind: "Status", apiVersion: "v1", status: "Failure", message: "unable to determine watch prefix", code: 400 }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const resourceVersion = url.searchParams.get("resourceVersion") || "0";

  // Parse fieldSelector into an array of {field, value} pairs
  const fieldSelectorParam = url.searchParams.get("fieldSelector") || "";
  const fieldSelectors = fieldSelectorParam
    ? fieldSelectorParam.split(",").map((s) => {
        const eqIdx = s.indexOf("=");
        if (eqIdx === -1) return null;
        return { field: s.slice(0, eqIdx), value: s.slice(eqIdx + 1) };
      }).filter(Boolean)
    : [];

  // Get KineStore DO stub
  const ns = env.KINE_STORE;
  const id = ns.idFromName("default");
  const stub = ns.get(id);

  // Open WebSocket to DO
  const wsUrl = new URL("/watch", "http://do.internal");
  wsUrl.searchParams.set("prefix", prefix);
  wsUrl.searchParams.set("revision", resourceVersion);
  const wsReq = new Request(wsUrl.toString(), {
    headers: { "Upgrade": "websocket" },
  });

  let wsResp;
  try {
    wsResp = await stub.fetch(wsReq);
  } catch (err) {
    return new Response(JSON.stringify({ kind: "Status", apiVersion: "v1", status: "Failure", message: "failed to connect to storage: " + err.message, code: 500 }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const ws = wsResp.webSocket;
  if (!ws) {
    return new Response(JSON.stringify({ kind: "Status", apiVersion: "v1", status: "Failure", message: "failed to establish watch connection", code: 500 }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  ws.accept();

  // Stream kine events as Kubernetes WatchEvent JSON lines
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  ws.addEventListener("message", (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.events) {
        for (const kineEvent of data.events) {
          const watchEvent = kineEventToWatchEvent(kineEvent);
          // Apply fieldSelector filter if specified
          if (fieldSelectors.length > 0) {
            const obj = watchEvent.object;
            const match = fieldSelectors.every(({ field, value }) => {
              const parts = field.split(".");
              let current = obj;
              for (const part of parts) {
                if (current == null) return false;
                current = current[part];
              }
              return current === value;
            });
            if (!match) continue;
          }
          writer.write(encoder.encode(JSON.stringify(watchEvent) + "\n"));
        }
      }
    } catch (_) {
      // Ignore malformed messages
    }
  });

  ws.addEventListener("close", () => {
    try { writer.close(); } catch (_) {}
  });

  ws.addEventListener("error", () => {
    try { writer.close(); } catch (_) {}
  });

  // Keep the Worker alive while the WebSocket is open. Without this, the
  // Worker exits after returning the Response, which terminates the DO
  // WebSocket and closes the stream immediately.
  if (ctx) {
    ctx.waitUntil(new Promise((resolve) => {
      ws.addEventListener("close", resolve);
      ws.addEventListener("error", resolve);
    }));
  }

  return new Response(readable, {
    headers: {
      "Content-Type": "application/json",
      "Transfer-Encoding": "chunked",
      "Cache-Control": "no-cache, no-transform",
    },
  });
}

/**
 * Detect if a request needs kubelet proxying.
 * Patterns: /api/v1/namespaces/{ns}/pods/{name}/log
 *           /api/v1/namespaces/{ns}/pods/{name}/exec
 */
function isKubeletProxyRequest(pathname) {
    return /\/api\/v1\/namespaces\/[^/]+\/pods\/[^/]+\/(log|exec|attach|portforward)/.test(pathname);
}

/**
 * Proxy a request to kubelet via VPC Service binding.
 */
async function handleKubeletProxy(req, env, url) {
    const token = env.K3S_TOKEN || "k3s-on-cloudflare-token";
    // Auth check
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader.includes(token)) {
        return new Response("Unauthorized", { status: 401 });
    }

    // Parse path: /api/v1/namespaces/{ns}/pods/{name}/{subresource}
    const match = url.pathname.match(/\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/(log|exec|attach|portforward)/);
    if (!match) {
        return new Response("Bad Request", { status: 400 });
    }
    const [, namespace, podName, subresource] = match;

    // Get pod to find node name — call Go WASM to get pod info
    const podResp = await goWorker.fetch(new Request(
        `http://internal/api/v1/namespaces/${namespace}/pods/${podName}`,
        { headers: { "Authorization": `Bearer ${token}` } }
    ), env);

    if (!podResp.ok) {
        return podResp;
    }

    const pod = await podResp.json();
    const nodeName = pod.spec?.nodeName;
    if (!nodeName) {
        return new Response(JSON.stringify({
            kind: "Status", apiVersion: "v1", status: "Failure",
            message: `pod ${podName} is not assigned to a node`,
            code: 400
        }), { status: 400, headers: { "Content-Type": "application/json" } });
    }

    // Get container name (first container or from query param)
    const container = url.searchParams.get("container") || pod.spec.containers?.[0]?.name || "";

    // Build kubelet URL
    let kubeletPath;
    switch (subresource) {
        case "log":
            kubeletPath = `/containerLogs/${namespace}/${podName}/${container}`;
            // Pass through query params like follow, tailLines, etc.
            const params = new URLSearchParams();
            for (const [k, v] of url.searchParams) {
                if (k !== "container") params.set(k, v);
            }
            if (params.toString()) kubeletPath += `?${params.toString()}`;
            break;
        case "exec":
        case "attach":
            return handleExecAttach(req, env, url, namespace, podName, container, subresource);
        case "portforward":
            // portforward requires a distinct multiplexing protocol not yet implemented.
            return new Response(JSON.stringify({
                kind: "Status", apiVersion: "v1", status: "Failure",
                message: `${subresource} is not yet supported`,
                code: 501
            }), { status: 501, headers: { "Content-Type": "application/json" } });
    }

    // Proxy via VPC Service binding if available
    if (env.KUBELET_VPC) {
        try {
            // Strip auth headers — kubelet uses its own auth, not the API token
            const proxyHeaders = new Headers();
            proxyHeaders.set("Accept", req.headers.get("Accept") || "*/*");
            const kubeletResp = await env.KUBELET_VPC.fetch(
                new Request(`http://${nodeName}:10255${kubeletPath}`, {
                    method: req.method,
                    headers: proxyHeaders,
                })
            );
            return kubeletResp;
        } catch (err) {
            return new Response(JSON.stringify({
                kind: "Status", apiVersion: "v1", status: "Failure",
                message: `failed to proxy to kubelet: ${err.message}`,
                code: 502
            }), { status: 502, headers: { "Content-Type": "application/json" } });
        }
    }

    // Fallback: VPC not configured
    return new Response(JSON.stringify({
        kind: "Status", apiVersion: "v1", status: "Failure",
        message: "kubelet proxy not available (KUBELET_VPC binding not configured)",
        code: 501
    }), { status: 501, headers: { "Content-Type": "application/json" } });
}

/**
 * Handle kubectl exec/attach via WebSocket upgrade.
 *
 * Protocol overview (Kubernetes v5 WebSocket subprotocol):
 *   - kubectl sends Upgrade: websocket with Sec-WebSocket-Protocol: v4.channel.k8s.io
 *   - Each WebSocket message is prefixed with a single-byte channel identifier:
 *     0 = stdin, 1 = stdout, 2 = stderr, 3 = error, 255 = resize
 *   - The server upgrades and bridges bidirectional streams to the kubelet.
 *
 * Cloudflare Workers limitations:
 *   - Workers can accept a client WebSocket upgrade via WebSocketPair.
 *   - VPC Service binding fetch() can request a WebSocket upgrade to kubelet.
 *   - If VPC Service binding does not support WebSocket upgrade, the proxy
 *     returns 501 with a descriptive message.
 */
async function handleExecAttach(req, env, url, namespace, podName, container, subresource) {
    // Verify that the client is requesting a WebSocket upgrade.
    const upgradeHeader = req.headers.get("Upgrade") || "";
    if (upgradeHeader.toLowerCase() !== "websocket") {
        return new Response(JSON.stringify({
            kind: "Status", apiVersion: "v1", status: "Failure",
            message: `${subresource} requires a WebSocket upgrade (Upgrade: websocket header missing)`,
            code: 400
        }), { status: 400, headers: { "Content-Type": "application/json" } });
    }

    if (!env.KUBELET_VPC) {
        return new Response(JSON.stringify({
            kind: "Status", apiVersion: "v1", status: "Failure",
            message: "kubelet proxy not available (KUBELET_VPC binding not configured)",
            code: 501
        }), { status: 501, headers: { "Content-Type": "application/json" } });
    }

    // Build kubelet URL for exec/attach.
    // Kubelet endpoint: /exec/{namespace}/{pod}/{container}?command=...&stdin=...&stdout=...&stderr=...&tty=...
    const kubeletParams = new URLSearchParams();
    for (const [k, v] of url.searchParams) {
        if (k !== "container") kubeletParams.append(k, v);
    }
    const kubeletPath = `/${subresource}/${namespace}/${podName}/${container}?${kubeletParams.toString()}`;

    // Extract subprotocol requested by kubectl (e.g. "v4.channel.k8s.io").
    const clientSubprotocol = req.headers.get("Sec-WebSocket-Protocol") || "";

    // Get the node name from the pod to target the correct kubelet.
    const token = env.K3S_TOKEN || "k3s-on-cloudflare-token";
    const podResp = await goWorker.fetch(new Request(
        `http://internal/api/v1/namespaces/${namespace}/pods/${podName}`,
        { headers: { "Authorization": `Bearer ${token}` } }
    ), env);

    if (!podResp.ok) {
        return podResp;
    }

    const pod = await podResp.json();
    const nodeName = pod.spec?.nodeName;
    if (!nodeName) {
        return new Response(JSON.stringify({
            kind: "Status", apiVersion: "v1", status: "Failure",
            message: `pod ${podName} is not assigned to a node`,
            code: 400
        }), { status: 400, headers: { "Content-Type": "application/json" } });
    }

    // Attempt WebSocket upgrade to kubelet via VPC Service binding.
    let kubeletResp;
    try {
        const kubeletWsHeaders = new Headers();
        kubeletWsHeaders.set("Upgrade", "websocket");
        if (clientSubprotocol) {
            kubeletWsHeaders.set("Sec-WebSocket-Protocol", clientSubprotocol);
        }

        kubeletResp = await env.KUBELET_VPC.fetch(
            new Request(`http://${nodeName}:10255${kubeletPath}`, {
                headers: kubeletWsHeaders,
            })
        );
    } catch (err) {
        return new Response(JSON.stringify({
            kind: "Status", apiVersion: "v1", status: "Failure",
            message: `failed to connect to kubelet for ${subresource}: ${err.message}`,
            code: 502
        }), { status: 502, headers: { "Content-Type": "application/json" } });
    }

    const kubeletWs = kubeletResp.webSocket;
    if (!kubeletWs) {
        // VPC Service binding did not return a WebSocket — not supported.
        return new Response(JSON.stringify({
            kind: "Status", apiVersion: "v1", status: "Failure",
            message: `${subresource} WebSocket proxy failed: kubelet did not upgrade to WebSocket (VPC Service binding may not support WebSocket passthrough)`,
            code: 501
        }), { status: 501, headers: { "Content-Type": "application/json" } });
    }

    kubeletWs.accept();

    // Create a WebSocketPair for the client (kubectl) side.
    const [clientWs, serverWs] = Object.values(new WebSocketPair());

    // Bridge: forward messages from kubectl -> kubelet
    serverWs.accept();
    serverWs.addEventListener("message", (event) => {
        try {
            kubeletWs.send(event.data);
        } catch (_) {
            // kubelet side closed
        }
    });
    serverWs.addEventListener("close", (event) => {
        try { kubeletWs.close(event.code, event.reason); } catch (_) {}
    });
    serverWs.addEventListener("error", () => {
        try { kubeletWs.close(1011, "client error"); } catch (_) {}
    });

    // Bridge: forward messages from kubelet -> kubectl
    kubeletWs.addEventListener("message", (event) => {
        try {
            serverWs.send(event.data);
        } catch (_) {
            // client side closed
        }
    });
    kubeletWs.addEventListener("close", (event) => {
        try { serverWs.close(event.code, event.reason); } catch (_) {}
    });
    kubeletWs.addEventListener("error", () => {
        try { serverWs.close(1011, "kubelet error"); } catch (_) {}
    });

    // Return the WebSocket upgrade response to the client.
    const responseHeaders = { status: 101, webSocket: clientWs };
    return new Response(null, responseHeaders);
}

// ---------------------------------------------------------------------------
// DynamicWorker CRD + WorkerTrigger CRD — operator.k3s.kflare.k2wanko.dev/v1alpha1
// ---------------------------------------------------------------------------

const DW_GROUP = "operator.k3s.kflare.k2wanko.dev";
const DW_VERSION = "v1alpha1";
const DW_RESOURCE = "dynamicworkers";
const DW_KIND = "DynamicWorker";
const DW_LIST_KIND = "DynamicWorkerList";
const DW_API_VERSION = `${DW_GROUP}/${DW_VERSION}`;
const DW_PREFIX = `/registry/${DW_RESOURCE}.${DW_GROUP}/`;

const WT_RESOURCE = "workertriggers";
const WT_KIND = "WorkerTrigger";
const WT_LIST_KIND = "WorkerTriggerList";
const WT_PREFIX = `/registry/${WT_RESOURCE}.${DW_GROUP}/`;

// ---------------------------------------------------------------------------
// Auth / error / stub helpers
// ---------------------------------------------------------------------------

function dwAuth(req, env) {
  const token = env.K3S_TOKEN || "k3s-on-cloudflare-token";
  const auth = req.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ") && auth.slice(7) === token) return true;
  if (auth.startsWith("Basic ")) {
    try { const pw = atob(auth.slice(6)).split(":").slice(1).join(":"); if (pw === token) return true; } catch {}
  }
  return false;
}

function dwError(status, message) {
  return Response.json({ kind: "Status", apiVersion: "v1", status: "Failure", message, code: status }, { status });
}

/** Get the KineStore DO stub. */
function dwStub(env) {
  return env.KINE_STORE.get(env.KINE_STORE.idFromName("default"));
}

// ---------------------------------------------------------------------------
// Key helpers
// ---------------------------------------------------------------------------

function crKey(prefix, namespace, name) { return prefix + namespace + "/" + name; }
function crListPrefix(prefix, namespace) { return namespace ? prefix + namespace + "/" : prefix; }

// ---------------------------------------------------------------------------
// Generic CRUD helpers (used for both DynamicWorker and WorkerTrigger)
// ---------------------------------------------------------------------------

async function crGet(env, prefix, namespace, name) {
  const key = crKey(prefix, namespace, name);
  const resp = await dwStub(env).fetch(new Request("http://do.internal/key" + key));
  if (!resp.ok) return null;
  const body = await resp.json();
  if (!body.kv) return null;
  const v = body.kv.value;
  const raw = typeof v === "string" ? atob(v) : new TextDecoder().decode(new Uint8Array(v));
  return { obj: JSON.parse(raw), modRevision: body.kv.modRevision };
}

async function crList(env, prefix, namespace) {
  const lp = crListPrefix(prefix, namespace);
  const resp = await dwStub(env).fetch(new Request("http://do.internal/list" + lp));
  if (!resp.ok) return [];
  const body = await resp.json();
  return (body.kvs || []).map(kv => {
    const v = kv.value;
    const raw = typeof v === "string" ? atob(v) : new TextDecoder().decode(new Uint8Array(v));
    return JSON.parse(raw);
  });
}

async function crPut(env, prefix, obj, prevRevision) {
  const key = crKey(prefix, obj.metadata.namespace, obj.metadata.name);
  const encoded = new TextEncoder().encode(JSON.stringify(obj));
  let binary = "";
  for (let i = 0; i < encoded.length; i++) binary += String.fromCharCode(encoded[i]);
  const value = btoa(binary);
  const reqBody = { value };
  if (prevRevision !== undefined) reqBody.revision = prevRevision;
  return dwStub(env).fetch(new Request("http://do.internal/key" + key, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reqBody),
  }));
}

async function crDelete(env, prefix, namespace, name) {
  const key = crKey(prefix, namespace, name);
  return dwStub(env).fetch(new Request("http://do.internal/key" + key, { method: "DELETE" }));
}

// ---------------------------------------------------------------------------
// Condition helpers (Kubernetes-style status conditions)
// ---------------------------------------------------------------------------

function makeCondition(type, status, reason, message) {
  return { type, status, reason, message: message || "", lastTransitionTime: new Date().toISOString() };
}

function setCondition(statusObj, condition) {
  if (!statusObj.conditions) statusObj.conditions = [];
  const idx = statusObj.conditions.findIndex(c => c.type === condition.type);
  if (idx >= 0) {
    const existing = statusObj.conditions[idx];
    if (existing.status !== condition.status) {
      statusObj.conditions[idx] = condition;
    } else {
      existing.reason = condition.reason;
      existing.message = condition.message;
    }
  } else {
    statusObj.conditions.push(condition);
  }
}

// ---------------------------------------------------------------------------
// DynamicWorker validation / defaults
// ---------------------------------------------------------------------------

/** Validate DynamicWorker spec. */
function dwValidate(spec) {
  if (!spec) return "spec is required";
  if (!spec.modules || typeof spec.modules !== "object" || Object.keys(spec.modules).length === 0)
    return "spec.modules is required and must contain at least one module";
  const main = spec.mainModule || "index.js";
  if (!(main in spec.modules)) return `spec.mainModule "${main}" not found in spec.modules`;
  return null;
}

/** Build default values for a DynamicWorker. */
function dwApplyDefaults(obj) {
  if (!obj.apiVersion) obj.apiVersion = DW_API_VERSION;
  if (!obj.kind) obj.kind = DW_KIND;
  if (!obj.metadata) obj.metadata = {};
  if (!obj.metadata.namespace) obj.metadata.namespace = "default";
  if (!obj.metadata.uid) obj.metadata.uid = crypto.randomUUID();
  if (!obj.metadata.creationTimestamp) obj.metadata.creationTimestamp = new Date().toISOString();
  if (obj.metadata.generation === undefined) obj.metadata.generation = 1;
  if (!obj.spec) obj.spec = {};
  if (!obj.spec.mainModule) obj.spec.mainModule = "index.js";
  if (!obj.spec.compatibilityDate) obj.spec.compatibilityDate = "2026-03-24";
  if (obj.spec.networkAccess === undefined) obj.spec.networkAccess = "none";
  if (!obj.status) obj.status = {};
}

// ---------------------------------------------------------------------------
// WorkerTrigger validation / defaults
// ---------------------------------------------------------------------------

function wtValidate(spec) {
  if (!spec) return "spec is required";
  if (!spec.workerRef?.name) return "spec.workerRef.name is required";
  if (!spec.type) return "spec.type is required (http or cron)";
  if (spec.type !== "http" && spec.type !== "cron") return "spec.type must be http or cron";
  if (spec.type === "http" && !spec.http?.path) return "spec.http.path is required";
  if (spec.type === "cron" && !spec.cron?.schedule) return "spec.cron.schedule is required";
  return null;
}

function wtApplyDefaults(obj) {
  if (!obj.apiVersion) obj.apiVersion = DW_API_VERSION;
  if (!obj.kind) obj.kind = WT_KIND;
  if (!obj.metadata) obj.metadata = {};
  if (!obj.metadata.namespace) obj.metadata.namespace = "default";
  if (!obj.metadata.uid) obj.metadata.uid = crypto.randomUUID();
  if (!obj.metadata.creationTimestamp) obj.metadata.creationTimestamp = new Date().toISOString();
  if (obj.metadata.generation === undefined) obj.metadata.generation = 1;
  if (!obj.status) obj.status = {};
}

// ---------------------------------------------------------------------------
// Path parser for namespaced custom-group resources
// ---------------------------------------------------------------------------

function parseCustomGroupPath(path) {
  const p = path.replace(/\/$/, "");
  if (!p) return null;
  const parts = p.split("/");
  // namespaces/{ns}/{resource}[/{name}[/{sub}]]
  if (parts[0] === "namespaces" && parts.length >= 3) {
    return { namespace: parts[1], resource: parts[2], name: parts[3] || "", subresource: parts[4] || "" };
  }
  // {resource} — all-namespace list
  if (parts.length === 1) {
    return { namespace: "", resource: parts[0], name: "", subresource: "" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Custom API group router
// ---------------------------------------------------------------------------

async function handleCustomGroupAPI(req, env, ctx, path) {
  if (!dwAuth(req, env)) return dwError(401, "Unauthorized");

  const parsed = parseCustomGroupPath(path);
  if (!parsed) return dwError(404, `invalid path "${path}"`);

  const { namespace, resource, name, subresource } = parsed;

  if (resource === DW_RESOURCE) {
    return handleDynamicWorkerCRUD(req, env, ctx, namespace, name, subresource);
  }
  if (resource === WT_RESOURCE) {
    return handleWorkerTriggerCRUD(req, env, ctx, namespace, name, subresource);
  }
  return dwError(404, `unknown resource "${resource}"`);
}

// ---------------------------------------------------------------------------
// DynamicWorker CRUD handler
// ---------------------------------------------------------------------------

async function handleDynamicWorkerCRUD(req, env, ctx, namespace, name, subresource) {
  // POST .../dynamicworkers/{name}/run — execute
  if (subresource === "run" && name && req.method === "POST") {
    return handleDynamicWorkerRun(req, env, ctx, namespace, name);
  }

  // PUT .../dynamicworkers/{name}/status — update status only
  if (subresource === "status" && name) {
    if (req.method === "PUT") return handleDynamicWorkerStatusUpdate(req, env, namespace, name);
    if (req.method === "GET") {
      const result = await crGet(env, DW_PREFIX, namespace, name);
      if (!result) return dwError(404, `${DW_RESOURCE} "${name}" not found`);
      return Response.json(result.obj);
    }
    return dwError(405, `method ${req.method} not allowed on status`);
  }

  if (subresource) return dwError(404, `unknown subresource "${subresource}"`);

  switch (req.method) {
    case "GET": {
      if (name) {
        const result = await crGet(env, DW_PREFIX, namespace, name);
        if (!result) return dwError(404, `${DW_RESOURCE} "${name}" not found`);
        return Response.json(result.obj);
      }
      // List — namespace="" means all-namespace list
      const items = await crList(env, DW_PREFIX, namespace);
      return Response.json({
        apiVersion: DW_API_VERSION,
        kind: DW_LIST_KIND,
        metadata: {},
        items,
      });
    }

    case "POST": {
      if (name) return dwError(405, "POST with name not allowed; use PUT to update");
      let obj;
      try { obj = await req.json(); } catch { return dwError(400, "invalid JSON"); }
      if (!obj.metadata?.name) return dwError(400, "metadata.name is required");
      if (namespace) obj.metadata.namespace = namespace;
      dwApplyDefaults(obj);
      const err = dwValidate(obj.spec);
      if (err) return dwError(400, err);
      const resp = await crPut(env, DW_PREFIX, obj);
      if (!resp.ok) {
        const r = await resp.json().catch(() => ({}));
        if (resp.status === 409) return dwError(409, `${DW_RESOURCE} "${obj.metadata.name}" already exists`);
        return dwError(500, r.error || "storage error");
      }
      const r = await resp.json();
      obj.metadata.resourceVersion = String(r.revision);
      return Response.json(obj, { status: 201 });
    }

    case "PUT": {
      if (!name) return dwError(400, "name is required for update");
      let obj;
      try { obj = await req.json(); } catch { return dwError(400, "invalid JSON"); }
      const existing = await crGet(env, DW_PREFIX, namespace, name);
      if (!existing) return dwError(404, `${DW_RESOURCE} "${name}" not found`);
      obj.metadata = { ...existing.obj.metadata, ...obj.metadata, name, namespace: namespace || existing.obj.metadata.namespace };
      // Bump generation if spec changed
      if (JSON.stringify(obj.spec) !== JSON.stringify(existing.obj.spec)) {
        obj.metadata.generation = (existing.obj.metadata.generation || 0) + 1;
      }
      // Preserve status from existing (spec-only update via PUT)
      obj.status = existing.obj.status;
      dwApplyDefaults(obj);
      const err = dwValidate(obj.spec);
      if (err) return dwError(400, err);
      const resp = await crPut(env, DW_PREFIX, obj, existing.modRevision);
      if (!resp.ok) return dwError(409, "conflict: resource was modified");
      const r = await resp.json();
      obj.metadata.resourceVersion = String(r.revision);
      return Response.json(obj);
    }

    case "DELETE": {
      if (!name) return dwError(400, "name is required for delete");
      const existing = await crGet(env, DW_PREFIX, namespace, name);
      if (!existing) return dwError(404, `${DW_RESOURCE} "${name}" not found`);
      await crDelete(env, DW_PREFIX, namespace, name);
      return Response.json({ kind: "Status", apiVersion: "v1", status: "Success", message: `${DW_RESOURCE} "${name}" deleted` });
    }

    default:
      return dwError(405, `method ${req.method} not allowed`);
  }
}

// ---------------------------------------------------------------------------
// DynamicWorker /status subresource handler
// ---------------------------------------------------------------------------

async function handleDynamicWorkerStatusUpdate(req, env, namespace, name) {
  let incoming;
  try { incoming = await req.json(); } catch { return dwError(400, "invalid JSON"); }

  const existing = await crGet(env, DW_PREFIX, namespace, name);
  if (!existing) return dwError(404, `${DW_RESOURCE} "${name}" not found`);

  // Status subresource: only update status, preserve spec
  const updated = { ...existing.obj };
  updated.status = incoming.status || {};
  // Record observedGeneration if caller did not set it
  if (updated.status.observedGeneration === undefined) {
    updated.status.observedGeneration = updated.metadata.generation || 1;
  }

  const resp = await crPut(env, DW_PREFIX, updated, existing.modRevision);
  if (!resp.ok) return dwError(409, "conflict: resource was modified");
  const r = await resp.json();
  updated.metadata.resourceVersion = String(r.revision);
  return Response.json(updated);
}

// ---------------------------------------------------------------------------
// WorkerTrigger CRUD handler
// ---------------------------------------------------------------------------

async function handleWorkerTriggerCRUD(req, env, ctx, namespace, name, subresource) {
  // PUT .../workertriggers/{name}/status
  if (subresource === "status" && name) {
    if (req.method === "PUT") return handleWorkerTriggerStatusUpdate(req, env, namespace, name);
    if (req.method === "GET") {
      const result = await crGet(env, WT_PREFIX, namespace, name);
      if (!result) return dwError(404, `${WT_RESOURCE} "${name}" not found`);
      return Response.json(result.obj);
    }
    return dwError(405, `method ${req.method} not allowed on status`);
  }

  if (subresource) return dwError(404, `unknown subresource "${subresource}"`);

  switch (req.method) {
    case "GET": {
      if (name) {
        const result = await crGet(env, WT_PREFIX, namespace, name);
        if (!result) return dwError(404, `${WT_RESOURCE} "${name}" not found`);
        return Response.json(result.obj);
      }
      const items = await crList(env, WT_PREFIX, namespace);
      return Response.json({
        apiVersion: DW_API_VERSION,
        kind: WT_LIST_KIND,
        metadata: {},
        items,
      });
    }

    case "POST": {
      if (name) return dwError(405, "POST with name not allowed; use PUT to update");
      let obj;
      try { obj = await req.json(); } catch { return dwError(400, "invalid JSON"); }
      if (!obj.metadata?.name) return dwError(400, "metadata.name is required");
      if (namespace) obj.metadata.namespace = namespace;
      wtApplyDefaults(obj);
      const err = wtValidate(obj.spec);
      if (err) return dwError(400, err);
      const resp = await crPut(env, WT_PREFIX, obj);
      if (!resp.ok) {
        const r = await resp.json().catch(() => ({}));
        if (resp.status === 409) return dwError(409, `${WT_RESOURCE} "${obj.metadata.name}" already exists`);
        return dwError(500, r.error || "storage error");
      }
      const r = await resp.json();
      obj.metadata.resourceVersion = String(r.revision);
      return Response.json(obj, { status: 201 });
    }

    case "PUT": {
      if (!name) return dwError(400, "name is required for update");
      let obj;
      try { obj = await req.json(); } catch { return dwError(400, "invalid JSON"); }
      const existing = await crGet(env, WT_PREFIX, namespace, name);
      if (!existing) return dwError(404, `${WT_RESOURCE} "${name}" not found`);
      obj.metadata = { ...existing.obj.metadata, ...obj.metadata, name, namespace: namespace || existing.obj.metadata.namespace };
      if (JSON.stringify(obj.spec) !== JSON.stringify(existing.obj.spec)) {
        obj.metadata.generation = (existing.obj.metadata.generation || 0) + 1;
      }
      obj.status = existing.obj.status;
      wtApplyDefaults(obj);
      const err = wtValidate(obj.spec);
      if (err) return dwError(400, err);
      const resp = await crPut(env, WT_PREFIX, obj, existing.modRevision);
      if (!resp.ok) return dwError(409, "conflict: resource was modified");
      const r = await resp.json();
      obj.metadata.resourceVersion = String(r.revision);
      return Response.json(obj);
    }

    case "DELETE": {
      if (!name) return dwError(400, "name is required for delete");
      const existing = await crGet(env, WT_PREFIX, namespace, name);
      if (!existing) return dwError(404, `${WT_RESOURCE} "${name}" not found`);
      await crDelete(env, WT_PREFIX, namespace, name);
      return Response.json({ kind: "Status", apiVersion: "v1", status: "Success", message: `${WT_RESOURCE} "${name}" deleted` });
    }

    default:
      return dwError(405, `method ${req.method} not allowed`);
  }
}

// ---------------------------------------------------------------------------
// WorkerTrigger /status subresource handler
// ---------------------------------------------------------------------------

async function handleWorkerTriggerStatusUpdate(req, env, namespace, name) {
  let incoming;
  try { incoming = await req.json(); } catch { return dwError(400, "invalid JSON"); }

  const existing = await crGet(env, WT_PREFIX, namespace, name);
  if (!existing) return dwError(404, `${WT_RESOURCE} "${name}" not found`);

  const updated = { ...existing.obj };
  updated.status = incoming.status || {};
  if (updated.status.observedGeneration === undefined) {
    updated.status.observedGeneration = updated.metadata.generation || 1;
  }

  const resp = await crPut(env, WT_PREFIX, updated, existing.modRevision);
  if (!resp.ok) return dwError(409, "conflict: resource was modified");
  const r = await resp.json();
  updated.metadata.resourceVersion = String(r.revision);
  return Response.json(updated);
}

// ---------------------------------------------------------------------------
// envFrom resolver — resolve Secret/ConfigMap references for /run
// ---------------------------------------------------------------------------

async function resolveEnvFrom(env, namespace, envFromList) {
  if (!envFromList || envFromList.length === 0) return {};
  const resolved = {};
  for (const ref of envFromList) {
    let resourceKey;
    if (ref.secretRef) {
      resourceKey = `/registry/secrets/${namespace}/${ref.secretRef.name}`;
    } else if (ref.configMapRef) {
      resourceKey = `/registry/configmaps/${namespace}/${ref.configMapRef.name}`;
    } else continue;

    const resp = await dwStub(env).fetch(new Request("http://do.internal/key" + resourceKey));
    if (!resp.ok) {
      if (ref.optional) continue;
      throw new Error(`envFrom: "${resourceKey}" not found`);
    }
    const body = await resp.json();
    if (!body.kv?.value) { if (ref.optional) continue; throw new Error(`envFrom: "${resourceKey}" empty`); }
    const raw = typeof body.kv.value === "string" ? atob(body.kv.value) : new TextDecoder().decode(new Uint8Array(body.kv.value));
    const resource = JSON.parse(raw);
    const prefix = (ref.secretRef?.prefix || ref.configMapRef?.prefix || "");
    for (const [k, v] of Object.entries(resource.data || {})) {
      resolved[prefix + k] = ref.secretRef ? atob(v) : v;
    }
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// DynamicWorker /run handler
// ---------------------------------------------------------------------------

/**
 * Execute a DynamicWorker's code via the LOADER binding.
 *
 * Reads the DynamicWorker resource from kine, constructs WorkerCode from its
 * spec, and runs it in a sandboxed V8 isolate. The request body is passed as
 * input to the worker's fetch handler.
 */
async function handleDynamicWorkerRun(req, env, ctx, namespace, name) {
  const result = await crGet(env, DW_PREFIX, namespace, name);
  if (!result) return dwError(404, `${DW_RESOURCE} "${name}" not found`);

  const obj = result.obj;
  const spec = obj.spec;

  // Build modules map — handle typed module variants
  const modules = {};
  for (const [modName, modContent] of Object.entries(spec.modules || {})) {
    if (typeof modContent === "string") {
      modules[modName] = modContent;
    } else if (typeof modContent === "object" && modContent !== null) {
      // Typed module: { js, cjs, py, text, json }
      // data (ArrayBuffer) is not supported via JSON API
      modules[modName] = modContent;
    }
  }

  // Determine globalOutbound
  let globalOutbound;
  switch (spec.networkAccess) {
    case "none":   globalOutbound = null;      break;
    case "inherit": globalOutbound = undefined; break;
    default:       globalOutbound = null;      break;
  }

  const workerCode = {
    compatibilityDate: spec.compatibilityDate || "2026-03-24",
    mainModule: spec.mainModule || "index.js",
    modules,
    globalOutbound,
  };

  if (spec.compatibilityFlags?.length) {
    workerCode.compatibilityFlags = spec.compatibilityFlags;
  }

  // Resolve envFrom (secrets/configmaps) and merge with spec.env
  let workerEnv = {};
  if (spec.env && typeof spec.env === "object") {
    workerEnv = { ...spec.env };
  }
  try {
    const fromEnv = await resolveEnvFrom(env, obj.metadata.namespace, spec.envFrom);
    workerEnv = { ...fromEnv, ...workerEnv }; // spec.env takes precedence
  } catch (err) {
    return dwError(400, err.message);
  }
  if (Object.keys(workerEnv).length > 0) {
    workerCode.env = workerEnv;
  }

  try {
    // Use get() with resource UID + generation as cache key for stable IDs
    const cacheId = `${namespace}/${name}:${obj.metadata.uid}:${obj.metadata.resourceVersion || "0"}`;
    const worker = env.LOADER.get(cacheId, () => workerCode);

    // Forward the incoming request body as input
    const input = req.headers.get("Content-Type")?.includes("json")
      ? await req.text()
      : "{}";

    const entrypointName = spec.entrypoint || undefined;
    const entrypoint = worker.getEntrypoint(entrypointName);

    const proxyReq = new Request("http://internal/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: input,
    });

    const response = await entrypoint.fetch(proxyReq);

    // Best-effort status update using conditions pattern
    const statusObj = obj.status || {};
    statusObj.observedGeneration = obj.metadata.generation || 1;
    statusObj.lastRunTime = new Date().toISOString();
    setCondition(statusObj, makeCondition("LastRun", "True", "Succeeded", ""));
    obj.status = statusObj;
    crPut(env, DW_PREFIX, obj, result.modRevision).catch(() => {});

    // Return the Dynamic Worker's response directly
    return new Response(response.body, {
      status: response.status,
      headers: response.headers,
    });
  } catch (err) {
    const statusObj = obj.status || {};
    statusObj.observedGeneration = obj.metadata.generation || 1;
    statusObj.lastRunTime = new Date().toISOString();
    setCondition(statusObj, makeCondition("LastRun", "False", "Failed", err.message || String(err)));
    obj.status = statusObj;
    crPut(env, DW_PREFIX, obj, result.modRevision).catch(() => {});
    return Response.json({ ok: false, error: err.message || String(err) }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// HTTP trigger dispatch — POST /trigger/{path}
// ---------------------------------------------------------------------------

async function handleHTTPTrigger(req, env, ctx, url) {
  const triggerPath = url.pathname.slice("/trigger".length);
  const triggers = await crList(env, WT_PREFIX, "");
  const match = triggers.find(t =>
    t.spec?.type === "http" && t.spec.http?.path === triggerPath &&
    (!t.spec.http.methods?.length || t.spec.http.methods.includes(req.method))
  );
  if (!match) return dwError(404, `no trigger matches "${triggerPath}"`);
  return handleDynamicWorkerRun(req, env, ctx, match.metadata.namespace, match.spec.workerRef.name);
}

// ---------------------------------------------------------------------------
// API discovery responses
// ---------------------------------------------------------------------------

function dwDiscoveryResources() {
  return Response.json({
    kind: "APIResourceList",
    apiVersion: "v1",
    groupVersion: DW_API_VERSION,
    resources: [
      {
        name: DW_RESOURCE,
        singularName: "dynamicworker",
        namespaced: true,
        kind: DW_KIND,
        verbs: ["create", "delete", "get", "list", "update"],
      },
      {
        name: `${DW_RESOURCE}/run`,
        singularName: "",
        namespaced: true,
        kind: DW_KIND,
        verbs: ["create"],
      },
      {
        name: `${DW_RESOURCE}/status`,
        singularName: "",
        namespaced: true,
        kind: DW_KIND,
        verbs: ["get", "update"],
      },
      {
        name: WT_RESOURCE,
        singularName: "workertrigger",
        namespaced: true,
        kind: WT_KIND,
        verbs: ["create", "delete", "get", "list", "update"],
      },
      {
        name: `${WT_RESOURCE}/status`,
        singularName: "",
        namespaced: true,
        kind: WT_KIND,
        verbs: ["get", "update"],
      },
    ],
  });
}

function dwDiscoveryGroup() {
  return Response.json({
    kind: "APIGroup",
    apiVersion: "v1",
    name: DW_GROUP,
    versions: [{ groupVersion: DW_API_VERSION, version: DW_VERSION }],
    preferredVersion: { groupVersion: DW_API_VERSION, version: DW_VERSION },
  });
}

/**
 * Inject the DynamicWorker API group into the /apis discovery response.
 */
async function injectCustomAPIGroup(goResp) {
  try {
    const body = await goResp.json();
    if (body.kind === "APIGroupList" && Array.isArray(body.groups)) {
      body.groups.push({
        name: DW_GROUP,
        versions: [{ groupVersion: DW_API_VERSION, version: DW_VERSION }],
        preferredVersion: { groupVersion: DW_API_VERSION, version: DW_VERSION },
      });
    }
    return Response.json(body, { status: goResp.status, headers: goResp.headers });
  } catch {
    return goResp;
  }
}

/**
 * Stub handler for /v1-k3s/connect (remotedialer tunnel).
 *
 * The k3s agent expects this WebSocket endpoint to exist. In a standard k3s
 * deployment, the server uses this tunnel to route traffic back to the kubelet.
 * Since we use Workers VPC for kubelet communication, this stub simply accepts
 * the WebSocket upgrade and keeps the connection alive so the agent's bootstrap
 * process can complete.
 */
async function handleRemotedialConnect(req, env) {
  // No auth check here — the k3s remotedialer authenticates via mTLS client
  // certificate, which Cloudflare strips during TLS termination. Since this is
  // a stub endpoint (we use Workers VPC, not remotedialer, for kubelet
  // communication), skipping auth is safe. The agent already authenticated
  // with the cluster token during bootstrap (/v1-k3s/config, cert signing).

  // Must be a WebSocket upgrade request
  const upgradeHeader = (req.headers.get("Upgrade") || "").toLowerCase();
  if (upgradeHeader !== "websocket") {
    return new Response("WebSocket upgrade required", { status: 426 });
  }

  const [clientWs, serverWs] = Object.values(new WebSocketPair());
  serverWs.accept();

  const nodeName = req.headers.get("X-Cattle-NodeId") || "unknown";
  console.log(`[remotedialer] Agent connected: ${nodeName}`);

  // Keep-alive: respond to any message from the agent (remotedialer heartbeats)
  serverWs.addEventListener("message", (_event) => {
    // remotedialer sends periodic heartbeat frames; acknowledge silently
  });

  serverWs.addEventListener("close", (event) => {
    console.log(`[remotedialer] Agent disconnected: ${nodeName} (code=${event.code})`);
  });

  serverWs.addEventListener("error", () => {
    console.log(`[remotedialer] Agent error: ${nodeName}`);
  });

  return new Response(null, { status: 101, webSocket: clientWs });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    // Kubelet proxy requests (pods/log, pods/exec, etc.)
    if (isKubeletProxyRequest(url.pathname)) {
      return handleKubeletProxy(req, env, url);
    }

    // Handle watch requests in JS (Go WASM cannot do streaming)
    if (url.searchParams.get("watch") === "true") {
      return handleWatch(req, env, url, ctx);
    }

    // remotedialer tunnel endpoint — k3s agent connects here via WebSocket.
    // We use Workers VPC for kubelet communication, so this is a stub that
    // keeps the connection alive so the agent completes its bootstrap.
    if (url.pathname === "/v1-k3s/connect") {
      return handleRemotedialConnect(req, env);
    }

    // Custom API group: DynamicWorker + WorkerTrigger
    const dwGroupPrefix = `/apis/${DW_GROUP}/${DW_VERSION}/`;
    if (url.pathname.startsWith(dwGroupPrefix)) {
      return handleCustomGroupAPI(req, env, ctx, url.pathname.slice(dwGroupPrefix.length));
    }

    // API discovery for the custom group
    if (url.pathname === `/apis/${DW_GROUP}/${DW_VERSION}` || url.pathname === `/apis/${DW_GROUP}/${DW_VERSION}/`) {
      return dwDiscoveryResources();
    }
    if (url.pathname === `/apis/${DW_GROUP}` || url.pathname === `/apis/${DW_GROUP}/`) {
      return dwDiscoveryGroup();
    }

    // HTTP trigger dispatch
    if (url.pathname.startsWith("/trigger/")) {
      return handleHTTPTrigger(req, env, ctx, url);
    }

    // Debug: log auth header for supervisor requests
    if (url.pathname.startsWith("/v1-k3s/")) {
      console.log(`[DEBUG] ${req.method} ${url.pathname} Auth: ${req.headers.get("Authorization") || "NONE"}`);
    }

    // All other requests go to Go WASM handler.
    // For /apis, inject our custom group into the response.
    const goResp = await goWorker.fetch(req, env, ctx);
    if (url.pathname === "/apis" || url.pathname === "/apis/") {
      return injectCustomAPIGroup(goResp);
    }
    return goResp;
  },
};

// --- KineStore Durable Object (existing) ---

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kine (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created INTEGER,
    deleted INTEGER,
    create_revision INTEGER,
    prev_revision INTEGER,
    lease INTEGER,
    value BLOB,
    old_value BLOB
  )`,
  `CREATE INDEX IF NOT EXISTS kine_name_index ON kine (name)`,
  `CREATE INDEX IF NOT EXISTS kine_name_id_index ON kine (name,id)`,
  `CREATE INDEX IF NOT EXISTS kine_id_deleted_index ON kine (id,deleted)`,
  `CREATE INDEX IF NOT EXISTS kine_prev_revision_index ON kine (prev_revision)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS kine_name_prev_revision_uindex ON kine (name, prev_revision)`,
];

// GET_SQL is used for exact-key lookups (getCurrent). Using = instead of LIKE
// avoids the "LIKE or GLOB pattern too complex" error that D1 raises when keys
// contain many special characters (e.g. k8s event names with dots and hashes).
const GET_SQL = (includeDeleted) => `
  SELECT
    (SELECT MAX(rkv.id) FROM kine AS rkv) AS current_rev,
    (SELECT MAX(crkv.prev_revision) FROM kine AS crkv WHERE crkv.name = 'compact_rev_key') AS compact_rev,
    kv.id AS theid, kv.name AS thename, kv.created, kv.deleted,
    kv.create_revision, kv.prev_revision, kv.lease, kv.value, kv.old_value
  FROM kine AS kv
  WHERE kv.name = ?1 AND (kv.deleted = 0 OR ${includeDeleted ? 1 : 0})
  ORDER BY kv.id DESC
  LIMIT 1`;

// LIST_SQL uses range queries (>= and <) instead of LIKE to avoid D1's
// "LIKE or GLOB pattern too complex" error. ?1 = prefix, ?2 = prefixEnd
// (prefix with last char incremented). ?3 = includeDeleted (0 or 1).
const LIST_SQL = (extraCondition) => `
  SELECT *
  FROM (
    SELECT
      (SELECT MAX(rkv.id) FROM kine AS rkv) AS current_rev,
      (SELECT MAX(crkv.prev_revision) FROM kine AS crkv WHERE crkv.name = 'compact_rev_key') AS compact_rev,
      kv.id AS theid, kv.name AS thename, kv.created, kv.deleted,
      kv.create_revision, kv.prev_revision, kv.lease, kv.value, kv.old_value
    FROM kine AS kv
    JOIN (
      SELECT MAX(mkv.id) AS id
      FROM kine AS mkv
      WHERE mkv.name >= ?1 AND mkv.name < ?2 ${extraCondition}
      GROUP BY mkv.name
    ) AS maxkv ON maxkv.id = kv.id
    WHERE kv.deleted = 0 OR ?3
  ) AS lkv
  ORDER BY lkv.thename ASC`;

const INSERT_SQL = `INSERT INTO kine(name, created, deleted, create_revision, prev_revision, lease, value, old_value)
  VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`;

// AFTER_SQL retrieves all events after a given revision. No LIKE needed —
// prefix filtering is done in JS (broadcastEvent, handleWebSocket) to avoid
// D1's "LIKE or GLOB pattern too complex" error.
const AFTER_SQL = `
  SELECT
    (SELECT MAX(rkv.id) FROM kine AS rkv) AS current_rev,
    (SELECT MAX(crkv.prev_revision) FROM kine AS crkv WHERE crkv.name = 'compact_rev_key') AS compact_rev,
    kv.id AS theid, kv.name AS thename, kv.created, kv.deleted,
    kv.create_revision, kv.prev_revision, kv.lease, kv.value, kv.old_value
  FROM kine AS kv
  WHERE kv.id > ?1
  ORDER BY kv.id ASC`;

/**
 * Escape special characters for use in SQL LIKE patterns with ESCAPE '\'.
 * Characters %, _, and \ are prefixed with a backslash so they match literally.
 */
function escapeLike(str) {
  return str.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

/**
 * Compute the exclusive upper bound for a prefix range query.
 * For "/registry/pods/", returns "/registry/pods0" (0x30 = '/' + 1).
 * This allows replacing LIKE 'prefix%' with name >= prefix AND name < prefixEnd.
 */
function prefixEnd(prefix) {
  if (prefix.length === 0) return "\xff";
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

function rowToEvent(row) {
  const event = {
    kv: {
      key: row.thename,
      modRevision: row.theid,
      createRevision: row.create_revision,
      value: row.value ? arrayBufferToBase64(row.value) : null,
      lease: row.lease,
    },
    create: row.created === 1,
    delete: row.deleted === 1,
  };
  if (event.create) {
    event.kv.createRevision = event.kv.modRevision;
  } else {
    event.prevKV = {
      modRevision: row.prev_revision,
      value: row.old_value ? arrayBufferToBase64(row.old_value) : null,
    };
  }
  return event;
}

function arrayBufferToBase64(buffer) {
  if (buffer === null || buffer === undefined) return null;
  if (typeof buffer === "string") return btoa(buffer);
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64) {
  if (!base64) return null;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export class KineStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.initialized = false;
  }

  initialize() {
    if (this.initialized) return;
    for (const stmt of SCHEMA) { this.sql.exec(stmt); }
    this.initialized = true;
    // Start scheduler alarm
    this.ctx.storage.setAlarm(Date.now() + 5000);
  }

  currentRevision() {
    const row = this.sql.exec("SELECT MAX(id) AS rev FROM kine").one();
    return row.rev || 0;
  }

  getCurrent(key, includeDeleted) {
    const q = GET_SQL(includeDeleted);
    const rows = this.sql.exec(q, key).toArray();
    if (rows.length === 0) return { rev: this.currentRevision(), event: null };
    return { rev: rows[0].current_rev, event: rowToEvent(rows[0]) };
  }

  insert(key, create, del, createRevision, prevRevision, lease, value, oldValue) {
    this.sql.exec(INSERT_SQL, key, create ? 1 : 0, del ? 1 : 0, createRevision, prevRevision, lease, value, oldValue);
    return this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
  }

  async fetch(request) {
    this.initialize();
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.headers.get("Upgrade") === "websocket" || path === "/watch") return this.handleWebSocket(request);
    try {
      if (path === "/revision" && request.method === "GET") return jsonResponse({ revision: this.currentRevision() });
      if (path.startsWith("/key/")) {
        const key = "/" + path.slice(5);
        switch (request.method) {
          case "GET": return this.handleGet(key);
          case "PUT": return this.handlePut(key, await request.json());
          case "DELETE": return this.handleDelete(key, parseInt(url.searchParams.get("revision") || "0"));
        }
      }
      if (path.startsWith("/list/") && request.method === "GET") {
        let prefix = "/" + path.slice(6);
        if (!prefix.endsWith("/")) prefix += "/";
        return this.handleList(prefix, parseInt(url.searchParams.get("limit") || "0"), parseInt(url.searchParams.get("revision") || "0"));
      }
      return new Response("Not found", { status: 404 });
    } catch (e) {
      if (e.message && e.message.includes("UNIQUE constraint failed")) return jsonResponse({ error: "key already exists" }, 409);
      return jsonResponse({ error: e.message || String(e) }, 500);
    }
  }

  handleGet(key) {
    const { rev, event } = this.getCurrent(key, false);
    if (!event || event.delete) return jsonResponse({ revision: rev, kv: null });
    return jsonResponse({ revision: rev, kv: event.kv });
  }

  handlePut(key, body) {
    const value = body.value ? base64ToArrayBuffer(body.value) : null;
    const lease = body.lease || 0;
    const revision = body.revision || 0;
    if (revision === 0) {
      const { rev, event } = this.getCurrent(key, true);
      let prevRevision = rev;
      if (event && !event.delete) return jsonResponse({ error: "key already exists" }, 409);
      if (event) prevRevision = event.kv.modRevision;
      const id = this.insert(key, true, false, 0, prevRevision, lease, value, null);
      this.broadcastEvent(key, id);
      return jsonResponse({ revision: id }, 201);
    } else {
      const { rev, event } = this.getCurrent(key, false);
      if (!event || event.delete) return jsonResponse({ revision: rev, kv: null, updated: false });
      if (event.kv.modRevision !== revision) return jsonResponse({ revision: rev, kv: event.kv, updated: false }, 409);
      const oldValue = body.value ? base64ToArrayBuffer(event.kv.value) : null;
      const id = this.insert(key, false, false, event.kv.createRevision, event.kv.modRevision, lease, value, oldValue);
      const kv = { key, createRevision: event.kv.createRevision, modRevision: id, value: body.value, lease };
      this.broadcastEvent(key, id);
      return jsonResponse({ revision: id, kv, updated: true });
    }
  }

  handleDelete(key, revision) {
    const { rev, event } = this.getCurrent(key, true);
    if (!event) return jsonResponse({ revision: rev, kv: null, deleted: true });
    if (event.delete) return jsonResponse({ revision: rev, kv: event.kv, deleted: true });
    if (revision !== 0 && event.kv.modRevision !== revision) return jsonResponse({ revision: rev, kv: event.kv, deleted: false });
    const oldValue = event.kv.value ? base64ToArrayBuffer(event.kv.value) : null;
    const id = this.insert(key, false, true, event.kv.createRevision, event.kv.modRevision, 0, oldValue, oldValue);
    this.broadcastEvent(key, id);
    return jsonResponse({ revision: id, kv: event.kv, deleted: true });
  }

  handleList(prefix, limit, revision) {
    let rows;
    const end = prefixEnd(prefix);
    if (revision === 0) {
      const q = LIST_SQL("AND mkv.name > ?4") + (limit > 0 ? ` LIMIT ${limit}` : "");
      rows = this.sql.exec(q, prefix, end, 0, "").toArray();
    } else {
      const q = LIST_SQL("AND mkv.id <= ?4") + (limit > 0 ? ` LIMIT ${limit}` : "");
      rows = this.sql.exec(q, prefix, end, 0, revision).toArray();
    }
    const rev = rows.length > 0 ? rows[0].current_rev : this.currentRevision();
    const kvs = rows.map((r) => rowToEvent(r).kv);
    return jsonResponse({ revision: rev, count: kvs.length, kvs });
  }

  handleWebSocket(request) {
    const url = new URL(request.url);
    const prefix = url.searchParams.get("prefix") || "/";
    const revision = parseInt(url.searchParams.get("revision") || "0");
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [prefix]);
    server.serializeAttachment({ prefix, revision });
    if (revision > 0) {
      const rows = this.sql.exec(AFTER_SQL, revision).toArray();
      // Filter by prefix in JS instead of SQL LIKE
      for (const row of rows) {
        const name = row.thename;
        const match = prefix.endsWith("/") ? name.startsWith(prefix) : name === prefix;
        if (match) server.send(JSON.stringify({ events: [rowToEvent(row)] }));
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcastEvent(key, revision) {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const rows = this.sql.exec(AFTER_SQL, revision - 1).toArray();
    if (rows.length === 0) return;
    const events = rows.map(rowToEvent);
    const msg = JSON.stringify({ events });
    for (const ws of sockets) {
      const tags = this.ctx.getTags(ws);
      const prefix = tags[0] || "/";
      const matches = prefix.endsWith("/") ? key.startsWith(prefix) : key === prefix;
      if (matches) { try { ws.send(msg); } catch (_) {} }
    }
  }

  async alarm() {
    this.initialize();
    this.allocatePodCIDRs();
    this.scheduleUnboundPods();
    // Re-schedule next alarm
    this.ctx.storage.setAlarm(Date.now() + 5000);
  }

  /**
   * Allocate PodCIDRs to nodes that don't have one.
   * Each node gets a /24 subnet from 10.42.0.0/16.
   * The subnet index is persisted in a counter key so allocations are stable.
   */
  allocatePodCIDRs() {
    const nodePrefix = "/registry/nodes/";
    const nodeQuery = LIST_SQL("AND mkv.name > ?4");
    const nodeRows = this.sql.exec(nodeQuery, nodePrefix, prefixEnd(nodePrefix), 0, "").toArray();

    for (const row of nodeRows) {
      if (row.deleted === 1) continue;
      try {
        const value = row.value;
        if (!value) continue;
        const raw = typeof value === "string"
          ? atob(value)
          : new TextDecoder().decode(new Uint8Array(value));
        const node = JSON.parse(raw);

        // Skip if already has PodCIDR
        if (node.spec && node.spec.podCIDR && node.spec.podCIDR !== "") continue;

        // Allocate a /24 from 10.42.0.0/16
        const subnetIndex = this.nextPodCIDRIndex();
        if (subnetIndex > 255) {
          console.error("PodCIDR allocation exhausted (max 256 nodes)");
          continue;
        }

        if (!node.spec) node.spec = {};
        node.spec.podCIDR = `10.42.${subnetIndex}.0/24`;
        node.spec.podCIDRs = [`10.42.${subnetIndex}.0/24`];

        const updatedJson = JSON.stringify(node);
        const encodedValue = new TextEncoder().encode(updatedJson).buffer;
        const key = row.thename;

        this.sql.exec(INSERT_SQL, key, 0, 0, row.create_revision, row.theid, 0, encodedValue, value);
        const newId = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
        this.broadcastEvent(key, newId);
        console.log(`Allocated PodCIDR 10.42.${subnetIndex}.0/24 to ${node.metadata?.name}`);
      } catch (e) {
        console.error("PodCIDR allocation error:", e);
      }
    }
  }

  nextPodCIDRIndex() {
    const counterKey = "/registry/_internal/podcidr-counter";
    const q = GET_SQL(false);
    const rows = this.sql.exec(q, counterKey).toArray();
    let index = 0;
    if (rows.length > 0 && !rows[0].deleted) {
      const raw = rows[0].value;
      const val = typeof raw === "string" ? atob(raw) : new TextDecoder().decode(new Uint8Array(raw));
      index = parseInt(val) || 0;
    }
    const next = index + 1;
    const nextVal = new TextEncoder().encode(String(next)).buffer;
    if (rows.length > 0 && !rows[0].deleted) {
      this.sql.exec(INSERT_SQL, counterKey, 0, 0, rows[0].create_revision, rows[0].theid, 0, nextVal, rows[0].value);
    } else {
      this.sql.exec(INSERT_SQL, counterKey, 1, 0, 0, 0, 0, nextVal, null);
    }
    return index;
  }

  scheduleUnboundPods() {
    // Get all current pod entries (latest revision per key)
    const podPrefix = "/registry/pods/";
    const podQuery = LIST_SQL("AND mkv.name > ?4");
    const podRows = this.sql.exec(podQuery, podPrefix, prefixEnd(podPrefix), 0, "").toArray();

    // Get all current node entries
    const nodePrefix = "/registry/nodes/";
    const nodeRows = this.sql.exec(podQuery, nodePrefix, prefixEnd(nodePrefix), 0, "").toArray();

    if (nodeRows.length === 0) return; // No nodes available

    // Decode nodes
    const nodes = [];
    for (const row of nodeRows) {
      if (row.deleted === 1) continue;
      try {
        const value = row.value;
        if (!value) continue;
        const obj = JSON.parse(
          typeof value === "string"
            ? atob(value)
            : new TextDecoder().decode(new Uint8Array(value))
        );
        if (obj.metadata && obj.metadata.name) {
          nodes.push(obj.metadata.name);
        }
      } catch (_) {}
    }

    if (nodes.length === 0) return;

    let nodeIndex = 0;

    for (const row of podRows) {
      if (row.deleted === 1) continue;
      try {
        const value = row.value;
        if (!value) continue;
        const raw =
          typeof value === "string"
            ? atob(value)
            : new TextDecoder().decode(new Uint8Array(value));
        const pod = JSON.parse(raw);

        // Skip if already scheduled
        if (pod.spec && pod.spec.nodeName && pod.spec.nodeName !== "") continue;

        // Assign to a node (round-robin)
        if (!pod.spec) pod.spec = {};
        pod.spec.nodeName = nodes[nodeIndex % nodes.length];
        nodeIndex++;

        // Re-encode and update
        const updatedJson = JSON.stringify(pod);
        const encodedValue = new TextEncoder().encode(updatedJson).buffer;

        // Update the pod in storage using kine insert pattern
        const key = row.thename;
        const prevRevision = row.theid;

        this.sql.exec(
          INSERT_SQL,
          key,
          0,
          0,
          row.create_revision,
          prevRevision,
          0,
          encodedValue,
          value
        );

        // Broadcast the change
        const newId = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
        this.broadcastEvent(key, newId);
      } catch (e) {
        // Skip pods that can't be parsed
        console.error("Scheduler error:", e);
      }
    }
  }

  async webSocketMessage(ws, message) { if (message === "ping") ws.send("pong"); }
  async webSocketClose(ws, code, reason, wasClean) { ws.close(code, reason); }
  async webSocketError(ws, error) { ws.close(1011, "WebSocket error"); }
}
