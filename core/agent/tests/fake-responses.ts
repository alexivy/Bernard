import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

export type Payload = { model: string; input: Record<string, unknown>[]; tools?: { name: string }[]; [key: string]: unknown };
export type Reply = { text?: string; tool?: { name: string; namespace?:string; args: Record<string, unknown> }; toolSearch?: { query:string; limit?:number }; delay?: number; inputTokens?:number };
/** Synthetic Router models submit through the actual tool and then acknowledge its receipt. */
export function routeReply(payload:Payload,plan:Record<string,unknown>):Reply{
  const calls=new Set(payload.input.filter(item=>item.type==='function_call'&&item.name==='tada_route').map(item=>item.call_id));
  const result=payload.input.findLast(item=>item.type==='function_call_output'&&calls.has(item.call_id));
  if(result){
    if(!JSON.stringify(result.output).includes('accepted'))throw Error('Synthetic route unexpectedly rejected: '+JSON.stringify(result.output));
    return {text:'路由计划已由工具受理。'};
  }
  return {tool:{name:'tada_route',args:plan}};
}
export async function fakeResponses(reply: (payload: Payload, index: number) => Reply | Promise<Reply>) {
  const requests: Payload[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString()) as Payload;
    const index = requests.push(payload) - 1;
    try {
      const next = await reply(payload, index);
      if (next.delay) await new Promise(r => setTimeout(r, next.delay));
      send(res, next, index);
    } catch (error) { res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: String(error) } })); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No address");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests,
    async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); } };
}
function send(res: ServerResponse, reply: Reply, index: number) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const event = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const id = `resp_${randomUUID().replaceAll("-", "")}`;
  const reasoning = { type: "reasoning", id: `rs_${index}`, encrypted_content: `encrypted-${index}`, summary: [] };
  const output = reply.toolSearch ? { type: 'tool_search_call', id: `ts_${index}`, call_id: `call_${index}`, execution: 'client', arguments: reply.toolSearch, status: 'completed' } : reply.tool ? { type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name: reply.tool.name,
    arguments: JSON.stringify(reply.tool.args), ...(reply.tool.namespace?{namespace:reply.tool.namespace}:{}), status: "completed" } : {
    type: "message", id: `msg_${index}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text || "完成", annotations: [] }],
  };
  event("response.created", { response: { id, status: "in_progress" } });
  event("response.output_item.added", { output_index: 0, item: reasoning });
  event("response.output_item.done", { output_index: 0, item: reasoning });
  event("response.output_item.added", { output_index: 1, item: { ...output, ...(reply.toolSearch ? { arguments: {} } : reply.tool ? { arguments: "" } : { content: [] }) } });
  if (reply.tool) event("response.function_call_arguments.done", { output_index: 1, arguments: output.arguments });
  else if (!reply.toolSearch) event("response.output_text.delta", { output_index: 1, content_index: 0, delta: reply.text || "完成" });
  event("response.output_item.done", { output_index: 1, item: output });
  const outputs:Record<string,unknown>[]=[reasoning,output];
  if((reply.tool||reply.toolSearch)&&reply.text){
    const message={type:'message',id:`partial_${index}`,role:'assistant',status:'completed',content:[{type:'output_text',text:reply.text,annotations:[]}]};
    event('response.output_item.added',{output_index:2,item:{...message,content:[]}});
    event('response.output_text.delta',{output_index:2,content_index:0,delta:reply.text});
    event('response.output_item.done',{output_index:2,item:message});outputs.push(message);
  }
  event("response.completed", { response: { id, status: "completed", output: outputs, usage: {
    input_tokens: reply.inputTokens??120, output_tokens: 30, total_tokens:(reply.inputTokens??120)+30, input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 5 },
  } } });
  res.end();
}
