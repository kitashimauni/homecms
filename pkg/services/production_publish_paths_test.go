package services

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// Exercise the actual picker upload/usage URL, plan, Git commit, and removal
// path for a site whose media storage differs from static_dir.
func TestProductionPublishConfiguredEleventyMedia(t *testing.T) {
	r, bare := setupDraftPreviewRepository(t)
	r.Generator = "eleventy"
	repo := r.RepoPath
	writeDraftTestFile(t, filepath.Join(repo, ".homecms.yml"), `version: 1
media:
  folder: src/images
  public_path: /images
content:
  collections:
    - name: pages
      folder: content
      fields:
        - name: hero_asset
          widget: image
`)
	runGitForDraftTest(t, repo, "add", ".homecms.yml")
	runGitForDraftTest(t, repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "configure Eleventy media")
	runGitForDraftTest(t, repo, "push", "origin", "main")

	png := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	uploaded, err := SaveMediaFileForRuntime(r, testFileHeader(t, "hero.png", png), "static", "")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(uploaded.RepoPath, "src/images/") || !strings.HasPrefix(uploaded.Path, "/images/") {
		t.Fatalf("incorrect picker mapping: %+v", uploaded)
	}
	listed, err := ListMediaFilesForRuntime(r, "static", "")
	if err != nil || len(listed) != 1 || listed[0].RepoPath != uploaded.RepoPath || listed[0].Path != uploaded.Path {
		t.Fatalf("listed media doesn't match upload: %+v, %v", listed, err)
	}
	frontMatterMedia := "src/images/cover.png"
	nestedMedia := "src/images/social.png"
	writeDraftTestFile(t, filepath.Join(repo, frontMatterMedia), "cover image")
	writeDraftTestFile(t, filepath.Join(repo, nestedMedia), "social image")
	writeDraftTestFile(t, filepath.Join(repo, "src/images/unrelated.png"), "keep unpublished")
	decoy := "static/images/" + uploaded.Name
	writeDraftTestFile(t, filepath.Join(repo, decoy), "incorrect duplicate")
	article := filepath.Join(repo, "content", "selected.md")
	writeDraftTestFile(t, article, "---\nhero_asset: /images/cover.png\nseo:\n  image: /images/social.png\ntitle: /images/unrelated.png\n---\n![hero]("+uploaded.Path+")\n")

	checkPublish := func(expected ...string) {
		t.Helper()
		changes, tree, _, err := ProductionPublishPlanDiff(context.Background(), r, "selected.md")
		sort.Strings(expected)
		if err != nil || strings.Join(changes, ",") != strings.Join(expected, ",") {
			t.Fatalf("unexpected plan: %v; want %v; error %v", changes, expected, err)
		}
		result, err := publishProduction(context.Background(), r, "token", "configured-media", "selected.md", nil, nil, "", false, localDraftPush(t, r), tree)
		if err != nil || result.LocalSyncRequired || result.AlreadyPublished {
			t.Fatalf("publish: %+v, %v", result, err)
		}
		if got := runGitOutputForDraftTest(t, bare, "ls-tree", "-r", "--name-only", "main", "--", decoy, "src/images/unrelated.png"); got != "" {
			t.Fatalf("unrelated file was published: %s", got)
		}
	}
	checkPublish("content/selected.md", uploaded.RepoPath, frontMatterMedia, nestedMedia)
	if got := runGitOutputForDraftTest(t, bare, "show", "main:"+uploaded.RepoPath); got != string(png) {
		t.Fatalf("uploaded media differs: %q", got)
	}

	writeDraftTestFile(t, filepath.Join(repo, uploaded.RepoPath), "updated image")
	writeDraftTestFile(t, filepath.Join(repo, frontMatterMedia), "updated cover")
	checkPublish(uploaded.RepoPath, frontMatterMedia)
	if got := runGitOutputForDraftTest(t, bare, "show", "main:"+frontMatterMedia); got != "updated cover" {
		t.Fatalf("front matter image update not published: %q", got)
	}

	writeDraftTestFile(t, article, "---\ntitle: /images/unrelated.png\n---\nRemoved images.\n")
	for _, mediaPath := range []string{uploaded.RepoPath, frontMatterMedia, nestedMedia} {
		if err := DeleteMediaFileForRuntime(r, mediaPath); err != nil {
			t.Fatal(err)
		}
	}
	checkPublish("content/selected.md", uploaded.RepoPath, frontMatterMedia, nestedMedia)
	if got := runGitOutputForDraftTest(t, bare, "ls-tree", "-r", "--name-only", "main", "--", "src/images"); got != "" {
		t.Fatalf("removed media still exists: %s", got)
	}
}

