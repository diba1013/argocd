#!/usr/bin/env node
// Connects a remote cluster to the management cluster.
//
// Usage: node scripts/agent.ts
//
// Installs the minimum that is required for the agent to connect: its client certificate and ArgoCD.
// The management cluster takes over ArgoCD and installs everything else once the agent has been connected.
//
// Run this to set up or recover a remote cluster and after the management cluster has been recreated, moved to another
// address or renewed the client certificate (`argocd-agent-client-<name>`).
//
// A new cluster requires a key pair for sealed secrets, created with:
//   openssl req -x509 -days 3650 -nodes -newkey rsa:4096 -subj /CN=sealed-secret -keyout <path>.key -out <path>.crt
// Keep a backup of both outside of this repository, a recreated cluster cannot decrypt its secrets without them.

import {
	ApiException,
	CoreV1Api,
	KubeConfig,
	type KubernetesObject,
	KubernetesObjectApi,
	loadAllYaml,
	PatchStrategy,
} from "@kubernetes/client-node";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import * as prompts from "@clack/prompts";

type Resource = KubernetesObject & Record<string, unknown>;
type App = KubernetesObject & { spec: { source: { kustomize: object } } };
type AppSet = KubernetesObject & { spec: { template: App } };
/** The prompts return a symbol if they have been cancelled. */
type Answers = {
	management: string | symbol;
	name: string | symbol;
	context: string | symbol;
	sealingKey: string | symbol | undefined;
	confirmed: boolean | symbol;
};

const OVERLAY = path.resolve(import.meta.dirname, "../infrastructure/argocd/overlays/agent");
const NAMESPACE = "argocd";
const AGENT = "argocd-agent-agent";
const CERTIFICATE_PREFIX = "argocd-agent-client-";
const SEALING_KEY = { name: "sealed-secrets-root-key", namespace: "kube-system" };

class Cluster {
	readonly core: CoreV1Api;
	readonly objects: KubernetesObjectApi;

	constructor(context: string) {
		const config = new KubeConfig();
		config.loadFromDefault();
		config.setCurrentContext(context);
		this.core = config.makeApiClient(CoreV1Api);
		this.objects = KubernetesObjectApi.makeApiClient(config);
	}

	/** Applies with the same field manager as ArgoCD so that it owns all fields once it takes over. */
	async apply(resource: Resource, fieldManager = "argocd-controller") {
		await this.objects.patch(resource, undefined, undefined, fieldManager, true, PatchStrategy.ServerSideApply);
	}

	async patch(resource: Resource) {
		await this.objects.patch(resource, undefined, undefined, undefined, undefined, PatchStrategy.MergePatch);
	}

	async pods(name: string) {
		const labelSelector = `app.kubernetes.io/name=${name}`;
		const { items } = await this.core.listNamespacedPod({ namespace: NAMESPACE, labelSelector });
		return items.map(({ metadata }) => metadata?.name ?? "");
	}
}

/** The message of the client also contains all headers, but not why a cluster cannot be reached. */
function describe(error: unknown): string {
	if (error instanceof ApiException) {
		return `HTTP ${String(error.code)}: ${typeof error.body === "string" ? error.body : JSON.stringify(error.body)}`;
	}
	if (error instanceof Error) {
		return error.cause ? `${error.message}: ${describe(error.cause)}` : error.message;
	}
	return String(error);
}

/** Shows the progress and outcome of a step. In contrast to `prompts.tasks`, this also stops the spinner on errors. */
async function step<T>(title: string, task: () => Promise<T>): Promise<T> {
	const spinner = prompts.spinner();
	spinner.start(title);
	try {
		const result = await task();
		spinner.stop(title);
		return result;
	} catch (error) {
		spinner.error(title);
		throw error;
	}
}

/** Returns nothing if the resource (or its definition) does not exist. */
async function optional<T>(request: Promise<T>): Promise<T | undefined> {
	try {
		return await request;
	} catch (error) {
		if (error instanceof ApiException && error.code === 404) {
			return undefined;
		}
		throw error;
	}
}

async function waitFor(description: string, condition: () => Promise<boolean>) {
	for (let attempt = 0; attempt < 150; attempt++) {
		if (await condition()) {
			return;
		}
		await setTimeout(2000);
	}
	throw new Error(`Timed out: ${description}`);
}

