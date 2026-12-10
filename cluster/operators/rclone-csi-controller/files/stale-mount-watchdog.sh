#!/usr/bin/env bash
# Recreates pods whose rclone CSI mount went stale because the csi-rclone-node container on their node restarted after
# they started.
#
# The FUSE process lives inside the csi-rclone-node container, so when it restarts, the mount of every pod on that node
# dies ("Transport endpoint is not connected"). The driver does not remount, and a container restart reuses the dead
# host path. The pod therefore has to be recreated, so its controller triggers a fresh NodePublishVolume.
#
# A pod is stale when it started before the rclone container on its node and uses a volume of the driver. A recreated
# pod starts later, which makes every run idempotent.
#
# Environment variables, all set by the CronJob:
#   DRIVER              Name of the CSI driver whose volumes are watched, e.g. rclone.csi.veloxpack.io.
#   NODE_POD_NAMESPACE  Namespace of the csi-rclone-node pods.
#   NODE_POD_LABEL      Label selector of the csi-rclone-node pods, e.g. app=csi-rclone-node.
#   GRACE_SECONDS       Seconds the rclone container must have been running before pods are recreated, so the node
#                       plugin is registered with kubelet again and the new mount can succeed.
set -euo pipefail

# Prints a JSON object that maps node name to the start time of its rclone container.
# Only node plugins that are ready and have been running for at least GRACE_SECONDS are included, because pods on other
# nodes cannot be remounted yet.
settled_nodes() {
  kubectl -n "$NODE_POD_NAMESPACE" get pods -l "$NODE_POD_LABEL" -o json |
    jq -c --argjson grace "$GRACE_SECONDS" '
      [.items[]
       | select(.spec.nodeName != null)
       | (.status.containerStatuses // [] | map(select(.name == "rclone")) | first) as $c
       | select($c != null and $c.ready == true and $c.state.running != null)
       | select((now - ($c.state.running.startedAt | fromdateiso8601)) >= $grace)
       | {key: .spec.nodeName, value: $c.state.running.startedAt}]
      | from_entries'
}

# Prints a JSON array of the claims bound to a volume of DRIVER, each as "namespace/name".
driver_claims() {
  kubectl get pv -o json |
    jq -c --arg driver "$DRIVER" '
      [.items[]
       | select(.spec.csi.driver == $driver and .spec.claimRef != null)
       | "\(.spec.claimRef.namespace)/\(.spec.claimRef.name)"]'
}

# Prints one line per stale pod, either "namespace/name" or "SKIP namespace/name".
# A pod is stale when it is not terminating, runs on a settled node, started before that node's rclone container and
# uses a volume of DRIVER, either inline or through one of the given claims.
# Pods without a controller would not come back after a delete, so they are marked SKIP.
# Arguments: the JSON output of settled_nodes and driver_claims.
stale_pods() {
  local nodes=$1 claims=$2
  kubectl get pods -A -o json |
    jq -r --argjson nodes "$nodes" --argjson claims "$claims" --arg driver "$DRIVER" '
      .items[] | . as $p
      | select($p.metadata.deletionTimestamp == null)
      | ($nodes[$p.spec.nodeName // ""]) as $driverStarted
      | select($driverStarted != null)
      | select($p.status.startTime != null)
      | select(($p.status.startTime | fromdateiso8601) < ($driverStarted | fromdateiso8601))
      | select(any($p.spec.volumes[]?;
          .csi.driver == $driver
          or (.persistentVolumeClaim.claimName as $claim
              | $claim != null and ($claims | index("\($p.metadata.namespace)/\($claim)")) != null)))
      | if any($p.metadata.ownerReferences[]?; .controller == true)
        then "\($p.metadata.namespace)/\($p.metadata.name)"
        else "SKIP \($p.metadata.namespace)/\($p.metadata.name)" end'
}

# Deletes the given pod so that its controller recreates it.
# Arguments: namespace and name of the pod.
recreate_pod() {
  local namespace=$1 name=$2
  echo "INFO: stale rclone mount, recreating pod $namespace/$name"
  kubectl -n "$namespace" delete pod "$name" --wait=false
}

main() {
  local nodes claims stale entry
  nodes=$(settled_nodes)
  if [ "$nodes" = "{}" ]; then
    echo "INFO: no settled rclone node plugin, nothing to do"
    return 0
  fi

  claims=$(driver_claims)
  stale=$(stale_pods "$nodes" "$claims")
  if [ -z "$stale" ]; then
    echo "INFO: no stale rclone mounts"
    return 0
  fi

  while read -r entry; do
    if [[ "$entry" == SKIP\ * ]]; then
      echo "WARNING: ${entry#SKIP } has a stale mount but no controller, not deleting it"
    else
      recreate_pod "${entry%%/*}" "${entry#*/}"
    fi
  done <<<"$stale"
}

main
