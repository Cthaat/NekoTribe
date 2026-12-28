package server

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var pushCheckTicket = regexp.MustCompile(`^v1\.([1-9][0-9]{0,15})\.([a-f0-9]{32})\.([A-Za-z0-9_-]{1,128})\.([a-f0-9]{32})\.([0-9]{10})\.([a-f0-9]{64})$`)

type pushCheckRequest struct {
	owner   int64
	id      string
	prefix  string
	digest  string
	message pushCheckMessage
}

func parsePushCheck(ticket, owner string, now time.Time) (pushCheckRequest, error) {
	fields := pushCheckTicket.FindStringSubmatch(ticket)
	if fields == nil || fields[1] != owner {
		return pushCheckRequest{}, errPushCheck
	}
	user, _ := strconv.ParseInt(owner, 10, 64)
	expiry, _ := strconv.ParseInt(fields[5], 10, 64)
	if expiry <= now.Unix() || expiry > now.Unix()+120 {
		return pushCheckRequest{}, errPushCheck
	}
	return pushCheckRequest{
		owner:  user,
		id:     fields[2],
		prefix: strings.TrimSuffix(ticket, "."+fields[6]),
		digest: fields[6],
		message: pushCheckMessage{
			Kind: "nekotribe-push-check-v1", Client: fields[3], Nonce: fields[4],
			Deadline: expiry, Receipt: b31NewID(),
		},
	}, nil
}

func (r pushCheckRequest) matches(sub b31PushSubscription, publicKey string) bool {
	if sub.UserID != r.owner || sub.ID != r.id {
		return false
	}
	digest := sha256.Sum256([]byte(strings.Join([]string{
		r.prefix, sub.Endpoint, sub.p256dh, sub.auth, publicKey,
	}, "\n")))
	return subtle.ConstantTimeCompare([]byte(hex.EncodeToString(digest[:])), []byte(r.digest)) == 1
}

func readPushTarget(ctx context.Context, db *sql.DB, req pushCheckRequest) (b31PushSubscription, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	conn, ok := b31OpenOracleConn(ctx, OracleSessions{DB: db})
	if !ok {
		return b31PushSubscription{}, errPushCheck
	}
	defer conn.Close()
	var sub b31PushSubscription
	err := conn.QueryRowContext(ctx, `SELECT s.user_id, s.subscription_id, s.endpoint, s.p256dh, s.auth_secret
		FROM n_push_subscriptions s JOIN n_users u ON u.user_id=s.user_id
		LEFT JOIN n_user_settings us ON us.user_id=u.user_id
		WHERE s.user_id=:user_id AND s.subscription_id=:sub_id AND u.is_active=1 AND u.status='active'
		AND NVL(us.push_notification_enabled,1)=1
		AND NOT EXISTS (SELECT 1 FROM n_push_subscriptions other
			WHERE other.endpoint=s.endpoint AND other.subscription_id<>s.subscription_id)`,
		sql.Named("user_id", req.owner), sql.Named("sub_id", req.id)).
		Scan(&sub.UserID, &sub.ID, &sub.Endpoint, &sub.p256dh, &sub.auth)
	if err != nil {
		return b31PushSubscription{}, errPushCheck
	}
	prefs, err := b31OracleReadNotifPrefs(ctx, conn, req.owner)
	if err != nil || prefs.UserID != req.owner || !prefs.PushEnabled ||
		(prefs.QuietHoursEnabled && !isValidIANATZGo(prefs.Timezone)) {
		return b31PushSubscription{}, errPushCheck
	}
	if quiet, err := isInQuietHoursGo(time.Now(), prefs); err != nil || quiet {
		return b31PushSubscription{}, errPushCheck
	}
	return sub, nil
}

type pushTargetReader func(context.Context, pushCheckRequest) (b31PushSubscription, error)
type pushProbeDelivery func(context.Context, b31PushSubscription, pushCheckMessage, string) error

func (r pushCheckRequest) verify(ctx context.Context, publicKey string, read pushTargetReader, send pushProbeDelivery, lines <-chan string, output io.Writer) error {
	deadline := time.Unix(r.message.Deadline, 0)
	ctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	sub, err := read(ctx, r)
	if err != nil || !r.matches(sub, publicKey) {
		return errPushCheck
	}
	host, err := checkPushHost(sub.Endpoint)
	if err != nil {
		return errPushCheck
	}
	if _, _, err := validatePushKeysGo(map[string]interface{}{"p256dh": sub.p256dh, "auth": sub.auth}); err != nil {
		return errPushCheck
	}
	if ctx.Err() != nil || send(ctx, sub, r.message, host) != nil {
		return errPushCheck
	}
	fmt.Fprintln(output, "provider_accepted awaiting_receipt")
	select {
	case <-ctx.Done():
		return errPushCheck
	case receipt := <-lines:
		if subtle.ConstantTimeCompare([]byte(receipt), []byte(r.message.Receipt)) != 1 {
			return errPushCheck
		}
	}
	current, err := read(ctx, r)
	if err != nil || ctx.Err() != nil || !time.Now().Before(deadline) || !r.matches(current, publicKey) {
		return errPushCheck
	}
	_, err = fmt.Fprintln(output, "browser_receipt_confirmed")
	return err
}

// RunPushCheck is an isolated, one-shot CLI diagnostic. No API, background
// consumer, retries, persistent trust or automatic changes to subscriptions.
func RunPushCheck(ctx context.Context, input io.Reader, output io.Writer) error {
	owner := os.Getenv("NEKO_B31_PUSH_CHECK_USER")
	sender := pushCheckSender{
		publicKey:  os.Getenv("NEKO_B31_VAPID_PUBLIC_KEY"),
		privateKey: os.Getenv("NEKO_B31_VAPID_PRIVATE_KEY"),
		contact:    os.Getenv("NEKO_B31_VAPID_CONTACT"),
	}
	if os.Getenv("NEKO_B31_PUSH_CHECK") != "1" || !b31Enabled() || owner == "" || !sender.valid() {
		return errPushCheck
	}
	config, err := LoadConfig(os.LookupEnv)
	if err != nil {
		return errPushCheck
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	lines := make(chan string, 2)
	go func() {
		defer close(lines)
		scanner := bufio.NewScanner(io.LimitReader(input, 1024))
		for i := 0; i < 2 && scanner.Scan(); i++ {
			lines <- scanner.Text()
		}
	}()
	fmt.Fprintln(output, "awaiting_browser_ticket")
	var ticket string
	select {
	case <-ctx.Done():
		return errPushCheck
	case ticket = <-lines:
	}
	req, err := parsePushCheck(ticket, owner, time.Now())
	if err != nil {
		return errPushCheck
	}
	db, err := OpenOracle(config)
	if err != nil {
		return errPushCheck
	}
	defer CloseOracle(db)
	return req.verify(ctx, sender.publicKey, func(ctx context.Context, r pushCheckRequest) (b31PushSubscription, error) {
		return readPushTarget(ctx, db, r)
	}, func(ctx context.Context, sub b31PushSubscription, m pushCheckMessage, host string) error {
		return sender.deliver(ctx, sub, m, checkPushClient(host))
	}, lines, output)
}
