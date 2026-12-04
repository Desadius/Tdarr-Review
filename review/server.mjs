import {extractPreview} from './av-preview.mjs';
import {pruneSessions,pruneAuthAttempts} from './auth-state.mjs';
import {RESUME_RETRY_TICK_MS,resumeRetryDelay} from './resume-retry.mjs';
import {publishApproval} from '../recovery/quarantine-retention.mjs';
import {extractListeningAudio} from './audio-listen.mjs';
import {assessment} from './assessment.mjs';
import {identityChange,unreadableIdentity,durationException} from './recheck.mjs';
import {defaults,validate,mapReview} from './config.mjs';
import {fetchTdarr} from './tdarr-fetch.mjs';
import {lowPriorityCommand} from './low-priority.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {safeFile,hash,atomicJSON,command,probe,inspect,replaceChecked,recoverTransactions} from './core.mjs';
import {measure} from './progress.mjs';
import {walk} from './media-walk.mjs';
import {createTvDiscovery} from './tv-discovery.mjs';
import {tvRoutes} from './routes/tv.mjs';
import {appVersion} from './app-version.mjs';
import {logEvent} from './log.mjs';
import {createApprovalTransaction,outcomeLog,auditFailed} from './approval-transaction.mjs';
import {recordDecision} from './decision-audit.mjs';
import {createAdvisories} from './advisory.mjs';
import {isLoopback,recoveryStatusHealth,healthSummary} from './health-status.mjs';
import {readRecoveryRuntime,recoveryStatusFile} from './recovery-snapshot.mjs';
import {captureReceipt,cleanupReviewed} from './cleanup.mjs';
import {resolveReviewSource} from './source-mapping.mjs';
import {matchReviewJob} from './job-matching.mjs';
import {createArtwork} from './artwork.mjs';
import {createReviewSessionStore,ReviewSessionError,reviewRequirements} from './review-session.mjs';
import {createPreviewCache,PreviewCacheError,previewCacheKey} from './preview-cache.mjs';
import {createPreviewRenderer} from './preview-render.mjs';
import {defaultPreviewPlan,previewCandidateOrder} from './preview-plan.mjs';
import {defaultPreviewSettings,validatePreviewSettings,previewLimits} from './preview-settings.mjs';
import {createQuarantineDelete} from './quarantine-delete.mjs';
import {busyFor as policyBusyFor,mutationKind} from './busy-guards.mjs';
import {respond,apiError} from './routes/http.mjs';
import {login,authenticated} from './routes/auth.mjs';
import {libraryRoutes} from './routes/library.mjs';
import {itemRoutes} from './routes/items.mjs';
import {previewRoutes} from './routes/previews.mjs';
import {settingsRoutes} from './routes/settings.mjs';
import {staticRoutes} from './routes/static.mjs';
import {nodeRoutes} from './routes/nodes.mjs';
import {previewCodeVersion as readPreviewCodeVersion} from './preview-version.mjs';
import {createSharedSettingsStore,readActiveSettings} from './shared-settings.mjs';
import {createSettingsApply} from './settings-apply.mjs';
import {invalidationLevel} from './settings-invalidation.mjs';
import {createRecoveryControlClient} from './recovery-control.mjs';
import {sharedSettingsRoutes} from './routes/shared-settings.mjs';
import {sonarrRoutes} from './routes/sonarr.mjs';
import {createSonarrSourceInspection} from './sonarr-source-inspection.mjs';
import {createSonarrReconciliation} from './sonarr-reconciliation.mjs';
import {createSonarrResultInspection} from './sonarr-result-inspection.mjs';
import {inspectTvReviewPair,supportedTvReviewItem,tvReviewBlockCode} from './tv-review.mjs';
import {validTvStrictProof,tvStrictProofMatchesFiles} from './tv-flow-proof.mjs';
import {createTvInstallLedger} from './tv-install-ledger.mjs';
import {createTvSeasonSampleService} from './tv-season-sample-service.mjs';

