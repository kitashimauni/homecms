package services

import (
	"encoding/binary"
	"log/slog"
	"math/bits"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type previewBudget struct {
	rss, totalRSS uint64
	cpu, totalCPU float64
}

func previewLimits() previewBudget {
	limit := func(name string, fallback uint64) uint64 {
		key := "HOMECMS_LOCAL_PREVIEW_" + name
		value := os.Getenv(key)
		if value == "" {
			return fallback
		}
		n, err := strconv.ParseUint(value, 10, 32)
		if err != nil {
			slog.Warn("Invalid preview budget, using default", "key", key, "default", fallback)
			return fallback
		}
		return n
	}
	return previewBudget{
		rss:      limit("RSS_MIB", 2048) << 20,
		totalRSS: limit("TOTAL_RSS_MIB", 2560) << 20,
		cpu:      float64(limit("CPU_PERCENT", 250)),
		totalCPU: float64(limit("TOTAL_CPU_PERCENT", 300)),
	}
}

// Linux exports USER_HZ via AT_CLKTCK, independent of kernel CONFIG_HZ.
func previewClockTicks() float64 {
	data, _ := os.ReadFile("/proc/self/auxv")
	const word = bits.UintSize / 8
	read := func(b []byte) uint64 {
		if len(b) == 4 {
			return uint64(binary.NativeEndian.Uint32(b))
		}
		return binary.NativeEndian.Uint64(b)
	}
	for len(data) >= 2*word {
		if read(data[:word]) == 17 {
			if hz := read(data[word : 2*word]); hz > 0 {
				return float64(hz)
			}
		}
		data = data[2*word:]
	}
	return 100
}

type previewTask struct {
	pid, started string
	group        int
}

func parsePreviewStat(pid, line string) (previewTask, uint64, uint64, bool) {
	// comm (field 2) may itself contain spaces and parentheses.
	end := strings.LastIndexByte(line, ')')
	if end < 0 {
		return previewTask{}, 0, 0, false
	}
	f := strings.Fields(line[end+1:])
	if len(f) < 22 {
		return previewTask{}, 0, 0, false
	}
	group, e1 := strconv.Atoi(f[2])
	user, e2 := strconv.ParseUint(f[11], 10, 64)
	system, e3 := strconv.ParseUint(f[12], 10, 64)
	pages, e4 := strconv.ParseUint(f[21], 10, 64)
	return previewTask{pid, f[19], group}, user + system, pages * uint64(os.Getpagesize()), e1 == nil && e2 == nil && e3 == nil && e4 == nil
}

type previewSampler struct {
	hz       float64
	previous map[previewTask]uint64
	at       time.Time
}

// Scan once per manager. Do not charge a newly discovered process for CPU
// consumed before its first sample, nor subtract counters from exited PIDs.
func (s *previewSampler) sample(groups map[int]string, now time.Time) (map[string]PreviewUsage, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	current := make(map[previewTask]uint64)
	usage := make(map[string]PreviewUsage)
	elapsed := now.Sub(s.at).Seconds()
	for _, entry := range entries {
		pid := entry.Name()
		if _, err := strconv.Atoi(pid); err != nil {
			continue
		}
		data, err := os.ReadFile("/proc/" + pid + "/stat")
		if err != nil {
			continue // ephemeral task
		}
		task, ticks, rss, ok := parsePreviewStat(pid, string(data))
		site, owned := groups[task.group]
		if !ok || !owned {
			continue
		}
		current[task] = ticks
		u := usage[site]
		u.PID = task.group
		u.SampledAt = now
		u.Processes++
		u.RSSBytes += rss
		if prev, seen := s.previous[task]; seen && ticks >= prev && elapsed > 0 {
			u.CPUPercent += 100 * float64(ticks-prev) / s.hz / elapsed
		}
		usage[site] = u
	}
	s.previous, s.at = current, now
	return usage, nil
}

func sustainedPreviewCPU(since *time.Time, now time.Time, cpu, limit float64) bool {
	if limit == 0 || cpu < limit {
		*since = time.Time{}
		return false
	}
	if since.IsZero() {
		*since = now
	}
	return now.Sub(*since) >= 30*time.Second
}

type previewPressure struct {
	highSince map[int]time.Time
	totalHigh time.Time
}

// Select one group at a time, reassessing aggregate pressure after each stop.
func (p *previewPressure) exceeded(now time.Time, usage map[string]PreviewUsage, limits previewBudget, breakers map[string]previewBreaker) (string, string) {
	var totalRSS uint64
	var totalCPU float64
	var largest, busiest, hot string
	next := make(map[int]time.Time)
	for site, u := range usage {
		totalRSS += u.RSSBytes
		totalCPU += u.CPUPercent
		// A group awaiting termination still consumes resources. Its stop-only
		// worker owns retries, so it must not mask another eligible group.
		if breakers[site].reason != "" {
			continue
		}
		if u.RSSBytes > usage[largest].RSSBytes {
			largest = site
		}
		if u.CPUPercent > usage[busiest].CPUPercent {
			busiest = site
		}
		since := p.highSince[u.PID]
		if sustainedPreviewCPU(&since, now, u.CPUPercent, limits.cpu) && u.CPUPercent > usage[hot].CPUPercent {
			hot = site
		}
		next[u.PID] = since
	}
	p.highSince = next
	totalHot := sustainedPreviewCPU(&p.totalHigh, now, totalCPU, limits.totalCPU)
	if limits.rss > 0 && usage[largest].RSSBytes >= limits.rss {
		return largest, "preview RSS limit"
	}
	if hot != "" {
		return hot, "sustained preview CPU limit"
	}
	if largest != "" && limits.totalRSS > 0 && totalRSS >= limits.totalRSS {
		return largest, "aggregate preview RSS limit"
	}
	if busiest != "" && totalHot {
		return busiest, "sustained aggregate preview CPU limit"
	}
	return "", ""
}

func (m *LocalPreviewManager) watchPreviewResources() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.resourceMonitor.running {
		m.resourceMonitor.running = true
		go m.monitorPreviewGroups()
	}
}

