package containers

import (
	"context"
	"reflect"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func podWith(requests, limits map[corev1.ResourceName]string) *corev1.Pod {
	toList := func(m map[corev1.ResourceName]string) corev1.ResourceList {
		out := corev1.ResourceList{}
		for k, v := range m {
			out[k] = resource.MustParse(v)
		}
		return out
	}
	return &corev1.Pod{Spec: corev1.PodSpec{Containers: []corev1.Container{{
		Name: "app", Image: "cloudflare/debian-trixie",
		Resources: corev1.ResourceRequirements{Requests: toList(requests), Limits: toList(limits)},
	}}}}
}

func TestInstanceFor(t *testing.T) {
	cases := []struct {
		name     string
		requests map[corev1.ResourceName]string
		limits   map[corev1.ResourceName]string
		want     string
		wantErr  string
	}{
		{name: "nothing requested", want: "basic"},
		{name: "tiny", requests: map[corev1.ResourceName]string{"cpu": "50m", "memory": "128Mi"}, want: "basic"},
		{name: "quarter cpu", requests: map[corev1.ResourceName]string{"cpu": "250m", "memory": "512Mi"}, want: "basic"},
		{name: "allowance pushes past basic", requests: map[corev1.ResourceName]string{"cpu": "250m", "memory": "1Gi"}, want: "standard-1"},
		{name: "allowance fills basic exactly", requests: map[corev1.ResourceName]string{"memory": "640Mi"}, want: "basic"},
		{name: "allowance pushes past basic by one", requests: map[corev1.ResourceName]string{"memory": "641Mi"}, want: "standard-1"},
		{name: "limit wins", requests: map[corev1.ResourceName]string{"cpu": "50m"}, limits: map[corev1.ResourceName]string{"memory": "3Gi"}, want: "standard-1"},
		{name: "half cpu with big disk", requests: map[corev1.ResourceName]string{"cpu": "500m", "memory": "1Gi", "ephemeral-storage": "5G"}, want: "standard-1"},
		{name: "below 1 vcpu but too much memory", requests: map[corev1.ResourceName]string{"cpu": "500m", "memory": "6Gi"}, wantErr: "largest named instance standard-1"},
		{name: "custom one vcpu", requests: map[corev1.ResourceName]string{"cpu": "1", "memory": "3Gi"}, want: `{"vcpu":1,"memoryMib":3456,"diskMb":2000}`},
		{name: "custom fractional", requests: map[corev1.ResourceName]string{"cpu": "1500m", "memory": "4608Mi", "ephemeral-storage": "8000M"}, want: `{"vcpu":1.5,"memoryMib":4992,"diskMb":8000}`},
		{name: "custom disk floor", requests: map[corev1.ResourceName]string{"cpu": "2", "memory": "8Gi", "ephemeral-storage": "500Mi"}, want: `{"vcpu":2,"memoryMib":8576,"diskMb":2000}`},
		{name: "ratio violated", requests: map[corev1.ResourceName]string{"cpu": "2", "memory": "2Gi"}, wantErr: "below the custom instance minimum of 3072 MiB per vCPU (6144 MiB for 2 vCPU)"},
		{name: "cpu without memory", requests: map[corev1.ResourceName]string{"cpu": "1"}, wantErr: "memory 384 MiB is below"},
		{name: "too much memory", requests: map[corev1.ResourceName]string{"cpu": "4", "memory": "16Gi"}, wantErr: "exceeds the custom instance maximum of 12288 MiB"},
		{name: "too many vcpu", requests: map[corev1.ResourceName]string{"cpu": "5", "memory": "12Gi"}, wantErr: "exceeds the custom instance maximum of 4 vCPU"},
		{name: "too much disk", requests: map[corev1.ResourceName]string{"cpu": "1", "memory": "3Gi", "ephemeral-storage": "30G"}, wantErr: "exceeds the custom instance maximum of 20000 MB"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := InstanceFor(podWith(tc.requests, tc.limits))
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err = %v, want %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("got %s, want %s", got, tc.want)
			}
		})
	}
}

