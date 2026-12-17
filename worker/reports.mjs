import { assert, HttpError, int, queryInt } from "./policy.mjs";
import { verifyDeviceRequest } from "./presence.mjs";
import { brtDay, DAILY_REPORT_LIMIT, reportPayloadHash, secondsUntilBrtMidnight, validateErrorLogs, validateMessage, validateScreenLogs, validateText } from "./report-validation.mjs";
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fields=new Set(["id","code","hash","time","signature","chain","requestId","manufacturer","model","androidVersion","androidSdk","appVersion","message","errorLogs","screenLogs"]);
const META="id,device_id,brt_day,received_at,manufacturer,model,android_version,android_sdk,app_version,app_code,message,message_graphemes,error_summary,error_lines,error_chars,screen_lines,screen_chars";
function metadataText(value,name,max){const t=validateText(value,name,max);assert(t.trim().length>0,400,`${name} inválido.`);return t;}
function summary(text){
  if(!text)return "";
  let s="";
  try{
    const obj=JSON.parse(text);const last=Array.isArray(obj?.fccErrors)&&obj.fccErrors.length?obj.fccErrors.at(-1):Array.isArray(obj?.entries)?obj.entries.at(-1):null;
    if(typeof last==="string")s=last;
    else if(last&&typeof last==="object")s=[last.source,last.message||last.kind||last.code,last.detail].filter(x=>typeof x==="string").join(" · ");
  }catch{}
  if(!s){const lines=text.split(/\r\n|\r|\n/).filter(x=>x.trim());s=lines.reverse().find(x=>/ERROR|FATAL|CRASH|Exception|fail/i.test(x))??lines[0]??"";}
  return Array.from(s.replace(/\s+/g," ").trim()).slice(0,180).join("");
}
function ack(row,duplicate=false){return {ok:true,accepted:true,duplicate,reportId:`FCC-${row.id}`,id:row.id,receivedAt:row.received_at,brtDay:row.brt_day};}
function existingResult(row,payloadHash){
  if(!row)return null;
  if(row.payload_hash!==payloadHash)throw new HttpError(409,"Identificador de relatório já usado com outro conteúdo.",undefined,"REQUEST_ID_CONFLICT");
  return ack(row,true);
}
function metadata(row){return {id:row.id,deviceId:row.device_id,brtDay:row.brt_day,receivedAt:row.received_at,manufacturer:row.manufacturer,model:row.model,androidVersion:row.android_version,androidSdk:row.android_sdk,appVersion:row.app_version,appCode:row.app_code,message:row.message,messageGraphemes:row.message_graphemes,hasErrors:row.error_chars>0,errorSummary:row.error_summary,errorLines:row.error_lines,errorChars:row.error_chars,screenLines:row.screen_lines,screenChars:row.screen_chars};}
export async function submitProblemReport(env,body,fetcher){
  assert(body&&typeof body==="object"&&!Array.isArray(body)&&Object.keys(body).every(k=>fields.has(k)),400,"Corpo inválido.");
  assert(typeof body.requestId==="string"&&REQUEST_ID_RE.test(body.requestId),400,"Identificador da requisição inválido.");
  const requestId=body.requestId.toLowerCase();
  const manufacturer=metadataText(body.manufacturer,"Fabricante",64),model=metadataText(body.model,"Modelo",64),androidVersion=metadataText(body.androidVersion,"Android",32),appVersion=metadataText(body.appVersion,"FCC",64);
  const androidSdk=int(body.androidSdk,24,100);
  const {message,graphemes}=validateMessage(body.message===undefined?"":body.message);
  const {errorLogs,lines:errorLines,chars:errorChars}=validateErrorLogs(body.errorLogs);
  const {screenLogs,lines:screenLines,chars:screenChars}=validateScreenLogs(body.screenLogs);
  assert(typeof body.signature==="string"&&body.signature.length<=256&&/^[A-Za-z0-9+/=_-]+$/.test(body.signature),400,"Assinatura inválida.");
  if(body.chain!==undefined)assert(Array.isArray(body.chain)&&body.chain.length>=2&&body.chain.length<=8&&body.chain.every(s=>typeof s==="string"&&s.length<=12000&&/^[A-Za-z0-9+/=]+$/.test(s)),400,"Atestado inválido.");
  const payloadHash=await reportPayloadHash({manufacturer,model,androidVersion,androidSdk,appVersion,message,errorLogs,screenLogs});
  const {id,code,hash}=await verifyDeviceRequest(env,body,fetcher,(identity,t)=>`fcc-report-v1:${identity}:${t}:${requestId}:${payloadHash}`);
  const db=env.DB;
  const existing=()=>db.prepare("SELECT id,received_at,brt_day,payload_hash FROM problem_reports WHERE device_id=? AND request_id=?").bind(id,requestId).first();
  const prior=existingResult(await existing(),payloadHash);if(prior)return prior;
  // The conditional insert and UNIQUE index run in one SQLite write statement.
  // No quota counter or presence update is committed separately.
  const now=Date.now(),day=brtDay(now);
  const inserted=await db.prepare(`INSERT INTO problem_reports(
    device_id,request_id,payload_hash,brt_day,received_at,manufacturer,model,android_version,android_sdk,app_version,app_code,app_hash,message,message_graphemes,error_summary,error_logs,error_lines,error_chars,screen_logs,screen_lines,screen_chars)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? FROM (SELECT 1)
    WHERE (SELECT count(*) FROM problem_reports WHERE device_id=? AND brt_day=?) < ?
    ON CONFLICT(device_id,request_id) DO NOTHING RETURNING id,received_at,brt_day`)
    .bind(id,requestId,payloadHash,day,now,manufacturer,model,androidVersion,androidSdk,appVersion,code,hash,message,graphemes,summary(errorLogs),errorLogs,errorLines,errorChars,screenLogs,screenLines,screenChars,id,day,DAILY_REPORT_LIMIT).first();
  if(inserted)return ack(inserted);
  const concurrent=existingResult(await existing(),payloadHash);if(concurrent)return concurrent;
  throw new HttpError(429,"Limite diário de 3 relatórios atingido. Tente novamente após a meia-noite (horário de Brasília).",secondsUntilBrtMidnight(now),"DAILY_LIMIT_REACHED");
}
export async function listReports(db,params=new URLSearchParams()){
  const limit=Math.min(params.has("limit")?queryInt(params.get("limit"),1):20,50),q=(params.get("q")??"").trim();assert(q.length<=120,400,"Busca muito longa.");
  const filters=['deleted_at IS NULL'],args=[];
  if(q){const p=`%${q.replace(/[\\%_]/g,c=>"\\"+c)}%`;const cols=["device_id","manufacturer","model","app_version","message","error_logs"];filters.push(`(${cols.map(c=>`${c} LIKE ? ESCAPE '\\'`).join(" OR ")})`);args.push(...cols.map(()=>p));}
  const where=f=>f.length?`WHERE ${f.join(" AND ")}`:"";
  const pageFilters=[...filters],pageArgs=[...args];
  const before=params.get("before");if(before){const match=/^(\d+):(\d+)$/.exec(before);assert(match,400,"Cursor inválido.");const t=Number(match[1]),id=Number(match[2]);assert(Number.isSafeInteger(t)&&Number.isSafeInteger(id)&&id>=1,400,"Cursor inválido.");pageFilters.push("(received_at<? OR (received_at=? AND id<?))");pageArgs.push(t,t,id);}
  const [count,result]=await db.batch([db.prepare(`SELECT count(*) AS total FROM problem_reports ${where(filters)}`).bind(...args),db.prepare(`SELECT ${META} FROM problem_reports ${where(pageFilters)} ORDER BY received_at DESC,id DESC LIMIT ?`).bind(...pageArgs,limit+1)]);
  const rows=result.results??[],page=rows.slice(0,limit),last=page.at(-1);
  return {reports:page.map(metadata),totalCount:count.results?.[0]?.total??0,nextBefore:rows.length>limit&&last?`${last.received_at}:${last.id}`:null};
}
export async function getReport(db,id){const row=await db.prepare(`SELECT ${META},app_hash FROM problem_reports WHERE id=? AND deleted_at IS NULL`).bind(int(id,1)).first();assert(row,404,"Relatório não encontrado.");return {...metadata(row),appHash:row.app_hash};}
export async function downloadReportLogs(db,id,type){
  assert(type==="errors"||type==="screen",400,"Tipo de log inválido.");const column=type==="errors"?"error_logs":"screen_logs";
  const row=await db.prepare(`SELECT id,${column} AS content FROM problem_reports WHERE id=? AND deleted_at IS NULL`).bind(int(id,1)).first();assert(row,404,"Relatório não encontrado.");
  const content=row.content;let json=false;try{const parsed=JSON.parse(content);json=parsed!==null&&typeof parsed==="object";}catch{}
  return {filename:`relatorio-${row.id}-${type==="errors"?"erros":"tela"}.${json?"json":"txt"}`,content,contentType:json?"application/json; charset=utf-8":"text/plain; charset=utf-8"};
}

// Retain the receipt and quota fields so a retry cannot recreate a deleted report.
export async function deleteReport(db,id){
  const reportId=int(id,1);
  const row=await db.prepare(`UPDATE problem_reports SET deleted_at=unixepoch(),
    manufacturer='',model='',android_version='',android_sdk=0,app_version='',app_code=0,app_hash='',
    message='',message_graphemes=0,error_summary='',error_logs='',error_lines=0,error_chars=0,
    screen_logs='',screen_lines=0,screen_chars=0
    WHERE id=? AND deleted_at IS NULL RETURNING id`).bind(reportId).first();
  if(!row){
    const existing=await db.prepare("SELECT id FROM problem_reports WHERE id=? AND deleted_at IS NOT NULL").bind(reportId).first();
    assert(existing,404,"Relatório não encontrado.");
  }
  return {deleted:true,id:reportId};
}
