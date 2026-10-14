package addons

import (
	"context"
	"crypto/sha256"
	"fmt"
	"regexp"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic/fake"
	clienttesting "k8s.io/client-go/testing"
)

var (
	configMaps = schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	secrets    = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	classes    = schema.GroupVersionResource{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}
)

func testMapper() meta.RESTMapper {
	m := meta.NewDefaultRESTMapper(nil)
	m.Add(schema.GroupVersionKind{Group: "apiextensions.k8s.io", Version: "v1", Kind: "CustomResourceDefinition"}, meta.RESTScopeRoot)
	m.Add(schema.GroupVersionKind{Group: "k3s.cattle.io", Version: "v1", Kind: "Addon"}, meta.RESTScopeNamespace)
	m.Add(schema.GroupVersionKind{Version: "v1", Kind: "ConfigMap"}, meta.RESTScopeNamespace)
	m.Add(schema.GroupVersionKind{Version: "v1", Kind: "Secret"}, meta.RESTScopeNamespace)
	m.Add(schema.GroupVersionKind{Group: "storage.k8s.io", Version: "v1", Kind: "StorageClass"}, meta.RESTScopeRoot)
	return m
}

func newClient(objs ...runtime.Object) *fake.FakeDynamicClient {
	c := fake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		configMaps: "ConfigMapList",
		secrets:    "SecretList",
		classes:    "StorageClassList",
		addonsGVR:  "AddonList",
		crdsGVR:    "CustomResourceDefinitionList",
	}, objs...)
	c.PrependReactor("patch", "*", func(action clienttesting.Action) (bool, runtime.Object, error) {
		patch := action.(clienttesting.PatchAction)
		if patch.GetPatchType() != types.ApplyPatchType {
			return false, nil, nil
		}
		obj := &unstructured.Unstructured{}
		if err := obj.UnmarshalJSON(patch.GetPatch()); err != nil {
			return true, nil, err
		}
		if _, err := c.Tracker().Get(patch.GetResource(), patch.GetNamespace(), obj.GetName()); apierrors.IsNotFound(err) {
			return true, obj, c.Tracker().Create(patch.GetResource(), obj, patch.GetNamespace())
		}
		return true, obj, c.Tracker().Update(patch.GetResource(), obj, patch.GetNamespace())
	})
	return c
}

func verbs(c *fake.FakeDynamicClient, want ...string) []string {
	var got []string
	for _, a := range c.Actions() {
		for _, v := range want {
			if a.GetVerb() == v {
				got = append(got, v+" "+a.GetResource().Resource)
				break
			}
		}
	}
	return got
}

func count(got []string, entry string) int {
	n := 0
	for _, g := range got {
		if g == entry {
			n++
		}
	}
	return n
}

func writes(c *fake.FakeDynamicClient) []string {
	return verbs(c, "create", "update", "patch", "delete")
}

func cmManifest(data string) File {
	return File{Name: "demo.yaml", Content: []byte(`apiVersion: v1
kind: ConfigMap
metadata:
  name: demo
  namespace: kube-system
data:
  key: ` + data + `
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: demo
provisioner: example.com/demo
`)}
}

func newDeployer(c *fake.FakeDynamicClient) *Deployer {
	return &Deployer{Client: c, Mapper: testMapper()}
}

func mustGetAddon(t *testing.T, c *fake.FakeDynamicClient, name string) *unstructured.Unstructured {
	t.Helper()
	got, err := c.Resource(addonsGVR).Namespace("kube-system").Get(context.Background(), name, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get addon %s: %v", name, err)
	}
	return got
}

