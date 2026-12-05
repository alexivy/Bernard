import test from 'node:test';
import assert from 'node:assert/strict';
import {navigationBlockReason,runNavigation} from './navigation-guard.mjs';

test('one navigation predicate blocks dirty document receipt and unsettled send',()=>{
 assert.equal(navigationBlockReason({dirty:false,documentReceipt:null,unsettledSend:null}),null);
 assert.equal(navigationBlockReason({dirty:true,documentReceipt:null,unsettledSend:null}),'dirty');
 assert.equal(navigationBlockReason({dirty:false,documentReceipt:{requestId:'doc',status:'missing'},unsettledSend:null}),'document:doc');
 assert.equal(navigationBlockReason({dirty:false,documentReceipt:null,unsettledSend:{requestId:'msg',receiptStatus:'unknown'}}),'message:msg');
 let committed=0;assert.equal(runNavigation({dirty:false,documentReceipt:null,unsettledSend:null},()=>{committed++;}),true);assert.equal(committed,1);assert.equal(runNavigation({dirty:false,documentReceipt:null,unsettledSend:{requestId:'msg',receiptStatus:'unknown'}},()=>{committed++;}),false);assert.equal(committed,1);
});
