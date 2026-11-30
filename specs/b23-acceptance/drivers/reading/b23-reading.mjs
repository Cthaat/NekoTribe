#!/usr/bin/env node
import { cases } from './recipes.mjs';
import { ReadingTrial } from './site.mjs';

let request;
try {
  const chunks=[];
  let size=0;
  for await (const chunk of process.stdin) {
    size+=chunk.length;
    if (size>262144) throw new Error('oversized request');
    chunks.push(chunk);
  }
  request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Object.hasOwn(cases,request.case)) throw new Error('unknown reading vector');
  const definition=cases[request.case];
  const trial=await ReadingTrial.open(request,definition);
  await trial.observe(definition.steps);
  const evidence=await trial.finish(definition);
  const observed=request.measurements.every(({source,key})=>Object.hasOwn(evidence[source]?.values??{},key));
  process.stdout.write(JSON.stringify({binding:request,status:observed?'observed':'blocked',evidence})+'\n');
} catch {
  process.stdout.write(JSON.stringify({binding:request??null,status:'blocked',evidence:{}})+'\n');
}
