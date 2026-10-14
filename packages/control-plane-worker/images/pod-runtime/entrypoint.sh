#!/bin/sh
set -eu
mkdir -p /var/lib/containerd /run/containerd /var/log/containerd
exec containerd --config /etc/containerd/config.toml >/var/log/containerd/containerd.log 2>&1
