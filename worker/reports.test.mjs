import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {validateMessage,validateErrorLogs,validateScreenLogs,countGraphemes,brtDay,secondsUntilBrtMidnight,reportPayloadHash} from './report-validation.mjs';
import {submitProblemReport,deleteReport,listReports,getReport,downloadReportLogs} from './reports.mjs';
const vectors=JSON.parse(readFileSync(new URL('./report-vectors.json',import.meta.url),'utf8'));
for(const v of vectors)test(`graphemes ${v.name}`,()=>assert.equal(countGraphemes(v.text),v.count));
test('message optional and boundary, emojis and invalid Unicode',()=>{
 assert.equal(validateMessage('').graphemes,0);
 assert.equal(validateMessage('e\u0301'.repeat(1000)).graphemes,1000);
 assert.throws(()=>validateMessage('👨‍👩‍👧‍👦'.repeat(1001)),{code:'MESSAGE_TOO_LONG'});
 assert.throws(()=>validateMessage('\ud800'),{status:400});assert.throws(()=>validateMessage(null),{status:400});assert.throws(()=>validateMessage('\0'),{status:400});
});
test('error log limits simultaneously (UTF-16 and CRLF)',()=>{
 assert.equal(validateErrorLogs('a\n'.repeat(1999)+'b').lines,2000);
 assert.throws(()=>validateErrorLogs('a\n'.repeat(2000)+'b'),{code:'ERROR_LOGS_TOO_LARGE'});
 assert.equal(validateErrorLogs('a'.repeat(10000)).chars,10000);
 assert.throws(()=>validateErrorLogs('a'.repeat(10001)),{code:'ERROR_LOGS_TOO_LARGE'});
 assert.equal(validateErrorLogs('😀'.repeat(5000)).chars,10000);
 assert.equal(validateErrorLogs('x\r\ny\rz\n').lines,4);
 assert.equal(validateScreenLogs('🙂'.repeat(10001)).chars,20002);
});
function fixture(){
 const sql=new DatabaseSync(':memory:');for(const name of ["0004_problem_reports.sql","0005_problem_reports_request.sql","0006_problem_reports_device_day.sql","0007_problem_reports_recent.sql","0008_problem_reports_deleted_at.sql"]) sql.exec(readFileSync(new URL('../migrations/site/'+name,import.meta.url),'utf8'));
 sql.exec('CREATE TABLE devices(id TEXT PRIMARY KEY,code INTEGER,hash TEXT,public_key TEXT,expires INTEGER); CREATE TABLE profiles(id TEXT,banned INTEGER); CREATE TABLE ob_policy(code INTEGER,hash TEXT,state TEXT);');
 const db={prepare(query){const s=sql.prepare(query);return {bind(...args){return {async first(){return s.get(...args)??null;},async all(){return {results:s.all(...args)};}};}};},async batch(statements){return Promise.all(statements.map(s=>s.all()));}};
 const hash='a'.repeat(64),code=42;const key=generateKeyPairSync('ec',{namedCurve:'prime256v1'});const pub=key.publicKey.export({type:'spki',format:'pem'});
 for(const id of ['b'.repeat(64),'c'.repeat(64)])sql.prepare('INSERT INTO devices VALUES(?,?,?,?,?)').run(id,code,hash,pub,Date.now()+864000000);
 async function body(overrides={}){const b={id:'b'.repeat(64),code,hash,time:Date.now(),requestId:randomUUID(),manufacturer:'FCC Test',model:'Test',androidVersion:'15',androidSdk:35,appVersion:'1.0',message:'',errorLogs:'[ERROR] Teste',screenLogs:'<script>not executable</script>\r\n',...overrides};const ph=await reportPayloadHash(b);b.signature=sign('sha256',Buffer.from(`fcc-report-v1:${b.id}:${b.code}:${b.hash}:${b.time}:${b.requestId}:${ph}`),key.privateKey).toString('base64');return b;}
 const submit=b=>submitProblemReport({DB:db},b,()=>{throw Error('Unexpected network');});return {sql,db,body,submit};
}
test('three accepted, fourth blocked, duplicate at quota, conflict, distinct device',async()=>{
 const f=fixture(),a=await f.body(),first=await f.submit(a);assert.equal(first.duplicate,false);
 await f.submit(await f.body());await f.submit(await f.body());
 await assert.rejects(f.submit(await f.body()),{status:429,code:'DAILY_LIMIT_REACHED'});
 const again=await f.submit(await f.body({requestId:a.requestId}));assert.equal(again.id,first.id);assert.equal(again.duplicate,true);
 await assert.rejects(f.submit(await f.body({requestId:a.requestId,message:'different'})),{status:409,code:'REQUEST_ID_CONFLICT'});
 assert.equal((await f.submit(await f.body({id:'c'.repeat(64)}))).accepted,true);assert.equal(f.sql.prepare('SELECT count(*) n FROM problem_reports').get().n,4);
});
test('simultaneous submissions and duplicates on local SQLite',async()=>{
 const f=fixture(),b=await Promise.all(Array.from({length:7},()=>f.body()));const results=await Promise.allSettled(b.map(f.submit));assert.equal(results.filter(x=>x.status==='fulfilled').length,3);assert.equal(results.filter(x=>x.status==='rejected'&&x.reason.status===429).length,4);
 const g=fixture(),same=await g.body();const both=await Promise.all([g.submit(same),g.submit(same)]);assert.equal(both[0].id,both[1].id);assert.equal(both.filter(x=>x.duplicate).length,1);
});
test('failed SQLite write does not consume quota',async()=>{
 const f=fixture();f.sql.exec("CREATE TRIGGER fail_report BEFORE INSERT ON problem_reports BEGIN SELECT RAISE(ABORT,'write failed'); END;");const b=await f.body();await assert.rejects(f.submit(b),/write failed/);f.sql.exec('DROP TRIGGER fail_report');assert.equal((await f.submit(b)).duplicate,false);await f.submit(await f.body());await f.submit(await f.body());assert.equal(f.sql.prepare('SELECT count(*) n FROM problem_reports').get().n,3);
});
test('Brasilia day rollover with same device',async()=>{
 const old=Date.now;try{Date.now=()=>Date.parse('2026-12-16T02:59:59Z');const f=fixture();assert.equal(brtDay(Date.now()),'2026-12-15');assert.equal(secondsUntilBrtMidnight(Date.now()),1);for(let i=0;i<3;i++)await f.submit(await f.body());Date.now=()=>Date.parse('2026-12-16T03:00:00Z');assert.equal(brtDay(Date.now()),'2026-12-16');assert.equal((await f.submit(await f.body())).accepted,true);}finally{Date.now=old;}
});
test('invalid structure, required log fields, signed integrity and banned device',async()=>{
 const f=fixture(),b=await f.body();await assert.rejects(f.submit({...b,extra:1}),{status:400});await assert.rejects(f.submit({...b,errorLogs:null}),{status:400});await assert.rejects(f.submit({...b,message:'tampered'}),{status:428});await assert.rejects(f.submit({...b,requestId:'bad'}),{status:400});await assert.rejects(f.submit({...b,time:0}),{status:400});f.sql.prepare('INSERT INTO profiles VALUES(?,1)').run(b.id);await assert.rejects(f.submit(b),{status:451});assert.equal(f.sql.prepare('SELECT count(*) n FROM problem_reports').get().n,0);
});
test('summaries only, keyset pagination, search, exact log bytes and formats',async()=>{
 const f=fixture(),errorLogs=JSON.stringify({entries:[{message:'<img src=x onerror=alert(1)> erro'}]},null,2)+'\n',screenLogs='first\r\n\nlast😀\r';const a=await f.submit(await f.body({errorLogs,screenLogs,message:'<script>alert(1)</script>'}));await f.submit(await f.body());const p=await listReports(f.db,new URLSearchParams('limit=1'));assert.equal(p.reports.length,1);assert.ok(p.nextBefore);const p2=await listReports(f.db,new URLSearchParams({limit:'1',before:p.nextBefore}));assert.equal(p2.reports[0].id,a.id);assert.ok(!('errorLogs' in p2.reports[0]));assert.ok(!('screenLogs' in p2.reports[0]));assert.equal((await listReports(f.db,new URLSearchParams('q=onerror'))).totalCount,1);assert.equal((await listReports(f.db,new URLSearchParams('q=%25'))).totalCount,0);assert.ok(!('errorLogs' in await getReport(f.db,a.id)));const e=await downloadReportLogs(f.db,a.id,'errors'),s=await downloadReportLogs(f.db,a.id,'screen');assert.equal(e.content,errorLogs);assert.match(e.filename,/\.json$/);assert.match(e.contentType,/application\/json/);assert.equal(s.content,screenLogs);assert.match(s.filename,/\.txt$/);await assert.rejects(downloadReportLogs(f.db,a.id,'invalid'),{status:400});
});

