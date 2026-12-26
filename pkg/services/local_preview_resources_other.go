//go:build !linux

package services

// The sampler requires Linux procfs and process groups.
func (m *LocalPreviewManager) watchPreviewResources() {}
