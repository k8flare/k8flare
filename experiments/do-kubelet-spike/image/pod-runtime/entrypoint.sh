#!/bin/sh
set -eu
mkdir -p /var/lib/containerd /run/containerd /var/log/containerd
containerd --config /etc/containerd/config.toml >/var/log/containerd/containerd.log 2>&1 &
exec sleep infinity
