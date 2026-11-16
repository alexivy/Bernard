import type {DatabaseSync} from 'node:sqlite';
import type {IHubNode} from './ihub-topology.ts';

type Consultation={peer:IHubNode;question:string;assessment?:string};

function consultationText(text:string){
 if(typeof text!=='string'||!text.trim()||text.length>8192)throw Error('ihub_consultation_invalid_text');
 return text.trim();
}

/** One read-only peer consultation per broker team message. The question and
 * peer profile are durable before the peer runs, and an answer is immutable. */
export class IHubConsultations {
 readonly db:DatabaseSync;
 constructor(db:DatabaseSync){
  this.db=db;
  db.exec(`CREATE TABLE IF NOT EXISTS ihub_consultations(
   message_id TEXT PRIMARY KEY,
   peer TEXT NOT NULL CHECK(json_valid(peer) AND json_type(peer)='object'),
   question TEXT NOT NULL,
   assessment TEXT
  )`);
 }

 get(messageId:string):Consultation|undefined{
  const row=this.db.prepare('SELECT peer,question,assessment FROM ihub_consultations WHERE message_id=?').get(messageId);
  if(!row)return undefined;
  const {peer,question,assessment}=row;
  return {peer:JSON.parse(String(peer)),question:String(question),
   ...(assessment===null?{}:{assessment:String(assessment)})};
 }

 request(messageId:string,peer:IHubNode,question:string):Consultation{
  if(!messageId||peer.parent_id!==undefined)throw Error('ihub_consultation_invalid_request');
  question=consultationText(question);
  const pinnedPeer=JSON.stringify({id:peer.id,responsibility:peer.responsibility,prompt:peer.prompt});
  this.db.prepare(`INSERT INTO ihub_consultations(message_id,peer,question) VALUES(?,?,?)
   ON CONFLICT(message_id) DO NOTHING`).run(messageId,pinnedPeer,question);
  const request=this.get(messageId)!;
  if(request.question!==question||JSON.stringify(request.peer)!==pinnedPeer)throw Error('ihub_consultation_request_conflict');
  return request;
 }

 answer(messageId:string,assessment:string):Consultation{
  assessment=consultationText(assessment);
  this.db.prepare('UPDATE ihub_consultations SET assessment=? WHERE message_id=? AND assessment IS NULL').run(assessment,messageId);
  const request=this.get(messageId);
  if(!request)throw Error('ihub_consultation_not_found');
  if(request.assessment!==assessment)throw Error('ihub_consultation_answer_conflict');
  return request;
 }
}
