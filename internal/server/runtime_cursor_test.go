package server

import (
	"context"
	"database/sql/driver"
	"errors"
	"io"
	"testing"
)

type trackingStmt struct {
	closes int
	err    error
	rows   *trackingRows
}

func (s *trackingStmt) Close() error {
	s.closes++
	return nil
}
func (s *trackingStmt) NumInput() int                              { return -1 }
func (s *trackingStmt) Exec([]driver.Value) (driver.Result, error) { return nil, driver.ErrSkip }
func (s *trackingStmt) Query([]driver.Value) (driver.Rows, error)  { return s.rows, s.err }
func (s *trackingStmt) QueryContext(context.Context, []driver.NamedValue) (driver.Rows, error) {
	return s.rows, s.err
}

type trackingRows struct {
	closes int
	done   bool
}

func (r *trackingRows) Columns() []string { return []string{"OK"} }
func (r *trackingRows) Close() error {
	r.closes++
	return nil
}
func (r *trackingRows) Next(dest []driver.Value) error {
	if r.done {
		return io.EOF
	}
	r.done = true
	dest[0] = int64(1)
	return nil
}

type trackingConn struct {
	stmt *trackingStmt
}

func (c *trackingConn) Prepare(string) (driver.Stmt, error) { return c.stmt, nil }
func (c *trackingConn) Close() error                        { return nil }
func (c *trackingConn) Begin() (driver.Tx, error)           { return nil, errors.New("unused") }

func TestCursorClosingConnClosesStmtOnRowsCloseAndError(t *testing.T) {
	rows := &trackingRows{}
	stmt := &trackingStmt{rows: rows}
	conn := &cursorClosingConn{conn: &trackingConn{stmt: stmt}}

	got, err := conn.QueryContext(context.Background(), "SELECT 1 FROM dual", nil)
	if err != nil {
		t.Fatalf("unexpected query error: %v", err)
	}
	if stmt.closes != 0 || rows.closes != 0 {
		t.Fatalf("expected open stmt/rows before Close, got stmt=%d rows=%d", stmt.closes, rows.closes)
	}
	if err := got.Close(); err != nil {
		t.Fatalf("unexpected close error: %v", err)
	}
	if err := got.Close(); err != nil {
		t.Fatalf("unexpected second close error: %v", err)
	}
	if stmt.closes != 1 || rows.closes != 1 {
		t.Fatalf("expected stmt & rows closed exactly once, got stmt=%d rows=%d", stmt.closes, rows.closes)
	}

	failStmt := &trackingStmt{err: errors.New("boom")}
	failConn := &cursorClosingConn{conn: &trackingConn{stmt: failStmt}}
	if _, err := failConn.QueryContext(context.Background(), "SELECT 1 FROM dual", nil); err == nil {
		t.Fatal("expected query error")
	}
	if failStmt.closes != 1 {
		t.Fatalf("expected failed query stmt to be closed once, got %d", failStmt.closes)
	}
}

type legacyCursorConn struct {
	driver.Conn
	stmt   driver.Stmt
	tx     *cursorTx
	cancel context.CancelFunc
	begins int
}

func (c *legacyCursorConn) Prepare(string) (driver.Stmt, error) { return c.stmt, nil }
func (c *legacyCursorConn) Begin() (driver.Tx, error) {
	c.begins++
	if c.cancel != nil {
		c.cancel()
	}
	return c.tx, nil
}

type cursorTx struct {
	driver.Tx
	rollbacks int
}

func (tx *cursorTx) Rollback() error {
	tx.rollbacks++
	return nil
}