func TestProductionPublishBundleAndLegacyMediaMapping(t *testing.T) {
	r, bare := setupDraftPreviewRepository(t)
	repo := r.RepoPath
	writeDraftTestFile(t, filepath.Join(repo, "static", "admin", "config.yml"), `media_folder: src/assets
public_folder: /pictures
collections:
  - name: pages
    folder: content
`)
	runGitForDraftTest(t, repo, "add", "static/admin/config.yml")
	runGitForDraftTest(t, repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "legacy media config")
	runGitForDraftTest(t, repo, "push", "origin", "main")
	writeDraftTestFile(t, filepath.Join(repo, "content/bundle/index.md"), "---\ncover: hero.png\nimages:\n  - /pictures/global.png\n---\n![fallback](/pictures-other/fallback.png)\n")
	writeDraftTestFile(t, filepath.Join(repo, "content/bundle/hero.png"), "bundle cover")
	writeDraftTestFile(t, filepath.Join(repo, "content/bundle/sibling/index.md"), "unrelated article")
	writeDraftTestFile(t, filepath.Join(repo, "content/bundle/sibling/private.png"), "unrelated media")
	writeDraftTestFile(t, filepath.Join(repo, "src/assets/global.png"), "configured media")
	writeDraftTestFile(t, filepath.Join(repo, "static/pictures/global.png"), "incorrect fallback")
	writeDraftTestFile(t, filepath.Join(repo, "static/pictures-other/fallback.png"), "legacy static path")

	paths, tree, _, err := ProductionPublishPlanDiff(context.Background(), r, "bundle/index.md")
	want := "content/bundle/hero.png,content/bundle/index.md,src/assets/global.png,static/pictures-other/fallback.png"
	if err != nil || strings.Join(paths, ",") != want {
		t.Fatalf("unexpected bundle plan: %v vs %s (%v)", paths, want, err)
	}
	result, err := publishProduction(context.Background(), r, "token", "configured-bundle", "bundle/index.md", nil, nil, "", false, localDraftPush(t, r), tree)
	if err != nil || result.LocalSyncRequired {
		t.Fatalf("publish: %+v, %v", result, err)
	}
	if got := runGitOutputForDraftTest(t, bare, "ls-tree", "-r", "--name-only", "main", "--", "content/bundle/sibling", "static/pictures/global.png"); got != "" {
		t.Fatalf("unrelated files published: %s", got)
	}
}

func TestMediaReferenceUsesConfiguredPrefixEvenWhenMissing(t *testing.T) {
	repo := t.TempDir()
	r := testRuntime(repo)
	writeDraftTestFile(t, filepath.Join(repo, ".homecms.yml"), "version: 1\nmedia:\n  folder: src/assets\n  public_path: /pictures\n")
	writeDraftTestFile(t, filepath.Join(repo, "static/pictures/hero.png"), "wrong file")
	for _, tc := range []struct {
		raw, want string
		valid     bool
	}{
		{"/pictures/hero.png", "src/assets/hero.png", true},
		{"/pictures/sub/hero.png?x=1#photo", "src/assets/sub/hero.png", true},
		{"/pictures/hero%20one.png", "src/assets/hero one.png", true},
		{"/pictures/a%2520b.png", "src/assets/a%20b.png", true},
		{"/pictures-other/hero.png", "static/pictures-other/hero.png", true},
		{"/pictures/%2e%2e/hero.png", "", false},
		{"/pictures/%5cfoo.png", "", false},
		{"//example.com/hero.png", "", false},
	} {
		got, external, ok := previewImageTargetPath(r, "selected.md", tc.raw)
		if ok != tc.valid || got != tc.want || external != "" {
			t.Errorf("%q = %q, %q, %v; want %q, %v", tc.raw, got, external, ok, tc.want, tc.valid)
		}
	}
	got, external, ok := previewImageTargetPath(r, "selected.md", "https://example.org/hero.png")
	if !ok || got != "" || external != "https://example.org/hero.png" {
		t.Fatalf("external media treated as repository path: %q, %q, %v", got, external, ok)
	}
	if _, _, ok := previewImageTarget(r, "selected.md", "/pictures/hero.png"); ok {
		t.Fatal("missing configured target silently used the static decoy")
	}
	writeDraftTestFile(t, filepath.Join(repo, "src/assets/hero.png"), "configured file")
	rendered, err := RenderMarkdownPreview(r, "selected.md", "![hero](/pictures/hero.png)", nil)
	if err != nil || !strings.Contains(rendered, "path="+url.QueryEscape("src/assets/hero.png")) {
		t.Fatalf("Markdown Preview doesn't use picker mapping: %q, %v", rendered, err)
	}

	if err := os.Remove(filepath.Join(repo, ".homecms.yml")); err != nil {
		t.Fatal(err)
	}
	writeDraftTestFile(t, filepath.Join(repo, "static/admin/config.yml"), "media_folder: src/assets\npublic_folder: /\n")
	if got, _, ok := previewImageTargetPath(r, "selected.md", "/hero.png"); !ok || got != "src/assets/hero.png" {
		t.Fatalf("configured root public prefix ignored: %q, %v", got, ok)
	}
	r.StaticMediaDir = "registry"
	if got, _, ok := previewImageTargetPath(r, "selected.md", "/registry/hero.png"); !ok || got != "static/registry/hero.png" {
		t.Fatalf("registry media override ignored: %q, %v", got, ok)
	}
}
