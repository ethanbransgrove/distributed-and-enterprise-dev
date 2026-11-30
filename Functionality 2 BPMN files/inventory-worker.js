'use strict';
// Functionality 2: educational Camunda 8 SaaS worker, Node 22+, no packages.
// Local JSON is a prototype data store. Only ONE worker process may write it.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const file = path.resolve(process.env.INVENTORY_STORE || path.join(__dirname, 'inventory-data.json'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = () => new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/London', year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const clean = v => typeof v === 'string' ? v.trim() : '';
const dateOK = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
const stockOK = n => Number.isSafeInteger(n) && n >= 0;
const avail = (stock,start,end,day=today()) => stock > 0 && start <= day && day <= end ? 'AVAILABLE' : 'UNAVAILABLE';
const blank = () => ({products:{}, requests:{}, audit:[], notifications:{}});
function read() { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : blank(); }
function write(s) { const tmp = `${file}.${randomUUID()}.tmp`; fs.writeFileSync(tmp, JSON.stringify(s,null,2), {mode:0o600}); fs.renameSync(tmp,file); }
function tx(fn) { const s=read(); const out=fn(s); write(s); return out; } // synchronous read/check/write, single process only
const key = id => `id:${id}`; // avoids special object-property names
function log(s,v,event,detail='') { s.audit.push({at:new Date().toISOString(), requestId:v.requestId||null, productId:v.productId||null,event,detail}); }
class BusinessError extends Error { constructor(code,message){super(message);this.code=code;} }
const demo = (v,flag) => process.env.INVENTORY_TEST_MODE==='1' && v[flag]===true;
function prepare(v,j,type){
  const producer=type==='producer';
  const productId=clean(producer ? v.textfield_oq64wa : v.productId);
  return {requestType:type,producerUpdate:producer,productId,
    requestId:producer ? `producer:${j.jobKey}` : clean(v.requestId)||`missing:${j.jobKey}`,
    missingRequestId:!producer&&!clean(v.requestId),
    requestedStock:producer ? v.number_qyo7kp??null : null,
    requestedStart:producer ? v.datetime_hjmfum??null : null,
    requestedEnd:producer ? v.datetime_06m6mr??null : null,
    orderQuantity:type==='order' ? v.quantity??v.orderQuantity??null : null,
    rejectionReason:'',saved:false,alreadyProcessed:false};
}
function fingerprint(v){return JSON.stringify([v.requestType,v.productId,v.requestedStock,v.requestedStart,v.requestedEnd,v.orderQuantity]);}
function getProduct(s,v){return s.products[key(v.productId)]||null;}
function result(v,reason){return {requestStatus:'REJECTED',rejectionReason:reason||v.rejectionReason||'Invalid request'};}
function audit(v,event,detail=''){tx(s=>log(s,v,event,detail));}
function notification(v){return {notificationId:`notice:${v.requestId}`,requestId:v.requestId,productId:v.productId,requestType:v.requestType,availabilityStatus:v.availabilityStatus,stock:v.newStock, simulateNotificationFailure:v.simulateNotificationFailure===true,simulatePermanentNotificationFailure:v.simulatePermanentNotificationFailure===true};}
function delivery(v,initial=false){
  return tx(s=>{
    const id=clean(v.notificationId); if(!id) throw Error('Missing notificationId');
    const n=s.notifications[key(id)]; if(!n) throw Error('Notification not in local outbox');
    const next=initial?1:Number(v.attemptsMade||0)+1;
    // Re-activation of the same attempt must not repeat the side effect.
    if(n.attemptsMade>=next || n.delivered) return {attemptsMade:n.attemptsMade,maxAttempts:3,delivered:n.delivered};
    const delivered=!demo(n,'simulatePermanentNotificationFailure');
    n.attemptsMade=next;n.delivered=delivered;n.status=delivered?'DELIVERED':'PENDING';
    log(s,n,delivered?'SIMULATED_NOTIFICATION_DELIVERED':'SIMULATED_NOTIFICATION_FAILED');
    return {attemptsMade:next,maxAttempts:3,delivered};
  });
}
const handlers = {
  'prepare-producer-request':(v,j)=>prepare(v,j,'producer'),
  'prepare-order-request':(v,j)=>prepare(v,j,'order'),
  'prepare-seasonal-recheck':(v,j)=>prepare(v,j,'seasonal'),
  'load-product-and-previous-result':v=>{
    if(demo(v,'simulateReadFailure')) throw new BusinessError('READ_FAILED','Simulated read failure');
    let s; try{s=read();}catch(e){throw new BusinessError('READ_FAILED','Cannot read inventory store');}
    const prior=s.requests[key(v.requestId)]; const p=getProduct(s,v);
    return {alreadyProcessed:!!prior&&prior.fingerprint===fingerprint(v),requestIdConflict:!!prior&&prior.fingerprint!==fingerprint(v),loadedProduct:p,expectedVersion:p?.version??null,previousResult:prior?.result??null};
  },
  'return-previous-result':v=>({...(v.previousResult||{}),alreadyProcessed:true}),
  'record-read-failure':v=>{try{audit(v,'READ_FAILED');}catch(e){console.error('Could not persist read failure:',e.message);}return {requestStatus:'RETRY_REQUIRED',rejectionReason:'Inventory read failed'};},
  'check-product-publication':v=>({published:v.loadedProduct?.published===true,rejectionReason:v.loadedProduct?.published===true?'':'Product not found or not published'}),
  'stock-and-dates-validation':v=>{
    const p=v.loadedProduct; let n=v.requestedStock,a=v.requestedStart,b=v.requestedEnd;let reason='';
    if(v.requestIdConflict) reason='Request ID already used for different data';
    else if(v.missingRequestId) reason='Automated request requires a request ID';
    else if(!p||!p.published) reason='Product not published';
    else if(v.requestType==='order') {n=p.stock-v.orderQuantity;a=p.seasonStart;b=p.seasonEnd;if(!stockOK(v.orderQuantity)||v.orderQuantity===0)reason='Order quantity must be a positive integer';else if(avail(p.stock,a,b)!=='AVAILABLE')reason='Product unavailable';else if(n<0)reason='Insufficient stock';}
    else if(v.requestType==='seasonal'){n=p.stock;a=p.seasonStart;b=p.seasonEnd;}
    if(!reason&&(!stockOK(n)||!dateOK(a)||!dateOK(b)||a>b)) reason='Stock must be a non-negative integer and season dates must be valid and ordered';
    return {validUpdate:!reason,rejectionReason:reason,newStock:stockOK(n)?n:null,newSeasonStart:a??null,newSeasonEnd:b??null};
  },
  'reject-update-and-return-reason':v=>{audit(v,'REJECTED',v.rejectionReason);return result(v);},
  'send-validation-feedback-to-producer':v=>({validationFeedback:v.rejectionReason,requestStatus:'CORRECTION_REQUIRED'}),
  'reject-automated-request-and-return-reason':v=>result(v),
  'check-stock-and-season':v=>({availabilityStatus:avail(v.newStock,v.newSeasonStart,v.newSeasonEnd)}),
  'save-stock-status-and-audit-entry':v=>{
    try{return tx(s=>{
      const prior=s.requests[key(v.requestId)];
      if(prior){if(prior.fingerprint!==fingerprint(v))throw new BusinessError('UPDATE_CONFLICT','Request ID reused');return prior.result;}
      const p=getProduct(s,v);
      if(demo(v,'simulateConflict')||!p||!p.published||p.version!==v.expectedVersion)throw new BusinessError('UPDATE_CONFLICT','Product changed; refresh and retry');
      if(v.validUpdate!==true||!stockOK(v.newStock)||!dateOK(v.newSeasonStart)||!dateOK(v.newSeasonEnd)||v.newSeasonStart>v.newSeasonEnd)throw new BusinessError('UPDATE_CONFLICT','Invalid save data');
      const status=avail(v.newStock,v.newSeasonStart,v.newSeasonEnd);
      if(v.requestType==='order'&&avail(p.stock,p.seasonStart,p.seasonEnd)!=='AVAILABLE')throw new BusinessError('UPDATE_CONFLICT','Product no longer available');
      Object.assign(p,{stock:v.newStock,seasonStart:v.newSeasonStart,seasonEnd:v.newSeasonEnd,availabilityStatus:status,version:p.version+1});
      const out={saved:true,requestStatus:'ACCEPTED',newStock:p.stock,availabilityStatus:status,savedVersion:p.version};
      s.requests[key(v.requestId)]={fingerprint:fingerprint(v),result:out};log(s,v,'SAVED',`version ${p.version}`);return out;
    });}catch(e){if(e instanceof BusinessError)throw e;throw new BusinessError('SAVE_FAILED','Inventory save failed');}
  },
  'report-update-conflict':v=>{try{audit(v,'UPDATE_NOT_CONFIRMED');}catch(e){console.error(e.message);}return {requestStatus:'NOT_CONFIRMED',rejectionReason:'Conflict or inventory save failure; refresh and retry'};},
  'update-catalogue-availability':v=>tx(s=>{const p=getProduct(s,v);if(!p)throw Error('Product missing');p.catalogueAvailability=p.availabilityStatus;return {catalogueUpdated:true,catalogueAvailability:p.catalogueAvailability};}),
  'send-order-result':v=>{
    if(demo(v,'simulateNotificationFailure')||demo(v,'simulatePermanentNotificationFailure'))throw new BusinessError('NOTIFICATION_FAILED','Simulated notification failure');
    const n=notification(v);tx(s=>{if(!s.notifications[key(n.notificationId)]){s.notifications[key(n.notificationId)]={...n,attemptsMade:1,delivered:true,status:'DELIVERED'};log(s,v,'SIMULATED_NOTIFICATION_DELIVERED');}});return {notificationDelivered:true,notificationId:n.notificationId};
  },
  'queue-notification-for-retry':async(v,j,publish)=>{
    const n=notification(v);tx(s=>{if(!s.notifications[key(n.notificationId)]){s.notifications[key(n.notificationId)]={...n,attemptsMade:0,delivered:false,status:'PENDING'};log(s,v,'NOTIFICATION_QUEUED');}});
    await publish('NotificationQueued',n.notificationId,n.notificationId,n);return {notificationQueued:true,notificationId:n.notificationId};
  },
  'find-products-due-for-season-recheck':()=>{const day=today();return {dueProducts:Object.values(read().products).filter(p=>p.published&&p.availabilityStatus!==avail(p.stock,p.seasonStart,p.seasonEnd,day)).map(p=>({productId:p.productId,requestId:`season:${p.productId}:${day}:${p.version}`}))};},
  'publish-seasonal-recheck-messages':async(v,j,publish)=>{for(const p of v.dueProducts||[])await publish('InventorySeasonCheckRequested',p.productId,p.requestId,p);return {seasonalMessagesPublished:(v.dueProducts||[]).length};},
  'attempt-notification-delivery':v=>delivery(v,true),
  'retry-notification-delivery':v=>delivery(v),
  'record-notification-failure':v=>tx(s=>{const n=s.notifications[key(v.notificationId)];if(!n)throw Error('Missing notification');if(!n.delivered){n.status='MANUAL_FOLLOW_UP';log(s,n,'MANUAL_FOLLOW_UP');}return {manualFollowUp:!n.delivered};})
};
let token,expires=0,inflight;
async function auth(){if(token&&Date.now()<expires-30000)return token;if(inflight)return inflight;
  inflight=(async()=>{const body=new URLSearchParams({grant_type:'client_credentials',client_id:process.env.CAMUNDA_CLIENT_ID,client_secret:process.env.CAMUNDA_CLIENT_SECRET,audience:process.env.CAMUNDA_TOKEN_AUDIENCE||'zeebe.camunda.io'});const r=await fetch(process.env.CAMUNDA_OAUTH_URL||'https://login.cloud.camunda.io/oauth/token',{method:'POST',body,signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error(`OAuth HTTP ${r.status}`);const d=await r.json();token=d.access_token;expires=Date.now()+1000*(d.expires_in||300);return token;})();try{return await inflight;}finally{inflight=null;}}
function base(){return process.env.CAMUNDA_REST_ADDRESS.replace(/\/+$/,'').replace(/\/v2$/,'')+'/v2';}
async function post(p,b,retry=true){const r=await fetch(base()+p,{method:'POST',headers:{authorization:`Bearer ${await auth()}`,'content-type':'application/json'},body:JSON.stringify(b),signal:AbortSignal.timeout(20000)});if(r.status===401&&retry){token=null;return post(p,b,false);}const t=await r.text();if(!r.ok){const e=Error(`${p}: HTTP ${r.status} ${t.slice(0,500)}`);e.status=r.status;throw e;}return t?JSON.parse(t):{};}
async function publish(name,correlationKey,messageId,variables){try{await post('/messages/publication',{name,correlationKey,messageId,timeToLive:300000,variables});}catch(e){if(e.status!==409)throw e;console.log('Message already buffered:',messageId);}}
async function poll(type){while(true){try{const data=await post('/jobs/activation',{type,worker:'inventory-saas-worker',timeout:60000,maxJobsToActivate:1,requestTimeout:1000});for(const j of data.jobs||[]){const p=`/jobs/${encodeURIComponent(j.jobKey)}`;let variables;try{variables=await handlers[type](j.variables||{},j,publish);}catch(e){console.error(type,e.message);try{if(e instanceof BusinessError)await post(p+'/error',{errorCode:e.code,errorMessage:e.message});else await post(p+'/failure',{retries:Math.max(0,(j.retries??1)-1),errorMessage:e.message,retryBackOff:2000});}catch(report){console.error('Cannot report job failure:',report.message);}continue;}
    try{await post(p+'/completion',{variables});console.log(`Completed ${type} (${j.jobKey})`);}catch(e){console.error('Completion not confirmed; job may be retried:',type,e.message);}}
    if(!data.jobs?.length)await sleep(250);
  }catch(e){console.error('Polling',type,e.message);await sleep(3000);}}}
function seed(id,stock,start,end){if(!clean(id)||!stockOK(stock)||!dateOK(start)||!dateOK(end)||start>end)throw Error('Invalid seed arguments');return tx(s=>{if(s.products[key(id)])throw Error('Product already exists; no overwrite');const status=avail(stock,start,end);s.products[key(id)]={productId:id,published:true,stock,seasonStart:start,seasonEnd:end,availabilityStatus:status,catalogueAvailability:status,version:1};return s.products[key(id)];});}
async function main(){const [cmd,...args]=process.argv.slice(2);if(cmd==='seed'){console.log(seed(args[0],args[1]===undefined?NaN:Number(args[1]),args[2],args[3]));return;}if(cmd==='inspect'){console.log(JSON.stringify(read(),null,2));return;}if(cmd==='types'){console.log(Object.keys(handlers).join('\n'));return;}
  if(cmd==='order'||cmd==='seasonal'){const [productId,requestId,quantity]=args;if(!clean(productId)||!clean(requestId))throw Error('Provide product ID and unique request ID');const v={productId,requestId};if(cmd==='order'){v.quantity=Number(quantity);if(!stockOK(v.quantity)||v.quantity===0)throw Error('Positive integer quantity required');}await publish(cmd==='order'?'InventoryStockDecreaseRequested':'InventorySeasonCheckRequested',productId,requestId,v);console.log('Message published or already buffered:',requestId);return;}for(const k of ['CAMUNDA_CLIENT_ID','CAMUNDA_CLIENT_SECRET','CAMUNDA_REST_ADDRESS'])if(!process.env[k])throw Error(`Set ${k}`);await auth();console.log(`OAuth connected; polling ${Object.keys(handlers).length} job types at ${base()}`);await Promise.all(Object.keys(handlers).map(poll));}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={handlers,seed,read,avail,dateOK,BusinessError};
