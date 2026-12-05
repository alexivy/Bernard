export const DEFAULT_INSTANCE_NAME='Hybrid Super Agent';
export const INSTANCE_NAME_MAX_LENGTH=80;

export function normalizeInstanceName(value,{missingDefault=true}={}){
  if(value===undefined&&missingDefault)return DEFAULT_INSTANCE_NAME;
  if(typeof value!=='string'||!value.isWellFormed())throw Error('invalid instance name');
  if(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))throw Error('invalid instance name');
  const name=value.trim();
  if(!name||Array.from(name).length>INSTANCE_NAME_MAX_LENGTH)throw Error('invalid instance name');
  return name;
}

export function javascriptLiteral(value){
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,char=>`\\u${char.codePointAt(0).toString(16).padStart(4,'0')}`);
}