func TestDeployAppliesTemplatedManifestAndTracksAddon(t *testing.T) {
	c := newClient()
	file := cmManifest("%{CLUSTER_DNS}%")
	vars := map[string]string{"%{CLUSTER_DNS}%": "10.43.0.10"}
	if err := newDeployer(c).Deploy(context.Background(), Render([]File{file}, vars), nil); err != nil {
		t.Fatal(err)
	}
	cm, err := c.Resource(configMaps).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got, _, _ := unstructured.NestedString(cm.Object, "data", "key"); got != "10.43.0.10" {
		t.Fatalf("configmap key = %q, want templated value", got)
	}
	if _, err := c.Resource(classes).Get(context.Background(), "demo", metav1.GetOptions{}); err != nil {
		t.Fatalf("cluster-scoped object: %v", err)
	}
	addon := mustGetAddon(t, c, "demo")
	checksum, _, _ := unstructured.NestedString(addon.Object, "spec", "checksum")
	if len(checksum) != 64 {
		t.Fatalf("addon checksum = %q, want sha256 hex", checksum)
	}
	if !strings.Contains(addon.GetAnnotations()[GVKAnnotation], "Kind=ConfigMap") {
		t.Fatalf("gvks annotation = %q", addon.GetAnnotations()[GVKAnnotation])
	}
	if cm.GetLabels()[labelHash] == "" || cm.GetAnnotations()[labelOwnerName] != "demo" {
		t.Fatalf("owner labels missing: %v %v", cm.GetLabels(), cm.GetAnnotations())
	}
}

func TestDeployInstallsAddonCRDOnce(t *testing.T) {
	c := newClient()
	d := newDeployer(c)
	for range 2 {
		if err := d.Deploy(context.Background(), []File{cmManifest("a")}, nil); err != nil {
			t.Fatal(err)
		}
	}
	if n := count(verbs(c, "create"), "create customresourcedefinitions"); n != 1 {
		t.Fatalf("crd created %d times, want 1", n)
	}
}

func TestDeployReportsPendingWhileAddonCRDIsNotServed(t *testing.T) {
	c := newClient()
	m := meta.NewDefaultRESTMapper(nil)
	m.Add(schema.GroupVersionKind{Group: "apiextensions.k8s.io", Version: "v1", Kind: "CustomResourceDefinition"}, meta.RESTScopeRoot)
	err := (&Deployer{Client: c, Mapper: m}).Deploy(context.Background(), []File{cmManifest("a")}, nil)
	if err != ErrAddonCRDPending {
		t.Fatalf("err = %v, want ErrAddonCRDPending", err)
	}
	if got := writes(c); count(got, "patch configmaps") != 0 {
		t.Fatalf("applied objects before the Addon CRD was served: %v", got)
	}
}

func TestDeployIsIdempotent(t *testing.T) {
	c := newClient()
	d := newDeployer(c)
	files := []File{cmManifest("a")}
	if err := d.Deploy(context.Background(), files, nil); err != nil {
		t.Fatal(err)
	}
	c.ClearActions()
	if err := d.Deploy(context.Background(), files, nil); err != nil {
		t.Fatal(err)
	}
	if got := writes(c); len(got) != 0 {
		t.Fatalf("second run wrote: %v", got)
	}
}

func TestDeployReappliesWhenChecksumChanges(t *testing.T) {
	c := newClient()
	d := newDeployer(c)
	if err := d.Deploy(context.Background(), []File{cmManifest("a")}, nil); err != nil {
		t.Fatal(err)
	}
	before := mustGetAddon(t, c, "demo")
	c.ClearActions()
	if err := d.Deploy(context.Background(), []File{cmManifest("b")}, nil); err != nil {
		t.Fatal(err)
	}
	if n := count(writes(c), "patch configmaps"); n != 1 {
		t.Fatalf("configmap applied %d times, want 1: %v", n, writes(c))
	}
	after := mustGetAddon(t, c, "demo")
	b, _, _ := unstructured.NestedString(before.Object, "spec", "checksum")
	a, _, _ := unstructured.NestedString(after.Object, "spec", "checksum")
	if a == b {
		t.Fatal("addon checksum did not change")
	}
}

func TestDeployPrunesObjectsDroppedFromManifest(t *testing.T) {
	c := newClient()
	d := newDeployer(c)
	if err := d.Deploy(context.Background(), []File{cmManifest("a")}, nil); err != nil {
		t.Fatal(err)
	}
	only := File{Name: "demo.yaml", Content: []byte(`apiVersion: v1
kind: ConfigMap
metadata:
  name: demo
  namespace: kube-system
data:
  key: a
`)}
	if err := d.Deploy(context.Background(), []File{only}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Resource(classes).Get(context.Background(), "demo", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("storage class still present: %v", err)
	}
	if _, err := c.Resource(configMaps).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{}); err != nil {
		t.Fatalf("kept object was pruned: %v", err)
	}
}

