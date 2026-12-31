package services

import (
	"context"
	"fmt"
	"hugo-cms/pkg/config"
	"os"
	"path/filepath"
	"strings"
)

// ArticlePublishPlan uses the same base, scope, and temporary tree as
// PublishArticle. It never moves a ref or modifies the real Git index.
func ArticlePublishPlan(ctx context.Context, runtime config.SiteRuntime, requestedArticlePath string) ([]string, string, string, error) {
	unlock := LockRepositoryOperation(runtime)
	defer unlock()
	ctx, cancel := context.WithTimeout(ctx, config.GitCommandTimeout)
	defer cancel()

	articlePath, err := normalizeDraftArticlePath(runtime, requestedArticlePath)
	if err != nil {
		return nil, "", "", err
	}
	if err := validatePublishArticleExists(runtime, articlePath); err != nil {
		return nil, "", "", err
	}
	paths, err := DraftArticlePathsForRuntime(runtime, articlePath)
	if err != nil {
		return nil, "", "", err
	}
	paths, err = validateDraftPaths(runtime.RepoPath, paths)
	if err != nil {
		return nil, "", "", err
	}
	base, err := productionBaseCommit(ctx, runtime)
	if err != nil {
		return nil, "", "", err
	}
	tree, err := productionTree(ctx, runtime.RepoPath, base, paths)
	if err != nil {
		return nil, "", "", err
	}
	return draftPublishDiff(ctx, runtime, base, tree)
}

// DraftArticlePathsForRuntime preserves the existing PR/deployment preview
// scope. Confirmed publication calls this while holding the repository lock.
func DraftArticlePathsForRuntime(runtime config.SiteRuntime, requestedArticlePath string) ([]string, error) {
	articlePath, err := normalizeDraftArticlePath(runtime, requestedArticlePath)
	if err != nil {
		return nil, err
	}
	paths := []string{draftArticleRepoPath(runtime, articlePath)}
	base := strings.ToLower(filepath.Base(articlePath))
	if base == "index.md" || base == "_index.md" {
		return paths, nil
	}
	content, err := os.ReadFile(SafeJoin(runtime.RepoPath, runtime.ContentDir, articlePath))
	if err != nil {
		return nil, fmt.Errorf("article must be saved before deployment preview")
	}
	_, body, _, err := ParseFrontMatter(content)
	if err != nil {
		body = string(content)
	}
	return append(paths, MarkdownPreviewMediaPaths(runtime, articlePath, body)...), nil
}

func validatePublishArticleExists(runtime config.SiteRuntime, articlePath string) error {
	fullPath := SafeJoin(runtime.RepoPath, runtime.ContentDir, articlePath)
	if fullPath == "" {
		return ErrDraftPreviewStale
	}
	info, err := os.Lstat(fullPath)
	if err != nil || !info.Mode().IsRegular() {
		return ErrDraftPreviewStale
	}
	return nil
}

// Direct mode rederives the exact article/media paths from the production
// tree. Staging against the preview commit itself cannot handle a path it
// already deleted and would not detect newly referenced local media.
func directDraftMatchesWorkingTreeLocked(ctx context.Context, runtime config.SiteRuntime, state DraftPreviewState) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, config.GitCommandTimeout)
	defer cancel()
	if err := validatePublishArticleExists(runtime, state.ArticlePath); err != nil {
		return false, nil
	}
	base, err := productionBaseCommit(ctx, runtime)
	if err != nil || !productionCheckedOut(ctx, runtime.RepoPath, "refs/heads/"+runtime.GitBranch, base) {
		return false, ErrProductionPublishConflict
	}
	if state.CommitSHA != base {
		parents, err := runGitCommand(ctx, runtime.RepoPath, nil, "rev-list", "--parents", "-1", state.CommitSHA)
		if err != nil || strings.TrimSpace(parents) != state.CommitSHA+" "+base {
			return false, nil
		}
	}
	paths, err := productionPublishPathsLocked(runtime, state.ArticlePath)
	if err != nil {
		return false, err
	}
	if len(paths) == 0 {
		return false, nil
	}
	paths, err = validateDraftPaths(runtime.RepoPath, paths)
	if err != nil {
		return false, err
	}
	tree, err := productionTree(ctx, runtime.RepoPath, base, paths)
	if err != nil {
		return false, err
	}
	if _, err := productionTreeChanges(ctx, runtime.RepoPath, base, tree, paths); err != nil {
		return false, err
	}
	reviewedTree, err := draftCommitTree(ctx, runtime, state.CommitSHA)
	return tree == reviewedTree, err
}

