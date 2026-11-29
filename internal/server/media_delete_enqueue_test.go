package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"os"
	"testing"
)

type deleteProofFixture struct{ roles []string }

func (p *deleteProofFixture) Reserve(_ context.Context, _ *sql.Tx, o MediaDeleteObject) (MediaDeleteIdentity, error) {
	p.roles = append(p.roles, o.Role)
	if o.StoreKind != "local" || o.StoreID != "test-volume" || o.MediaID != 20 || o.OwnerID != 42 {
		return MediaDeleteIdentity{}, errMediaStorage
	}
	return MediaDeleteIdentity{"fenced-sha256", bytesDigest([]byte(o.Key))}, nil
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

func TestOrdinaryDeleteBlocksSharedHistoricalThumbnailBeforeReserve(t *testing.T) {
	state := &mediaDeleteDBState{mode: "shared"}
	db := sql.OpenDB(enqueueConnector{state: state})
	defer db.Close()
	ctx := context.Background()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	proof := new(deleteProofFixture)
	cfg := LocalStorageConfig{localStoreID: "test-volume", DeleteAdapter: proof}
	err = enqueueMediaDelete(ctx, tx, cfg, StorageURLPolicy{}, 20, 42, "posts/original.jpg", "", "/uploads/posts/historical.jpg?size=1", "")
	if err != errMediaInUse || len(proof.roles) != 0 || len(state.writes) != 0 || len(state.reads) != 2 {
		t.Fatal(err, proof.roles, state.writes, state.reads)
	}
}

func TestOrdinaryDeleteIntentInsertionUsesCallerTransaction(t *testing.T) {
	for _, failAt := range []int{0, 2} {
		state := new(mediaDeleteDBState)
		db := sql.OpenDB(enqueueConnector{state, failAt})
		ctx := context.Background()
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		proof := new(deleteProofFixture)
		cfg := LocalStorageConfig{localStoreID: "test-volume", DeleteAdapter: proof}
		key := "posts/images/fixture.png"
		err = enqueueMediaDelete(ctx, tx, cfg, StorageURLPolicy{}, 20, 42, key, "/storage/"+key, "/storage/"+key+".thumb.jpg", key+".medium.jpg")
		if (err != nil) != (failAt != 0) || state.commits != 0 {
			t.Fatal(err, state.commits)
		}
		if failAt == 2 {
			if len(state.writes) != 1 || len(proof.roles) != 2 {
				t.Fatal(state.writes, proof.roles)
			}
		} else {
			if len(state.writes) != 3 || len(proof.roles) != 3 {
				t.Fatal(state.writes, proof.roles)
			}
			for index, role := range []string{"original", "thumb", "medium"} {
				args := state.writes[index].args
				if proof.roles[index] != role || len(args) != 8 || args[1].Value != role || args[4].Value != "test-volume" {
					t.Fatal(proof.roles, args)
				}
			}
		}
		if err := tx.Rollback(); err != nil {
			t.Fatal(err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
