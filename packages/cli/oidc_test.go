package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	clientauthenticationv1 "k8s.io/client-go/pkg/apis/clientauthentication/v1"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const fakeClientID = "kubectl"

type memoryStore struct {
	mu     sync.Mutex
	values map[string]string
}

func (m *memoryStore) load(key string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.values[key], nil
}

func (m *memoryStore) save(key, value string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.values == nil {
		m.values = map[string]string{}
	}
	m.values[key] = value
	return nil
}

func (m *memoryStore) remove(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.values, key)
	return nil
}

type fakeIssuer struct {
	server *httptest.Server
	key    *rsa.PrivateKey

	mu              sync.Mutex
	lifetime        time.Duration
	audience        string
	issuerClaim     string
	nonceInToken    string
	stateInCallback string
	refuseRefresh   bool
	challenge       string
	challengeMethod string
	requestedNonce  string
	requestedScope  string
	signIns         int
	refreshes       int
}

func newFakeIssuer(t *testing.T) *fakeIssuer {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeIssuer{key: key, lifetime: 5 * time.Minute, audience: fakeClientID}
	mux := http.NewServeMux()
	mux.HandleFunc(oidcDiscoveryPath, f.discovery)
	mux.HandleFunc("/jwks", f.jwks)
	mux.HandleFunc("/authorization", f.authorization)
	mux.HandleFunc("/token", f.token)
	f.server = httptest.NewServer(mux)
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeIssuer) discovery(w http.ResponseWriter, _ *http.Request) {
	json.NewEncoder(w).Encode(providerMetadata{
		Issuer:                f.server.URL,
		AuthorizationEndpoint: f.server.URL + "/authorization",
		TokenEndpoint:         f.server.URL + "/token",
		JWKSURI:               f.server.URL + "/jwks",
	})
}

func (f *fakeIssuer) jwks(w http.ResponseWriter, _ *http.Request) {
	public := f.key.PublicKey
	json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
		"kid": "k1",
		"kty": "RSA",
		"n":   base64.RawURLEncoding.EncodeToString(public.N.Bytes()),
		"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(public.E)).Bytes()),
	}}})
}

func (f *fakeIssuer) authorization(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	f.mu.Lock()
	f.signIns++
	f.challenge = query.Get("code_challenge")
	f.challengeMethod = query.Get("code_challenge_method")
	f.requestedNonce = query.Get("nonce")
	f.requestedScope = query.Get("scope")
	state := query.Get("state")
	if f.stateInCallback != "" {
		state = f.stateInCallback
	}
	f.mu.Unlock()
	http.Redirect(w, r, query.Get("redirect_uri")+"?"+url.Values{"code": {"code-1"}, "state": {state}}.Encode(), http.StatusFound)
}

func (f *fakeIssuer) token(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.FormValue("client_id") != fakeClientID {
		http.Error(w, `{"error":"invalid_client"}`, http.StatusBadRequest)
		return
	}
	nonce, refreshToken := "", "refresh-1"
	switch r.FormValue("grant_type") {
	case "authorization_code":
		sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
		if r.FormValue("code") != "code-1" || base64.RawURLEncoding.EncodeToString(sum[:]) != f.challenge {
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
			return
		}
		nonce = f.requestedNonce
		if f.nonceInToken != "" {
			nonce = f.nonceInToken
		}
	case "refresh_token":
		f.refreshes++
		if f.refuseRefresh || r.FormValue("refresh_token") == "" {
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
			return
		}
		refreshToken = "refresh-2"
	default:
		http.Error(w, `{"error":"unsupported_grant_type"}`, http.StatusBadRequest)
		return
	}
	issuer := f.server.URL
	if f.issuerClaim != "" {
		issuer = f.issuerClaim
	}
	claims := jwt.MapClaims{
		"iss":   issuer,
		"aud":   f.audience,
		"email": "dev@example.com",
		"iat":   time.Now().Unix(),
		"exp":   time.Now().Add(f.lifetime).Unix(),
	}
	if nonce != "" {
		claims["nonce"] = nonce
	}
	unsigned := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	unsigned.Header["kid"] = "k1"
	idToken, err := unsigned.SignedString(f.key)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{
		"access_token":  "access",
		"token_type":    "Bearer",
		"expires_in":    int(f.lifetime.Seconds()),
		"id_token":      idToken,
		"refresh_token": refreshToken,
	})
}

func (f *fakeIssuer) counts() (signIns, refreshes int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.signIns, f.refreshes
}

