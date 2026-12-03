export type BeemResponseOutcome={outcome:"accepted"|"rejected"|"ambiguous";requestId:string|null};
const idFrom=(raw:Record<string,unknown>):string|null=>{
 const nested=raw.data&&typeof raw.data==="object"&&!Array.isArray(raw.data)?raw.data as Record<string,unknown>:null;
 const candidate=raw.request_id??raw.requestId??raw.message_id??nested?.request_id??nested?.requestId??nested?.message_id;
 if(typeof candidate!=="string"&&typeof candidate!=="number")return null;
 const id=String(candidate).trim();return id.length>0&&id.length<=200?id:null;
};
/** Conservative transport classification. `accepted` is provider acceptance, never handset delivery. */
export function classifyBeemResponse(status:number,text:string):BeemResponseOutcome{
 let raw:Record<string,unknown>|null=null;
 try{const parsed=text?JSON.parse(text):null;if(parsed&&typeof parsed==="object"&&!Array.isArray(parsed))raw=parsed as Record<string,unknown>;}catch{raw=null;}
 if(status>=500||status===408)return{outcome:"ambiguous",requestId:idFrom(raw??{})};
 if(status<200||status>=300)return{outcome:"rejected",requestId:idFrom(raw??{})};
 const requestId=idFrom(raw??{});
 return requestId?{outcome:"accepted",requestId}:{outcome:"ambiguous",requestId:null};
}
