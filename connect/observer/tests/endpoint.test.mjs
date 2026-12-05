import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyObserverSource,createObserverEndpoint} from '../lib/endpoint.mjs';

const generation='0123456789abcdef01234567';
const address=(host='127.0.0.1',port=9830)=>({address:host,port,family:host.includes(':')?'IPv6':'IPv4'});

test('endpoint is one deeply immutable authority for the listener, browser API and cookie',()=>{
  const endpoint=createObserverEndpoint({address:address(),generation});
  assert.deepEqual(endpoint.listen,{host:'127.0.0.1',port:9830,authority:'127.0.0.1:9830'});
  assert.equal(endpoint.advertisedOrigin,'http://127.0.0.1:9830');
  assert.equal(endpoint.apiBase,`/api/observer/${generation}/`);assert.equal(endpoint.cookiePath,endpoint.apiBase);
  assert.equal(endpoint.url,'http://127.0.0.1:9830/');
  for(const value of [endpoint,endpoint.listen,endpoint.allowedRequestHosts,endpoint.bootstrap])assert(Object.isFrozen(value));
  assert.throws(()=>{endpoint.listen.port=1;},TypeError);
});

test('an explicit loopback port mapping stays exact and never trusts forwarding headers',()=>{
  const endpoint=createObserverEndpoint({address:address('127.0.0.1',9830),advertisedOrigin:'http://localhost:19830',generation});
  assert.equal(endpoint.advertisedOrigin,'http://localhost:19830');
  assert.deepEqual(endpoint.allowedRequestHosts,['127.0.0.1:9830','localhost:19830']);
  const rewritten=classifyObserverSource({host:'127.0.0.1:9830',origin:'http://localhost:19830','forwarded':'host=evil.invalid','x-forwarded-host':'evil.invalid'},endpoint);
  assert.deepEqual(rewritten,{host:{category:'listener',mismatch:6,allowed:true},origin:{category:'advertised',mismatch:0}});
  const preserved=classifyObserverSource({host:'localhost:19830',origin:'http://localhost:19830'},endpoint);
  assert.equal(preserved.host.allowed,true);
  const unconfigured=createObserverEndpoint({address:address(),generation});
  assert.equal(classifyObserverSource({host:'127.0.0.1:9830',origin:'http://localhost:19830'},unconfigured).origin.category,'loopback');
});

test('advertised origins reject credentials, non-root paths, query, fragments, foreign hosts and implicit ports',()=>{
  for(const advertisedOrigin of [
    'https://127.0.0.1:9830','http://user@127.0.0.1:9830','http://127.0.0.1:9830/path',
    'http://127.0.0.1:9830/?query=1','http://127.0.0.1:9830/#fragment','http://example.test:9830','http://127.0.0.1',
  ])assert.throws(()=>createObserverEndpoint({address:address(),advertisedOrigin,generation}),{code:'OBSERVER_ORIGIN_CONFIG_INVALID'});
  assert.throws(()=>createObserverEndpoint({address:address(),advertisedOrigin:'http://[::1]:9830',generation}),{code:'OBSERVER_ORIGIN_CONFIG_INVALID'});
  assert.throws(()=>createObserverEndpoint({address:address('0.0.0.0'),generation}),{code:'OBSERVER_LISTEN_ADDRESS_DENIED'});
});

test('IPv6 is advertised only when the server actually listens on IPv6 loopback',()=>{
  const endpoint=createObserverEndpoint({address:address('::1',9830),generation});
  assert.equal(endpoint.advertisedOrigin,'http://[::1]:9830');
  assert.equal(classifyObserverSource({host:'[::1]:9830',origin:'http://[::1]:9830'},endpoint).host.allowed,true);
});

test('source classification exposes only controlled categories and scheme/hostname/port mismatch bits',()=>{
  const endpoint=createObserverEndpoint({address:address(),generation});
  const cases=[
    [{host:'127.0.0.1:9830'},['advertised','missing',0,0]],
    [{host:'127.0.0.1:9830',origin:'null'},['advertised','null',0,7]],
    [{host:'127.0.0.1:9830',origin:'https://127.0.0.1:9830'},['advertised','loopback',0,1]],
    [{host:'127.0.0.1:9830',origin:'http://localhost:9830'},['advertised','loopback',0,2]],
    [{host:'127.0.0.1:9830',origin:'http://127.0.0.1:1'},['advertised','loopback',0,4]],
    [{host:'foreign.invalid:9830',origin:'http://127.0.0.1:9830'},['foreign','advertised',2,0]],
    [{host:'127.0.0.1:1',origin:'http://127.0.0.1:9830'},['foreign','advertised',4,0]],
  ];
  for(const [headers,expected] of cases){
    const result=classifyObserverSource(headers,endpoint);
    assert.deepEqual([result.host.category,result.origin.category,result.host.mismatch,result.origin.mismatch],expected);
  }
});
