import type * as k8s from "@kubernetes/client-node";
import { z } from "zod";
import type { OpenConnection } from "../run-connections.js";
import { sourceTool } from "./connector.js";
import type { ConnectionTestResult, Connector, SourceToolSpec } from "./connector.js";

/**
 * Kubernetes (PLAN §10d). The kubeconfig lives in the Keychain and only ever in this process's memory. Agents read
 * pods, events, a describe-style summary, logs, rollout history, usage, HPAs and nodes: `Secret` objects and
 * ConfigMap contents are never read, and env values and exec-probe commands are dropped (they're where passwords
 * live). The one writing tool, `k8s_fix`, is a fix action: approved per call, never in production.
 */

const CALL_TIMEOUT_MS = 20_000;
const MAX_ITEMS = 100;
const MAX_LOG_LINES = 500;
const LOG_SEARCH_WINDOW = 5000;

interface Kube {
  readonly context: string;
  /** The source's default namespace. */
  readonly namespace: string;
  readonly core: k8s.CoreV1Api;
  readonly apps: k8s.AppsV1Api;
  readonly autoscaling: k8s.AutoscalingV2Api;
  readonly networking: k8s.NetworkingV1Api;
  readonly authorization: k8s.AuthorizationV1Api;
  readonly version: k8s.VersionApi;
  readonly metrics: k8s.Metrics;
  /** Request options for fix actions' patches (Content-Type per patch kind). */
  readonly patch: { readonly merge: PatchOptions; readonly json: PatchOptions };
}

type PatchOptions = ReturnType<typeof k8s.setHeaderOptions>;

/** Every API call gets a deadline: an unreachable cluster must not hang a run. */
const timed = <T>(call: Promise<T>): Promise<T> =>
  Promise.race([
    call,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error("The Kubernetes API didn't answer within 20 s."));
      }, CALL_TIMEOUT_MS).unref();
    }),
  ]);

const iso = (value: Date | string | undefined): string | null =>
  value === undefined ? null : value instanceof Date ? value.toISOString() : value;

const DNS_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const name = z.string().min(1).max(253).regex(DNS_NAME, "A Kubernetes object name");
const namespace = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "A namespace name")
  .optional()
  .describe("Namespace (default: the source's)");
const ns = (kube: Kube, args: Record<string, unknown>): string =>
  typeof args["namespace"] === "string" ? args["namespace"] : kube.namespace;

// ---------------------------------------------------------------- readers (only safe fields)

const containerProblems = (pod: k8s.V1Pod): string[] =>
  [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])].flatMap((c) => [
    ...(c.state?.waiting?.reason ? [`${c.name}: ${c.state.waiting.reason}`] : []),
    ...(c.lastState?.terminated?.reason
      ? [`${c.name} last exit: ${c.lastState.terminated.reason} (${String(c.lastState.terminated.exitCode)})`]
      : []),
  ]);

const podRow = (pod: k8s.V1Pod) => {
  const statuses = pod.status?.containerStatuses ?? [];
  return {
    name: pod.metadata?.name ?? "",
    phase: pod.status?.phase ?? null,
    ready: `${String(statuses.filter((c) => c.ready).length)}/${String(statuses.length)}`,
    restarts: statuses.reduce((sum, c) => sum + c.restartCount, 0),
    problems: containerProblems(pod),
    node: pod.spec?.nodeName ?? null,
    startedAt: iso(pod.status?.startTime),
  };
};

/** How a probe checks health, without exec commands (they can carry credentials). */
const probe = (p: k8s.V1Probe | undefined) =>
  p
    ? {
        via: p.httpGet
          ? `GET ${p.httpGet.path ?? "/"} :${String(p.httpGet.port)}`
          : p.tcpSocket
            ? `TCP :${String(p.tcpSocket.port)}`
            : p.grpc
              ? `gRPC :${String(p.grpc.port)}`
              : p.exec
                ? "exec (command not shown)"
                : "unknown",
        periodSeconds: p.periodSeconds ?? 10,
        timeoutSeconds: p.timeoutSeconds ?? 1,
        failureThreshold: p.failureThreshold ?? 3,
        initialDelaySeconds: p.initialDelaySeconds ?? 0,
      }
    : null;

