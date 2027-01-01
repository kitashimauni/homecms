package handlers

import (
	"bytes"
	"encoding/json"
	"errors"
	"hugo-cms/pkg/config"
	"hugo-cms/pkg/services"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-contrib/sessions"
	"github.com/gin-contrib/sessions/cookie"
	"github.com/gin-gonic/gin"
)

func TestDeploymentDraftPathsIncludesOnlyReferencedMedia(t *testing.T) {
	repo := t.TempDir()
	runtime := config.SiteRuntime{RepoPath: repo, ContentDir: "content", StaticDir: "static"}
	writeDeploymentTestFile(t, filepath.Join(repo, "content", "posts", "hello.md"), "---\ntitle: Hello\n---\n![hero](/images/hero.png)\n![local](local.webp)\n")
	writeDeploymentTestFile(t, filepath.Join(repo, "static", "images", "hero.png"), "image")
	writeDeploymentTestFile(t, filepath.Join(repo, "static", "images", "unrelated.png"), "image")
	writeDeploymentTestFile(t, filepath.Join(repo, "content", "posts", "local.webp"), "image")

	got, err := deploymentDraftPaths(runtime, "posts/hello.md")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"content/posts/hello.md", "static/images/hero.png", "content/posts/local.webp"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("deploymentDraftPaths() = %#v, want %#v", got, want)
	}
}

func TestDeploymentStateResponseOnlyLinksFailedCloudflareDeploymentLogs(t *testing.T) {
	now := time.Now().UTC()
	runtime := config.SiteRuntime{PreviewDeployment: config.DeploymentPreviewConfig{
		Provider:        "cloudflare_pages",
		CloudflarePages: config.CloudflarePagesConfig{AccountID: "account", ProjectName: "project"},
	}}
	state := services.DraftPreviewState{DeploymentID: "deployment", Status: services.PreviewDeploymentFailed, CreatedAt: now, UpdatedAt: now}
	response := deploymentStateResponse(runtime, state)
	if response["log_url"] != "https://dash.cloudflare.com/account/pages/view/project/deployment" {
		t.Fatalf("log_url = %q", response["log_url"])
	}
	state.Status = services.PreviewDeploymentBuilding
	response = deploymentStateResponse(runtime, state)
	if _, ok := response["log_url"]; ok {
		t.Fatal("building deployment unexpectedly exposed a log link")
	}
}

func TestHandleDeploymentErrorReturnsConflictForPublishInvariantFailures(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, err := range []error{
		services.ErrDraftPreviewArticleMismatch,
		services.ErrDraftPreviewNotReady,
		services.ErrDraftPreviewStale,
		services.ErrDraftPreviewBranchMoved,
	} {
		recorder := httptest.NewRecorder()
		context, _ := gin.CreateTestContext(recorder)
		handleDeploymentError(context, "publish", err)
		if recorder.Code != http.StatusConflict {
			t.Fatalf("error %v status = %d, want 409", err, recorder.Code)
		}
	}
}

func TestHandlePublishErrorClassifiesSafeFailureReasons(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tests := []struct {
		name       string
		err        error
		statusCode int
		code       string
		message    string
	}{
		{name: "stale preview", err: services.ErrDraftPreviewStale, statusCode: http.StatusConflict, code: publishPreviewStaleCode, message: "stale"},
		{name: "branch moved", err: services.ErrDraftPreviewBranchMoved, statusCode: http.StatusConflict, code: publishBranchMovedCode, message: "branch"},
		{name: "git push", err: errors.New("push draft branch: remote rejected secret details"), statusCode: http.StatusBadGateway, code: publishGitPushCode, message: "branch push"},
		{name: "pull request", err: errors.New("GitHub API returned HTTP 500 with token details"), statusCode: http.StatusBadGateway, code: publishPullRequestCode, message: "pull request"},
		{name: "token", err: errors.New("GitHub token is required"), statusCode: http.StatusUnauthorized, code: ErrCodeUnauthorized, message: "session token"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(recorder)
			handleDeploymentError(context, "publish", test.err)

			if recorder.Code != test.statusCode {
				t.Fatalf("status = %d, want %d; body = %s", recorder.Code, test.statusCode, recorder.Body.String())
			}
			var response APIError
			if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
				t.Fatal(err)
			}
			if response.Code != test.code || !strings.Contains(strings.ToLower(response.Message), test.message) {
				t.Fatalf("response = %#v, want code %q and message containing %q", response, test.code, test.message)
			}
			if strings.Contains(strings.ToLower(response.Message), "secret") || strings.Contains(strings.ToLower(response.Message), "token details") {
				t.Fatalf("response leaked internal details: %#v", response)
			}
		})
	}
}

func writeDeploymentTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestValidatePublishTargetRequiresDirectOptIn(t *testing.T) {
	runtime := config.SiteRuntime{GitBranch: "production", PublishMode: config.PublishModeDirect}
	if err := validatePublishTarget(runtime, config.PublishModeDirect, deploymentPreviewRequest{}); err == nil {
		t.Fatal("old client allowed direct push without explicit confirmation")
	}
	if err := validatePublishTarget(runtime, config.PublishModeDirect, deploymentPreviewRequest{PublishMethod: config.PublishModeDirect, PublishBranch: "main"}); err == nil {
		t.Fatal("wrong destination accepted")
	}
	if err := validatePublishTarget(runtime, config.PublishModeDirect, deploymentPreviewRequest{PublishMethod: config.PublishModeDirect, PublishBranch: "production"}); err != nil {
		t.Fatal(err)
	}
	if err := validatePublishTarget(runtime, config.PublishModePullRequest, deploymentPreviewRequest{PublishMethod: config.PublishModeDirect, PublishBranch: "production"}); err == nil {
		t.Fatal("caller changed site's publish method")
	}
	if err := validatePublishTarget(runtime, config.PublishModePullRequest, deploymentPreviewRequest{}); err != nil {
		t.Fatal("legacy PR client rejected")
	}
}

func TestPublishChangesAndStalePRCurrentSource(t *testing.T) {
	gin.SetMode(gin.TestMode)
	repo := t.TempDir()
	runGit := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return string(out)
	}
	runGit("init", "-b", "main")
	article := filepath.Join(repo, "content", "article.md")
	writeDeploymentTestFile(t, article, "original\n")
	runGit("add", ".")
	runGit("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial")
	writeDeploymentTestFile(t, article, "confirmed\n")
	before := runGit("status", "--porcelain")
	originalSites, originalDefault, originalBranch := config.Sites, config.DefaultSiteID, config.GitBranch
	t.Cleanup(func() {
		config.Sites, config.DefaultSiteID, config.GitBranch = originalSites, originalDefault, originalBranch
	})
	config.DefaultSiteID, config.GitBranch = "review", "main"
	config.Sites = []config.SiteConfig{{
		ID: "review", RepoPath: repo, ContentDir: "content", StaticDir: "static",
		Publish: config.SitePublishConfig{Mode: config.PublishModePullRequest},
	}}
	router := gin.New()
	router.Use(sessions.Sessions("review-test", cookie.NewStore([]byte("01234567890123456789012345678901"))))
	router.Use(func(c *gin.Context) { sessions.Default(c).Set("access_token", "test-token"); c.Next() })
	router.POST("/admin/api/publish/changes", PublishChanges)
	router.POST("/admin/api/publish", PublishDeploymentPreview)
	post := func(path string, value deploymentPreviewRequest) *httptest.ResponseRecorder {
		t.Helper()
		body, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, path+"?site=review", bytes.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, request)
		return w
	}
	req := deploymentPreviewRequest{Path: "article.md", DraftID: "review-draft", Mode: "direct", PublishMethod: config.PublishModePullRequest, PublishBranch: "main"}
	w := post("/admin/api/publish/changes", req)
	if w.Code != http.StatusOK {
		t.Fatalf("plan status %d: %s", w.Code, w.Body)
	}
	var plan struct {
		Paths []string `json:"paths"`
		Tree  string   `json:"tree"`
		Diff  string   `json:"diff"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &plan); err != nil || !validPublishSHA(plan.Tree) ||
		!reflect.DeepEqual(plan.Paths, []string{"content/article.md"}) || !strings.Contains(plan.Diff, "+confirmed") {
		t.Fatalf("invalid plan %+v: %v", plan, err)
	}
	if got := runGit("status", "--porcelain"); got != before {
		t.Fatalf("plan changed real index or worktree: %q vs %q", got, before)
	}
	req.PublishTree = plan.Tree
	writeDeploymentTestFile(t, article, "changed in another tab\n")
	w = post("/admin/api/publish", req)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), publishPreviewStaleCode) {
		t.Fatalf("stale publish status %d: %s", w.Code, w.Body)
	}
	if refs := runGit("branch", "--list"); strings.Contains(refs, "review-draft") {
		t.Fatalf("created a draft despite stale plan: %s", refs)
	}
	req.PublishMethod = config.PublishModeDirect
	w = post("/admin/api/publish/changes", req)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "PUBLISH_TARGET_CHANGED") {
		t.Fatalf("policy mismatch status %d: %s", w.Code, w.Body)
	}
	req.PublishMethod, req.Mode, req.PreviewCommitSHA = config.PublishModePullRequest, "preview", "invalid"
	w = post("/admin/api/publish/changes", req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("unconfirmed preview status %d: %s", w.Code, w.Body)
	}
}
