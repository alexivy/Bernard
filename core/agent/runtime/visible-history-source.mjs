/** [CC] Fixed-source metadata only; the parent may stat identity but never read chat payloads. */
import {lstatSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {fail} from './visible-history-protocol.mjs';
export function sourceIdentity(root){
 for(const part of ['', '.bernard','.bernard/agent']){
  const path=join(root,part),s=lstatSync(path);
  if(s.isSymbolicLink()||!s.isDirectory()||realpathSync(path)!==path)fail('unsafe_source');
 }
 const path=join(root,'.bernard/agent/tasks.sqlite'),s=lstatSync(path);
 if(s.isSymbolicLink()||!s.isFile()||s.nlink!==1||realpathSync(path)!==path)fail('unsafe_source');
 for(const suffix of ['-wal','-shm'])try{const s=lstatSync(path+suffix);if(s.isSymbolicLink()||!s.isFile()||s.nlink!==1)fail('unsafe_source');}catch(e){if(e.code!=='ENOENT')throw e;}
 return JSON.stringify([path,s.dev,s.ino,s.birthtimeMs]);
}
// [CC] EXPLAIN must show no payload column in enumeration, and LENGTHARG/TYPEOFARG on octet_length.
export const HISTORY_SQL=Object.freeze({
 enumerate:'SELECT rowid AS rid,route,created FROM main_turns WHERE rowid<=? ORDER BY rowid DESC LIMIT 1',
 header:'SELECT id,kind,status,approved,typeof(approved) AS approved_type,octet_length(payload) AS raw_bytes FROM main_turns WHERE rowid=?',
 payload:'SELECT payload FROM main_turns WHERE rowid=? AND octet_length(payload)<=?'
});