func visitLikeABrowser(address string) error {
	go func() {
		resp, err := http.Get(address)
		if err == nil {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}()
	return nil
}

func (f *fakeIssuer) signIn(store tokenStore) *oidcSignIn {
	return &oidcSignIn{
		issuer:      f.server.URL,
		clientID:    fakeClientID,
		http:        f.server.Client(),
		store:       store,
		listenAddrs: []string{"127.0.0.1:0"},
		openURL:     visitLikeABrowser,
		stderr:      io.Discard,
	}
}

func TestSignInThroughTheBrowserStoresVerifiedTokens(t *testing.T) {
	f := newFakeIssuer(t)
	store := &memoryStore{}
	signIn := f.signIn(store)

	token, expiry, err := signIn.token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if time.Until(expiry) < 4*time.Minute || time.Until(expiry) > 5*time.Minute {
		t.Fatalf("expiry = %v, want about five minutes from now", expiry)
	}
	if store.values[signIn.idTokenKey()] != token || store.values[signIn.refreshTokenKey()] != "refresh-1" {
		t.Fatalf("stored = %v", store.values)
	}
	if f.challengeMethod != "S256" || f.challenge == "" || f.requestedNonce == "" {
		t.Fatalf("authorization request: method=%q challenge=%q nonce=%q", f.challengeMethod, f.challenge, f.requestedNonce)
	}
	if f.requestedScope != "openid email profile groups" {
		t.Fatalf("scope = %q", f.requestedScope)
	}
}

func TestAStoredTokenIsReusedWhileItIsValid(t *testing.T) {
	f := newFakeIssuer(t)
	signIn := f.signIn(&memoryStore{})
	first, _, err := signIn.token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := signIn.token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	signIns, refreshes := f.counts()
	if second != first || signIns != 1 || refreshes != 0 {
		t.Fatalf("reused=%v signIns=%d refreshes=%d", second == first, signIns, refreshes)
	}
}

func TestAnExpiringTokenIsRenewedWithTheRefreshToken(t *testing.T) {
	f := newFakeIssuer(t)
	f.lifetime = idTokenReuseMargin / 2
	store := &memoryStore{}
	signIn := f.signIn(store)
	first, _, err := signIn.token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.lifetime = 5 * time.Minute
	f.mu.Unlock()
	second, _, err := signIn.token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	signIns, refreshes := f.counts()
	if second == first || signIns != 1 || refreshes != 1 {
		t.Fatalf("renewed=%v signIns=%d refreshes=%d", second != first, signIns, refreshes)
	}
	if store.values[signIn.refreshTokenKey()] != "refresh-2" || store.values[signIn.idTokenKey()] != second {
		t.Fatalf("stored = %v", store.values)
	}
}

func TestARefusedRefreshFallsBackToTheBrowser(t *testing.T) {
	f := newFakeIssuer(t)
	f.lifetime = idTokenReuseMargin / 2
	signIn := f.signIn(&memoryStore{})
	if _, _, err := signIn.token(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.refuseRefresh = true
	f.mu.Unlock()
	if _, _, err := signIn.token(context.Background()); err != nil {
		t.Fatal(err)
	}
	signIns, refreshes := f.counts()
	if signIns != 2 || refreshes != 1 {
		t.Fatalf("signIns=%d refreshes=%d", signIns, refreshes)
	}
}

func TestSignInRejectsWhatTheIssuerDidNotIssueForIt(t *testing.T) {
	cases := map[string]struct {
		tamper func(*fakeIssuer)
		want   string
	}{
		"nonce":    {func(f *fakeIssuer) { f.nonceInToken = "another-nonce" }, "nonce"},
		"audience": {func(f *fakeIssuer) { f.audience = "another-client" }, "audience"},
		"issuer":   {func(f *fakeIssuer) { f.issuerClaim = "https://issuer.invalid" }, "issuer"},
		"state":    {func(f *fakeIssuer) { f.stateInCallback = "another-state" }, "state"},
		"expired":  {func(f *fakeIssuer) { f.lifetime = -time.Minute }, "expired"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFakeIssuer(t)
			tc.tamper(f)
			store := &memoryStore{}
			_, _, err := f.signIn(store).token(context.Background())
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want one naming %q", err, tc.want)
			}
			if len(store.values) != 0 {
				t.Fatalf("stored = %v, want nothing", store.values)
			}
		})
	}
}

