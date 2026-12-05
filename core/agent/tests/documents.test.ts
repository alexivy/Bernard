import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PhotonImage} from '@silvia-odwyer/photon-node';
import {Artifacts} from '../runtime/artifacts.ts';
import {artifactMetadataColumns,publicationDigest} from '../runtime/artifact-reader.mjs';
import {digest} from '../runtime/team-messages.ts';
import {Documents} from '../runtime/documents.ts';
import {sha256} from '../runtime/document-assets.ts';
import {DocumentError,inspectImportMarkdown,normalizeSourcePath,normalizeValidateTitle,rewriteImportedMarkdown} from '../runtime/document-markdown.ts';

const audience={ownerPrincipal:'webchat:bernard',project:'bernard'};
function png(){const image=new PhotonImage(Uint8Array.from({length:4*4*4},(_,index)=>index%4===3?255:index%251),4,4);try{return Buffer.from(image.get_bytes());}finally{image.free();}}
function fixture(options:ConstructorParameters<typeof Documents>[3]={}){
 const root=mkdtempSync(join(tmpdir(),'bernard-documents-'));mkdirSync(join(root,'.bernard','agent'),{recursive:true});
 const db=new DatabaseSync(join(root,'.bernard','agent','tasks.sqlite'));const documents=new Documents(db,root,'bernard',{instanceId:'fixture-instance',...options});
 return {root,db,documents,close(){documents.close();db.close();rmSync(root,{recursive:true,force:true});}};
}
const error=(code:string)=>((value:unknown)=>value instanceof DocumentError&&value.code===code);
const editor=(f:{documents:Documents},documentId:string,revision:number)=>f.documents.createEditorSession(audience,documentId,(f.documents.get(audience,documentId,revision) as any).selectionToken).editorSessionId;

test('document schema follows the supplied database connection and reopens compatibly',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-document-schema-')),file=join(root,'alternate.sqlite');
 let db=new DatabaseSync(file);
 try{
  const documents=new Documents(db,root,'bernard',{visibleRange:()=>({messages:[{id:'m1',role:'user',text:'saved',createdAt:'2026-11-28T00:00:00.000Z'}]})});
  const instanceId=documents.instanceId;
  assert.match(instanceId,/^[a-f0-9]{32}$/);
  assert.ok(db.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='document-workspace-v1'").get());assert.ok(db.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='document-workspace-durable-blobs-v2'").get());
  const created=documents.fromMessages(audience,{route:'webchat:bernard',title:'Reopen',startMessageId:'m1',endMessageId:'m1',messageIds:['m1'],copyImageAssetIds:[]});
  documents.close();db.close();db=new DatabaseSync(file);
  const reopened=new Documents(db,root,'bernard');
  assert.equal(reopened.instanceId,instanceId);
  assert.equal(reopened.get(audience,created.documentId,1).bodyMarkdown.includes('saved'),true);reopened.close();
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});

test('document schema supports memory databases and rejects incompatible tables',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-document-memory-')),memory=new DatabaseSync(':memory:');
 try{
  const documents=new Documents(memory,root,'bernard');
  assert.match(documents.instanceId,/^[a-f0-9]{32}$/);
  assert.ok(memory.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='document-workspace-v1'").get());assert.ok(memory.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='document-workspace-durable-blobs-v2'").get());documents.close();
 }finally{memory.close();rmSync(root,{recursive:true,force:true});}
 const incompatibleRoot=mkdtempSync(join(tmpdir(),'bernard-document-incompatible-')),db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE documents(document_id TEXT PRIMARY KEY)');
  assert.throws(()=>new Documents(db,incompatibleRoot,'bernard'),/document_schema_incompatible:documents/);
 }finally{db.close();rmSync(incompatibleRoot,{recursive:true,force:true});}
});

