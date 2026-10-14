package containers

import (
	corev1 "k8s.io/api/core/v1"
)

type Wait string

const (
	WaitSucceeded Wait = "succeeded"
	WaitStarted   Wait = "started"
	WaitNone      Wait = "none"
)

type StartPhase struct {
	Containers []string
	Wait       Wait
}

type StopPhase struct {
	Containers []string
}

type Plan struct {
	Start []StartPhase
	Stop  []StopPhase
}

func PlanFor(pod *corev1.Pod) Plan {
	var plan Plan
	var sidecars []string
	for _, c := range pod.Spec.InitContainers {
		if isSidecar(c) {
			sidecars = append(sidecars, c.Name)
			plan.Start = append(plan.Start, StartPhase{Containers: []string{c.Name}, Wait: WaitStarted})
			continue
		}
		plan.Start = append(plan.Start, StartPhase{Containers: []string{c.Name}, Wait: WaitSucceeded})
	}
	var apps []string
	for _, c := range pod.Spec.Containers {
		apps = append(apps, c.Name)
	}
	if len(apps) > 0 {
		plan.Start = append(plan.Start, StartPhase{Containers: apps, Wait: WaitNone})
		plan.Stop = append(plan.Stop, StopPhase{Containers: apps})
	}
	for i := len(sidecars) - 1; i >= 0; i-- {
		plan.Stop = append(plan.Stop, StopPhase{Containers: []string{sidecars[i]}})
	}
	return plan
}

func isSidecar(c corev1.Container) bool {
	return c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways
}
