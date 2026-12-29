package server

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

type maintenanceTask struct {
	name              string
	interval, timeout time.Duration
	run               func(context.Context) error
}

func maintenanceTasks(raw string) ([]string, error) {
	var tasks []string
	for _, field := range strings.Split(raw, ",") {
		name := strings.TrimSpace(field)
		switch name {
		case "export", "media-delete", "multipart-reconcile", "call-history", "ban-expiry", "post-drafts", "push":
			if slices.Contains(tasks, name) {
				return nil, errConfig
			}
			tasks = append(tasks, name)
		default:
			return nil, errConfig
		}
	}
	return tasks, nil
}

func (s OracleSessions) maintenancePlan(names []string, cfg RefreshConfig, once bool, output io.Writer, push *PushDeliveryWorker) ([]maintenanceTask, error) {
	var tasks []maintenanceTask
	for _, name := range names {
		task := maintenanceTask{name: name, interval: time.Minute}
		switch name {
		case "push":
			if push == nil || !push.Enabled {
				return nil, errConfig
			}
			task.interval = 2 * time.Second
			task.run = func(ctx context.Context) error {
				for ctx.Err() == nil {
					// Drain the current bounded lease before honoring shutdown.
					worked, err := push.RunOnce(context.WithoutCancel(ctx))
					if err != nil || once || !worked {
						return err
					}
				}
				return nil
			}
		case "export":
			if !b31Enabled() || !exportQueueEnabled() {
				return nil, errConfig
			}
			task.interval = 10 * time.Second
			task.run = func(ctx context.Context) error { return runExportPass(ctx, s.DB, once, output) }
		case "media-delete":
			kind, store := cfg.LocalStorage.cleanupBinding()
			if !cfg.LocalStorage.mediaDraft || kind == "" {
				return nil, errConfig
			}
			task.timeout = 8 * time.Minute
			task.run = func(ctx context.Context) error { return s.sweepMediaDeletes(ctx, cfg, kind, store) }
		case "multipart-reconcile":
			c := cfg.LocalStorage
			if !c.mediaDraft || c.s3 == nil || !storeIDPattern.MatchString(c.storeID) {
				return nil, errConfig
			}
			var cursor multipartCursor
			task.timeout = 21 * time.Minute
			task.run = func(ctx context.Context) error { return s.sweepMultipart(ctx, cfg, &cursor) }
		case "call-history":
			if !cfg.callHistory.read && !cfg.callHistory.record {
				return nil, errConfig
			}
			task.timeout = 8 * time.Second
			task.run = func(ctx context.Context) error { return s.purgeCallHistory(ctx, cfg.callHistory) }
		case "ban-expiry":
			task.interval = time.Duration(banExpiry.IntervalSeconds) * time.Second
			task.timeout, task.run = 25*time.Second, s.sweepExpiredBans
		case "post-drafts":
			task.interval = time.Duration(postDrafts.SweepInterval) * time.Second
			task.timeout = 25 * time.Second
			task.run = func(ctx context.Context) error { return s.sweepPostDrafts(ctx, cfg) }
		default:
			return nil, errConfig
		}
		tasks = append(tasks, task)
	}
	return tasks, nil
}

func (task maintenanceTask) iteration(ctx context.Context) error {
	if task.timeout == 0 {
		// Export drains its in-flight transaction under its own deadline.
		return task.run(ctx)
	}
	run, stop := context.WithTimeout(context.WithoutCancel(ctx), task.timeout)
	defer stop()
	return task.run(run)
}

func runMaintenance(ctx context.Context, tasks []maintenanceTask, once bool) error {
	if once {
		var failed error
		for _, task := range tasks {
			if ctx.Err() != nil {
				break
			}
			if task.iteration(ctx) != nil {
				log.Printf("maintenance task %s incomplete", task.name)
				failed = errors.New("maintenance incomplete")
			}
		}
		return failed
	}
	// Independent, serial loops prevent a slow storage provider from starving
	// the other queues or overlapping its own next iteration.
	var workers sync.WaitGroup
	for _, task := range tasks {
		workers.Go(func() {
			for ctx.Err() == nil {
				if task.iteration(ctx) != nil {
					log.Printf("maintenance task %s incomplete", task.name)
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(task.interval):
				}
			}
		})
	}
	workers.Wait()
	return nil
}

