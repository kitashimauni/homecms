package services

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestPreviewWriterSlowInvalidationIsSiteScoped(t *testing.T) {
	f := newLocalPreviewWorkspaceFixture(t)
	started, release := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, _, _, err := f.Manager.UpdateWithBeforeWrite(f.Runtime, "one.md", 1, []byte("slow"), func() error {
			close(started)
			<-release
			return nil
		})
		done <- err
	}()
	select {
	case <-started:
		defer func() {
			close(release)
			if err := <-done; err != nil {
				t.Error(err)
			}
		}()
	case err := <-done:
		t.Fatalf("unexpected return: %v", err)
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("did not reach invalidation")
	}

	other := make(chan error, 1)
	go func() {
		runtime := f.Runtime
		runtime.ID = "another-site"
		_, _, _, err := f.Manager.Update(runtime, "one.md", 1, []byte("fast"))
		lease, _, _, _ := f.Manager.AcquireIngress(runtime.ID)
		lease.Release()
		other <- err
	}()
	select {
	case err := <-other:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("unrelated site blocked behind invalidation")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, _, err := f.Manager.UpdateFromClient(ctx, "tab", f.Runtime, "one.md", 2, []byte("obsolete"), nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled writer: %v", err)
	}
}

func TestPreviewWriterOrdersOnlySameClient(t *testing.T) {
	f := newLocalPreviewWorkspaceFixture(t)
	update := func(id string, seq uint64, text string) (LocalPreviewWorkspace, bool, error) {
		ws, _, applied, err := f.Manager.UpdateFromClient(context.Background(), id, f.Runtime, "one.md", seq, []byte(text), nil)
		return ws, applied, err
	}
	if _, applied, err := update("A", 10, "first"); err != nil || !applied {
		t.Fatalf("initial update: applied=%v err=%v", applied, err)
	}
	if _, applied, err := update("A", 12, "first"); err != nil || applied {
		t.Fatalf("no-op: applied=%v err=%v", applied, err)
	}
	ws, applied, err := update("B", 1, "second")
	if err != nil || !applied || ws.Revision != 2 {
		t.Fatalf("independent client: %#v err=%v", ws, err)
	}
	if _, _, err := update("A", 11, "obsolete"); !errors.Is(err, ErrLocalPreviewStaleUpdate) {
		t.Fatalf("late update: %v", err)
	}
	assertWorkspaceFileContent(t, filepath.Join(ws.ContentDir, "one.md"), "second")
}