// DraftPreviewPublishPlan returns the reviewed deployment's immutable diff,
// not a second read of mutable editor content. Using a merge base mirrors the
// PR changes when the production branch has advanced.
func DraftPreviewPublishPlan(ctx context.Context, runtime config.SiteRuntime, draftID, requestedArticlePath, expectedPreviewSHA string, store *DraftPreviewStore, provider PreviewDeploymentProvider) ([]string, string, string, error) {
	if store == nil || provider == nil || strings.TrimSpace(runtime.ID) == "" {
		return nil, "", "", fmt.Errorf("draft preview publish dependencies are required")
	}
	if err := validateDraftID(draftID); err != nil {
		return nil, "", "", err
	}
	articlePath, err := normalizeDraftArticlePath(runtime, requestedArticlePath)
	if err != nil {
		return nil, "", "", err
	}
	unlockOperation := lockDraftPreviewOperation(runtime.ID, draftID)
	defer unlockOperation()
	expected := []string{expectedPreviewSHA}
	if err := checkExpectedDraftSHA(store, runtime.ID, draftID, expected); err != nil {
		return nil, "", "", err
	}
	state, err := refreshDraftPreview(ctx, runtime.ID, draftID, store, provider)
	if err != nil {
		return nil, "", "", err
	}
	if err := validateReadyDraftForPublish(state, articlePath, expected); err != nil {
		return nil, "", "", err
	}
	unlockRepo := LockRepositoryOperation(runtime)
	defer unlockRepo()
	ctx, cancel := context.WithTimeout(ctx, config.GitCommandTimeout)
	defer cancel()
	matches, err := draftPreviewMatchesWorkingTreeLocked(ctx, runtime, state)
	if err != nil {
		return nil, "", "", err
	}
	if !matches {
		return nil, "", "", ErrDraftPreviewStale
	}
	tree, err := draftCommitTree(ctx, runtime, state.CommitSHA)
	if err != nil {
		return nil, "", "", err
	}
	base, err := productionBaseCommit(ctx, runtime)
	if err != nil {
		return nil, "", "", err
	}
	mergeBase, err := runGitCommand(ctx, runtime.RepoPath, nil, "merge-base", base, state.CommitSHA)
	if err != nil {
		return nil, "", "", fmt.Errorf("find reviewed draft base: %w", err)
	}
	return draftPublishDiff(ctx, runtime, strings.TrimSpace(mergeBase), tree)
}

// Check the stored SHA before provider refresh so a stale confirmation is
// rejected even when the replacement preview's provider is unavailable.
func checkExpectedDraftSHA(store *DraftPreviewStore, siteID, draftID string, expected []string) error {
	if len(expected) > 2 {
		return ErrDraftPreviewStale
	}
	if len(expected) == 0 || expected[0] == "" {
		return nil
	}
	state, err := store.Get(siteID, draftID)
	if err != nil {
		return err
	}
	if !strings.EqualFold(expected[0], state.CommitSHA) {
		return ErrDraftPreviewStale
	}
	return nil
}

func validateReadyDraftForPublish(state DraftPreviewState, articlePath string, expected []string) error {
	if state.ArticlePath != articlePath {
		return ErrDraftPreviewArticleMismatch
	}
	if len(expected) > 2 || (len(expected) > 0 && expected[0] != "" && !strings.EqualFold(expected[0], state.CommitSHA)) {
		return ErrDraftPreviewStale
	}
	if state.Status != PreviewDeploymentReady || state.URL == "" || state.CleanupPending {
		return ErrDraftPreviewNotReady
	}
	return nil
}

func draftCommitTree(ctx context.Context, runtime config.SiteRuntime, commit string) (string, error) {
	value, err := runGitCommand(ctx, runtime.RepoPath, nil, "rev-parse", commit+"^{tree}")
	if err != nil {
		return "", fmt.Errorf("resolve reviewed draft tree: %w", err)
	}
	tree := strings.TrimSpace(value)
	return tree, validateCommitSHA(tree)
}

func draftPublishDiff(ctx context.Context, runtime config.SiteRuntime, base, tree string) ([]string, string, string, error) {
	out, err := runGitCommand(ctx, runtime.RepoPath, nil, "diff-tree", "-r", "--no-commit-id", "--no-renames", "--name-only", "-z", base, tree)
	if err != nil {
		return nil, "", "", fmt.Errorf("list draft publish changes: %w", err)
	}
	paths := []string{}
	if out != "" {
		paths = strings.Split(strings.TrimSuffix(out, "\x00"), "\x00")
	}
	diff, err := runGitCommand(ctx, runtime.RepoPath, nil, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", base, tree)
	if err != nil {
		return nil, "", "", fmt.Errorf("read draft publish diff: %w", err)
	}
	return paths, tree, diff, nil
}
