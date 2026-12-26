package services

import (
	"context"
	"errors"
	"hugo-cms/pkg/config"
	"os/exec"
	"testing"
	"time"
)

func TestPreviewBreakerBackoffAfterShortRunsAndCooldown(t *testing.T) {
	var b previewBreaker
	finished := time.Now().Add(2 * time.Minute)
	for attempt := 1; attempt <= previewFailureLimit+1; attempt++ {
		b.fail(finished, finished.Add(-time.Second))
		minimum := persistentPreviewInitialBackoff << (attempt - 1)
		if attempt >= previewFailureLimit {
			minimum = previewCooldown
		}
		if delay := b.retryAt.Sub(finished); delay < minimum || delay > minimum+minimum/4 {
			t.Fatalf("attempt %d delay %v outside jitter bounds", attempt, delay)
		}
		finished = b.retryAt.Add(2 * time.Minute)
	}
	b.fail(finished, finished.Add(-previewStablePeriod))
	if b.failures != 1 {
		t.Fatalf("stable runtime retained previous failures: %d", b.failures)
	}
}

func TestPreviewBreakerSharedByRefreshAndIngress(t *testing.T) {
	manager, site := newTestLocalPreviewManager(t)
	manager.startAttempts = 1
	attempts := 0
	manager.commandFactory = func(context.Context, config.SiteRuntime, int, string) (*exec.Cmd, error) {
		attempts++
		return nil, errors.New("injected startup failure")
	}
	if _, err := manager.EnsureReady(site); err == nil {
		t.Fatal("expected startup failure")
	}
	if !manager.PreviewBreakerStatus(site.ID).Blocked {
		t.Fatal("failed startup did not enter backoff")
	}
	if err := manager.RestartRuntime(context.Background(), config.NewSiteRuntime(site)); err == nil || attempts != 1 {
		t.Fatal("refresh bypassed backoff")
	}
	manager.mu.Lock()
	manager.blockPreviewLocked(site.ID, "memory")
	manager.mu.Unlock()
	if _, err := manager.EnsureReady(site); err == nil || attempts != 1 {
		t.Fatal("ingress bypassed resource stop")
	}
	if err := manager.Stop(context.Background(), site.ID); err != nil {
		t.Fatal(err)
	}
	if manager.PreviewBreakerStatus(site.ID).Blocked {
		t.Fatal("explicit stop did not reset breaker")
	}
}

func TestPreviewStartGateHonorsCancellation(t *testing.T) {
	manager, site := newTestLocalPreviewManager(t)
	manager.startGate <- struct{}{}
	defer func() { <-manager.startGate }()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cancel()
	if _, err := manager.ensureReadyRuntimeContext(ctx, config.NewSiteRuntime(site)); !errors.Is(err, context.Canceled) {
		t.Fatalf("waiting for startup with canceled context: %v", err)
	}
}
