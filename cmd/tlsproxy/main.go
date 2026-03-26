package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"flag"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

func main() {
	listen := flag.String("listen", ":6443", "TLS listen address")
	backend := flag.String("backend", "http://localhost:18810", "Backend URL")
	token := flag.String("token", "k3s-on-cloudflare-token", "Shared auth token")
	flag.Parse()

	// Fetch client CA for verifying kubelet TLS client certificates.
	clientCAPEM := fetchWithAuth(*backend+"/v1-k3s/client-ca.crt", *token)

	// Fetch server TLS cert+key (separated by "---KEY---\n").
	tlsData := fetchWithAuth(*backend+"/v1-k3s/tls-cert", *token)
	certPEM, keyPEM := splitCertKey(tlsData)

	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		log.Fatalf("parse server cert/key: %v", err)
	}

	caPool := x509.NewCertPool()
	if !caPool.AppendCertsFromPEM(clientCAPEM) {
		log.Fatal("failed to parse client CA certificate")
	}

	tlsConfig := &tls.Config{
		Certificates: []tls.Certificate{cert},
		ClientCAs:    caPool,
		ClientAuth:   tls.VerifyClientCertIfGiven,
	}

	backendURL, err := url.Parse(*backend)
	if err != nil {
		log.Fatalf("parse backend URL: %v", err)
	}

	proxy := httputil.NewSingleHostReverseProxy(backendURL)
	originalDirector := proxy.Director
	proxy.Director = func(r *http.Request) {
		originalDirector(r)
		// Ensure Host header matches backend (required for Cloudflare routing)
		r.Host = backendURL.Host
		if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
			peer := r.TLS.PeerCertificates[0]
			r.Header.Set("X-Remote-User", peer.Subject.CommonName)
			r.Header.Set("X-Remote-Group", strings.Join(peer.Subject.Organization, ","))
		}
		r.Header.Set("Authorization", "Bearer "+*token)
	}

	server := &http.Server{
		Addr:      *listen,
		Handler:   proxy,
		TLSConfig: tlsConfig,
	}
	log.Printf("TLS proxy listening on %s -> %s", *listen, *backend)
	log.Fatal(server.ListenAndServeTLS("", ""))
}

// fetchWithAuth performs a GET request with Basic Auth (node:<token>).
func fetchWithAuth(reqURL, token string) []byte {
	req, err := http.NewRequest("GET", reqURL, nil)
	if err != nil {
		log.Fatalf("create request %s: %v", reqURL, err)
	}
	req.SetBasicAuth("node", token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatalf("fetch %s: %v", reqURL, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		log.Fatalf("fetch %s: status %d", reqURL, resp.StatusCode)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		log.Fatalf("read %s: %v", reqURL, err)
	}
	return data
}

// splitCertKey splits the combined cert+key data on the "---KEY---\n" delimiter.
func splitCertKey(data []byte) (certPEM, keyPEM []byte) {
	parts := strings.SplitN(string(data), "---KEY---\n", 2)
	if len(parts) != 2 {
		log.Fatal("tls-cert response missing ---KEY--- delimiter")
	}
	certPEM = []byte(parts[0])
	keyPEM = []byte(parts[1])

	// Validate that the PEM blocks are parseable.
	if block, _ := pem.Decode(certPEM); block == nil {
		log.Fatal("failed to decode certificate PEM")
	}
	if block, _ := pem.Decode(keyPEM); block == nil {
		log.Fatal("failed to decode key PEM")
	}

	return certPEM, keyPEM
}