test('deletion erases report content, hides it, and preserves quota and retry receipt',async()=>{
 const f=fixture();
 const b=await f.body({message:'relatorio para apagar'});
 const first=await f.submit(b);
 await f.submit(await f.body());
 await f.submit(await f.body());
 assert.deepEqual(await deleteReport(f.db,first.id),{deleted:true,id:first.id});
 assert.deepEqual(await deleteReport(f.db,first.id),{deleted:true,id:first.id});
 assert.equal((await listReports(f.db)).totalCount,2);
 assert.equal((await listReports(f.db,new URLSearchParams('q=apagar'))).totalCount,0);
 await assert.rejects(getReport(f.db,first.id),{status:404});
 for(const type of ['errors','screen'])await assert.rejects(downloadReportLogs(f.db,first.id,type),{status:404});
 const kept=f.sql.prepare('SELECT message,error_logs,screen_logs,manufacturer,deleted_at FROM problem_reports WHERE id=?').get(first.id);
 assert.deepEqual([kept.message,kept.error_logs,kept.screen_logs,kept.manufacturer],['','','','']);
 assert.ok(kept.deleted_at>0);
 const retry=await f.submit(b);
 assert.equal(retry.id,first.id);assert.equal(retry.duplicate,true);
 await assert.rejects(f.submit(await f.body()),{status:429});
 assert.equal((await listReports(f.db)).totalCount,2);
 await assert.rejects(deleteReport(f.db,9999),{status:404});
});