func TestCursorClosingConnLegacyBeginTx(t *testing.T) {
	base := &legacyCursorConn{tx: &cursorTx{}}
	conn := &cursorClosingConn{conn: base}
	for _, opts := range []driver.TxOptions{{ReadOnly: true}, {Isolation: 1}} {
		if _, err := conn.BeginTx(context.Background(), opts); err == nil || base.begins != 0 {
			t.Fatal("unsupported transaction options must not reach Begin")
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	base.cancel = cancel
	if _, err := conn.BeginTx(ctx, driver.TxOptions{}); !errors.Is(err, context.Canceled) || base.tx.rollbacks != 1 {
		t.Fatal("cancellation during Begin must roll back the transaction")
	}
	if _, err := conn.BeginTx(ctx, driver.TxOptions{}); !errors.Is(err, context.Canceled) || base.begins != 1 {
		t.Fatal("a cancelled context must not begin a new transaction")
	}
	base.cancel = nil
	if tx, err := conn.BeginTx(context.Background(), driver.TxOptions{}); err != nil || tx != base.tx {
		t.Fatal("default transaction should pass through")
	}
}

type legacyCursorStmt struct {
	driver.Stmt
	rows   driver.Rows
	values []driver.Value
	cancel context.CancelFunc
	err    error
	closes int
}

func (s *legacyCursorStmt) Close() error {
	s.closes++
	return s.err
}

func (s *legacyCursorStmt) Query(args []driver.Value) (driver.Rows, error) {
	s.values = args
	if s.cancel != nil {
		s.cancel()
	}
	return s.rows, nil
}

func TestCursorClosingConnLegacyBindsAndCancellation(t *testing.T) {
	rows := &trackingRows{}
	stmt := &legacyCursorStmt{rows: rows}
	conn := &cursorClosingConn{conn: &legacyCursorConn{stmt: stmt}}
	args := []driver.NamedValue{{Ordinal: 1, Name: "id", Value: int64(7)}}
	if _, err := conn.QueryContext(context.Background(), "SELECT :id", args); err == nil || stmt.values != nil || stmt.closes != 1 {
		t.Fatal("named parameters must not become positional parameters")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stmt.cancel = cancel
	args[0].Name = ""
	if _, err := conn.QueryContext(ctx, "SELECT :1", args); !errors.Is(err, context.Canceled) {
		t.Fatal("expected cancellation after legacy query")
	}
	if len(stmt.values) != 1 || stmt.values[0] != int64(7) || rows.closes != 1 || stmt.closes != 2 {
		t.Fatal("expected positional argument and cleanup of both resources")
	}
}

type multipleCursorRows struct {
	trackingRows
	next bool
	err  error
}

func (r *multipleCursorRows) HasNextResultSet() bool { return r.next }
func (r *multipleCursorRows) NextResultSet() error {
	r.next = false
	return nil
}
func (r *multipleCursorRows) Close() error {
	r.closes++
	return r.err
}

func TestCursorClosingConnResultSetsAndConcurrentClose(t *testing.T) {
	for _, failRows := range []bool{false, true} {
		rows := &multipleCursorRows{next: true}
		stmt := &legacyCursorStmt{rows: rows, err: errors.New("statement close")}
		want := stmt.err
		if failRows {
			rows.err = errors.New("rows close")
			want = rows.err
		}
		conn := &cursorClosingConn{conn: &legacyCursorConn{stmt: stmt}}
		got, err := conn.QueryContext(context.Background(), "SELECT 1", nil)
		if err != nil {
			t.Fatal(err)
		}
		sets, ok := got.(driver.RowsNextResultSet)
		if !ok || !sets.HasNextResultSet() || sets.NextResultSet() != nil || sets.HasNextResultSet() || stmt.closes != 0 {
			t.Fatal("must preserve multiple result sets until close")
		}
		done := make(chan error, 4)
		for i := 0; i < cap(done); i++ {
			go func() { done <- got.Close() }()
		}
		for i := 0; i < cap(done); i++ {
			if err := <-done; err != want {
				t.Fatalf("unexpected close error: %v", err)
			}
		}
		if rows.closes != 1 || stmt.closes != 1 {
			t.Fatal("both resources must be closed exactly once")
		}
	}
}
