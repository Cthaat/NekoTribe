package server

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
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

func (s *RedisOTPSendLimiter) ReadSearchEvents(ctx context.Context, window string) (map[[3]string]int, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	now, err := s.client.Time(ctx).Result()
	if err != nil {
		return nil, errSearchTrends
	}
	return s.searchEventsAt(ctx, now.UnixMilli(), window)
}

func (s *RedisOTPSendLimiter) searchEventsAt(ctx context.Context, now int64, window string) (map[[3]string]int, error) {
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
	counts := make(map[[3]string]int)
	for _, member := range members {
		var event []string
		if json.Unmarshal([]byte(member), &event) != nil || len(event) != 4 || !searchEventID.MatchString(event[0]) {
			continue
		}
		counts[[3]string{event[1], event[2], event[3]}]++
	}
	return counts, nil
}
