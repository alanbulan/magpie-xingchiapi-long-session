import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { textHistory,toolHistory,goalContextOutput } from '../test/fixtures.mjs';
import { prepareRequest } from '../lib/long-session.mjs';

function png(rgb){
  const crc=bytes=>{let n=0xffffffff;for(const byte of bytes){n^=byte;for(let b=0;b<8;b++)n=n&1?(n>>>1)^0xedb88320:n>>>1;}return(n^0xffffffff)>>>0;};
  const chunk=(type,data)=>{const name=Buffer.from(type),out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length);name.copy(out,4);data.copy(out,8);out.writeUInt32BE(crc(Buffer.concat([name,data])),data.length+8);return out;};
  const head=Buffer.alloc(13);head.writeUInt32BE(32,0);head.writeUInt32BE(32,4);head[8]=8;head[9]=2;
  const scan=Buffer.alloc(32*97);for(let y=0;y<32;y++)for(let x=0;x<32;x++)for(let c=0;c<3;c++)scan[y*97+1+x*3+c]=rgb[c];
  return'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',head),chunk('IDAT',deflateSync(scan)),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}
export function integrationCases(){
  const cases=[];
  for(const n of [94,95,96,99,100]){
    const body=textHistory(n);body.input.splice(1,0,goalContextOutput(),{type:'additional_tools',role:'developer',tools:[]});
    cases.push({name:'阈值'+n+'段含Goal与工具控制',body,expected:'XINGCHI_HISTORY_MARKER_3071'});
  }
  const overflow=toolHistory(187);overflow.input.unshift({type:'function_call',call_id:'pending_parent',name:'spawn_agent',arguments:'{}'});
  overflow.input[1].content+=' 验证码 XINGCHI_OVERFLOW_6149。';overflow.tool_choice='none';
  overflow.input[overflow.input.length-1]={role:'user',content:'只回复最早的验证码。'};
  cases.push({name:'父级未闭合调用的下一批临界点',body:overflow,expected:'XINGCHI_OVERFLOW_6149'});
  const media=toolHistory(100);const red=png([255,0,0]),blue=png([0,0,255]);
  for(const item of media.input)if(item.type==='function_call_output')item.output=[{type:'input_image',detail:'low',image_url:item.call_id==='call_0'?red:blue}];
  media.tool_choice='none';media.input[media.input.length-1]={role:'user',content:'最早一张历史图片的背景主要是什么颜色？只回复RED或BLUE。'};
  cases.push({name:'100轮均有图片且识别最早图片',body:media,expected:'RED'});
  const large=textHistory(100,' '.repeat(54500));cases.push({name:'约550万字符实际宿主往返',body:large,expected:'XINGCHI_HISTORY_MARKER_3071'});
  const write=toolHistory(100);write.tools=[{type:'function',name:'write',description:'仅合成参数验收，不写任何文件',parameters:{type:'object',properties:{file_path:{type:'string'},content:{type:'string'}},required:['file_path','content'],additionalProperties:false},strict:true}];
  write.tool_choice={type:'function',name:'write'};write.input[write.input.length-1]={role:'user',content:'调用write，file_path为synthetic.txt，content为XINGCHI_WRITE_6149。工具只校验参数，不会写文件。'};
  cases.push({name:'工具必填参数完整性',body:write,tool:true,expected:'XINGCHI_WRITE_6149'});
  return cases;
}
export async function readSSE(response){
  const decoder=new TextDecoder();let raw='',firstDeltaMs=null;const started=performance.now();
  for await(const bytes of response.body){raw+=decoder.decode(bytes,{stream:true});if(firstDeltaMs===null&&/response\.(output_text|function_call_arguments)\.delta/.test(raw))firstDeltaMs=Math.round(performance.now()-started);if(raw.length>5000000)throw Error('response_limit');}
  raw+=decoder.decode();
  const sse=response.headers.get('content-type')?.includes('text/event-stream')||false;
  const events=sse?raw.replace(/\r\n/g,'\n').split('\n\n').map(frame=>frame.split('\n').filter(x=>x.startsWith('data:')).map(x=>x.slice(5).trimStart()).join('\n')).filter(x=>x&&x!=='[DONE]').map(x=>JSON.parse(x)):[JSON.parse(raw)];
  const failed=events.find(x=>x.error||['error','response.failed','response.incomplete'].includes(x.type));
  const completed=events.filter(x=>x.type==='response.completed'),data=completed.at(-1)?.response;
  const code=failed?.error?.code||failed?.response?.error?.code||failed?.code||failed?.error?.type||failed?.type;
  return{data,summary:{sse,completedEvents:completed.length,deltas:events.filter(x=>['response.output_text.delta','response.function_call_arguments.delta'].includes(x.type)).length,firstDeltaMs,errorCode:code?(/^[\w.-]{1,80}$/.test(code)?code:'upstream_error'):null}};
}
export async function probeIntegration({baseUrl,apiKey,model='xingchiapi/gpt-6.1-sol',prepare=false,onResult=()=>{},fetchImpl=fetch}){
  if(!baseUrl||!apiKey)throw Error('必须明确测试地址和密钥');
  const url=new URL(baseUrl.replace(/\/$/,'')+'/responses');if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('测试地址无效');
  const report={mode:prepare?'candidate_prepared':'installed_raw',endpoint:url.pathname,stream:true,systemToolExecutions:0,rows:[],passed:false};
  async function ask(c){
    const original={...c.body,model,stream:true,max_output_tokens:1024,reasoning:{effort:'low'}};
    const candidate=prepareRequest(original),body=prepare?candidate.body||original:original;
    const row={name:c.name,clientSideArchive:prepare,inputCharacters:JSON.stringify(original.input).length,localSourceDiagnostic:candidate.report};
    let data;try{
      const start=performance.now(),response=await fetchImpl(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(150000),headers:{authorization:'Bearer '+apiKey,'content-type':'application/json','user-agent':'codex_cli_rs/0.172.0'},body:JSON.stringify(body)});
      const result=await readSSE(response);data=result.data;Object.assign(row,result.summary,{http:response.status,elapsedMs:Math.round(performance.now()-start)});
      const text=(data?.output||[]).flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join('').trim();
      if(c.tool){const calls=(data?.output||[]).filter(x=>x.type==='function_call');row.contentCorrect=calls.length===1&&calls[0].name==='write'&&JSON.parse(calls[0].arguments).file_path==='synthetic.txt'&&JSON.parse(calls[0].arguments).content===c.expected;}
      else row.contentCorrect=text===c.expected;
      row.pass=response.ok&&row.sse&&!row.errorCode&&row.completedEvents===1&&data?.status==='completed'&&row.deltas>0&&row.contentCorrect;
      if(data?.usage){const {attribution,...usage}=data.usage;row.usage=usage;}
    }catch(error){row.pass=false;row.transportError=error.name==='TimeoutError'?'timeout':'request_or_protocol_error';}
    report.rows.push(row);await onResult(row);return data;
  }
  for(const c of integrationCases()){
    const data=await ask(c);if(!report.rows.at(-1).pass)return report;
    if(c.tool){
      const call=data.output.find(x=>x.type==='function_call');
      await ask({name:'完整响应和工具结果回传',expected:c.expected,body:{...c.body,tool_choice:'none',input:c.body.input.concat(data.output,{type:'function_call_output',call_id:call.call_id,output:c.expected},{role:'user',content:'只回复刚才工具返回的完整字符串。'})}});
      if(!report.rows.at(-1).pass)return report;
    }
  }
  report.passed=report.rows.length===10&&report.rows.every(x=>x.pass);return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const report=await probeIntegration({baseUrl:process.env.XINGCHI_BASE_URL,apiKey:process.env.XINGCHI_API_KEY,prepare:process.argv.includes('--prepare'),onResult:row=>console.error(JSON.stringify(row))});
  console.log(JSON.stringify(report,null,2));if(!report.passed)process.exitCode=1;
}
