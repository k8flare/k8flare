package main

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/zalando/go-keyring"
	"golang.org/x/oauth2"
)

const (
	oidcDiscoveryPath   = "/.well-known/openid-configuration"
	idTokenReuseMargin  = 30 * time.Second
	browserSignInWindow = 5 * time.Minute
)

var (
	signInListenAddrs = []string{"127.0.0.1:8000", "127.0.0.1:18000"}
	signInScopes      = []string{"openid", "email", "profile", "groups"}
)

type tokenStore interface {
	load(key string) (string, error)
	save(key, value string) error
	remove(key string) error
}

type oidcSignIn struct {
	issuer      string
	clientID    string
	http        *http.Client
	store       tokenStore
	listenAddrs []string
	openURL     func(string) error
	stderr      io.Writer
}

type providerMetadata struct {
	Issuer                string `json:"issuer"`
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	JWKSURI               string `json:"jwks_uri"`
}

type idTokenClaims struct {
	Nonce string `json:"nonce"`
	jwt.RegisteredClaims
}

type callbackResult struct {
	code string
	err  error
}

func (s *oidcSignIn) idTokenKey() string      { return s.issuer + "#" + s.clientID + "#id-token" }
func (s *oidcSignIn) refreshTokenKey() string { return s.issuer + "#" + s.clientID + "#refresh-token" }

func (s *oidcSignIn) token(ctx context.Context) (string, time.Time, error) {
	cached, err := s.store.load(s.idTokenKey())
	if err != nil {
		return "", time.Time{}, err
	}
	if expiry, ok := unverifiedExpiry(cached); ok && time.Until(expiry) > idTokenReuseMargin {
		return cached, expiry, nil
	}
	refreshToken, err := s.store.load(s.refreshTokenKey())
	if err != nil {
		return "", time.Time{}, err
	}
	if refreshToken != "" {
		idToken, expiry, err := s.refresh(ctx, refreshToken)
		if err == nil {
			return idToken, expiry, nil
		}
		fmt.Fprintf(s.stderr, "k8flare: the saved session could not be renewed (%v); signing in again\n", err)
	}
	return s.signInWithBrowser(ctx)
}

func (s *oidcSignIn) refresh(ctx context.Context, refreshToken string) (string, time.Time, error) {
	meta, err := s.discover(ctx)
	if err != nil {
		return "", time.Time{}, err
	}
	renewed, err := s.oauthConfig(meta, "").TokenSource(s.oauthContext(ctx), &oauth2.Token{RefreshToken: refreshToken}).Token()
	if err != nil {
		return "", time.Time{}, err
	}
	return s.accept(ctx, meta, renewed, "")
}

func (s *oidcSignIn) signInWithBrowser(ctx context.Context) (string, time.Time, error) {
	meta, err := s.discover(ctx)
	if err != nil {
		return "", time.Time{}, err
	}
	listener, err := s.listen()
	if err != nil {
		return "", time.Time{}, err
	}
	defer listener.Close()
	config := s.oauthConfig(meta, fmt.Sprintf("http://localhost:%d", listener.Addr().(*net.TCPAddr).Port))
	state, nonce, verifier := oauth2.GenerateVerifier(), oauth2.GenerateVerifier(), oauth2.GenerateVerifier()
	authURL := config.AuthCodeURL(state, oauth2.S256ChallengeOption(verifier), oauth2.SetAuthURLParam("nonce", nonce))

	results := make(chan callbackResult, 1)
	server := &http.Server{Handler: callbackHandler(state, results)}
	go server.Serve(listener)
	defer server.Close()

	fmt.Fprintf(s.stderr, "k8flare: sign in at\n  %s\n", authURL)
	if err := s.openURL(authURL); err != nil {
		fmt.Fprintf(s.stderr, "k8flare: could not open a browser (%v); open the address above yourself\n", err)
	}

	ctx, cancel := context.WithTimeout(ctx, browserSignInWindow)
	defer cancel()
	var result callbackResult
	select {
	case result = <-results:
	case <-ctx.Done():
		return "", time.Time{}, fmt.Errorf("sign-in was not completed in the browser: %w", ctx.Err())
	}
	if result.err != nil {
		return "", time.Time{}, result.err
	}
	exchanged, err := config.Exchange(s.oauthContext(ctx), result.code, oauth2.VerifierOption(verifier))
	if err != nil {
		return "", time.Time{}, fmt.Errorf("exchange the authorization code: %w", err)
	}
	return s.accept(ctx, meta, exchanged, nonce)
}

func callbackHandler(state string, results chan<- callbackResult) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if r.URL.Path != "/" || (!query.Has("code") && !query.Has("error")) {
			http.NotFound(w, r)
			return
		}
		result := callbackResult{code: query.Get("code")}
		switch {
		case query.Has("error"):
			result.err = fmt.Errorf("the issuer refused the sign-in: %s %s", query.Get("error"), query.Get("error_description"))
		case query.Get("state") != state:
			result.err = errors.New("the sign-in response carries a state this sign-in did not send")
		}
		select {
		case results <- result:
		default:
		}
		if result.err != nil {
			http.Error(w, "Sign-in failed. Return to the terminal.", http.StatusBadRequest)
			return
		}
		fmt.Fprintln(w, "Signed in. You can close this window.")
	})
}

