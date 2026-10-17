import * as k8s from "@kubernetes/client-node";
import { K3sContainer, type StartedK3sContainer } from "@testcontainers/k3s";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionTester } from "../../src/server/data/connection-tester.js";
import { testerFor } from "../../src/server/data/connectors/connector.js";
import { kubernetesConnector } from "../../src/server/data/connectors/kubernetes.js";
import { dataToolName } from "../../src/server/data/data-tools.js";
import { harness } from "./harness.js";

/** Values that must never reach an agent: a Secret's data and a plain env value. */
const SECRET_VALUE = "CANARY-k8s-secret-3e7a";
const ENV_VALUE = "CANARY-k8s-envvalue-91d4";
const NS = "shop";

let cluster: StartedK3sContainer;
let adminConfig: string;
let viewConfig: string;

const waitFor = async (check: () => Promise<boolean>, what: string): Promise<void> => {
  for (let attempt = 0; attempt < 90; attempt++) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

const deployment = (name: string, script: string, env: k8s.V1EnvVar[] = []): k8s.V1Deployment => ({
  metadata: { name, namespace: NS },
  spec: {
    replicas: 1,
    selector: { matchLabels: { app: name } },
    template: {
      metadata: { labels: { app: name } },
      spec: {
        containers: [
          {
            name,
            image: "busybox:1.36",
            command: ["sh", "-c", script],
            env,
            resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } },
          },
        ],
      },
    },
  },
});

beforeAll(async () => {
  cluster = await new K3sContainer("rancher/k3s:v1.31.4-k3s1").start();
  adminConfig = cluster.getKubeConfig();
  const kc = new k8s.KubeConfig();
  kc.loadFromString(adminConfig);
  const core = kc.makeApiClient(k8s.CoreV1Api);
  const apps = kc.makeApiClient(k8s.AppsV1Api);
  const rbac = kc.makeApiClient(k8s.RbacAuthorizationV1Api);

  await core.createNamespace({ body: { metadata: { name: NS } } });
  await core.createNamespacedSecret({
    namespace: NS,
    body: { metadata: { name: "db-credentials" }, stringData: { password: SECRET_VALUE } },
  });
  await apps.createNamespacedDeployment({
    namespace: NS,
    body: deployment("shop-api", "echo api started; sleep 3600", [
      { name: "API_TOKEN", value: ENV_VALUE },
      { name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "db-credentials", key: "password" } } },
    ]),
  });
  await apps.createNamespacedDeployment({ namespace: NS, body: deployment("crasher", "echo boom; exit 1") });

  // A read-only identity: a service account bound to the built-in "view" role.
  await core.createNamespacedServiceAccount({ namespace: NS, body: { metadata: { name: "tracewise" } } });
  await rbac.createNamespacedRoleBinding({
    namespace: NS,
    body: {
      metadata: { name: "tracewise-view" },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" },
      subjects: [{ kind: "ServiceAccount", name: "tracewise", namespace: NS }],
    },
  });
  const token = await core.createNamespacedServiceAccountToken({
    name: "tracewise",
    namespace: NS,
    body: { spec: { audiences: [], expirationSeconds: 3600 } },
  });
  const viewer = new k8s.KubeConfig();
  viewer.loadFromOptions({
    clusters: kc.getClusters(),
    users: [{ name: "tracewise", token: token.status?.token ?? "" }],
    contexts: [
      { name: "view", cluster: kc.getCurrentCluster()?.name ?? "", user: "tracewise", namespace: NS },
    ],
    currentContext: "view",
  });
  viewConfig = viewer.exportConfig();

  await waitFor(async () => {
    const pods = await core.listNamespacedPod({ namespace: NS });
    const api = pods.items.find((p) => p.metadata?.labels?.["app"] === "shop-api");
    const crash = pods.items.find((p) => p.metadata?.labels?.["app"] === "crasher");
    return (
      Boolean(api?.status?.containerStatuses?.[0]?.ready) &&
      (crash?.status?.containerStatuses?.[0]?.restartCount ?? 0) >= 1
    );
  }, "shop-api to run and crasher to restart");
}, 300_000);

afterAll(async () => {
  await cluster.stop();
});

const source = (kubeconfig: string) => ({
  environment: "staging" as const,
  body: {
    name: "Cluster",
    kind: "kubernetes" as const,
    settings: { context: "", namespace: NS, maskPii: false, piiFields: [] },
  },
  secrets: { kubeconfig },
});

