import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PhotonImage} from '@silvia-odwyer/photon-node';
import {Artifacts} from '../runtime/artifacts.ts';
import {artifactMetadataColumns,publicationDigest} from '../runtime/artifact-reader.mjs';
import {Documents} from '../runtime/documents.ts';
import {DocumentError} from '../runtime/document-markdown.ts';
import {ReadingContextService} from '../runtime/reading-context.ts';
import {digest} from '../runtime/team-messages.ts';

const audience={ownerPrincipal:'webchat:bernard',project:'bernard'};
const error=(code:string)=>((value:unknown)=>value instanceof DocumentError&&value.code===code);
function png(){const image=new PhotonImage(Uint8Array.from({length:4*4*4},(_,index)=>index%4===3?255:index%251),4,4);try{return Buffer.from(image.get_bytes());}finally{image.free();}}
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'bernard-reading-context-'));mkdirSync(join(root,'.bernard','agent'),{recursive:true});const db=new DatabaseSync(join(root,'.bernard','agent','tasks.sqlite'));let now=10_000,modelCalls=0;
 const documents=new Documents(db,root,'bernard',{instanceId:'fixture-instance',now:()=>now,selectionTtlMs:100,editorSessionTtlMs:100,maintenanceIntervalMs:0});
 const service=new ReadingContextService({db,documents,root,project:'bernard',now:()=>now,onModelDispatch:()=>{modelCalls++;}});
 return{root,db,documents,service,get now(){return now;},set now(value:number){now=value;},get modelCalls(){return modelCalls;},close(){documents.close();db.close();rmSync(root,{recursive:true,force:true});}};
}
function publishArtifact(f:ReturnType<typeof fixture>,title='Published'){
 const artifacts=new Artifacts(f.db),id=randomUUID(),now=f.now,origin={role:'front',project:'bernard',channel:'webchat:bernard'};
 f.db.prepare('INSERT INTO artifacts(artifact_id,work_id,work_title,origin,create_time,update_time) VALUES(?,?,?,?,?,?)').run(id,'turn:fixture','Fixture',JSON.stringify(origin),now,now);
 f.db.prepare("INSERT INTO artifact_versions(artifact_id,revision,title,summary,content,format,create_time,update_time) VALUES(?,1,?,?,?,'markdown',?,?)").run(id,title,'','# Published',now,now);
 const row=f.db.prepare(`SELECT ${artifactMetadataColumns(f.db)},a.origin,a.producer_task_id,v.task_revision,v.content FROM artifact_versions v JOIN artifacts a ON a.artifact_id=v.artifact_id WHERE v.artifact_id=?`).get(id)!;
 f.db.prepare('INSERT INTO artifact_calls(producer_key,fingerprint,artifact_id,revision,create_time,update_time) VALUES(?,?,?,?,?,?)').run('fixture',digest({work:'turn:fixture',producer:'',taskRevision:0,value:{title,summary:'',content:'# Published',expected_revision:0}}),id,1,now,now);
 f.db.prepare('INSERT INTO artifact_publications(artifact_id,revision,context_id,content_digest,create_time,update_time) VALUES(?,1,?,?,?,?)').run(id,'fixture',publicationDigest(row),now,now);assert.equal(artifacts.receipt(id,1).published,true);return id;
}

