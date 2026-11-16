import {CAPABILITY_ROLES,roleCapabilities} from '../src/capabilities.ts';
try{
  for(const role of CAPABILITY_ROLES)roleCapabilities(process.argv[2],role);
}catch(error){console.error(error.message);process.exitCode=1;}
