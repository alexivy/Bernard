import test from 'node:test';
import assert from 'node:assert/strict';
import {roleModel} from '../runtime/model-roles.ts';

test('Pi role model accepts an exact frozen runtime selection without fallback',()=>{
 const calls:string[]=[];
 const runtime={getModel(provider:string,id:string){calls.push(provider+'/'+id);return provider==='frozen-provider'&&id==='frozen-model'?{provider,id}:undefined;}};
 const settings={bernardModels:{branch:'legacy-provider/legacy-model'},defaultProvider:'legacy-provider',defaultModel:'legacy-model'};
 assert.deepEqual(roleModel(runtime as any,settings,'branch','frozen-provider/frozen-model'),{provider:'frozen-provider',id:'frozen-model'});
 assert.deepEqual(calls,['frozen-provider/frozen-model']);
 assert.throws(()=>roleModel(runtime as any,settings,'branch','missing-provider/missing-model'),/missing-provider\/missing-model/);
 assert.deepEqual(calls,['frozen-provider/frozen-model','missing-provider/missing-model']);
});
