package services

import (
	"context"
	"errors"
	"hugo-cms/pkg/config"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestConfirmedPreviewPublishRejectsReplacedDeployment(t *testing.T) {
	runtime, remotePath := setupDraftPreviewRepository(t)
	ctx := context.Background()
	article := filepath.Join(runtime.RepoPath, "content", "selected.md")
	store, err := NewDraftPreviewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	provider := &fakePreviewProvider{}
	const draftID = "draft-two-clients"
	updateClient := func(content string) string {
		t.Helper()
		writeDraftTestFile(t, article, content+"\n")
		branch, sha, err := commitAndPushDraftPreview(ctx, runtime, "token", draftID, []string{"content/selected.md"}, localDraftPush(t, runtime))
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		state := DraftPreviewState{SiteID: runtime.ID, DraftID: draftID, ArticlePath: "selected.md", Paths: []string{"content/selected.md"}, Branch: branch, CommitSHA: sha, DeploymentID: "deployment", Status: PreviewDeploymentReady, URL: "https://immutable.example", CreatedAt: now, UpdatedAt: now}
		if err := store.Save(state); err != nil {
			t.Fatal(err)
		}
		provider.deployment = PreviewDeployment{ID: state.DeploymentID, Branch: branch, CommitSHA: sha, Status: PreviewDeploymentReady, URL: state.URL}
		return sha
	}
	shaA := updateClient("reviewed A")
	paths, treeA, diffA, err := DraftPreviewPublishPlan(ctx, runtime, draftID, "selected.md", shaA, store, provider)
	if err != nil || strings.Join(paths, ",") != "content/selected.md" || !strings.Contains(diffA, "+reviewed A") || len(treeA) != 40 {
		t.Fatalf("plan A: paths=%v tree=%q diff=%q error=%v", paths, treeA, diffA, err)
	}
	// Client B replaces the reviewed deployment while client A's dialog is open.
	shaB := updateClient("reviewed B")
	remoteCalls, createCalls := 0, 0
	remoteHead := func(_ context.Context, _ config.SiteRuntime, _, branch string) (string, error) {
		remoteCalls++
		return strings.TrimSpace(runGitOutputForDraftTest(t, remotePath, "rev-parse", "refs/heads/"+branch)), nil
	}
	createPR := func(_ context.Context, _ config.SiteRuntime, _ string, state DraftPreviewState) (string, error) {
		createCalls++
		if state.CommitSHA != shaB {
			t.Fatalf("created PR from unexpected commit %q", state.CommitSHA)
		}
		return "https://github.com/example/site/pull/1", nil
	}
	publish := func(expected ...string) (string, error) {
		return publishDraftPreview(ctx, runtime, "token", draftID, "selected.md", store, provider, remoteHead, createPR, expected...)
	}
	if _, err := publish(shaA, treeA); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("stale reviewed A publish error = %v", err)
	}
	provider.statusErr = errors.New("provider unavailable")
	if _, err := publish(shaA, treeA); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("stale reviewed A with unavailable provider = %v", err)
	}
	if _, _, _, err := DraftPreviewPublishPlan(ctx, runtime, draftID, "selected.md", shaA, store, provider); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("stale plan error = %v", err)
	}
	provider.statusErr = nil
	if _, err := publish(shaB, treeA); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("mismatched tree publish error = %v", err)
	}
	if remoteCalls != 0 || createCalls != 0 {
		t.Fatalf("stale confirmations reached remote/PR creation: %d/%d", remoteCalls, createCalls)
	}

	_, treeB, diffB, err := DraftPreviewPublishPlan(ctx, runtime, draftID, "selected.md", shaB, store, provider)
	if err != nil || treeB == treeA || !strings.Contains(diffB, "+reviewed B") {
		t.Fatalf("plan B tree=%q diff=%q error=%v", treeB, diffB, err)
	}
	if url, err := publish(shaB, treeB); err != nil || url == "" {
		t.Fatalf("confirmed B publish url=%q err=%v", url, err)
	}
	if remoteCalls != 2 || createCalls != 1 {
		t.Fatalf("confirmed publish remote/PR calls = %d/%d", remoteCalls, createCalls)
	}
	// Older clients do not send a confirmation SHA/tree.
	if _, err := publish(); err != nil {
		t.Fatalf("legacy publish rejected: %v", err)
	}
}

