import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeInput, prepareRequest } from '../lib/long-session.mjs';
import { decodeArchive } from '../lib/archive.mjs';
import { toolHistory, imageToolHistory, imageBlock } from './fixtures.mjs';

const unpack = input => input.flatMap(item => decodeArchive(item) || [item]);
const resultFor = (body,id='call_0') => body.input.find(x=>x.type==='function_call_output'&&x.call_id===id);
const callFor = (body,id='call_0') => body.input.find(x=>x.type==='function_call'&&x.call_id===id);
const contains = (input,block) => input.some(x=>x.content?.includes?.(block)||x.output?.includes?.(block));

for (const n of [94,95,96,99,100,189,300]) test(n+' 段带图片与Goal仍按阈值处理并可完整还原',()=>{
  const body=imageToolHistory(n), before=structuredClone(body), out=prepareRequest(body);
  if(n===94) assert.equal(out.report.reason,'below_threshold');
  else {
    assert.ok(out.report.applied);assert.equal(out.report.afterRuns,n-Math.floor((n-1)/94)*94);
    assert.deepEqual(unpack(out.body.input),before.input);
    for(const item of body.input) if(Array.isArray(item.output)) for(const block of item.output) assert.ok(contains(out.body.input,block));
  }
  assert.deepEqual(body,before);
});

test('旧图片调用和结果可归档，图片保持真实原生块而不塞进JSON字符串',()=>{
  const body=imageToolHistory(100), out=prepareRequest(body);
  for(const id of ['call_0','call_3']) {
    const result=resultFor(body,id), image=result.output[0];
    assert.equal(out.body.input.includes(callFor(body,id)),false);
    assert.ok(contains(out.body.input,image));
    const archive=out.body.input.find(x=>decodeArchive(x)?.some(y=>y.call_id===id));
    assert.ok(archive);assert.equal(archive.content[0].text.includes(image.image_url),false);
    assert.deepEqual(decodeArchive(archive).find(x=>x.type==='function_call_output'&&x.call_id===id),result);
  }
});

for(const custom of [false,true]) test((custom?'自定义':'函数')+'工具图文、文件、音频和所有扩展字段完整往返',()=>{
  const body=toolHistory(100), result=resultFor(body), at=body.input.indexOf(callFor(body));
  if(custom){body.input[at]={type:'custom_tool_call',call_id:'call_0',name:'show',input:' 原始输入 '};result.type='custom_tool_call_output';}
  const blocks=[{type:'input_text',text:'合成说明',extra:{keep:true}},imageBlock(),
    {type:'input_file',file_id:'file_synthetic',extra:1},{type:'input_audio',input_audio:{data:'T0s=',format:'wav'}}];
  result.output=blocks;result.extra={retained:true};
  const out=prepareRequest(body);assert.ok(out.report.applied);
  for(const block of blocks.slice(1)) assert.ok(contains(out.body.input,block));
  assert.deepEqual(unpack(out.body.input),body.input);
});

test('多媒体结果跨批次迟到时调用与结果保留原生，完成后不重写已形成前缀',()=>{
  const body=toolHistory(100), output=resultFor(body), call=callFor(body);
  body.input.splice(body.input.indexOf(output),1);const before=prepareRequest(body);
  output.output=[imageBlock()];body.input.push(output);const out=prepareRequest(body);
  assert.ok(out.body.input.includes(call));assert.equal(out.body.input.at(-1),output);
  assert.deepEqual(out.body.input.slice(0,before.body.input.length),before.body.input);
  assert.deepEqual(unpack(out.body.input),body.input);
});

test('当前后缀的图片工具链保持原生，不提取当前状态',()=>{
  const body=toolHistory(100), output=resultFor(body,'call_99');output.output=[imageBlock()];
  const out=prepareRequest(body);assert.ok(out.body.input.includes(output));assert.ok(out.body.input.includes(callFor(body,'call_99')));
});

test('不透明结果保留整个调用段、并行调用与结果，不因不识别内容旁路整单',()=>{
  const body=toolHistory(100), call=callFor(body), output=resultFor(body);output.output=[{type:'future_video',data:'opaque'}];
  const at=body.input.indexOf(call), parallel={type:'function_call',call_id:'parallel',name:'echo',arguments:'{}'};
  const answer={type:'function_call_output',call_id:'parallel',output:'ok'};
  body.input.splice(at+1,0,parallel);body.input.splice(at+3,0,answer);
  const out=prepareRequest(body);assert.ok(out.report.applied);
  for(const item of [call,output,parallel,answer]) assert.ok(out.body.input.includes(item));
  assert.deepEqual(unpack(out.body.input),body.input);
});

test('非法结果与孤立图片不伪造配对，问题本身原样保留且其他历史继续归档',()=>{
  for(const output of [null,{},['bad'],[{type:'input_text',text:null}]]){
    const body=toolHistory(100), result=resultFor(body);result.output=output;
    const out=prepareRequest(body);assert.ok(out.body.input.includes(result));assert.ok(out.body.input.includes(callFor(body)));
    assert.equal(out.report.issueCounts.non_text_tool_output,1);assert.deepEqual(unpack(out.body.input),body.input);
  }
  const body=toolHistory(100), orphan={type:'function_call_output',call_id:'absent',output:[imageBlock()]};body.input.push(orphan);
  const out=prepareRequest(body);assert.ok(out.body.input.includes(orphan));assert.equal(out.report.issueCounts.unpaired_tool_result,1);
});

test('所有轮次都有图片也能连续多批归档，原生段数不再累积至100',()=>{
  for(const n of [95,100,189,200,300,1000]){
    const body=toolHistory(n);for(const row of body.input)if(row.type==='function_call_output')row.output=[imageBlock()];
    const out=prepareRequest(body);assert.ok(out.report.applied);assert.ok(out.report.afterRuns<95);
    assert.equal(analyzeInput(out.body.input).pending,0);assert.deepEqual(unpack(out.body.input),body.input);
    assert.equal(out.body.input.flatMap(x=>Array.isArray(x.content)?x.content:[]).filter(x=>x.type==='input_image').length,94*Math.floor((n-1)/94));
  }
});

test('图片批次追加的前缀固定、幂等，1.5MB媒体不经过JSON二次转义',()=>{
  const body=imageToolHistory(100), output=resultFor(body);output.output[0].image_url='data:image/png;base64,'+'A'.repeat(1500000);
  const out=prepareRequest(body), again=prepareRequest({...body,input:body.input.concat({role:'assistant',content:'继续'})});
  assert.ok(out.report.applied);assert.ok(JSON.stringify(out.body.input).length<2000000);
  assert.deepEqual(out.body.input.slice(0,-12),again.body.input.slice(0,out.body.input.length-12));
  assert.equal(prepareRequest(out.body).report.reason,'below_threshold');assert.deepEqual(unpack(out.body.input),body.input);
});
