package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/yetone/magpie/internal/gateway"
)

func TestGeminiNativeProviderRoute(t *testing.T) {
	var gotPath, gotQuery, gotAuth, gotGoogKey string
	e := engine{
		token: strings.Repeat("a", 32),
		gateway: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotPath = r.URL.Path
			gotQuery = r.URL.RawQuery
			gotAuth = r.Header.Get("Authorization")
			gotGoogKey = r.Header.Get("x-goog-api-key")
			w.WriteHeader(http.StatusOK)
		}),
	}

	// Rejects missing auth on Gemini route.
	req := httptest.NewRequest(http.MethodPost, "/provider/antigravity/v1beta/models/gemini-2.5-pro:generateContent", strings.NewReader(`{}`))
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", rec.Code)
	}

	// Rejects x-goog-api-key on /manage/* routes.
	req = httptest.NewRequest(http.MethodPost, "/manage/types", strings.NewReader(`{}`))
	req.Header.Set("x-goog-api-key", e.token)
	rec = httptest.NewRecorder()
	e.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on /manage/ with x-goog-api-key, got %d", rec.Code)
	}

	// Rejects path traversal / multi-segment model calls.
	for _, bad := range []string{
		"/provider/antigravity/v1beta/models/other/gemini-2.5-pro:generateContent",
		"/provider/antigravity/v1beta/models/..:generateContent",
		"/provider/antigravity/v1beta/models/gemini-2.5-pro",
	} {
		req = httptest.NewRequest(http.MethodPost, bad, strings.NewReader(`{}`))
		req.Header.Set("x-goog-api-key", e.token)
		rec = httptest.NewRecorder()
		e.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", bad, rec.Code)
		}
	}

	// Rewrites valid Gemini native call, strips x-goog-api-key and ?key=, keeps ?alt=sse.
	req = httptest.NewRequest(
		http.MethodPost,
		"/provider/antigravity/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=client-key",
		strings.NewReader(`{"contents":[]}`),
	)
	req.Header.Set("x-goog-api-key", e.token)
	rec = httptest.NewRecorder()
	e.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if gotPath != "/v1beta/models/antigravity/gemini-2.5-pro:streamGenerateContent" {
		t.Fatalf("unexpected rewritten path: %s", gotPath)
	}
	if gotQuery != "alt=sse" {
		t.Fatalf("unexpected query: %s", gotQuery)
	}
	if gotGoogKey != "" {
		t.Fatalf("expected x-goog-api-key stripped, got %q", gotGoogKey)
	}
	if gotAuth != "Bearer "+gateway.Token {
		t.Fatalf("expected internal gateway bearer auth")
	}
}
