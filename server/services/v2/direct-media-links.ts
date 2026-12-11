import type { Connection } from 'oracledb';
import direct from '../../../specifications/requirements/direct-message-extras.json';
import legacy from '../../../specifications/requirements/media-private-read.json';
import { v2One } from '~/server/utils/v2';
import { channelReadVisibility } from './chat-thread-visibility';

export function isMissingDirectExtras(error: unknown) {
  return typeof error === 'object' && error !== null &&
    (('errorNum' in error && error.errorNum === 942) || ('code' in error && error.code === 'ORA-00942'));
}

export async function hasNoDirectExtrasTable(connection: Connection, presenceQuery: string) {
  const schema = await v2One(connection, "SELECT USER AS USER_NAME, SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS SCHEMA_NAME FROM dual");
  return !!schema?.USER_NAME && schema.USER_NAME === schema.SCHEMA_NAME && !await v2One(connection, presenceQuery);
}

async function hasNoDirectMediaTable(connection: Connection, error: unknown) {
  return isMissingDirectExtras(error) && await hasNoDirectExtrasTable(connection, direct.sql.attachment_table_present);
}

export async function referencedByDirectMessage(connection: Connection, mediaId: number) {
  try {
    return !!await v2One(connection,direct.sql.asset_is_linked,{media_id:mediaId});
  } catch (error) {
    if (await hasNoDirectMediaTable(connection,error)) return false;
    throw error;
  }
}

export async function readPrivateMediaAccess(connection: Connection, viewerId: number, mediaId: number) {
  const visibility = await channelReadVisibility(connection, viewerId);
  const params = {viewer_id:viewerId,media_id:mediaId,...visibility?.binds};
  const channelLink = 'WHERE cm.media_id = a.media_id AND m.is_deleted = 0 AND c.is_deleted = 0';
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
    if (await hasNoDirectMediaTable(connection,error)) {
      return v2One(connection, withChannelVisibility(legacy.query), params);
    }
    throw error;
  }
}
