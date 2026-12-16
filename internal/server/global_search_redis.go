// 本文件基于 Redis 有序集合（ZSET）实现全局热搜事件的记录、滑动时间窗读取与权限过滤后的热词聚合排序。
// 时间基准完全依赖 Redis 服务端时钟（TIME），事件成员内嵌唯一 UUID 保证同毫秒多次搜索独立计数。
// 上游由全局搜索路由在首页公开命中时上报事件，热搜接口读取窗口事件并结合 Oracle 实时可见性回查生成榜单。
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

// 热搜事件有序集合键名与 24 小时 / 7 天滑动窗口毫秒常量。
const searchTrendSet = "neko:v2:search:trending:1"
const searchTrendDayMS = int64(24 * time.Hour / time.Millisecond)
const searchTrendWeekMS = 7 * searchTrendDayMS

var errSearchTrends = errors.New("search trends unavailable")
// searchEventID 用于校验反序列化后的事件首字段是否为合法小写 UUID，过滤异常脏数据。
var searchEventID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// RecordSearchEvent 将一次带公开命中源的搜索写入热搜 ZSET，并以 1 秒超时保护主链路。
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

// writeSearchMember 在同一 Redis 事务管线中原子插入新事件成员并修剪超过 7 天的过期记录。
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

// searchEventCounts 以 [实体类型, 实体ID] 为外层键、搜索词为内层键记录窗口内的搜索次数。
type searchEventCounts map[[2]string]map[string]int

// ReadSearchEvents 以 Redis 当前服务端毫秒时间为右端点读取指定窗口（24h/7d）内的热搜事件计数。
func (s *RedisOTPSendLimiter) ReadSearchEvents(ctx context.Context, window string) (searchEventCounts, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	now, err := s.client.Time(ctx).Result()
	if err != nil {
		return nil, errSearchTrends
	}
	return s.searchEventsAt(ctx, now.UnixMilli(), window)
}

// searchEventsAt 按给定基准毫秒时间与窗口长度从 ZSET 拉取开区间 (now-duration, now] 内的全部成员并分组计数。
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

// rank 逐一回调校验各来源实体的当前可见性与词匹配性，汇总各热词总频次并按“频次降序、字典序升序”截断返回。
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
