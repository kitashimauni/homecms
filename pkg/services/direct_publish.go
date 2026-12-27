package services

import (
	"context"
	"errors"
	"fmt"
	"hugo-cms/pkg/config"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	ErrProductionPublishConflict     = errors.New("production branch or index has changed")
	ErrProductionPublishPushRejected = errors.New("production push was rejected or could not be confirmed")
)

type ProductionPublishResult struct {
	CommitSHA         string
	URL               string
	LocalSyncRequired bool
	AlreadyPublished  bool
}

// PublishProduction selects a snapshot from the working tree or an immutable,
// reviewed deployment. Never trust a caller-supplied list of files: derive it
// under the repository lock, including when publishing a deployment.
func PublishProduction(ctx context.Context, runtime config.SiteRuntime, token, draftID, articlePath string, _ []string, store *DraftPreviewStore, provider PreviewDeploymentProvider, expectedPreviewSHA string, deleted bool, expectedTree ...string) (ProductionPublishResult, error) {
	result, err := publishProduction(ctx, runtime, token, draftID, articlePath, store, provider, expectedPreviewSHA, deleted, func(_ string, token string, args ...string) (string, error) {
		return ExecuteGitWithTokenForRuntime(runtime, token, args...)
	}, expectedTree...)
	if err == nil {
		result.URL = productionCommitURL(ctx, runtime, result.CommitSHA)
	}
	return result, err
}

var productionRepoPattern = regexp.MustCompile(`^/[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+$`)

func productionCommitURL(ctx context.Context, runtime config.SiteRuntime, sha string) string {
	raw, err := readRawRemoteURL(ctx, runtime.RepoPath, runtime.GitRemote)
	if err != nil || validateCommitSHA(sha) != nil {
		return ""
	}
	auth, err := authenticatedGitHubURL(raw)
	if err != nil {
		return ""
	}
	u, err := url.Parse(auth)
	if err != nil {
		return ""
	}
	path := strings.TrimSuffix(strings.TrimSuffix(u.Path, "/"), ".git")
	if !productionRepoPattern.MatchString(path) || filepath.ToSlash(filepath.Clean(path)) != path {
		return ""
	}
	return "https://github.com" + path + "/commit/" + sha
}

