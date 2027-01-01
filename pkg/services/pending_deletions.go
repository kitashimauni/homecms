package services

import (
	"context"
	"errors"
	"fmt"
	"hugo-cms/pkg/config"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

var ErrPendingDeletionChanged = errors.New("article is no longer a pending deletion")

// PendingArticleDeletionsForRuntime derives pending deletions from the local
// production HEAD and working tree, including staged and unstaged deletions.
func PendingArticleDeletionsForRuntime(ctx context.Context, runtime config.SiteRuntime) ([]string, error) {
	paths := []string{}
	if runtime.PublishMode != config.PublishModeDirect {
		return paths, nil
	}
	unlock := LockRepositoryOperation(runtime)
	defer unlock()
	ctx, cancel := context.WithTimeout(ctx, config.GitCommandTimeout)
	defer cancel()
	base, err := productionBaseCommit(ctx, runtime)
	if err != nil || !productionCheckedOut(ctx, runtime.RepoPath, "refs/heads/"+runtime.GitBranch, base) {
		return nil, ErrProductionPublishConflict
	}
	out, err := runGitCommand(ctx, runtime.RepoPath, nil, "--literal-pathspecs", "diff", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", "--diff-filter=D", base, "--", filepath.ToSlash(runtime.ContentDir))
	if err != nil {
		return nil, fmt.Errorf("list pending article deletions: %w", err)
	}
	parts := strings.Split(strings.TrimSuffix(out, "\x00"), "\x00")
	for i := 0; i+1 < len(parts); i += 2 {
		meta, gitPath := strings.Fields(parts[i]), parts[i+1]
		if len(meta) != 5 || meta[4] != "D" || (meta[0] != ":100644" && meta[0] != ":100755") {
			continue
		}
		path, err := filepath.Rel(runtime.ContentDir, gitPath)
		if err != nil {
			continue
		}
		path = filepath.ToSlash(path)
		if !strings.EqualFold(filepath.Ext(path), ".md") {
			continue
		}
		normalized, fullPath, resolvedGitPath, err := articleResetPaths(runtime, path)
		if err != nil || normalized != path || resolvedGitPath != gitPath || hasSymlinkComponent(runtime.RepoPath, fullPath) {
			continue
		}
		if _, err := os.Lstat(fullPath); os.IsNotExist(err) {
			paths = append(paths, path)
		}
	}
	sort.Strings(paths)
	return paths, nil
}

// RestorePendingDeletionForRuntime restores only a still-missing article
// from production HEAD. The caller holds the repository operation lock.
// O_EXCL prevents overwriting an article recreated outside that lock.
func RestorePendingDeletionForRuntime(runtime config.SiteRuntime, articlePath string) (ArticleResetResult, error) {
	if runtime.PublishMode != config.PublishModeDirect {
		return ArticleResetResult{}, ErrPendingDeletionChanged
	}
	normalized, fullPath, gitPath, err := articleResetPaths(runtime, articlePath)
	if err != nil {
		return ArticleResetResult{}, err
	}
	if !strings.EqualFold(filepath.Ext(normalized), ".md") || hasSymlinkComponent(runtime.RepoPath, fullPath) {
		return ArticleResetResult{}, ErrInvalidArticleResetPath
	}
	ctx, cancel := context.WithTimeout(context.Background(), config.GitCommandTimeout)
	defer cancel()
	base, err := productionBaseCommit(ctx, runtime)
	if err != nil || !productionCheckedOut(ctx, runtime.RepoPath, "refs/heads/"+runtime.GitBranch, base) {
		return ArticleResetResult{}, ErrProductionPublishConflict
	}
	if _, err := os.Lstat(fullPath); !os.IsNotExist(err) {
		return ArticleResetResult{}, ErrPendingDeletionChanged
	}
	content, exists, err := readArticleFromHEAD(runtime, gitPath)
	if err != nil {
		return ArticleResetResult{}, err
	}
	if !exists {
		return ArticleResetResult{}, ErrPendingDeletionChanged
	}
	// Only a staged deletion may be reconciled. If a different article version
	// is staged, leave it alone so the user does not lose any staged changes.
	staged, err := runGitCommand(ctx, runtime.RepoPath, nil, "--literal-pathspecs", "ls-files", "--stage", "-z", "--", gitPath)
	if err != nil {
		return ArticleResetResult{}, fmt.Errorf("inspect article index: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(fullPath), 0755); err != nil {
		return ArticleResetResult{}, fmt.Errorf("prepare article directory: %w", err)
	}
	file, err := os.OpenFile(fullPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if os.IsExist(err) {
		return ArticleResetResult{}, ErrPendingDeletionChanged
	}
	if err != nil {
		return ArticleResetResult{}, fmt.Errorf("restore article: %w", err)
	}
	_, writeErr := file.Write(content)
	closeErr := file.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		_ = os.Remove(fullPath)
		return ArticleResetResult{}, fmt.Errorf("restore article: %w", err)
	}
	InvalidateCacheForRuntime(runtime)
	if staged == "" {
		if _, err := runGitCommand(ctx, runtime.RepoPath, nil, "--literal-pathspecs", "reset", "-q", base, "--", gitPath); err != nil {
			return ArticleResetResult{}, fmt.Errorf("article restored, but its staged deletion could not be canceled: %w", err)
		}
	}
	return ArticleResetResult{HeadExists: true, Revision: ArticleRevision(content)}, nil
}