describe("Kubernetes, read-only (real k3s)", () => {
  it("shows pods unhealthy first, a describe without env values or Secret data, and crashed logs", async () => {
    const h = await harness(kubernetesConnector, [source(viewConfig)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await h.call("staging", name, { source: "cluster", ...args });
      expect(result.isError, `${name}: ${result.text}`).toBe(false);
      expect(result.text).not.toContain(SECRET_VALUE);
      expect(result.text).not.toContain(ENV_VALUE);
      return JSON.parse(result.text) as unknown;
    };

    const pods = (await call("k8s_pods", {})) as {
      pods: { name: string; problems: string[]; ready: string }[];
    };
    expect(pods.pods[0]?.name).toMatch(/^crasher-/);
    expect(pods.pods[0]?.problems.join(" ")).toMatch(/CrashLoopBackOff|Error|Completed/);
    const api = pods.pods.find((p) => p.name.startsWith("shop-api-"));
    expect(api?.ready).toBe("1/1");

    const described = (await call("k8s_describe", { kind: "pod", name: api?.name })) as {
      containers: { env: string[]; requests: Record<string, string> }[];
    };
    expect(described.containers[0]?.env).toEqual([
      "API_TOKEN",
      "DB_PASSWORD (from secret db-credentials/password)",
    ]);
    expect(described.containers[0]?.requests).toEqual({ cpu: "10m", memory: "16Mi" });

    const crashed = pods.pods[0]?.name ?? "";
    // The crash output; `previous` asks for the instance before the last restart (the cluster may have dropped it).
    const logs = (await call("k8s_logs", { pod: crashed })) as { lines: string[] };
    expect(logs.lines.join("\n")).toContain("boom");
    await call("k8s_logs", { pod: crashed, previous: true });
    const events = (await call("k8s_events", { object: crashed, warningsOnly: true })) as {
      reason: string;
    }[];
    expect(events.map((e) => e.reason)).toContain("BackOff");

    const history = (await call("k8s_rollout_history", { deployment: "shop-api" })) as { revision: number }[];
    expect(history[0]?.revision).toBe(1);
    const usage = (await call("k8s_resource_usage", {})) as { containers: { container: string }[] };
    expect(usage.containers.map((c) => c.container)).toEqual(expect.arrayContaining(["shop-api", "crasher"]));
    await h.connections.closeAll();
  });

  it("warns when the credentials can change the cluster or read Secrets, and not for a view role", async () => {
    const admin = await harness(kubernetesConnector, [source(adminConfig)]);
    const asAdmin = await new ConnectionTester([testerFor(kubernetesConnector)], admin.service).test(
      "shop",
      "staging",
      "cluster",
    );
    expect(asAdmin.ok).toBe(true);
    expect(asAdmin.summary).toMatch(/^Kubernetes v1\.31.* · shop: \d+ pods$/);
    // Staging may change the cluster (fix actions), so only reading Secrets is worth a warning there.
    expect(asAdmin.warnings).toEqual([expect.stringMatching(/^These credentials can get secrets\./)]);

    const viewer = await harness(kubernetesConnector, [source(viewConfig)]);
    const asViewer = await new ConnectionTester([testerFor(kubernetesConnector)], viewer.service).test(
      "shop",
      "staging",
      "cluster",
    );
    expect(asViewer).toMatchObject({ ok: true, warnings: [] });
  });

  it("runs approved fix actions and waits for the cluster to settle", async () => {
    const h = await harness(kubernetesConnector, [source(adminConfig)]);
    const fix = async (args: Record<string, unknown>) => {
      const full = { source: "cluster", ...args };
      h.fixApprovals.grant("run-1", dataToolName("k8s_fix"), full, { approvalId: "a1", via: "dashboard" });
      const result = await h.call("staging", "k8s_fix", full);
      expect(result.isError, result.text).toBe(false);
      return JSON.parse(result.text) as Record<string, unknown>;
    };

    const scaled = await fix({ action: "scale", name: "shop-api", replicas: 2 });
    expect(scaled).toMatchObject({ previousReplicas: 1, after: { replicas: 2, ready: 2, done: true } });

    const restarted = await fix({ action: "rollout_restart", name: "shop-api" });
    expect(restarted).toMatchObject({ before: { revision: 1 }, after: { revision: 2, ready: 2, done: true } });
    const undone = await fix({ action: "rollout_undo", name: "shop-api" });
    expect(undone).toMatchObject({ rolledBackTo: 1, after: { done: true } });

    const kc = new k8s.KubeConfig();
    kc.loadFromString(adminConfig);
    const core = kc.makeApiClient(k8s.CoreV1Api);
    const pods = await core.listNamespacedPod({ namespace: NS, labelSelector: "app=shop-api" });
    const pod = pods.items[0]?.metadata?.name ?? "";
    const deleted = await fix({ action: "delete_pod", name: pod });
    expect(deleted).toMatchObject({ pod, controller: expect.stringMatching(/^ReplicaSet\//) as unknown });
    const replacement = deleted["replacement"] as { name?: string; ready?: string };
    expect(replacement.name).toMatch(/^shop-api-/);
    expect(replacement.name).not.toBe(pod);
    expect(replacement.ready).toBe("1/1");
    await h.connections.closeAll();
  }, 300_000);

  it("names the available contexts when the configured one doesn't exist", async () => {
    const h = await harness(kubernetesConnector, [
      {
        ...source(adminConfig),
        body: {
          ...source(adminConfig).body,
          settings: { ...source(adminConfig).body.settings, context: "nope" },
        },
      },
    ]);
    const result = await new ConnectionTester([testerFor(kubernetesConnector)], h.service).test(
      "shop",
      "staging",
      "cluster",
    );
    expect(result.ok).toBe(false);
    expect(result.summary).toMatch(/No context "nope".*Contexts: default/);
  });
});