func TestDeployLeavesForeignObjectsAlone(t *testing.T) {
	foreign := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "ConfigMap",
		"metadata": map[string]any{"name": "other", "namespace": "kube-system"},
	}}
	c := newClient(foreign)
	d := newDeployer(c)
	if err := d.Deploy(context.Background(), []File{cmManifest("a")}, nil); err != nil {
		t.Fatal(err)
	}
	if err := d.Deploy(context.Background(), []File{cmManifest("b")}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Resource(configMaps).Namespace("kube-system").Get(context.Background(), "other", metav1.GetOptions{}); err != nil {
		t.Fatalf("foreign object deleted: %v", err)
	}
}

func TestDeployHonoursDisable(t *testing.T) {
	c := newClient()
	d := newDeployer(c)
	if err := d.Deploy(context.Background(), []File{cmManifest("a")}, nil); err != nil {
		t.Fatal(err)
	}
	if err := d.Deploy(context.Background(), []File{cmManifest("a")}, map[string]bool{"demo": true}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Resource(configMaps).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("configmap survived disable: %v", err)
	}
	if _, err := c.Resource(classes).Get(context.Background(), "demo", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("storage class survived disable: %v", err)
	}
	if _, err := c.Resource(addonsGVR).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("addon survived disable: %v", err)
	}
	c.ClearActions()
	if err := d.Deploy(context.Background(), []File{cmManifest("a")}, map[string]bool{"demo": true}); err != nil {
		t.Fatal(err)
	}
	if got := writes(c); len(got) != 0 {
		t.Fatalf("disabled addon written on every pass: %v", got)
	}
}

func TestDeployDisabledFromTheStartAppliesNothing(t *testing.T) {
	c := newClient()
	if err := newDeployer(c).Deploy(context.Background(), []File{cmManifest("a")}, map[string]bool{"demo": true}); err != nil {
		t.Fatal(err)
	}
	if got := writes(c); count(got, "patch configmaps") != 0 || count(got, "create addons") != 0 {
		t.Fatalf("disabled addon deployed: %v", got)
	}
}

func TestDeploySkipsFilesWithSkipMarker(t *testing.T) {
	c := newClient()
	files := []File{cmManifest("a"), {Name: "demo.yaml.skip"}}
	if err := newDeployer(c).Deploy(context.Background(), files, nil); err != nil {
		t.Fatal(err)
	}
	if got := writes(c); count(got, "patch configmaps") != 0 {
		t.Fatalf("skipped file applied: %v", got)
	}
}

func TestDeployIgnoresDotfilesAndOtherExtensions(t *testing.T) {
	c := newClient()
	files := []File{{Name: ".hidden.yaml", Content: cmManifest("a").Content}, {Name: "notes.txt", Content: []byte("x")}}
	if err := newDeployer(c).Deploy(context.Background(), files, nil); err != nil {
		t.Fatal(err)
	}
	if got := writes(c); count(got, "patch configmaps") != 0 || count(got, "create addons") != 0 {
		t.Fatalf("ignored files deployed: %v", got)
	}
}

func inDir(name string) File {
	file := cmManifest("a")
	file.Name = name
	return file
}

