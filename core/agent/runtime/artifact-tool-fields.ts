import {Type,type TSchema} from 'typebox';
import {ARTIFACT_ID,ARTIFACT_LIMITS} from './artifact-reader.mjs';
import {HTML_BASE64_LIMIT,HTML_LIMITS} from './artifact-html.mjs';

const closed={additionalProperties:false};
const optional=<T extends TSchema>(field:T)=>Type.Optional(Type.Union([field,Type.Null()]));
const id=Type.String({pattern:ARTIFACT_ID.source});
const revision=Type.Integer({minimum:1});
const work=optional(Type.String({minLength:1,maxLength:1024}));
const path=Type.String({minLength:1,maxLength:HTML_LIMITS.path});
const content=Type.String({minLength:1,maxLength:ARTIFACT_LIMITS.content});
const sourcePath=Type.String({minLength:1,maxLength:4096});
const save={op:Type.Literal('save'),artifact_id:optional(id),expected_revision:optional(Type.Integer({minimum:0})),work_ref:work,
 title:Type.String({minLength:1,maxLength:ARTIFACT_LIMITS.title}),summary:Type.String({maxLength:ARTIFACT_LIMITS.summary})};
const html={...save,format:Type.Literal('html'),entry:optional(path)};
const files=Type.Array(Type.Union([
 Type.Object({path,content:Type.String({maxLength:HTML_LIMITS.bytes})},closed),
 Type.Object({path,base64:Type.String({maxLength:HTML_BASE64_LIMIT})},closed),
 Type.Object({path,source_path:sourcePath},closed),
]),{minItems:1,maxItems:HTML_LIMITS.files});

// Responses 要求工具参数的根是对象，按操作区分的联合放在 request 内。
export const MAIN_ARTIFACT_PARAMETERS=Type.Object({request:Type.Union([
 Type.Object({...save,format:optional(Type.Literal('markdown')),content},closed),
 Type.Object({...save,format:optional(Type.Literal('markdown')),source_path:sourcePath},closed),
 Type.Object({...html,content},closed),Type.Object({...html,source_path:sourcePath},closed),Type.Object({...html,files},closed),
 Type.Object({op:Type.Literal('read'),artifact_id:id,revision:optional(revision),path:optional(path)},closed),
 Type.Object({op:Type.Literal('list'),work_ref:work,q:optional(Type.String({maxLength:ARTIFACT_LIMITS.query})),limit:optional(Type.Integer({minimum:1,maximum:ARTIFACT_LIMITS.list})),cursor:optional(Type.String({maxLength:512}))},closed),
 Type.Object({op:Type.Literal('materialize'),artifact_id:id,revision:optional(revision)},closed),
])},closed);

export const ARTIFACT_CONTENT_FIELDS={
 content:Type.Optional(Type.String({minLength:1,maxLength:ARTIFACT_LIMITS.content})),
 source_path:Type.Optional(sourcePath),
 format:Type.Optional(Type.Union([Type.Literal('markdown'),Type.Literal('html')])),
 entry:Type.Optional(Type.String({maxLength:HTML_LIMITS.path})),
 files:Type.Optional(Type.Array(Type.Object({path:Type.String({maxLength:HTML_LIMITS.path}),
  content:Type.Optional(Type.String({maxLength:HTML_LIMITS.bytes})),base64:Type.Optional(Type.String({maxLength:HTML_BASE64_LIMIT})),source_path:Type.Optional(sourcePath)
 },{additionalProperties:false}),{maxItems:HTML_LIMITS.files})),
};
