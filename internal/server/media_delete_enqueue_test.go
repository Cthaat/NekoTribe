package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"os"
	"slices"
	"testing"
)

type deleteProofFixture struct {
	roles []string
	mode  string
}

func (p *deleteProofFixture) Reserve(_ context.Context, _ *sql.Tx, o MediaDeleteObject) (MediaDeleteIdentity, error) {
	p.roles = append(p.roles, o.Role)
	if o.StoreKind != "local" || o.StoreID != "test-volume" || o.MediaID != 20 || o.OwnerID != 42 {
		return MediaDeleteIdentity{}, errMediaStorage
	}
	key := o.Key
	if o.Role == "thumb" {
		switch p.mode {
		case "unproven":
			return MediaDeleteIdentity{}, errMediaStorage
		case "conflict":
			key += ".previous-generation"
		}
	}
	return MediaDeleteIdentity{"fenced-sha256", bytesDigest([]byte(key))}, nil
}
func (*deleteProofFixture) WithClaim(context.Context, *sql.Tx, MediaDeleteIntent, func(*os.Root) (MediaDeleteDecision, error)) (MediaDeleteDecision, error) {
	panic("physical cleanup during enqueue")
}

type enqueueConnector struct {
	state  *mediaDeleteDBState
	failAt int
}

func (c enqueueConnector) Driver() driver.Driver { return testDriver{} }
func (c enqueueConnector) Connect(context.Context) (driver.Conn, error) {
	return &enqueueConn{mediaDeleteConn: &mediaDeleteConn{&testConn{&c.state.driverState}, c.state}, failAt: c.failAt}, nil
}

type enqueueConn struct {
	*mediaDeleteConn
	failAt int
}

func (c *enqueueConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.state.reads = append(c.state.reads, listQueryCall{query, args})
	if c.state.mode == "shared" && args[2].Value == "posts/historical.jpg" {
		return &alertRows{values: []driver.Value{int64(1)}}, nil
	}
	return emptyRows{&c.state.driverState}, nil
}
func (c *enqueueConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	if c.failAt != 0 && len(c.state.writes)+1 == c.failAt {
		return nil, errors.New("injected insert failure")
	}
	return c.mediaDeleteConn.ExecContext(ctx, q, args)
}

func TestOrdinaryDeleteIntentInsertionUsesCallerTransaction(t *testing.T) {
	const key = "posts/images/fixture.png"
	for _, tc := range []struct {
		mode, thumb, medium string
		failAt, writes      int
		proofs              []string
		err                 error
	}{
		{"distinct", key + ".thumb.jpg", key + ".medium.jpg", 0, 3, []string{"original", "thumb", "medium"}, nil},
		{"insert-failed", key + ".thumb.jpg", key + ".medium.jpg", 2, 1, []string{"original", "thumb", "medium"}, errMediaSchema},
		{"shared", "posts/historical.jpg", "", 0, 0, nil, errMediaInUse},
		{"same", key, "", 0, 1, []string{"original", "thumb"}, nil},
		{"unproven", key, "", 0, 0, []string{"original", "thumb"}, errMediaSchema},
		{"conflict", key, "", 0, 0, []string{"original", "thumb"}, errMediaSchema},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			state := &mediaDeleteDBState{mode: tc.mode}
			db := sql.OpenDB(enqueueConnector{state, tc.failAt})
			defer db.Close()
			ctx := context.Background()
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			proof := &deleteProofFixture{mode: tc.mode}
			cfg := LocalStorageConfig{localStoreID: "test-volume", DeleteAdapter: proof}
			err = enqueueMediaDelete(ctx, tx, cfg, StorageURLPolicy{}, 20, 42, key, "/storage/"+key, "/uploads/"+tc.thumb+"?size=1", tc.medium)
			if err != tc.err || len(state.writes) != tc.writes || !slices.Equal(proof.roles, tc.proofs) || state.commits != 0 {
				t.Fatal(err, state.commits, state.writes, proof.roles)
			}
			for i, write := range state.writes {
				if len(write.args) != 8 || write.args[1].Value != tc.proofs[i] || write.args[4].Value != "test-volume" {
					t.Fatal(write.args)
				}
			}
		})
	}
}
