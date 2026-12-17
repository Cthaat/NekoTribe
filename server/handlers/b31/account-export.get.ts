import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { b31GetAccountExportStatus } from '../../services/b31/oracle-store';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = getRouterParam(event, 'id');
  if (!id) b31Unprocessable('缺少导出任务 ID');
  return v2Ok(await b31GetAccountExportStatus(event, auth.userId, id));
});