test('v1 document schema upgrades in place to durable blob v2',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-document-v1-upgrade-')),file=join(root,'state.sqlite'),db=new DatabaseSync(file);
 try{
  const initial=new Documents(db,root,'bernard',{instanceId:'fixture-instance'});initial.close();
  db.exec(`DELETE FROM broker_schema_migrations WHERE name IN ('document-workspace-durable-blobs-v2','document-workspace-reading-context-v3');DROP TABLE document_blob_deletions;ALTER TABLE document_asset_blobs RENAME TO document_asset_blobs_v2;
   CREATE TABLE document_asset_blobs(blob_id TEXT PRIMARY KEY,owner_principal TEXT NOT NULL,sha256 TEXT NOT NULL,mime_type TEXT NOT NULL,byte_size INTEGER NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL,storage_key TEXT NOT NULL,created_at INTEGER NOT NULL,quarantine_status TEXT NOT NULL DEFAULT 'clean',UNIQUE(owner_principal,sha256));DROP TABLE document_asset_blobs_v2;`);
  const upgraded=new Documents(db,root,'bernard',{instanceId:'fixture-instance'});upgraded.close();const columns=new Set(db.prepare('PRAGMA table_info(document_asset_blobs)').all().map(row=>String(row.name)));for(const name of ['publication_status','staging_key','last_error','updated_at'])assert(columns.has(name));assert.ok(db.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='document-workspace-durable-blobs-v2'").get());assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_blob_deletions'").get());
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});

test('exact selection tokens do not follow head and editor sessions bind scope base TTL and invalidation',()=>{
 let now=10_000;const f=fixture({now:()=>now,selectionTtlMs:100,editorSessionTtlMs:50} as any);
 try{
  const created=f.documents.import(audience,{markdown:{name:'session.md',bytes:Buffer.from('# One')},images:[],pathMappings:[]}),first=f.documents.get(audience,created.documentId,1) as any;assert.match(first.selectionToken,/^[0-9a-f-]{36}$/);
  const session=f.documents.createEditorSession(audience,created.documentId,first.selectionToken);assert.equal(session.baseRevision,1);assert.equal(session.expiresAt,new Date(now+50).toISOString());
  const saved=f.documents.save(audience,created.documentId,{expectedRevision:1,editorSessionId:session.editorSessionId,title:'Two',bodyMarkdown:'# Two',assetIds:[]});assert.equal(saved.revision,2);assert.match(String(saved.selectionToken),/^[0-9a-f-]{36}$/);
  assert.throws(()=>f.documents.validateEditorSession(audience,session.editorSessionId,created.documentId,1),error('DOCUMENT_EDITOR_SESSION_INVALID'));
  now+=101;const renewed=f.documents.renewSelectionToken(audience,first.selectionToken);assert.equal(renewed.revision,1);assert.notEqual(renewed.selectionToken,first.selectionToken);assert.throws(()=>f.documents.createEditorSession(audience,created.documentId,renewed.selectionToken),error('DOCUMENT_EDITOR_SESSION_BASE_CONFLICT'));
  const current=f.documents.get(audience,created.documentId,2) as any,currentSession=f.documents.createEditorSession(audience,created.documentId,current.selectionToken);now+=51;assert.throws(()=>f.documents.validateEditorSession(audience,currentSession.editorSessionId,created.documentId,2),error('DOCUMENT_EDITOR_SESSION_INVALID'));
 }finally{f.close();}
});

test('document mutation receipt commits atomically and rejected settlements remain immutable',()=>{
 const f=fixture();try{
  const committedId=randomUUID(),committed=f.documents.mutate(audience,committedId,'fixture-create',{title:'Atomic'},()=>f.documents.import(audience,{markdown:{name:'atomic.md',bytes:Buffer.from('# Atomic')},images:[],pathMappings:[]}));
  assert.equal(f.documents.documentRequest(audience,committedId).status,'committed');assert.deepEqual(f.documents.mutate(audience,committedId,'fixture-create',{title:'Atomic'},()=>{throw Error('must not rerun');}),committed);
  const rejectedId=randomUUID();assert.throws(()=>f.documents.mutate(audience,rejectedId,'fixture-reject',{value:1},()=>{throw new DocumentError('DOCUMENT_REVISION_CONFLICT',409);}),error('DOCUMENT_REVISION_CONFLICT'));
  assert.deepEqual(f.documents.documentRequest(audience,rejectedId),{requestId:rejectedId,status:'rejected',operation:'fixture-reject',error:{code:'DOCUMENT_REVISION_CONFLICT',status:409}});
  assert.throws(()=>f.documents.mutate(audience,rejectedId,'fixture-reject',{value:1},()=>null),error('DOCUMENT_REVISION_CONFLICT'));
  const failedId=randomUUID();assert.throws(()=>f.documents.mutate(audience,failedId,'fixture-crash',{value:1},()=>{f.db.prepare("INSERT INTO documents(document_id,instance_id,owner_principal,project,title,body_format,head_revision,status,origin_type,created_at,updated_at) VALUES(?,?,?,?,?,'markdown',1,'active','upload',?,?)").run(randomUUID(),'fixture-instance',audience.ownerPrincipal,audience.project,'Rollback',Date.now(),Date.now());throw Error('synthetic crash');}),/synthetic crash/);
  assert.equal(f.documents.documentRequest(audience,failedId).status,'missing');assert.equal(f.db.prepare("SELECT 1 FROM documents WHERE title='Rollback'").get(),undefined);
 }finally{f.close();}
});

