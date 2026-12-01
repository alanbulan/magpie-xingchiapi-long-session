import { createReadStream,readFileSync,writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { prepareRequest,analyzeInput } from '../lib/long-session.mjs';
import { decodeArchive } from '../lib/archive.mjs';

// scope只在本机：[{path,bytes,agentPath?}]。bytes固定快照上界，避免活动会话改变样本。
// 不记录路径、会话ID、正文、工具参数或媒体。绝不写回客户端日志。
export async function replayHistory(scope,{prepare=prepareRequest}={}) {
  const anchors=new Set([90,94,95,96,97,98,99,100,101,102,186,187,188,189,190,200,300]);
  const report={evidence:'本地客户端有效窗口只读重建，不是最终HTTP抓包',files:[],items:0,checkpoints:0,highRisk:0,reasons:{},highRiskReasons:{},irreversible:0,parseErrors:0,maxCharacters:0,maxAfterRuns:0};
  const bump=(map,k)=>map[k]=(map[k]||0)+1;
  for(let f=0;f<scope.length;f++){
    const source=scope[f];if(!Number.isSafeInteger(source.bytes)||source.bytes<1)throw Error('scope必须提供正整数bytes快照');
    let input=[],runs=0,previous=false,selected=new Map();
    const row={label:f+1,subagent:!!source.agentPath,windows:0,checkpoints:0,highRiskReasons:{},maxCharacters:0};
    function append(item){
      input.push(item);report.items++;
      const info=analyzeInput([item]).info[0];if(info.assistant&&!previous)runs++;previous=info.assistant;
      if(anchors.has(runs))selected.set(runs,input.length);
    }
    function close(){
      if(!input.length)return;row.windows++;selected.set('final',input.length);
      for(const length of [...new Set(selected.values())].sort((a,b)=>a-b)){
        const body={input:input.slice(0,length),stream:true};
        const before=analyzeInput(body.input).runStarts.length;
        const result=prepare(body),reason=result.report.reason,characters=JSON.stringify(body.input).length;
        report.checkpoints++;row.checkpoints++;bump(report.reasons,reason);
        row.maxCharacters=Math.max(row.maxCharacters,characters);report.maxCharacters=Math.max(report.maxCharacters,characters);
        if(before>=95){report.highRisk++;bump(report.highRiskReasons,reason);bump(row.highRiskReasons,reason);}
        if(result.body){
          if(!isDeepStrictEqual(result.body.input.flatMap(x=>decodeArchive(x)||[x]),body.input))report.irreversible++;
          report.maxAfterRuns=Math.max(report.maxAfterRuns,analyzeInput(result.body.input).runStarts.length);
        }
      }
    }
    const lines=createInterface({input:createReadStream(source.path,{end:source.bytes-1}),crlfDelay:Infinity});
    for await(const line of lines){
      let event;try{event=JSON.parse(line);}catch{report.parseErrors++;continue;}
      if(event.type==='compacted'&&Array.isArray(event.payload?.replacement_history)){
        close();input=[];runs=0;previous=false;selected=new Map();for(const item of event.payload.replacement_history)append(item);
      }else if(event.type==='response_item')append(event.payload);
    }
    close();report.files.push(row);
  }
  report.passed=report.irreversible===0&&report.parseErrors===0&&report.highRiskReasons.archived===report.highRisk;
  return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [scopePath,outputPath]=process.argv.slice(2);if(!scopePath||!outputPath)throw Error('用法：node scripts/replay-history.mjs 本机scope.json 脱敏结果.json');
  const report=await replayHistory(JSON.parse(readFileSync(scopePath,'utf8')));
  writeFileSync(outputPath,JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify({...report,files:report.files.length}));
  if(!report.passed)process.exitCode=1;
}
