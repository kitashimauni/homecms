package services

import "time"

// PreviewUsage is a sample of the managed process group, including the wrapper.
// CPU is expressed in percent of one core. A zero timestamp means no sample.
type PreviewUsage struct {
	PID        int       `json:"pid"`
	Processes  int       `json:"processes"`
	RSSBytes   uint64    `json:"rss_bytes"`
	CPUPercent float64   `json:"cpu_percent"`
	SampledAt  time.Time `json:"sampled_at"`
}

// Protected by LocalPreviewManager.mu. Retain just the last sample per site,
// including after a trip so that the reason can be investigated.
type previewResourceMonitor struct {
	running bool
	latest  map[string]PreviewUsage
}

func (m *LocalPreviewManager) PreviewResourceStatus(siteID string) PreviewUsage {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.resourceMonitor.latest[siteID]
}
