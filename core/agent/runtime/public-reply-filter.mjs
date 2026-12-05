const registered=new WeakSet();

// 历史审阅记录可能把静默控制行和后续内部文字一起误记为已批准正文。
export function withheldReply(kind,text,version){
  if(version===1)return false;
  if(kind!=='review'&&kind!=='scheduled'||typeof text!=='string')return false;
  return /^NO_REPLY(?:\s|$)/u.test(text.trimStart());
}

export function registerPublicReplyFilter(db){
  if(registered.has(db))return;
  db.function('bernard_withheld_reply',{deterministic:true},(kind,text,version)=>Number(withheldReply(kind,text,version)));
  registered.add(db);
}
