package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/server"
)

// Register at the beginning of main with: if pushWorkerCommand() { return }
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
	err := runPushWorker(ctx, once)
	cancel()
	if err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, "push worker disabled or unavailable")
		os.Exit(1)
	}
	return true
}

func runPushWorker(ctx context.Context, once bool) error {
	if os.Getenv("NEKO_PUSH_WORKER") != "1" || os.Getenv("GO_B31_ENABLE") == "0" {
		return errors.New("push worker disabled")
	}
	config, err := server.LoadConfig(os.LookupEnv)
	if err != nil {
		return err
	}
	db, err := server.OpenOracle(config)
	if err != nil {
		return err
	}
	defer server.CloseOracle(db)
	worker := server.PushDeliveryWorker{
		Enabled: true, Store: server.OraclePushDeliveryStore{DB: db},
		Channels: server.PushChannels{
			VAPIDPublicKey:    os.Getenv("NEKO_B31_VAPID_PUBLIC_KEY"),
			VAPIDPrivateKey:   os.Getenv("NEKO_B31_VAPID_PRIVATE_KEY"),
			VAPIDContact:      os.Getenv("NEKO_B31_VAPID_CONTACT"),
			FCMProject:        os.Getenv("NEKO_PUSH_FCM_PROJECT"),
			FCMAccessToken:    os.Getenv("NEKO_PUSH_FCM_ACCESS_TOKEN"),
			APNsTopic:         os.Getenv("NEKO_PUSH_APNS_TOPIC"),
			APNsProviderToken: os.Getenv("NEKO_PUSH_APNS_TOKEN"),
		},
	}
	for ctx.Err() == nil {
		worked, err := worker.RunOnce(ctx)
		if err != nil || once {
			return err
		}
		if !worked {
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(2 * time.Second):
			}
		}
	}
	return nil
}
