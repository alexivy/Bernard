export function createConfigLoader(instanceRoot:string):{
 root:string;instanceId:string;load:()=>{version:1;root:string;project:'bernard';channel:'webchat:bernard';broker_socket:string;ingress_token:string};
};
export function createAttachmentSubject(instanceRoot:string):()=>string|undefined;
export function createAttachmentAuthority(instanceRoot:string):()=>{subject:string}|undefined;