test('document title and Markdown import normalization fail closed',()=>{
 assert.equal(normalizeValidateTitle('  Cafe\u0301  '),'Café');
 assert.throws(()=>normalizeValidateTitle(' '.repeat(4)),error('DOCUMENT_TITLE_REQUIRED'));
 assert.throws(()=>normalizeValidateTitle('🙂'.repeat(161)),error('DOCUMENT_TITLE_LIMIT'));
 assert.equal(normalizeSourcePath('./icons//logo.png'),'icons/logo.png');
 assert.equal(normalizeSourcePath('icons\\logo.png'),'icons/logo.png');
 assert.equal(normalizeSourcePath('foo\\#bar.png'),'foo#bar.png');
 for(const unsafe of ['../secret.png','/tmp/a.png','C:\\a.png','https://example.test/a.png','file:a.png'])assert.throws(()=>normalizeSourcePath(unsafe),error('DOCUMENT_UNSAFE_ASSET_PATH'));
 const source='![one](icons/logo.png)\n\n`![code](icons/logo.png)`\n\n[ordinary](icons/logo.png)\n';
 const inspected=inspectImportMarkdown(Buffer.from(source));assert.equal(inspected.images.length,1);
 const rewritten=rewriteImportedMarkdown(Buffer.from(source),new Map([['icons/logo.png','123e4567-e89b-42d3-a456-426614174000']]));
 assert.match(rewritten.body,/!\[one\]\(asset:123e4567-e89b-42d3-a456-426614174000\)/);
 assert.match(rewritten.body,/`!\[code\]\(icons\/logo.png\)`/);assert.match(rewritten.body,/\[ordinary\]\(icons\/logo.png\)/);
 assert.throws(()=>inspectImportMarkdown(Buffer.from('asset:123e4567-e89b-42d3-a456-426614174000')),error('DOCUMENT_IMPORT_ASSET_URI_FORBIDDEN'));
 assert.throws(()=>inspectImportMarkdown(Buffer.from('![x][ref]\n\n[ref]: x.png')),error('DOCUMENT_IMAGE_SYNTAX_UNSUPPORTED'));
});

test('import maps full paths exactly, deduplicates only blobs, and preserves safe missing images',()=>{
 const f=fixture(),image=png();
 try{
  const created=f.documents.import(audience,{markdown:{name:'  Guide.md',bytes:Buffer.from('# Guide\n\n![a](icons/logo.png)\n![b](screens/logo.png)\n![missing](images/no.png)\n')},images:[{name:'logo.png',mime:'image/png',bytes:image},{name:'logo.png',mime:'image/png',bytes:image}],pathMappings:[{imageIndex:0,sourcePath:'icons/logo.png'},{imageIndex:1,sourcePath:'screens/logo.png'}]});
  assert.equal(created.revision,1);assert.equal(created.title,'Guide');assert.equal(created.rewrittenImages.length,2);assert.notEqual(created.rewrittenImages[0].assetId,created.rewrittenImages[1].assetId);assert.deepEqual(created.rewrittenImages.map((value:any)=>value.blobDeduplicated),[false,true]);assert.deepEqual(created.missingImagePaths,['images/no.png']);
  assert.equal(f.db.prepare('SELECT count(*) n FROM document_asset_blobs').get()!.n,1);assert.equal(f.db.prepare('SELECT count(*) n FROM document_assets').get()!.n,2);
  const opened=f.documents.get(audience,created.documentId,1);assert.match(opened.bodyMarkdown,/asset:/);assert.match(opened.bodyMarkdown,/images\/no.png/);assert.equal(opened.assets.length,2);
  const truncated=image.subarray(0,16);assert.throws(()=>f.documents.import(audience,{markdown:{name:'bad.md',bytes:Buffer.from('![x](x.png)')},images:[{name:'x.png',mime:'image/png',bytes:truncated}],pathMappings:[{imageIndex:0,sourcePath:'x.png'}]}),error('DOCUMENT_ASSET_DECODE_FAILED'));
 }finally{f.close();}
});

