package admission

import (
	"context"

	admit "github.com/k8flare/k8flare/packages/apiserver-admit"
	"k8s.io/apiserver/pkg/admission"
	_ "k8s.io/kubernetes/pkg/apis/networking/install"
	"k8s.io/kubernetes/plugin/pkg/admission/network/defaultingressclass"
)

var ingressClassPlugins = func() *admission.Plugins {
	plugins := admission.NewPlugins()
	defaultingressclass.Register(plugins)
	return plugins
}()

func applyDefaultIngressClass(ctx context.Context, s *store, req *admit.Request) error {
	f := newStoreInformerFactory(ctx, s)
	p, err := ingressClassPlugins.InitPlugin(defaultingressclass.PluginName, nil, informerFactoryInitializer{f})
	if err != nil {
		return err
	}
	return runWithFactory(ctx, p, f, req)
}