func TestDeployAppliesSubdirectoryFilesByBasename(t *testing.T) {
	for _, tc := range []struct {
		name     string
		files    []File
		disables map[string]bool
		deployed bool
	}{
		{"nested manifest", []File{inDir("sub/demo.yaml")}, nil, true},
		{"deeply nested manifest", []File{inDir("a/b/demo.yaml")}, nil, true},
		{"manifest under a dot directory", []File{inDir(".sub/demo.yaml")}, nil, true},
		{"nested dotfile", []File{inDir("sub/.demo.yaml")}, nil, false},
		{"skip marker in the same directory", []File{inDir("sub/demo.yaml"), {Name: "sub/demo.yaml.skip"}}, nil, false},
		{"skip marker in another directory", []File{inDir("sub/demo.yaml"), {Name: "demo.yaml.skip"}}, nil, false},
		{"skip marker for another basename", []File{inDir("sub/demo.yaml"), {Name: "sub/other.yaml.skip"}}, nil, true},
		{"disabled by basename", []File{inDir("sub/demo.yaml")}, map[string]bool{"demo": true}, false},
		{"disabled by directory", []File{inDir("sub/demo.yaml")}, map[string]bool{"sub": true}, false},
		{"disabled by nested directory", []File{inDir("a/b/demo.yaml")}, map[string]bool{"a/b": true}, false},
		{"disabled by parent directory", []File{inDir("a/b/demo.yaml")}, map[string]bool{"a": true}, false},
		{"directory name is not a basename", []File{inDir("a/b/demo.yaml")}, map[string]bool{"b": true}, true},
		{"relative path is not a disable name", []File{inDir("sub/demo.yaml")}, map[string]bool{"sub/demo": true}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newClient()
			if err := newDeployer(c).Deploy(context.Background(), tc.files, tc.disables); err != nil {
				t.Fatal(err)
			}
			_, err := c.Resource(addonsGVR).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{})
			if deployed := err == nil; deployed != tc.deployed {
				t.Fatalf("deployed = %v, want %v (%v)", deployed, tc.deployed, err)
			}
		})
	}
}

func TestDeployDisabledDirectoryRemovesDeployedAddon(t *testing.T) {
	c := newClient()
	d := newDeployer(c)
	files := []File{inDir("sub/demo.yaml")}
	if err := d.Deploy(context.Background(), files, nil); err != nil {
		t.Fatal(err)
	}
	if err := d.Deploy(context.Background(), files, map[string]bool{"sub": true}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Resource(configMaps).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("configmap survived disable: %v", err)
	}
	if _, err := c.Resource(addonsGVR).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("addon survived disable: %v", err)
	}
}

func TestDeployLeavesObjectsOfARemovedFileInPlace(t *testing.T) {
	c := newClient()
	d := newDeployer(c)
	if err := d.Deploy(context.Background(), []File{cmManifest("a")}, nil); err != nil {
		t.Fatal(err)
	}
	c.ClearActions()
	if err := d.Deploy(context.Background(), nil, nil); err != nil {
		t.Fatal(err)
	}
	if got := writes(c); len(got) != 0 {
		t.Fatalf("pass without the file wrote: %v", got)
	}
	if _, err := c.Resource(configMaps).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{}); err != nil {
		t.Fatalf("configmap of the removed file: %v", err)
	}
	if _, err := c.Resource(classes).Get(context.Background(), "demo", metav1.GetOptions{}); err != nil {
		t.Fatalf("storage class of the removed file: %v", err)
	}
	mustGetAddon(t, c, "demo")
}

func TestDeployNamesAddonAfterFirstDotSegment(t *testing.T) {
	c := newClient()
	file := cmManifest("a")
	file.Name = "demo.custom.yaml"
	if err := newDeployer(c).Deploy(context.Background(), []File{file}, nil); err != nil {
		t.Fatal(err)
	}
	mustGetAddon(t, c, "demo")
}

func TestDeployFailedApplyDoesNotRecordChecksum(t *testing.T) {
	c := newClient()
	c.PrependReactor("patch", "configmaps", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(context.DeadlineExceeded)
	})
	if err := newDeployer(c).Deploy(context.Background(), []File{cmManifest("a")}, nil); err == nil {
		t.Fatal("expected error")
	}
	if _, err := c.Resource(addonsGVR).Namespace("kube-system").Get(context.Background(), "demo", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("addon recorded after failed apply: %v", err)
	}
}

var placeholder = regexp.MustCompile(`%\{[A-Z_]+\}%`)

func TestPackagedManifestsRenderWithoutPlaceholders(t *testing.T) {
	files := Packaged()
	names := map[string]bool{}
	for _, f := range files {
		names[f.Name] = true
	}
	for _, want := range []string{"coredns.yaml", "local-storage.yaml", "rolebindings.yaml"} {
		if !names[want] {
			t.Fatalf("packaged set is missing %s", want)
		}
	}
	for _, f := range Render(files, Vars()) {
		if m := placeholder.Find(f.Content); m != nil {
			t.Fatalf("%s still has %s", f.Name, m)
		}
	}
}