const ROOT=path.dirname(fileURLToPath(import.meta.url));
const DATA=process.env.DATA_ROOT||'/data',PORT=Number(process.env.PORT||8270),APP_VERSION=await appVersion();
const configfile=path.join(DATA,'settings.json');
let activeSettings=await readActiveSettings(DATA,{checkPrivate:false});
let config=activeSettings?.review||validate(JSON.parse(await fs.readFile(configfile,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return JSON.stringify(defaults())})));
const sharedSettings=createSharedSettingsStore({data:DATA});
const sonarrSourceInspection=createSonarrSourceInspection({getSnapshot:async revision=>{
 const current=await sharedSettings.current();if(current.revision!==revision)throw Object.assign(Error('Settings changed'),{code:'settings_conflict'});
 const sonarr=await sharedSettings.sonarrConnection(revision);
 return {revision,sonarr,tv:current.draft.libraries?.tv??null};
}});
const sonarrReconciliation=createSonarrReconciliation({getSnapshot:async revision=>{
 const current=await sharedSettings.current();if(current.revision!==revision)throw Object.assign(Error('Settings changed'),{code:'settings_conflict'});
 return current;
}});
const sonarrResultInspection=createSonarrResultInspection({getSnapshot:async revision=>{
 const current=await sharedSettings.current();if(current.revision!==revision)throw Object.assign(Error('Settings changed'),{code:'settings_conflict'});
 const sonarr=await sharedSettings.sonarrConnection(revision);
 return {revision,sonarr,tv:current.draft.libraries?.tv??null,review:{database:current.draft.review?.database??'',ffprobe:current.draft.review?.ffprobe??''}};
}});
const activeConnection=async()=>activeSettings?activeSettings.radarr:JSON.parse(await fs.readFile(path.join(DATA,'radarr.json'),'utf8'));
let MEDIA,REVIEW,TDARR,DB,FFPROBE,HOST;
function applyConfig(){({mediaRoot:MEDIA,reviewRoot:REVIEW,tdarrUrl:TDARR,database:DB,ffprobe:FFPROBE}=config);HOST=new URL(config.publicOrigin).host;}
applyConfig();
let statsCache=null,statsTask=null;
let settingsBusy=false;
await fs.mkdir(DATA,{recursive:true});await fs.mkdir(path.join(DATA,'transactions'),{recursive:true});
const keyfile=path.join(DATA,'access-key');
const tvInstallLedger=createTvInstallLedger({data:DATA,getQuarantineRoot:()=>activeSettings?.libraries?.tv?.quarantineRoot||''});
let KEY=await fs.readFile(keyfile,'utf8').catch(()=>null);
if(!KEY){KEY=crypto.randomBytes(24).toString('base64url');await fs.writeFile(keyfile,KEY,{mode:0o600,flag:'wx'})}
KEY=KEY.trim();
const statefile=path.join(DATA,'state.json');
import { rejectionReason, recordRejection } from './rejection-audit.mjs';
import {createReplacement} from './radarr-replacement.mjs';
import {createRecoveryAttention} from './recovery-attention.mjs';
import {createRecoveryDeferrals} from './recovery-deferrals.mjs';
import {createDiagnosticExport} from './diagnostic-export.mjs';
import {createInstalledAssessment} from './installed-assessment.mjs';
import {createTdarrHandoff} from './tdarr-handoff.mjs';
import {createRecoverySafeRestore} from './recovery-safe-restore.mjs';
import {createTranscodeRetry} from './transcode-retry.mjs';
let state=JSON.parse(await fs.readFile(statefile,'utf8').catch(()=>'{"items":{},"history":[],"sessions":{},"pauses":[]}'));
if(!state.reviewSessions||typeof state.reviewSessions!=='object'||Array.isArray(state.reviewSessions))state.reviewSessions={};
if(!state.tvReview||typeof state.tvReview!=='object'||Array.isArray(state.tvReview))state.tvReview={};
if(!state.tvReview.reviewSessions||typeof state.tvReview.reviewSessions!=='object'||Array.isArray(state.tvReview.reviewSessions))state.tvReview.reviewSessions={};
if(!state.tvReview.approvals||typeof state.tvReview.approvals!=='object'||Array.isArray(state.tvReview.approvals))state.tvReview.approvals={};
if(!Array.isArray(state.tvReview.history))state.tvReview.history=[];
let tvReviewSessions=null,tvPerform=null;
// Confirmed replacements wait here while another replacement or batch runs (#155). After a restart
// nothing queued runs by itself: the entries are kept as interrupted until the person confirms again.
if(!Array.isArray(state.replacementQueue))state.replacementQueue=[];
if(!Array.isArray(state.queueInterrupted))state.queueInterrupted=[];
if(state.replacementQueue.length){const at=new Date().toISOString();state.queueInterrupted.push(...state.replacementQueue.map(q=>({id:q.id,title:q.title,queuedAt:q.queuedAt,interruptedAt:at})));state.queueInterrupted=state.queueInterrupted.slice(-50);state.replacementQueue=[]}
for(const h of state.history||[])if(h.status==='error'&&h.message?.includes('Unexpected token')&&h.message.includes('OK'))h.fixedIn='1.1.0';
let previewBusy=false;
let active=null,scanPromise=null,cache=null,cacheAt=0,batchRunning=false;
let mutationOwner=null;
let recoveryRestoreBusy=false;
// Node pauses taken by the running replacement or batch are owned by it, not unresolved: they do not
// block reviews of other films. Once the operation ends, any pause left behind blocks as before.
const operationPauses=()=>!!(active||batchRunning);
// The film being replaced, or waiting in the running batch, accepts no review, approval or preview work.
function itemInOperation(id){return active?.id===id||!!(batchRunning&&state.batch?.remaining?.some(x=>x.id===id))||state.replacementQueue.some(q=>q.id===id)}
// Adds a confirmed replacement to the queue; a repeated request for the same film adds nothing.
async function enqueueReplacement(item,{reviewRevision,acceptDuration=false}){
 const existing=state.replacementQueue.find(q=>q.id===item.id);if(existing)return {queued:true,duplicate:true,position:state.replacementQueue.indexOf(existing)+1};
 state.replacementQueue.push({id:item.id,title:item.title,snapshot:item.snapshot,reviewRevision,acceptDuration:acceptDuration===true,queuedAt:new Date().toISOString()});
 state.queueInterrupted=state.queueInterrupted.filter(q=>q.id!==item.id);await save();
 logEvent('replacement.queued',{id:item.id,title:item.title,position:state.replacementQueue.length});
 return {queued:true,duplicate:false,position:state.replacementQueue.length};
}
// Runs queued replacements one at a time once nothing else replaces media. Each one starts from a
// fresh scan: a changed snapshot or review revision fails that entry and keeps both files.
let queueRunning=false;
async function drainQueue(){
 if(queueRunning)return;queueRunning=true;
 try{
  while(!active&&!batchRunning&&state.replacementQueue.length){
   if(busyFor('approve'))break;
   // Reserve foreground work like a request does, so nothing else starts while the entry is checked.
   const q=state.replacementQueue[0],owner={kind:'queue'};mutationOwner=owner;
   let fresh=null;try{fresh=(await scan(true,null,owner)).find(x=>x.id===q.id)}catch{}
   state.replacementQueue.shift();await save();
   if(!fresh||fresh.snapshot!==q.snapshot){
    const outcome={id:q.id,title:q.title,action:'approve',status:'error',message:'Soubory se od zařazení do fronty změnily; nahrazení neproběhlo a oba soubory zůstaly zachované.',time:new Date().toISOString()};
    state.history.unshift(outcome);state.history=state.history.slice(0,150);mutationOwner=null;await save();logEvent('action.finished',outcomeLog(outcome));continue;
   }
   // perform() sets active before its first await, so the reservation hands over without a gap.
   const running=perform('approve',{...fresh,reviewRevision:q.reviewRevision},q.acceptDuration);mutationOwner=null;await running;
  }
 }finally{queueRunning=false;if(mutationOwner?.kind==='queue')mutationOwner=null}
}
function busyFor(kind,owner=null){
 return policyBusyFor(kind,{foreground:mutationOwner&&mutationOwner!==owner,active,batchRunning,resumeTask,previewBusy,settingsBusy,reviewSessions:reviewSessions.busy||!!tvReviewSessions?.busy,scan:scanPromise,recovery:recovery.length,pauses:operationPauses()?0:state.pauses.length,statistics:statsTask,previewHolds:previewMutationHolds});
}
let saveChain=Promise.resolve();
const save=()=>{const snapshot=structuredClone(state);saveChain=saveChain.catch(()=>{}).then(()=>atomicJSON(statefile,snapshot));return saveChain};
const reviewSessions=createReviewSessionStore({getState:()=>state,save,verify:verifyReviewItem});
const previewSettingsFile=path.join(DATA,'preview-settings.json');
let previewSettings=validatePreviewSettings({...defaultPreviewSettings(),...JSON.parse(await fs.readFile(previewSettingsFile,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return '{}'}))});
const previewCodeVersion=await readPreviewCodeVersion();
const previewVersion=()=>hash(previewCodeVersion+'|'+JSON.stringify([MEDIA,REVIEW,FFPROBE,config.ffmpeg]));
const previewVersionFor=library=>library==='tv'?hash(previewVersion()+'|tv|'+activeSettings?.generation+'|'+JSON.stringify(activeSettings?.libraries?.tv||null)):previewVersion();
const previewPairs=new Map(),previewPlans=new Map(),previewAttempts=new Map();
let previewMutationHolds=0,previewPlanning=null;
async function previewIdentity(request){
 if(request.rendererVersion!==previewVersionFor(request.library))throw new ReviewSessionError('preview_settings_changed',409);
 if(request.library==='tv'){
  if(tvDiscovery.mode()!=='strict-review')throw new ReviewSessionError('preview_files_unavailable',409);
  const item=await refreshTvReviewItem(request.itemId);if(item.snapshot!==request.snapshot)throw new ReviewSessionError('preview_files_changed',409);
  let a,b;try{[a,b]=await Promise.all([safeFile(activeSettings.libraries.tv.mediaRoot,item.relative),safeFile(activeSettings.libraries.tv.reviewRoot,item.reviewRelative)])}catch{throw new ReviewSessionError('preview_files_unavailable',409)}
  if(hash(a.fp+'|'+b.fp)!==item.fileSnapshot)throw new ReviewSessionError('preview_files_changed',409);
  return {a,b};
 }
 const item=state.items[request.itemId];
 if(!item||item.snapshot!==request.snapshot)throw new ReviewSessionError('preview_files_changed',409);
 let a,b;try{a=await safeFile(MEDIA,item.relative);b=await safeFile(REVIEW,item.reviewRelative)}catch{throw new ReviewSessionError('preview_files_unavailable',409)}
 if(hash(a.fp+'|'+b.fp)!==request.snapshot)throw new ReviewSessionError('preview_files_changed',409);
 return {a,b};
}
async function previewPair(request,{background=false}={}){
 const {a,b}=await previewIdentity(request),key=request.itemId+'|'+request.snapshot+'|'+request.rendererVersion;
 let pair=previewPairs.get(key);
 if(!pair){
  const lower=background&&process.platform==='linux';
  const read=file=>command(...lowPriorityCommand(FFPROBE,['-v','error','-show_streams','-show_format','-of','json',file],lower),{timeout:30000}).then(JSON.parse);
  const [pa,pb]=await Promise.all([read(a.path),read(b.path)]);
  await previewIdentity(request);pair={a,b,pa,pb};
  previewPairs.set(key,pair);while(previewPairs.size>40)previewPairs.delete(previewPairs.keys().next().value);
 }
 return pair;
}
const previews=await createPreviewCache({directory:path.join(DATA,'preview-cache'),rendererVersion:previewVersion(),limits:previewLimits(previewSettings),backgroundDelayMs:1000,
 render:createPreviewRenderer({getPair:previewPair,getConfig:()=>config}),verify:async request=>{await previewIdentity(request);return true},
 allowBackground:()=>previewSettings.enabled&&!busyFor('background'),
 onError:error=>{if(!['CANCELLED','STALE'].includes(error.code))console.error('Preview preparation: '+error.message)}
});
const previewPlanKey=(id,library='movies')=>library==='tv'?'tv:'+id:id;
function previewPreparation(id,snapshot,library='movies'){
 const plan=previewPlans.get(previewPlanKey(id,library)),updated=Date.now();
 if(!plan||plan.snapshot!==snapshot)return {snapshot,updated,state:previewSettings.enabled?'waiting':'disabled',ready:0,total:0,error:null,defaultScope:null,jobs:[]};
 const jobs=plan.requests.map(request=>({mode:request.mode,seconds:request.seconds,originalIndex:request.originalIndex,reviewIndex:request.reviewIndex,previewProfile:request.profile,status:previews.status(request)}));
 const ready=jobs.filter(job=>job.status==='ready').length,failed=jobs.some(job=>job.status==='error'),running=jobs.some(job=>job.status==='running'),queued=jobs.some(job=>job.status==='queued');
 const quota=previews.stats().backgroundBudgetBlocked&&ready<jobs.length;
 return {snapshot,updated,state:!previewSettings.enabled?'disabled':running?'running':ready===jobs.length&&jobs.length&&!plan.unavailableReason?'ready':failed||quota?'error':ready?'partial':queued?'waiting':plan.unavailableReason?'unavailable':'waiting',ready,total:jobs.length,error:plan.unavailableReason||(quota?'Příprava čeká na místo v mezipaměti. Zvyš její limit nebo použij vytvoření ukázky na požádání.':failed?'Některé ukázky se nepodařilo předpřipravit. Zkus je vytvořit ručně nebo použij vlastní přehrávač.':null),defaultScope:plan.defaultScope,chosenAudioLanguage:plan.chosenAudioLanguage||null,jobs};
}
async function planPreviewItem(id,snapshot,background=false,library='movies'){
 const rendererVersion=previewVersionFor(library),libraryField=library==='tv'?{library:'tv'}:{};
 const pair=await previewPair({itemId:id,snapshot,rendererVersion,...libraryField},{background});
 const store=library==='tv'?tvReviewSessions:reviewSessions,scope={...store.get(id,snapshot).session.scope,seconds:null};
 const base=defaultPreviewPlan({itemId:id,snapshot,durationA:Number(pair.pa.format?.duration),durationB:Number(pair.pb.format?.duration),originalTracks:(pair.pa.streams||[]).filter(s=>s.codec_type==='audio'),reviewTracks:(pair.pb.streams||[]).filter(s=>s.codec_type==='audio'),scope,rendererVersion,...previewSettings});
 const plan={...base,requests:base.requests.map(request=>({...request,...libraryField}))};
 const planKey=previewPlanKey(id,library),prior=previewPlans.get(planKey);
 if(prior?.snapshot===snapshot&&(prior.defaultScope?.originalIndex!==plan.defaultScope.originalIndex||prior.defaultScope?.reviewIndex!==plan.defaultScope.reviewIndex)){
  await previews.cancelBackground({itemId:id,wait:true});for(const [key,request] of previewAttempts)if(request.itemId===id)previewAttempts.delete(key);
 }
 previewPlans.set(planKey,{...plan,snapshot,library});return plan;
}
async function prepareTvPreviewPlan(id,snapshot){
 const plan=await planPreviewItem(id,snapshot,false,'tv');
 if(!previewSettings.enabled)return plan;
 for(const request of plan.requests){
  const key=previewCacheKey(request,previewVersionFor('tv'));if(previewAttempts.has(key)||previews.status(request)==='ready')continue;
  const record={...request,expiresAt:null};previewAttempts.set(key,record);
  void previews.request(request,{priority:'background'}).then(()=>{const stored=previews.entryInfo(request);if(stored&&previewAttempts.get(key)===record)record.expiresAt=stored.created+previewSettings.retentionDays*86400000}).catch(error=>{if(error.code==='CANCELLED')previewAttempts.delete(key)});
 }
 return plan;
}
// The film last opened for review; its successors are prepared next while it is being reviewed.
let previewFocus=null;
function focusPreviews(id){if(previewFocus===id)return;previewFocus=id;void preparePreviews().catch(error=>console.error('Preview preparation: '+error.message))}
async function preparePreviews(items=cache||[]){
 if(previewPlanning)return previewPlanning;
 previewPlanning=(async()=>{
  const valid=new Map(items.filter(item=>item.snapshot&&state.items[item.id]?.snapshot===item.snapshot).map(item=>[item.id,item.snapshot]));
  for(const [id,plan] of previewPlans)if(!id.startsWith('tv:')&&valid.get(id)!==plan.snapshot){previewPlans.delete(id);await previews.invalidate({itemId:id})}
  for(const [key,request] of previewAttempts)if(valid.get(request.itemId)!==request.snapshot||request.expiresAt&&Date.now()>=request.expiresAt)previewAttempts.delete(key);
  await previews.prune();
  if(!previewSettings.enabled)return;
  const candidates=previewCandidateOrder(items.filter(item=>valid.get(item.id)===item.snapshot&&state.items[item.id]?.info),previewFocus).slice(0,previewSettings.maxFilms);
  for(const item of candidates){
   if(busyFor('background'))break;
   try{
    const plan=await planPreviewItem(item.id,item.snapshot,true);
    for(const request of plan.requests){
     const key=previewCacheKey(request,previewVersion());if(previewAttempts.has(key))continue;
     const info=previews.entryInfo(request),record={...request,expiresAt:info?info.created+previewSettings.retentionDays*86400000:null};previewAttempts.set(key,record);
     if(previews.status(request)==='ready')continue;
     void previews.request(request,{priority:'background'}).then(()=>{const stored=previews.entryInfo(request);if(stored&&previewAttempts.get(key)===record)record.expiresAt=stored.created+previewSettings.retentionDays*86400000}).catch(error=>{if(error.code==='CANCELLED')previewAttempts.delete(key)});
    }
   }catch(error){if(state.items[item.id]?.snapshot===item.snapshot)previewPlans.set(item.id,{snapshot:item.snapshot,defaultScope:null,requests:[],unavailableReason:'Ukázky nyní nelze předpřipravit. Ověř dostupnost souborů.'});console.error('Preview plan: '+error.message)}
  }
 })().finally(()=>{previewPlanning=null});return previewPlanning;
}
async function forgetPreviews(id){
 previewPlans.delete(id);previewPlans.delete('tv:'+id);for(const [key,request] of previewAttempts)if(request.itemId===id)previewAttempts.delete(key);
 for(const key of previewPairs.keys())if(key.startsWith(id+'|'))previewPairs.delete(key);
 try{await previews.invalidate({itemId:id})}catch(error){console.error('Preview cleanup: '+error.message)}
}
function reviewMutationBlocked(owner=null){return busyFor('reviewSession',owner)}
async function verifyReviewItem(item,{id,snapshot},guard=true){
 if(guard&&reviewMutationBlocked())throw new ReviewSessionError('finish_action_or_recovery',409);
 if(typeof item.reviewRelative!=='string'||hash(item.reviewRelative).slice(0,24)!==id||state.items[id]!==item||item.snapshot!==snapshot)throw new ReviewSessionError('review_item_unmapped',409);
 let a,b;
 try{a=await safeFile(MEDIA,item.relative);b=await safeFile(REVIEW,item.reviewRelative)}catch{throw new ReviewSessionError('review_files_unavailable',409)}
 if(hash(a.fp+'|'+b.fp)!==snapshot)throw new ReviewSessionError('review_files_changed',409);
 const read=async file=>JSON.parse(await command(FFPROBE,['-v','error','-show_streams','-show_format','-of','json',file],{timeout:30000}));
 const [original,review]=await Promise.all([read(a.path),read(b.path)]);
 let unchanged=false;try{unchanged=(await safeFile(MEDIA,item.relative)).fp===a.fp&&(await safeFile(REVIEW,item.reviewRelative)).fp===b.fp}catch{}
 if(!unchanged)throw new ReviewSessionError('review_files_changed_during_check',409);
 if(guard&&reviewMutationBlocked())throw new ReviewSessionError('review_action_started',409);
 if(state.items[id]!==item||item.snapshot!==snapshot)throw new ReviewSessionError('review_item_changed_during_check',409);
 const duration=Math.min(Number(original.format?.duration),Number(review.format?.duration));
 if(!Number.isFinite(duration)||duration<=0)throw new ReviewSessionError('review_duration_unverifiable',409);
 const indexes=probe=>(probe.streams||[]).filter(stream=>stream.codec_type==='audio').map(stream=>stream.index);
 return {duration,originalIndexes:indexes(original),reviewIndexes:indexes(review),requirements:reviewRequirements(original,review)};
}
const sessions=new Map(Object.entries(state.sessions||{}));pruneSessions(sessions);state.sessions=Object.fromEntries(sessions);
async function readRows(table,cfg=config){
 const collections={jobsjsondb:'JobsJSONDB',librarysettingsjsondb:'LibrarySettingsJSONDB',statisticsjsondb:'StatisticsJSONDB'};
 if(!collections[table])throw Error('Unsupported Tdarr collection');
 let db;
 try{db=new DatabaseSync(cfg.database,{readOnly:true});return db.prepare(`SELECT json_data FROM ${table}`).all().map(r=>JSON.parse(r.json_data))}
 catch(e){if(!/unable to open database file/.test(e.message))throw e}
 finally{db?.close()}
 const r=await fetchTdarr(cfg.tdarrUrl+'/api/v2/cruddb',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({data:{collection:collections[table],mode:'getAll'}}),signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw Error('Tdarr database API: '+r.status);
 const rows=await r.json();if(!Array.isArray(rows)||rows.some(x=>!x||typeof x!=='object'||Array.isArray(x)))throw Error('Invalid Tdarr database response');
 return rows;
}
const dbRows=table=>readRows(table);
// Read-only TV discovery (#271). It works from the applied settings only and keeps its state under state.tv.
const tvDiscovery=createTvDiscovery({getSettings:()=>activeSettings?{tv:activeSettings.libraries?.tv??null,sonarr:activeSettings.sonarr??null,generation:activeSettings.generation??null}:null,getMovieRoots:()=>({mediaRoot:MEDIA,reviewRoot:REVIEW,reviewPrefixes:config.reviewPrefixes,quarantineRoot:activeSettings?.radarr?.quarantineRoot||''}),getState:()=>state,save,dbRows});
const tvPlanPins=new Map();
function trimTvPlanPins(){const cutoff=Date.now()-120000;for(const [key,value] of tvPlanPins)if(value.at<cutoff)tvPlanPins.delete(key);while(tvPlanPins.size>8)tvPlanPins.delete(tvPlanPins.keys().next().value)}
async function pinTvDiscovery(overview){
 const current=await sharedSettings.current(),generation=activeSettings?.generation??null;
 const discoveryRevision=hash(JSON.stringify({overview,generation,settingsRevision:current.revision}));
 trimTvPlanPins();tvPlanPins.set(discoveryRevision,{overview,generation,settingsRevision:current.revision,discoveryRevision,at:Date.now()});
 return {settingsRevision:current.revision,discoveryRevision,generation};
}
const tvSeasonSampleService=createTvSeasonSampleService({
 getContext:async(settingsRevision,discoveryRevision)=>({active:activeSettings,current:await sharedSettings.current(),pin:tvPlanPins.get(discoveryRevision)||null,requestedRevision:settingsRevision}),
 dbRows,
});
const tvWorkflowState={items:{},reviewSessions:state.tvReview.reviewSessions,approvals:state.tvReview.approvals,history:state.tvReview.history};
const tvReviewInspector=createSonarrResultInspection({getSnapshot:async revision=>{
 const current=await sharedSettings.current();if(current.revision!==revision)throw Object.assign(Error('Settings changed'),{code:'settings_conflict'});
 if(!activeSettings||current.generation!==activeSettings.generation)throw Object.assign(Error('Applied settings changed'),{code:'settings_conflict'});
 return {revision,sonarr:activeSettings.sonarr??null,tv:activeSettings.libraries?.tv??null,review:{database:activeSettings.review?.database??'',ffprobe:activeSettings.review?.ffprobe??''}};
}});
async function refreshTvReviewItem(id){
 const settings=activeSettings,tv=settings?.libraries?.tv;
 if(!settings||tv?.mode!=='strict-review')throw new ReviewSessionError('tv_review_disabled',409);
 const overview=await tvDiscovery.result({force:true});
 const item=(overview.series||[]).flatMap(series=>(series.seasons||[]).flatMap(season=>season.results||[])).find(result=>result.id===id);
 if(!item)throw new Error('TV result is no longer exactly bound. Refresh the TV overview.');
 const eligible=supportedTvReviewItem(item);if(!eligible.ok)throw new ReviewSessionError(tvReviewBlockCode(eligible.reason),409);
 const currentSettings=await sharedSettings.current();
 const inspection=await tvReviewInspector.inspect(currentSettings.revision,item.series.id,item.file.episodeFileId);
 if(inspection.status!=='matched'||inspection.binding?.seriesId!==item.binding?.seriesId||inspection.binding?.episodeFileId!==item.binding?.episodeFileId||JSON.stringify(inspection.binding?.episodeIds)!==JSON.stringify(item.binding?.episodeIds))throw new Error('Sonarr binding or strict result evidence changed. Refresh the TV overview.');
 const [a,b]=await Promise.all([safeFile(tv.mediaRoot,item.relative),safeFile(tv.reviewRoot,item.reviewRelative)]);
 if(a.fp!==item.sourceFP||b.fp!==item.resultFP||hash(a.fp+'|'+b.fp)!==item.fileSnapshot)throw new Error('TV files changed. Refresh the overview before review.');
 const receiptFile=await safeFile(tv.reviewRoot,item.reviewRelative+'.tdarr-receipt.json');
 if(receiptFile.stat.size>65536)throw new Error('Strict TV flow evidence is too large.');
 const receipt=JSON.parse(await fs.readFile(receiptFile.path,'utf8'));
 if(!validTvStrictProof(receipt)||receipt.jobId!==item.jobId||!tvStrictProofMatchesFiles(receipt,a.stat,b.stat))throw new Error('Strict TV flow evidence is missing or changed.');
 const [sourceProbe,resultProbe]=await Promise.all([probe(FFPROBE,a.path),probe(FFPROBE,b.path)]),technical=inspectTvReviewPair(sourceProbe,resultProbe);
 if(!technical.ok)throw new ReviewSessionError(tvReviewBlockCode(technical.reason),409);
 const [a2,b2]=await Promise.all([safeFile(tv.mediaRoot,item.relative),safeFile(tv.reviewRoot,item.reviewRelative)]);
 if(a2.fp!==a.fp||b2.fp!==b.fp)throw new Error('TV file changed during technical inspection.');
 const record={id,title:item.series.title+' · '+item.episodes.map(e=>'S'+String(e.seasonNumber??0).padStart(2,'0')+'E'+String(e.episodeNumber??0).padStart(2,'0')).join(', '),relative:item.relative,outputRelative:item.relative,reviewRelative:item.reviewRelative,snapshot:item.snapshot,fileSnapshot:item.fileSnapshot,originalFP:a.fp,reviewFP:b.fp,originalBytes:a.stat.size,reviewBytes:b.stat.size,jobId:item.jobId,flowProofHash:hash(JSON.stringify(receipt)),jobEvidenceHash:item.jobEvidenceHash,seriesId:item.series.id,seriesTitle:item.series.title,seriesType:item.series.seriesType,episodeFileId:item.file.episodeFileId,episodeIds:[...item.binding.episodeIds],episodes:item.episodes.map(value=>({...value})),settingsGeneration:settings.generation,settingsRevision:currentSettings.revision,strictProof:receipt.strictProof,info:technical,sourceProbe,resultProbe};
 tvWorkflowState.items[id]=record;
 return record;
}
async function tvStrictBlockReason(item){
 const eligible=supportedTvReviewItem(item);if(!eligible.ok)return eligible.reason;
 try{
  const tv=activeSettings.libraries.tv,[source,result]=await Promise.all([safeFile(tv.mediaRoot,item.relative),safeFile(tv.reviewRoot,item.reviewRelative)]);
  if(item.sourceFP&&source.fp!==item.sourceFP||item.resultFP&&result.fp!==item.resultFP)return 'files_changed';
  const [a,b]=await Promise.all([probe(FFPROBE,source.path),probe(FFPROBE,result.path)]),technical=inspectTvReviewPair(a,b);
  return technical.ok?null:tvReviewBlockCode(technical.reason);
 }catch{return 'tv_technical_facts_unavailable'}
}
tvReviewSessions=createReviewSessionStore({getState:()=>tvWorkflowState,save:async()=>{state.tvReview.reviewSessions=tvWorkflowState.reviewSessions;state.tvReview.approvals=tvWorkflowState.approvals;state.tvReview.history=tvWorkflowState.history;await save()},getItems:state=>state.items,getSessions:state=>state.reviewSessions,verify:async item=>{
 const fresh=await refreshTvReviewItem(item.id);if(fresh.snapshot!==item.snapshot||fresh.settingsGeneration!==item.settingsGeneration)throw new ReviewSessionError('review_item_changed_during_save',409);
 tvWorkflowState.items[item.id]=item;
 return {duration:fresh.info.durationA,originalIndexes:fresh.sourceProbe.streams.filter(s=>s.codec_type==='audio').map(s=>s.index),reviewIndexes:fresh.resultProbe.streams.filter(s=>s.codec_type==='audio').map(s=>s.index),requirements:{hdr:false}};
}});
async function tdarr(route,data){const r=await fetchTdarr(TDARR+route,{method:data?'POST':'GET',headers:{'content-type':'application/json'},body:data?JSON.stringify({data}):undefined,signal:AbortSignal.timeout(12000)});if(!r.ok)throw new Error('Tdarr neodpovídá: '+r.status);const t=await r.text();let value;try{value=t?JSON.parse(t):null}catch{value=t}if(route==='/api/v2/get-nodes'&&(!value||typeof value!=='object'||Array.isArray(value)))throw new Error('Tdarr vrátil neplatný seznam nodů.');return value}
function canonical(p,node){p=String(p||'').replaceAll('\\','/');for(const t of node.config?.pathTranslators||[]){const from=t.node.replaceAll('\\','/').replace(/\/$/,'');if(from&&(p===from||p.startsWith(from+'/')))return t.server+p.slice(from.length)}return p}
function workerBusy(nodes,item){
  for(const n of Object.values(nodes))for(const w of Object.values(n.workers||{})){
    if(w.idle||!w.file)continue;
    const p=canonical(w.file,n);
    if(config.sourceRoots.some(root=>p===root+'/'+item.relative||p===root+'/'+item.outputRelative)||p===config.tdarrReviewRoot+'/'+item.reviewRelative)return true;
  }return false;
}
let resumeTask=null;
// Backoff for the retry timer; any resume that clears every pause resets it.
let resumeFailures=0,nextResumeAt=0;
function resume(){
 if(resumeTask)return resumeTask;
 resumeTask=(async()=>{
  const pending=[],requested=(state.pauses||[]).map(p=>p.name);
  for(const p of state.pauses||[]){try{const ns=await tdarr('/api/v2/get-nodes');const n=Object.values(ns).find(n=>n.nodeName===p.name);if(!n){pending.push(p);continue}if(n.nodePaused)await tdarr('/api/v2/update-node',{nodeID:n._id,nodeUpdates:{nodePaused:false}})}catch{pending.push(p)}}
  state.pauses=pending;if(!pending.length)resumeFailures=nextResumeAt=0;await save();
  if(requested.length)logEvent('nodes.resume',{requested,pending:pending.map(p=>p.name),outcome:pending.length?'incomplete':'success'});
 })().finally(()=>{resumeTask=null});
 return resumeTask;
}
async function pauseDispatch(item){
  let nodes=await tdarr('/api/v2/get-nodes');
  if(workerBusy(nodes,item))throw new Error('Tento film právě zpracovává Tdarr. Schválení počká na dokončení úlohy; zkus ho poté znovu.');
  for(const n of Object.values(nodes))if(!n.nodePaused){
    state.pauses.push({name:n.nodeName,pausedAt:new Date().toISOString(),for:{id:item.id,title:item.title}});await save();
    await tdarr('/api/v2/update-node',{nodeID:n._id,nodeUpdates:{nodePaused:true}});
    logEvent('node.paused',{node:n.nodeName,id:item.id,title:item.title});
  }
  await new Promise(r=>setTimeout(r,2000));
  await verifyPaused(item);
}
// The user confirmed that a node Review would restore was paused on purpose in Tdarr (e.g. for
// maintenance). Review forgets it without contacting Tdarr, so no resume undoes that pause.
async function keepNodePaused(name){
  const index=state.pauses.findIndex(p=>p.name===name);if(index<0)return false;
  const [entry]=state.pauses.splice(index,1);if(!state.pauses.length)resumeFailures=nextResumeAt=0;await save();
  logEvent('node.kept-paused',{node:name,pausedAt:entry.pausedAt,id:entry.for?.id,title:entry.for?.title});
  return true;
}
const pendingRestores=()=>state.pauses.map(p=>({name:p.name,pausedAt:p.pausedAt||null,title:p.for?.title||null}));
async function verifyPaused(item){const nodes=await tdarr('/api/v2/get-nodes');if(Object.values(nodes).some(n=>!n.nodePaused)||workerBusy(nodes,item))throw new Error('Během výměny se změnil stav nodů. Originál nebyl vyměněn.');}

const replacements=createReplacement({data:DATA,getConfig:()=>config,getConnection:activeConnection,safeFile,hash,atomicJSON,tdarr,pauseDispatch,verifyPaused,isWorkerBusy:async item=>workerBusy(await tdarr('/api/v2/get-nodes'),item),resume,onProgress:stage=>progress(stage),advisoryCandidate:id=>advisories.candidate(id)});
// Sources the flow refused to encode (#299); an open replacement request for the same original hides its marker.
const advisories=createAdvisories({data:DATA,getConfig:()=>config,safeFile,hash,atomicJSON,openRequestRelatives:()=>replacements.openRelatives()});
// Needs attention projection plus Review-owned deferral metadata; the projection never writes Recovery state.
const installedAssessment=createInstalledAssessment({data:DATA,getConfig:()=>config,getItems:()=>state.items,tdarr,readRows:table=>dbRows(table),probe:file=>probe(FFPROBE,file),atomicJSON,recordDecision:entry=>recordDecision(DATA,entry)});
const tdarrHandoff=createTdarrHandoff({data:DATA,getConfig:()=>config,tdarr,readRows:table=>dbRows(table),isWorkerBusy:async item=>workerBusy(await tdarr('/api/v2/get-nodes'),item),atomicJSON});
// The Tdarr job report of a job (the same bounded reader as the health check), for the retry diagnosis (#232).
async function jobReport(job){const f=await safeFile(path.resolve(path.dirname(DB),'..','JobReports'),job.job.footprintId+'/'+job.job.fileId);if(f.stat.size>12*1024*1024)throw Object.assign(Error(),{code:'REPORT_TOO_LARGE'});return fs.readFile(f.path,'utf8');}
const transcodeRetry=createTranscodeRetry({data:DATA,getConfig:()=>config,tdarr,readRows:table=>dbRows(table),readReport:jobReport,isWorkerBusy:async item=>workerBusy(await tdarr('/api/v2/get-nodes'),item),atomicJSON});
const recoveryDeferrals=createRecoveryDeferrals({data:DATA});
const quarantineDelete=createQuarantineDelete({data:DATA,getConfig:()=>config,getOverview:()=>replacements.overview()});
const recoveryAttention=createRecoveryAttention({data:DATA,getConfig:()=>config,getItems:()=>state.items,tdarr,getConnection:activeConnection,mode:process.env.RECOVERY_MODE||'off',installed:installedAssessment,handoff:tdarrHandoff,retry:transcodeRetry,deferrals:recoveryDeferrals,getOverview:()=>replacements.overview(),isBusy:()=>!!busyFor('replace')});
const diagnosticExport=createDiagnosticExport({data:DATA,getOverview:()=>replacements.overview(),deferrals:recoveryDeferrals,version:()=>APP_VERSION,getConfig:()=>config,getConnection:activeConnection});
const localOff={requestDrain:async()=>({state:'off'}),status:async()=>({state:'off'}),cancel:async()=>({state:'off'}),stopAfterDrain:async()=>({state:'stopped'}),restart:async()=>({state:'off'}),wait:async()=>({state:'off'})};
const restoreControl=!process.connected&&(!process.env.RECOVERY_MODE||process.env.RECOVERY_MODE==='off')?localOff:createRecoveryControlClient();
const recoverySafeRestore=createRecoverySafeRestore({data:DATA,mode:process.env.RECOVERY_MODE||'off',tdarr,control:restoreControl});
await recoverySafeRestore.initialize();recoveryRestoreBusy=recoverySafeRestore.busy;
const artwork=createArtwork({data:DATA,getConnection:activeConnection});
await replacements.recover();
async function replacementAction(item,reason){
 logEvent('action.started',{action:'replace',id:item.id,title:item.title});
 active={id:item.id,title:item.title,action:'replace',stage:'Připravuji žádost Radarru',started:Date.now()};
 await forgetPreviews(item.id);
 let outcome;
 try{const request=await replacements.run(item,reason);outcome={id:item.id,title:item.title,action:'replace',status:'success',requestId:request.id,rejectionReason:reason,time:new Date().toISOString(),savedBytes:0};delete state.items[item.id];delete state.reviewSessions[item.id];}
 catch(e){outcome={id:item.id,title:item.title,action:'replace',status:'error',message:e.message,rejectionReason:reason,time:new Date().toISOString()};}
 finally{
  try{await recordDecision(DATA,{event:'replacement',id:item.id,title:item.title,relative:item.relative,reviewRelative:item.reviewRelative,snapshot:item.snapshot,jobId:item.jobId,reason,requestId:outcome.requestId,outcome:outcome.status,message:outcome.message})}catch(e){auditFailed(outcome,e)}
  state.history.unshift(outcome);state.history=state.history.slice(0,150);await save();active=null;cache=null;logEvent('action.finished',outcomeLog(outcome));void drainQueue().catch(e=>console.error('Replacement queue: '+e.message))}
}
let replacementTask=null;
const replacementTimer=setInterval(()=>{if(!replacementTask&&!busyFor('background'))replacementTask=replacements.observe().then(()=>replacements.cleanup()).catch(e=>console.error('Radarr status: '+e.message)).finally(()=>{replacementTask=null});},60000);replacementTimer.unref();
// Needs attention verifies itself (#280): the same read-only refresh as opening a case, for every case, every 10 minutes.
let attentionTask=null;
const attentionTimer=setInterval(()=>{if(!attentionTask&&!busyFor('background'))attentionTask=replacements.overview().then(overview=>recoveryAttention.refresh(overview)).catch(e=>console.error('Recovery attention refresh: '+e.message)).finally(()=>{attentionTask=null});},600000);attentionTimer.unref();

// Recover/inspect transactions before restarting dispatch; never replay approvals after restart.
const recovery=await recoverTransactions(path.join(DATA,'transactions'));
if(recovery.length)logEvent('transactions.unresolved',{transactions:recovery,message:'Exchange transactions need manual inspection; changes stay blocked.'});
if(!recovery.length)await resume();
if(state.batch?.status==='running'){
  logEvent('batch.interrupted',{batchId:state.batch.id,finished:state.batch.finished,total:state.batch.total,message:'Review restarted during the batch.'});
  state.batch.status='interrupted';
  state.batch.message='Aplikace byla restartována. Zbývající filmy nebyly automaticky schválené; vyber je znovu.';
  await save();
}
const healthCache=new Map();
async function jobHealth(job){
 if(healthCache.has(job._id))return healthCache.get(job._id);
 try{
  const root=path.resolve(path.dirname(DB),'..','JobReports');
  const f=await safeFile(root,job.job.footprintId+'/'+job.job.fileId);
  if(f.stat.size>12*1024*1024)return 'unknown';
  const lines=(await fs.readFile(f.path,'utf8')).split('\n');let status='unknown';
  for(const line of lines){const m=line.match(/^\S+ ([^:]+):Node\[[^\]]+\]:Worker\[[^\]]+\]:(.*)$/);if(!m||m[1]!==job._id)continue;if(/^Strict health check passed: main video and all \d+ audio streams\./.test(m[2]))status='pass';if(/^STRICT HEALTH CHECK FAILED:/.test(m[2]))status='fail'}
  if(healthCache.size>256)healthCache.clear();healthCache.set(job._id,status);return status;
 }catch{return 'unknown'}
}
async function scan(force=false,recheckId=null,owner=null){
  if(reviewSessions.busy){if(cache)return cache;await reviewSessions.idle()}
  if(busyFor('scan',owner))return cache||[];
  if(scanPromise)return scanPromise;
  if(!force&&cache&&Date.now()-cacheAt<15000)return cache;
  scanPromise=(async()=>{
    const jobs=(await dbRows('jobsjsondb')).filter(j=>j.status==='Transcode success').sort((a,b)=>b.end-a.end);
    const list=[];
    for(const rel of await walk(REVIEW)){
      if(tvDiscovery.ownsResult(rel))continue;
      let relative=mapReview(rel,config.reviewPrefixes);if(!relative)continue;const outputRelative=relative;
      const id=hash(rel).slice(0,24);
      const item={id,title:relative.split('/')[0],relative,reviewRelative:rel,status:'ready',reason:'',audio:[],subtitles:[]};
      try {
        const mapping=await resolveReviewSource(MEDIA,REVIEW,outputRelative,rel);relative=mapping.relative;Object.assign(item,{relative,outputRelative});
        const a=await safeFile(MEDIA,relative),b=await safeFile(REVIEW,rel);
        item.originalBytes=a.stat.size;item.reviewBytes=b.stat.size;item.saving=100*(1-b.stat.size/a.stat.size);
        item.snapshot=hash(a.fp+'|'+b.fp);
        const prior=state.items[id],changed=!!prior&&prior.snapshot!==item.snapshot;
        // Until this pass succeeds, a changed item is only offered for verification (also when a later check fails).
        if(changed)item.identityChanged=true;
        const change=changed?identityChange(prior,a.fp,b.fp):{recheck:null,changes:[]};
        item.canRecheck=!!change.recheck;item.recheck=change.recheck;
        const job=matchReviewJob(jobs,{
          receipt:mapping.receipt,libraryId:config.libraryId,sourceRoots:config.sourceRoots,
          relative,sourceBytes:a.stat.size,outputBytes:b.stat.size,
        });
        if(b.stat.mtimeMs>Date.now()-120000)throw new Error('Soubor je čerstvě vytvořený. Čekám na dokončení zápisu.');
        const refreshed=changed&&prior.originalFP===a.fp&&prior.jobId!==job._id;
        const rechecked=!refreshed&&!!change.recheck&&recheckId===id;
        if(changed&&!refreshed&&!rechecked){
         // The list shows the new snapshot only as a blocked item to verify; no review of it is offered.
         item.identityChanged=true;
         throw new Error(unreadableIdentity(prior)?'Zaznamenaná identita souboru je nečitelná. Vyžaduje kontrolu.':change.recheck==='verify'?'Změnil se jen čas změny metadat souboru (ctime). Shodu obsahu nelze prokázat: ověř soubory a posuď film znovu od začátku.':'Soubory se od zařazení do review změnily. Vyžadují kontrolu.');
        }
        let info=(refreshed||rechecked)?null:prior?.info;
        if(info?.evidenceVersion!==1||typeof info.reviewRequirements?.hdr!=='boolean')info=null;
        if(!info){const pa=await probe(FFPROBE,a.path),pb=await probe(FFPROBE,b.path);info={...inspect(pa,pb),reviewRequirements:reviewRequirements(pa,pb)}}
        if(rechecked){
         // Verification: the same Tdarr job binding (matched above), unchanged technical metadata and
         // identities that stayed stable while probing. It never claims equal content.
         if(change.recheck==='verify'&&(prior.jobId!==job._id||JSON.stringify(info)!==JSON.stringify(prior.info))){item.identityChanged=true;throw new Error('Technické údaje nebo úloha Tdarr se od zařazení změnily; nové posouzení nelze založit.')}
         const [a2,b2]=[await safeFile(MEDIA,relative),await safeFile(REVIEW,rel)];
         if(a2.fp!==a.fp||b2.fp!==b.fp){item.identityChanged=true;throw new Error('Soubor se během ověření změnil. Vyžaduje kontrolu.')}
         logEvent('item.reverified',{id,title:item.title,previousSnapshot:prior.snapshot,snapshot:item.snapshot,changes:change.changes});
        }
        Object.assign(item,info);
        item.canApproveDuration=durationException(info)&&b.stat.size<a.stat.size;
        if(info.durationMismatch){item.status='blocked';item.reason='Rozdílná délka — vyžaduje zvláštní kontrolu, automatické schválení je zablokované.'}
        else if(b.stat.size>=a.stat.size){item.status='blocked';item.reason='Výsledek není menší než originál.'}
        else item.reason=`Úspora ${item.saving.toFixed(1)} %; rozdíl délky ${(info.durationB-info.durationA).toFixed(3)} s. ${item.saving>75?'Výrazné zmenšení: porovnej detaily obrazu, zrno a tmavé scény.':'Před schválením posuď obraz a zvuk při přehrávání.'}`;
        item.jobId=job._id;delete item.identityChanged;item.canRecheck=false;item.recheck=null;
        const samples=prior?.snapshot===item.snapshot?(prior.audioSamples||[]):[];
        item.assessment=assessment(item,info,{job:true,health:await jobHealth(job),samples});
        state.items[id]={snapshot:item.snapshot,info,originalFP:a.fp,reviewFP:b.fp,relative,outputRelative,reviewRelative:rel,jobId:job._id,audioSamples:samples,...(rechecked?{reverified:{at:new Date().toISOString(),previousSnapshot:prior.snapshot,changes:change.changes}}:prior?.snapshot===item.snapshot&&prior.reverified?{reverified:prior.reverified}:{})};
      }catch(e){item.status='blocked';item.reason=e.message}
      if(!item.assessment)item.assessment=assessment(item,null);
      list.push(item);
    }
    await save();cache=list;cacheAt=Date.now();return list;
  })().finally(()=>{scanPromise=null;void preparePreviews(cache||[]).catch(error=>console.error('Preview preparation: '+error.message))});return scanPromise;
}
function progress(stage,step=1,phase='metadata'){
  if(active)Object.assign(active,{stage,step,phase,phaseStarted:Date.now(),updatedAt:Date.now(),percent:null,done:null,total:null,unit:null,rate:null,speed:null,fps:null,etaSeconds:null});
}
function measured(p){
  if(!active||p.phase&&p.phase!==active.phase)return;
  Object.assign(active,measure(p.done,p.total,active.phaseStarted,Date.now(),p.speed),{unit:p.unit,updatedAt:Date.now(),speed:p.speed??null,fps:p.fps??null});
}
const perform=createApprovalTransaction({
 getState:()=>state,getConfig:()=>config,recovery,reviewSessions,
 files:{media:()=>MEDIA,review:()=>REVIEW,safeFile,hash,captureReceipt,cleanupReviewed,unlink:file=>fs.unlink(file),probe:file=>probe(FFPROBE,file),inspect,replaceChecked,
  newJournal:()=>path.join(DATA,'transactions',crypto.randomUUID()+'.json'),readJournal:async journal=>JSON.parse(await fs.readFile(journal,'utf8').catch(()=>'{"phase":"unknown"}'))},
 tdarr:{nodes:()=>tdarr('/api/v2/get-nodes'),workerBusy,pauseDispatch,verifyPaused,resume,libraries:()=>dbRows('librarysettingsjsondb'),rescan:body=>tdarr('/api/v2/rescan-file',body)},
 records:{publishApproval:entry=>publishApproval({...entry,atomic:atomicJSON}),recordRejection:entry=>recordRejection(DATA,entry),recordDecision:entry=>recordDecision(DATA,entry)},
 activity:{start:entry=>{active=entry},progress,measured,finish:()=>{active=null;cache=null}},
 log:logEvent,forgetPreviews,invalidateStats:()=>{statsCache=null},save,
 next:()=>void drainQueue().catch(e=>console.error('Replacement queue: '+e.message)),
});
function tvWorkerBusy(nodes,item,tv){
 const paths=new Set([...tv.sourceRoots.map(root=>root.replaceAll('\\','/').replace(/\/$/,'')+'/'+item.relative),tv.tdarrReviewRoot.replaceAll('\\','/').replace(/\/$/,'')+'/'+item.reviewRelative]);
 for(const node of Object.values(nodes||{}))for(const worker of Object.values(node.workers||{}))if(!worker.idle&&worker.file&&paths.has(canonical(worker.file,node).replaceAll('\\','/')))return true;
 return false;
}
async function tvPauseDispatch(item){
 const nodes=await tdarr('/api/v2/get-nodes');if(tvWorkerBusy(nodes,item,activeSettings.libraries.tv))throw new Error('Tdarr is actively processing this TV episode. Try again after it finishes.');
 for(const node of Object.values(nodes))if(!node.nodePaused){await tdarr('/api/v2/update-node',{nodeID:node._id,nodeUpdates:{nodePaused:true}});state.pauses.push({name:node.nodeName,at:Date.now()});await save()}
}
const normalizeTdarrFolder=value=>typeof value==='string'?value.replaceAll('\\','/').replace(/\/+$/,''):'';
function tvLibraryUnavailable(){return Object.assign(new Error('Configured TV Tdarr library is missing or changed.'),{code:'tv_tdarr_library_unavailable'});}
async function validateTvLibraryRow(){
 const tv=activeSettings?.libraries?.tv;if(!tv||typeof tv.libraryId!=='string'||!tv.libraryId||!Array.isArray(tv.sourceRoots))throw tvLibraryUnavailable();
 const rows=await dbRows('librarysettingsjsondb'),matches=rows.filter(row=>row?._id===tv.libraryId);
 if(matches.length!==1)throw tvLibraryUnavailable();
 const folder=normalizeTdarrFolder(matches[0].folder),roots=tv.sourceRoots.map(normalizeTdarrFolder);
 if(!folder||!roots.includes(folder)||rows.filter(row=>normalizeTdarrFolder(row?.folder)===folder).length!==1)throw tvLibraryUnavailable();
 return matches[0];
}
async function tvVerifyPaused(item){const fresh=await refreshTvReviewItem(item.id);if(fresh.snapshot!==item.snapshot||fresh.settingsGeneration!==item.settingsGeneration||fresh.flowProofHash!==item.flowProofHash||fresh.jobEvidenceHash!==item.jobEvidenceHash||fresh.seriesId!==item.seriesId||fresh.episodeFileId!==item.episodeFileId||JSON.stringify(fresh.episodeIds)!==JSON.stringify(item.episodeIds))throw new Error('TV files, binding, flow evidence or applied settings changed before commit.');const nodes=await tdarr('/api/v2/get-nodes');if(tvWorkerBusy(nodes,item,activeSettings.libraries.tv)||Object.values(nodes).some(node=>!node.nodePaused))throw new Error('Tdarr dispatch is no longer safely paused.');const evidence=tvReviewSessions.approval(item.id,item.snapshot,item.reviewRevision),approval=tvWorkflowState.approvals[item.id];if(evidence.revision!==item.reviewRevision||!item.acceptedApproval||!approval||JSON.stringify(approval)!==JSON.stringify(item.acceptedApproval)||approval.reviewRevision!==evidence.revision||approval.snapshot!==item.snapshot||approval.settingsGeneration!==item.settingsGeneration||approval.flowProofHash!==item.flowProofHash||approval.jobEvidenceHash!==item.jobEvidenceHash||approval.seriesId!==item.seriesId||approval.episodeFileId!==item.episodeFileId||JSON.stringify(approval.episodeIds)!==JSON.stringify(item.episodeIds))throw new Error('TV review or approval changed before commit.');await validateTvLibraryRow();}
const tvPerformCore=createApprovalTransaction({
 getState:()=>tvWorkflowState,getConfig:()=>activeSettings?.libraries?.tv||{},recovery,reviewSessions:tvReviewSessions,
 files:{media:()=>activeSettings.libraries.tv.mediaRoot,review:()=>activeSettings.libraries.tv.reviewRoot,safeFile,hash,snapshotMatches:(item,a,b)=>hash(a.fp+'|'+b.fp)===item.fileSnapshot,probe:file=>probe(FFPROBE,file),inspect:(a,b)=>{const result=inspectTvReviewPair(a,b);if(!result.ok)throw new Error(result.reason);return {...result,durationMismatch:false}},unlink:file=>fs.unlink(file),captureReceipt:async(root,relative)=>safeFile(root,relative+'.tdarr-receipt.json').catch(()=>null),cleanupReviewed:async()=>{},
  tvAuditContext:({action,item,journal})=>{if(action!=='approve'||!item.acceptedApproval?.approvedAt||!journal)throw Error('Instalace TV vyžaduje předem zaznamenané samostatné schválení.');return {version:1,transaction:path.basename(journal),context:{version:1,itemId:item.id,snapshot:item.snapshot,flowProofHash:item.flowProofHash,jobEvidenceHash:item.jobEvidenceHash,approvedAt:item.acceptedApproval.approvedAt,seriesId:item.seriesId,seriesTitle:typeof item.seriesTitle==='string'?item.seriesTitle.slice(0,180):'',seriesType:item.seriesType,episodeFileId:item.episodeFileId,episodeIds:[...item.episodeIds],episodes:item.episodes.map(({id,seasonNumber,episodeNumber,absoluteEpisodeNumber,airDate})=>({id,seasonNumber,episodeNumber,absoluteEpisodeNumber,airDate})),jobId:item.jobId,policy:'individual',profile:'tv-strict-review-v1',reviewRevision:item.reviewRevision,settingsGeneration:item.settingsGeneration,sourceBytes:item.originalBytes,resultBytes:item.reviewBytes}}},
  beforeTvMediaMutation:({journal,record})=>tvInstallLedger.append({journal,record}),
  replaceChecked:options=>replaceChecked({...options,retainOriginal:{root:activeSettings.libraries.tv.quarantineRoot,path:path.join(activeSettings.libraries.tv.quarantineRoot,path.basename(options.journal,'.json')+'-'+path.basename(options.original))}}),
  newJournal:()=>path.join(DATA,'transactions','tv-'+crypto.randomUUID()+'.json'),readJournal:async journal=>JSON.parse(await fs.readFile(journal,'utf8').catch(()=>'{"phase":"unknown"}'))},
 tdarr:{nodes:()=>tdarr('/api/v2/get-nodes'),workerBusy:(nodes,item)=>tvWorkerBusy(nodes,item,activeSettings.libraries.tv),pauseDispatch:tvPauseDispatch,verifyPaused:tvVerifyPaused,resume,libraries:()=>dbRows('librarysettingsjsondb'),validateLibrary:validateTvLibraryRow,resolveLibrary:()=>validateTvLibraryRow(),rescan:data=>tdarr('/api/v2/rescan-file',data)},
 records:{publishApproval:async()=>{},recordRejection:async()=>{},recordDecision:async entry=>{logEvent('tv.action.audit',{library:'tv',id:entry.id,action:entry.action,outcome:entry.outcome,jobId:entry.jobId})}},
 activity:{start:entry=>{active={...entry,library:'tv'}},progress,measured,finish:()=>{const postCommitPending=active?.library==='tv'&&active.action==='approve'&&tvWorkflowState.history[0]?.id===active.id&&tvWorkflowState.history[0]?.status==='incomplete_refresh'&&tvWorkflowState.history[0]?.refresh==='pending';if(!postCommitPending)active=null;cache=null}},log:logEvent,forgetPreviews:async()=>{},invalidateStats:()=>{},save:async()=>{
  const latest=tvWorkflowState.history[0];if(active?.library==='tv'&&active.action==='approve'&&latest?.id===active.id&&latest.action==='approve'&&latest.status==='success'&&Date.parse(latest.time)>=active.started){latest.status='incomplete_refresh';latest.refresh='pending';latest.warning=latest.tdarrRefreshFailed?'Installed; Tdarr metadata rescan failed.':latest.warning||'Installed; metadata refresh is pending.';}
  await save();
 },next:()=>{}
});
async function refreshTvSonarrSeries(seriesId){
 if(!Number.isSafeInteger(seriesId)||seriesId<=0)throw Error('sonarr_command_mismatch');
 const connection=activeSettings?.sonarr;if(!connection?.url||!connection.apiKey)throw Error('sonarr_response_unavailable');
 const boundedJson=async(response,status)=>{
  if(response.status!==status||response.redirected)throw Error('sonarr_response_unavailable');
  const mime=response.headers.get('content-type')||'';if(!/^application\/json(?:\s*;|$)/i.test(mime)||!response.body)throw Error('sonarr_response_unavailable');
  const declared=Number(response.headers.get('content-length'));if(Number.isFinite(declared)&&declared>256*1024)throw Error('sonarr_response_too_large');
  const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>256*1024){await response.body.cancel();throw Error('sonarr_response_too_large')}chunks.push(Buffer.from(chunk))}
  try{return JSON.parse(Buffer.concat(chunks,size).toString('utf8'))}catch{throw Error('sonarr_response_unavailable')}
 };
 const base=connection.url.replace(/\/$/,''),response=await fetch(base+'/api/v3/command',{method:'POST',redirect:'error',headers:{'content-type':'application/json','X-Api-Key':connection.apiKey},body:JSON.stringify({name:'RescanSeries',seriesId}),signal:AbortSignal.timeout(7000)});
 const commandRecord=await boundedJson(response,201);if(!Number.isSafeInteger(commandRecord?.id)||commandRecord.id<=0||commandRecord.name!=='RescanSeries'||commandRecord.body?.seriesId!==seriesId)throw Error('sonarr_command_mismatch');
 const deadline=Date.now()+20000;
 while(Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,500));const status=await fetch(base+'/api/v3/command/'+commandRecord.id,{redirect:'error',headers:{'X-Api-Key':connection.apiKey},signal:AbortSignal.timeout(5000)});const value=await boundedJson(status,200);if(value.id!==commandRecord.id||value.name!=='RescanSeries'||value.body?.seriesId!==seriesId)throw Error('sonarr_command_mismatch');if(value.status==='completed'){if(value.result==='successful')return {state:'completed',commandId:commandRecord.id};throw Error('sonarr_command_unsuccessful');}if(['failed','aborted','cancelled','orphaned'].includes(value.status))throw Error('sonarr_command_unsuccessful');}
 return {state:'pending',commandId:commandRecord.id};
}
async function performTvInstall(item){
 const outcome=await tvPerformCore('approve',item);
 if(outcome.status!=='incomplete_refresh'||outcome.refresh!=='pending')return outcome;
 try{await tvInstallLedger.updateOutcome(outcome.transactionRef,{tdarr:outcome.tdarrRefreshFailed?'failed':'completed',sonarr:'pending'})}catch{logEvent('tv.install_ledger_outcome_failed',{transaction:outcome.transactionRef})}
 const tdarrFailed=!!outcome.tdarrRefreshFailed;active={id:item.id,action:'approve',library:'tv',stage:'Refreshing Sonarr series metadata',started:Date.now()};
 try{
  const refresh=await refreshTvSonarrSeries(item.seriesId);outcome.refresh=refresh.state;outcome.refreshCommandId=refresh.commandId;
  if(refresh.state==='pending')outcome.warning='Installed; Sonarr series rescan remains pending.';
  else if(!tdarrFailed){outcome.status='success';outcome.warning=undefined;}
  if(tdarrFailed){outcome.status='incomplete_refresh';outcome.tdarrRefresh='failed';outcome.warning='Installed; Tdarr metadata rescan failed.';}else outcome.tdarrRefresh='completed';
 }catch{outcome.status='incomplete_refresh';outcome.refresh='failed';outcome.warning='Installed; Sonarr series metadata refresh failed.';if(tdarrFailed)outcome.tdarrRefresh='failed';}
 finally{
  state.tvReview.history=tvWorkflowState.history;const saved=tvWorkflowState.history.find(entry=>entry.id===item.id&&entry.action==='approve');if(saved)Object.assign(saved,{status:outcome.status,refresh:outcome.refresh,refreshCommandId:outcome.refreshCommandId,tdarrRefresh:outcome.tdarrRefresh,warning:outcome.warning});
  try{await tvInstallLedger.updateOutcome(outcome.transactionRef,{tdarr:outcome.tdarrRefresh==='failed'?'failed':outcome.tdarrRefresh==='completed'?'completed':'unknown',sonarr:outcome.refresh==='completed'?'completed':outcome.refresh==='pending'?'pending':outcome.refresh==='failed'?'failed':'unknown'})}catch{logEvent('tv.install_ledger_outcome_failed',{transaction:outcome.transactionRef})}
  try{await save()}catch{logEvent('tv.refresh.persist_failed',{id:item.id});}
  active=null;
 }
 return outcome;
}
async function performBatch(items){
  batchRunning=true;
  state.batch={id:crypto.randomUUID(),status:'running',total:items.length,finished:0,failed:0,started:new Date().toISOString(),results:[],remaining:items.map(x=>({id:x.id,title:x.title}))};
  logEvent('batch.started',{batchId:state.batch.id,total:items.length,ids:items.map(x=>x.id)});
  try {
    await save();
    for(const item of items){
      if(recovery.length||state.pauses.length){state.batch.status='interrupted';state.batch.message='Dávka je zastavená kvůli nedokončené výměně nebo obnovení nodů.';break}
      const result=await perform('approve',item);
      state.batch.results.push(result);state.batch.finished++;if(result.status==='error')state.batch.failed++;
      state.batch.remaining.shift();await save();
    }
    if(state.batch.status==='running')state.batch.status='complete';
  }catch(e){state.batch.status='interrupted';state.batch.message=e.message;console.error(e)}
  finally{state.batch.ended=new Date().toISOString();await save();batchRunning=false;cache=null;void drainQueue().catch(e=>console.error('Replacement queue: '+e.message));logEvent('batch.finished',{batchId:state.batch.id,outcome:state.batch.status,finished:state.batch.finished,failed:state.batch.failed,total:state.batch.total,message:state.batch.message})}
}
const authAttempts=new Map();
// Expired sessions and finished rate-limit windows are dropped hourly and on each login, so neither grows without bound.
const authTimer=setInterval(()=>{pruneAuthAttempts(authAttempts);if(pruneSessions(sessions)){state.sessions=Object.fromEntries(sessions);void save().catch(e=>console.error('Session cleanup: '+e.message))}},3600000);authTimer.unref();
// The one explicit server-state object handed to the route modules in routes/.
// Getters/setters keep the module variables above authoritative, so the scan,
// transaction and preview code shares exactly the state the routes change.
const ctx={
 ROOT,DATA,APP_VERSION,KEY,advisories,configfile,previewSettingsFile,sessions,authAttempts,recovery,previews,replacements,recoveryAttention,quarantineDelete,diagnosticExport,recoverySafeRestore,installedAssessment,tdarrHandoff,transcodeRetry,artwork,reviewSessions,tvReviewSessions,tvWorkflowState,tvInstallLedger,refreshTvReviewItem,tvStrictBlockReason,performTvInstall,previewPairs,previewPlans,previewAttempts,previewIdentity,previewVersion,previewVersionFor,previewPreparation,planPreviewItem,prepareTvPreviewPlan,sharedSettings,sonarrSourceInspection,sonarrReconciliation,sonarrResultInspection,tvDiscovery,tvSeasonSampleService,pinTvDiscovery,
 get config(){return config},set config(value){config=value},
 get tvSettings(){return activeSettings?.libraries?.tv??null},safeFile,validateTvLibrary:validateTvLibraryRow,
 get previewSettings(){return previewSettings},set previewSettings(value){previewSettings=value},
 get state(){return state},
 get REVIEW(){return REVIEW},
 get active(){return active},set active(value){active=value},
 get batchRunning(){return batchRunning},
 get cache(){return cache},set cache(value){cache=value},
 get cacheAt(){return cacheAt},set cacheAt(value){cacheAt=value},
 get settingsBusy(){return settingsBusy},set settingsBusy(value){settingsBusy=value},
 get previewBusy(){return previewBusy},set previewBusy(value){previewBusy=value},
 get statsCache(){return statsCache},set statsCache(value){statsCache=value},
 get statsTask(){return statsTask},set statsTask(value){statsTask=value},
 get mutationOwner(){return mutationOwner},set mutationOwner(value){mutationOwner=value},
 setRecoveryRestoreBusy:value=>{recoveryRestoreBusy=value;},
 applyConfig,save,busyFor,itemInOperation,enqueueReplacement,keepNodePaused,pendingRestores,scan,perform,performBatch,replacementAction,resume,readRows,dbRows,verifyReviewItem,reviewMutationBlocked,
 previewIdentity,previewPair,previewVersion,previewPreparation,planPreviewItem,preparePreviews,forgetPreviews,focusPreviews,
};
// How much saved review work a candidate configuration would invalidate, against the configuration
// this server runs with, and how many films' saved reviews and Approve decisions that clears.
function assessInvalidation(candidate){
 const {level,fields}=invalidationLevel(config,candidate.review);
 return {level,fields,reviews:level==='all'?Object.keys(state.reviewSessions||{}).length:0,approvals:level==='all'?Object.keys(state.approvals||{}).length:0};
}
// A committed generation clears only what its invalidation level requires (settings-invalidation.mjs).
// Without a level (an adopted ambiguous commit) everything is cleared, as before levels existed.
let pendingInvalidation='all';
const activateSettings=(value,invalidation={level:'all'})=>{
 tvPlanPins.clear();
 const tvModeBefore=tvDiscovery.mode(),tvGenerationBefore=activeSettings?.generation;
 activeSettings={...value,generation:invalidation.generation??value.generation};config=value.review;applyConfig();pendingInvalidation=invalidation.level;
 // Turning TV discovery on or off changes which result files the movie list owns.
 if(tvDiscovery.mode()!==tvModeBefore){cache=null;cacheAt=0;}
 if(tvGenerationBefore!==value.generation){tvWorkflowState.items={};tvWorkflowState.reviewSessions={};tvWorkflowState.approvals={};state.tvReview.reviewSessions=tvWorkflowState.reviewSessions;state.tvReview.approvals=tvWorkflowState.approvals;}
 if(invalidation.level==='all'){statsCache=null;state.items={};state.reviewSessions={};state.approvals={};cache=null;cacheAt=0;}
 if(invalidation.level!=='none'){previewPairs.clear();previewPlans.clear();previewAttempts.clear();}
 logEvent('settings.activated',{generation:invalidation.generation,invalidation:invalidation.level,fields:invalidation.fields,reviews:invalidation.cleared?.reviews,approvals:invalidation.cleared?.approvals});
};
activateSettings.flush=async()=>{if(pendingInvalidation!=='none')await previews.invalidate({all:true});await save();};
ctx.settingsApply=await createSettingsApply({assess:assessInvalidation,data:DATA,store:sharedSettings,mode:process.env.RECOVERY_MODE||'off',control:restoreControl,safe:()=>!busyFor('settings')&&!replacementTask&&!previewPlanning,barrier:value=>{settingsBusy=value;},activate:activateSettings,readRows});
const routes=[sharedSettingsRoutes,sonarrRoutes,tvRoutes,libraryRoutes,itemRoutes,previewRoutes,settingsRoutes,nodeRoutes,staticRoutes];
const server=http.createServer(async(req,res)=>{
  let releasePreviewBackground=false;const request={mutation:null};
  try {
    if(req.headers.host!==HOST)return respond(res,403,apiError('host_forbidden'));
    const url=new URL(req.url,'http://'+HOST);
    if(req.method==='POST'&&req.headers.origin!==config.publicOrigin)return respond(res,403,apiError('origin_forbidden'));
    if(req.method==='POST'&&req.headers['content-type']!=='application/json')return respond(res,415,apiError('json_required'));
    if(url.pathname==='/health'&&req.method==='GET'){
      if(!isLoopback(req.socket.remoteAddress))return respond(res,404,apiError('not_found'));
      return respond(res,200,healthSummary({pendingTransactions:recovery.length,restorePending:state.pauses.length,recoveryStatus:await recoveryStatusHealth(recoveryStatusFile(config.mediaRoot)),recoveryRuntime:await readRecoveryRuntime(path.join(DATA,'recovery','runtime-state.json'))}));
    }
    if(await login(ctx,req,res,url))return;
    if(url.pathname.startsWith('/api/')&&!authenticated(ctx,req))return respond(res,401,apiError('login_required'));
  const kind=mutationKind(req.method,url.pathname);
    if(kind){
      const blocked=busyFor(kind);
      // A replacement confirmed while another one runs is queued instead of refused (#155).
      if(kind==='approve'&&['active','batchRunning'].includes(blocked)&&!busyFor('approveQueued'))request.queueOnly=true;
      else if(blocked)return respond(res,409,apiError(['recovery','pauses'].includes(blocked)?'finish_action_or_recovery':'busy'));
      // Claim before any await, including draining previews or reading a body.
      // Review writes retain their existing revision-aware serialization queue.
      if((kind!=='reviewSession'||url.pathname.startsWith('/api/tv/'))&&!request.queueOnly)mutationOwner=request.mutation={kind};
      previewMutationHolds++;releasePreviewBackground=true;await previews.pauseBackground({wait:true});
    }
    for(const route of routes)if(await route(ctx,req,res,url,request))return;
    respond(res,404,apiError('not_found'));
  }catch(e){const status=e instanceof ReviewSessionError?e.status:e instanceof PreviewCacheError?(['STALE','CANCELLED'].includes(e.code)?409:e.code==='INVALID_REQUEST'?400:500):500;logEvent('request.error',{method:req.method,route:String(req.url||'').split('?')[0],status,code:e instanceof ReviewSessionError?e.code:undefined,message:e.message});if(!res.headersSent)respond(res,status,e instanceof ReviewSessionError&&e.code?apiError(e.code,e.params):{error:e.message});else res.destroy()}
  finally{if(request.mutation&&mutationOwner===request.mutation)mutationOwner=null;if(releasePreviewBackground){previewMutationHolds--;if(!previewMutationHolds)previews.resumeBackground()}}
});
server.listen(PORT,'0.0.0.0',()=>console.log('Tdarr Review listening on '+PORT));
const previewTimer=setInterval(()=>{if(!busyFor('background'))void scan().then(preparePreviews).catch(error=>console.error('Preview preparation: '+error.message))},60000);previewTimer.unref();
// A failed node restore is retried here with backoff, never as a side effect of a GET request.
const resumeRetryTimer=setInterval(()=>{
 if(stopping||!state.pauses.length||busyFor('resume')||Date.now()<nextResumeAt)return;
 void resume().catch(e=>console.error('Node restore: '+e.message)).then(()=>{if(state.pauses.length)nextResumeAt=Date.now()+resumeRetryDelay(resumeFailures++)});
},RESUME_RETRY_TICK_MS);resumeRetryTimer.unref();
const previewStart=setTimeout(()=>{void scan().then(preparePreviews).catch(error=>console.error('Preview preparation: '+error.message))},1000);previewStart.unref();
let stopping=false;
const SHUTDOWN_GRACE_MS=5000;
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{
 if(stopping)return;stopping=true;clearInterval(previewTimer);clearTimeout(previewStart);clearInterval(replacementTimer);clearInterval(attentionTimer);clearInterval(resumeRetryTimer);
 const drained=new Promise(resolve=>server.close(resolve));server.closeIdleConnections();
 // An open browser tab or a streaming preview must not hold the stop until the container is killed; running
 // work is still awaited below, only its sockets close.
 setTimeout(()=>server.closeAllConnections(),SHUTDOWN_GRACE_MS).unref();
 void Promise.all([previews.close(),sonarrSourceInspection.close(),sonarrReconciliation.close(),sonarrResultInspection.close(),drained]).then(async()=>{while(active||batchRunning||reviewSessions.busy||settingsBusy||resumeTask)await new Promise(resolve=>setTimeout(resolve,50));await saveChain;process.exit(0)}).catch(error=>{console.error('Review shutdown: '+error.message);process.exit(1)});
});
