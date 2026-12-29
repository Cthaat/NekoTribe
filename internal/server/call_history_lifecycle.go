package server

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"sync"
	"time"
)

// ConfigureCallHistory runs before accepting sockets. The source attestation
// covers the isolated Redis persistence/slot, drained legacy writers, clock
// bounds and the non-reusable Oracle conversation ID domain.
func (h *LocalPresenceEvents) ConfigureCallHistory(ctx context.Context, repo OracleSessions, cfg RefreshConfig) error {
	return h.configureCallRecorder(cfg.callHistory, func() error {
		if repo.DB == nil {
			return errSessionStore
		}
		tx, err := repo.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return err
		}
		defer tx.Rollback()
		return readyB22Catalog(ctx, tx, cfg.callHistory.catalog, "call-history")
	})
}

func (h *LocalPresenceEvents) configureCallRecorder(cfg callHistoryConfig, checkSchema func() error) error {
	// Preflight may run again before startup. Never reuse a prior authorization.
	h.callHistory = nil
	if !cfg.record {
		return nil
	}
	if cfg.recordingBasis != "verified-r2-isolated-no-reuse" || h.publisher == nil {
		if cfg.recordExplicit {
			return errors.New("call recording authority is not verified")
		}
		log.Print("call history recording disabled: unverified source or missing publisher")
		return nil
	}
	client, ok := h.publisher.client.(webRTCRedisClient)
	if !ok {
		return errors.New("call recording state unavailable")
	}
	if checkSchema() != nil {
		return errors.New("call recording schema unavailable")
	}
	h.callHistory = &durableWebRTCStore{client: client}
	return nil
}

func callDeadlineEvent(call webRTCCall) string {
	if call.stage == "ringing" {
		return webRTCTimeout
	}
	return webRTCHangup
}

func (h *LocalPresenceEvents) RunCallHistory(ctx context.Context, repo OracleSessions, cfg RefreshConfig, sweep bool) {
	store := h.callHistory
	var workers sync.WaitGroup
	if store != nil {
		deadlines, _, pending := historyRedisKeys()
		workers.Add(2)
		go func() {
			defer workers.Done()
			runCallQueue(ctx, *store, deadlines, func(id string) error {
				call, found, err := store.find(ctx, id)
				if err != nil || !found {
					return errWebRTCState
				}
				step := webRTCTransition{action: "recover", id: id, actor: call.caller, peer: call.callee,
					conversation: call.conversation, client: call.callerClient, connection: call.callerConnection}
				status, ended, err := store.apply(ctx, step)
				if err != nil {
					return err
				}
				if status == "timeout" {
					q, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
					defer cancel()
					return h.publishWebRTCCall(q, callDeadlineEvent(ended), webRTCEvent{call: ended.webRTCIdentity},
						ended.caller, ended.callee)
				}
				return nil
			})
		}()
		go func() {
			defer workers.Done()
			runCallQueue(ctx, *store, pending, func(id string) error {
				fact, raw, err := store.claim(ctx, id)
				if err != nil || raw == "" {
					return err
				}
				q, cancel := context.WithTimeout(ctx, 6*time.Second)
				defer cancel()
				if err := repo.recordCallTerminal(q, cfg.callHistory, fact); err != nil {
					return err
				}
				return store.ack(ctx, id, raw)
			})
		}()
	}
	if sweep && (cfg.callHistory.read || store != nil) {
		workers.Add(1)
		go func() {
			defer workers.Done()
			sweepCallHistory(ctx, repo, cfg.callHistory)
		}()
	}
	workers.Wait()
}

func sweepCallHistory(ctx context.Context, repo OracleSessions, cfg callHistoryConfig) {
	maintenance := time.NewTicker(time.Minute)
	defer maintenance.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-maintenance.C:
			q, cancel := context.WithTimeout(ctx, 8*time.Second)
			err := repo.purgeCallHistory(q, cfg)
			cancel()
			if err != nil && ctx.Err() == nil {
				log.Print("call history retention sweep unavailable")
			}
		}
	}
}

func runCallQueue(ctx context.Context, store durableWebRTCStore, key string, apply func(string) error) {
	cursor := "0"
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			cursor = walkCallWork(ctx, store, key, cursor, apply)
		}
	}
}

func walkCallWork(ctx context.Context, store durableWebRTCStore, key, cursor string, apply func(string) error) string {
	next, ids, err := store.scanWork(ctx, key, cursor)
	if err != nil {
		if ctx.Err() == nil {
			log.Print("call history queue scan unavailable")
		}
		return cursor
	}
	incomplete := false
	for _, value := range ids {
		if ctx.Err() != nil {
			return next
		}
		id, ok := value.(string)
		if !ok || !webRTCClientID.MatchString(id) || apply(id) != nil {
			incomplete = true
		}
	}
	if incomplete {
		log.Print("call history work left pending for authoritative confirmation")
	}
	return next
}
