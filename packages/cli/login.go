package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	clientauthenticationv1 "k8s.io/client-go/pkg/apis/clientauthentication/v1"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const (
	loginConfigPath  = "/k8flare/login-config"
	defaultLoginName = "k8flare"
)

const loginUsage = `usage: k8flare login --server <url> [--name <context>] [--kubeconfig <path>]
                     [--issuer <url> --client-id <id>]

signs in through the browser with the cluster's OpenID Connect issuer, keeps
the tokens in the operating system's credential store, and writes a cluster,
user and context named --name (default "k8flare") to the kubeconfig. the
issuer and client ID are read from the cluster unless both flags are given.`

const getTokenUsage = `usage: k8flare get-token --issuer <url> --client-id <id>

prints a client.authentication.k8s.io/v1 ExecCredential holding an ID token,
for a kubeconfig exec user. a saved token is reused, renewed with the refresh
token when it has expired, and replaced by a browser sign-in when it cannot be.`

const logoutUsage = `usage: k8flare logout --issuer <url> --client-id <id>

removes the tokens of that issuer and client from the credential store.`

type loginConfig struct {
	Issuer   string `json:"issuer"`
	ClientID string `json:"clientID"`
}

var newOIDCSignIn = func(issuer, clientID string) *oidcSignIn {
	return &oidcSignIn{
		issuer:      issuer,
		clientID:    clientID,
		http:        http.DefaultClient,
		store:       keychainStore{},
		listenAddrs: signInListenAddrs,
		openURL:     openBrowser,
		stderr:      os.Stderr,
	}
}

func runLogin(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	server := fs.String("server", "", "URL of the cluster")
	name := fs.String("name", defaultLoginName, "name of the kubeconfig cluster, user and context")
	kubeconfig := fs.String("kubeconfig", "", "kubeconfig file to write")
	issuer := fs.String("issuer", "", "OpenID Connect issuer URL")
	clientID := fs.String("client-id", "", "OpenID Connect client ID")
	if err := fs.Parse(args); err != nil {
		return fmt.Errorf("%w\n\n%s", err, loginUsage)
	}
	if *server == "" || *name == "" || fs.NArg() > 0 || (*issuer == "") != (*clientID == "") {
		return errors.New(loginUsage)
	}
	cluster := strings.TrimSuffix(*server, "/")
	config := loginConfig{Issuer: *issuer, ClientID: *clientID}
	if config.Issuer == "" {
		fetched, err := fetchLoginConfig(cluster)
		if err != nil {
			return err
		}
		config = fetched
	}
	if _, _, err := newOIDCSignIn(config.Issuer, config.ClientID).signInWithBrowser(context.Background()); err != nil {
		return err
	}
	if err := writeLoginKubeconfig(*kubeconfig, *name, cluster, config); err != nil {
		return err
	}
	fmt.Fprintf(out, "signed in; kubeconfig context %q now points at %s\n", *name, cluster)
	return nil
}

func fetchLoginConfig(server string) (loginConfig, error) {
	var config loginConfig
	resp, err := http.Get(server + loginConfigPath)
	if err != nil {
		return config, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return config, fmt.Errorf("%s does not offer OpenID Connect sign-in (GET %s: %s); pass --issuer and --client-id", server, loginConfigPath, resp.Status)
	}
	if err := json.NewDecoder(resp.Body).Decode(&config); err != nil {
		return config, err
	}
	if config.Issuer == "" || config.ClientID == "" {
		return config, fmt.Errorf("%s%s names no issuer or client ID", server, loginConfigPath)
	}
	return config, nil
}

func writeLoginKubeconfig(path, name, server string, login loginConfig) error {
	access := clientcmd.NewDefaultPathOptions()
	access.LoadingRules.ExplicitPath = path
	config, err := access.GetStartingConfig()
	if err != nil {
		return err
	}
	config.Clusters[name] = &clientcmdapi.Cluster{Server: server}
	config.AuthInfos[name] = &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{
		APIVersion:      clientauthenticationv1.SchemeGroupVersion.String(),
		Command:         "k8flare",
		Args:            []string{"get-token", "--issuer=" + login.Issuer, "--client-id=" + login.ClientID},
		InteractiveMode: clientcmdapi.IfAvailableExecInteractiveMode,
	}}
	config.Contexts[name] = &clientcmdapi.Context{Cluster: name, AuthInfo: name}
	config.CurrentContext = name
	return clientcmd.ModifyConfig(access, *config, true)
}

func issuerFlags(command, usage string, args []string) (*oidcSignIn, error) {
	fs := flag.NewFlagSet(command, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	issuer := fs.String("issuer", "", "OpenID Connect issuer URL")
	clientID := fs.String("client-id", "", "OpenID Connect client ID")
	if err := fs.Parse(args); err != nil {
		return nil, fmt.Errorf("%w\n\n%s", err, usage)
	}
	if *issuer == "" || *clientID == "" || fs.NArg() > 0 {
		return nil, errors.New(usage)
	}
	return newOIDCSignIn(*issuer, *clientID), nil
}

func runGetToken(args []string, out io.Writer) error {
	signIn, err := issuerFlags("get-token", getTokenUsage, args)
	if err != nil {
		return err
	}
	token, expiry, err := signIn.token(context.Background())
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(clientauthenticationv1.ExecCredential{
		TypeMeta: metav1.TypeMeta{APIVersion: clientauthenticationv1.SchemeGroupVersion.String(), Kind: "ExecCredential"},
		Status:   &clientauthenticationv1.ExecCredentialStatus{Token: token, ExpirationTimestamp: &metav1.Time{Time: expiry}},
	})
}

func runLogout(args []string, out io.Writer) error {
	signIn, err := issuerFlags("logout", logoutUsage, args)
	if err != nil {
		return err
	}
	if err := signIn.forget(); err != nil {
		return err
	}
	fmt.Fprintln(out, "signed out")
	return nil
}
