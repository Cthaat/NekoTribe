// 本文件定义帖子投票功能的契约配置、领域模型、创建输入解析、Schema 校验以及投票读写操作。
// 统一服务于普通帖与群组帖（通过 postPollTarget.group 是否为 0 区分），
// 并为历史未部署投票表的数据库提供只读水合降级能力。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// postPollPolicy 对应 contracts.PostPolls 契约，定义选项数量/长度限制与投票 SQL 语句集。
type postPollPolicy struct {
	MaxOptionBytes int `json:"max_option_bytes"`
	MinOptions     int `json:"min_options"`
	MaxOptions     int `json:"max_options"`
	SQL            struct {
		InsertPoll      string `json:"insert_poll"`
		InsertOption    string `json:"insert_option"`
		Read            string `json:"read"`
		InsertBallot    string `json:"insert_ballot"`
		InsertVote      string `json:"insert_vote"`
		AnyTablePresent string `json:"any_table_present"`
	} `json:"sql"`
}

// postPollsContract 在启动时解析并校验投票契约（最少 2 个选项），配置异常立即 panic。
var postPollsContract = func() postPollPolicy {
	var policy postPollPolicy
	if json.Unmarshal(contracts.PostPolls, &policy) != nil || policy.MaxOptionBytes < 1 ||
		policy.MinOptions < 2 || policy.MaxOptions < policy.MinOptions {
		panic("invalid post polls contract")
	}
	return policy
}()

// 投票模块的领域错误与严格 RFC3339 时间正则（供截止时间及草稿定时时间共用）。
var (
	errPostPollUnavailable = errors.New("post poll schema unavailable")
	errPostPollMissing     = errors.New("post or poll not found")
	errPostPollForbidden   = errors.New("group poll voting forbidden")
	errPostPollInvalid     = errors.New("post poll input invalid")
	errPostPollCutoff      = errors.New("post poll cutoff is not in the future")
	errPostPollClosed      = errors.New("post poll closed")
	errPostPollVoted       = errors.New("post poll ballot already recorded")
	postUTCDatePattern     = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)
)

// postUTCDateLayout 是写入 Oracle 时间绑定参数与序列化规范化时间的统一 UTC 毫秒格式。
const postUTCDateLayout = "2006-01-02T15:04:05.000Z"

// parsePostUTCDate 按严格正则和 RFC3339 解析时间戳，归一到 UTC 毫秒精度并限制在 4 位年份内。
func parsePostUTCDate(value string) (time.Time, bool) {
	if !postUTCDatePattern.MatchString(value) {
		return time.Time{}, false
	}
	instant, err := time.Parse(time.RFC3339, value)
	instant = instant.UTC().Truncate(time.Millisecond)
	return instant, err == nil && instant.Year() >= 1 && instant.Year() <= 9999
}

// postPollCreation 封装创建投票时经规范化校验的选项列表、多选标志与 UTC 截止时间。
type postPollCreation struct {
	options  []string
	multiple bool
	closesAt time.Time
}

// postPollOption 表示投票对外返回的单个选项及其票数与一位小数百分比。
type postPollOption struct {
	ID      int64   `json:"option_id"`
	Text    string  `json:"text"`
	Votes   int64   `json:"votes_count"`
	Percent float64 `json:"percent"`
}

// postPoll 表示对外返回的完整投票状态，包含总选票人数与当前查看者的已选项 ID 集合。
type postPoll struct {
	ID           int64            `json:"poll_id"`
	Multiple     bool             `json:"multiple"`
	ClosesAt     string           `json:"closes_at"`
	Closed       bool             `json:"closed"`
	TotalBallots int64            `json:"total_ballots"`
	MyOptionIDs  []int64          `json:"my_option_ids"`
	Options      []postPollOption `json:"options"`
}

// postPollTarget 唯一标识投票归属帖子：group==0 表示普通帖，否则表示对应群组的群组帖。
type postPollTarget struct {
	group, post int64
}

// parsePostPollCreation 严格校验 poll 创建对象仅包含 options、multiple、closes_at 三个键，
// 裁剪每个选项空白并校验非空、合法 UTF-8、字节上限及无重复文案。
func parsePostPollCreation(value any) (*postPollCreation, error) {
	body, object := value.(map[string]any)
	options, array := body["options"].([]any)
	multiple, boolean := body["multiple"].(bool)
	cutoff, stringValue := body["closes_at"].(string)
	if !object || len(body) != 3 || !array || len(options) < postPollsContract.MinOptions ||
		len(options) > postPollsContract.MaxOptions || !boolean || !stringValue {
		return nil, errPostPollInvalid
	}
	closesAt, valid := parsePostUTCDate(cutoff)
	if !valid {
		return nil, errPostPollInvalid
	}
	poll := &postPollCreation{options: make([]string, 0, len(options)), multiple: multiple, closesAt: closesAt}
	for _, raw := range options {
		text, ok := raw.(string)
		text = strings.TrimFunc(text, jsTrimSpace)
		if !ok || text == "" || !utf8.ValidString(text) || len(text) > postPollsContract.MaxOptionBytes || slices.Contains(poll.options, text) {
			return nil, errPostPollInvalid
		}
		poll.options = append(poll.options, text)
	}
	return poll, nil
}