func TestArticlePublishPlanBindsPRToCurrentTree(t *testing.T) {
	runtime, remotePath := setupDraftPreviewRepository(t)
	ctx := context.Background()
	repo := runtime.RepoPath
	article := filepath.Join(repo, "content", "selected.md")
	image := filepath.Join(repo, "static", "images", "hero.png")
	writeDraftTestFile(t, article, "---\ndraft: false\n---\n![hero](/images/hero.png)\n")
	writeDraftTestFile(t, image, "first image")
	writeDraftTestFile(t, filepath.Join(repo, "content", "unrelated.md"), "unpublished unrelated staged content")
	runGitForDraftTest(t, repo, "add", "content/unrelated.md")
	before := runGitOutputForDraftTest(t, repo, "status", "--porcelain")

	paths, tree, diff, err := ArticlePublishPlan(ctx, runtime, "selected.md")
	if err != nil || strings.Join(paths, ",") != "content/selected.md,static/images/hero.png" || !strings.Contains(diff, "+![hero]") || strings.Contains(diff, "unpublished unrelated") || len(tree) != 40 {
		t.Fatalf("unexpected plan: paths=%q tree=%q diff=%q err=%v", paths, tree, diff, err)
	}
	if got := runGitOutputForDraftTest(t, repo, "status", "--porcelain"); got != before {
		t.Fatalf("plan changed working tree/index: before=%q after=%q", before, got)
	}
	pushCalls, remoteCalls, createCalls := 0, 0, 0
	push := func(directory, token string, args ...string) (string, error) {
		pushCalls++
		return localDraftPush(t, runtime)(directory, token, args...)
	}
	remoteHead := func(_ context.Context, _ config.SiteRuntime, _, branch string) (string, error) {
		remoteCalls++
		return strings.TrimSpace(runGitOutputForDraftTest(t, remotePath, "rev-parse", "refs/heads/"+branch)), nil
	}
	var published DraftPreviewState
	createPR := func(_ context.Context, _ config.SiteRuntime, _ string, state DraftPreviewState) (string, error) {
		createCalls++
		published = state
		return "https://github.com/example/site/pull/1", nil
	}
	publish := func(expected string) (string, error) {
		// Confirmed requests derive scope under the repository lock.
		return publishArticle(ctx, runtime, "token", "draft-confirmed", "selected.md", nil, push, remoteHead, createPR, expected)
	}
	writeDraftTestFile(t, image, "updated image")
	if _, err := publish(tree); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("changed media was not rejected: %v", err)
	}
	if pushCalls != 0 || remoteCalls != 0 || createCalls != 0 {
		t.Fatal("stale plan moved a branch or created a PR")
	}
	if _, exists, err := localDraftCommit(ctx, runtime, previewBranchPrefix+"draft-confirmed"); err != nil || exists {
		t.Fatalf("stale plan modified local draft ref: exists=%v err=%v", exists, err)
	}
	if got := runGitOutputForDraftTest(t, remotePath, "for-each-ref", "--format=%(refname)", "refs/heads/"+previewBranchPrefix+"draft-confirmed"); got != "" {
		t.Fatalf("stale plan modified remote draft ref: %q", got)
	}
	_, tree2, _, err := ArticlePublishPlan(ctx, runtime, "selected.md")
	if err != nil || tree == tree2 {
		t.Fatalf("fresh plan tree=%q error=%v", tree2, err)
	}
	if url, err := publish(tree2); err != nil || url == "" {
		t.Fatalf("confirmed PR url=%q error=%v", url, err)
	}
	if pushCalls != 1 || remoteCalls != 2 || createCalls != 1 {
		t.Fatalf("confirmed PR calls: push=%d remote=%d create=%d", pushCalls, remoteCalls, createCalls)
	}
	if got := runGitOutputForDraftTest(t, remotePath, "show", published.CommitSHA+":static/images/hero.png"); got != "updated image" {
		t.Fatalf("incorrect published media: %q", got)
	}
	if got := runGitOutputForDraftTest(t, remotePath, "show", published.CommitSHA+":content/unrelated.md"); got != "unrelated initial\n" {
		t.Fatalf("unrelated staged changes published: %q", got)
	}
	if got := runGitOutputForDraftTest(t, repo, "status", "--porcelain"); got != before {
		t.Fatalf("publish changed real index/working tree: before=%q after=%q", before, got)
	}
	if err := os.Remove(article); err != nil {
		t.Fatal(err)
	}
	if _, err := publish(tree2); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("confirmed current-source PR allowed missing article: %v", err)
	}
	if pushCalls != 1 || createCalls != 1 {
		t.Fatal("missing article created/pushed a PR")
	}
}