test('asset publication failure leaves a durable pending row that recovery can finish',()=>{
 const f=fixture(),image=png(),publish=f.documents.assets.publishBlob.bind(f.documents.assets);
 try{
  f.documents.assets.publishBlob=(()=>{throw Error('fixture publish failure');}) as typeof f.documents.assets.publishBlob;
  assert.throws(()=>f.documents.import(audience,{markdown:{name:'bad.md',bytes:Buffer.from('![x](x.png)')},images:[{name:'x.png',mime:'image/png',bytes:image}],pathMappings:[{imageIndex:0,sourcePath:'x.png'}]}),error('DOCUMENT_ASSET_PUBLISH_PENDING'));
  const pending=f.db.prepare("SELECT blob_id,staging_key FROM document_asset_blobs WHERE publication_status='pending'").get()!;assert.ok(existsSync(join(f.documents.assets.staging,String(pending.staging_key))));assert.deepEqual(readdirSync(f.documents.assets.blobs),[]);
  f.documents.assets.publishBlob=publish;f.documents.maintenance();assert.equal(f.db.prepare('SELECT publication_status FROM document_asset_blobs WHERE blob_id=?').get(pending.blob_id)!.publication_status,'ready');assert.deepEqual(readdirSync(f.documents.assets.staging),[]);
 }finally{f.documents.assets.publishBlob=publish;f.close();}
});

test('asset files roll back with failed DB writes and abandoned staging is cleaned on reopen',()=>{
 const f=fixture(),image=png();
 try{
  f.db.exec("CREATE TRIGGER fail_document_blob BEFORE INSERT ON document_assets BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(()=>f.documents.import(audience,{markdown:{name:'bad.md',bytes:Buffer.from('![x](x.png)')},images:[{name:'x.png',mime:'image/png',bytes:image}],pathMappings:[{imageIndex:0,sourcePath:'x.png'}]}),/fixture failure/);
  assert.deepEqual(readdirSync(f.documents.assets.blobs),[]);
  assert.deepEqual(readdirSync(f.documents.assets.staging),[]);
  f.db.exec('DROP TRIGGER fail_document_blob');
  const orphan=randomUUID(),orphanPath=join(f.documents.assets.staging,orphan);writeFileSync(orphanPath,image);const old=new Date(Date.now()-2*60*60*1000);utimesSync(orphanPath,old,old);
  const reopened=new Documents(f.db,f.root,'bernard',{instanceId:'fixture-instance'});reopened.close();
  assert.deepEqual(readdirSync(f.documents.assets.staging),[]);
 }finally{f.close();}
});

test('pending blob publication is recovered across connections and preserves fresh unclaimed staging',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-document-publication-')),file=join(root,'state.sqlite'),image=png(),blobId=randomUUID(),stageKey=randomUUID(),owner=audience.ownerPrincipal;
 const firstDb=new DatabaseSync(file),first=new Documents(firstDb,root,'bernard',{instanceId:'fixture-instance'});
 try{
  first.assets.stageBlob(stageKey,image);
  firstDb.prepare(`INSERT INTO document_asset_blobs(blob_id,owner_principal,sha256,mime_type,byte_size,width,height,storage_key,created_at,quarantine_status,publication_status,staging_key,last_error,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'clean','pending',?,NULL,?)`).run(blobId,owner,sha256(image),'image/png',image.length,4,4,blobId,Date.now(),stageKey,Date.now());
  const fresh=randomUUID();first.assets.stageBlob(fresh,image);
  const secondDb=new DatabaseSync(file),second=new Documents(secondDb,root,'bernard',{instanceId:'fixture-instance'});
  try{
   const row=secondDb.prepare('SELECT publication_status,staging_key FROM document_asset_blobs WHERE blob_id=?').get(blobId)!;assert.equal(row.publication_status,'ready');assert.equal(row.staging_key,null);
   assert.equal(sha256(readFileSync(join(second.assets.blobs,blobId))),sha256(image));assert.equal(existsSync(join(second.assets.staging,stageKey)),false);assert.equal(existsSync(join(second.assets.staging,fresh)),true);
  }finally{second.close();secondDb.close();}
 }finally{first.close();firstDb.close();rmSync(root,{recursive:true,force:true});}
});

