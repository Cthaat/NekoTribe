import { Observer, need, positive } from './backend-io.mjs';

export const HISTORY = '/api/v2/calls/history';
const ICE = '/api/v2/calls/ice-servers';
export const CALL_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const FF6 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
const rowKeys = ['answered_at','call_id','conversation_id','direction','ended_at','invited_at','mode','outcome','peer_id'];

export class CallHTTP extends Observer {
  constructor(batch, site, pins, log) {
    const cfg = site.call?.http;
    need(cfg, 'call HTTP fixture configuration missing');
    const fixture = cfg.fixtures?.[batch.target]?.[batch.case];
    const trees = Object.fromEntries(Object.entries(batch.heads).map(([stack, head]) => {
      const candidate = pins.candidates?.[stack];
      need(candidate?.head === head && /^[a-f0-9]{40}$/.test(candidate.tree), 'candidate pin mismatch');
      return [stack, candidate.tree];
    }));
    super({ ...batch, case: { id: batch.case }, trees }, {
      isolated: site.isolated, run: batch.run, cases: cfg.fixtures, sites: cfg.endpoints
    }, log);
    this.batch = batch;
    this.fixture = fixture;
    this.site = this.endpoint(fixture.site);
  }
  endpoint(alias) {
    const out = super.endpoint(alias);
    need(out.deploymentReceipt === this.req.deploymentReceipts[out.backend], 'endpoint deployment receipt mismatch');
    return out;
  }
  actor(name) {
    const a = this.fixture.actors?.[name];
    need(positive(a?.userId) && /^B22_[A-Z0-9_]+$/.test(a.tokenEnv), 'dedicated fixture identity missing');
    const token = process.env[a.tokenEnv];
    need(token && !/[\r\n]/.test(token), 'dedicated session credential missing');
    return { ...a, token };
  }
  http(method,path,actor,payload,site=this.site,request={}) {
    return super.http(method,path,actor,payload,site,{ ...request, step: this.batch.trial + '.' + (request.step ?? 'owner') });
  }
  async history(actor, site=this.site, params={}) {
    const query = new URLSearchParams(params).toString();
    return this.http('GET', HISTORY + (query ? '?' + query : ''), actor, undefined, site, {step:'history'});
  }
  async ice(actor, site=this.site) {
    return this.http('GET',ICE,actor,undefined,site,{step:'ice'});
  }
  continuation(response, actor) {
    const stack=response.site.backend;
    return { run:this.batch.run,trial:this.batch.trial,stack,head:this.batch.heads[stack],
      actor,deploymentReceipt:this.batch.deploymentReceipts[stack],request:response.id,
      status:response.status,json:response.json };
  }
}

const date = raw => typeof raw === 'string' && FF6.test(raw) && Number.isFinite(Date.parse(raw));
export function validRow(r) {
  return r && Object.keys(r).sort().join(',') === rowKeys.join(',') &&
    typeof r.call_id === 'string' && CALL_ID.test(r.call_id) && positive(r.conversation_id) && positive(r.peer_id) &&
    ['incoming','outgoing'].includes(r.direction) && ['voice','video'].includes(r.mode) &&
    ['completed','declined','canceled','missed','disconnected'].includes(r.outcome) &&
    date(r.invited_at) && date(r.ended_at) && r.ended_at >= r.invited_at &&
    (r.answered_at === null || date(r.answered_at) && r.invited_at <= r.answered_at && r.answered_at <= r.ended_at);
}
export function historyPage(r) {
  const j=r.json, cache=String(r.headers['cache-control']).toLowerCase().split(',').map(s=>s.trim());
  if (r.status!==200 || j?.code!==200 || typeof j.message!=='string' || !j.message ||
      !cache.includes('private') || !cache.includes('no-store') ||
      !Array.isArray(j.data) || !j.data.every(validRow) || Object.keys(j.meta??{}).sort().join(',')!=='has_next,next_before' ||
      typeof j.meta.has_next!=='boolean' || (j.meta.has_next ? !j.meta.next_before : j.meta.next_before!==null)) return null;
  return j.data;
}
export function errorFrame(r,status) {
  const j=r.json;
  return r.status===status && j?.error===true && j.statusCode===status &&
    ['url','message','statusMessage'].every(k=>typeof j[k]==='string'&&j[k].length>0) &&
    j.data?.code===100*status+1 && typeof j.data.message==='string' && j.data.message.length>0 &&
    j.data.data===null && j.data.meta===null &&
    !/ORA-\d+|DPI-\d+|SQLSTATE|stack trace/i.test(JSON.stringify(j));
}