func TestArticlePublishPlanMatchesLegacyBundleScope(t *testing.T) {
	runtime, _ := setupDraftPreviewRepository(t)
	repo := runtime.RepoPath
	writeDraftTestFile(t, filepath.Join(repo, "content", "bundle", "index.md"), "bundle")
	writeDraftTestFile(t, filepath.Join(repo, "content", "bundle", "photo.png"), "photo")
	writeDraftTestFile(t, filepath.Join(repo, "content", "another.md"), "unrelated")
	paths, tree, diff, err := ArticlePublishPlan(context.Background(), runtime, "bundle/index.md")
	if err != nil || strings.Join(paths, ",") != "content/bundle/index.md,content/bundle/photo.png" || len(tree) != 40 || strings.Contains(diff, "another.md") {
		t.Fatalf("bundle plan: paths=%v tree=%q diff=%q error=%v", paths, tree, diff, err)
	}
}

func TestDirectPreviewPlanAcceptsReviewedDeletionButRejectsAdvancedBase(t *testing.T) {
	runtime, _ := setupDraftPreviewRepository(t)
	runtime.PublishMode = config.PublishModeDirect
	ctx := context.Background()
	repo := runtime.RepoPath
	article := filepath.Join(repo, "content", "selected.md")
	image := filepath.Join(repo, "static", "images", "hero.png")
	writeDraftTestFile(t, article, "![hero](/images/hero.png)\n")
	writeDraftTestFile(t, image, "first image")
	runGitForDraftTest(t, repo, "add", "content/selected.md", "static/images/hero.png")
	runGitForDraftTest(t, repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial media")
	writeDraftTestFile(t, article, "Removed image.\n")
	if err := os.Remove(image); err != nil {
		t.Fatal(err)
	}
	const draftID = "reviewed-removal"
	paths := []string{"content/selected.md", "static/images/hero.png"}
	branch, sha, err := commitAndPushDraftPreview(ctx, runtime, "token", draftID, paths, localDraftPush(t, runtime))
	if err != nil {
		t.Fatal(err)
	}
	store, err := NewDraftPreviewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	state := DraftPreviewState{SiteID: runtime.ID, DraftID: draftID, ArticlePath: "selected.md", Paths: paths, Branch: branch, CommitSHA: sha, DeploymentID: "deployment", Status: PreviewDeploymentReady, URL: "https://immutable.example", CreatedAt: now, UpdatedAt: now}
	if err := store.Save(state); err != nil {
		t.Fatal(err)
	}
	provider := &fakePreviewProvider{deployment: PreviewDeployment{ID: state.DeploymentID, Branch: branch, CommitSHA: sha, Status: PreviewDeploymentReady, URL: state.URL}}
	changed, tree, diff, err := DraftPreviewPublishPlan(ctx, runtime, draftID, "selected.md", sha, store, provider)
	if err != nil || strings.Join(changed, ",") != "content/selected.md,static/images/hero.png" || len(tree) != 40 || !strings.Contains(diff, "deleted file") {
		t.Fatalf("reviewed deletion plan paths=%v tree=%q diff=%q err=%v", changed, tree, diff, err)
	}
	// Even an empty commit advances production and invalidates the preview
	// parent relationship, although the calculated target tree is unchanged.
	runGitForDraftTest(t, repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "advance production")
	if _, _, _, err := DraftPreviewPublishPlan(ctx, runtime, draftID, "selected.md", sha, store, provider); !errors.Is(err, ErrDraftPreviewStale) {
		t.Fatalf("advanced base accepted: %v", err)
	}
}