test('initial and repeated POST fingerprint full payload before ledger reuse',()=>{
 const f=fixture();try{
  const created=f.documents.import(audience,{markdown:{name:'saved.md',bytes:Buffer.from('# Saved')},images:[],pathMappings:[]}),selection=(f.documents.get(audience,created.documentId,1) as any).selectionToken,requestId=randomUUID(),payload={requestId,text:'Café\r\nreview',messageAttachments:[{attachmentId:'b',digest:'2'},{attachmentId:'a',digest:'1'}],readingSelection:{selectionToken:selection,editorSessionId:null},draftSnapshotCandidate:null};
  const first=f.service.freezeInitial(audience,payload),same=f.service.freezeInitial(audience,{...payload,messageAttachments:[...payload.messageAttachments].reverse()});assert.equal(same.requestId,first.requestId);assert.equal(same.inputFingerprint,first.inputFingerprint);assert.equal(first.dispatchPhase,'frozen');assert.deepEqual(first.readingContext,{kind:'document',documentId:created.documentId,revision:1,title:'saved',viewMode:'reading'});
  for(const changed of [{...payload,text:'changed'},{...payload,messageAttachments:[{attachmentId:'a',digest:'changed'}]},{...payload,readingSelection:null}])assert.throws(()=>f.service.freezeInitial(audience,changed),error('MESSAGE_REQUEST_PAYLOAD_MISMATCH'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM reading_context_calls').get()!.n,1);assert.equal(f.modelCalls,0);
 }finally{f.close();}
});

test('draft snapshot is immutable single-request state and GET retry never reads live editor',()=>{
 const f=fixture();try{
  const created=f.documents.import(audience,{markdown:{name:'draft.md',bytes:Buffer.from('# Saved')},images:[],pathMappings:[]}),detail=f.documents.get(audience,created.documentId,1) as any,session=f.documents.createEditorSession(audience,created.documentId,detail.selectionToken),requestId=randomUUID(),payload={requestId,text:'review draft',messageAttachments:[],readingSelection:null,draftSnapshotCandidate:{editorSessionId:session.editorSessionId,draftTitleCandidate:' Draft ',bodyMarkdown:'# Draft\r\nbody',assetIds:[]}};
  const frozen=f.service.freezeInitial(audience,payload);assert.equal(frozen.dispatchPhase,'frozen');assert.equal(frozen.readingContext.kind,'documentDraftSnapshot');assert.equal(f.documents.get(audience,created.documentId,1).bodyMarkdown,'# Saved');const body=f.service.read(audience,frozen.readingContext);assert.equal(body.bodyMarkdown,'# Draft\nbody');
  assert.throws(()=>f.service.freezeInitial(audience,{...payload,draftSnapshotCandidate:{...payload.draftSnapshotCandidate,bodyMarkdown:'# changed'}}),error('MESSAGE_REQUEST_PAYLOAD_MISMATCH'));
  const queried=f.service.query(audience,requestId);assert.equal(queried.receiptStatus,'unknown');assert.equal(queried.snapshotId,frozen.snapshotId);const before=f.modelCalls,dispatch=f.service.beforeDispatch(audience,requestId,requestId);assert.equal(dispatch.dispatchPhase,'in_flight');assert.equal(f.modelCalls,before+1);assert.equal(f.service.query(audience,requestId).dispatchPhase,'in_flight');
  const committed=f.service.settleCommitted(audience,requestId,requestId),again=f.service.retry(audience,requestId);assert.deepEqual(again,committed);assert.equal(committed.receiptStatus,'committed');assert.equal(f.modelCalls,before+1);
 }finally{f.close();}
});

test('draft revalidation rejects head binding session and blob drift before model dispatch',()=>{
 const scenarios=['head','binding','session','blob'] as const;
 for(const scenario of scenarios){const f=fixture();try{
  const created=f.documents.import(audience,{markdown:{name:`${scenario}.md`,bytes:Buffer.from('# Saved')},images:[],pathMappings:[]}),detail=f.documents.get(audience,created.documentId,1) as any,session=f.documents.createEditorSession(audience,created.documentId,detail.selectionToken),staged=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId:session.editorSessionId,image:{name:'draft.png',mime:'image/png',bytes:png()}}),requestId=randomUUID(),frozen=f.service.freezeInitial(audience,{requestId,text:'draft asset',messageAttachments:[],readingSelection:null,draftSnapshotCandidate:{editorSessionId:session.editorSessionId,draftTitleCandidate:'Draft',bodyMarkdown:`![draft](asset:${staged.assetId})`,assetIds:[staged.assetId]}});
  if(scenario==='head')f.db.prepare('UPDATE documents SET head_revision=2 WHERE document_id=?').run(created.documentId);
  if(scenario==='binding')f.db.prepare('UPDATE document_staged_assets SET binding_id=? WHERE asset_id=?').run(randomUUID(),staged.assetId);
  if(scenario==='session')f.documents.invalidateEditorSession(audience,created.documentId,session.editorSessionId);
  if(scenario==='blob'){const blob=f.db.prepare('SELECT blob_id FROM document_assets WHERE asset_id=?').get(staged.assetId)!;f.db.prepare("UPDATE document_asset_blobs SET publication_status='quarantined',quarantine_status='quarantined' WHERE blob_id=?").run(blob.blob_id);}
  const result=f.service.query(audience,requestId);assert.equal(result.receiptStatus,'rejected');assert.equal(f.modelCalls,0);assert.equal(result.snapshotId,frozen.snapshotId);const expected=scenario==='head'?'DOCUMENT_EDITOR_SESSION_EXPIRED':scenario==='binding'?'DOCUMENT_DRAFT_SNAPSHOT_ASSET_BINDING_CHANGED':scenario==='session'?'DOCUMENT_EDITOR_SESSION_EXPIRED':'DOCUMENT_DRAFT_SNAPSHOT_ASSET_BLOB_INVALID';assert.equal(result.error.code,expected);
 }finally{f.close();}}
});

