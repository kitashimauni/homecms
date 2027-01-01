package handlers

import (
	"errors"
	"hugo-cms/pkg/services"
	"net/http"

	"github.com/gin-gonic/gin"
)

func ListPendingArticleDeletions(c *gin.Context) {
	runtime, err := requestedRuntime(c)
	if err != nil {
		ErrorBadRequest(c, err.Error())
		return
	}
	paths, err := services.PendingArticleDeletionsForRuntime(c.Request.Context(), runtime)
	if err != nil {
		if errors.Is(err, services.ErrProductionPublishConflict) {
			ErrorConflict(c, "The production branch is not checked out; synchronize the repository first")
			return
		}
		ErrorInternal(c, "Failed to list pending article deletions")
		return
	}
	c.JSON(http.StatusOK, gin.H{"paths": paths})
}
