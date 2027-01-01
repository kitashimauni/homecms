package services

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestProductionPublishPreservesOtherEditsAndIsIdempotent(t *testing.T) {
	r, bare := setupDraftPreviewRepository(t)
	repo := r.RepoPath
	publish := func(path string, deleted bool) ProductionPublishResult {
		t.Helper()
		got, err := publishProduction(context.Background(), r, "token", "one", path, nil, nil, "", deleted, localDraftPush(t, r))
		if err != nil || got.LocalSyncRequired {
			t.Fatalf("publish %s: %+v %v", path, got, err)
		}
		if head := strings.TrimSpace(runGitOutputForDraftTest(t, bare, "rev-parse", "main")); head != got.CommitSHA {
			t.Fatalf("unexpected production head %s, want %s", head, got.CommitSHA)
		}
		return got
	}
	other := filepath.Join(repo, "content", "unrelated.md")
	writeDraftTestFile(t, other, "staged other")
	runGitForDraftTest(t, repo, "add", "content/unrelated.md")
	writeDraftTestFile(t, other, "unstaged other")
	writeDraftTestFile(t, filepath.Join(repo, "second-site", "new.md"), "unpublished")
	writeDraftTestFile(t, filepath.Join(repo, "content", "a1.md"), "unrelated wildcard match")
	before := runGitOutputForDraftTest(t, repo, "status", "--porcelain")
	body := "---\ndraft: true\n---\n![hero](/images/hero.png)\n"
	writeDraftTestFile(t, filepath.Join(repo, "content", "a[1].md"), body)
	writeDraftTestFile(t, filepath.Join(repo, "static", "images", "hero.png"), "hero")
	changes, err := ProductionPublishChanges(context.Background(), r, "a[1].md")
	if err != nil || strings.Join(changes, ",") != "content/a[1].md,static/images/hero.png" {
		t.Fatalf("unexpected preview changes %q: %v", changes, err)
	}
	first := publish("a[1].md", false)
	if got := runGitOutputForDraftTest(t, bare, "show", "main:content/a[1].md"); got != body {
		t.Fatalf("changed front matter: %q", got)
	}
	if got := runGitOutputForDraftTest(t, bare, "show", "main:static/images/hero.png"); got != "hero" {
		t.Fatal("referenced media missing")
	}
	if got := runGitOutputForDraftTest(t, bare, "show", "main:content/unrelated.md"); got != "unrelated initial\n" {
		t.Fatal("unrelated content was published")
	}
	if got := runGitOutputForDraftTest(t, repo, "status", "--porcelain"); got != before {
		t.Fatalf("status changed from %q to %q", before, got)
	}
	if got := runGitOutputForDraftTest(t, repo, "show", ":content/unrelated.md"); got != "staged other" {
		t.Fatal("lost unrelated staging")
	}
	if second := publish("a[1].md", false); !second.AlreadyPublished || first.CommitSHA != second.CommitSHA {
		t.Fatal("duplicate publish created another commit")
	}
	if err := os.Remove(filepath.Join(repo, "content", "selected.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := publishProduction(context.Background(), r, "token", "one", "selected.md", nil, nil, "", false, localDraftPush(t, r)); !errors.Is(err, ErrProductionPublishConflict) {
		t.Fatal("implicit deletion accepted")
	}
	publish("selected.md", true)
	if got := runGitOutputForDraftTest(t, bare, "ls-tree", "main", "--", "content/selected.md"); got != "" {
		t.Fatal("deletion not published")
	}
	if repeated := publish("selected.md", true); !repeated.AlreadyPublished {
		t.Fatal("deletion was not idempotent")
	}
}

func TestProductionPublishRejectsDivergenceAndReportsPartialSuccess(t *testing.T) {
	for _, mode := range []string{"remote ahead", "local ahead", "wrong branch", "protection", "index locked", "lost push response"} {
		t.Run(mode, func(t *testing.T) {
			r, bare := setupDraftPreviewRepository(t)
			repo := r.RepoPath
			if mode == "remote ahead" || mode == "local ahead" {
				runGitForDraftTest(t, repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "other")
				if mode == "remote ahead" {
					runGitForDraftTest(t, repo, "push", "origin", "main")
					runGitForDraftTest(t, repo, "reset", "--soft", "HEAD~1")
				}
			}
			if mode == "wrong branch" {
				runGitForDraftTest(t, repo, "switch", "-c", "other")
			}
			if mode == "protection" {
				runGitForDraftTest(t, bare, "config", "receive.denyCurrentBranch", "refuse")
				runGitForDraftTest(t, bare, "config", "receive.hideRefs", "refs/heads/main")
			}
			writeDraftTestFile(t, filepath.Join(repo, "content", "selected.md"), "edited")
			before := runGitOutputForDraftTest(t, repo, "status", "--porcelain")
			head := runGitOutputForDraftTest(t, bare, "rev-parse", "main")
			remote := func(dir, token string, args ...string) (string, error) {
				out, err := localDraftPush(t, r)(dir, token, args...)
				if args[0] == "push" && err == nil {
					if mode == "index locked" {
						writeDraftTestFile(t, filepath.Join(repo, ".git", "index.lock"), "")
					}
					if mode == "lost push response" {
						return "", errors.New("lost response")
					}
				}
				return out, err
			}
			got, err := publishProduction(context.Background(), r, "token", "one", "selected.md", nil, nil, "", false, remote)
			after := runGitOutputForDraftTest(t, bare, "rev-parse", "main")
			if mode == "index locked" || mode == "lost push response" {
				if err != nil || got.CommitSHA != strings.TrimSpace(after) || got.LocalSyncRequired != (mode == "index locked") {
					t.Fatalf("unconfirmed push: %+v %v", got, err)
				}
				return
			}
			want := ErrProductionPublishConflict
			if mode == "protection" {
				want = ErrProductionPublishPushRejected
			}
			if !errors.Is(err, want) || head != after || before != runGitOutputForDraftTest(t, repo, "status", "--porcelain") {
				t.Fatalf("unsafe publish: %+v %v", got, err)
			}
		})
	}
}

func TestProductionPublishesExactReviewedCommit(t *testing.T) {
	r, bare := setupDraftPreviewRepository(t)
	ctx := context.Background()
	store, err := NewDraftPreviewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	article := filepath.Join(r.RepoPath, "content", "selected.md")
	writeDraftTestFile(t, article, "reviewed")
	remote := localDraftPush(t, r)
	branch, sha, err := commitAndPushDraftPreview(ctx, r, "token", "one", []string{"content/selected.md"}, remote)
	if err != nil {
		t.Fatal(err)
	}
	provider := &fakePreviewProvider{deployment: PreviewDeployment{ID: "deployment-1", Branch: branch, CommitSHA: sha, Status: PreviewDeploymentReady, URL: "https://immutable.example"}}
	state := DraftPreviewState{CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC(), SiteID: r.ID, DraftID: "one", ArticlePath: "selected.md", Paths: []string{"content/selected.md"}, Branch: branch, CommitSHA: sha, DeploymentID: "deployment-1", Status: PreviewDeploymentReady, URL: "https://immutable.example"}
	if err := store.Save(state); err != nil {
		t.Fatal(err)
	}
	publish := func(expected string) (ProductionPublishResult, error) {
		return publishProduction(ctx, r, "token", "one", "selected.md", store, provider, expected, false, remote)
	}
	if _, err := publish(strings.Repeat("0", 40)); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("accepted replaced preview: %v", err)
	}
	writeDraftTestFile(t, article, "later")
	if _, err := publish(sha); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("accepted changed article: %v", err)
	}
	writeDraftTestFile(t, article, "reviewed")
	got, err := publish(sha)
	if err != nil || got.CommitSHA != sha || strings.TrimSpace(runGitOutputForDraftTest(t, bare, "rev-parse", "main")) != sha {
		t.Fatalf("reviewed commit was not published: %+v %v", got, err)
	}
}

