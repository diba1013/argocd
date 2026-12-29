# argocd-hub

Configures ArgoCD on the management cluster: its projects, ingress and, with `principal.enabled`, everything that is
required to manage remote clusters through [argocd-agent](https://github.com/argoproj-labs/argocd-agent).

The rest of this document describes the automatic rotation of the argocd-agent certificates.

> **Status: on hold, not deployed.** The rotation works on test clusters but only exists on this branch. argocd-agent is
> still changing how some of these connections are authenticated, see [Why this is on hold](#why-this-is-on-hold).
> Without it, the certificates are valid for one year and have to be renewed by hand, see
> [Until then](#until-then).

- [Problem](#problem)
- [Solutions considered](#solutions-considered)
- [Implementation](#implementation)
- [Testing](#testing)
- [Implications](#implications)
- [Why this is on hold](#why-this-is-on-hold)
- [Rollout](#rollout)

## Problem

The remote cluster runs an _agent_ that connects to the _principal_ on the management cluster. The UI reaches the
resources of the remote cluster through the _resource proxy_, which is part of the principal:

```text
management cluster                                             remote cluster

argocd-server ──► resource proxy ┐
                                 ├ principal ◄──── agent ────► Kubernetes API
                                 ┘
```

Both connections use mutual TLS with certificates of a private certificate authority. cert-manager issues and renews all
of them on the management cluster, but **a renewed certificate is not necessarily a used certificate**. Either it has to
be copied to the remote cluster first, or the principal only reads it when it starts.

This is what happens after cert-manager has renewed a certificate (argocd-agent v0.11.1):

| Secret (`argocd-agent-…`) | Used for                                                  | Picked up automatically?                                                             |
| ------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `principal-tls`           | Presented by the principal to the agents                  | Yes                                                                                  |
| `client-<name>`           | Identifies the agent, its common name is the agent's name | **No**, has to be copied to the remote cluster. The agent then loads it on its own   |
| `resource-proxy-tls`      | Presented by the resource proxy to `argocd-server`        | **No**, only read when the principal starts                                          |
| `shared-client-tls`       | Presented by `argocd-server` to the resource proxy        | **No**, only copied into the secret `cluster-<name>` when an agent connects          |
| `jwt`                     | Signs the tokens of the agents and of `cluster-<name>`    | **No**, only read when the principal starts                                          |
| `ca`                      | Issues all of the above, valid for 10 years               | Yes on the management cluster, **no** on the remote cluster, which has a public copy |

Without any automation, this only keeps working as long as something else happens to restart the principal in time and
someone remembers to run `scripts/agent.ts` after each renewal. If the client certificate expires, the remote cluster
keeps running, but it is no longer managed.

The goals were:

- Certificates that are valid for 45 days, rotated without relying on incidental restarts.
- No domains, addresses or keys in this public repository.
- As few additional components and permissions as possible.

## Solutions considered

| Solution                                                              | Decision     | Reason                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep one-year certificates and renew by hand                          | **For now**  | No code, but it has to be remembered once a year. The renewal is a single run of `scripts/agent.ts` and a restart of the principal.                                                                                                                 |
| Encrypt the certificate for each cluster and pass it through ArgoCD   | Rejected     | A job would encrypt the certificate with the public sealing key of the remote cluster and write it into the parameters of its application. Requires the public key of each cluster, write access to applications and an additional encryption step. |
| Deliver the certificates through the existing connection of the agent | **Selected** | The resource proxy already forwards authenticated requests to the remote cluster. Nothing has to be stored in Git and no additional port has to be opened.                                                                                          |
| cert-manager on the remote cluster                                    | Rejected     | Requires the private key of the certificate authority on the remote cluster, which could then issue certificates for any other agent.                                                                                                               |
| [cert-manager csi-driver][csi-driver]                                 | Rejected     | Has the same issue on the remote cluster. On the management cluster, the resource proxy would still only read its certificate on startup and the shared client certificate has to be a secret.                                                      |
| [Reloader](https://github.com/stakater/Reloader)                      | Rejected     | Only the principal needs a restart, which is one additional command in a job that is required for the delivery anyway. Reloader cannot deliver certificates to another cluster.                                                                     |
| Run `scripts/agent.ts` inside of the cluster                          | Rejected     | It needs administrative access to both clusters, whereas the job only needs the client certificates and access to a single deployment.                                                                                                              |

[csi-driver]: https://cert-manager.io/docs/usage/csi-driver/

There are two ways to log in to the resource proxy, both have been built and tested:

1. **The client certificate of the agent (selected).** The proxy takes the name of the agent from its common name. The
   job already has this certificate, as it is the one to be delivered.
2. **The token in `cluster-<name>`.** Also requires access to this secret, which does not exist until the agent has been
   connected once, and about ten more lines to read it. This is the fallback if the first option is removed.

## Implementation

The CronJob [`argocd-agent-certificates`](templates/argocd-agent-certificates.yaml) runs on the management cluster every
day at 04:00 (in the time zone of the cluster):

1. For each entry in `principal.agents`, it writes the current certificate authority and client certificate into
   `argocd-agent-ca` and `argocd-agent-client-tls` of the remote cluster. The requests go through the resource proxy,
   and the agent loads the new certificate without a restart.
2. It calculates a checksum of the certificates that the principal only reads on startup and writes it into an
   annotation of the pod template of the principal. Kubernetes restarts the principal if the checksum has changed and
   does nothing otherwise. The agents reconnect afterwards, which also updates `cluster-<name>`.
3. It fails if any of the agents could not be updated. The other agents and the principal are still updated.

The job does not compare anything, writing an unchanged certificate has no effect.

| File                                                                                                       | Change                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`templates/argocd-agent-certificates.yaml`](templates/argocd-agent-certificates.yaml)                     | The job and its permissions.                                                                                                                                |
| [`templates/argocd-principal-certificates.yaml`](templates/argocd-principal-certificates.yaml)             | 45 days (`1080h`) for all certificates except the certificate authority. The key that signs the tokens is now replaced as well.                             |
| [`values.yaml`](values.yaml)                                                                               | The image of the job, updated by renovate.                                                                                                                  |
| [`components/principal`](../argocd/components/principal/kustomization.yaml)                                | Allows the job to reach the resource proxy, by default only the UI is allowed.                                                                              |
| [`overlays/agent/argocd-agent-certificates.yaml`](../argocd/overlays/agent/argocd-agent-certificates.yaml) | Declares both secrets without data, as the resource proxy only allows changes to resources that are managed by ArgoCD.                                      |
| [`scripts/agent.ts`](../../scripts/agent.ts)                                                               | Writes both secrets with its own field manager. ArgoCD would otherwise consider the data as its own and remove it, since it is not part of the declaration. |

### Timeline

cert-manager renews a certificate after two thirds of its lifetime:

| Day   | Event                                                                                  |
| ----- | -------------------------------------------------------------------------------------- |
| 0     | Certificate issued                                                                     |
| 30    | Renewed by cert-manager                                                                |
| 30–31 | Delivered by the next run of the job, the principal restarts once                      |
| 45    | The previous certificate expires, the job must have succeeded at least once until then |

### Security

- The job can only read and patch the deployment of the principal. It cannot read secrets through the Kubernetes API,
  the client certificates are mounted.
- It does not mount the private keys of the principal, the public certificates are sufficient to detect a renewal.
- It runs as an unprivileged user with a read-only file system, and never logs any certificates or keys.
- The private key of the certificate authority does not leave the management cluster.
- The job has the client certificates of all agents and could therefore act as any of them. This does not extend what
  the management cluster is able to do, as it issues these certificates and manages the remote clusters.

## Testing

Nothing has been tested against the real clusters, they were only read to find out which certificates are in use. The
scripts for the tests were specific to one machine and are not part of this repository.

**Setup.** Two throwaway k3s clusters in containers, one as management and one as remote cluster, and a local Git
server. Both were installed from this repository in the same way as the real ones, including cert-manager, ArgoCD
v3.5.6, argocd-agent v0.11.1 and `scripts/agent.ts`. Each change was pushed to the local Git server and rolled out by
ArgoCD itself, so that the migration of an already connected cluster was tested as well.

**Approach.** Renewals were triggered through cert-manager instead of waiting for them, and the job was started from the
CronJob. Each result was checked by comparing the fingerprints of the issued certificates with those in use, the number
of restarts, and whether the status of the applications was still reported to the management cluster.

| Scenario                                             | Result                                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Rollout to an already connected cluster              | The remote cluster keeps its certificates and stays connected                              |
| All certificates renewed at once                     | Delivered, one restart of the principal, no restart of the agent, `cluster-<name>` updated |
| Second run without any changes                       | No restart                                                                                 |
| Run directly after a restart of the principal        | Succeeds, the job retries until the agent has reconnected                                  |
| Remote cluster is offline                            | The job fails after about 100 seconds, the principal is still restarted once               |
| Remote cluster is back with its previous certificate | Reconnects, the next run delivers the new certificate                                      |
| One agent has never been connected                   | Reported as failed, the other agent is still updated                                       |
| ArgoCD refreshes the principal after a run           | The annotation with the checksum is kept, no additional restart                            |
| Request from a pod without the label of the job      | Refused by the network policy                                                              |
| Permissions of the job                               | Can patch the principal, cannot read secrets or patch `argocd-server`                      |

Two issues were found and fixed this way:

- **Retries were too short.** An agent needs up to a minute to reconnect after a restart of the principal, the job gave
  up after 25 seconds. It now retries for about 100 seconds.
- **Outdated status on the management cluster.** Unrelated to the rotation: argocd-agent v0.11.1 stops reporting the
  status of applications without annotations once they have been refreshed. Already worked around on `main` with the
  annotation `agent.argocd.internal/keep-status`, which can be removed once a release contains
  [argocd-agent#1230](https://github.com/argoproj-labs/argocd-agent/pull/1230).

**Not tested:**

- Two agents that are both connected.
- A remote cluster that is offline until its certificate has expired. It should then have to be connected again with
  `scripts/agent.ts`.
- A real renewal after 30 days, and removing the rotation again.

## Implications

- **A failing job must be noticed within 15 days**, otherwise the remote cluster is disconnected. With one-year
  certificates, there are about four months. The alert `KubeJobFailed` exists, it has to reach someone before the
  rollout. Alternatively, 90 days (`2160h`) leave 30 days to notice a failure.
- **The principal restarts about once a month.** Agents reconnect within a minute. Until then, the UI cannot show live
  resources of remote clusters. The applications on the remote clusters are not affected.
- **A remote cluster that is offline for more than 15 days** might have to be connected again with `scripts/agent.ts`.
- **The job fails every day** as long as an entry in `principal.agents` has not been connected or is offline.
- **Updates of argocd-agent need attention.** The job relies on the name and port of the resource proxy, the name of the
  deployment, the login with a client certificate and the names of the secrets on the remote cluster. After an update,
  run the job once by hand:

    ```bash
    kubectl --namespace argocd create job --from=cronjob/argocd-agent-certificates certificates-test
    ```

- **New remote clusters** do not need any additional configuration besides their entry in `principal.agents`.
- **The certificate authority is not replaced by this.** Its renewal keeps the same key and is delivered by the job.
  Replacing the key would need a transition during which both are trusted.

## Why this is on hold

argocd-agent is under active development, and
[argocd-agent#1121](https://github.com/argoproj-labs/argocd-agent/issues/1121) discusses authenticating requests to the
resource proxy only with tokens. One of the collaborators suggested deprecating client certificates for this connection
and letting the principal rotate the tokens on its own. This is still a proposal, no decision has been made.

It only concerns the connection from ArgoCD to the resource proxy, **not the one from the agent to the principal**:

| Part of the rotation                             | If the proposal is implemented                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Login of the job                                 | Has to use the token instead of the client certificate, see [Solutions considered](#solutions-considered) |
| `shared-client-tls`                              | Probably no longer required                                                                               |
| `jwt`                                            | Tokens would be renewed by the principal, the key that signs them might still have to be rotated          |
| `resource-proxy-tls`                             | Still required, and still needs a restart unless the principal learns to reload it                        |
| Delivery of `client-<name>` and `ca` to a remote | **Still required**, the issue explicitly excludes this certificate                                        |

Hence, waiting likely makes the job smaller, but does not replace it. Continue once the issue has been decided, or in
autumn 2027 at the latest.

### Until then

Except for `principal-tls`, which needs no attention, the certificates on `main` are valid for one year. cert-manager
renews them at the end of August 2027, the previous ones expire at the end of December 2027. In between:

1. Run `node scripts/agent.ts` for each remote cluster to deliver its new client certificate.
2. Restart the principal to load the other certificates:

    ```bash
    kubectl --namespace argocd rollout restart deployment argocd-agent-principal
    ```

## Rollout

The order is important, the remote cluster loses its connection otherwise:

1. Check whether the [assumptions about argocd-agent](#implications) still apply, and repeat the [tests](#testing) if it
   has been updated.
2. Make sure that the alert for failed jobs reaches someone.
3. Run `node scripts/agent.ts` **from this branch** for each connected remote cluster. This changes the field manager of
   both secrets and reconnects the agent. If this is skipped, ArgoCD removes the certificates from the remote cluster in
   the next step and the agent stops.
4. Merge this branch. cert-manager immediately issues the certificates with their new lifetime, except for
   `principal-tls`, which follows with its next renewal.
5. Start the job by hand (see above) or wait for the next run, and check that it succeeds and that the agent is
   connected.

To remove the rotation again, do not simply revert it: ArgoCD would delete both secrets on the remote cluster, as they
are no longer declared. Keep `overlays/agent/argocd-agent-certificates.yaml`, or run `scripts/agent.ts` afterwards to
connect the remote cluster again.