func TestVarsMatchTheSupervisorAdvertisement(t *testing.T) {
	v := Vars()
	if v["%{CLUSTER_DNS}%"] != "10.43.0.10" || v["%{CLUSTER_DNS_LIST}%"] != "[10.43.0.10]" {
		t.Fatalf("cluster dns vars = %v", v)
	}
	if v["%{CLUSTER_DOMAIN}%"] != "cluster.local" || v["%{CLUSTER_DNS_IPFAMILYPOLICY}%"] != "SingleStack" {
		t.Fatalf("domain vars = %v", v)
	}
	if v["%{SYSTEM_DEFAULT_REGISTRY}%"] != "" || v["%{DEFAULT_LOCAL_STORAGE_PATH}%"] != "/var/lib/rancher/k3s/storage" {
		t.Fatalf("registry/storage vars = %v", v)
	}
}

func TestPackagedManifestsDecode(t *testing.T) {
	for _, f := range Render(Packaged(), Vars()) {
		objs, err := Decode(f.Content)
		if err != nil {
			t.Fatalf("%s: %v", f.Name, err)
		}
		if len(objs) == 0 {
			t.Fatalf("%s: no objects", f.Name)
		}
	}
}

func TestPackagedDaemonSetsStayOffVirtualNodes(t *testing.T) {
	seen := 0
	for _, f := range Render(Packaged(), Vars()) {
		objs, err := Decode(f.Content)
		if err != nil {
			t.Fatalf("%s: %v", f.Name, err)
		}
		for _, o := range objs {
			if o.GetKind() != "DaemonSet" {
				continue
			}
			seen++
			terms, _, _ := unstructured.NestedSlice(o.Object, "spec", "template", "spec", "affinity", "nodeAffinity", "requiredDuringSchedulingIgnoredDuringExecution", "nodeSelectorTerms")
			excluded := false
			for _, term := range terms {
				exprs, _, _ := unstructured.NestedSlice(term.(map[string]any), "matchExpressions")
				for _, e := range exprs {
					m := e.(map[string]any)
					values, _ := m["values"].([]any)
					if m["key"] == "type" && m["operator"] == "NotIn" && len(values) == 1 && values[0] == "virtual-kubelet" {
						excluded = true
					}
				}
			}
			if !excluded {
				t.Errorf("%s/%s does not exclude type=virtual-kubelet nodes", f.Name, o.GetName())
			}
		}
	}
	if seen == 0 {
		t.Fatal("no packaged DaemonSet")
	}
}

func TestLocalStorageIsTheDefaultWaitForFirstConsumerClass(t *testing.T) {
	var file File
	for _, f := range Packaged() {
		if f.Name == "local-storage.yaml" {
			file = f
		}
	}
	objs, err := Decode(Render([]File{file}, Vars())[0].Content)
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range objs {
		if o.GetKind() != "StorageClass" {
			continue
		}
		mode, _, _ := unstructured.NestedString(o.Object, "volumeBindingMode")
		if o.GetName() != "local-path" || mode != "WaitForFirstConsumer" || o.GetAnnotations()["storageclass.kubernetes.io/is-default-class"] != "true" {
			t.Fatalf("storage class = %v", o.Object)
		}
		return
	}
	t.Fatal("no StorageClass")
}

func TestLocalStorageShipsOnlyItsClassAndConfig(t *testing.T) {
	var file File
	for _, f := range Packaged() {
		if f.Name == "local-storage.yaml" {
			file = f
		}
	}
	objs, err := Decode(Render([]File{file}, Vars())[0].Content)
	if err != nil {
		t.Fatal(err)
	}
	var kinds []string
	for _, o := range objs {
		kinds = append(kinds, o.GetKind()+"/"+o.GetName())
	}
	if strings.Join(kinds, " ") != "StorageClass/local-path ConfigMap/local-path-config" {
		t.Fatalf("local-storage.yaml ships %v, want only the StorageClass and its ConfigMap", kinds)
	}
}

