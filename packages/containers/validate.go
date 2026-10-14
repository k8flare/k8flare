package containers

import (
	"fmt"

	corev1 "k8s.io/api/core/v1"
)

func Validate(pod *corev1.Pod, declared []string) (map[string]string, error) {
	if len(pod.Spec.Containers) == 0 {
		return nil, fmt.Errorf("at least one container is required")
	}
	if len(pod.Spec.EphemeralContainers) > 0 {
		return nil, fmt.Errorf("ephemeralContainers are not supported")
	}
	if pod.Spec.HostNetwork {
		return nil, fmt.Errorf("hostNetwork is not supported")
	}
	if pod.Spec.HostPID {
		return nil, fmt.Errorf("hostPID is not supported")
	}
	if pod.Spec.HostIPC {
		return nil, fmt.Errorf("hostIPC is not supported")
	}
	for _, c := range allContainers(pod) {
		if sc := c.SecurityContext; sc != nil && sc.Privileged != nil && *sc.Privileged {
			return nil, fmt.Errorf("privileged containers are not supported (container %q)", c.Name)
		}
	}
	for _, v := range pod.Spec.Volumes {
		if !supportedVolume(v) {
			return nil, fmt.Errorf("volume %q (%s) is not supported: only emptyDir, configMap, secret, downwardAPI and projected volumes are", v.Name, volumeKind(v))
		}
	}
	if err := checkPortCollisions(pod); err != nil {
		return nil, err
	}
	var image string
	for i, c := range allContainers(pod) {
		resolved, err := ResolveImage(c.Image, declared)
		if err != nil {
			return nil, err
		}
		if i == len(pod.Spec.InitContainers) {
			image = resolved
		}
	}
	instance, err := InstanceFor(pod)
	if err != nil {
		return nil, err
	}
	return map[string]string{ImageAnnotation: image, InstanceAnnotation: instance}, nil
}

func volumeKind(v corev1.Volume) string {
	switch {
	case v.HostPath != nil:
		return "hostPath"
	case v.ConfigMap != nil:
		return "configMap"
	case v.Secret != nil:
		return "secret"
	case v.EmptyDir != nil:
		return "emptyDir"
	case v.Projected != nil:
		return "projected"
	case v.DownwardAPI != nil:
		return "downwardAPI"
	case v.PersistentVolumeClaim != nil:
		return "persistentVolumeClaim"
	}
	return "volume"
}

func supportedVolume(v corev1.Volume) bool {
	return v.EmptyDir != nil || v.ConfigMap != nil || v.Secret != nil || v.DownwardAPI != nil || v.Projected != nil
}

type declaredPort struct {
	port     int32
	protocol corev1.Protocol
}

func checkPortCollisions(pod *corev1.Pod) error {
	owners := map[declaredPort]string{}
	var concurrent []corev1.Container
	for _, c := range pod.Spec.InitContainers {
		if isSidecar(c) {
			concurrent = append(concurrent, c)
		}
	}
	concurrent = append(concurrent, pod.Spec.Containers...)
	for _, c := range concurrent {
		seen := map[declaredPort]bool{}
		for _, p := range c.Ports {
			protocol := p.Protocol
			if protocol == "" {
				protocol = corev1.ProtocolTCP
			}
			key := declaredPort{port: p.ContainerPort, protocol: protocol}
			if seen[key] {
				continue
			}
			seen[key] = true
			if owner, ok := owners[key]; ok {
				return fmt.Errorf("containers %q and %q both declare containerPort %d/%s: containers in a Pod share one network namespace", owner, c.Name, key.port, key.protocol)
			}
			owners[key] = c.Name
		}
	}
	return nil
}