func (m *LocalPreviewManager) monitorPreviewGroups() {
	limits := previewLimits()
	sampler := previewSampler{hz: previewClockTicks()}
	var pressure previewPressure
	var nextLog time.Time
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for range tick.C {
		groups := make(map[int]string)
		owners := make(map[string]*managedLocalPreviewProcess)
		m.mu.Lock()
		for site, proc := range m.processes {
			if proc != nil && proc.cmd != nil && proc.cmd.Process != nil {
				groups[proc.cmd.Process.Pid] = site
				owners[site] = proc
			}
		}
		if len(groups) == 0 {
			m.resourceMonitor.running = false
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()

		now := time.Now()
		usage, err := sampler.sample(groups, now)
		report := !now.Before(nextLog)
		if report {
			nextLog = now.Add(time.Minute)
			if err != nil || len(usage) < len(groups) {
				slog.Warn("Incomplete preview procfs sample", "groups", len(groups), "sampled", len(usage), "error", err)
			}
			for site, u := range usage {
				slog.Info("Preview group usage", "site", site, "usage", u)
			}
		}

		m.mu.Lock()
		if m.resourceMonitor.latest == nil {
			m.resourceMonitor.latest = make(map[string]PreviewUsage)
		}
		for site, u := range usage {
			if m.processes[site] != owners[site] || previewGroupReused(owners[site]) {
				delete(usage, site)
				continue
			}
			m.resourceMonitor.latest[site] = u
		}
		site, reason := pressure.exceeded(now, usage, limits, m.breakers)
		if site != "" {
			// Startup may still own the site lock. Record the trip before
			// signalling, and leave reaping and teardown to the Wait path.
			proc := owners[site]
			m.blockPreviewLocked(site, reason)
			err = signalLocalPreviewProcess(proc.cmd, proc.tree, true)
		}
		m.mu.Unlock()
		if site != "" {
			slog.Error("Preview budget exceeded", "site", site, "reason", reason, "usage", usage[site], "signal_error", err)
		}
	}
}

// Linux reserves a PGID as long as any member survives. Once Wait has
// reaped the original leader, a live PID with that number means reuse.
// Never target the replacement, even if the old slot is still mapped.
func previewGroupReused(p *managedLocalPreviewProcess) bool {
	if !p.exited() || p.cmd == nil || p.cmd.Process == nil {
		return false
	}
	err := syscall.Kill(p.cmd.Process.Pid, 0)
	return err == nil || err == syscall.EPERM
}
