package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

type partReceipt struct {
	Number int    `xml:"PartNumber"`
	ETag   string `xml:"ETag"`
}

func receipts(f map[string]json.RawMessage) ([]partReceipt, bool) {
	var list []map[string]json.RawMessage
	if len(f) != 1 || json.Unmarshal(f["parts"], &list) != nil || len(list) < 1 || len(list) > 63 {
		return nil, false
	}
	result := make([]partReceipt, len(list))
	for i, row := range list {
		p := &result[i]
		if len(row) != 2 || json.Unmarshal(row["part_number"], &p.Number) != nil || p.Number != i+1 || json.Unmarshal(row["etag"], &p.ETag) != nil {
			return nil, false
		}
		t := p.ETag
		if len(t) < 3 || utf8.RuneCountInString(t) > 256 || t[0] != '"' || t[len(t)-1] != '"' || strings.ContainsAny(t[1:len(t)-1], "\"\r\n") {
			return nil, false
		}
	}
	return result, true
}
func receiptFingerprint(parts []partReceipt) string {
	var b strings.Builder
	b.WriteByte('[')
	for i, p := range parts {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, "[%d,\"", p.Number)
		for _, r := range p.ETag {
			switch r {
			case '"', '\\':
				b.WriteByte('\\')
				b.WriteRune(r)
			case '\b':
				b.WriteString("\\b")
			case '\f':
				b.WriteString("\\f")
			case '\n':
				b.WriteString("\\n")
			case '\r':
				b.WriteString("\\r")
			case '\t':
				b.WriteString("\\t")
			default:
				if r < 32 {
					fmt.Fprintf(&b, "\\u%04x", r)
				} else {
					b.WriteRune(r)
				}
			}
		}
		b.WriteString("\"]")
	}
	b.WriteByte(']')
	d := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(d[:])
}

const dbUTC = "SYS_EXTRACT_UTC(SYSTIMESTAMP)"

func (s OracleSessions) takeUpload(ctx context.Context, id string, owner int64, parts []partReceipt, cfg LocalStorageConfig) (uploadSession, error) {
	return s.claimByFingerprint(ctx, id, owner, receiptFingerprint(parts), len(parts), cfg, false)
}
func (s OracleSessions) claimByFingerprint(ctx context.Context, id string, owner int64, fp string, count int, cfg LocalStorageConfig, resumeOnly bool) (uploadSession, error) {
	var u uploadSession
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return u, e
	}
	defer tx.Rollback()
	var receipt, alt, desc sql.NullString
	var openTime, leased int
	e = tx.QueryRowContext(ctx, `SELECT upload_id,owner_id,media_id,access_scope,file_name,mime_type,expected_size,expected_sha256,alt_text,description,store_id,staging_key,provider_upload_id,state,receipt_sha256,lease_epoch,
 CASE WHEN expires_at>`+dbUTC+` THEN 1 ELSE 0 END, CASE WHEN lease_until>`+dbUTC+` THEN 1 ELSE 0 END FROM n_media_upload_sessions WHERE upload_id=:id AND owner_id=:owner FOR UPDATE NOWAIT`, id, owner).Scan(&u.ID, &u.Owner, &u.MediaID, &u.Scope, &u.Name, &u.MIME, &u.Size, &u.Digest, &alt, &desc, &u.Store, &u.Stage, &u.Provider, &u.State, &receipt, &u.Epoch, &openTime, &leased)
	if errors.Is(e, sql.ErrNoRows) {
		return u, claimError(404)
	}
	if oracleErrorCode(e, "ORA-00054") {
		return u, claimError(409)
	}
	if e != nil {
		return u, e
	}
	u.Alt, u.Description = alt.String, desc.String
	u.Fingerprint = fp
	if resumeOnly && (u.State != "verifying" || receipt.String != fp || !uploadSHA.MatchString(fp)) {
		return u, claimError(409)
	}
	switch u.State {
	case "rejected", "expired":
		return u, claimError(404)
	case "open":
		if openTime == 0 {
			return u, claimError(404)
		}
	case "verifying", "complete":
		if u.Fingerprint != receipt.String {
			return u, claimError(409)
		}
	default:
		return u, claimError(503)
	}
	if !resumeOnly && count != partCount(u.Size) {
		return u, claimError(400)
	}
	if !u.validStore(cfg) {
		return u, claimError(503)
	}
	if u.Scope != "public" && u.Scope != "chat" && u.Scope != "post" {
		return u, claimError(503)
	}
	if u.Scope != "public" {
		if e = checkMultipartScope(ctx, tx); e != nil {
			return u, e
		}
	}
	if u.State == "complete" {
		return u, nil
	}
	if u.State == "verifying" && leased != 0 {
		return u, claimError(409)
	}
	res, e := tx.ExecContext(ctx, `UPDATE n_media_upload_sessions SET state='verifying',receipt_sha256=:fp,lease_epoch=lease_epoch+1,lease_until=`+dbUTC+`+NUMTODSINTERVAL(300,'SECOND') WHERE upload_id=:id AND owner_id=:owner AND lease_epoch=:epoch AND ((state='open' AND expires_at>`+dbUTC+`) OR (state='verifying' AND receipt_sha256=:fp AND lease_until<=`+dbUTC+`))`, sql.Named("fp", u.Fingerprint), sql.Named("id", id), sql.Named("owner", owner), sql.Named("epoch", u.Epoch))
	if e != nil {
		return u, e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return u, e
	}
	if n != 1 {
		if u.State == "open" {
			return u, claimError(404)
		}
		return u, claimError(409)
	}
	u.Epoch++
	if e = tx.Commit(); e != nil {
		return u, e
	}
	return u, nil
}
func (s OracleSessions) updateUpload(ctx context.Context, u uploadSession, state string) error {
	// Only an inventory conflict before completion can reopen for a new receipt.
	res, e := s.DB.ExecContext(ctx, `UPDATE n_media_upload_sessions SET state=:state,lease_until=NULL,receipt_sha256=CASE WHEN :state='open' THEN NULL ELSE receipt_sha256 END WHERE upload_id=:id AND owner_id=:owner AND lease_epoch=:epoch AND state='verifying' AND receipt_sha256=:fp AND lease_until>`+dbUTC, sql.Named("state", state), sql.Named("id", u.ID), sql.Named("owner", u.Owner), sql.Named("epoch", u.Epoch), sql.Named("fp", u.Fingerprint))
	if e != nil {
		return e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return e
	}
	if n != 1 {
		return claimError(409)
	}
	return nil
}