/** Env: names only; `valueFrom` says where a value comes from (a Secret's name and key), never the value. */
const envNames = (c: k8s.V1Container): string[] => [
  ...(c.env ?? []).map((e) =>
    e.valueFrom?.secretKeyRef
      ? `${e.name} (from secret ${e.valueFrom.secretKeyRef.name ?? "?"}/${e.valueFrom.secretKeyRef.key})`
      : e.valueFrom?.configMapKeyRef
        ? `${e.name} (from config map ${e.valueFrom.configMapKeyRef.name ?? "?"})`
        : e.name,
  ),
  ...(c.envFrom ?? []).map((f) =>
    f.secretRef
      ? `(all of secret ${f.secretRef.name ?? "?"})`
      : `(all of config map ${f.configMapRef?.name ?? "?"})`,
  ),
];

const container = (c: k8s.V1Container, status: k8s.V1ContainerStatus | undefined) => ({
  name: c.name,
  image: c.image ?? null,
  ready: status?.ready ?? null,
  restarts: status?.restartCount ?? 0,
  state: status?.state ?? null,
  lastState: status?.lastState?.terminated ?? null,
  requests: c.resources?.requests ?? {},
  limits: c.resources?.limits ?? {},
  liveness: probe(c.livenessProbe),
  readiness: probe(c.readinessProbe),
  startup: probe(c.startupProbe),
  ports: (c.ports ?? []).map((p) => `${String(p.containerPort)}/${p.protocol ?? "TCP"}`),
  env: envNames(c),
});

const conditions = (
  list: readonly { type: string; status: string; reason?: string; message?: string }[] | undefined,
) =>
  (list ?? []).map((c) => ({
    type: c.type,
    status: c.status,
    reason: c.reason ?? null,
    message: c.message ?? null,
  }));

const workload = (
  w: k8s.V1Deployment | k8s.V1StatefulSet | k8s.V1DaemonSet,
  replicas: Record<string, unknown>,
) => ({
  name: w.metadata?.name ?? "",
  revision: w.metadata?.annotations?.["deployment.kubernetes.io/revision"] ?? null,
  ...replicas,
  containers: (w.spec?.template.spec?.containers ?? []).map((c) => container(c, undefined)),
  conditions: conditions(w.status?.conditions),
});

