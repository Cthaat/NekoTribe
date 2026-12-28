package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"net"
	"net/http"
	"reflect"
	"sync"
	"time"

	"github.com/oracle/go-oracledb/v26/oracle"
)

func NewHTTPServer(address string, handler http.Handler) *http.Server {
	return &http.Server{Addr: address, Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 1 << 20}
}
func Serve(ctx context.Context, srv *http.Server, listener net.Listener) error {
	stopped := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(stopped)
		select {
		case <-ctx.Done():
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if srv.Shutdown(shutdownCtx) != nil {
				_ = srv.Close()
			}
		case <-finished:
		}
	}()
	err := srv.Serve(listener)
	close(finished)
	<-stopped
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return errors.New("HTTP server stopped unexpectedly")
}
func OpenOracle(c Config) (*sql.DB, error) {
	config := oracle.NewOracleDriverConfig()
	config.ConnectDescriptor = fmt.Sprintf("%s:%d/%s", c.OracleHost, c.OraclePort, c.OracleService)
	config.Credentials.User = c.OracleUser
	config.Credentials.Password = c.OraclePassword
	connector, e := oracle.NewOracleConnector(config)
	if e != nil {
		return nil, errSessionStore
	}
	db := sql.OpenDB(cursorClosingConnector{connector: connector})
	db.SetMaxOpenConns(c.PoolMax)
	db.SetMaxIdleConns(c.PoolMin)
	db.SetConnMaxLifetime(30 * time.Minute)
	db.SetConnMaxIdleTime(5 * time.Minute)
	return db, nil
}
func CloseOracle(db *sql.DB) error {
	if db.Close() != nil {
		return errSessionStore
	}
	return nil
}

// Keep the statement alive until its rows are closed, even for one-shot
// queries. The caller may stop reading before exhausting the cursor.
type cursorClosingConnector struct {
	connector driver.Connector
}

func (c cursorClosingConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &cursorClosingConn{conn: conn}, nil
}

func (c cursorClosingConnector) Driver() driver.Driver {
	return c.connector.Driver()
}

type cursorClosingConn struct {
	conn driver.Conn
}

func (c *cursorClosingConn) Prepare(query string) (driver.Stmt, error) {
	return c.conn.Prepare(query)
}

func (c *cursorClosingConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	if pc, ok := c.conn.(driver.ConnPrepareContext); ok {
		return pc.PrepareContext(ctx, query)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	stmt, err := c.conn.Prepare(query)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		_ = stmt.Close()
		return nil, err
	}
	return stmt, nil
}

func (c *cursorClosingConn) Close() error {
	return c.conn.Close()
}

func (c *cursorClosingConn) Begin() (driver.Tx, error) {
	return c.conn.Begin()
}

func (c *cursorClosingConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if bt, ok := c.conn.(driver.ConnBeginTx); ok {
		return bt.BeginTx(ctx, opts)
	}
	// A legacy Begin cannot enforce either option.
	if opts.ReadOnly || opts.Isolation != 0 {
		return nil, errors.New("transaction options require driver support")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	tx, err := c.conn.Begin()
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

func (c *cursorClosingConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	if ec, ok := c.conn.(driver.ExecerContext); ok {
		return ec.ExecContext(ctx, query, args)
	}
	return nil, driver.ErrSkip
}

func (c *cursorClosingConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	stmt, err := c.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	var rows driver.Rows
	if sqc, ok := stmt.(driver.StmtQueryContext); ok {
		rows, err = sqc.QueryContext(ctx, args)
	} else {
		values := make([]driver.Value, len(args))
		for i, a := range args {
			if a.Name != "" {
				_ = stmt.Close()
				return nil, errors.New("named parameters require statement context support")
			}
			values[i] = a.Value
		}
		if err = ctx.Err(); err == nil {
			rows, err = stmt.Query(values)
		}
	}
	if err != nil {
		_ = stmt.Close()
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		_ = rows.Close()
		_ = stmt.Close()
		return nil, err
	}
	wrapped := &cursorClosingRows{rows: rows, stmt: stmt}
	if nrs, ok := rows.(driver.RowsNextResultSet); ok {
		return &cursorClosingNextRows{cursorClosingRows: wrapped, next: nrs}, nil
	}
	return wrapped, nil
}

func (c *cursorClosingConn) Ping(ctx context.Context) error {
	if p, ok := c.conn.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

func (c *cursorClosingConn) ResetSession(ctx context.Context) error {
	if sr, ok := c.conn.(driver.SessionResetter); ok {
		return sr.ResetSession(ctx)
	}
	return nil
}

func (c *cursorClosingConn) IsValid() bool {
	if v, ok := c.conn.(driver.Validator); ok {
		return v.IsValid()
	}
	return true
}

func (c *cursorClosingConn) CheckNamedValue(nv *driver.NamedValue) error {
	if nvc, ok := c.conn.(driver.NamedValueChecker); ok {
		return nvc.CheckNamedValue(nv)
	}
	return driver.ErrSkip
}

type cursorClosingRows struct {
	rows driver.Rows
	stmt driver.Stmt
	once sync.Once
	err  error
}

func (r *cursorClosingRows) Columns() []string {
	return r.rows.Columns()
}

func (r *cursorClosingRows) Next(dest []driver.Value) error {
	return r.rows.Next(dest)
}

func (r *cursorClosingRows) Close() error {
	r.once.Do(func() {
		rowsErr := r.rows.Close()
		stmtErr := r.stmt.Close()
		if rowsErr != nil {
			r.err = rowsErr
		} else {
			r.err = stmtErr
		}
	})
	return r.err
}

func (r *cursorClosingRows) ColumnTypeDatabaseTypeName(index int) string {
	if ct, ok := r.rows.(driver.RowsColumnTypeDatabaseTypeName); ok {
		return ct.ColumnTypeDatabaseTypeName(index)
	}
	return ""
}

func (r *cursorClosingRows) ColumnTypeLength(index int) (int64, bool) {
	if ct, ok := r.rows.(driver.RowsColumnTypeLength); ok {
		return ct.ColumnTypeLength(index)
	}
	return 0, false
}

func (r *cursorClosingRows) ColumnTypeNullable(index int) (bool, bool) {
	if ct, ok := r.rows.(driver.RowsColumnTypeNullable); ok {
		return ct.ColumnTypeNullable(index)
	}
	return false, false
}

func (r *cursorClosingRows) ColumnTypePrecisionScale(index int) (int64, int64, bool) {
	if ct, ok := r.rows.(driver.RowsColumnTypePrecisionScale); ok {
		return ct.ColumnTypePrecisionScale(index)
	}
	return 0, 0, false
}

func (r *cursorClosingRows) ColumnTypeScanType(index int) reflect.Type {
	if ct, ok := r.rows.(driver.RowsColumnTypeScanType); ok {
		return ct.ColumnTypeScanType(index)
	}
	return reflect.TypeFor[interface{}]()
}

type cursorClosingNextRows struct {
	*cursorClosingRows
	next driver.RowsNextResultSet
}

func (r *cursorClosingNextRows) HasNextResultSet() bool {
	return r.next.HasNextResultSet()
}

func (r *cursorClosingNextRows) NextResultSet() error {
	return r.next.NextResultSet()
}