func TestProductionSharedMediaChanges(t *testing.T) {
	r, bare := setupDraftPreviewRepository(t)
	repo := r.RepoPath
	image := filepath.Join(repo, "static", "images", "shared.png")
	selected := filepath.Join(repo, "content", "selected.md")
	writeDraftTestFile(t, image, "original")
	writeDraftTestFile(t, selected, "![shared](/images/shared.png)")
	writeDraftTestFile(t, filepath.Join(repo, "content", "unrelated.md"), "![shared](/images/shared.png)")
	runGitForDraftTest(t, repo, "add", ".")
	runGitForDraftTest(t, repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "shared media")
	runGitForDraftTest(t, repo, "push", "origin", "main")
	publish := func() {
		t.Helper()
		result, err := publishProduction(context.Background(), r, "token", "one", "selected.md", nil, nil, "", false, localDraftPush(t, r))
		if err != nil || result.LocalSyncRequired || result.AlreadyPublished {
			t.Fatalf("media change not published: %+v %v", result, err)
		}
	}
	writeDraftTestFile(t, image, "updated")
	publish()
	if got := runGitOutputForDraftTest(t, bare, "show", "main:static/images/shared.png"); got != "updated" {
		t.Fatal("shared image was not updated")
	}
	writeDraftTestFile(t, selected, "no references")
	writeDraftTestFile(t, image, "unrelated edit")
	publish()
	if got := runGitOutputForDraftTest(t, bare, "show", "main:static/images/shared.png"); got != "updated" {
		t.Fatal("image no longer referenced was published")
	}
	writeDraftTestFile(t, selected, "![sole reference](/images/only.png)")
	only := filepath.Join(repo, "static", "images", "only.png")
	writeDraftTestFile(t, only, "remove me")
	publish()
	writeDraftTestFile(t, selected, "removed")
	if err := os.Remove(only); err != nil {
		t.Fatal(err)
	}
	publish()
	if got := runGitOutputForDraftTest(t, bare, "ls-tree", "main", "--", "static/images/only.png"); got != "" {
		t.Fatal("deleted referenced media still present")
	}
}

