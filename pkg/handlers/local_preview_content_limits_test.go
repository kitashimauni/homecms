package handlers

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestPreviewContentAdmission(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	for i := 0; i < 4; i++ {
		release := admitPreviewContent(c, t.Name())
		if release == nil {
			t.Fatal("rejected within limit")
		}
		defer release()
	}
	if admitPreviewContent(c, t.Name()) != nil || c.Writer.Status() != 429 || c.Writer.Header().Get("Retry-After") != "1" {
		t.Fatal("expected retryable rejection")
	}
}

type previewSlowBody struct{}

func (previewSlowBody) Read([]byte) (int, error) { return 0, os.ErrDeadlineExceeded }

func TestPreviewContentBodyLimits(t *testing.T) {
	for _, tc := range []struct {
		body io.Reader
		want int
	}{
		{strings.NewReader(`{"content":"` + strings.Repeat("a", 8<<20) + `"}`), 413},
		{previewSlowBody{}, 503},
	} {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(http.MethodPost, "/", tc.body)
		if bindPreviewContent(c, &localPreviewContentRequest{}) || c.Writer.Status() != tc.want {
			t.Fatalf("status = %d, want %d", c.Writer.Status(), tc.want)
		}
	}
}
