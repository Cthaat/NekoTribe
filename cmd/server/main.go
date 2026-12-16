// 本文件是 NekoTribe Go 后端服务的主程序入口，负责分发离线运维子命令并编排完整 HTTP 会话服务的生命周期。
// 支持 --check-config 离线配置校验、skills 技能维护、post-revisions 审批抹除以及默认常驻 HTTP 服务模式；
// 常驻模式下依次装配 Redis 事件/限流/AI 配额、本地在线状态桥接、JWT 编解码器与 Oracle 数据库，并管理后台清扫协程的启动与优雅退出。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"github.com/Cthaat/NekoTribe/backend-go/internal/server"
)

// main 解析命令行首参路由到离线运维子命令，未命中子命令时启动常驻后端服务。
func main() {
	// 离线配置校验模式：仅校验认证密钥与 Redis 配置合法性，不建立数据库连接。
	if len(os.Args) > 1 && os.Args[1] == "--check-config" {
		if len(os.Args) != 2 {
			fmt.Fprintln(os.Stderr, "usage: nekotribe-go --check-config")
			os.Exit(2)
		}
		config, err := server.LoadConfig(os.LookupEnv)
		if err == nil {
			err = checkConfig(config)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("go backend configuration valid (offline)")
		return
	}
	// 技能配置运维子命令：在 15 秒超时内执行维护并将结构化结果输出至 stdout。
	if len(os.Args) > 1 && os.Args[1] == "skills" {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		result, err := server.RunSkillMaintenance(ctx, os.Args[2:], os.LookupEnv)
		cancel()
		if err == nil {
			err = json.NewEncoder(os.Stdout).Encode(result)
			if err != nil {
				err = errors.New("SKILL_CONFIG_OPERATION_FAILED")
			}
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	// 帖子修订历史抹除子命令：在 30 秒超时内执行已审批的物理抹除操作。
	if len(os.Args) > 1 && os.Args[1] == "post-revisions" {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		id, err := server.RunApprovedPostErasure(ctx, os.Args[2:], os.LookupEnv)
		cancel()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"post_id": id, "erased": true}); err != nil {
			os.Exit(1)
		}
		return
	}
	if run() != nil {
		fmt.Fprintln(os.Stderr, "backend startup or shutdown failed")
		os.Exit(1)
	}
}

// checkConfig 离线校验 JWT 签名配置和 Redis 通知源配置的合法性，并立即释放临时创建的客户端资源。
func checkConfig(config server.Config) error {
	if _, err := newTokenManager(config); err != nil {
		return err
	}
	source, err := server.NewRedisNotificationSource(os.LookupEnv)
	if err != nil {
		return errors.New("invalid Redis configuration")
	}
	if source.Close() != nil {
		return errors.New("Redis configuration check failed")
	}
	return nil
}

// newTokenManager 基于配置中的访问/刷新密钥和系统时钟构造 JWT 令牌管理器，对底层错误做脱敏包装。
func newTokenManager(config server.Config) (*auth.TokenManager, error) {
	manager, err := auth.NewTokenManager([]byte(config.AccessKey), []byte(config.RefreshKey), time.Now)
	if err != nil {
		return nil, errors.New("invalid authentication configuration")
	}
	return manager, nil
}

// run 装配全部运行期依赖、执行数据库与通话历史预检、启动后台周期任务并运行 HTTP 服务器直至收到终止信号。
// 使用命名返回值 err 以便在函数返回前捕获数据库关闭阶段可能出现的异常。
func run() (err error) {
	// 1. 加载核心环境配置，并依次初始化 Redis 订阅、事件发布、OTP/准入限流与 AI 配额组件。
	config, e := server.LoadConfig(os.LookupEnv)
	if e != nil {
		return e
	}
	redisEvents, e := server.NewRedisNotificationSource(os.LookupEnv)
	if e != nil {
		return e
	}
	defer redisEvents.Close()
	redisPublisher, e := server.NewConfiguredUserEventPublisher(os.LookupEnv)
	if e != nil {
		return e
	}
	defer redisPublisher.Close()
	otpLimiter, e := server.NewRedisOTPSendLimiter(os.LookupEnv)
	if e != nil {
		return e
	}
	defer otpLimiter.Close()
	// OTP 发送限流器同时复用为全局准入控制和验证码尝试次数限流器。
	config.Refresh.Admission = otpLimiter
	config.Refresh.OTPSendLimiter = otpLimiter
	config.Refresh.OTPAttemptLimiter = otpLimiter
	aiQuota, e := server.NewRedisAIModelQuota(os.LookupEnv)
	if e != nil {
		return e
	}
	defer aiQuota.Close()
	config.Refresh.AIModelQuotaLimiter = aiQuota
	// 2. 构造本地在线状态事件桥接器，将 Redis 广播与本机实时订阅统一接入通知、频道和私聊通道。
	localPresence, e := server.NewLocalPresenceEvents(redisEvents, redisPublisher)
	if e != nil {
		return e
	}
	defer localPresence.Close()
	config.Refresh.NotificationEvents = localPresence
	config.Refresh.ChatChannelEvents = localPresence
	config.Refresh.DirectEvents = localPresence
	config.Refresh.NotificationPublisher = redisPublisher
	config.Refresh.PresencePublisher = localPresence
	// 3. 初始化 JWT 编解码器与 Oracle 数据库连接池，并在退出链路中确保连接关闭错误不被吞掉。
	codec, e := newTokenManager(config)
	if e != nil {
		return e
	}
	db, e := server.OpenOracle(config)
	if e != nil {
		return e
	}
	defer func() {
		if server.CloseOracle(db) != nil {
			err = errors.New("database shutdown failed")
		}
	}()
	// 4. 在开放端口监听前执行 15 秒启动预检：验证数据库 schema/连通性并初始化通话历史状态。
	preflight, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	repo := server.OracleSessions{DB: db}
	e = repo.Preflight(preflight)
	if e == nil {
		e = localPresence.ConfigureCallHistory(preflight, repo, config.Refresh)
	}
	cancel()
	if e != nil {
		return e
	}
	// 5. 绑定 TCP 监听端口，并注册 SIGINT/SIGTERM 优雅停机上下文与 SchemaCatalog 元数据。
	listener, e := net.Listen("tcp", net.JoinHostPort(config.Host, strconv.Itoa(config.Port)))
	if e != nil {
		return errors.New("listener unavailable")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	ctx = config.Refresh.WithSchemaCatalog(ctx)
	// 6. 拉起全部后台常驻协程（通话历史、帖子修订清理、媒体删除、分片清理、封禁到期、草稿清理），
	// 并通过独立的 done 通道确保停机时所有后台任务完全退出后再释放 DB 与 Redis 资源。
	callHistoryDone := make(chan struct{})
	go func() { defer close(callHistoryDone); localPresence.RunCallHistory(ctx, repo, config.Refresh) }()
	sweeperDone := make(chan struct{})
	draftSweeperDone := make(chan struct{})
	revisionsSweeperDone := make(chan struct{})
	multipartSweepDone := make(chan struct{})
	mediaDeleteSweepDone := make(chan struct{})
	go func() {
		defer close(revisionsSweeperDone)
		repo.RunPostRevisionSweep(ctx, config.Refresh)
	}()
	go func() { defer close(mediaDeleteSweepDone); repo.RunMediaDeleteSweep(ctx, config.Refresh) }()
	go func() { defer close(multipartSweepDone); repo.RunMultipartSweep(ctx, config.Refresh) }()
	go func() {
		defer close(sweeperDone)
		repo.RunBanExpiry(ctx)
	}()
	go func() {
		defer close(draftSweeperDone)
		repo.RunPostDraftSweep(ctx, config.Refresh)
	}()
	defer func() {
		stop()
		<-sweeperDone
		<-draftSweeperDone
		<-callHistoryDone
		<-revisionsSweeperDone
		<-multipartSweepDone
		<-mediaDeleteSweepDone
	}()
	// 7. 组装业务 HTTP 路由与依赖健康检查（Oracle + Redis Ping）就绪探针，阻塞提供服务直至上下文取消。
	handler := server.NewHandlerWithConfig(codec, repo, config.Cors, config.Refresh)
	handler = server.WithReadiness(handler, config.Cors, db.PingContext, redisEvents.Ping)
	fmt.Println("nekotribe go native session service listening")
	return server.Serve(ctx, server.NewHTTPServer(listener.Addr().String(), handler), listener)
}
