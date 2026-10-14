#!/bin/sh
set -eu
mkdir -p /var/lib/containerd /run/containerd /var/log/containerd
if grep -q ' /sys/fs/cgroup cgroup2 ro,' /proc/mounts; then
  mount -o remount,rw /sys/fs/cgroup
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control
fi
probe=$(mktemp -d -p /var/lib/containerd)
mkdir "$probe/lower" "$probe/upper" "$probe/work" "$probe/merged"
if mount -t overlay overlay -o "lowerdir=$probe/lower,upperdir=$probe/upper,workdir=$probe/work" "$probe/merged" 2>/dev/null; then
  umount "$probe/merged"
  snapshotter=overlayfs
else
  snapshotter=native
fi
rm -rf "$probe"
sed "s/@SNAPSHOTTER@/$snapshotter/" /etc/containerd/config.toml.in > /etc/containerd/config.toml
exec containerd --config /etc/containerd/config.toml >/var/log/containerd/containerd.log 2>&1
