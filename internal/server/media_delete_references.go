// 本文件提供媒体删除前的跨表对象引用检测，确保底层存储文件不会在仍有业务引用时被误删。
// 上下游交互：在 media_delete_outbox.go 入队前（忽略待删媒体自身行）和 media_delete_replay.go 回放前（不忽略任何现存资产行）各调用一次，
// 共同覆盖资产表、群组资料、群帖、帖子附件、聊天消息附件与用户头像六类引用。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// Compare a slash-delimited, exact key suffix. The retired host or prefix may
// be absent from configuration, so a matching historical URL keeps the bytes.
// checkDeleteObjectReferences 在事务 tx 内联合检查指定 media 与对象 key 是否仍被任意业务表引用：
// 通过剥离空白、查询串和片段后匹配 "/<key>" 精确后缀，兼顾已下线旧域名或历史路径前缀；
// ignore 用于在入队阶段排除正准备删除的自身资产行，若命中任一引用则返回 errMediaInUse。
func checkDeleteObjectReferences(ctx context.Context, tx *sql.Tx, media int64, key string, ignore int64) error {
	// tail 与 suffix 组合出剥离首尾空白及 ?/# 尾部参数后的精确后缀匹配表达式，防止子串误匹配。
	const tail = `SUBSTR(REGEXP_REPLACE(`
	const suffix = `,'^[[:space:]]+|[[:space:]]+$|[?#].*$'),-(LENGTH(:key)+1))='/'||:key`
	const query = `SELECT 1 FROM dual WHERE EXISTS (SELECT 1 FROM n_media_assets WHERE media_id<>:ignore
AND (media_id=:media OR REPLACE(storage_key,CHR(92),'/')=:key OR REPLACE(medium_storage_key,CHR(92),'/')=:key
OR ` + tail + `thumbnail_url` + suffix + ` OR ` + tail + `public_url` + suffix + `))
OR EXISTS (SELECT 1 FROM n_groups WHERE ` + tail + `avatar_url` + suffix + ` OR ` + tail + `cover_url` + suffix + `)
OR EXISTS (SELECT 1 FROM n_group_posts WHERE INSTR(','||
REGEXP_REPLACE(REGEXP_REPLACE(TRIM(media_urls),'[?#][^,]*'),'[[:space:]]*,[[:space:]]*',',')||',','/'||:key||',')>0)
OR EXISTS (SELECT 1 FROM n_post_media WHERE media_id=:media)
OR EXISTS (SELECT 1 FROM n_chat_message_media WHERE media_id=:media)
OR EXISTS (SELECT 1 FROM n_users WHERE avatar_media_id=:media)`
	var hit int
	err := tx.QueryRowContext(ctx, query, sql.Named("ignore", ignore), sql.Named("media", media), sql.Named("key", key)).Scan(&hit)
	switch {
	case err == nil:
		return errMediaInUse
	case errors.Is(err, sql.ErrNoRows):
		return nil
	default:
		return err
	}
}
