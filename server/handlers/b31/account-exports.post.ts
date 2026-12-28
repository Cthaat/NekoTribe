import { defineEventHandler } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { b31CreateAccountExportJob } from '../../services/b31/oracle-store';
import { readAccountExportSnapshot } from '../../services/v2/account-resources';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const format = body.format;
  if (format !== 'json' && format !== 'markdown' && format !== 'zip') {
    b31Unprocessable('导出格式仅支持 json、markdown 或 zip');
  }
  const data = process.env.NEKO_B31_EXPORT_QUEUE === '1'
    ? 'queue'
    : await readAccountExportSnapshot(event, auth.userId);
  return v2Ok(await b31CreateAccountExportJob(event, auth.userId, format, data));
});
