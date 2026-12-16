import {Miniflare} from 'miniflare'
import {readdirSync,readFileSync} from 'node:fs'
import {generateKeyPairSync,createHash,sign} from 'node:crypto'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
const root=process.cwd()
const dir=root+'/worker'
const keys=generateKeyPairSync('rsa',{modulusLength:2048})
const pinned=keys.publicKey.export({type:'spki',format:'der'}).toString('base64url')
const signing=generateKeyPairSync('ec',{namedCurve:'prime256v1'})
const cert='a'.repeat(64)
const mf=new Miniflare({modulesRoot:dir,modules:[{type:'ESModule',path:dir+'/harness.mjs',contents:`import worker from './index.mjs';
export default {fetch(req,env){return worker.fetch(req,{...env,PUBLIC_RATE_LIMIT:{limit:async()=>({success:true})}})}}`},
...readdirSync(dir).filter(x=>x.endsWith('.mjs')&&!x.endsWith('test.mjs')&&!x.includes('generate-admin')).map(x=>({type:'ESModule',path:dir+'/'+x}))],
compatibilityDate:'2025-10-01',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['APK_STORE'],bindings:{UPDATE_SIGNING_JWK:JSON.stringify(signing.privateKey.export({format:'jwk'})),APK_BUILD_PUBLIC_KEY:pinned,APK_CERT_SHA256:cert}})
try{
const db=await mf.getD1Database("DB")
const source=new DatabaseSync(':memory:')
for(const name of readdirSync(root+'/migrations').filter(name=>name.endsWith('.sql')).sort()){
 source.exec(readFileSync(root+'/migrations/'+name,'utf8'))
}
for(const {sql} of source.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all()){
 await db.prepare(sql).run()
}
source.close()
const hash=data=>createHash('sha256').update(data).digest('hex')
// Optional file exercises streaming only. Test keys are ephemeral and never used in production.
const bytes=process.argv[2]?readFileSync(process.argv[2]):Buffer.alloc(32*1024*1024+4096,4)
const pieces=[]
for(let i=0;i<bytes.length;i+=33554432)pieces.push(bytes.subarray(i,i+33554432))
assert(bytes.length>=33554436)
const payload=Buffer.from(JSON.stringify({versionName:"OB Test",versionCode:133,sha256:hash(bytes),signerSha256:cert,commit:'b'.repeat(40),size:bytes.length,parts:pieces.map(hash),delivery:"r2"}))
const proof=JSON.stringify({payload:payload.toString('base64url'),signature:sign('sha256',Buffer.concat([Buffer.from('FCC-build-v1\n'),payload]),keys.privateKey).toString('base64url')})
const site='https://host.test'
for(const [index,body] of pieces.entries()){
 const r=await mf.dispatchFetch(site+'/api/internal/apk/part/'+index,{method:'PUT',headers:{'X-Build-Proof':proof},body})
 console.log(r.status,await r.text());assert.equal(r.status,200)
 if(index===0){
  const incomplete=await mf.dispatchFetch(site+'/api/internal/apk/proof',{method:'POST',headers:{'content-type':'application/json'},body:proof})
  assert.equal(incomplete.status,409);await incomplete.text()
  assert.equal(await db.prepare("SELECT 1 FROM built_apks WHERE version_code=133").first(),null)
 }
}
const r=await mf.dispatchFetch(site+'/api/internal/apk/proof',{method:'POST',headers:{'content-type':'application/json'},body:proof})
console.log(r.status,await r.text());assert.equal(r.status,201)
const {releaseOb,operations}=await import('file://'+dir+'/operations.mjs')
const {publishManualApk}=await import('file://'+dir+'/store.mjs')
const obs=()=>operations(db,'obs')
assert.equal((await obs())[0].state,'pending')
const publish=()=>publishManualApk(db,{versionCode:133,title:"test",delivery:"hosted"},"local-test",cert,site)
await assert.rejects(publish(),{status:409})
await releaseOb(db,{code:133,hash:hash(bytes)},cert)
assert.equal((await obs())[0].state,'active')
assert.equal((await obs())[0].live,0)
assert.equal((await mf.dispatchFetch(site+'/api/v1/apk/133/'+hash(bytes))).status,404)
const {revision}=await publish()
const {changeRelease}=await import('file://'+dir+'/distribution.mjs')
await changeRelease(db,revision,'pause','local-test')
await changeRelease(db,revision,'resume','local-test')
assert.equal((await db.prepare("SELECT count(*) n FROM release_audit WHERE action='publish'").first()).n,2)
// Exercise D1 with the full signer prefix. SQLite alone permits longer GLOB patterns.
const manifest=await mf.dispatchFetch(site+'/api/v1/update?versionCode=132&protocol=4')
assert.equal(manifest.status,200)
assert.equal(JSON.parse(Buffer.from((await manifest.json()).payload,'base64url')).apk.sha256,hash(bytes))
const path=site+'/api/v1/apk/133/'+hash(bytes)
const res=await mf.dispatchFetch(path)
assert.equal(res.status,200);assert.equal(hash(Buffer.from(await res.arrayBuffer())),hash(bytes))
const part=await mf.dispatchFetch(path,{headers:{range:'bytes=33554430-33554435'}})
assert.equal(part.status,206);assert.deepEqual(Buffer.from(await part.arrayBuffer()),bytes.subarray(33554430,33554436))
const wrong=Buffer.from(pieces[0])
wrong[42]^=1
const invalid=await mf.dispatchFetch(site+'/api/internal/apk/part/0',{method:'PUT',headers:{'X-Build-Proof':proof},body:wrong})
assert.notEqual(invalid.status,200)
const check=await mf.dispatchFetch(path)
assert.equal(hash(Buffer.from(await check.arrayBuffer())),hash(bytes))
assert.equal((await mf.dispatchFetch(path)).status,429)
const resumeHeaders={range:'bytes=33554430-', 'X-FCC-Transfer':res.headers.get('X-FCC-Transfer')}
for(let i=0;i<2;i++){
 const retry=await mf.dispatchFetch(path,{headers:resumeHeaders})
 assert.equal(retry.status,206);assert.equal(retry.headers.get('X-FCC-Transfer'),resumeHeaders['X-FCC-Transfer'])
 assert.deepEqual(Buffer.from(await retry.arrayBuffer()),bytes.subarray(33554430))
}
assert.equal((await db.prepare("SELECT COUNT(*) n FROM transfers").first()).n,3)
const {removeR2}=await import('file://'+dir+'/distribution.mjs')
const bucket=await mf.getR2Bucket("APK_STORE")
const removal={code:133,hash:hash(bytes)}
await removeR2({DB:db,APK_STORE:bucket},removal,"local-test")
assert.equal((await bucket.list({prefix:'releases/'+removal.hash+'/'})).objects.length,0)
assert.equal((await mf.dispatchFetch(path)).status,404)
const retry=await mf.dispatchFetch(site+'/api/internal/apk/part/0',{method:'PUT',headers:{'X-Build-Proof':proof},body:Buffer.of(4)})
assert.equal(retry.status,409);await retry.text()
const withdrawn=await mf.dispatchFetch(site+'/api/v1/update?versionCode=132&protocol=4')
assert.equal(JSON.parse(Buffer.from((await withdrawn.json()).payload,'base64url')).apk,null)
console.log("R2/D1 OK",bytes.length)
}finally{await mf.dispose()}
