import { isDeepStrictEqual as same } from 'node:util';

const post=(label,options={})=>({label,route:'post',...options});
const digest=(label,options={})=>({label,route:'digest',...options});
const legacy=(label,options={})=>({label,route:'legacy',...options});
const gate=label=>({gate:label});
const lost=['root','boundary','source'].map(part=>`digest-lost-${part}`);
const cancels=['cancel-before-quota','cancel-before-model','cancel-in-model','cancel-before-final','cancel-before-delivery'];
const oversize=['first-source','first-total','final-source','final-total'].map(which=>`post-overflow-${which}`);
const deniedPosts=['post-absent','post-deleted','post-blocked','post-private'];
const legacyGrant=['legacy-grant-before','legacy-grant-after'];
const legacyRevoked=['legacy-revoked-before','legacy-revoked-after'];
const unavailable=['digest-final-access-unproved','digest-final-clock-unproved'];
const currentGrant=['digest-pending','digest-first-grant','digest-regrant','digest-private-role-lost','digest-block','digest-hidden-root'];
const bounded=['digest-default','digest-exclusive','digest-max'];
const invalidBoundary=['digest-missing-boundary','digest-cross-boundary','digest-hidden-boundary'];
const postChanged=['post-edited-prefix','post-edited-suffix','post-dependency-lost','post-final-unproved'];

const isRecord=x=>x!==null && typeof x==='object' && !Array.isArray(x);
const fields=(v,...keys)=>isRecord(v) && same(Object.keys(v).sort(),keys.sort());
const safeMessage=v=>typeof v==='string' && v.trim().length>0 && Buffer.byteLength(v)<=256 &&
  !/ORA-\d+|DPI-\d+|SQLSTATE|SELECT\s.+FROM|stack trace|https?:\/\/|\bBearer\s/i.test(v);
const media=(r,kind)=>String(r.headers?.['content-type']??'').split(';')[0].trim().toLowerCase()===kind;
const noStore=r=>{
  const directives=String(r.headers?.['cache-control']??'').split(',').map(v=>v.trim().toLowerCase());
  return directives.includes('private') && directives.includes('no-store') && !directives.includes('public');
};
const nothing=(obj,code)=>fields(obj,'code','message','data','meta') && obj.code===code &&
  obj.data===null && obj.meta===null && safeMessage(obj.message);
const folded=(...values)=>values.includes(false)?false:values.every(v=>v===true)?true:undefined;
const good=r=>r?.complete===true && r.controls!==false;
const unlessMissing=(r,test)=>good(r)?Boolean(test(r)):undefined;

function responseError(r,code) {
  return unlessMissing(r, item=>{
    const j=item.json, status=Math.floor(code/100);
    return item.status===status && media(item,'application/json') && noStore(item) &&
      fields(j,'error','url','statusCode','statusMessage','message','data') && j.error===true && j.statusCode===status &&
      j.url===item.template && safeMessage(j.message) && safeMessage(j.statusMessage) && nothing(j.data,code) &&
      item.forbidden.every(marker=>!JSON.stringify(j).includes(marker));
  });
}
function uniformErrors(responses,code) {
  const checks=responses.map(r=>responseError(r,code));
  const observed=responses.filter((_,index)=>checks[index]===true);
  return folded(...checks,observed.every(r=>same(r.json,observed[0].json)));
}
function validAnswer(j,refs,text) {
  return fields(j,'code','message','data','meta') && j.code===200 && safeMessage(j.message) && j.meta===null &&
    fields(j.data,'status','text','sources') && same(j.data.sources,refs) &&
    (refs.length===0 ? j.data.status==='empty' && j.data.text===null :
      j.data.status==='generated' && j.data.text===text && Buffer.byteLength(j.data.text)<=16384);
}
function answer(r,{min=0,max=50}={}) {
  if (good(r) && (r.status!==200 || !media(r,'application/json') || !noStore(r))) return false;
  if (!r?.expected?.refs || (r.expected.refs.length>0 && !r.expected.text)) return undefined;
  const {refs,text}=r.expected;
  if (refs.length<min || refs.length>max) return undefined;
  return unlessMissing(r,item=>validAnswer(item.json,refs,text));
}
function oldList(r) {
  if (!r?.expected?.legacy) return undefined;
  return unlessMissing(r,item=>item.status===200 && media(item,'application/json') && same(item.json,item.expected.legacy));
}
function streamEnd(r,kind) {
  if (r.status!==200 || !media(r,'text/event-stream') || !noStore(r)) return undefined;
  const frames=r.frames.filter(f=>f.kind!=='heartbeat');
  if (frames.length!==1 || frames[0].kind!==kind || r.frames.at(-1)!==frames[0] ||
      frames[0].at<r.headersAt || frames[0].at>r.eofAt) return undefined;
  return frames[0];
}
function streamDone(r,reference) {
  return unlessMissing(r,item=>{
    const frame=streamEnd(item,'done');
    return Boolean(frame) && (reference===undefined ? true : same(frame.data,reference));
  });
}
function streamRejected(r) {
  if (!good(r)) return undefined;
  const frame=streamEnd(r,'failed');
  if (!frame || !nothing(frame.data,40401) || r.forbidden.some(marker=>JSON.stringify(frame.data).includes(marker))) return false;
  const heartbeat=r.frames.find(f=>f.kind==='heartbeat');
  if (!heartbeat) return false;
  if (!r.heartbeatControl) return undefined;
  return heartbeat.at<=r.heartbeatControl.effectiveAt && r.heartbeatControl.effectiveAt<=frame.at;
}
const http=(requires,measure)=>({source:'http',requires,measure});
const witness=(source,requires)=>({source,requires});

