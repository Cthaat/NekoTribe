package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/redis/go-redis/v9"
)

func TestSharedSearchTrendRetryAndWindow(t *testing.T) {
	client := localAdmissionRedis(t)
	s := RedisOTPSendLimiter{client: client}
	ctx := context.Background()
	const now int64 = 1800000000000
	source := [3]string{"cat", "posts", "2"}
	member := func() string {
		id, err := randomUUID()
		if err != nil {
			t.Fatal(err)
		}
		b, err := json.Marshal([4]string{id, source[0], source[1], source[2]})
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	first := member()
	if err := s.writeSearchMember(ctx, now, first); err != nil {
		t.Fatal(err)
	}
	if err := s.writeSearchMember(ctx, now, member()); err != nil {
		t.Fatal(err)
	}
	if err := s.writeSearchMember(ctx, now+1, first); err != nil {
		t.Fatal(err)
	}
	score, err := client.ZScore(ctx, searchTrendSet, first).Result()
	if err != nil || score != float64(now) {
		t.Fatalf("retry score %v: %v", score, err)
	}
	for _, offset := range []int64{-searchTrendWeekMS, -searchTrendWeekMS + 1, -searchTrendDayMS, -searchTrendDayMS + 1, 1} {
		if err := client.ZAdd(ctx, searchTrendSet, redis.Z{Score: float64(now + offset), Member: member()}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		window string
		want   int
	}{{"24h", 3}, {"7d", 5}} {
		counts, err := s.searchEventsAt(ctx, now, tc.window)
		if err != nil || len(counts) != 1 || counts[[2]string{source[1], source[2]}][source[0]] != tc.want {
			t.Fatalf("%s: %v %v", tc.window, counts, err)
		}
	}
}

func TestSearchTrendWriterUsesRedisClock(t *testing.T) {
	client := localAdmissionRedis(t)
	ctx := context.Background()
	s := RedisOTPSendLimiter{client: client}
	before, err := client.Time(ctx).Result()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RecordSearchEvent(ctx, "café", "tags", "café"); err != nil {
		t.Fatal(err)
	}
	after, err := client.Time(ctx).Result()
	if err != nil {
		t.Fatal(err)
	}
	rows, err := client.ZRangeWithScores(ctx, searchTrendSet, 0, -1).Result()
	if err != nil || len(rows) != 1 {
		t.Fatalf("members %v %v", rows, err)
	}
	if rows[0].Score < float64(before.UnixMilli()) || rows[0].Score > float64(after.UnixMilli()) {
		t.Fatal("outside Redis TIME bounds")
	}
	counts, err := s.ReadSearchEvents(ctx, "24h")
	if err != nil || counts[[2]string{"tags", "café"}]["café"] != 1 {
		t.Fatal(counts, err)
	}
}

func TestRankSearchTermsChecksEachSourceOnceBeforeLimit(t *testing.T) {
	counts := searchEventCounts{{"posts", "1"}: {"cat": 2, "cats": 3, "removed": 7}, {"users", "2"}: {"cat": 1}, {"groups", "3"}: {"private": 99}}
	visits := 0
	result, err := counts.rank(1, func(kind, id string) (func(string) bool, error) {
		visits++
		if kind == "groups" {
			return nil, nil
		}
		return func(term string) bool { return term != "removed" }, nil
	})
	if err != nil || visits != 3 || len(result) != 1 || result[0]["term"] != "cat" || result[0]["count"] != 3 {
		t.Fatalf("ranked %v, visits %d, err %v", result, visits, err)
	}
}
