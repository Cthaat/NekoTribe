// call_history_lifecycle.go 管理 B2.2 通话历史子系统的启动前置核验与后台工作协程生命周期：
// 启动前校验隔离 Redis 凭据、写入来源背书与 Oracle Schema；运行期并行驱动通话超时回收队列、
// 终态事实落库与 Redis ACK 队列，以及每分钟一次的 Oracle 保留期清理循环。
package server

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"sync"
	"time"
)

// ConfigureCallHistory 在服务开始接收 WebSocket 连接前执行准入校验并装配持久化 WebRTC 存储：
// 若开启记录功能，必须具备 verified-r2-isolated-no-reuse 部署背书、可用 Redis 客户端与就绪的 Oracle B2.2 Schema。
// ConfigureCallHistory runs before accepting sockets. The source attestation
// covers the isolated Redis persistence/slot, drained legacy writers, clock
// bounds and the non-reusable Oracle conversation ID domain.
func (h *LocalPresenceEvents) ConfigureCallHistory(ctx context.Context, repo OracleSessions, cfg RefreshConfig) error {
	if !cfg.callHistory.record {
		return nil
	}
	if cfg.callHistory.recordingBasis != "verified-r2-isolated-no-reuse" || h.publisher == nil {
		return errors.New("call recording authority is not verified")
	}
	client, ok := h.publisher.client.(webRTCRedisClient)
	if !ok {
		return errors.New("call recording state unavailable")
	}
	tx, err := repo.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return errors.New("call recording schema unavailable")
	}
	defer tx.Rollback()
	if readyB22Catalog(ctx, tx, cfg.callHistory.catalog, "call-history") != nil {
		return errors.New("call recording schema unavailable")
	}
	h.callHistory = &durableWebRTCStore{client: client}
	return nil
}

// callDeadlineEvent 将超时终结前的通话阶段映射为需广播给客户端的信令事件（振铃超时发 timeout，已应答超期发 hangup）。
func callDeadlineEvent(call webRTCCall) string {
	if call.stage == "ringing" {
		return webRTCTimeout
	}
	return webRTCHangup
}

// RunCallHistory 启动并阻塞等待通话历史后台守护协程，直至 ctx 取消后全部安全退出：
// 当开启持久化写入时启动 deadlines 超时回收器与 pending 落库消费器；开启读或写时均启动保留期清理器。
func (h *LocalPresenceEvents) RunCallHistory(ctx context.Context, repo OracleSessions, cfg RefreshConfig) {
	store := h.callHistory
	var workers sync.WaitGroup
	if store != nil {
		deadlines, _, pending := historyRedisKeys()
		workers.Add(2)
		// 协程 1：扫描 Redis deadlines 到期通话，触发 Lua recover 强制收敛并在确认超时时广播信令。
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
		// 协程 2：消费 Redis pending 终态队列，将校验后的通话事实持久化到 Oracle，仅在写库成功（nil）后执行 ACK。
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
	if cfg.callHistory.read || store != nil {
		workers.Add(1)
		// 协程 3：定时执行 Oracle 通话历史 90 天滚动保留期与抑制表清理。
		go func() {
			defer workers.Done()
			sweepCallHistory(ctx, repo, cfg.callHistory)
		}()
	}
	workers.Wait()
}

// sweepCallHistory 每分钟以 8 秒超时触发一次 Oracle 保留期清理，异常仅记录日志而不中断循环。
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

// runCallQueue 每秒推进一轮 Redis ZSCAN 队列游标，并把到期元素逐一交给 apply 处理。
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

// walkCallWork 扫描指定 ZSET 的单页到期成员并调用回调：
// 扫描失败时保持原游标以便重试；单项处理失败或格式异常时保留在队列中等待后续权威重试。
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