func TestARenewedTokenIsVerified(t *testing.T) {
	f := newFakeIssuer(t)
	f.lifetime = idTokenReuseMargin / 2
	f.refuseRefresh = false
	store := &memoryStore{}
	signIn := f.signIn(store)
	if _, _, err := signIn.token(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.audience = "another-client"
	f.mu.Unlock()
	if _, _, err := signIn.refresh(context.Background(), "refresh-1"); err == nil || !strings.Contains(err.Error(), "audience") {
		t.Fatalf("err = %v, want one naming the audience", err)
	}
	if store.values[signIn.refreshTokenKey()] != "refresh-1" {
		t.Fatalf("stored refresh token = %q, want the one from the sign-in", store.values[signIn.refreshTokenKey()])
	}
}

func TestDiscoveryMustNameTheIssuerAskedFor(t *testing.T) {
	f := newFakeIssuer(t)
	signIn := f.signIn(&memoryStore{})
	signIn.issuer = f.server.URL + "/"
	if _, err := signIn.discover(context.Background()); err == nil || !strings.Contains(err.Error(), "names issuer") {
		t.Fatalf("err = %v", err)
	}
}

func useSignIn(t *testing.T, f *fakeIssuer, store tokenStore) {
	t.Helper()
	original := newOIDCSignIn
	newOIDCSignIn = func(issuer, clientID string) *oidcSignIn {
		signIn := f.signIn(store)
		signIn.issuer, signIn.clientID = issuer, clientID
		return signIn
	}
	t.Cleanup(func() { newOIDCSignIn = original })
}

func TestLoginWritesAnExecUserAndKeepsOtherEntries(t *testing.T) {
	f := newFakeIssuer(t)
	store := &memoryStore{}
	useSignIn(t, f, store)
	cluster := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != loginConfigPath {
			http.NotFound(w, r)
			return
		}
		json.NewEncoder(w).Encode(loginConfig{Issuer: f.server.URL, ClientID: fakeClientID})
	}))
	t.Cleanup(cluster.Close)

	path := filepath.Join(t.TempDir(), "config")
	existing := clientcmdapi.NewConfig()
	existing.Clusters["other"] = &clientcmdapi.Cluster{Server: "https://other.example"}
	existing.AuthInfos["other"] = &clientcmdapi.AuthInfo{Token: "other-token"}
	existing.Contexts["other"] = &clientcmdapi.Context{Cluster: "other", AuthInfo: "other"}
	existing.CurrentContext = "other"
	if err := clientcmd.WriteToFile(*existing, path); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	if err := run([]string{"login", "--server", cluster.URL + "/", "--kubeconfig", path}, &out); err != nil {
		t.Fatal(err)
	}
	written, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if written.CurrentContext != "k8flare" || written.Clusters["k8flare"].Server != cluster.URL {
		t.Fatalf("context=%q cluster=%+v", written.CurrentContext, written.Clusters["k8flare"])
	}
	exec := written.AuthInfos["k8flare"].Exec
	wantArgs := []string{"get-token", "--issuer=" + f.server.URL, "--client-id=" + fakeClientID}
	if exec == nil || exec.Command != "k8flare" || strings.Join(exec.Args, " ") != strings.Join(wantArgs, " ") {
		t.Fatalf("exec = %+v", exec)
	}
	if exec.APIVersion != "client.authentication.k8s.io/v1" || exec.InteractiveMode != clientcmdapi.IfAvailableExecInteractiveMode {
		t.Fatalf("exec = %+v", exec)
	}
	if written.AuthInfos["other"].Token != "other-token" || written.Clusters["other"].Server != "https://other.example" || written.Contexts["other"] == nil {
		t.Fatalf("the existing entries changed: %+v", written)
	}
	if store.values[f.server.URL+"#"+fakeClientID+"#refresh-token"] != "refresh-1" {
		t.Fatalf("stored = %v", store.values)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "refresh-1") || strings.Contains(string(raw), store.values[f.server.URL+"#"+fakeClientID+"#id-token"]) {
		t.Fatal("the kubeconfig holds a token")
	}
}

func TestGetTokenPrintsAnExecCredentialAndLogoutForgetsIt(t *testing.T) {
	f := newFakeIssuer(t)
	store := &memoryStore{}
	useSignIn(t, f, store)
	flags := []string{"--issuer", f.server.URL, "--client-id", fakeClientID}

	var out bytes.Buffer
	if err := run(append([]string{"get-token"}, flags...), &out); err != nil {
		t.Fatal(err)
	}
	var credential clientauthenticationv1.ExecCredential
	if err := json.Unmarshal(out.Bytes(), &credential); err != nil {
		t.Fatalf("%v in %q", err, out.String())
	}
	if credential.Kind != "ExecCredential" || credential.APIVersion != "client.authentication.k8s.io/v1" {
		t.Fatalf("credential = %+v", credential.TypeMeta)
	}
	if credential.Status == nil || credential.Status.Token == "" || credential.Status.ExpirationTimestamp == nil {
		t.Fatalf("status = %+v", credential.Status)
	}
	if expiry, ok := unverifiedExpiry(credential.Status.Token); !ok || !expiry.Equal(credential.Status.ExpirationTimestamp.Time) {
		t.Fatalf("expirationTimestamp = %v, token expires %v", credential.Status.ExpirationTimestamp, expiry)
	}

	if err := run(append([]string{"logout"}, flags...), io.Discard); err != nil {
		t.Fatal(err)
	}
	if len(store.values) != 0 {
		t.Fatalf("stored after logout = %v", store.values)
	}
}