test('frozen authority revalidation rejects drift while in-flight and terminal stay immutable',()=>{
 const f=fixture();try{
  const created=f.documents.import(audience,{markdown:{name:'authority.md',bytes:Buffer.from('# Saved')},images:[],pathMappings:[]}),detail=f.documents.get(audience,created.documentId,1) as any;
  const savedId=randomUUID(),saved=f.service.freezeInitial(audience,{requestId:savedId,text:'saved',messageAttachments:[],readingSelection:{selectionToken:detail.selectionToken,editorSessionId:null},draftSnapshotCandidate:null});f.db.prepare('DELETE FROM document_revisions WHERE document_id=? AND revision=1').run(created.documentId);const rejected=f.service.query(audience,savedId);assert.equal(rejected.receiptStatus,'rejected');assert.equal(rejected.error.code,'READING_CONTEXT_NOT_FOUND');assert.equal(f.modelCalls,0);
  f.db.prepare("INSERT INTO document_revisions VALUES(?,1,'authority','# Saved',?,7,7,?,'webchat:bernard',0,'create')").run(created.documentId,digest('# Saved'),f.now);
  const editingDetail=f.documents.get(audience,created.documentId,1) as any,session=f.documents.createEditorSession(audience,created.documentId,editingDetail.selectionToken),editingId=randomUUID();f.service.freezeInitial(audience,{requestId:editingId,text:'editing',messageAttachments:[],readingSelection:{selectionToken:editingDetail.selectionToken,editorSessionId:session.editorSessionId},draftSnapshotCandidate:null});f.documents.invalidateEditorSession(audience,created.documentId,session.editorSessionId);const expired=f.service.query(audience,editingId);assert.equal(expired.error.code,'DOCUMENT_EDITOR_SESSION_EXPIRED');
  const artifactId=publishArtifact(f),artifactSelection=f.service.issueArtifactSelection(audience,artifactId,1),artifactRequest=randomUUID();f.service.freezeInitial(audience,{requestId:artifactRequest,text:'artifact',messageAttachments:[],readingSelection:{selectionToken:artifactSelection.selectionToken,editorSessionId:null},draftSnapshotCandidate:null});const inflight=f.service.beforeDispatch(audience,artifactRequest,artifactRequest);assert.equal(inflight.dispatchPhase,'in_flight');f.db.prepare('DELETE FROM artifact_publications WHERE artifact_id=? AND revision=1').run(artifactId);assert.equal(f.service.query(audience,artifactRequest).dispatchPhase,'in_flight');const terminal=f.service.settleCommitted(audience,artifactRequest,artifactRequest);assert.deepEqual(f.service.query(audience,artifactRequest),terminal);assert.equal(f.modelCalls,1);
 }finally{f.close();}
});
