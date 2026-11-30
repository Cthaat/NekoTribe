import http from 'node:http';
import https from 'node:https';
import { Blocked } from '../../../b22-acceptance/drivers/shared/backend-io.mjs';

// The pinned Observer has no custom header option. Keep its direct, same-origin
// transport semantics for the few requests that negotiate a capability.
export async function headerRequest({endpoint, method, path, payload, headers, id, timeout}) {
  const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
  if (body) headers = {...headers, 'Content-Type':'application/json', 'Content-Length':body.length};
  const transport = endpoint.url.protocol === 'https:' ? https : http;
  const startedAt = new Date().toISOString();
  return new Promise((resolve,reject) => {
    const unavailable = () => reject(new Blocked('isolated request did not complete'));
    const request = transport.request(endpoint.url, {method,path,headers,agent:false}, response => {
      const parts = [];
      let size = 0;
      response.once('error',unavailable);
      response.once('aborted',unavailable);
      response.on('data',part => {
        size += part.length;
        if (size > 1024*1024) {
          unavailable();
          request.destroy();
        } else {
          parts.push(part);
        }
      });
      response.once('end',() => {
        let json = null;
        try { json = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts))); }
        catch { /* Empty preflight and malformed business replies are evaluated by the caller. */ }
        resolve({status:response.statusCode,headers:response.headers,json,id,startedAt,
          finishedAt:new Date().toISOString()});
      });
    });
    const deadline = setTimeout(() => request.destroy(new Error('fixture request deadline')),timeout);
    request.once('error',unavailable);
    request.once('close',() => clearTimeout(deadline));
    request.end(body);
  });
}
