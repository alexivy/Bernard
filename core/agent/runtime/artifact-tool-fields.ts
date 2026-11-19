import {Type} from 'typebox';
import {ARTIFACT_LIMITS} from './artifact-reader.mjs';
import {HTML_BASE64_LIMIT,HTML_LIMITS} from './artifact-html.mjs';

export const ARTIFACT_CONTENT_FIELDS={
 content:Type.Optional(Type.String({minLength:1,maxLength:ARTIFACT_LIMITS.content})),
 format:Type.Optional(Type.Union([Type.Literal('markdown'),Type.Literal('html')])),
 entry:Type.Optional(Type.String({maxLength:HTML_LIMITS.path})),
 files:Type.Optional(Type.Array(Type.Object({path:Type.String({maxLength:HTML_LIMITS.path}),
  content:Type.Optional(Type.String({maxLength:HTML_LIMITS.bytes})),base64:Type.Optional(Type.String({maxLength:HTML_BASE64_LIMIT}))
 },{additionalProperties:false}),{maxItems:HTML_LIMITS.files})),
};