/** Only waits for the pods that existed before, a running ArgoCD might immediately create new ones. */
async function remove(remote: Cluster, kind: "Deployment" | "StatefulSet", name: string) {
	const previous = await remote.pods(name);
	await optional(remote.objects.delete({ apiVersion: "apps/v1", kind, metadata: { name, namespace: NAMESPACE } }));
	await waitFor("ArgoCD does not stop", async () => {
		const pods = await remote.pods(name);
		return pods.every((pod) => !previous.includes(pod));
	});
}

/** Renders the agent with the same patches as the management cluster, those contain its address. */
async function render(kustomize: object): Promise<Resource[]> {
	const directory = await mkdtemp(path.join(tmpdir(), "agent-"));
	try {
		const kustomization = { resources: [path.relative(directory, OVERLAY)], ...kustomize };
		await writeFile(path.join(directory, "kustomization.yaml"), JSON.stringify(kustomization));
		const { stdout } = await promisify(execFile)("kubectl", ["kustomize", directory], { maxBuffer: 2 ** 26 });
		return loadAllYaml(stdout) as Resource[];
	} finally {
		await rm(directory, { recursive: true });
	}
}

/** The names of all clusters for which the management cluster issues a client certificate. */
async function readAgents(management: Cluster) {
	const certificates = await optional(management.objects.list("cert-manager.io/v1", "Certificate", NAMESPACE));
	const agents = (certificates?.items ?? [])
		.map(({ metadata }) => metadata?.name ?? "")
		.filter((name) => name.startsWith(CERTIFICATE_PREFIX))
		.map((name) => name.slice(CERTIFICATE_PREFIX.length));
	if (agents.length === 0) {
		throw new Error("The management cluster has no agents, add one to 'principal.agents' first");
	}
	return agents;
}

const toOptions = (values: string[]) => values.map((value) => ({ value }));

/** Asks for everything that is required, nothing is changed until all questions have been answered. */
async function selectOptions() {
	const config = new KubeConfig();
	config.loadFromDefault();
	const contexts = config.getContexts().map(({ name }) => name);
	if (contexts.length < 2) {
		throw new Error("The kubeconfig must contain a context for both clusters");
	}

	return prompts.group<Answers>(
		{
			management: () =>
				prompts.select({ message: "Select the management cluster", options: toOptions(contexts) }),
			name: async ({ results: { management = "" } }) => {
				const agents = await readAgents(new Cluster(management));
				return prompts.select({ message: "Select the agent", options: toOptions(agents) });
			},
			context: ({ results: { management, name = "" } }) =>
				prompts.select({
					message: `Select the cluster to connect as '${name}'`,
					options: toOptions(contexts.filter((context) => context !== management)),
				}),
			sealingKey: async ({ results: { context = "" } }) => {
				const remote = new Cluster(context);
				if (await optional(remote.core.readNamespacedSecret(SEALING_KEY))) {
					prompts.log.info("The sealing key of the cluster is kept");
					return;
				}
				return prompts.path({
					message: "Select the certificate (.crt) of the sealing key, the key (.key) must be next to it",
					initialValue: `${homedir()}/`,
					validate: (file) => {
						if (!file?.endsWith(".crt") || !existsSync(file) || !existsSync(file.replace(/crt$/, "key"))) {
							return "Select a .crt file that has a .key file next to it";
						}
					},
				});
			},
			confirmed: async ({ results: { name = "", context = "" } }) => {
				const pods = await new Cluster(context).pods(AGENT);
				if (pods.length > 0) {
					prompts.log.warn("The agent is already installed on the cluster and will be restarted");
				}
				return prompts.confirm({ message: `Connect '${context}' as '${name}'?` });
			},
		},
		{
			onCancel: () => {
				throw new Error("Cancelled");
			},
		},
	);
}

/** Reads everything that is provided by the management cluster. */
async function prepare(management: Cluster, name: string) {
	const { data: certificate = {} } = await management.core.readNamespacedSecret({
		name: `${CERTIFICATE_PREFIX}${name}`,
		namespace: NAMESPACE,
	});
	const installer = await management.objects.read<AppSet>({
		apiVersion: "argoproj.io/v1alpha1",
		kind: "ApplicationSet",
		metadata: { name: "argocd-agent-installer", namespace: NAMESPACE },
	});
	const { kustomize } = installer.spec.template.spec.source;
	return { certificate, kustomize, resources: await render(kustomize) };
}

