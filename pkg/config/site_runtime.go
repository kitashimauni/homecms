package config

import "path/filepath"

// SiteRuntime is the resolved, process-local view of a site used by services.
//
// SiteConfig is the persisted/admin-facing registry entry. SiteRuntime adds
// process settings that are currently global, so services can gradually accept
// explicit runtime data instead of reading mutable package globals.
type SiteRuntime struct {
	ID         string
	Name       string
	RepoPath   string
	Generator  string
	Runtime    string
	ContentDir string
	// ProductionContentDir remains the repository-relative content directory
	// when ContentDir is temporarily replaced by a local-preview shadow path.
	ProductionContentDir string
	// LocalPreviewProjectDir is an ephemeral project root used by a generator's
	// local preview. It is intentionally transient and is never persisted.
	LocalPreviewProjectDir string
	// LocalPreviewSourceRepoPath keeps the production repository path when
	// RepoPath is temporarily replaced by a local-preview project overlay.
	LocalPreviewSourceRepoPath string
	StaticDir                  string
	PublicDir                  string
	PublicPath                 string
	PreviewURL                 string
	HugoServerPort             string
	HugoServerBind             string
	ArticleMediaDir            string
	StaticMediaDir             string
	SnippetPaths               []string
	AppURL                     string
	GitUserEmail               string
	GitUserName                string
	GitBranch                  string
	GitRemote                  string
	PublishMode                string
	MarkdownPreviewEnabled     bool
	LocalPreview               LocalPreviewConfig
	PreviewDeployment          DeploymentPreviewConfig
}

func NewSiteRuntime(site SiteConfig) SiteRuntime {
	return SiteRuntime{
		ID:                     site.ID,
		Name:                   site.Name,
		RepoPath:               site.RepoPath,
		Generator:              site.Generator,
		Runtime:                site.Runtime,
		PublishMode:            normalizePublishMode(site.Publish.Mode),
		ContentDir:             site.ContentDir,
		ProductionContentDir:   site.ContentDir,
		StaticDir:              site.StaticDir,
		PublicDir:              site.PublicDir,
		PublicPath:             filepath.Join(site.RepoPath, site.PublicDir),
		PreviewURL:             site.PreviewURL,
		HugoServerPort:         site.HugoServerPort,
		HugoServerBind:         site.HugoServerBind,
		ArticleMediaDir:        site.ArticleMediaDir,
		StaticMediaDir:         site.StaticMediaDir,
		SnippetPaths:           append([]string(nil), site.SnippetPaths...),
		AppURL:                 GetAppURL(),
		GitUserEmail:           GitUserEmail,
		GitUserName:            GitUserName,
		GitBranch:              GitBranch,
		GitRemote:              GitRemote,
		MarkdownPreviewEnabled: site.Preview.Markdown.Enabled == nil || *site.Preview.Markdown.Enabled,
		LocalPreview:           cloneLocalPreviewConfig(site.Preview.LocalPreview),
		PreviewDeployment:      site.Preview.Deployment,
	}
}

func CurrentSiteRuntime() SiteRuntime {
	localPreview := LocalPreviewConfig{Enabled: boolPointer(LocalLivePreviewEnabled)}
	if LocalLivePreviewEnabled {
		if previewURL, err := LocalPreviewURL(DefaultSiteID); err == nil {
			localPreview.URL = previewURL
		}
	}

	return SiteRuntime{
		ID:                     DefaultSiteID,
		Name:                   "Current",
		RepoPath:               RepoPath,
		Generator:              SiteGenerator,
		Runtime:                GeneratorRuntime,
		PublishMode:            SitePublishMode,
		ContentDir:             ContentDir,
		ProductionContentDir:   ContentDir,
		StaticDir:              StaticDir,
		PublicDir:              PublicDir,
		PublicPath:             PublicPath,
		PreviewURL:             PreviewURL,
		HugoServerPort:         HugoServerPort,
		HugoServerBind:         HugoServerBind,
		ArticleMediaDir:        ArticleMediaDir,
		StaticMediaDir:         StaticMediaDir,
		SnippetPaths:           append([]string(nil), SnippetPaths...),
		AppURL:                 GetAppURL(),
		GitUserEmail:           GitUserEmail,
		GitUserName:            GitUserName,
		GitBranch:              GitBranch,
		GitRemote:              GitRemote,
		MarkdownPreviewEnabled: MarkdownPreviewEnabled,
		LocalPreview:           localPreview,
		PreviewDeployment: DeploymentPreviewConfig{
			Provider: PreviewDeploymentProvider,
			CloudflarePages: CloudflarePagesConfig{
				AccountID:   CloudflarePagesAccountID,
				ProjectName: CloudflarePagesProjectName,
				APITokenEnv: CloudflarePagesAPITokenEnv,
			},
			AccessProtected: PreviewDeploymentAccessProtected,
		},
	}
}

func (runtime SiteRuntime) SiteConfig() SiteConfig {
	return SiteConfig{
		ID:              runtime.ID,
		Name:            runtime.Name,
		RepoPath:        runtime.RepoPath,
		Generator:       runtime.Generator,
		Runtime:         runtime.Runtime,
		Publish:         SitePublishConfig{Mode: normalizePublishMode(runtime.PublishMode)},
		ContentDir:      runtime.ContentDir,
		StaticDir:       runtime.StaticDir,
		PublicDir:       runtime.PublicDir,
		PreviewURL:      runtime.PreviewURL,
		HugoServerPort:  runtime.HugoServerPort,
		HugoServerBind:  runtime.HugoServerBind,
		ArticleMediaDir: runtime.ArticleMediaDir,
		StaticMediaDir:  runtime.StaticMediaDir,
		SnippetPaths:    append([]string(nil), runtime.SnippetPaths...),
		Preview: SitePreviewConfig{
			Markdown:     MarkdownPreviewConfig{Enabled: boolPointer(runtime.MarkdownPreviewEnabled)},
			LocalPreview: cloneLocalPreviewConfig(runtime.LocalPreview),
			Deployment:   runtime.PreviewDeployment,
		},
	}
}