func workerHandler(t *telemetry) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/metrics", t.scrape)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		if time.Now().Unix()-maintenanceStats.heartbeat.Load() > 30 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, "ok\n")
	})
	return mux
}

func workerHeartbeat(ctx context.Context, interval time.Duration) {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			maintenanceStats.heartbeat.Store(now.Unix())
		}
	}
}

func RunMaintenanceWorker(ctx context.Context, once bool, output io.Writer) error {
	names, err := maintenanceTasks(os.Getenv("NEKO_MAINTENANCE_TASKS"))
	if err != nil {
		return err
	}
	return runMaintenanceWorker(ctx, names, once, output)
}

func RunPushWorker(ctx context.Context, once bool) error {
	return runMaintenanceWorker(ctx, []string{"push"}, once, io.Discard)
}

func runMaintenanceWorker(ctx context.Context, names []string, once bool, output io.Writer) error {
	enablePush := slices.Contains(names, "push")
	if enablePush && (os.Getenv("NEKO_PUSH_WORKER") != "1" || !b31Enabled()) {
		return errConfig
	}
	config, err := LoadConfig(os.LookupEnv)
	if err != nil {
		return err
	}
	if slices.Contains(names, "post-drafts") {
		publisher, err := NewConfiguredUserEventPublisher(os.LookupEnv)
		if err != nil {
			return err
		}
		defer publisher.Close()
		config.Refresh.NotificationPublisher = publisher
	}
	db, err := OpenOracle(config)
	if err != nil {
		return err
	}
	defer CloseOracle(db)
	var push *PushDeliveryWorker
	if enablePush {
		push = &PushDeliveryWorker{
			Enabled: true, Store: OraclePushDeliveryStore{DB: db},
			Channels: PushChannels{
				VAPIDPublicKey:    os.Getenv("NEKO_B31_VAPID_PUBLIC_KEY"),
				VAPIDPrivateKey:   os.Getenv("NEKO_B31_VAPID_PRIVATE_KEY"),
				VAPIDContact:      os.Getenv("NEKO_B31_VAPID_CONTACT"),
				FCMProject:        os.Getenv("NEKO_PUSH_FCM_PROJECT"),
				FCMAccessToken:    os.Getenv("NEKO_PUSH_FCM_ACCESS_TOKEN"),
				APNsTopic:         os.Getenv("NEKO_PUSH_APNS_TOPIC"),
				APNsProviderToken: os.Getenv("NEKO_PUSH_APNS_TOKEN"),
			},
		}
	}
	tasks, err := (OracleSessions{DB: db}).maintenancePlan(names, config.Refresh, once, output, push)
	if err != nil {
		return err
	}
	ctx, stop := context.WithCancel(config.Refresh.WithSchemaCatalog(ctx))
	defer stop()
	var background sync.WaitGroup
	var serveErr error
	maintenanceStats.heartbeat.Store(time.Now().Unix())
	if addr := os.Getenv("NEKO_MAINTENANCE_HTTP_ADDR"); addr != "" {
		listener, err := net.Listen("tcp", addr)
		if err != nil {
			return err
		}
		t := newTelemetry(config.Refresh.metricsToken)
		t.oracle = db
		t.push = push
		srv := NewHTTPServer(addr, workerHandler(t))
		background.Go(func() {
			serveErr = Serve(ctx, srv, listener)
			stop()
		})
	}
	background.Go(func() { workerHeartbeat(ctx, 10*time.Second) })
	err = runMaintenance(ctx, tasks, once)
	stop()
	background.Wait()
	return errors.Join(err, serveErr)
}
