package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
)

func TestMaintenanceWorkerCommands(t *testing.T) {
	for _, name := range []string{"maintenance-worker", "export-worker"} {
		for _, tc := range []struct {
			flags string
			fail  bool
			want  int
		}{
			{"", false, 0}, {"--once", false, 0}, {"--once", true, 1}, {"--bad", false, 2}, {"--once --once", false, 2},
		} {
			var stderr bytes.Buffer
			calls := 0
			runner := func(command string) workerRunner {
				return func(_ context.Context, once bool, _ io.Writer) error {
					calls++
					if name != command || once != (tc.flags == "--once") {
						t.Fatalf("incorrect dispatch for %s %s", name, tc.flags)
					}
					if tc.fail {
						return errors.New("private SQL detail")
					}
					return nil
				}
			}
			args := append([]string{name}, strings.Fields(tc.flags)...)
			got := workerCommand(t.Context(), args, io.Discard, &stderr, runner("maintenance-worker"), runner("export-worker"))
			if got != tc.want || calls != 1 && tc.want != 2 || calls != 0 && tc.want == 2 || strings.Contains(stderr.String(), "private") {
				t.Fatalf("%v returned %d after %d calls: %s", args, got, calls, stderr.String())
			}
		}
	}
}

func TestMaintenanceWorkerInprocessSwitch(t *testing.T) {
	for _, value := range []string{"", "0", "1", "false", " 0"} {
		t.Setenv("NEKO_INPROCESS_SWEEPERS", value)
		var wg sync.WaitGroup
		ran := false
		startSweepers(&wg, inProcessSweepers(), func() { ran = true })
		wg.Wait()
		if ran != (value != "0") {
			t.Fatalf("switch %q started=%v", value, ran)
		}
	}
}