func TestNodeProxyDaemonSetRunsOnHostNetworkAwayFromK8flareAgentNodes(t *testing.T) {
	var file File
	for _, f := range Packaged() {
		if f.Name == "node-proxy.yaml" {
			file = f
		}
	}
	objs, err := Decode(Render([]File{file}, Vars())[0].Content)
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	for _, o := range objs {
		kinds[o.GetKind()] = true
		if o.GetKind() != "DaemonSet" {
			continue
		}
		hostNetwork, _, _ := unstructured.NestedBool(o.Object, "spec", "template", "spec", "hostNetwork")
		sa, _, _ := unstructured.NestedString(o.Object, "spec", "template", "spec", "serviceAccountName")
		containers, _, _ := unstructured.NestedSlice(o.Object, "spec", "template", "spec", "containers")
		image, _, _ := unstructured.NestedString(containers[0].(map[string]any), "image")
		if !hostNetwork || sa != "k8flare-node-proxy" || image != "ghcr.io/k8flare/node-proxy:latest" {
			t.Fatalf("daemonset = %v", o.Object)
		}
		affinity, _, _ := unstructured.NestedMap(o.Object, "spec", "template", "spec", "affinity", "nodeAffinity")
		if !strings.Contains(fmt.Sprint(affinity), "k8flare.com/agent") {
			t.Fatalf("affinity = %v", affinity)
		}
	}
	if !kinds["ServiceAccount"] || !kinds["DaemonSet"] {
		t.Fatalf("kinds = %v", kinds)
	}
}

func TestParseDisable(t *testing.T) {
	got := ParseDisable(" coredns, local-storage ,,")
	if len(got) != 2 || !got["coredns"] || !got["local-storage"] {
		t.Fatalf("got %v", got)
	}
	if len(ParseDisable("")) != 0 {
		t.Fatal("empty list should disable nothing")
	}
}

func TestParseDisableEdgeRoutingAlsoDisablesItsIngressClass(t *testing.T) {
	if got := ParseDisable("edge-routing"); !got["edge-routing"] || !got["ingressclass"] {
		t.Fatalf("got %v", got)
	}
	if got := ParseDisable("servicelb,metrics-server"); got["ingressclass"] {
		t.Fatalf("got %v", got)
	}
	c := newClient()
	d := newDeployer(c)
	var file File
	for _, f := range Packaged() {
		if f.Name == "ingressclass.yaml" {
			file = f
		}
	}
	m := meta.NewDefaultRESTMapper(nil)
	m.Add(schema.GroupVersionKind{Group: "apiextensions.k8s.io", Version: "v1", Kind: "CustomResourceDefinition"}, meta.RESTScopeRoot)
	m.Add(schema.GroupVersionKind{Group: "k3s.cattle.io", Version: "v1", Kind: "Addon"}, meta.RESTScopeNamespace)
	m.Add(schema.GroupVersionKind{Group: "networking.k8s.io", Version: "v1", Kind: "IngressClass"}, meta.RESTScopeRoot)
	d.Mapper = m
	if err := d.Deploy(context.Background(), []File{file}, ParseDisable("edge-routing")); err != nil {
		t.Fatal(err)
	}
	if got := writes(c); count(got, "patch ingressclasses") != 0 || count(got, "create addons") != 0 {
		t.Fatalf("ingress class deployed with edge routing disabled: %v", got)
	}
}

func TestIngressClassIsTheEdgeDefault(t *testing.T) {
	var file File
	for _, f := range Packaged() {
		if f.Name == "ingressclass.yaml" {
			file = f
		}
	}
	objs, err := Decode(Render([]File{file}, Vars())[0].Content)
	if err != nil || len(objs) != 1 {
		t.Fatal(err, len(objs))
	}
	controller, _, _ := unstructured.NestedString(objs[0].Object, "spec", "controller")
	if objs[0].GetKind() != "IngressClass" || objs[0].GetName() != "k8flare" || controller != "k8flare.com/edge" || objs[0].GetAnnotations()["ingressclass.kubernetes.io/is-default-class"] != "true" {
		t.Fatalf("ingress class = %v", objs[0].Object)
	}
}

