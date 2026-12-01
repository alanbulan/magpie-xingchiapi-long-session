import test from 'node:test';
import assert from 'node:assert/strict';
import { integrationCases,probeIntegration,readSSE } from '../scripts/probe-integration.mjs';
import { decodeArchive } from '../lib/archive.mjs';
import { replayHistory } from '../scripts/replay-history.mjs';
import { mkdtempSync,writeFileSync,statSync,appendFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { textHistory } from './fixtures.mjs';

test('全链路脚本默认发送原始完整历史，不让脚本内预归档冒充安装验收',async()=>{
  const requests=[];let index=0;
  const report=await probeIntegration({baseUrl:'http://127.0.0.1:1/backend-api/codex',apiKey:'synthetic',fetchImpl:async(url,options)=>{
    assert.equal(url.pathname,'/backend-api/codex/responses');const body=JSON.parse(options.body);requests.push(body);assert.equal(body.stream,true);assert.equal(body.input.some(x=>decodeArchive(x)),false);
    let output;
    if(index===8)output=[{type:'function_call',name:'write',call_id:'synthetic_live',arguments:'{"file_path":"synthetic.txt","content":"XINGCHI_WRITE_6149"}'}];
    else output=[{type:'message',role:'assistant',content:[{type:'output_text',text:index===5?'XINGCHI_OVERFLOW_6149':index===6?'RED':index===9?'XINGCHI_WRITE_6149':'XINGCHI_HISTORY_MARKER_3071'}]}];
    index++;
    return new Response('data: {"type":"response.output_text.delta","delta":"合成"}\n\ndata: '+JSON.stringify({type:'response.completed',response:{status:'completed',output}})+'\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  assert.equal(report.passed,true);assert.equal(requests.length,10);assert.ok(requests[7].input.length>190);
  assert.ok(requests[9].input.some(x=>x.type==='function_call_output'&&x.call_id==='synthetic_live'));
});

test('媒体验收包含100个原生图片输出，阈值包含完整94/95/96/99/100',()=>{
  const cases=integrationCases();assert.equal(cases.length,9);assert.deepEqual(cases.slice(0,5).map(x=>Number(x.name.match(/\d+/)[0])),[94,95,96,99,100]);
  assert.equal(cases[6].body.input.filter(x=>Array.isArray(x.output)&&x.output[0]?.type==='input_image').length,100);
  assert.ok(JSON.stringify(cases[7].body.input).length>5400000);
});

test('SSE跨字节、CRLF和注释正确解析，incomplete不能算成功',async()=>{
  const raw=': keep-alive\r\n\r\ndata: {"type":"response.output_text.delta","delta":"中"}\r\n\r\ndata: {"type":"response.incomplete","response":{"error":{"code":"limit"}}}\r\n\r\n';
  const bytes=new TextEncoder().encode(raw),stream=new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=3)c.enqueue(bytes.slice(i,i+3));c.close();}});
  const out=await readSSE(new Response(stream,{headers:{'content-type':'text/event-stream'}}));assert.equal(out.summary.errorCode,'limit');assert.equal(out.summary.completedEvents,0);assert.equal(out.summary.deltas,1);
});

test('日志回放遇compacted使用replacement_history重置，固定快照不读后来追加内容',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'xingchi-replay-'));try{
    const file=join(dir,'synthetic.jsonl'),lines=[];
    for(const item of textHistory(100).input)lines.push(JSON.stringify({type:'response_item',payload:item}));
    lines.push(JSON.stringify({type:'compacted',payload:{replacement_history:textHistory(2).input}}));
    writeFileSync(file,lines.join('\n')+'\n');const bytes=statSync(file).size;
    appendFileSync(file,JSON.stringify({type:'response_item',payload:{type:'secret_future'}})+'\n');
    const out=await replayHistory([{path:file,bytes}]);assert.ok(out.passed);assert.equal(out.files[0].windows,2);assert.ok(out.highRisk>0);assert.equal(out.parseErrors,0);assert.equal(JSON.stringify(out).includes(dir),false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