func publishProduction(ctx context.Context, runtime config.SiteRuntime, token, draftID, articlePath string, store *DraftPreviewStore, provider PreviewDeploymentProvider, expectedPreviewSHA string, deleted bool, remote gitPushFunc, expectedTree ...string) (ProductionPublishResult, error) {
	var result ProductionPublishResult
	if runtime.ID == "" || runtime.RepoPath == "" || strings.TrimSpace(token) == "" || (store == nil) != (provider == nil) {
		return result, errors.New("invalid production publish configuration")
	}
	if err := validateDraftID(draftID); err != nil {
		return result, err
	}
	article, err := normalizeDraftArticlePath(runtime, articlePath)
	if err != nil {
		return result, err
	}

	unlockDraft := lockDraftPreviewOperation(runtime.ID, draftID)
	defer unlockDraft()
	var reviewed DraftPreviewState
	if store != nil {
		reviewed, err = refreshDraftPreview(ctx, runtime.ID, draftID, store, provider)
		if err != nil {
			return result, err
		}
		if expectedPreviewSHA != "" && expectedPreviewSHA != reviewed.CommitSHA {
			return result, ErrDraftPreviewStale
		}
		if reviewed.ArticlePath != article {
			return result, ErrDraftPreviewArticleMismatch
		}
		if reviewed.Status != PreviewDeploymentReady || reviewed.URL == "" || reviewed.CleanupPending {
			return result, ErrDraftPreviewNotReady
		}
	}

	unlock := LockRepositoryOperation(runtime)
	defer unlock()
	ctx, cancelGit := context.WithTimeout(ctx, config.GitNetworkTimeout+config.GitCommandTimeout)
	defer cancelGit()
	if err := ctx.Err(); err != nil {
		return result, err
	}
	ref := "refs/heads/" + runtime.GitBranch
	repo := runtime.RepoPath
	if runtime.GitBranch == "" || strings.HasPrefix(runtime.GitBranch, previewBranchPrefix) || runtime.GitRemote == "" || strings.HasPrefix(runtime.GitRemote, "-") {
		return result, ErrProductionPublishConflict
	}
	base, err := productionBaseCommit(ctx, runtime)
	if err != nil || !productionCheckedOut(ctx, repo, ref, base) {
		return result, ErrProductionPublishConflict
	}
	file, statErr := os.Lstat(filepath.Join(repo, runtime.ContentDir, article))
	if deleted {
		if store != nil || !errors.Is(statErr, os.ErrNotExist) {
			return result, ErrProductionPublishConflict
		}
	} else if statErr != nil || !file.Mode().IsRegular() {
		return result, ErrProductionPublishConflict
	}
	paths, err := productionPublishPathsLocked(runtime, article)
	if err != nil {
		return result, err
	}
	if deleted && len(paths) == 0 {
		tree, err := runGitCommand(ctx, repo, nil, "rev-parse", base+"^{tree}")
		if err != nil || !matchesProductionTree(strings.TrimSpace(tree), expectedTree) {
			return result, ErrProductionPublishConflict
		}
		if err := verifyPublishRemote(runtime, token, ref, base, remote); err != nil {
			return result, err
		}
		return ProductionPublishResult{CommitSHA: base, AlreadyPublished: true}, nil
	}
	paths, err = validateDraftPaths(repo, paths)
	if err != nil || paths[0] != filepath.ToSlash(filepath.Join(runtime.ContentDir, article)) {
		return result, ErrProductionPublishConflict
	}
	tree, err := productionTree(ctx, repo, base, paths)
	if err != nil {
		return result, err
	}
	if !matchesProductionTree(tree, expectedTree) {
		return result, ErrProductionPublishConflict
	}
	if _, err := productionTreeChanges(ctx, repo, base, tree, paths); err != nil {
		return result, err
	}
	entry, err := runGitCommand(ctx, repo, nil, "--literal-pathspecs", "ls-tree", tree, "--", paths[0])
	if err != nil || (deleted && entry != "") || (!deleted && !strings.HasPrefix(entry, "100")) {
		return result, ErrProductionPublishConflict
	}
	baseTree, err := runGitCommand(ctx, repo, nil, "rev-parse", base+"^{tree}")
	if err != nil {
		return result, ErrProductionPublishConflict
	}

	// A full-tree comparison also rejects older broad bundle previews
	// containing unrelated changes. Push the reviewed commit itself.
	commit := base
	if store != nil {
		draftTree, err := runGitCommand(ctx, repo, nil, "rev-parse", reviewed.CommitSHA+"^{tree}")
		if err != nil || strings.TrimSpace(draftTree) != tree {
			return result, ErrDraftPreviewStale
		}
		if reviewed.CommitSHA != base {
			parents, err := runGitCommand(ctx, repo, nil, "rev-list", "--parents", "-1", reviewed.CommitSHA)
			if err != nil || strings.TrimSpace(parents) != reviewed.CommitSHA+" "+base {
				return result, ErrDraftPreviewStale
			}
		}
		if err := verifyPublishRemote(runtime, token, "refs/heads/"+reviewed.Branch, reviewed.CommitSHA, remote); err != nil {
			if errors.Is(err, ErrProductionPublishConflict) {
				return result, ErrDraftPreviewBranchMoved
			}
			return result, err
		}
		commit = reviewed.CommitSHA
	} else if tree != strings.TrimSpace(baseTree) {
		env := append(os.Environ(), "GIT_AUTHOR_NAME="+runtime.GitUserName, "GIT_AUTHOR_EMAIL="+runtime.GitUserEmail,
			"GIT_COMMITTER_NAME="+runtime.GitUserName, "GIT_COMMITTER_EMAIL="+runtime.GitUserEmail)
		out, err := runGitCommand(ctx, repo, env, "commit-tree", tree, "-p", base, "-m", "Publish "+draftID+" via HomeCMS")
		commit = strings.TrimSpace(out)
		if err != nil || validateCommitSHA(commit) != nil {
			return result, errors.New("create production commit")
		}
	}

	if err := verifyPublishRemote(runtime, token, ref, base, remote); err != nil {
		return result, err
	}
	if commit == base {
		return ProductionPublishResult{CommitSHA: base, AlreadyPublished: true, LocalSyncRequired: !productionIndexMatches(ctx, repo, base, paths)}, nil
	}
	// Protect staged-only edits on the selected paths as well. An unrelated
	// staged file is never part of this comparison or the following reset.
	if !productionIndexMatches(ctx, repo, base, paths) && !productionIndexMatches(ctx, repo, commit, paths) {
		return result, ErrProductionPublishConflict
	}
	if !productionCheckedOut(ctx, repo, ref, base) {
		return result, ErrProductionPublishConflict
	}
	if _, err := remote(repo, token, "push", "--no-follow-tags", runtime.GitRemote, commit+":"+ref); err != nil {
		// A transport error may arrive after the server updated its ref.
		if verifyPublishRemote(runtime, token, ref, commit, remote) != nil {
			return result, ErrProductionPublishPushRejected
		}
	}

	// Remote success is final. Never roll it back, repeat the push or discard
	// worktree edits. A lost HTTP client must not interrupt reconciliation.
	result.CommitSHA = commit
	result.LocalSyncRequired = true
	syncCtx, cancel := context.WithTimeout(context.Background(), config.GitCommandTimeout)
	defer cancel()
	if !productionCheckedOut(syncCtx, repo, ref, base) ||
		(!productionIndexMatches(syncCtx, repo, base, paths) && !productionIndexMatches(syncCtx, repo, commit, paths)) {
		return result, nil
	}
	if _, err := runGitCommand(syncCtx, repo, nil, "update-ref", ref, commit, base); err != nil {
		return result, nil
	}
	args := append([]string{"--literal-pathspecs", "reset", "-q", commit, "--"}, paths...)
	_, err = runGitCommand(syncCtx, repo, nil, args...)
	result.LocalSyncRequired = err != nil
	return result, nil
}

