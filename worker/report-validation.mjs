import { assert, digest, enc, HttpError } from "./policy.mjs";
import { countGraphemes, graphemeRanges } from "./report-graphemes.mjs";
export { countGraphemes };
export const MAX_MESSAGE_GRAPHEMES = 1000;
export const MAX_ERROR_LINES = 2000;
export const MAX_ERROR_CHARS = 10000;
export const DAILY_REPORT_LIMIT = 3;
export const MAX_REPORT_BYTES = 1048576;
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const dayFormat = new Intl.DateTimeFormat("en-CA", {timeZone:"America/Sao_Paulo",year:"numeric",month:"2-digit",day:"2-digit"});
export function hasUnpairedSurrogates(value) {
  for(let i=0;i<value.length;i++){
    const c=value.charCodeAt(i);
    if(c>=0xd800&&c<=0xdbff){const n=value.charCodeAt(++i);if(!(n>=0xdc00&&n<=0xdfff))return true;}
    else if(c>=0xdc00&&c<=0xdfff)return true;
  }
  return false;
}
export function validateText(value,field,max) {
  assert(typeof value==="string"&&!hasUnpairedSurrogates(value)&&!controls.test(value),400,`${field} inválido.`);
  if(max!==undefined)assert(value.length<=max,400,`${field} excede o tamanho máximo.`);
  return value;
}
export function segmentGraphemes(text){return Array.from(graphemeRanges(text),([a,b])=>text.slice(a,b));}
export function countLines(text){return text?text.split(/\r\n|\r|\n/).length:0;}
export function brtDay(ms){const p=Object.fromEntries(dayFormat.formatToParts(ms).map(({type,value})=>[type,value]));return `${p.year}-${p.month}-${p.day}`;}
export function secondsUntilBrtMidnight(ms){
  const day=brtDay(ms);let lo=ms,hi=ms+27*3600000;
  while(hi-lo>1){const mid=Math.floor((lo+hi)/2);if(brtDay(mid)===day)lo=mid;else hi=mid;}
  return Math.max(1,Math.ceil((hi-ms)/1000));
}
export function validateMessage(raw){
  const message=validateText(raw,"Mensagem");
  const graphemes=countGraphemes(message);
  if(graphemes>MAX_MESSAGE_GRAPHEMES)throw new HttpError(400,"A mensagem não pode ultrapassar 1000 caracteres.",undefined,"MESSAGE_TOO_LONG");
  return {message,graphemes};
}
export function validateErrorLogs(raw){
  const errorLogs=validateText(raw,"Logs de erros");const lines=countLines(errorLogs),chars=errorLogs.length;
  if(lines>MAX_ERROR_LINES||chars>MAX_ERROR_CHARS)throw new HttpError(400,"Logs de erros excedem o limite de 2000 linhas ou 10000 caracteres.",undefined,"ERROR_LOGS_TOO_LARGE");
  return {errorLogs,lines,chars};
}
export function validateScreenLogs(raw){const screenLogs=validateText(raw,"Logs de tela");return {screenLogs,lines:countLines(screenLogs),chars:screenLogs.length};}
export async function reportPayloadHash(fields){
  const parts=[fields.manufacturer,fields.model,fields.androidVersion,String(fields.androidSdk),fields.appVersion,fields.message,fields.errorLogs,fields.screenLogs];
  return digest(enc.encode(parts.map(part=>`${enc.encode(part).byteLength}:${part}`).join("\n")));
}