func (s *oidcSignIn) accept(ctx context.Context, meta *providerMetadata, issued *oauth2.Token, nonce string) (string, time.Time, error) {
	idToken, _ := issued.Extra("id_token").(string)
	if idToken == "" {
		return "", time.Time{}, errors.New("the token response has no id_token")
	}
	expiry, err := s.verify(ctx, meta, idToken, nonce)
	if err != nil {
		return "", time.Time{}, err
	}
	if issued.RefreshToken != "" {
		if err := s.store.save(s.refreshTokenKey(), issued.RefreshToken); err != nil {
			return "", time.Time{}, err
		}
	}
	if err := s.store.save(s.idTokenKey(), idToken); err != nil && !errors.Is(err, keyring.ErrSetDataTooBig) {
		return "", time.Time{}, err
	}
	return idToken, expiry, nil
}

func (s *oidcSignIn) verify(ctx context.Context, meta *providerMetadata, idToken, nonce string) (time.Time, error) {
	claims := &idTokenClaims{}
	_, err := jwt.ParseWithClaims(idToken, claims, func(token *jwt.Token) (any, error) {
		kid, _ := token.Header["kid"].(string)
		return s.signingKey(ctx, meta, kid)
	}, jwt.WithValidMethods([]string{"RS256"}), jwt.WithIssuer(s.issuer), jwt.WithAudience(s.clientID), jwt.WithExpirationRequired())
	if err != nil {
		return time.Time{}, fmt.Errorf("the id_token is not valid: %w", err)
	}
	if nonce != "" && claims.Nonce != nonce {
		return time.Time{}, errors.New("the id_token carries a nonce this sign-in did not send")
	}
	return claims.ExpiresAt.Time, nil
}

func (s *oidcSignIn) signingKey(ctx context.Context, meta *providerMetadata, kid string) (*rsa.PublicKey, error) {
	var set struct {
		Keys []struct {
			Kid string `json:"kid"`
			Kty string `json:"kty"`
			N   string `json:"n"`
			E   string `json:"e"`
		} `json:"keys"`
	}
	if err := s.getJSON(ctx, meta.JWKSURI, &set); err != nil {
		return nil, err
	}
	for _, key := range set.Keys {
		if key.Kid != kid || key.Kty != "RSA" {
			continue
		}
		modulus, err := base64.RawURLEncoding.DecodeString(key.N)
		if err != nil {
			return nil, err
		}
		exponent, err := base64.RawURLEncoding.DecodeString(key.E)
		if err != nil {
			return nil, err
		}
		return &rsa.PublicKey{N: new(big.Int).SetBytes(modulus), E: int(new(big.Int).SetBytes(exponent).Int64())}, nil
	}
	return nil, fmt.Errorf("the issuer publishes no RSA key %q", kid)
}

func (s *oidcSignIn) discover(ctx context.Context) (*providerMetadata, error) {
	meta := &providerMetadata{}
	if err := s.getJSON(ctx, strings.TrimSuffix(s.issuer, "/")+oidcDiscoveryPath, meta); err != nil {
		return nil, err
	}
	if meta.Issuer != s.issuer {
		return nil, fmt.Errorf("the discovery document at %s names issuer %q", s.issuer, meta.Issuer)
	}
	if meta.AuthorizationEndpoint == "" || meta.TokenEndpoint == "" || meta.JWKSURI == "" {
		return nil, fmt.Errorf("the discovery document at %s lacks an endpoint", s.issuer)
	}
	return meta, nil
}

func (s *oidcSignIn) getJSON(ctx context.Context, url string, into any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := s.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	return json.NewDecoder(resp.Body).Decode(into)
}

func (s *oidcSignIn) oauthConfig(meta *providerMetadata, redirectURL string) *oauth2.Config {
	return &oauth2.Config{
		ClientID:    s.clientID,
		RedirectURL: redirectURL,
		Scopes:      signInScopes,
		Endpoint: oauth2.Endpoint{
			AuthURL:   meta.AuthorizationEndpoint,
			TokenURL:  meta.TokenEndpoint,
			AuthStyle: oauth2.AuthStyleInParams,
		},
	}
}

func (s *oidcSignIn) oauthContext(ctx context.Context) context.Context {
	return context.WithValue(ctx, oauth2.HTTPClient, s.http)
}

func (s *oidcSignIn) listen() (net.Listener, error) {
	var errs []error
	for _, addr := range s.listenAddrs {
		listener, err := net.Listen("tcp", addr)
		if err == nil {
			return listener, nil
		}
		errs = append(errs, err)
	}
	return nil, fmt.Errorf("no local port for the sign-in response: %w", errors.Join(errs...))
}

func (s *oidcSignIn) forget() error {
	return errors.Join(s.store.remove(s.idTokenKey()), s.store.remove(s.refreshTokenKey()))
}

func unverifiedExpiry(idToken string) (time.Time, bool) {
	claims := &jwt.RegisteredClaims{}
	if _, _, err := jwt.NewParser().ParseUnverified(idToken, claims); err != nil || claims.ExpiresAt == nil {
		return time.Time{}, false
	}
	return claims.ExpiresAt.Time, true
}

func openBrowser(url string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", url).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	}
	return exec.Command("xdg-open", url).Start()
}
