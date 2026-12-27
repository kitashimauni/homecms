package services

import (
	"context"
	"fmt"
	"hugo-cms/pkg/config"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/yuin/goldmark/ast"
	goldmarktext "github.com/yuin/goldmark/text"
)

// productionPublishPathsLocked resolves file paths only, under the shared
// repository operation lock. Never stage a directory or trust caller paths.
func productionPublishPathsLocked(runtime config.SiteRuntime, requestedPath string) ([]string, error) {
	articlePath, err := normalizeDraftArticlePath(runtime, requestedPath)
	if err != nil {
		return nil, err
	}
	repoArticle := filepath.ToSlash(filepath.Join(runtime.ContentDir, filepath.FromSlash(articlePath)))
	ctx, cancel := context.WithTimeout(context.Background(), config.GitCommandTimeout)
	defer cancel()
	trackedOutput, err := runGitCommand(ctx, runtime.RepoPath, nil, "ls-tree", "-r", "-z", "--name-only", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("read production tree: %w", err)
	}
	tracked := make(map[string]bool)
	for _, p := range strings.Split(trackedOutput, "\x00") {
		if p != "" {
			tracked[p] = true
		}
	}

	// Existing files are taken from the working tree, including changes to
	// referenced shared images. Old references contribute only deletions.
	var paths []string
	seen := make(map[string]bool)
	add := func(p string, deletedOnly bool) error {
		if seen[p] {
			return nil
		}
		full := SafeJoin(runtime.RepoPath, "", p)
		if full == "" {
			return fmt.Errorf("invalid publish path")
		}
		info, err := os.Lstat(full)
		if os.IsNotExist(err) {
			if !tracked[p] {
				return nil
			}
		} else if err != nil {
			return err
		} else if !info.Mode().IsRegular() {
			return fmt.Errorf("publish path must be a regular file")
		} else if deletedOnly {
			return nil
		}
		seen[p] = true
		paths = append(paths, p)
		return nil
	}
	if err := add(repoArticle, false); err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return nil, nil // new article removed locally, no production deletion
	}
	readReferences := func(content string, deletedOnly bool) error {
		_, body, _, err := ParseFrontMatter([]byte(content))
		if err != nil {
			body = content
		}
		reader := goldmarktext.NewReader([]byte(body))
		document := markdownPreviewRenderer.Parser().Parse(reader)
		return ast.Walk(document, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
			if !entering {
				return ast.WalkContinue, nil
			}
			var dest []byte
			switch n := node.(type) {
			case *ast.Image:
				dest = n.Destination
			case *ast.Link:
				dest = n.Destination
			default:
				return ast.WalkContinue, nil
			}
			p, external, ok := previewImageTargetPath(runtime, articlePath, string(dest))
			if ok && external == "" {
				if err := add(p, deletedOnly); err != nil {
					return ast.WalkStop, err
				}
			}
			return ast.WalkContinue, nil
		})
	}
	articleDeleted := false
	if content, err := os.ReadFile(SafeJoin(runtime.RepoPath, "", repoArticle)); err == nil {
		if err := readReferences(string(content), false); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	} else {
		articleDeleted = true
	}
	if tracked[repoArticle] {
		old, err := runGitCommand(ctx, runtime.RepoPath, nil, "show", "HEAD:"+repoArticle)
		if err != nil {
			return nil, fmt.Errorf("read published article: %w", err)
		}
		if err := readReferences(old, true); err != nil {
			return nil, err
		}
	}

	// Leaf page bundles can contain media referenced by front matter or shortcodes.
	// Do not treat a branch bundle or a directory hosting independent articles as
	// one publication. Only include allowed media in the leaf's media target.
	if strings.EqualFold(filepath.Base(articlePath), "index.md") {
		root := filepath.ToSlash(filepath.Dir(repoArticle))
		if root != filepath.ToSlash(filepath.Clean(runtime.ContentDir)) {
			owned, err := runGitCommand(ctx, runtime.RepoPath, nil, "--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", root)
			if err != nil {
				return nil, err
			}
			files := make(map[string]bool)
			for _, p := range strings.Split(owned, "\x00") {
				if p != "" {
					files[p] = true
				}
			}
			for p := range tracked {
				if strings.HasPrefix(p, root+"/") {
					files[p] = true
				}
			}
			// Exclude media under a directory belonging to any other article.
			var otherDirs []string
			for p := range files {
				if p != repoArticle && strings.EqualFold(filepath.Ext(p), ".md") {
					otherDirs = append(otherDirs, filepath.ToSlash(filepath.Dir(p)))
				}
			}
			for p := range files {
				if !isAllowedMediaExtension(p) || !ValidateArticleMediaRepoPathForRuntime(runtime, articlePath, p) {
					continue
				}
				shared := false
				for _, dir := range otherDirs {
					if strings.HasPrefix(p, dir+"/") {
						shared = true
						break
					}
				}
				if !shared {
					if err := add(p, articleDeleted); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	sort.Strings(paths[1:])
	return validateDraftPaths(runtime.RepoPath, paths)
}
