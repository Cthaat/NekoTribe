// 私信/频道私有媒体引用检测与读取鉴权辅助模块。
// 职责：检查媒体资源是否已被私信引用，并在读取私有媒体时合并群聊话题可见性谓词与私信附件授权查询；
// 兼容尚未迁移私信扩展表（ORA-00942）的旧环境，自动降级至 legacy 鉴权查询而不吞掉真实权限错误。

import type { Connection } from 'oracledb';
import direct from '../../../specifications/requirements/direct-message-extras.json';
import legacy from '../../../specifications/requirements/media-private-read.json';
import { v2One } from '~/server/utils/v2';
import { channelReadVisibility } from './chat-thread-visibility';

/**
 * 判断数据库错误是否为 Oracle ORA-00942（表或视图不存在），用于识别私信扩展表未迁移场景。
 */
export function isMissingDirectExtras(error: unknown) {
  return typeof error === 'object' && error !== null &&
    (('errorNum' in error && error.errorNum === 942) || ('code' in error && error.code === 'ORA-00942'));
}

/**
 * 确认当前会话所属用户与 CURRENT_SCHEMA 一致且数据字典中确实不存在目标扩展表。
 * 该双重校验避免将跨 Schema 授权不足或同义词异常误判为“未迁移”。
 */
export async function hasNoDirectExtrasTable(connection: Connection, presenceQuery: string) {
  const schema = await v2One(connection, "SELECT USER AS USER_NAME, SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS SCHEMA_NAME FROM dual");
  return !!schema?.USER_NAME && schema.USER_NAME === schema.SCHEMA_NAME && !await v2One(connection, presenceQuery);
}

/**
 * 组合判断异常是否由“私信附件扩展表尚未创建”导致。
 */
async function hasNoDirectMediaTable(connection: Connection, error: unknown) {
  return isMissingDirectExtras(error) && await hasNoDirectExtrasTable(connection, direct.sql.attachment_table_present);
}

/**
 * 检查指定媒体资源是否正被私信附件表引用（用于媒体绑定防重与清理保护）。
 * 若私信附件扩展表尚未部署，降级返回 false；其余数据库错误原样抛出。
 */
export async function referencedByDirectMessage(connection: Connection, mediaId: number) {
  try {
    return !!await v2One(connection,direct.sql.asset_is_linked,{media_id:mediaId});
  } catch (error) {
    if (await hasNoDirectMediaTable(connection,error)) return false;
    throw error;
  }
}

/**
 * 校验查看者是否具备读取指定私有媒体的权限（覆盖私信附件与群聊频道附件）。
 * 核心逻辑：
 * 1. 拉取查看者的频道话题可见性谓词，并严格在固定锚点 `channelLink` 处一次性注入，避免多处替换导致 SQL 语义错乱；
 * 2. 优先执行包含私信附件分支的完整查询；若确认缺失私信附件表，则回退至仅校验频道/旧版路径的 `legacy.query`。
 */
export async function readPrivateMediaAccess(connection: Connection, viewerId: number, mediaId: number) {
  const visibility = await channelReadVisibility(connection, viewerId);
  const params = {viewer_id:viewerId,media_id:mediaId,...visibility?.binds};
  const channelLink = 'WHERE cm.media_id = a.media_id AND m.is_deleted = 0 AND c.is_deleted = 0';
  // 将话题可见性过滤谓词注入到频道媒体关联子句中，确保锚点精确出现一次
  const withChannelVisibility = (sql: string) => {
    if (!visibility) return sql;
    const [before, after, extra] = sql.split(channelLink);
    if (before === undefined || after === undefined || extra !== undefined) {
      throw new Error('Invalid channel media authorization query');
    }
    return before + channelLink + ' ' + visibility.predicate('m') + after;
  };
  try {
    return await v2One(connection, withChannelVisibility(direct.sql.private_media_read), params);
  } catch (error) {
    // 仅当确认是私信附件表未创建导致的 ORA-00942 时，降级为旧版鉴权 SQL
    if (await hasNoDirectMediaTable(connection,error)) {
      return v2One(connection, withChannelVisibility(legacy.query), params);
    }
    throw error;
  }
}
