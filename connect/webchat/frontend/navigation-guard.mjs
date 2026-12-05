export function navigationBlockReason({dirty=false,documentReceipt=null,unsettledSend=null}={}){
 if(documentReceipt&&!['committed','rejected'].includes(documentReceipt.status))return `document:${documentReceipt.requestId}`;
 if(unsettledSend&&!['committed','rejected'].includes(unsettledSend.receiptStatus))return `message:${unsettledSend.requestId}`;
 return dirty?'dirty':null;
}
export function runNavigation(state,commit){if(navigationBlockReason(state)!==null)return false;commit();return true;}
