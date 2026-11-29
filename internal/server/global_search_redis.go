package server

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

const searchTrendSet = "neko:v2:search:trending:1"
const searchTrendDayMS = int64(24 * time.Hour / time.Millisecond)
const searchTrendWeekMS = 7 * searchTrendDayMS

var errSearchTrends = errors.New("search trends unavailable")
var searchEventID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func (s *RedisOTPSendLimiter) RecordSearchEvent(ctx context.Context, term, kind, id string) error {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	uuid, err := randomUUID()
	if err != nil {
		return errSearchTrends
	}
	now, err := s.client.Time(ctx).Result()
	if err != nil {
		return errSearchTrends
	}
	b, err := json.Marshal([4]string{uuid, term, kind, id})
	if err != nil {
		return errSearchTrends
	}
	// Freeze both the exact member bytes and Redis millisecond before any
	// retry of the write. A second HTTP request generates its own UUID.
	return s.writeSearchMember(ctx, now.UnixMilli(), string(b))
}

func (s *RedisOTPSendLimiter) writeSearchMember(ctx context.Context, millis int64, member string) error {
	_, err := s.client.TxPipelined(ctx, func(p redis.Pipeliner) error {
		p.ZAddNX(ctx, searchTrendSet, redis.Z{Score: float64(millis), Member: member})
		p.ZRemRangeByScore(ctx, searchTrendSet, "-inf", strconv.FormatInt(millis-searchTrendWeekMS, 10))
		return nil
	})
	if err != nil {
		return errSearchTrends
	}
	return nil
}

type searchEventCounts map[[2]string]map[string]int

func (s *RedisOTPSendLimiter) ReadSearchEvents(ctx context.Context, window string) (searchEventCounts, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	now, err := s.client.Time(ctx).Result()
	if err != nil {
		return nil, errSearchTrends
	}
	return s.searchEventsAt(ctx, now.UnixMilli(), window)
}

func (s *RedisOTPSendLimiter) searchEventsAt(ctx context.Context, now int64, window string) (searchEventCounts, error) {
	duration := searchTrendDayMS
	switch window {
	case "24h":
	case "7d":
		duration = searchTrendWeekMS
	default:
		return nil, errSearchTrends
	}
	// One range command observes a consistent membership snapshot, including
	// distinct searches with identical scores. A short-window read never prunes.
	bounds := &redis.ZRangeBy{Min: "(" + strconv.FormatInt(now-duration, 10), Max: strconv.FormatInt(now, 10)}
	members, err := s.client.ZRangeByScore(ctx, searchTrendSet, bounds).Result()
	if err != nil {
		return nil, errSearchTrends
	}
	counts := make(searchEventCounts)
	for _, member := range members {
		var event []string
		if json.Unmarshal([]byte(member), &event) != nil || len(event) != 4 || !searchEventID.MatchString(event[0]) {
			continue
		}
		source := [2]string{event[2], event[3]}
		if counts[source] == nil {
			counts[source] = map[string]int{}
		}
		counts[source][event[1]]++
	}
	return counts, nil
}

// RankSearchTerms checks each distinct source once per request. Only matching
// terms on that source contribute, including counts shared by other sources.
func (s *RedisOTPSendLimiter) RankSearchTerms(ctx context.Context, window string, limit int, lookup func(kind, id string) (func(term string) bool, error)) ([]map[string]any, error) {
	counts, err := s.ReadSearchEvents(ctx, window)
	if err != nil {
		return nil, err
	}
	return counts.rank(limit, lookup)
}

func (counts searchEventCounts) rank(limit int, lookup func(kind, id string) (func(string) bool, error)) ([]map[string]any, error) {
	totals := map[string]int{}
	for source, terms := range counts {
		matches, err := lookup(source[0], source[1])
		if err != nil {
			return nil, err
		}
		if matches != nil {
			for term, count := range terms {
				if matches(term) {
					totals[term] += count
				}
			}
		}
	}
	ranked := slices.SortedFunc(maps.Keys(totals), func(a, b string) int { return cmp.Or(cmp.Compare(totals[b], totals[a]), cmp.Compare(a, b)) })
	ranked = ranked[:min(limit, len(ranked))]
	result := make([]map[string]any, 0, len(ranked))
	for _, term := range ranked {
		result = append(result, map[string]any{"term": term, "count": totals[term]})
	}
	return result, nil
}