func TestResolveImage(t *testing.T) {
	declared := ParseDeclaredImages(`["web","worker"]`)
	digest := "registry.cloudflare.com/acc/repo@sha256:" + strings.Repeat("ab", 32)
	cases := []struct {
		image string
		want  string
		ok    bool
	}{
		{"web", "images/web", true},
		{"cloudflare/debian-trixie", "cloudflare/debian-trixie", true},
		{digest, digest, true},
		{"registry.cloudflare.com/acc/repo:latest", "", false},
		{"docker.io/library/nginx@sha256:" + strings.Repeat("ab", 32), "", false},
		{"nginx", "", false},
	}
	for _, tc := range cases {
		got, err := ResolveImage(tc.image, declared)
		if tc.ok != (err == nil) || got != tc.want {
			t.Fatalf("%s: got %q, %v", tc.image, got, err)
		}
		if err != nil && !strings.Contains(err.Error(), "declared in cloudflare.config.ts containers[].images or be digest-pinned") {
			t.Fatalf("message: %v", err)
		}
	}
	if ParseDeclaredImages("") != nil || ParseDeclaredImages("nope") != nil {
		t.Fatal("bad input must parse to nothing")
	}
}

func TestValidateRejectsUnsupportedFields(t *testing.T) {
	yes := true
	cases := []struct {
		name string
		edit func(*corev1.Pod)
		want string
	}{
		{"ephemeral", func(p *corev1.Pod) { p.Spec.EphemeralContainers = []corev1.EphemeralContainer{{}} }, "ephemeralContainers"},
		{"hostNetwork", func(p *corev1.Pod) { p.Spec.HostNetwork = true }, "hostNetwork"},
		{"hostPID", func(p *corev1.Pod) { p.Spec.HostPID = true }, "hostPID"},
		{"hostIPC", func(p *corev1.Pod) { p.Spec.HostIPC = true }, "hostIPC"},
		{"privileged", func(p *corev1.Pod) { p.Spec.Containers[0].SecurityContext = &corev1.SecurityContext{Privileged: &yes} }, "privileged"},
		{"hostPath", func(p *corev1.Pod) {
			p.Spec.Volumes = []corev1.Volume{{Name: "h", VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/"}}}}
		}, `volume "h" (hostPath)`},
		{"pvc", func(p *corev1.Pod) {
			p.Spec.Volumes = []corev1.Volume{{Name: "p", VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: "c"}}}}
		}, `volume "p" (persistentVolumeClaim)`},
		{"nfs", func(p *corev1.Pod) {
			p.Spec.Volumes = []corev1.Volume{{Name: "n", VolumeSource: corev1.VolumeSource{NFS: &corev1.NFSVolumeSource{Server: "s", Path: "/"}}}}
		}, `volume "n" (volume)`},
		{"privileged init", func(p *corev1.Pod) {
			p.Spec.InitContainers = []corev1.Container{{Name: "i", Image: "cloudflare/debian-trixie", SecurityContext: &corev1.SecurityContext{Privileged: &yes}}}
		}, `privileged containers are not supported (container "i")`},
		{"image of sidecar", func(p *corev1.Pod) {
			always := corev1.ContainerRestartPolicyAlways
			p.Spec.InitContainers = []corev1.Container{{Name: "s", Image: "nginx:1.27", RestartPolicy: &always}}
		}, "digest-pinned"},
		{"no containers", func(p *corev1.Pod) { p.Spec.Containers = nil }, "at least one container"},
		{"image", func(p *corev1.Pod) { p.Spec.Containers[0].Image = "nginx:1.27" }, "digest-pinned"},
		{"shape", func(p *corev1.Pod) {
			p.Spec.Containers[0].Resources.Requests = corev1.ResourceList{"cpu": resource.MustParse("2"), "memory": resource.MustParse("1Gi")}
		}, "3072 MiB per vCPU"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pod := podWith(nil, nil)
			tc.edit(pod)
			_, err := Validate(pod, nil)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
		})
	}
	got, err := Validate(podWith(map[corev1.ResourceName]string{"cpu": "1", "memory": "3Gi"}, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	if got[ImageAnnotation] != "cloudflare/debian-trixie" || got[InstanceAnnotation] != `{"vcpu":1,"memoryMib":3456,"diskMb":2000}` {
		t.Fatalf("annotations = %v", got)
	}
}

func placedPod(name, uid string, requests map[corev1.ResourceName]string) *corev1.Pod {
	pod := podWith(requests, nil)
	pod.Name, pod.Namespace, pod.UID = name, "default", types.UID(uid)
	pod.Spec.SchedulerName = SchedulerName
	pod.Status.Phase = corev1.PodPending
	return pod
}

func TestPlaceBindsFitAndRejectsUnfit(t *testing.T) {
	fit := placedPod("fit", "a", map[corev1.ResourceName]string{"cpu": "1500m", "memory": "4608Mi"})
	unfit := placedPod("unfit", "b", map[corev1.ResourceName]string{"cpu": "2", "memory": "1Gi"})
	other := placedPod("other", "c", nil)
	other.Spec.SchedulerName = "default-scheduler"
	client := fake.NewSimpleClientset(fit, unfit, other)
	ctx := context.Background()

	result, err := Place(ctx, client, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.Bound != 1 || result.Rejected != 1 {
		t.Fatalf("result = %+v", result)
	}
	node, err := client.CoreV1().Nodes().Get(ctx, NodeName, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if node.Labels[VirtualNodeLabel] != VirtualNodeType || len(node.Spec.Taints) != 1 || node.Spec.Taints[0].Key != TaintKey {
		t.Fatalf("node = %+v", node)
	}
	for _, addr := range node.Status.Addresses {
		if addr.Type == corev1.NodeInternalIP {
			t.Fatalf("virtual node must not publish an InternalIP: %+v", node.Status.Addresses)
		}
	}
	var bound *corev1.Binding
	for _, a := range client.Actions() {
		if a.GetSubresource() == "binding" {
			bound = a.(k8stesting.CreateAction).GetObject().(*corev1.Binding)
		}
	}
	if bound == nil || bound.Name != "fit" || bound.Target.Name != NodeName {
		t.Fatalf("binding = %+v", bound)
	}
	if bound.Annotations[InstanceAnnotation] != `{"vcpu":1.5,"memoryMib":4992,"diskMb":2000}` || bound.Annotations[ImageAnnotation] != "cloudflare/debian-trixie" {
		t.Fatalf("binding annotations = %v", bound.Annotations)
	}

	pending, err := client.CoreV1().Pods("default").Get(ctx, "unfit", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if pending.Spec.NodeName != "" {
		t.Fatal("unfit pod was bound")
	}
	var scheduled *corev1.PodCondition
	for i := range pending.Status.Conditions {
		if pending.Status.Conditions[i].Type == corev1.PodScheduled {
			scheduled = &pending.Status.Conditions[i]
		}
	}
	if scheduled == nil || scheduled.Status != corev1.ConditionFalse || scheduled.Reason != corev1.PodReasonUnschedulable || !strings.Contains(scheduled.Message, "3072 MiB per vCPU") {
		t.Fatalf("condition = %+v", scheduled)
	}

	if _, err := Place(ctx, client, nil); err != nil {
		t.Fatal(err)
	}
	events, err := client.CoreV1().Events("default").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(events.Items) != 1 {
		t.Fatalf("events = %d, want one aggregated event", len(events.Items))
	}
	ev := events.Items[0]
	if ev.Reason != "FailedScheduling" || ev.Type != corev1.EventTypeWarning || ev.Count != 2 || ev.InvolvedObject.Name != "unfit" || !strings.Contains(ev.Message, "3072 MiB per vCPU") {
		t.Fatalf("event = %+v", ev)
	}
	if nodes, _ := client.CoreV1().Nodes().List(ctx, metav1.ListOptions{}); len(nodes.Items) != 1 {
		t.Fatalf("nodes = %d", len(nodes.Items))
	}
}

func containerWithPorts(name string, ports ...corev1.ContainerPort) corev1.Container {
	return corev1.Container{Name: name, Image: "cloudflare/debian-trixie", Ports: ports}
}

func sidecar(c corev1.Container) corev1.Container {
	always := corev1.ContainerRestartPolicyAlways
	c.RestartPolicy = &always
	return c
}

func port(n int32, protocol corev1.Protocol) corev1.ContainerPort {
	return corev1.ContainerPort{ContainerPort: n, Protocol: protocol}
}

func TestValidateAcceptsComputeClass(t *testing.T) {
	pod := podWith(nil, nil)
	pod.Spec.InitContainers = []corev1.Container{containerWithPorts("init"), sidecar(containerWithPorts("side"))}
	pod.Spec.Containers = append(pod.Spec.Containers, containerWithPorts("second"))
	pod.Spec.Volumes = []corev1.Volume{
		{Name: "a", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
		{Name: "b", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{}}},
		{Name: "c", VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{}}},
		{Name: "d", VolumeSource: corev1.VolumeSource{DownwardAPI: &corev1.DownwardAPIVolumeSource{}}},
		{Name: "e", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{}}},
	}
	got, err := Validate(pod, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got[ImageAnnotation] != "cloudflare/debian-trixie" || got[InstanceAnnotation] != "basic" {
		t.Fatalf("annotations = %v", got)
	}
}

func TestValidatePortCollisions(t *testing.T) {
	cases := []struct {
		name       string
		init       []corev1.Container
		containers []corev1.Container
		want       string
	}{
		{name: "two apps same port", containers: []corev1.Container{containerWithPorts("a", port(80, "")), containerWithPorts("b", port(80, corev1.ProtocolTCP))}, want: `containers "a" and "b" both declare containerPort 80/TCP`},
		{name: "different protocol", containers: []corev1.Container{containerWithPorts("a", port(53, corev1.ProtocolTCP)), containerWithPorts("b", port(53, corev1.ProtocolUDP))}},
		{name: "different port", containers: []corev1.Container{containerWithPorts("a", port(80, "")), containerWithPorts("b", port(81, ""))}},
		{name: "sidecar and app", init: []corev1.Container{sidecar(containerWithPorts("side", port(9090, "")))}, containers: []corev1.Container{containerWithPorts("app", port(9090, ""))}, want: `containers "side" and "app" both declare containerPort 9090/TCP`},
		{name: "two sidecars", init: []corev1.Container{sidecar(containerWithPorts("s1", port(1, corev1.ProtocolUDP))), sidecar(containerWithPorts("s2", port(1, corev1.ProtocolUDP)))}, containers: []corev1.Container{containerWithPorts("app")}, want: `containers "s1" and "s2" both declare containerPort 1/UDP`},
		{name: "run to completion init never collides", init: []corev1.Container{containerWithPorts("init", port(80, ""))}, containers: []corev1.Container{containerWithPorts("app", port(80, ""))}},
		{name: "init vs sidecar never collides", init: []corev1.Container{containerWithPorts("init", port(80, "")), sidecar(containerWithPorts("side", port(80, "")))}, containers: []corev1.Container{containerWithPorts("app")}},
		{name: "same container twice", containers: []corev1.Container{containerWithPorts("a", port(80, ""), port(80, ""))}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pod := podWith(nil, nil)
			pod.Spec.InitContainers = tc.init
			pod.Spec.Containers = tc.containers
			_, err := Validate(pod, nil)
			if tc.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
		})
	}
}

func requesting(name, cpu, memory string) corev1.Container {
	c := corev1.Container{Name: name, Image: "cloudflare/debian-trixie"}
	c.Resources.Requests = corev1.ResourceList{}
	if cpu != "" {
		c.Resources.Requests[corev1.ResourceCPU] = resource.MustParse(cpu)
	}
	if memory != "" {
		c.Resources.Requests[corev1.ResourceMemory] = resource.MustParse(memory)
	}
	return c
}

func TestEffectiveRequests(t *testing.T) {
	cases := []struct {
		name       string
		init       []corev1.Container
		containers []corev1.Container
		cpu        string
		memory     string
	}{
		{name: "apps sum", containers: []corev1.Container{requesting("a", "100m", "100Mi"), requesting("b", "200m", "50Mi")}, cpu: "300m", memory: "150Mi"},
		{name: "sidecars add to apps", init: []corev1.Container{sidecar(requesting("s", "50m", "20Mi"))}, containers: []corev1.Container{requesting("a", "100m", "100Mi")}, cpu: "150m", memory: "120Mi"},
		{name: "init larger than apps", init: []corev1.Container{requesting("i", "500m", "400Mi")}, containers: []corev1.Container{requesting("a", "100m", "100Mi")}, cpu: "500m", memory: "400Mi"},
		{name: "init smaller than apps", init: []corev1.Container{requesting("i", "10m", "10Mi")}, containers: []corev1.Container{requesting("a", "100m", "100Mi")}, cpu: "100m", memory: "100Mi"},
		{name: "init runs beside earlier sidecars", init: []corev1.Container{sidecar(requesting("s", "100m", "100Mi")), requesting("i", "200m", "300Mi")}, containers: []corev1.Container{requesting("a", "10m", "10Mi")}, cpu: "300m", memory: "400Mi"},
		{name: "init before the sidecar does not add it", init: []corev1.Container{requesting("i", "400m", "300Mi"), sidecar(requesting("s", "100m", "100Mi"))}, containers: []corev1.Container{requesting("a", "10m", "10Mi")}, cpu: "400m", memory: "300Mi"},
		{name: "init takes max across inits", init: []corev1.Container{requesting("i1", "100m", "100Mi"), requesting("i2", "300m", "50Mi")}, containers: []corev1.Container{requesting("a", "10m", "10Mi")}, cpu: "300m", memory: "100Mi"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pod := &corev1.Pod{Spec: corev1.PodSpec{InitContainers: tc.init, Containers: tc.containers}}
			cpu, memory := effectiveRequests(pod)
			if cpu.Cmp(resource.MustParse(tc.cpu)) != 0 || memory.Cmp(resource.MustParse(tc.memory)) != 0 {
				t.Fatalf("got cpu %s memory %s, want %s %s", cpu.String(), memory.String(), tc.cpu, tc.memory)
			}
		})
	}
}

func TestInstanceForAddsContainerdAllowance(t *testing.T) {
	pod := &corev1.Pod{Spec: corev1.PodSpec{Containers: []corev1.Container{requesting("a", "1", "3Gi"), requesting("b", "", "")}}}
	got, err := InstanceFor(pod)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"vcpu":1,"memoryMib":3456,"diskMb":2000}`; got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

func TestPlanFor(t *testing.T) {
	pod := &corev1.Pod{Spec: corev1.PodSpec{
		InitContainers: []corev1.Container{{Name: "i1"}, sidecar(corev1.Container{Name: "s1"}), {Name: "i2"}, sidecar(corev1.Container{Name: "s2"})},
		Containers:     []corev1.Container{{Name: "a"}, {Name: "b"}},
	}}
	want := Plan{
		Start: []StartPhase{
			{Containers: []string{"i1"}, Wait: WaitSucceeded},
			{Containers: []string{"s1"}, Wait: WaitStarted},
			{Containers: []string{"i2"}, Wait: WaitSucceeded},
			{Containers: []string{"s2"}, Wait: WaitStarted},
			{Containers: []string{"a", "b"}, Wait: WaitNone},
		},
		Stop: []StopPhase{{Containers: []string{"a", "b"}}, {Containers: []string{"s2"}}, {Containers: []string{"s1"}}},
	}
	if got := PlanFor(pod); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	simple := PlanFor(&corev1.Pod{Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "a"}}}})
	if len(simple.Start) != 1 || len(simple.Stop) != 1 {
		t.Fatalf("simple = %+v", simple)
	}
}