func TestGatewayCRDsAreCorrect(t *testing.T) {
	const upstreamVersion = "v1.5.1"
	upstreamSha256 := map[string]string{
		"config/crd/standard/gateway.networking.k8s.io_gatewayclasses.yaml":  "234ad4b2757ee1b3596a4187bb98df071c5bbdd9e1806f692f2dbf8387e6bef4",
		"config/crd/standard/gateway.networking.k8s.io_gateways.yaml":        "7416e8300eb4d8c0a71a23445609075bbacbe8bc80104584b019cfe1ebe77c31",
		"config/crd/standard/gateway.networking.k8s.io_httproutes.yaml":      "682203b109baecb18d38073a578f7bc2c17d22fe9b0c27bf030850abe014c370",
		"config/crd/standard/gateway.networking.k8s.io_referencegrants.yaml": "a8902c486eed0b7339f5bb8a476ccaba0918eb038048402bdc01cbb69b0fbb51",
	}

	var file File
	for _, f := range Packaged() {
		if f.Name == "gateway-crds.yaml" {
			file = f
		}
	}
	if file.Name == "" {
		t.Fatal("gateway-crds.yaml not found in packaged addons")
	}

	objs, err := Decode(file.Content)
	if err != nil {
		t.Fatal(err)
	}

	expectedCRDs := map[string]bool{
		"gatewayclasses.gateway.networking.k8s.io":  false,
		"gateways.gateway.networking.k8s.io":        false,
		"httproutes.gateway.networking.k8s.io":      false,
		"referencegrants.gateway.networking.k8s.io": false,
	}

	if len(objs) != len(expectedCRDs) {
		t.Fatalf("expected %d CRDs, got %d", len(expectedCRDs), len(objs))
	}

	for _, obj := range objs {
		if obj.GetKind() != "CustomResourceDefinition" {
			t.Fatalf("unexpected kind: %s", obj.GetKind())
		}
		name := obj.GetName()
		if _, exists := expectedCRDs[name]; !exists {
			t.Fatalf("unexpected CRD: %s", name)
		}
		expectedCRDs[name] = true

		versions, _, _ := unstructured.NestedSlice(obj.Object, "spec", "versions")
		servedVersions := []string{}
		for _, v := range versions {
			vMap := v.(map[string]any)
			if served, ok := vMap["served"].(bool); ok && served {
				if vName, ok := vMap["name"].(string); ok {
					servedVersions = append(servedVersions, vName)
				}
			}
		}
		if len(servedVersions) == 0 {
			t.Fatalf("CRD %s has no served versions", name)
		}
		if got := obj.GetAnnotations()["gateway.networking.k8s.io/bundle-version"]; got != upstreamVersion {
			t.Errorf("CRD %s bundle-version = %q, want %q", name, got, upstreamVersion)
		}
	}

	for name, found := range expectedCRDs {
		if !found {
			t.Errorf("CRD %s not found", name)
		}
	}

	docs := strings.Split(string(file.Content), "\n---\n")
	if len(docs) != len(upstreamSha256) {
		t.Fatalf("expected %d documents, got %d", len(upstreamSha256), len(docs))
	}
	for i, doc := range docs {
		if i < len(docs)-1 {
			doc += "\n"
		}
		lines := strings.SplitN(doc, "\n", 4)
		if len(lines) != 4 || lines[0] != "#" || lines[2] != "#" || !strings.HasPrefix(lines[1], "# ") {
			t.Fatalf("document %d does not start with the upstream file header: %q", i, lines[:min(len(lines), 3)])
		}
		path := strings.TrimPrefix(lines[1], "# ")
		want, ok := upstreamSha256[path]
		if !ok {
			t.Fatalf("document %d comes from %s, not one of the pinned upstream files", i, path)
		}
		if got := fmt.Sprintf("%x", sha256.Sum256([]byte(lines[3]))); got != want {
			t.Errorf("%s: sha256 %s, upstream %s %s", path, got, upstreamVersion, want)
		}
		delete(upstreamSha256, path)
	}
}

func TestParseDisableEdgeRoutingAlsoDisablesGatewayCRDs(t *testing.T) {
	if got := ParseDisable("edge-routing"); !got["edge-routing"] || !got["gateway-crds"] {
		t.Fatalf("got %v, expected gateway-crds to be disabled with edge-routing", got)
	}
	if got := ParseDisable("servicelb"); got["gateway-crds"] {
		t.Fatalf("got %v, expected gateway-crds not to be disabled", got)
	}
}