test('startup quarantines a pending publication when both staging and final bytes are gone',()=>{
 const f=fixture(),image=png(),blobId=randomUUID(),stageKey=randomUUID();
 try{
  f.db.prepare(`INSERT INTO document_asset_blobs(blob_id,owner_principal,sha256,mime_type,byte_size,width,height,storage_key,created_at,quarantine_status,publication_status,staging_key,last_error,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'clean','pending',?,NULL,?)`).run(blobId,audience.ownerPrincipal,sha256(image),'image/png',image.length,4,4,blobId,Date.now(),stageKey,Date.now());
  const reopened=new Documents(f.db,f.root,'bernard',{instanceId:'fixture-instance'});reopened.close();const row=f.db.prepare('SELECT publication_status,quarantine_status,last_error FROM document_asset_blobs WHERE blob_id=?').get(blobId)!;assert.equal(row.publication_status,'quarantined');assert.equal(row.quarantine_status,'quarantined');assert.match(String(row.last_error),/ENOENT|DOCUMENT_ASSET_MISSING/);
 }finally{f.close();}
});

test('two document instances converge when one publishes a pending owner-sha blob during the other upload',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-document-race-')),file=join(root,'state.sqlite'),image=png(),db1=new DatabaseSync(file),first=new Documents(db1,root,'bernard',{instanceId:'fixture-instance'}),db2=new DatabaseSync(file),second=new Documents(db2,root,'bernard',{instanceId:'fixture-instance'});
 try{
  const created=first.import(audience,{markdown:{name:'race.md',bytes:Buffer.from('# Race')},images:[],pathMappings:[]}),editorSessionId=editor({documents:first},created.documentId,1),publish=first.assets.publishBlob.bind(first.assets);let nested:any,running=false;
  first.assets.publishBlob=((stage:string,storage:string)=>{if(!running){running=true;nested=second.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId,image:{name:'race.png',mime:'image/png',bytes:image}});}return publish(stage,storage);}) as typeof first.assets.publishBlob;
  const outer=first.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId,image:{name:'race.png',mime:'image/png',bytes:image}});const rows=db1.prepare('SELECT asset_id,blob_id FROM document_assets WHERE asset_id IN (?,?) ORDER BY asset_id').all(outer.assetId,nested.assetId);assert.equal(rows.length,2);assert.equal(new Set(rows.map(row=>row.blob_id)).size,1);assert.equal(db1.prepare('SELECT count(*) n FROM document_asset_blobs').get()!.n,1);assert.equal(db1.prepare('SELECT publication_status FROM document_asset_blobs').get()!.publication_status,'ready');
 }finally{first.close();second.close();db2.close();db1.close();rmSync(root,{recursive:true,force:true});}
});

test('pending publication after rename is reconciled and file plus directories are synced',()=>{
 const f=fixture(),image=png(),stageKey=randomUUID(),blobId=randomUUID(),events:string[]=[];
 try{
  const syncFile=f.documents.assets.syncFile.bind(f.documents.assets),syncDirectory=f.documents.assets.syncDirectory.bind(f.documents.assets);
  f.documents.assets.syncFile=((fd:number)=>{events.push('file');syncFile(fd);}) as typeof f.documents.assets.syncFile;
  f.documents.assets.syncDirectory=((path:string)=>{events.push(`dir:${path}`);syncDirectory(path);}) as typeof f.documents.assets.syncDirectory;
  f.documents.assets.stageBlob(stageKey,image);f.documents.assets.publishBlob(stageKey,blobId);
  f.db.prepare(`INSERT INTO document_asset_blobs(blob_id,owner_principal,sha256,mime_type,byte_size,width,height,storage_key,created_at,quarantine_status,publication_status,staging_key,last_error,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'clean','pending',?,NULL,?)`).run(blobId,audience.ownerPrincipal,sha256(image),'image/png',image.length,4,4,blobId,Date.now(),stageKey,Date.now());
  const recovered=new Documents(f.db,f.root,'bernard',{instanceId:'fixture-instance'});recovered.close();
  assert.equal(f.db.prepare('SELECT publication_status FROM document_asset_blobs WHERE blob_id=?').get(blobId)!.publication_status,'ready');assert(events.includes('file'));assert(events.filter(value=>value.startsWith('dir:')).length>=2);
 }finally{f.close();}
});