func TestProductionPublishPlanRejectsChangedSnapshot(t *testing.T) {
	r, bare := setupDraftPreviewRepository(t)
	ctx := context.Background()
	article := filepath.Join(r.RepoPath, "content", "selected.md")
	writeDraftTestFile(t, article, "confirmed")
	paths, tree, diff, err := ProductionPublishPlanDiff(ctx, r, "selected.md")
	if err != nil || len(paths) != 1 || len(tree) != 40 || !strings.Contains(diff, "+confirmed") {
		t.Fatalf("plan: %v %q %v", paths, tree, err)
	}
	head := runGitOutputForDraftTest(t, bare, "rev-parse", "main")
	writeDraftTestFile(t, article, "changed after confirmation")
	_, err = publishProduction(ctx, r, "token", "one", "selected.md", nil, nil, "", false, localDraftPush(t, r), tree)
	if !errors.Is(err, ErrProductionPublishConflict) {
		t.Fatalf("changed snapshot was not rejected: %v", err)
	}
	if got := runGitOutputForDraftTest(t, bare, "rev-parse", "main"); got != head {
		t.Fatal("unconfirmed commit was pushed")
	}
}

func TestProductionPublishBundleExcludesSiblingArticles(t *testing.T) {
	r, bare := setupDraftPreviewRepository(t)
	repo := r.RepoPath
	writeDraftTestFile(t, filepath.Join(repo, "content", "bundle", "index.md"), "![photo](photo.png)")
	writeDraftTestFile(t, filepath.Join(repo, "content", "bundle", "photo.png"), "photo")
	writeDraftTestFile(t, filepath.Join(repo, "content", "bundle", "sibling", "index.md"), "unrelated")
	writeDraftTestFile(t, filepath.Join(repo, "content", "bundle", "sibling", "sibling.png"), "unrelated media")
	paths, tree, err := ProductionPublishPlan(context.Background(), r, "bundle/index.md")
	if err != nil || strings.Join(paths, ",") != "content/bundle/index.md,content/bundle/photo.png" {
		t.Fatalf("unexpected bundle plan: %v %v", paths, err)
	}
	_, err = publishProduction(context.Background(), r, "token", "one", "bundle/index.md", nil, nil, "", false, localDraftPush(t, r), tree)
	if err != nil {
		t.Fatal(err)
	}
	if got := runGitOutputForDraftTest(t, bare, "ls-tree", "-r", "main", "--", "content/bundle/sibling"); got != "" {
		t.Fatal("sibling article was published")
	}
}
