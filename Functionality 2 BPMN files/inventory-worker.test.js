'use strict';
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const assert=require('node:assert/strict');const {test,after}=require('node:test');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'inventory-test-'));process.env.INVENTORY_STORE=path.join(dir,'store.json');process.env.INVENTORY_TEST_MODE='1';
const {handlers:h,seed,read,avail,dateOK,BusinessError}=require('./inventory-worker');
after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const j={jobKey:'1'};const dates={datetime_hjmfum:'2020-01-01',datetime_06m6mr:'2099-12-31'};
function producer(id='P001',stock=50,job=j,extra={}){return {...extra,...h['prepare-producer-request']({textfield_oq64wa:id,number_qyo7kp:stock,...dates},job)};}
function step(v,t){return {...v,...h[t](v)};}
function loaded(v){return step(step(v,'load-product-and-previous-result'),'check-product-publication');}
function validated(v){return step(loaded(v),'stock-and-dates-validation');}
function save(v){return step(step(v,'check-stock-and-season'),'save-stock-status-and-audit-entry');}
test('22 handlers',()=>assert.equal(Object.keys(h).length,22));
test('date validity',()=>{assert.equal(dateOK('2026-02-30'),false);assert.equal(dateOK('2024-02-29'),true);});
test('season inclusive and zero stock',()=>{assert.equal(avail(2,'2026-11-01','2026-11-30','2026-11-30'),'AVAILABLE');assert.equal(avail(0,'2026-11-01','2026-11-30','2026-11-30'),'UNAVAILABLE');});
test('seed and publication',()=>{seed('P001',20,'2020-01-01','2099-12-31');assert.equal(loaded(producer()).published,true);assert.equal(loaded(producer('missing')).published,false);});
test('producer update persists',()=>{const v=save(validated(producer()));assert.equal(v.saved,true);assert.equal(read().products['id:P001'].stock,50);});
test('duplicate request returns prior result',()=>{const v=loaded(producer());assert.equal(v.alreadyProcessed,true);assert.equal(h['return-previous-result'](v).newStock,50);});
test('same ID different payload rejected',()=>assert.equal(validated(producer('P001',40)).validUpdate,false));
test('invalid stock rejected',()=>assert.equal(validated(producer('P001',-1,{jobKey:'2'})).validUpdate,false));
test('order decrease',()=>{const v=h['prepare-order-request']({productId:'P001',requestId:'order1',quantity:3},j);assert.equal(save(validated(v)).newStock,47);});
test('insufficient stock rejected',()=>{const v=h['prepare-order-request']({productId:'P001',requestId:'order2',quantity:100},j);assert.equal(validated(v).validUpdate,false);});
test('conflicting stale update throws BPMN error',()=>{const a=validated(producer('P001',12,{jobKey:'3'}));save(validated(producer('P001',10,{jobKey:'4'})));assert.throws(()=>save(a),BusinessError);});
test('read failure throws BPMN error',()=>assert.throws(()=>loaded(producer('P001',5,{jobKey:'5'},{simulateReadFailure:true})),BusinessError));
test('catalogue reflects current stock status',()=>assert.equal(h['update-catalogue-availability']({productId:'P001'}).catalogueAvailability,'AVAILABLE'));
test('seasonal scan selects changed availability',()=>{seed('P002',1,'2020-01-01','2020-01-02');const s=read();s.products['id:P002'].availabilityStatus='AVAILABLE';fs.writeFileSync(process.env.INVENTORY_STORE,JSON.stringify(s));assert.ok(h['find-products-due-for-season-recheck']().dueProducts.some(p=>p.productId==='P002'));});
test('notification queue and recovery',async()=>{const v={requestId:'n1',productId:'P001',simulateNotificationFailure:true};assert.throws(()=>h['send-order-result'](v),BusinessError);let msg;await h['queue-notification-for-retry'](v,j,async(...args)=>{msg=args[3]});assert.equal(h['attempt-notification-delivery'](msg).delivered,true);});
test('notification retries and manual follow-up',async()=>{let msg;await h['queue-notification-for-retry']({requestId:'n2',productId:'P001',simulatePermanentNotificationFailure:true},j,async(...args)=>{msg=args[3]});let v={...msg,...h['attempt-notification-delivery'](msg)};v={...v,...h['retry-notification-delivery'](v)};v={...v,...h['retry-notification-delivery'](v)};assert.equal(v.attemptsMade,3);assert.equal(v.delivered,false);assert.equal(h['record-notification-failure'](v).manualFollowUp,true);});
