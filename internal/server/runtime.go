// runtime.go 提供 HTTP 服务器实例化、基于 Context 的优雅停机运行循环，以及 Oracle 连接池的初始化与关闭封装。
package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"github.com/oracle/go-oracledb/v26/oracle"
	"net"
	"net/http"
	"time"
)

// NewHTTPServer 构造带防慢连接超时与 1 MiB 请求头上限的标准 HTTP 服务器。
func NewHTTPServer(address string, handler http.Handler) *http.Server {
	return &http.Server{Addr: address, Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 1 << 20}
}

// Serve 在指定监听器上启动 HTTP 服务并监听 ctx 取消信号执行最长 10 秒的优雅关闭。
// 若优雅停机超时则退化为强制 Close，返回前等待关停协程完全退出以避免 goroutine 泄漏。
func Serve(ctx context.Context, srv *http.Server, listener net.Listener) error {
	stopped := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(stopped)
		select {
		case <-ctx.Done():
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			// 优雅关停超时或失败时强制断开活跃连接，避免进程挂死。
			if srv.Shutdown(shutdownCtx) != nil {
				_ = srv.Close()
			}
		case <-finished:
		}
	}()
	err := srv.Serve(listener)
	close(finished)
	<-stopped
	// 仅 http.ErrServerClosed 属于预期的优雅退出，其余错误统一收敛上报。
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return errors.New("HTTP server stopped unexpectedly")
}

// OpenOracle 根据配置建立 go-oracledb 连接池，并统一收敛驱动错误为 errSessionStore 防止泄露连接凭据。
func OpenOracle(c Config) (*sql.DB, error) {
	config := oracle.NewOracleDriverConfig()
	config.ConnectDescriptor = fmt.Sprintf("%s:%d/%s", c.OracleHost, c.OraclePort, c.OracleService)
	config.Credentials.User = c.OracleUser
	config.Credentials.Password = c.OraclePassword
	connector, e := oracle.NewOracleConnector(config)
	if e != nil {
		return nil, errSessionStore
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(c.PoolMax)
	db.SetMaxIdleConns(c.PoolMin)
	db.SetConnMaxLifetime(30 * time.Minute)
	db.SetConnMaxIdleTime(5 * time.Minute)
	return db, nil
}

// CloseOracle 关闭 Oracle 连接池，并将底层关闭失败统一转换为 errSessionStore。
func CloseOracle(db *sql.DB) error {
	if db.Close() != nil {
		return errSessionStore
	}
	return nil
}
