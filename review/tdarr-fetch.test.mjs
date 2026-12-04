import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createTdarrFileState} from '../recovery/tdarr-file-state.mjs';
import {diagnoseSettings} from './settings-apply.mjs';
import {fetchTdarr} from './tdarr-fetch.mjs';

const API='/api/v2',FILE='/fixture/film.mkv',KEY='tapi_synthetic_tdarr_key';

async function listen(t,handler){
 const server=http.createServer(handler);
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 return 'http://127.0.0.1:'+server.address().port;
}

for(const key of [KEY,undefined,'  ']){
 test(`Tdarr ${key===KEY?'with a key':key===undefined?'without a key':'with an empty key'} pauses, resumes and queues a retry`,async t=>{
  const expectedKey=key===KEY?KEY:undefined;
  const calls=[];
  let nodePaused=false,file={_id:FILE,DB:'fixture',TranscodeDecisionMaker:'Transcode error'};
  const origin=await listen(t,async(req,res)=>{
   calls.push([req.method,req.url,req.headers['x-api-key']]);
   if(req.headers['x-api-key']!==expectedKey){res.writeHead(401).end();return}
   let raw='';for await(const chunk of req)raw+=chunk;
   const data=raw?JSON.parse(raw).data:null;
   if(req.url===API+'/get-nodes'){res.end(JSON.stringify({fixture:{nodePaused}}));return}
   if(req.url===API+'/update-node')nodePaused=data.nodeUpdates.nodePaused;
   if(req.url===API+'/bulk-update-files'&&data.fileIds[0]===FILE)file={...file,...data.updatedObj};
   res.end(JSON.stringify(req.url===API+'/cruddb'&&data.docID===FILE?file:null));
  });
  const env={TDARR_URL:origin+'/',TDARR_API_KEY:key};
  async function tdarr(route,data){
   const response=await fetchTdarr(origin+route,{method:data?'POST':'GET',headers:{'content-type':'application/json'},body:data?JSON.stringify({data}):undefined},env);
   assert.equal(response.status,200);
   return response.json();
  }
  for(const paused of [true,false]){
   await tdarr(API+'/update-node',{nodeID:'fixture',nodeUpdates:{nodePaused:paused}});
   assert.equal((await tdarr(API+'/get-nodes')).fixture.nodePaused,paused);
  }
  const queued=await createTdarrFileState(tdarr,{libraryId:'fixture'}).queue(FILE);
  assert.equal(queued.TranscodeDecisionMaker,'Queued');
  assert.equal(queued.holdUntil,0);
  assert.deepEqual(calls,[
   ['POST','/update-node'],['GET','/get-nodes'],['POST','/update-node'],['GET','/get-nodes'],
   ['POST','/bulk-update-files'],['POST','/cruddb'],
  ].map(([method,route])=>[method,API+route,expectedKey]));
 });
}

test('Tdarr credentials are confined to the configured origin',async t=>{
 let received=false;
 const other=await listen(t,(_req,res)=>{received=true;res.end('unexpected')});
 await assert.rejects(fetchTdarr(other+API+'/get-nodes',{},{TDARR_URL:'http://127.0.0.1:1',TDARR_API_KEY:KEY}),/TDARR_URL/);
 assert.equal(received,false);
});

test('only an unkeyed Tdarr request can follow redirects',async t=>{
 const received=[];
 const other=await listen(t,(req,res)=>{received.push(req.headers['x-api-key']);res.end('destination')});
 const origin=await listen(t,(_req,res)=>res.writeHead(307,{location:other+API+'/get-nodes'}).end());
 const url=origin+API+'/get-nodes',env={TDARR_URL:origin,TDARR_API_KEY:KEY};
 await assert.rejects(fetchTdarr(url,{redirect:'follow'},env),/fetch failed/);
 assert.deepEqual(received,[]);
 assert.equal(await (await fetchTdarr(url,{},{})).text(),'destination');
 assert.deepEqual(received,[undefined]);
});

test('a malformed Tdarr key fails without including the credential in the error',async t=>{
 const origin=await listen(t,(_req,res)=>res.end('unexpected'));
 const key='bad\n'+KEY;
 await assert.rejects(fetchTdarr(origin+API+'/get-nodes',{},{TDARR_URL:origin,TDARR_API_KEY:key}),{message:'TDARR_API_KEY není platná hodnota HTTP hlavičky.'});
});

test('Review settings checks authenticate to Tdarr and diagnose a rejected key',async t=>{
 const received=[];
 const origin=await listen(t,(req,res)=>{
  received.push([req.method,req.url,req.headers['x-api-key']]);
  res.writeHead(req.headers['x-api-key']===KEY?200:401).end('{}');
 });
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'tdarr-settings-key-'));
 t.after(()=>fs.rm(root,{force:true,recursive:true}));
 const mediaRoot=path.join(root,'media'),reviewRoot=path.join(root,'review'),file=path.join(root,'fixture');
 await Promise.all([fs.mkdir(mediaRoot),fs.mkdir(reviewRoot),fs.writeFile(file,'fixture',{mode:0o700})]);
 for(const [name,value] of Object.entries({TDARR_URL:origin,TDARR_API_KEY:KEY})){
  const previous=process.env[name];
  process.env[name]=value;
  t.after(()=>{if(previous===undefined)delete process.env[name];else process.env[name]=previous});
 }
 const candidate={review:{tdarrUrl:origin,mediaRoot,reviewRoot,database:file,ffmpeg:file,ffprobe:file,sourceRoots:['/fixture'],libraryId:'fixture'},radarr:{}};
 const options={mode:'off',readRows:async table=>table==='librarysettingsjsondb'?[{_id:'fixture',folder:'/fixture'}]:[]};
 assert.deepEqual(await diagnoseSettings(candidate,options),{ok:true});
 process.env.TDARR_API_KEY='wrong-fixture-key';
 await assert.rejects(diagnoseSettings(candidate,options),{code:'settings_tdarr_unavailable'});
 assert.deepEqual(received,[['GET',API+'/get-nodes',KEY],['GET',API+'/get-nodes','wrong-fixture-key']]);
});
