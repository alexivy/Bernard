export type NavigationGuardState={dirty:boolean;documentReceipt:{requestId:string;status:string}|null;unsettledSend:{requestId:string;receiptStatus:string}|null};
export function navigationBlockReason(state?:Partial<NavigationGuardState>):string|null;
export function runNavigation(state:Partial<NavigationGuardState>,commit:()=>void):boolean;
