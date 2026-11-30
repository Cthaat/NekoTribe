import http from 'node:http';
import https from 'node:https';
import { TextDecoder } from 'node:util';

const maxBytes=1024*1024;
const tick=()=>Math.floor(performance.timeOrigin+performance.now());

function frame(lines,at) {
  if (lines.every(line=>line.startsWith(':'))) {
    const heartbeat=lines.every(line=>/^\s*(?:(?:keep[- ]?alive|heartbeat|ping)\s*)?$/i.test(line.slice(1)));
    return {kind:heartbeat?'heartbeat':'unknown-comment',at};
  }
  const events=lines.filter(line=>line.startsWith('event:')).map(line=>line.slice(6).replace(/^ /,''));
  if (events.length!==1 || lines.some(line=>!line.startsWith('event:') && !line.startsWith('data:'))) {
    return {kind:'invalid',at};
  }
  const kind=['done','failed','delta','progress'].includes(events[0])?events[0]:'unknown-event';
  const bytes=lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,'')).join('\n');
  let data;
  try { data=JSON.parse(bytes); } catch { return {kind:'invalid',at}; }
  return {kind,at,data};
}

export function openStream(site,path,headers,input,{onHeartbeat}={}) {
  const response={status:null,headers:{},frames:[],chunks:[],startedAt:tick()};
  const decoder=new TextDecoder('utf8',{fatal:true});
  const pendingLines=[];
  let buffer='', bytes=0, request, timer, aborted=false, done=false, gate;
  const finish=(resolve,reason)=>{
    if (done) return;
    done=true;
    clearTimeout(timer);
    response.endedAt=tick();
    response.reason=reason;
    response.body=Buffer.concat(response.chunks);
    delete response.chunks;
    if (gate) gate.catch(()=>{});
    resolve(response);
  };
  function consume(final) {
    for (;;) {
      const end=buffer.search(/[\r\n]/);
      if (end<0 || (!final && end===buffer.length-1 && buffer[end]==='\r')) break;
      const line=buffer.slice(0,end);
      const width=buffer.slice(end,end+2)==='\r\n'?2:1;
      buffer=buffer.slice(end+width);
      if (line.length) pendingLines.push(line);
      else if (pendingLines.length) {
        const item=frame(pendingLines.splice(0),tick());
        response.frames.push(item);
        if (item.kind==='heartbeat' && onHeartbeat && !gate) {
          gate=Promise.resolve().then(()=>onHeartbeat(item.at)).then(value=>{response.heartbeatControl=value;},
            ()=>{response.heartbeatControl=false;});
        }
      }
    }
  }
  const promise=new Promise(resolve=>{
    const body=Buffer.from(JSON.stringify(input),'utf8');
    const transport=site.url.protocol==='https:'?https:http;
    request=transport.request(site.url,{method:'POST',path,agent:false,headers:{
      ...headers,'Content-Type':'application/json','Content-Length':body.length,'Accept-Encoding':'identity'
    }},incoming=>{
      response.status=incoming.statusCode;
      response.headers=incoming.headers;
      response.rawHeaders=incoming.rawHeaders;
      response.headersAt=tick();
      const streaming=String(incoming.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()==='text/event-stream';
      incoming.on('data',chunk=>{
        bytes+=chunk.length;
        if (bytes>maxBytes) { finish(resolve,'oversized');request.destroy();return; }
        response.chunks.push(chunk);
        if (!streaming) return;
        try { buffer+=decoder.decode(chunk,{stream:true}); }
        catch { finish(resolve,'invalid-utf8');request.destroy();return; }
        consume(false);
      });
      incoming.on('end',async()=>{
        if (streaming) {
          try { buffer+=decoder.decode(); } catch { finish(resolve,'invalid-utf8');return; }
          consume(true);
          if (buffer.length || pendingLines.length) response.frames.push({kind:'invalid',at:tick()});
        } else {
          try { response.json=JSON.parse(decoder.decode(Buffer.concat(response.chunks))); } catch {}
        }
        response.eofAt=tick();
        if (gate) await gate;
        finish(resolve,'complete');
      });
      incoming.on('error',()=>finish(resolve,aborted?'client-disconnect':'transport-error'));
      incoming.on('aborted',()=>finish(resolve,aborted?'client-disconnect':'transport-error'));
    });
    const timeout=30000;
    timer=setTimeout(()=>{finish(resolve,'timeout');request.destroy();},timeout);
    request.on('error',()=>finish(resolve,aborted?'client-disconnect':'transport-error'));
    request.end(body);
  });
  return {promise,abort(){
    aborted=true;
    response.disconnectedAt=tick();
    request.destroy(new Error('controlled client disconnect'));
  }};
}
