package main

import (
	"context"
	"fmt"
	"io"
)

type workerRunner func(context.Context, bool, io.Writer) error

func workerCommand(ctx context.Context, args []string, stdout, stderr io.Writer, maintenance, export workerRunner) int {
	once := len(args) == 2 && args[1] == "--once"
	if len(args) != 1 && !once {
		fmt.Fprintf(stderr, "usage: nekotribe-go %s [--once]\n", args[0])
		return 2
	}
	run, name := maintenance, "maintenance"
	if args[0] == "export-worker" {
		run, name = export, "export"
	}
	if run(ctx, once, stdout) != nil {
		fmt.Fprintln(stderr, name, "worker failed")
		return 1
	}
	return 0
}