/** The key must exist before the management cluster installs sealed-secrets, otherwise it generates its own. */
async function applySealingKey(remote: Cluster, certificate: string) {
	await remote.apply({
		apiVersion: "v1",
		kind: "Secret",
		type: "kubernetes.io/tls",
		metadata: { ...SEALING_KEY, labels: { "sealedsecrets.bitnami.com/sealed-secrets-key": "active" } },
		data: {
			"tls.crt": await readFile(certificate, "base64"),
			"tls.key": await readFile(certificate.replace(/crt$/, "key"), "base64"),
		},
	});
}

/** Copies the client certificate and the public certificate authority of the management cluster. */
async function copyCertificates(remote: Cluster, { "ca.crt": ca, ...client }: Record<string, string>) {
	await remote.apply({ apiVersion: "v1", kind: "Namespace", metadata: { name: NAMESPACE } });
	await remote.apply(
		{
			apiVersion: "v1",
			kind: "Secret",
			type: "kubernetes.io/tls",
			metadata: { name: "argocd-agent-client-tls", namespace: NAMESPACE },
			data: client,
		},
		"argocd-agent-certificates",
	);
	await remote.apply(
		{
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name: "argocd-agent-ca", namespace: NAMESPACE },
			data: { "ca.crt": ca },
		},
		"argocd-agent-certificates",
	);
}

/** ArgoCD restores the previous address on its own, so only stop it to update its application if that has changed. */
async function stopArgoCD(remote: Cluster, name: string, kustomize: object) {
	const app = {
		apiVersion: "argoproj.io/v1alpha1",
		kind: "Application",
		metadata: { name: `argocd-${name}`, namespace: NAMESPACE },
	};
	const current = await optional(remote.objects.read<App>(app));
	const changed = current && !isDeepStrictEqual(current.spec.source.kustomize, kustomize);
	if (changed) {
		await remove(remote, "StatefulSet", "argocd-application-controller");
	}
	// Always start a new agent, its logs show whether it is able to connect.
	await remove(remote, "Deployment", AGENT);
	if (changed) {
		await remote.patch({ ...app, spec: { source: { kustomize } } });
	}
}

async function installArgoCD(remote: Cluster, resources: Resource[]) {
	for (const resource of resources) {
		await remote.apply(resource);
	}
	// Usually generated by the server which is not installed, but the controller cannot read its settings without it.
	const settings = await remote.core.readNamespacedSecret({ name: "argocd-secret", namespace: NAMESPACE });
	if (!settings.data?.["server.secretkey"]) {
		await remote.patch({
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name: "argocd-secret", namespace: NAMESPACE },
			stringData: { "server.secretkey": randomBytes(32).toString("base64") },
		});
	}
}

async function waitForConnection(remote: Cluster) {
	await waitFor("The agent cannot connect, check its logs and the address of the management cluster", async () => {
		const [pod] = await remote.pods(AGENT);
		if (!pod) {
			return false;
		}
		try {
			const logs = await remote.core.readNamespacedPodLog({ name: pod, namespace: NAMESPACE });
			return logs.includes("Authentication successful");
		} catch {
			// There are no logs until the container has been started.
			return false;
		}
	});
}

async function main() {
	const { management: managementContext, name, context, sealingKey, confirmed } = await selectOptions();
	if (!confirmed) {
		throw new Error("Cancelled");
	}
	const management = new Cluster(managementContext);
	const remote = new Cluster(context);

	// The remote cluster is not changed until the management cluster has provided everything.
	const { certificate, kustomize, resources } = await step("Prepare ArgoCD", () => prepare(management, name));
	if (sealingKey) {
		await step("Apply sealing key", () => applySealingKey(remote, sealingKey));
	}
	await step("Copy certificates", () => copyCertificates(remote, certificate));
	await step("Stop agent", () => stopArgoCD(remote, name, kustomize));
	await step("Install ArgoCD", () => installArgoCD(remote, resources));
	await step("Wait for the agent to connect", () => waitForConnection(remote));
	return name;
}

try {
	prompts.intro("Connect agent");
	const name = await main();
	prompts.outro(`Agent '${name}' connected`);
} catch (error) {
	prompts.cancel(describe(error));
	process.exitCode = 1;
}
