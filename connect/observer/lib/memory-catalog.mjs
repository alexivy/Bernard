import {realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createMemoryCatalog as createReadonlyMemoryCatalog} from '@bernard/mem/catalog';

const failure = (code,message,status=503) => Object.assign(new Error(message),{code,status});
const missingNotice = '当前实例尚未生成 Bernard-mem 数据库；刷新后可重新检查。';
const empty = collection => ({available:false,[collection]:[],next_cursor:null,notice:missingNotice});
const statuses = {
  CURSOR_INVALID:400,QUERY_INVALID:400,LIMIT_INVALID:400,KIND_INVALID:400,ID_INVALID:400,
  TOPICS_INVALID:400,UNSAFE_SOURCE:403,NOT_FOUND:404,SOURCE_CHANGED:409,CHANGED:409,
  FORMAT_INVALID:422,METADATA_LIMIT:422,
};
function observerError(error) {
  const suffix=error.code==='MEMORY_TOPICS_INVALID'?'TOPICS_INVALID':error.code?.startsWith('MEMORY_CATALOG_')?error.code.slice('MEMORY_CATALOG_'.length):null;
  return suffix?failure('OBSERVER_MEMORY_'+suffix,error.message,statuses[suffix]||503):error;
}

/** Select a trusted memory root, then adapt the common read-only API for Observer. */
export function createMemoryCatalog(instanceRoot,options={}) {
  let root;try {root=realpathSync(resolve(instanceRoot));} catch {throw failure('OBSERVER_MEMORY_NOT_CONNECTED','实例运行根不存在或不可读取。');}
  const memoryRoot=typeof options==='string'?options:options?.memoryRoot===undefined?join(root,'Bernard'):options.memoryRoot;
  let catalog;
  try {catalog=createReadonlyMemoryCatalog(memoryRoot);} catch(error){throw observerError(error);}
  function read(operation) {
    try {return operation();} catch(error){throw observerError(error);}
  }
  return {
    root,
    listDocuments(options) {
      const page=read(()=>catalog.listDocuments(options));
      if(!page)return empty('documents');
      return {available:true,...page,
        ...(page.documents.some(value=>value.topics_truncated)?{notice:'部分文档的 Topic 超过 50 项，仅展示前 50 项；条件召回仍匹配完整标签。'}:{})};
    },
    listTopics(options) {
      const page=read(()=>catalog.listTopics(options));
      return page?{available:true,...page}:empty('topics');
    },
    readDocument(id,options) {
      const page=read(()=>catalog.readDocument(id,options));
      if(!page)throw failure('OBSERVER_MEMORY_NOT_FOUND',missingNotice,404);
      return {...page,available:true};
    },
    close(){return read(()=>catalog.close());},
  };
}