/** `kind` → how to read and summarise one object (lookup map). */
const DESCRIBE: Readonly<Record<string, (kube: Kube, name: string, namespace: string) => Promise<unknown>>> =
  {
    pod: async (kube, n, namespace) => {
      const pod = await timed(kube.core.readNamespacedPod({ name: n, namespace }));
      const statuses = new Map((pod.status?.containerStatuses ?? []).map((s) => [s.name, s]));
      return {
        ...podRow(pod),
        qosClass: pod.status?.qosClass ?? null,
        ownedBy: (pod.metadata?.ownerReferences ?? []).map((o) => `${o.kind}/${o.name}`),
        containers: (pod.spec?.containers ?? []).map((c) => container(c, statuses.get(c.name))),
        volumes: (pod.spec?.volumes ?? []).map((v) =>
          v.secret
            ? `${v.name}: secret ${v.secret.secretName ?? "?"}`
            : v.configMap
              ? `${v.name}: config map ${v.configMap.name ?? "?"}`
              : v.persistentVolumeClaim
                ? `${v.name}: pvc ${v.persistentVolumeClaim.claimName}`
                : v.name,
        ),
        conditions: conditions(pod.status?.conditions),
      };
    },
    deployment: async (kube, n, namespace) => {
      const d = await timed(kube.apps.readNamespacedDeployment({ name: n, namespace }));
      return workload(d, {
        replicas: d.spec?.replicas ?? null,
        ready: d.status?.readyReplicas ?? 0,
        updated: d.status?.updatedReplicas ?? 0,
        available: d.status?.availableReplicas ?? 0,
        unavailable: d.status?.unavailableReplicas ?? 0,
        strategy: d.spec?.strategy?.type ?? null,
      });
    },
    statefulset: async (kube, n, namespace) => {
      const s = await timed(kube.apps.readNamespacedStatefulSet({ name: n, namespace }));
      return workload(s, { replicas: s.spec?.replicas ?? null, ready: s.status?.readyReplicas ?? 0 });
    },
    daemonset: async (kube, n, namespace) => {
      const d = await timed(kube.apps.readNamespacedDaemonSet({ name: n, namespace }));
      return workload(d, {
        desired: d.status?.desiredNumberScheduled ?? 0,
        ready: d.status?.numberReady ?? 0,
        unavailable: d.status?.numberUnavailable ?? 0,
      });
    },
    service: async (kube, n, namespace) => {
      const s = await timed(kube.core.readNamespacedService({ name: n, namespace }));
      const endpoints = await timed(kube.core.readNamespacedEndpoints({ name: n, namespace })).catch(
        () => null,
      );
      return {
        name: n,
        type: s.spec?.type ?? null,
        clusterIP: s.spec?.clusterIP ?? null,
        ports: (s.spec?.ports ?? []).map(
          (p) => `${String(p.port)}→${String(p.targetPort ?? p.port)}/${p.protocol ?? "TCP"}`,
        ),
        selector: s.spec?.selector ?? {},
        readyEndpoints: (endpoints?.subsets ?? []).reduce((sum, e) => sum + (e.addresses?.length ?? 0), 0),
        notReadyEndpoints: (endpoints?.subsets ?? []).reduce(
          (sum, e) => sum + (e.notReadyAddresses?.length ?? 0),
          0,
        ),
      };
    },
    ingress: async (kube, n, namespace) => {
      const i = await timed(kube.networking.readNamespacedIngress({ name: n, namespace }));
      return {
        name: n,
        class: i.spec?.ingressClassName ?? null,
        rules: (i.spec?.rules ?? []).flatMap((r) =>
          (r.http?.paths ?? []).map((p) => ({
            host: r.host ?? "*",
            path: p.path ?? "/",
            service: p.backend.service
              ? `${p.backend.service.name}:${String(p.backend.service.port?.number ?? p.backend.service.port?.name ?? "")}`
              : null,
          })),
        ),
        tlsHosts: (i.spec?.tls ?? []).flatMap((t) => t.hosts ?? []),
      };
    },
    hpa: async (kube, n, namespace) =>
      hpaRow(await timed(kube.autoscaling.readNamespacedHorizontalPodAutoscaler({ name: n, namespace }))),
    node: async (kube, n) => nodeRow(await timed(kube.core.readNode({ name: n })), null),
  };

const REVISION = "deployment.kubernetes.io/revision";
const revisionOf = (o: { readonly metadata?: k8s.V1ObjectMeta }): number =>
  Number(o.metadata?.annotations?.[REVISION] ?? 0);