export const cases={
  'post-summary-root-and-comments':{
    steps:[post('post-visible',{comments:true})],
    checks:{
      rootAndCommentAclBeforeStableLimit:witness('oracle',['post-visible']),
      referencesMatchSelectedLiveIds:http(['post-visible'],g=>answer(g('post-visible'),{min:21,max:21})),
      zeroViewIncrements:witness('db-audit',['post-visible']),
      exactUtf8PrefixesNoRichFields:witness('model',['post-visible'])
    }
  },
  'post-summary-unavailable-root':{
    steps:[...deniedPosts.map(label=>post(label)),post('post-authority-fault',gate('authority-unavailable'))],
    checks:{
      uniform404AndAuthority503:http([...deniedPosts,'post-authority-fault'],g=>folded(
        uniformErrors(deniedPosts.map(g),40401),responseError(g('post-authority-fault'),50301))),
      zeroProviderCalls:witness('model',deniedPosts),
      zeroInferenceReservations:witness('redis',deniedPosts)
    }
  },
  'post-summary-json-sse':{
    steps:[post('post-json',{comments:true}),post('post-sse',{comments:true,accept:'text/event-stream',sameAs:'post-json'}),
      post('post-qzero',{comments:true,accept:'text/event-stream;q=0.0, application/json',sameAs:'post-json'}),
      post('post-preheader',{...gate('revoke-before-headers'),accept:'text/event-stream'}),
      post('post-heartbeat',{...gate('revoke-after-heartbeat'),accept:'text/event-stream',heartbeat:true}),
      ...cancels.map(label=>post(label,{...gate(label),accept:'text/event-stream',cancel:true}))],
    checks:{
      jsonDoneEquivalentAndNoProgressContent:http(['post-json','post-sse','post-qzero'],g=>{
        const json=g('post-json'),qzero=g('post-qzero'),sse=g('post-sse');
        const baseline=answer(json,{max:21});
        return folded(baseline,answer(qzero,{max:21}),
          good(json)&&good(qzero)?same(qzero.json,json.json):undefined,
          streamDone(sse,good(json)?json.json:undefined));
      }),
      singleSanitizedTerminalOrPreHeaderHttpError:http(['post-preheader','post-heartbeat'],g=>folded(
        responseError(g('post-preheader'),40401),streamRejected(g('post-heartbeat')))),
      revocationVisibleBeforeFinalProof:witness('oracle',['post-preheader','post-heartbeat']),
      cancellationFencedAtEachDispatchPhase:witness('control',cancels),
      noLaterDependentWork:witness('db-audit',cancels)
    }
  },
  'post-summary-changed-dependency':{
    steps:[...postChanged.map(label=>post(label,{...gate(label),comments:true})),
      ...oversize.map(label=>post(label,{...gate(label),comments:true}))],
    checks:{
      changedLostAndUnavailableHaveExactErrorsNoStaleOutput:http(postChanged,g=>folded(...postChanged.map(
        (label,index)=>responseError(g(label),[40901,40901,40401,50301][index])))),
      consumedQuotaRemains:witness('redis',postChanged),
      zeroConversationHistoryWrite:witness('db-audit',postChanged),
      fullContentVersionAndBothReadBounds:witness('oracle',['post-edited-suffix',...oversize])
    }
  },
  'channel-digest-current-grant':{
    steps:[legacy(legacyGrant[0]),digest('digest-pending'),
      digest('digest-first-grant',{...gate('grant-before-request'),sameAs:'digest-pending'}),
      digest('digest-regrant',{...gate('regrant-before-request'),sameAs:'digest-first-grant'}),
      digest('digest-private-role-lost',gate('remove-private-role-before-request')),
      digest('digest-block'),digest('digest-hidden-root'),legacy(legacyGrant[1],{sameAs:legacyGrant[0]})],
    checks:{
      currentGrantRoleBlockAndRootProved:witness('oracle',currentGrant),
      onlyCurrentVisibleBodiesReceived:witness('model',currentGrant),
      noHiddenReferencesAndLegacyGetStable:http([...currentGrant,...legacyGrant],g=>folded(
        responseError(g('digest-pending'),40401),answer(g('digest-first-grant'),{max:20}),
        answer(g('digest-regrant'),{max:20}),responseError(g('digest-private-role-lost'),40401),
        answer(g('digest-block'),{max:20}),answer(g('digest-hidden-root'),{max:20}),
        ...legacyGrant.map(label=>oldList(g(label)))))
    }
  },
  'channel-digest-window-and-limit':{
    steps:[digest('digest-default'),digest('digest-exclusive',{limit:2,boundary:true}),digest('digest-max',{limit:50}),
      digest('digest-too-large',{limit:51}),...invalidBoundary.map(label=>digest(label,{boundary:true}))],
    checks:{
      boundedPageAndUniformMissingBoundary:http([...bounded,'digest-too-large',...invalidBoundary],g=>folded(
        answer(g('digest-default'),{min:20,max:20}),answer(g('digest-exclusive'),{min:2,max:2}),
        answer(g('digest-max'),{min:50,max:50}),responseError(g('digest-too-large'),40001),
        uniformErrors(invalidBoundary.map(g),40401))),
      sameSnapshotExclusiveFf6IdBoundary:witness('oracle',[...bounded,...invalidBoundary]),
      zeroReadMarkAndOutboxDml:witness('db-audit',[...bounded,'digest-too-large',...invalidBoundary]),
      orderedBodiesWithoutAuthorsQuotesOrAttachments:witness('model',bounded)
    }
  },
  'channel-digest-unproved-or-revoked':{
    steps:[legacy(legacyRevoked[0]),digest('digest-unproved-time',gate('unproved-before-inference')),
      ...lost.map(label=>digest(label,{...gate(label),boundary:true})),legacy(legacyRevoked[1],{sameAs:legacyRevoked[0]}),
      digest('digest-generation',{...gate('generation-only'),boundary:true}),
      digest('digest-fresh',{after:'digest-generation',boundary:true}),
      digest('digest-unchanged',{boundary:true}),digest('digest-invalidated',{...gate('invalidate-identity'),boundary:true}),
      ...unavailable.map(label=>digest(label,{...gate(label),boundary:true}))],
    checks:{
      unknownClockUnavailableRevocationSuppressesDeliveryLegacyGetWorks:http(['digest-unproved-time',...lost,...legacyRevoked],g=>folded(
        responseError(g('digest-unproved-time'),50301),...lost.map(label=>responseError(g(label),40401)),
        ...legacyRevoked.map(label=>oldList(g(label))))),
      grantGeneration409AndFreshRetryWithNoPermissionGain:http(['digest-generation','digest-fresh'],g=>folded(
        responseError(g('digest-generation'),40901),answer(g('digest-fresh'),{max:20}))),
      unchangedControlSuccessAndInvalidIdentityUsesAuth:http(['digest-unchanged','digest-invalidated'],g=>folded(
        answer(g('digest-unchanged'),{min:1,max:20}),responseError(g('digest-invalidated'),40101))),
      unprovedCurrentAccessOrTime503:http(unavailable,g=>folded(...unavailable.map(label=>responseError(g(label),50301)))),
      clockProofAbsentOrGrantRevoked:witness('oracle',['digest-unproved-time',...lost]),
      freshSnapshotProvesGrantOnlyChangeOrProvedLoss:witness('oracle',[...lost,'digest-generation','digest-fresh','digest-unchanged',...unavailable]),
      zeroInferenceForUnprovedTime:witness('model',['digest-unproved-time']),
      revocationBarrierBeforeDelivery:witness('control',lost),
      cohortOnlyMutationAndDeliveryBarriers:witness('control',['digest-generation','digest-fresh','digest-invalidated',...unavailable])
    }
  }
};

export const canRetryDigest=r=>responseError(r,40901)===true;