test('corrupt deduplicated blobs are quarantined on save and repaired by same-hash upload',()=>{
 const f=fixture(),image=png();
 try{
  const created=f.documents.import(audience,{markdown:{name:'repair.md',bytes:Buffer.from('# Repair')},images:[],pathMappings:[]}),editorSessionId=editor(f,created.documentId,1),staged=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId,image:{name:'repair.png',mime:'image/png',bytes:image}});
  const blob=f.db.prepare('SELECT b.* FROM document_assets a JOIN document_asset_blobs b ON b.blob_id=a.blob_id WHERE a.asset_id=?').get(staged.assetId)!;writeFileSync(join(f.documents.assets.blobs,String(blob.storage_key)),Buffer.alloc(image.length,7));
  assert.throws(()=>f.documents.save(audience,created.documentId,{expectedRevision:1,editorSessionId,title:'Repair',bodyMarkdown:`![x](asset:${staged.assetId})`,assetIds:[staged.assetId]}),error('DOCUMENT_ASSET_CORRUPT'));
  assert.equal(f.db.prepare('SELECT publication_status FROM document_asset_blobs WHERE blob_id=?').get(blob.blob_id)!.publication_status,'quarantined');
  const repaired=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId,image:{name:'repair.png',mime:'image/png',bytes:image}});assert.equal(repaired.blobRepaired,true);assert.equal(f.db.prepare('SELECT count(*) n FROM document_asset_blobs WHERE owner_principal=? AND sha256=?').get(audience.ownerPrincipal,sha256(image))!.n,1);
  assert.equal(sha256(readFileSync(join(f.documents.assets.blobs,String(blob.storage_key)))),sha256(image));assert.equal(f.db.prepare('SELECT publication_status FROM document_asset_blobs WHERE blob_id=?').get(blob.blob_id)!.publication_status,'ready');
 }finally{f.close();}
});

test('maintenance collects expired and old-base staged assets without deleting bound history',()=>{
 let now=1_000;const f=fixture({now:()=>now}),image=png();
 try{
  const created=f.documents.import(audience,{markdown:{name:'gc.md',bytes:Buffer.from('# GC')},images:[],pathMappings:[]}),session1=editor(f,created.documentId,1),expired=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId:session1,image:{name:'expired.png',mime:'image/png',bytes:image}});
  now+=24*60*60*1000+1;f.documents.maintenance();assert.equal(f.db.prepare('SELECT 1 FROM document_assets WHERE asset_id=?').get(expired.assetId),undefined);assert.equal(f.db.prepare('SELECT count(*) n FROM document_blob_deletions').get()!.n,0);
  const sessionOld=editor(f,created.documentId,1),oldBase=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId:sessionOld,image:{name:'old.png',mime:'image/png',bytes:image}});f.documents.save(audience,created.documentId,{expectedRevision:1,editorSessionId:sessionOld,title:'GC2',bodyMarkdown:'# GC2',assetIds:[]});f.documents.maintenance();assert.equal(f.db.prepare('SELECT 1 FROM document_assets WHERE asset_id=?').get(oldBase.assetId),undefined);
  const session2=editor(f,created.documentId,2),bound=f.documents.stageAsset(audience,created.documentId,{expectedRevision:2,editorSessionId:session2,image:{name:'bound.png',mime:'image/png',bytes:image}});f.documents.save(audience,created.documentId,{expectedRevision:2,editorSessionId:session2,title:'GC3',bodyMarkdown:`![b](asset:${bound.assetId})`,assetIds:[bound.assetId]});now+=24*60*60*1000+1;f.documents.maintenance();assert.ok(f.db.prepare('SELECT 1 FROM document_assets WHERE asset_id=?').get(bound.assetId));
 }finally{f.close();}
});

