package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/Cthaat/NekoTribe/backend-go/internal/server"
)

func pushWorkerCommand() bool {
	if len(os.Args) < 2 || os.Args[1] != "push-worker" {
		return false
	}
	once := len(os.Args) == 3 && os.Args[2] == "--once"
	if len(os.Args) != 2 && !once {
		fmt.Fprintln(os.Stderr, "usage: nekotribe-go push-worker [--once]")
		os.Exit(2)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := server.RunPushWorker(ctx, once)
	cancel()
	if err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, "push worker disabled or unavailable")
		os.Exit(1)
	}
	return true
}
