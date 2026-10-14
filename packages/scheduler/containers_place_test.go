package scheduler

import (
	"context"
	"strings"
	"testing"

	v1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/k8flare/k8flare/packages/containers"
)

func containersPod(name string) *v1.Pod {
	return &v1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default", UID: types.UID("uid-" + name)},
		Spec:       v1.PodSpec{SchedulerName: containers.SchedulerName},
		Status:     v1.PodStatus{Phase: v1.PodPending},
	}
}

func httpPort() []v1.ContainerPort {
	return []v1.ContainerPort{{ContainerPort: 80, Protocol: v1.ProtocolTCP}}
}

func TestContainersPlacementRejectsDuplicatePortsWithOneEvent(t *testing.T) {
	pod := containersPod("collide")
	pod.Spec.Containers = []v1.Container{
		{Name: "web", Image: "nginx:1.27", Ports: httpPort()},
		{Name: "proxy", Image: "envoyproxy/envoy:v1.31", Ports: httpPort()},
	}
	client := fake.NewSimpleClientset(pod)
	ctx := context.Background()

	for range 2 {
		result, err := containers.Place(ctx, client)
		if err != nil {
			t.Fatal(err)
		}
		if result.Bound != 0 || result.Rejected != 1 {
			t.Fatalf("result = %+v", result)
		}
	}

	got, err := client.CoreV1().Pods("default").Get(ctx, "collide", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got.Spec.NodeName != "" || got.Status.Phase != v1.PodPending {
		t.Fatalf("pod must stay Pending and unbound: node=%q phase=%s", got.Spec.NodeName, got.Status.Phase)
	}
	events, err := client.CoreV1().Events("default").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(events.Items) != 1 {
		t.Fatalf("events = %d, want 1", len(events.Items))
	}
	ev := events.Items[0]
	if ev.Reason != "FailedScheduling" || ev.Type != v1.EventTypeWarning || ev.InvolvedObject.Name != "collide" ||
		!strings.Contains(ev.Message, `"web"`) || !strings.Contains(ev.Message, `"proxy"`) || !strings.Contains(ev.Message, "80/TCP") {
		t.Fatalf("event = %+v", ev)
	}
}

func TestContainersPlacementBindsDockerHubPodWithSidecarAndVolume(t *testing.T) {
	pod := containersPod("web")
	pod.Spec.InitContainers = []v1.Container{{
		Name: "logger", Image: "busybox:1.36", RestartPolicy: ptr.To(v1.ContainerRestartPolicyAlways),
		Resources: v1.ResourceRequirements{Requests: v1.ResourceList{v1.ResourceMemory: resource.MustParse("64Mi")}},
	}}
	pod.Spec.Containers = []v1.Container{{
		Name: "nginx", Image: "nginx:1.27", Ports: httpPort(),
		Resources:    v1.ResourceRequirements{Requests: v1.ResourceList{v1.ResourceCPU: resource.MustParse("100m"), v1.ResourceMemory: resource.MustParse("128Mi")}},
		VolumeMounts: []v1.VolumeMount{{Name: "shared", MountPath: "/shared"}},
	}}
	pod.Spec.Volumes = []v1.Volume{{Name: "shared", VolumeSource: v1.VolumeSource{EmptyDir: &v1.EmptyDirVolumeSource{}}}}
	client := fake.NewSimpleClientset(pod)
	ctx := context.Background()

	result, err := containers.Place(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	if result.Bound != 1 || result.Rejected != 0 {
		t.Fatalf("result = %+v", result)
	}
	var binding *v1.Binding
	for _, a := range client.Actions() {
		if a.GetSubresource() == "binding" {
			binding = a.(clienttesting.CreateAction).GetObject().(*v1.Binding)
		}
	}
	if binding == nil || binding.Name != "web" || binding.Target.Name != containers.NodeName {
		t.Fatalf("binding = %+v", binding)
	}
	if binding.Annotations[containers.InstanceAnnotation] != "standard-1" {
		t.Fatalf("annotations = %v", binding.Annotations)
	}
	if _, ok := binding.Annotations["containers.k8flare.com/image"]; ok {
		t.Fatalf("image annotation must not be written: %v", binding.Annotations)
	}
	events, err := client.CoreV1().Events("default").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(events.Items) != 0 {
		t.Fatalf("events = %d, want none", len(events.Items))
	}
}
