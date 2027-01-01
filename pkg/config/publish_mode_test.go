package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPublishModeRegistryIsolation(t *testing.T) {
	oldRuntime := CurrentSiteRuntime()
	oldPath, oldID, oldSites := SitesConfigPath, DefaultSiteID, Sites
	t.Cleanup(func() {
		SitesConfigPath, DefaultSiteID, Sites = oldPath, oldID, oldSites
		ApplyRuntime(oldRuntime)
	})
	LocalLivePreviewEnabled = false
	PreviewDeploymentProvider = ""
	SitesConfigPath = filepath.Join(t.TempDir(), "sites.yml")
	writeRegistry := func(mode string) {
		t.Helper()
		data := `default_site: blog
sites:
  - id: blog
    repo_path: ./blog
    publish:
      mode: "` + mode + `"
  - id: notes
    repo_path: ./notes
    runtime: direct
  - id: team
    repo_path: ./team
    publish:
      mode: pull_request
`
		if err := os.WriteFile(SitesConfigPath, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}

	writeRegistry(" DIRECT ")
	if err := loadSiteRegistry(); err != nil {
		t.Fatal(err)
	}
	if CurrentSiteRuntime().PublishMode != PublishModeDirect {
		t.Fatal("default site did not apply direct publishing")
	}
	for id, want := range map[string]string{"blog": "direct", "notes": "pull_request", "team": "pull_request"} {
		site, ok := GetSite(id)
		if !ok || site.Publish.Mode != want {
			t.Fatalf("%s: got %q, want %q", id, site.Publish.Mode, want)
		}
		runtime := NewSiteRuntime(site)
		if runtime.PublishMode != want || runtime.SiteConfig().Publish.Mode != want {
			t.Fatalf("publish mode lost during runtime conversion for %s", id)
		}
		ApplyRuntime(runtime)
		if RuntimeSiteConfig().Publish.Mode != want {
			t.Fatalf("publish mode leaked between sites for %s", id)
		}
	}
	if NewSiteRuntime(SiteConfig{}).PublishMode != PublishModePullRequest {
		t.Fatal("missing mode must preserve PR workflow")
	}

	writeRegistry("push")
	if err := loadSiteRegistry(); err == nil || !strings.Contains(err.Error(), "sites[0].publish.mode") {
		t.Fatalf("expected unsupported publish mode error, got %v", err)
	}
}
