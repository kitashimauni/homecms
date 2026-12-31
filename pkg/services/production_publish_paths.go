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
	mediaTarget := staticMediaTargetForRuntime(runtime)
	configuredFields := make(map[string]bool)
	if collection, err := GetCollectionForPathForRuntime(runtime, repoArticle); err == nil {
		for _, field := range collection.Fields {
			widget := strings.ToLower(strings.TrimSpace(field.Widget))
			if widget == "image" || widget == "file" {
				configuredFields[field.Name] = true
			}
		}
	}
	readReferences := func(content string, deletedOnly bool) error {
		addReference := func(rawURL string) error {
			p, external, ok := resolveMediaReference(runtime, mediaTarget, articlePath, rawURL)
			if ok && external == "" {
				return add(p, deletedOnly)
			}
			return nil
		}
		frontMatter, body, _, err := ParseFrontMatter([]byte(content))
		if err != nil {
			body = content
		} else if err := walkFrontMatterMediaReferences(frontMatter, configuredFields, addReference); err != nil {
			return err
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
			if err := addReference(string(dest)); err != nil {
				return ast.WalkStop, err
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


// Only media-valued front matter participates in publication. A plain
// title, caption or prose field naming a local file must not publish it.
func walkFrontMatterMediaReferences(frontMatter map[string]interface{}, configuredFields map[string]bool, visit func(string) error) error {
	var walk func(interface{}, bool) error
	walk = func(value interface{}, mediaField bool) error {
		switch v := value.(type) {
		case string:
			if mediaField {
				return visit(v)
			}
		case []string:
			if mediaField {
				for _, item := range v {
					if err := visit(item); err != nil {
						return err
					}
				}
			}
		case []interface{}:
			for _, item := range v {
				if err := walk(item, mediaField); err != nil {
					return err
				}
			}
		case map[string]interface{}:
			for key, item := range v {
				if err := walk(item, isFrontMatterMediaKey(key) || (mediaField && isFrontMatterMediaValueKey(key))); err != nil {
					return err
				}
			}
		case map[interface{}]interface{}:
			for k, item := range v {
				if key, ok := k.(string); ok {
					if err := walk(item, isFrontMatterMediaKey(key) || (mediaField && isFrontMatterMediaValueKey(key))); err != nil {
						return err
					}
				}
			}
		}
		return nil
	}
	for key, value := range frontMatter {
		if err := walk(value, configuredFields[key] || isFrontMatterMediaKey(key)); err != nil {
			return err
		}
	}
	return nil
}

var frontMatterMediaKeyNormalizer = strings.NewReplacer("_", "", "-", "")

func isFrontMatterMediaKey(key string) bool {
	key = frontMatterMediaKeyNormalizer.Replace(strings.ToLower(key))
	switch key {
	case "cover", "thumbnail", "thumbnails", "gallery", "avatar", "banner", "poster", "logo", "icon", "media", "file", "files", "attachment", "attachments", "video", "videos":
		return true
	}
	return strings.HasSuffix(key, "image") || strings.HasSuffix(key, "images") ||
		strings.HasSuffix(key, "imageurl") || strings.HasSuffix(key, "imagepath")
}

func isFrontMatterMediaValueKey(key string) bool {
	switch strings.ToLower(key) {
	case "src", "path", "url":
		return true
	}
	return false
}
