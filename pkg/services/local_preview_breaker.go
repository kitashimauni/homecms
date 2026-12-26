package services

import (
	"context"
	"fmt"
	"log/slog"
	"math/rand"
	"time"
)

const (
	previewStablePeriod = time.Minute
	previewFailureLimit = 6
	previewCooldown     = 5 * time.Minute
)

// Access under manager.mu. Only explicit StopAndReset clears a resource trip.
// A repeated startup failure gets one probe after each cooldown.
type previewBreaker struct {
	failures int
	retryAt  time.Time
	stableAt time.Time
	reason   string
}

func (b *previewBreaker) fail(now, readySince time.Time) {
	if (!readySince.IsZero() && now.Sub(readySince) >= previewStablePeriod) || (!b.stableAt.IsZero() && !now.Before(b.stableAt)) {
		b.failures = 0
	}
	b.stableAt = time.Time{}
	if b.failures < previewFailureLimit {
		b.failures++
	}
	delay := persistentPreviewInitialBackoff
	for i := 1; i < b.failures; i++ {
		delay = nextPreviewBackoff(delay)
	}
	if b.failures >= previewFailureLimit {
		delay = previewCooldown
	}
	// Positive jitter prevents simultaneous retries after a shared failure.
	b.retryAt = now.Add(delay + time.Duration(rand.Int63n(int64(delay/4))))
}

func (m *LocalPreviewManager) blockPreviewLocked(siteID, reason string) {
	b := m.breakers[siteID]
	if b.reason != "" {
		return
	}
	b.reason = reason
	m.breakers[siteID] = b
	if proc := m.processes[siteID]; proc != nil {
		go m.reapBlockedPreview(siteID, proc)
	}
}

func (m *LocalPreviewManager) recordPreviewFailure(siteID string, readySince time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	b := m.breakers[siteID]
	// Supervisor errors may already have been counted by the startup path.
	if b.reason != "" || now.Before(b.retryAt) {
		return
	}
	b.fail(now, readySince)
	m.breakers[siteID] = b
}

func (m *LocalPreviewManager) previewBlocked(siteID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	b := m.breakers[siteID]
	if b.reason != "" {
		return fmt.Errorf("local preview suspended: %s (Stop to reset)", b.reason)
	}
	if time.Now().Before(b.retryAt) {
		return fmt.Errorf("local preview retry delayed until %s after %d failures", b.retryAt.Format(time.RFC3339), b.failures)
	}
	return nil
}

// PreviewBreakerStatus exposes only fixed resource reasons and retry counters.
// Generator output or article content must never be included here.
type PreviewBreakerStatus struct {
	Failures int       `json:"failures"`
	RetryAt  time.Time `json:"retry_at"`
	Reason   string    `json:"reason"`
	Blocked  bool      `json:"blocked"`
}

func (m *LocalPreviewManager) PreviewBreakerStatus(siteID string) PreviewBreakerStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	b := m.breakers[siteID]
	if b.reason == "" && !b.stableAt.IsZero() && !time.Now().Before(b.stableAt) {
		return PreviewBreakerStatus{}
	}
	return PreviewBreakerStatus{
		Failures: b.failures,
		RetryAt:  b.retryAt,
		Reason:   b.reason,
		Blocked:  b.reason != "" || time.Now().Before(b.retryAt),
	}
}

// One worker per resource trip, including non-persistent sites. Wait may have
// reaped the wrapper, failed to kill its children, or not fired at all when
// signalling failed. Retry only termination, never RestartRuntime.
func (m *LocalPreviewManager) reapBlockedPreview(siteID string, owner *managedLocalPreviewProcess) {
	for delay := persistentPreviewInitialBackoff; ; delay = nextPreviewBackoff(delay) {
		select {
		case <-owner.cleanupDone:
			return
		case <-time.After(delay):
		}
		lock := m.siteLock(siteID)
		lock.Lock()
		if m.isShuttingDown() || m.process(siteID) != owner || m.PreviewBreakerStatus(siteID).Reason == "" {
			lock.Unlock()
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), DefaultLocalPreviewStopTimeout)
		err := m.stopLocked(ctx, siteID)
		cancel()
		lock.Unlock()
		if err == nil {
			return
		}
		slog.Warn("Retrying blocked preview tree cleanup", "site", siteID, "error", err)
	}
}