// checkPostPollSchema 校验数据库是否完整部署了 post-polls 表结构契约。
func checkPostPollSchema(ctx context.Context, db schemaQueryer) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.PostPollsSchemaCatalog, &catalog) != nil || validateFeatureSchema(ctx, db, catalog, "post-polls") != nil {
		return errPostPollUnavailable
	}
	return nil
}

// openPostPollConnection 获取独立数据库连接并在返回前校验投票表契约，不可用时关闭连接。
func (s OracleSessions) openPostPollConnection(ctx context.Context) (*sql.Conn, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	if err := checkPostPollSchema(ctx, conn); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

// insertPostPoll 在发帖事务中生成投票 ID 并写入投票头与选项明细（1-based 编号）。
// InsertPoll SQL 内置数据库时钟对比，影响 0 行说明截止时间未晚于数据库当前时间，返回 errPostPollCutoff。
func insertPostPoll(ctx context.Context, tx *sql.Tx, target postPollTarget, poll *postPollCreation) error {
	var pollID int64
	if tx.QueryRowContext(ctx, "SELECT seq_post_poll_id.NEXTVAL FROM dual").Scan(&pollID) != nil || pollID < 1 || pollID > maxSocketID {
		return errSessionStore
	}
	var postID, groupPostID any
	if target.group == 0 {
		postID = target.post
	} else {
		groupPostID = target.post
	}
	multiple := 0
	if poll.multiple {
		multiple = 1
	}
	bind := sql.Named("poll_id", pollID)
	n, err := postTxExecute(ctx, tx, postPollsContract.SQL.InsertPoll, bind, sql.Named("post_id", postID),
		sql.Named("group_post_id", groupPostID), sql.Named("allow_multiple", multiple),
		sql.Named("closes_at", poll.closesAt.Format(postUTCDateLayout)))
	if err != nil {
		return err
	}
	if n == 0 {
		return errPostPollCutoff
	}
	if n != 1 {
		return errSessionStore
	}
	for i, text := range poll.options {
		if err := writeOneChatRow(ctx, tx, postPollsContract.SQL.InsertOption, bind,
			sql.Named("option_id", i+1), sql.Named("option_text", text)); err != nil {
			return err
		}
	}
	return nil
}

// readPostPoll 读取指定帖子的投票详情、各选项得票占比及 viewer 已选项。
// 当 allowLegacy 为 true 且遇到 ORA-00942 时，仅在当前属主确认投票表完全未部署时静默返回 nil。
func readPostPoll(ctx context.Context, db groupDetailQueryer, viewer *int64, target postPollTarget, allowLegacy bool) (*postPoll, error) {
	isGroup := 0
	if target.group != 0 {
		isGroup = 1
	}
	rows, err := db.QueryContext(ctx, postPollsContract.SQL.Read, sql.Named("viewer_id", nullableViewer(viewer)),
		sql.Named("is_group", isGroup), sql.Named("post_id", target.post))
	if err != nil {
		// 帖子水合等旧库兼容场景下，若确认未部署任何投票表则降级为无投票，避免阻断帖子读取。
		if allowLegacy && oracleErrorCode(err, "ORA-00942") && schemaOwnerMatches(ctx, db) {
			var present int
			if errors.Is(db.QueryRowContext(ctx, postPollsContract.SQL.AnyTablePresent).Scan(&present), sql.ErrNoRows) {
				return nil, nil
			}
		}
		if privateMediaSchemaMissing(err) {
			return nil, errPostPollUnavailable
		}
		return nil, errSessionStore
	}
	defer rows.Close()
	poll := postPoll{MyOptionIDs: []int64{}, Options: []postPollOption{}}
	for rows.Next() {
		var option postPollOption
		var multiple, closed, selected int
		if err := rows.Scan(&poll.ID, &multiple, &poll.ClosesAt, &closed, &option.ID, &option.Text,
			&poll.TotalBallots, &option.Votes, &selected); err != nil {
			return nil, errSessionStore
		}
		poll.Multiple, poll.Closed = multiple == 1, closed == 1
		// 以总投票人数（TotalBallots）为分母计算四舍五入的一位小数百分比（多选时总和可超过 100%）。
		if poll.TotalBallots > 0 {
			option.Percent = math.Round(float64(option.Votes)*1000/float64(poll.TotalBallots)) / 10
		}
		if selected == 1 {
			poll.MyOptionIDs = append(poll.MyOptionIDs, option.ID)
		}
		poll.Options = append(poll.Options, option)
	}
	if rows.Err() != nil {
		return nil, errSessionStore
	}
	if len(poll.Options) == 0 {
		return nil, nil
	}
	return &poll, nil
}

// postPollHydrator 定义帖子详情水合流程读取附加投票的最小仓储接口。
type postPollHydrator interface {
	ReadAttachedPostPoll(context.Context, *int64, int64) (*postPoll, error)
}

// ReadAttachedPostPoll 以旧库兼容模式（allowLegacy=true）读取普通帖附带的投票信息。
func (s OracleSessions) ReadAttachedPostPoll(ctx context.Context, viewer *int64, post int64) (*postPoll, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	defer conn.Close()
	return readPostPoll(ctx, conn, viewer, postPollTarget{post: post}, true)
}