test('successful deletion fsyncs the blob directory before reporting complete',()=>{
 const f=fixture(),image=png(),events:string[]=[];
 try{
  const created=f.documents.import(audience,{markdown:{name:'sync-delete.md',bytes:Buffer.from('# Delete')},images:[],pathMappings:[]}),editorSessionId=editor(f,created.documentId,1),staged=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId,image:{name:'delete.png',mime:'image/png',bytes:image}}),sync=f.documents.assets.syncDirectory.bind(f.documents.assets);f.documents.assets.syncDirectory=((path:string)=>{events.push(path);sync(path);}) as typeof f.documents.assets.syncDirectory;
  const result=f.documents.deleteAsset(audience,created.documentId,staged.assetId,1);assert.equal(result.cleanupStatus,'complete');assert(events.includes(f.documents.assets.blobs));
 }finally{f.close();}
});

test('delete failures persist observable cleanup work and replay idempotently',()=>{
 for(const code of ['EACCES','EBUSY','EIO']){
  const f=fixture(),image=png();
  try{
   const created=f.documents.import(audience,{markdown:{name:`${code}.md`,bytes:Buffer.from('# Delete')},images:[],pathMappings:[]}),editorSessionId=editor(f,created.documentId,1),staged=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId,image:{name:'delete.png',mime:'image/png',bytes:image}}),remove=f.documents.assets.removeBlob.bind(f.documents.assets);
   f.documents.assets.removeBlob=((id:string)=>{throw Object.assign(Error(code),{code});}) as typeof f.documents.assets.removeBlob;
   const result=f.documents.deleteAsset(audience,created.documentId,staged.assetId,1);assert.equal(result.cleanupStatus,'pending');assert.equal(result.cleanupError,code);const queued=f.db.prepare('SELECT status,attempts,last_error FROM document_blob_deletions').get()!;assert.equal(queued.status,'failed');assert.equal(queued.attempts,1);assert.match(String(queued.last_error),new RegExp(code));
   f.documents.assets.removeBlob=remove;const reopened=new Documents(f.db,f.root,'bernard',{instanceId:'fixture-instance'});reopened.close();assert.equal(f.db.prepare('SELECT count(*) n FROM document_blob_deletions').get()!.n,0);assert.equal(f.db.prepare('SELECT count(*) n FROM document_asset_blobs').get()!.n,0);f.documents.maintenance();
  }finally{f.close();}
 }
});

test('save uses CAS and exact bindings while restore preserves immutable history',()=>{
 const f=fixture(),image=png();
 try{
  const created=f.documents.import(audience,{markdown:{name:'state.md',bytes:Buffer.from('# One\n')},images:[],pathMappings:[]}),session1=editor(f,created.documentId,1);
  const staged=f.documents.stageAsset(audience,created.documentId,{expectedRevision:1,editorSessionId:session1,image:{name:'diagram.png',mime:'image/png',bytes:image}});
  const body=`# Two\n\n![diagram](asset:${staged.assetId})\n`;
  const saved=f.documents.save(audience,created.documentId,{expectedRevision:1,editorSessionId:session1,title:'State',bodyMarkdown:body,assetIds:[staged.assetId]});assert.equal(saved.revision,2);
  assert.throws(()=>f.documents.save(audience,created.documentId,{expectedRevision:1,editorSessionId:session1,title:'stale',bodyMarkdown:'# stale',assetIds:[]}),error('DOCUMENT_EDITOR_SESSION_INVALID'));
  assert.throws(()=>f.documents.deleteAsset(audience,created.documentId,staged.assetId,2),error('DOCUMENT_ASSET_IN_USE'));
  const session2=editor(f,created.documentId,2),third=f.documents.save(audience,created.documentId,{expectedRevision:2,editorSessionId:session2,title:'State three',bodyMarkdown:'# Three\n',assetIds:[]});assert.equal(third.revision,3);
  const removed=f.documents.deleteAsset(audience,created.documentId,staged.assetId,3);assert.equal(removed.historicalBindingsRetained,true);
  const restored=f.documents.restore(audience,created.documentId,{sourceRevision:2,expectedRevision:3});assert.equal(restored.revision,4);
  assert.match(f.documents.get(audience,created.documentId,4).bodyMarkdown,new RegExp(staged.assetId));assert.match(f.documents.get(audience,created.documentId,2).bodyMarkdown,new RegExp(staged.assetId));
 }finally{f.close();}
});