func productionCheckedOut(ctx context.Context, repo, ref, commit string) bool {
	branch, err := runGitCommand(ctx, repo, nil, "symbolic-ref", "-q", "HEAD")
	if err != nil || strings.TrimSpace(branch) != ref {
		return false
	}
	head, err := runGitCommand(ctx, repo, nil, "rev-parse", "--verify", "HEAD")
	return err == nil && strings.TrimSpace(head) == commit
}

func productionIndexMatches(ctx context.Context, repo, commit string, paths []string) bool {
	args := append([]string{"--literal-pathspecs", "diff", "--cached", "--quiet", commit, "--"}, paths...)
	_, err := runGitCommand(ctx, repo, nil, args...)
	return err == nil
}

func verifyPublishRemote(runtime config.SiteRuntime, token, ref, expected string, remote gitPushFunc) error {
	out, err := remote(runtime.RepoPath, token, "ls-remote", "--refs", runtime.GitRemote, ref)
	if err != nil {
		return errors.New("cannot verify remote branch")
	}
	fields := strings.Fields(out)
	if len(fields) != 2 || fields[0] != expected || fields[1] != ref {
		return ErrProductionPublishConflict
	}
	return nil
}

func productionTree(ctx context.Context, repo, base string, paths []string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, config.GitCommandTimeout)
	defer cancel()
	dir, err := os.MkdirTemp("", "homecms-publish-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	env := temporaryIndexEnvironment(filepath.Join(dir, "index"))
	if _, err := runGitCommand(ctx, repo, env, "read-tree", base); err != nil {
		return "", fmt.Errorf("initialize production index: %w", err)
	}
	args := append([]string{"--literal-pathspecs", "add", "-A", "--"}, paths...)
	if _, err := runGitCommand(ctx, repo, env, args...); err != nil {
		return "", fmt.Errorf("stage production paths: %w", err)
	}
	tree, err := runGitCommand(ctx, repo, env, "write-tree")
	if err != nil || validateCommitSHA(strings.TrimSpace(tree)) != nil {
		return "", errors.New("write production tree")
	}
	return strings.TrimSpace(tree), nil
}

