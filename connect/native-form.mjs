import Ajv from 'ajv';
import addFormats from 'ajv-formats';

const ajv=addFormats(new Ajv({strict:true,validateFormats:true,allErrors:false,addUsedSchema:false}));
// MCP's legacy titled enums use this display annotation; enum still validates
// the submitted value. No unknown validation keyword is silently ignored.
ajv.addKeyword({keyword:'enumNames',schemaType:'array',valid:true});

/** Validate a native elicitation form without coercing values or fetching refs. */
export function validateNativeFormContent(content,schema){
  const invalid=()=>{throw Error('native_form_answer_invalid');};
  if(schema?.type!=='object'||!schema.properties||!content||typeof content!=='object'||Array.isArray(content))invalid();
  // Elicitation answers contain only fields explicitly presented to the user.
  for(const name of Object.keys(content))if(!Object.hasOwn(schema.properties,name))invalid();
  try{const validate=ajv.compile(schema);if(validate.$async||!validate(content))invalid();}catch{invalid();}
  return content;
}