/** A deployment's ReplicaSets, newest revision first (what `kubectl rollout history` reads). */
const revisions = async (kube: Kube, d: k8s.V1Deployment): Promise<k8s.V1ReplicaSet[]> => {
  const selector = Object.entries(d.spec?.selector.matchLabels ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  const sets = await timed(
    kube.apps.listNamespacedReplicaSet({ namespace: d.metadata?.namespace ?? "", labelSelector: selector }),
  );
  return sets.items
    .filter((rs) => (rs.metadata?.ownerReferences ?? []).some((o) => o.uid === d.metadata?.uid))
    .sort((a, b) => revisionOf(b) - revisionOf(a));
};

const hpaRow = (h: k8s.V2HorizontalPodAutoscaler) => ({
  name: h.metadata?.name ?? "",
  target: `${h.spec.scaleTargetRef.kind}/${h.spec.scaleTargetRef.name}`,
  min: h.spec.minReplicas ?? 1,
  max: h.spec.maxReplicas,
  current: h.status?.currentReplicas ?? null,
  desired: h.status?.desiredReplicas ?? null,
  metrics: h.status?.currentMetrics ?? [],
  conditions: conditions(h.status?.conditions),
});

const nodeRow = (node: k8s.V1Node, usage: k8s.Usage | null) => {
  const all = node.status?.conditions ?? [];
  return {
    name: node.metadata?.name ?? "",
    ready: all.find((c) => c.type === "Ready")?.status ?? "Unknown",
    pressure: all.filter((c) => c.type !== "Ready" && c.status === "True").map((c) => c.type),
    unschedulable: node.spec?.unschedulable ?? false,
    taints: (node.spec?.taints ?? []).map((t) => `${t.key}:${t.effect}`),
    capacity: node.status?.capacity ?? {},
    allocatable: node.status?.allocatable ?? {},
    usage,
    kubelet: node.status?.nodeInfo?.kubeletVersion ?? null,
    os: node.status?.nodeInfo?.osImage ?? null,
  };
};

// ---------------------------------------------------------------- fix actions (local, dev, staging; each approved)

const ROLLOUT_WAIT_MS = 90_000;
const POLL_MS = 2000;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const rolloutState = (d: k8s.V1Deployment) => {
  const wanted = d.spec?.replicas ?? 0;
  const status = d.status ?? {};
  return {
    revision: revisionOf(d),
    replicas: wanted,
    updated: status.updatedReplicas ?? 0,
    ready: status.readyReplicas ?? 0,
    // Old pods still counted while they shut down.
    total: status.replicas ?? 0,
    done:
      (status.observedGeneration ?? 0) >= (d.metadata?.generation ?? 0) &&
      (status.updatedReplicas ?? 0) === wanted &&
      (status.readyReplicas ?? 0) === wanted &&
      (status.replicas ?? 0) === wanted,
  };
};

/** Polls until the rollout finishes or the wait runs out (then `done: false`: check k8s_pods). */
const waitForRollout = async (kube: Kube, name: string, namespace: string) => {
  const until = Date.now() + ROLLOUT_WAIT_MS;
  for (;;) {
    const state = rolloutState(await timed(kube.apps.readNamespacedDeployment({ name, namespace })));
    if (state.done || Date.now() >= until) return state;
    await pause(POLL_MS);
  }
};

/** Waits for a ready pod of `ownerUid` other than `gone` (the controller's replacement). */
const waitForReplacement = async (kube: Kube, namespace: string, ownerUid: string, gone: string) => {
  const until = Date.now() + ROLLOUT_WAIT_MS;
  for (;;) {
    const pods = await timed(kube.core.listNamespacedPod({ namespace }));
    const replacement = pods.items.find(
      (p) =>
        p.metadata?.name !== gone && (p.metadata?.ownerReferences ?? []).some((o) => o.uid === ownerUid),
    );
    const row = replacement ? podRow(replacement) : null;
    if ((row?.problems.length === 0 && !row.ready.startsWith("0/")) || Date.now() >= until) {
      return row ?? { problems: ["No replacement pod yet."] };
    }
    await pause(POLL_MS);
  }
};

interface KubeFix {
  readonly summary: string;
  /** What it acts on: "Restart deployment shop-api". */
  readonly verb: string;
  readonly kind: "deployment" | "pod";
  /** The kubectl command that does the same, for the approval. */
  kubectl(name: string, namespace: string, args: Record<string, unknown>): string;
  readonly undo: string;
  run(kube: Kube, name: string, namespace: string, args: Record<string, unknown>): Promise<object>;
}

/** The catalog (lookup map): action → what it does through the API, and its kubectl equivalent. */
const KUBE_FIXES = {
  rollout_restart: {
    summary: "restart a deployment's pods one by one (rollout restart)",
    verb: "Restart",
    kind: "deployment",
    kubectl: (name, namespace) => `kubectl rollout restart deployment/${name} -n ${namespace}`,
    undo: "not needed; the pods are replaced with the same spec",
    run: async (kube, name, namespace) => {
      const before = rolloutState(await timed(kube.apps.readNamespacedDeployment({ name, namespace })));
      const restartedAt = new Date().toISOString();
      const body = {
        spec: { template: { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": restartedAt } } } },
      };
      await timed(kube.apps.patchNamespacedDeployment({ name, namespace, body }, kube.patch.merge));
      return { before, after: await waitForRollout(kube, name, namespace) };
    },
  },
  rollout_undo: {
    summary: "roll a deployment back to its previous revision (rollout undo)",
    verb: "Roll back",
    kind: "deployment",
    kubectl: (name, namespace) => `kubectl rollout undo deployment/${name} -n ${namespace}`,
    undo: "run rollout_undo again to return to the revision you left",
    run: async (kube, name, namespace) => {
      const d = await timed(kube.apps.readNamespacedDeployment({ name, namespace }));
      const current = revisionOf(d);
      const previous = (await revisions(kube, d)).find((rs) => revisionOf(rs) < current);
      const template = previous?.spec?.template;
      if (!previous || !template) throw new Error(`${name} has no earlier revision to roll back to.`);
      // What kubectl does: the old ReplicaSet's pod template, without the hash label the controller adds.
      const body = [
        { op: "replace", path: "/spec/template", value: template },
        ...(template.metadata?.labels?.["pod-template-hash"]
          ? [{ op: "remove", path: "/spec/template/metadata/labels/pod-template-hash" }]
          : []),
      ];
      await timed(kube.apps.patchNamespacedDeployment({ name, namespace, body }, kube.patch.json));
      return {
        before: rolloutState(d),
        rolledBackTo: revisionOf(previous),
        after: await waitForRollout(kube, name, namespace),
      };
    },
  },
  delete_pod: {
    summary: "delete a crash-looping pod so its controller replaces it (only pods that have one)",
    verb: "Delete",
    kind: "pod",
    kubectl: (name, namespace) => `kubectl delete pod/${name} -n ${namespace}`,
    undo: "not needed; its controller creates a replacement",
    run: async (kube, name, namespace) => {
      const pod = await timed(kube.core.readNamespacedPod({ name, namespace }));
      const owner = (pod.metadata?.ownerReferences ?? []).find((o) => o.controller);
      if (!owner) throw new Error(`${name} has no controller, so nothing would replace it. Not deleted.`);
      await timed(kube.core.deleteNamespacedPod({ name, namespace }));
      return {
        before: podRow(pod),
        controller: `${owner.kind}/${owner.name}`,
        replacement: await waitForReplacement(kube, namespace, owner.uid, name),
      };
    },
  },
  scale: {
    summary: "set a deployment's replica count (1–50; the old count is returned for rollback)",
    verb: "Scale",
    kind: "deployment",
    kubectl: (name, namespace, args) =>
      `kubectl scale deployment/${name} --replicas=${String(args["replicas"])} -n ${namespace}`,
    undo: "scale back to the replica count shown in the result",
    run: async (kube, name, namespace, args) => {
      const before = rolloutState(await timed(kube.apps.readNamespacedDeployment({ name, namespace })));
      const body = { spec: { replicas: args["replicas"] } };
      await timed(kube.apps.patchNamespacedDeployment({ name, namespace, body }, kube.patch.merge));
      return { previousReplicas: before.replicas, before, after: await waitForRollout(kube, name, namespace) };
    },
  },
} as const satisfies Readonly<Record<string, KubeFix>>;

type KubeFixName = keyof typeof KUBE_FIXES;
const KUBE_FIX_NAMES = Object.keys(KUBE_FIXES) as [KubeFixName, ...KubeFixName[]];

const kubeFix = (args: Record<string, unknown>): KubeFix => {
  if (args["action"] === "scale" && typeof args["replicas"] !== "number") {
    throw new Error("scale needs replicas (1–50).");
  }
  return KUBE_FIXES[args["action"] as KubeFixName];
};

/** The namespace as the approval shows it (the source's default is resolved when it runs). */
const shownNamespace = (args: Record<string, unknown>): string =>
  typeof args["namespace"] === "string" ? args["namespace"] : "<source namespace>";

const METRICS_MISSING =
  "The metrics API isn't available (metrics-server not installed?): showing requests and limits only.";

// ---------------------------------------------------------------- tools

const TOOLS: readonly SourceToolSpec<Kube>[] = [
  sourceTool<Kube>({
    name: "k8s_pods",
    description: `Pods in a namespace, unhealthy first: phase, ready, restarts, and problems such as CrashLoopBackOff or a last exit of OOMKilled (up to ${String(MAX_ITEMS)}).`,
    input: z.object({
      namespace,
      selector: z.string().min(1).max(500).optional().describe("Label selector, e.g. app=shop-api"),
    }),
    run: async (kube, args) => {
      const list = await timed(
        kube.core.listNamespacedPod({
          namespace: ns(kube, args),
          ...(typeof args["selector"] === "string" ? { labelSelector: args["selector"] } : {}),
        }),
      );
      const rows = list.items
        .map(podRow)
        .sort((a, b) => b.problems.length - a.problems.length || b.restarts - a.restarts);
      return { namespace: ns(kube, args), total: rows.length, pods: rows.slice(0, MAX_ITEMS) };
    },
  }),
  sourceTool<Kube>({
    name: "k8s_events",
    description:
      "Recent events (newest first), optionally for one object: scheduling failures, probe failures, OOM kills, evictions, image pulls.",
    input: z.object({
      namespace,
      object: name.optional().describe("Only events about this object (pod, deployment, node, …)"),
      warningsOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(MAX_ITEMS).default(50),
    }),
    run: async (kube, args) => {
      const list = await timed(
        kube.core.listNamespacedEvent({
          namespace: ns(kube, args),
          ...(typeof args["object"] === "string"
            ? { fieldSelector: `involvedObject.name=${args["object"]}` }
            : {}),
        }),
      );
      const time = (e: k8s.CoreV1Event): string =>
        iso(e.lastTimestamp ?? e.eventTime ?? e.metadata.creationTimestamp) ?? "";
      return list.items
        .filter((e) => !args["warningsOnly"] || e.type === "Warning")
        .sort((a, b) => time(b).localeCompare(time(a)))
        .slice(0, Number(args["limit"]))
        .map((e) => ({
          at: time(e),
          type: e.type ?? null,
          reason: e.reason ?? null,
          object: `${e.involvedObject.kind ?? ""}/${e.involvedObject.name ?? ""}`,
          message: e.message ?? null,
          count: e.count ?? 1,
        }));
    },
  }),
  sourceTool<Kube>({
    name: "k8s_describe",
    description:
      "A describe-style summary of one object: status, containers (image, resources, probes, env names only), conditions. Never reads Secrets.",
    input: z.object({
      kind: z.enum(["pod", "deployment", "statefulset", "daemonset", "service", "ingress", "hpa", "node"]),
      name,
      namespace,
    }),
    run: async (kube, args) => {
      const read = DESCRIBE[String(args["kind"])];
      if (!read) throw new Error("Unknown kind.");
      return read(kube, String(args["name"]), ns(kube, args));
    },
  }),
  sourceTool<Kube>({
    name: "k8s_logs",
    description: `A pod's log lines (newest last, up to ${String(MAX_LOG_LINES)}); previous: the crashed container before its restart.`,
    input: z.object({
      pod: name,
      namespace,
      container: name.optional().describe("Container (needed when the pod has several)"),
      previous: z.boolean().default(false).describe("The previous (crashed) container's logs"),
      sinceMinutes: z
        .number()
        .int()
        .min(1)
        .max(7 * 24 * 60)
        .optional(),
      contains: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Only lines containing this text (case-insensitive)"),
      lines: z.number().int().min(1).max(MAX_LOG_LINES).default(100),
    }),
    run: async (kube, args) => {
      const contains = typeof args["contains"] === "string" ? args["contains"].toLowerCase() : null;
      const lines = Number(args["lines"]);
      const text = await timed(
        kube.core.readNamespacedPodLog({
          name: String(args["pod"]),
          namespace: ns(kube, args),
          timestamps: true,
          previous: args["previous"] === true,
          tailLines: contains ? LOG_SEARCH_WINDOW : lines,
          ...(typeof args["container"] === "string" ? { container: args["container"] } : {}),
          ...(typeof args["sinceMinutes"] === "number" ? { sinceSeconds: args["sinceMinutes"] * 60 } : {}),
        }),
      );
      const all = text.split("\n").filter(Boolean);
      return {
        pod: args["pod"],
        lines: (contains ? all.filter((l) => l.toLowerCase().includes(contains)) : all).slice(-lines),
      };
    },
  }),
  sourceTool<Kube>({
    name: "k8s_rollout_history",
    description:
      "A deployment's revisions (newest first): images per revision and how many pods each still runs.",
    input: z.object({ deployment: name, namespace }),
    run: async (kube, args) => {
      const namespace = ns(kube, args);
      const d = await timed(
        kube.apps.readNamespacedDeployment({ name: String(args["deployment"]), namespace }),
      );
      return (await revisions(kube, d)).map((rs) => ({
        revision: revisionOf(rs),
        images: (rs.spec?.template?.spec?.containers ?? []).map((c) => c.image ?? ""),
        replicas: rs.status?.replicas ?? 0,
        ready: rs.status?.readyReplicas ?? 0,
        createdAt: iso(rs.metadata?.creationTimestamp),
      }));
    },
  }),
  sourceTool<Kube>({
    name: "k8s_resource_usage",
    description:
      "Per container: CPU and memory requests and limits next to current usage (metrics API), to spot throttling and OOM risk.",
    input: z.object({ namespace }),
    run: async (kube, args) => {
      const namespace = ns(kube, args);
      const [pods, metrics] = await Promise.all([
        timed(kube.core.listNamespacedPod({ namespace })),
        timed(kube.metrics.getPodMetrics(namespace)).catch(() => null),
      ]);
      const usage = new Map(
        (metrics?.items ?? []).flatMap((m) =>
          m.containers.map((c) => [`${m.metadata.name}/${c.name}`, c.usage] as const),
        ),
      );
      return {
        ...(metrics ? {} : { note: METRICS_MISSING }),
        containers: pods.items
          .flatMap((p) =>
            (p.spec?.containers ?? []).map((c) => ({
              pod: p.metadata?.name ?? "",
              container: c.name,
              requests: c.resources?.requests ?? {},
              limits: c.resources?.limits ?? {},
              usage: usage.get(`${p.metadata?.name ?? ""}/${c.name}`) ?? null,
            })),
          )
          .slice(0, MAX_ITEMS),
      };
    },
  }),
  sourceTool<Kube>({
    name: "k8s_hpa",
    description:
      "Horizontal pod autoscalers: target, min/max, current vs desired replicas, metrics and conditions.",
    input: z.object({ namespace }),
    run: async (kube, args) =>
      (
        await timed(kube.autoscaling.listNamespacedHorizontalPodAutoscaler({ namespace: ns(kube, args) }))
      ).items.map(hpaRow),
  }),
  sourceTool<Kube>({
    name: "k8s_nodes",
    description: "Nodes: ready, memory/disk/PID pressure, unschedulable, taints, capacity and current usage.",
    input: z.object({}),
    run: async (kube) => {
      const [nodes, metrics] = await Promise.all([
        timed(kube.core.listNode({})),
        timed(kube.metrics.getNodeMetrics()).catch(() => null),
      ]);
      const usage = new Map((metrics?.items ?? []).map((m) => [m.metadata.name, m.usage]));
      return {
        ...(metrics ? {} : { note: METRICS_MISSING }),
        nodes: nodes.items
          .slice(0, MAX_ITEMS)
          .map((n) => nodeRow(n, usage.get(n.metadata?.name ?? "") ?? null)),
      };
    },
  }),
  sourceTool<Kube>({
    name: "k8s_fix",
    description:
      "Runs one fix action on the cluster: local, dev and staging only, never production. The user approves each " +
      "call after seeing the kubectl equivalent; the result shows the state before and after. Diagnose first.\n" +
      KUBE_FIX_NAMES.map((n) => `- ${n}: ${KUBE_FIXES[n].summary}`).join("\n"),
    input: z.object({
      action: z.enum(KUBE_FIX_NAMES),
      name: name.describe("The deployment (or the pod, for delete_pod)"),
      namespace,
      replicas: z.number().int().min(1).max(50).optional().describe("For scale"),
    }),
    preview: (args) => {
      const fix = kubeFix(args);
      const target = String(args["name"]);
      return {
        action: `${fix.verb} ${fix.kind} ${target}`,
        command: fix.kubectl(target, shownNamespace(args), args),
        undo: fix.undo,
      };
    },
    run: async (kube, args) => {
      const fix = kubeFix(args);
      const target = String(args["name"]);
      const namespace = ns(kube, args);
      const result = await fix.run(kube, target, namespace, args);
      return { action: args["action"], [fix.kind]: target, namespace, ...result };
    },
  }),
];

// ---------------------------------------------------------------- connect + test

/** What a view role can't do; any of these allowed means the credentials can change or expose more. */
const RISKY_ACCESS: readonly { readonly verb: string; readonly resource: string; readonly group: string }[] =
  [
    { verb: "delete", resource: "pods", group: "" },
    { verb: "patch", resource: "deployments", group: "apps" },
    { verb: "create", resource: "pods", group: "" },
    { verb: "get", resource: "secrets", group: "" },
  ];

export const kubernetesConnector: Connector<"kubernetes", Kube> = {
  kind: "kubernetes",
  open: async (source, secrets): Promise<OpenConnection<Kube>> => {
    // Loaded on first use, like the database drivers.
    const client = await import("@kubernetes/client-node");
    const kc = new client.KubeConfig();
    // In memory only: never written to disk.
    kc.loadFromString(secrets["kubeconfig"] ?? "");
    const wanted = source.config.settings.context || kc.getCurrentContext();
    const contexts = kc.getContexts().map((c) => c.name);
    if (!contexts.includes(wanted)) {
      throw new Error(
        `No context "${wanted}" in this kubeconfig.${contexts.length ? ` Contexts: ${contexts.join(", ")}.` : ""}`,
      );
    }
    kc.setCurrentContext(wanted);
    const kube: Kube = {
      context: wanted,
      namespace: source.config.settings.namespace,
      core: kc.makeApiClient(client.CoreV1Api),
      apps: kc.makeApiClient(client.AppsV1Api),
      autoscaling: kc.makeApiClient(client.AutoscalingV2Api),
      networking: kc.makeApiClient(client.NetworkingV1Api),
      authorization: kc.makeApiClient(client.AuthorizationV1Api),
      version: kc.makeApiClient(client.VersionApi),
      metrics: new client.Metrics(kc),
      patch: {
        merge: client.setHeaderOptions("Content-Type", client.PatchStrategy.MergePatch),
        json: client.setHeaderOptions("Content-Type", client.PatchStrategy.JsonPatch),
      },
    };
    return { handle: kube, close: () => Promise.resolve() };
  },
  test: async (kube, scope): Promise<ConnectionTestResult> => {
    const version = await timed(kube.version.getCode());
    const pods = await timed(kube.core.listNamespacedPod({ namespace: kube.namespace, limit: 500 }));
    const allowed = await Promise.all(
      RISKY_ACCESS.map(async (a) => {
        const review = await timed(
          kube.authorization.createSelfSubjectAccessReview({
            body: { spec: { resourceAttributes: { namespace: kube.namespace, ...a } } },
          }),
        ).catch(() => null);
        return review?.status?.allowed === true ? `${a.verb} ${a.resource}` : null;
      }),
    );
    // Fix actions on local, dev and staging need delete/patch; production should only ever read.
    const risky = allowed.filter((a) => a !== null && (scope.environment === "production" || a === "get secrets"));
    return {
      ok: true,
      summary: `Kubernetes ${version.gitVersion} · context ${kube.context} · ${kube.namespace}: ${String(pods.items.length)} pods`,
      warnings:
        risky.length > 0
          ? [
              `These credentials can ${risky.join(", ")}. Tracewise never does that here, but a narrower role makes it impossible.`,
            ]
          : [],
    };
  },
  tools: TOOLS,
};
