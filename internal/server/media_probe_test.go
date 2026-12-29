package server

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestMediaProbeMapping(t *testing.T) {
	sample := []byte(`{"streams":[{"codec_type":"audio","duration":"5.2"},{"codec_type":"video","width":640,"height":360,"duration":"9.2"}],"format":{"duration":"12.5"}}`)
	result, ok := parseMediaProbe(sample)
	if !ok || result.Width == nil || *result.Width != 640 || result.Height == nil || *result.Height != 360 || result.Duration == nil || *result.Duration != 13 {
		t.Fatal(result, ok)
	}
	result, ok = parseMediaProbe([]byte(`{"streams":[{"codec_type":"audio","duration":"3.4"}],"format":{}}`))
	if !ok || result.Width != nil || result.Duration == nil || *result.Duration != 3 {
		t.Fatal(result, ok)
	}
	result, ok = parseMediaProbe([]byte(`{"streams":[{"codec_type":"audio","duration":"3.4"}],"format":{"duration":"N/A"}}`))
	if !ok || result.Duration != nil {
		t.Fatal(result, ok)
	}
	if _, ok := parseMediaProbe([]byte("invalid")); ok {
		t.Fatal("invalid JSON accepted")
	}
	result, ok = parseMediaProbe([]byte(`{"streams":[{"codec_type":"video","width":0,"height":2.7}],"format":{"duration":"-0.4"}}`))
	if !ok || result.Width != nil || result.Height != nil || result.Duration != nil {
		t.Fatal(result, ok)
	}
}

const probeHelperSleep = 5 * time.Second

func TestFFProbeHelper(t *testing.T) {
	mode := os.Getenv("NEKO_TEST_PROBE_MODE")
	if mode == "" {
		return
	}
	// Advance the shared file offset so the probe must rewind it on return.
	if runtime.GOOS != "windows" {
		data, err := io.ReadAll(os.Stdin)
		if err != nil || string(data) != "data" {
			os.Exit(1)
		}
	}
	const sample = `{"format":{"duration":"1.6"},"streams":[]}`
	switch mode {
	case "valid":
		if runtime.GOOS == "windows" {
			index := slices.Index(os.Args, "-protocol_whitelist")
			path := os.Args[len(os.Args)-1]
			if index < 0 || index+1 >= len(os.Args) || os.Args[index+1] != "file" || !filepath.IsAbs(path) {
				os.Exit(1)
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != "data" {
				os.Exit(1)
			}
		}
		fmt.Print(sample)
	case "large":
		fmt.Print(sample, strings.Repeat(" ", 70000))
	case "wait":
		time.Sleep(probeHelperSleep)
		fmt.Print(sample)
	}
	os.Exit(0)
}

func TestMediaProbeLimitsAndRestoresFile(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.CreateTemp(t.TempDir(), "media-")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err = file.WriteString("data"); err != nil {
		t.Fatal(err)
	}
	// Re-executing a race-instrumented test binary adds startup and exit delays.
	for _, tc := range []struct {
		mode    string
		timeout time.Duration
		wantErr error
	}{
		{"valid", 3 * time.Second, nil},
		{"large", 3 * time.Second, nil},
		{"wait", 300 * time.Millisecond, context.DeadlineExceeded},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Setenv("NEKO_TEST_PROBE_MODE", tc.mode)
			if _, err := file.Seek(0, io.SeekEnd); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), tc.timeout)
			defer cancel()
			start := time.Now()
			result := probeMedia(ctx, file, "audio/wav", probeOptions{Binary: binary, PrefixArgs: []string{"-test.run=^TestFFProbeHelper$", "--"}})
			elapsed := time.Since(start)
			if err := ctx.Err(); err != tc.wantErr {
				t.Errorf("context error = %v, want %v", err, tc.wantErr)
			}
			if tc.mode == "wait" && elapsed >= probeHelperSleep {
				t.Errorf("probe took %v, expected cancellation before helper finished", elapsed)
			}
			if tc.mode == "valid" {
				if result.Duration == nil || *result.Duration != 2 {
					t.Errorf("expected rounded duration of 2s, got %+v", result)
				}
			} else if result != (richMediaMetadata{}) {
				t.Errorf("expected empty metadata, got %+v", result)
			}
			if position, err := file.Seek(0, io.SeekCurrent); err != nil || position != 0 {
				t.Errorf("file position = %d, want 0 (err = %v)", position, err)
			}
		})
	}
}