test('reading context accepts only saved exact revisions',()=>{
 const f=fixture();
 try{
  const created=f.documents.import(audience,{markdown:{name:'context.md',bytes:Buffer.from('# Saved')},images:[],pathMappings:[]});
  const saved=f.documents.freezeReading(audience,{kind:'document',documentId:created.documentId,revision:1,viewMode:'reading'});
  assert.deepEqual(saved,{kind:'document',documentId:created.documentId,revision:1,title:'context',viewMode:'reading'});
  assert.equal(f.documents.mainRead(audience,saved).bodyMarkdown,'# Saved');
  assert.throws(()=>f.documents.freezeReading(audience,{kind:'document',documentId:created.documentId,revision:1,viewMode:'editing'}),error('READING_CONTEXT_EXACT_REVISION_REQUIRED'));
  assert.throws(()=>f.documents.freezeReading(audience,{kind:'documentDraftSnapshotCandidate',documentId:created.documentId,baseRevision:1}),error('READING_CONTEXT_EXACT_REVISION_REQUIRED'));
 }finally{f.close();}
});

test('message ranges are reconstructed by the broker and artifact copies do not mutate publications',()=>{
 const visible={messages:[{id:'m1',role:'user' as const,text:'one',createdAt:'2026-11-27T00:00:00.000Z'},{id:'m2',role:'assistant' as const,text:'two',createdAt:'2026-11-27T00:00:01.000Z'}]};
 const f=fixture({visibleRange:()=>visible});
 try{
  const ranged=f.documents.fromMessages(audience,{route:'webchat:bernard',title:'Range',startMessageId:'m1',endMessageId:'m2',messageIds:['m1','m2'],copyImageAssetIds:[]});assert.equal(ranged.revision,1);assert.match(f.documents.get(audience,ranged.documentId,1).bodyMarkdown,/one[\s\S]*two/);
  assert.throws(()=>f.documents.fromMessages(audience,{route:'webchat:bernard',title:'Bad',startMessageId:'m1',endMessageId:'m2',messageIds:['m2','m1'],copyImageAssetIds:[]}),error('DOCUMENT_SOURCE_STALE'));
  const artifacts=new Artifacts(f.db),id=randomUUID(),now=Date.now(),origin={role:'front',project:'bernard',channel:'webchat:bernard'};
  f.db.prepare('INSERT INTO artifacts(artifact_id,work_id,work_title,origin,create_time,update_time) VALUES(?,?,?,?,?,?)').run(id,'turn:fixture','Fixture',JSON.stringify(origin),now,now);
  f.db.prepare('INSERT INTO artifact_versions(artifact_id,revision,title,summary,content,format,create_time,update_time) VALUES(?,1,?,?,?,\'markdown\',?,?)').run(id,'Published','', '# Published',now,now);
  const row=f.db.prepare(`SELECT ${artifactMetadataColumns(f.db)},a.origin,a.producer_task_id,v.task_revision,v.content FROM artifact_versions v JOIN artifacts a ON a.artifact_id=v.artifact_id WHERE v.artifact_id=?`).get(id)!;
  // The public reader accepts legacy publications when their candidate receipt proves the bytes.
  f.db.prepare('INSERT INTO artifact_calls(producer_key,fingerprint,artifact_id,revision,create_time,update_time) VALUES(?,?,?,?,?,?)').run('fixture',digest({work:'turn:fixture',producer:'',taskRevision:0,value:{title:'Published',summary:'',content:'# Published',expected_revision:0}}),id,1,now,now);
  f.db.prepare('INSERT INTO artifact_publications(artifact_id,revision,context_id,content_digest,create_time,update_time) VALUES(?,1,?,?,?,?)').run(id,'fixture',publicationDigest(row),now,now);
  const copied=f.documents.saveArtifact(audience,id,1);assert.equal(copied.revision,1);assert.equal(f.db.prepare('SELECT count(*) n FROM artifact_publications WHERE artifact_id=?').get(id)!.n,1);assert.equal(artifacts.receipt(id,1).published,true);
 }finally{f.close();}
});