// ProductionPublishChanges reports the exact path set of a prospective
// production tree. It never changes a ref, the worktree or the real index.
func ProductionPublishChanges(ctx context.Context, runtime config.SiteRuntime, articlePath string) ([]string, error) {
    paths, _, err := ProductionPublishPlan(ctx, runtime, articlePath)
    return paths, err
}

// ProductionPublishPlan binds the displayed file list to an immutable Git tree.
// Any subsequent changes to the selected snapshot require fresh confirmation.
func ProductionPublishPlan(ctx context.Context, runtime config.SiteRuntime, articlePath string) ([]string, string, error) {
    paths, tree, _, err := ProductionPublishPlanDiff(ctx, runtime, articlePath)
    return paths, tree, err
}

// ProductionPublishPlanDiff obtains the diff and tree under the same lock.
// The diff is computed from Git objects, not a separate read of live files.
func ProductionPublishPlanDiff(ctx context.Context, runtime config.SiteRuntime, articlePath string) ([]string, string, string, error) {
    unlock := LockRepositoryOperation(runtime)
    defer unlock()
    ctx, cancel := context.WithTimeout(ctx, config.GitCommandTimeout)
    defer cancel()
    article, err := normalizeDraftArticlePath(runtime, articlePath)
    if err != nil {
        return nil, "", "", err
    }
    base, err := productionBaseCommit(ctx, runtime)
    if err != nil || !productionCheckedOut(ctx, runtime.RepoPath, "refs/heads/"+runtime.GitBranch, base) {
        return nil, "", "", ErrProductionPublishConflict
    }
    paths, err := productionPublishPathsLocked(runtime, article)
    if err != nil {
        return nil, "", "", err
    }
    if len(paths) == 0 {
        tree, err := runGitCommand(ctx, runtime.RepoPath, nil, "rev-parse", base+"^{tree}")
        return []string{}, strings.TrimSpace(tree), "", err
    }
    paths, err = validateDraftPaths(runtime.RepoPath, paths)
    if err != nil {
        return nil, "", "", err
    }
    tree, err := productionTree(ctx, runtime.RepoPath, base, paths)
    if err != nil {
        return nil, "", "", err
    }
    changes, err := productionTreeChanges(ctx, runtime.RepoPath, base, tree, paths)
    if err != nil {
        return nil, "", "", err
    }
    diff, err := runGitCommand(ctx, runtime.RepoPath, nil, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", base, tree)
    if err != nil {
        return nil, "", "", err
    }
    return changes, tree, diff, nil
}

func matchesProductionTree(tree string, expected []string) bool {
    return len(expected) == 0 || (len(expected) == 1 && expected[0] == tree)
}

func productionTreeChanges(ctx context.Context, repo, base, tree string, paths []string) ([]string, error) {
	out, err := runGitCommand(ctx, repo, nil, "diff-tree", "-r", "--no-commit-id", "--no-renames", "--name-only", "-z", base, tree)
	if err != nil {
		return nil, err
	}
	if out == "" {
		return []string{}, nil
	}
	allowed := make(map[string]bool, len(paths))
	for _, path := range paths {
		allowed[path] = true
	}
	changes := strings.Split(strings.TrimSuffix(out, "\x00"), "\x00")
	for _, path := range changes {
		if !allowed[path] {
			// In particular, a directory replacement must never cause Git
			// to stage descendants outside the explicit file list.
			return nil, ErrProductionPublishConflict
		}
	}
	return changes, nil
}
