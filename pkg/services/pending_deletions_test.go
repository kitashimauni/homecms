package services

import (
	"context"
	"errors"
	"hugo-cms/pkg/config"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestPendingDeletionsPersistUntilPublishedOrRestored(t *testing.T) {
	runtime, bare := setupDraftPreviewRepository(t)
	runtime.PublishMode = config.PublishModeDirect
	repo := runtime.RepoPath
	ctx := context.Background()
	article := filepath.Join(repo, "content", "selected.md")
	if err := os.Remove(article); err != nil {
		t.Fatal(err)
	}
	check := func(want []string) {
		t.Helper()
		got, err := PendingArticleDeletionsForRuntime(ctx, runtime)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("pending = %v, %v; want %v", got, err, want)
		}
	}
	check([]string{"selected.md"})
	paths, tree, _, err := ProductionPublishPlanDiff(ctx, runtime, "selected.md")
	if err != nil || !reflect.DeepEqual(paths, []string{"content/selected.md"}) {
		t.Fatalf("plan %v %v", paths, err)
	}
	// A cancelled confirmation is only a plan; discovery must still find it.
	check([]string{"selected.md"})
	// Simulate a remote rejection. HEAD and the pending list remain unchanged.
	push := localDraftPush(t, runtime)
	reject := func(directory, token string, args ...string) (string, error) {
		if len(args) != 0 && args[0] == "push" {
			return "", errors.New("rejected")
		}
		return push(directory, token, args...)
	}
	result, err := publishProduction(ctx, runtime, "token", "pending-delete", "selected.md", nil, nil, "", true, reject, tree)
	if !errors.Is(err, ErrProductionPublishPushRejected) || result.CommitSHA != "" {
		t.Fatalf("failed push: %+v %v", result, err)
	}
	check([]string{"selected.md"})
	// Reconstruct a runtime as another browser/site session would. No browser
	// state is required to discover and retry the same pending deletion.
	runtime = config.NewSiteRuntime(runtime.SiteConfig())
	// Global Git settings in the new runtime may vary in unit tests.
	runtime.GitBranch, runtime.GitRemote = "main", "origin"
	runtime.GitUserName, runtime.GitUserEmail = "Test", "test@example.com"
	check([]string{"selected.md"})
	result, err = publishProduction(ctx, runtime, "token", "pending-delete", "selected.md", nil, nil, "", true, push, tree)
	if err != nil || result.LocalSyncRequired {
		t.Fatalf("retry: %+v %v", result, err)
	}
	check([]string{})
	if got := runGitOutputForDraftTest(t, bare, "ls-tree", "-r", "--name-only", "main", "--", "content"); got != "content/unrelated.md\n" {
		t.Fatalf("remote unexpected files: %s", got)
	}
}

func TestRestorePendingDeletionPreservesOtherIndexEntries(t *testing.T) {
	runtime, _ := setupDraftPreviewRepository(t)
	runtime.PublishMode = config.PublishModeDirect
	repo := runtime.RepoPath
	article := filepath.Join(repo, "content", "selected.md")
	other := filepath.Join(repo, "content", "unrelated.md")
	writeDraftTestFile(t, other, "unrelated staged edit")
	runGitForDraftTest(t, repo, "add", "content/unrelated.md")
	runGitForDraftTest(t, repo, "rm", "content/selected.md")
	restore := func() (ArticleResetResult, error) {
		unlock := LockRepositoryOperation(runtime)
		defer unlock()
		return RestorePendingDeletionForRuntime(runtime, "selected.md")
	}
	if got, err := PendingArticleDeletionsForRuntime(context.Background(), runtime); err != nil || !reflect.DeepEqual(got, []string{"selected.md"}) {
		t.Fatalf("staged pending = %v, %v", got, err)
	}
	if result, err := restore(); err != nil || !result.HeadExists {
		t.Fatalf("restore: %+v %v", result, err)
	}
	content, err := os.ReadFile(article)
	if err != nil || string(content) != "selected initial\n" {
		t.Fatalf("restored content: %q %v", content, err)
	}
	if staged := runGitOutputForDraftTest(t, repo, "diff", "--cached", "--name-only"); staged != "content/unrelated.md\n" {
		t.Fatalf("unexpected staged paths: %q", staged)
	}
	writeDraftTestFile(t, article, "another client recreated")
	if _, err := restore(); !errors.Is(err, ErrPendingDeletionChanged) {
		t.Fatalf("unexpected restore result: %v", err)
	}
	content, err = os.ReadFile(article)
	if err != nil || string(content) != "another client recreated" {
		t.Fatalf("recreated article overwritten: %q %v", content, err)
	}
	runtime.PublishMode = config.PublishModePullRequest
	if got, err := PendingArticleDeletionsForRuntime(context.Background(), runtime); err != nil || len(got) != 0 {
		t.Fatalf("legacy site unexpectedly returned pending paths: %v %v", got, err)
	}
}
