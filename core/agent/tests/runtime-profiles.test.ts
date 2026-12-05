import test from 'node:test';
import assert from 'node:assert/strict';
import {canonicalDigest,normalizeProfileCatalog,parseProjectedRuntimeCatalog,resolveRuntimeSnapshot} from '../runtime/runtime-profiles.ts';

const catalog=()=>({version:1,defaults:{'branch:pi-subagents-sdk':'pi-default','branch:claude-code':'claude-default','branch:codex-cli':'codex-default'},profiles:{
 'pi-default':{executor:'pi-subagents-sdk',connection_ref:'pi:branch',model:'provider/pi-model',reasoning:{level:'high'}},
 'claude-default':{executor:'claude-code',connection_ref:'native:claude-code',model:'claude-opus-5-5',reasoning:{mode:'adaptive',effort:'high'}},
 'codex-default':{executor:'codex-cli',connection_ref:'native:codex-cli',model:'gpt-5.4',reasoning:{level:'high'}},
}});

test('canonical profile digest is stable across object key ordering',()=>{
 const first={model:'m',executor:'pi-subagents-sdk',reasoning:{level:'high'},connection_ref:'pi:branch'};
 const second={connection_ref:'pi:branch',reasoning:{level:'high'},executor:'pi-subagents-sdk',model:'m'};
 assert.equal(canonicalDigest(first),canonicalDigest(second));
});

test('catalog rejects inheritance, credentials and unsupported executor reasoning before resolution',()=>{
 assert.throws(()=>normalizeProfileCatalog({version:1,defaults:{},profiles:{bad:{executor:'pi-subagents-sdk',connection_ref:'pi:branch',model:'m',extends:'base'}}}),/runtime_profile_invalid/);
 assert.throws(()=>normalizeProfileCatalog({version:1,defaults:{},profiles:{bad:{executor:'pi-subagents-sdk',connection_ref:'pi:branch',model:'m',api_key:'sentinel-secret'}}}),error=>error instanceof Error&&/runtime_profile_secret/.test(error.message)&&!error.message.includes('sentinel-secret'));
 const normalized=normalizeProfileCatalog(catalog());
 assert.throws(()=>resolveRuntimeSnapshot(normalized,{profile:'claude-default'},'pi-subagents-sdk'),/runtime_executor_conflict/);
 assert.throws(()=>resolveRuntimeSnapshot(normalized,{model:'m',reasoning_level:'max'},'pi-subagents-sdk'),/runtime_reasoning_unsupported/);
});

test('projected catalog rejects tampered catalog and profile digests',()=>{
 const normalized=normalizeProfileCatalog(catalog());
 const body={version:1 as const,schema_version:1 as const,defaults:normalized.defaults,profiles:normalized.profiles,shadow:{}};
 const projected={...body,catalog_digest:canonicalDigest(body)};
 assert.equal(parseProjectedRuntimeCatalog(projected).catalog_digest,projected.catalog_digest);
 const changedModel=structuredClone(projected);changedModel.profiles['pi-default'].model='provider/tampered';
 assert.throws(()=>parseProjectedRuntimeCatalog(changedModel),/runtime_projection_digest_mismatch/);
 const changedDigest=structuredClone(projected);changedDigest.profiles['pi-default'].profile_digest='0'.repeat(64);
 changedDigest.catalog_digest=canonicalDigest({version:changedDigest.version,schema_version:changedDigest.schema_version,defaults:changedDigest.defaults,profiles:changedDigest.profiles,shadow:changedDigest.shadow});
 assert.throws(()=>parseProjectedRuntimeCatalog(changedDigest),/runtime_projection_digest_mismatch/);
});

test('profile and one-off requests produce complete explainable snapshots',()=>{
 const normalized=normalizeProfileCatalog(catalog());
 const profile=resolveRuntimeSnapshot(normalized,{profile:'claude-default'},'claude-code',{binding_revision:3,operation_revision:'op:1'});
 assert.equal(profile.profile_id,'claude-default');assert.equal(profile.profile_digest,normalized.profiles['claude-default'].profile_digest);
 assert.deepEqual(profile.requested,{profile:'claude-default'});
 assert.deepEqual(profile.normalized_reasoning,{mode:'adaptive',effort:'high'});
 assert.deepEqual(profile.resolved_native_reasoning,{thinking:{type:'adaptive'},effort:'high'});
 assert.equal(profile.effective_reasoning,'unknown');assert.equal(profile.binding_revision,3);assert.equal(profile.operation_revision,'op:1');
 assert.match(profile.snapshot_digest,/^[a-f0-9]{64}$/);assert.ok(profile.source_chain.includes('profile:claude-default@'+profile.profile_digest));
 const oneOff=resolveRuntimeSnapshot(normalized,{model:'provider/other',reasoning_level:'low'},'pi-subagents-sdk');
 assert.equal(oneOff.profile_id,null);assert.equal(oneOff.resolved_model,'provider/other');
 assert.deepEqual(oneOff.resolved_native_reasoning,{thinkingLevel:'low'});assert.equal(oneOff.connection_ref,'pi:branch');
});

test('same profile id changed later cannot change an already resolved snapshot',()=>{
 const first=normalizeProfileCatalog(catalog()),bound=resolveRuntimeSnapshot(first,{profile:'pi-default'},'pi-subagents-sdk');
 const changed=catalog();changed.profiles['pi-default'].model='provider/new-model';
 const second=normalizeProfileCatalog(changed),newer=resolveRuntimeSnapshot(second,{profile:'pi-default'},'pi-subagents-sdk');
 assert.equal(bound.resolved_model,'provider/pi-model');assert.notEqual(bound.profile_digest,newer.profile_digest);
 assert.notEqual(bound.snapshot_digest,newer.snapshot_digest);assert.equal(Object.isFrozen(bound),true);
});

test('executor capability mappings are explicit and never silently downgrade',()=>{
 const normalized=normalizeProfileCatalog(catalog());
 assert.deepEqual(resolveRuntimeSnapshot(normalized,{profile:'pi-default'},'pi-subagents-sdk').resolved_native_reasoning,{thinkingLevel:'high'});
 assert.deepEqual(resolveRuntimeSnapshot(normalized,{profile:'codex-default'},'codex-cli').resolved_native_reasoning,{reasoningEffort:'high'});
 assert.deepEqual(resolveRuntimeSnapshot(normalized,{profile:'claude-default'},'claude-code').resolved_native_reasoning,{thinking:{type:'adaptive'},effort:'high'});
 assert.throws(()=>resolveRuntimeSnapshot(normalized,{model:'claude-opus-5-5',reasoning_level:'off'},'claude-code'),/runtime_reasoning_unsupported/);
});
