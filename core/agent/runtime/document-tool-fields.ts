import {Type} from 'typebox';
import {DOCUMENT_ID} from './document-markdown.ts';

export const MAIN_DOCUMENT_PARAMETERS=Type.Object({request:Type.Object({
 op:Type.Literal('read'),asset_id:Type.Optional(Type.Union([Type.String({pattern:DOCUMENT_ID.source}),Type.Null()])),
},{additionalProperties:false})},{additionalProperties:false});
