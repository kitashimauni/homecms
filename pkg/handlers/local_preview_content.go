package handlers

import (
	"context"
	"errors"
	"hugo-cms/pkg/services"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

// Admit only configured sites, before decoding or allocating request bodies.
var previewContentSlots sync.Map

type localPreviewContentRequest struct {
	ClientID    string                 `json:"client_id,omitempty"`
	Revision    uint64                 `json:"revision"`
	Path        string                 `json:"path"`
	Content     string                 `json:"content,omitempty"`
	FrontMatter map[string]interface{} `json:"frontmatter,omitempty"`
	Body        string                 `json:"body,omitempty"`
	Format      string                 `json:"format,omitempty"`
}

func UpdateLocalPreviewContent(c *gin.Context) {
	runtime, err := requestedRuntime(c)
	if err != nil {
		ErrorBadRequest(c, err.Error())
		return
	}
	if runtime.LocalPreview.Enabled == nil || !*runtime.LocalPreview.Enabled {
		ErrorConflict(c, "Local Live Preview is disabled for this site")
		return
	}
	release := admitPreviewContent(c, runtime.ID)
	if release == nil {
		return
	}
	defer release()
	updateCtx, finish := context.WithTimeout(c.Request.Context(), 20*time.Second)
	defer finish()
	var req localPreviewContentRequest
	if !bindPreviewContent(c, &req) {
		return
	}
	if len(req.ClientID) > 64 {
		ErrorBadRequest(c, "Invalid preview client ID")
		return
	}
	if strings.TrimSpace(req.Path) == "" || req.Revision == 0 {
		ErrorBadRequest(c, "path and positive revision are required")
		return
	}

	var finalContent []byte
	if req.FrontMatter != nil {
		finalContent, err = services.ConstructFileContent(req.FrontMatter, req.Body, req.Format)
		if err != nil {
			ErrorBadRequest(c, "Failed to construct preview content: "+err.Error())
			return
		}
	} else {
		finalContent = []byte(req.Content)
	}
	ctx, cancel := context.WithTimeout(updateCtx, services.DefaultLocalPreviewStopTimeout)
	if err := services.RecoverLocalPreviewForRuntime(ctx, runtime); err != nil {
		cancel()
		slog.Warn("Failed to rebuild Local Live Preview workspace before content update", "site", runtime.ID, "error", err)
		c.AbortWithStatus(http.StatusServiceUnavailable)
		return
	}
	cancel()

	workspaceManager, err := services.DefaultLocalPreviewWorkspaceManager()
	if err != nil {
		ErrorInternal(c, "Local preview workspace is unavailable")
		return
	}
	if updateCtx.Err() != nil {
		c.AbortWithStatus(http.StatusServiceUnavailable)
		return
	}
	workspace, created, applied, err := workspaceManager.UpdateFromClient(updateCtx, req.ClientID, runtime, req.Path, req.Revision, finalContent, func() error {
		if err := updateCtx.Err(); err != nil {
			return err
		}
		return services.DefaultLocalPreviewManager().InvalidateArticleURL(runtime, req.Path)
	})
	if err != nil {
		if errors.Is(err, services.ErrLocalPreviewStaleUpdate) {
			ErrorConflict(c, "Superseded preview update")
			return
		}
		if errors.Is(err, services.ErrLocalPreviewCleanupTransition) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			c.AbortWithStatus(http.StatusServiceUnavailable)
			return
		}
		if errors.Is(err, services.ErrLocalPreviewMetadataInvalidation) {
			ErrorInternal(c, "Failed to synchronize Local Live Preview metadata")
			return
		}
		ErrorBadRequest(c, err.Error())
		return
	}

	if created {
		ctx, cancel := context.WithTimeout(c.Request.Context(), services.DefaultLocalPreviewStopTimeout)
		stopErr := services.DefaultLocalPreviewManager().Stop(ctx, runtime.ID)
		cancel()
		if stopErr != nil {
			slog.Error("Failed to switch Local Live Preview to shadow content", "site", runtime.ID, "error", stopErr)
			ErrorInternal(c, "Failed to switch Local Live Preview to shadow content")
			return
		}
	}

	c.JSON(http.StatusOK, gin.H{
		"status":      "updated",
		"applied":     applied,
		"revision":    workspace.Revision,
		"preview_url": runtime.LocalPreview.URL,
	})
}

func admitPreviewContent(c *gin.Context, siteID string) func() {
	value, _ := previewContentSlots.LoadOrStore(siteID, make(chan struct{}, 4))
	slots := value.(chan struct{})
	select {
	case slots <- struct{}{}:
		return func() { <-slots }
	default:
		c.Header("Retry-After", "1")
		c.AbortWithStatus(http.StatusTooManyRequests)
		return nil
	}
}

func bindPreviewContent(c *gin.Context, req *localPreviewContentRequest) bool {
	controller := http.NewResponseController(c.Writer)
	if controller.SetReadDeadline(time.Now().Add(10*time.Second)) == nil {
		defer controller.SetReadDeadline(time.Time{})
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8<<20)
	if err := c.ShouldBindJSON(req); err != nil {
		var tooLarge *http.MaxBytesError
		var timeout net.Error
		switch {
		case errors.As(err, &tooLarge):
			c.AbortWithStatus(http.StatusRequestEntityTooLarge)
		case errors.As(err, &timeout) && timeout.Timeout():
			c.AbortWithStatus(http.StatusServiceUnavailable)
		default:
			ErrorBadRequest(c, "Invalid JSON")
		}
		return false
	}
	return true
}
