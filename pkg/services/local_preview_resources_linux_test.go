package services

import (
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestPreviewStatWithUnusualCommandName(t *testing.T) {
	task, ticks, rss, ok := parsePreviewStat("42", "42 (node ) worker) S 1 27 1 0 0 0 0 0 0 0 14 15 0 0 0 0 0 0 22 0 24")
	if !ok || task.group != 27 || task.started != "22" || ticks != 29 || rss != uint64(24*os.Getpagesize()) {
		t.Fatalf("unexpected stat: %+v %d %d", task, ticks, rss)
	}
	if _, _, _, ok := parsePreviewStat("42", "42 (node) S 1"); ok {
		t.Fatal("accepted truncated stat")
	}
}

func TestPreviewPressure(t *testing.T) {
	var pressure previewPressure
	limits := previewBudget{cpu: 200, totalCPU: 250, rss: 200, totalRSS: 250}
	now := time.Now()
	usage := map[string]PreviewUsage{
		"a": {PID: 1, CPUPercent: 150, RSSBytes: 100},
		"b": {PID: 2, CPUPercent: 110, RSSBytes: 110},
	}
	check := func(after time.Duration, want string) {
		t.Helper()
		if site, reason := pressure.exceeded(now.Add(after), usage, limits); site != want {
			t.Fatalf("after %s: stopped %q (%s), want %q", after, site, reason, want)
		}
	}
	check(0, "")
	check(29*time.Second, "")
	check(30*time.Second, "a")
	delete(usage, "b")
	usage["a"] = PreviewUsage{PID: 1, CPUPercent: 210}
	check(31*time.Second, "")
	usage["a"] = PreviewUsage{PID: 3, CPUPercent: 210}
	check(61*time.Second, "") // replacement never inherits per-group pressure
	check(91*time.Second, "a")
	usage["a"] = PreviewUsage{PID: 3, RSSBytes: 200}
	check(92*time.Second, "a")
	usage["a"] = PreviewUsage{PID: 3, RSSBytes: 110}
	usage["b"] = PreviewUsage{PID: 4, RSSBytes: 145}
	check(93*time.Second, "b")
}

func TestPreviewMonitorTripsOnlyOwnedGroup(t *testing.T) {
	t.Setenv("HOMECMS_LOCAL_PREVIEW_RSS_MIB", "1")
	cmd := exec.Command("sh", "-c", "sleep 15 & sleep 15 & wait")
	configureLocalPreviewCommand(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	m := NewLocalPreviewManager(nil)
	p := &managedLocalPreviewProcess{cmd: cmd, done: make(chan struct{})}
	m.setProcess("test", p)
	defer m.setProcess("test", nil)
	go func() {
		_ = cmd.Wait()
		close(p.done)
	}()
	m.watchPreviewResources()
	select {
	case <-p.done:
	case <-time.After(6 * time.Second):
		_ = signalLocalPreviewProcess(cmd, nil, true)
		t.Fatal("preview group survived memory budget")
	}
	if m.previewBlocked("test") == nil || m.previewBlocked("other") != nil {
		t.Fatal("expected an isolated resource breaker")
	}
	if u := m.PreviewResourceStatus("test"); u.Processes < 3 || u.RSSBytes < 1<<20 {
		t.Fatalf("missing descendants: %+v", u)
	}
}
