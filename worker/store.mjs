import {PATH, INTERFACE_PATH, CONTENT_PATHS, assert, commitSha, digest, enc, fields, int, verifyPublishedApk} from "./policy.mjs";

const filesFor = async (db,revision) => (await db.prepare(
  "SELECT path,sha256,size FROM release_files WHERE revision = ? AND path=? ORDER BY path"
).bind(revision,PATH).all()).results;

const releaseRow = x => ({revision:x.revision,kind:x.kind,mode:x.mode,title:x.title,notes:x.notes,
  minVersion:x.min_version,maxVersion:x.max_version,commit:x.commit_sha,createdAt:x.created_at,removedAt:x.removed_at,
  versionCode:x.apk_version??null,versionName:x.apk_name??null});
const apkRow = x => ({versionCode:x.apk_version??x.version_code,versionName:x.apk_name??x.version_name,
  url:x.apk_url??x.url,sha256:x.apk_sha256??x.sha256,size:x.apk_size??x.size,commit:x.commit_sha});

export async function adminList(db,before=null,buildBefore=null) {
  assert(db,503,"Banco ainda não configurado.");
  const [all, builds, totals] = await Promise.all([
    db.prepare("SELECT * FROM releases WHERE (? IS NULL OR revision < ?) ORDER BY revision DESC LIMIT 81").bind(before,before).all(),
    db.prepare("SELECT b.*, EXISTS(SELECT 1 FROM releases r WHERE r.kind='apk' AND r.apk_version=b.version_code AND r.removed_at IS NULL) AS published FROM built_apks b WHERE (? IS NULL OR b.version_code < ?) ORDER BY b.version_code DESC LIMIT 51").bind(buildBefore,buildBefore).all(),
    db.prepare("SELECT count(CASE WHEN removed_at IS NULL THEN 1 END) AS live, count(CASE WHEN kind='content' AND removed_at IS NULL THEN 1 END) AS content, count(CASE WHEN removed_at IS NOT NULL THEN 1 END) AS removed FROM releases").first(),
  ]);
  const releases=[];
  // One bounded query avoids one D1 subrequest per release.
  const snapshotRows=await db.prepare("SELECT revision,path,sha256,size FROM release_files WHERE revision IN (SELECT revision FROM releases WHERE (? IS NULL OR revision < ?) ORDER BY revision DESC LIMIT 80) ORDER BY path").bind(before,before).all();
  for(const row of all.results.slice(0,80)){
    releases.push({...releaseRow(row),apkUrl:row.apk_url??null,files:snapshotRows.results.filter(x=>x.revision===row.revision).map(({path,sha256,size})=>({path,sha256,size}))});
  }
  return {releases,totals,apkBuilds:builds.results.slice(0,50).map(row=>({...apkRow(row),published:Boolean(row.published)})),
    nextBefore:all.results.length>80?releases.at(-1).revision:null,
    nextBuildBefore:builds.results.length>50?builds.results[49].version_code:null};
}

const audit=(db,operation,key,actor) => db.prepare(
  operation==="publish" ?
    "INSERT INTO release_audit(revision,action,actor) SELECT r.revision,'publish',? FROM releases r WHERE r.publish_key=? AND NOT EXISTS (SELECT 1 FROM release_audit a WHERE a.revision=r.revision AND a.action='publish')" :
    "INSERT INTO release_audit(revision,action,actor) SELECT revision,'remove',? FROM releases WHERE remove_key=?"
).bind(actor,key);

// Retrying the same validated publication returns its original revision.
export async function publicationKey(data,actor,requestId) {
  if(requestId===undefined)return crypto.randomUUID();
  assert(typeof requestId==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId),400,"Identificador de publicação inválido.");
  return "request:"+await digest(enc.encode(JSON.stringify([actor,requestId,data])));
}
export async function existingPublication(db,key) {
  return db.prepare("SELECT revision FROM releases WHERE publish_key=?").bind(key).first();
}

export async function publishContent(db,data,snapshots,actor,k=crypto.randomUUID()) {
  assert(Array.isArray(snapshots)&&snapshots.length===data.paths.length&&snapshots.every((file,i)=>file.path===data.paths[i]),400,"Lote de recursos incompleto.");
  const statements=[
    db.prepare("INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,commit_sha,protocol) VALUES (?,'content',?,?,?,?,?,?,2) ON CONFLICT(publish_key) DO NOTHING RETURNING revision")
      .bind(k,data.mode,data.title,data.notes,data.minVersion,data.maxVersion,data.commit),
    ...snapshots.map(snapshot=>db.prepare("INSERT INTO release_files(revision,path,contents,size,sha256) SELECT revision,?,'',?,? FROM releases WHERE publish_key=? ON CONFLICT(revision,path) DO NOTHING")
      .bind(snapshot.path,snapshot.size,snapshot.sha256,k)),
    audit(db,"publish",k,actor),
  ];
  const [first]=await db.batch(statements);
  const row=first.results[0]??await existingPublication(db,k);
  assert(row,503,"Não foi possível confirmar a publicação.");
  return {revision:row.revision};
}

export async function saveBuiltApk(db,apk) {
  const query="INSERT INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING version_code";
  const inserted=await db.prepare(query).bind(apk.versionCode,apk.versionName,apk.url,apk.sha256,apk.size,apk.signer,apk.commit).first();
  if(!inserted){
    const row=await db.prepare("SELECT * FROM built_apks WHERE version_code=?").bind(apk.versionCode).first();
    assert(row&&row.version_name===apk.versionName&&row.url===apk.url&&row.sha256===apk.sha256&&row.size===apk.size&&
      row.signer_sha256===apk.signer&&row.commit_sha===apk.commit,409,"Esse código de versão ou URL já pertence a outro APK.");
  }
  return {registered:true};
}

export async function publishApk(db,raw,actor,expectedSigner,fetcher=fetch) {
  const data=fields(raw), version=int(raw.versionCode,1);
  assert(typeof expectedSigner==="string"&&/^[0-9a-f]{64}$/.test(expectedSigner),503,"Certificado oficial não configurado.");
  const commit=raw.commit===undefined?null:commitSha(raw.commit);
  const approved=await db.prepare("SELECT commit_sha,url,sha256,size FROM built_apks WHERE version_code=? AND signer_sha256=?").bind(version,expectedSigner).first();
  assert(approved&&(!commit||approved.commit_sha===commit),404,"Não há APK registrado e autorizado para esta compilação.");
  const k=await publicationKey({...data,kind:"apk",version},actor,raw.requestId);
  assert(data.maxVersion<version,400,"O APK novo deve ter número interno maior do que cada versão alvo.");
  const previous=await existingPublication(db,k);
  if(previous)return {revision:previous.revision};
  await verifyPublishedApk(approved,fetcher);
  const stm=db.prepare(`INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,commit_sha,apk_version,apk_name,apk_url,apk_sha256,apk_size)
    SELECT ?,'apk','notice',?,?,?,?,commit_sha,version_code,version_name,url,sha256,size FROM built_apks WHERE version_code=? AND signer_sha256=? AND commit_sha=? ON CONFLICT(publish_key) DO NOTHING RETURNING revision`);
  const [first]=await db.batch([stm.bind(k,data.title,data.notes,data.minVersion,data.maxVersion,version,expectedSigner,approved.commit_sha),audit(db,"publish",k,actor)]);
  const row=first.results[0]??await existingPublication(db,k);
  assert(row,404,"A Action ainda não registrou esse APK assinado.");
  return {revision:row.revision};
}

export async function retract(db,revision,actor) {
  const k=crypto.randomUUID();
  const [result]=await db.batch([
    db.prepare("UPDATE releases SET removed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),remove_key=? WHERE revision=? AND removed_at IS NULL RETURNING revision").bind(k,revision),
    audit(db,"remove",k,actor)
  ]);
  if(!result.results.length){
    const row=await db.prepare("SELECT revision FROM releases WHERE revision=?").bind(revision).first();
    assert(row,404,"Atualização não encontrada.");
  }
  return {removed:true};
}

const publicRow=row=>({revision:row.revision,kind:row.kind,mode:row.mode,title:row.title,notes:row.notes,createdAt:row.created_at,
  ...(row.kind==="apk"?{versionCode:row.apk_version,versionName:row.apk_name}:{})});
export async function publicList(db,before=null) {
  const [all,latest]=await Promise.all([
    db.prepare("SELECT * FROM releases WHERE removed_at IS NULL AND (? IS NULL OR revision < ?) ORDER BY revision DESC LIMIT 51").bind(before,before).all(),
    db.prepare("SELECT * FROM releases WHERE kind='apk' AND removed_at IS NULL ORDER BY apk_version DESC,revision DESC LIMIT 1").first()
  ]);
  const releases=all.results.slice(0,50).map(publicRow);
  return {releases,latestApk:latest?publicRow(latest):null,nextBefore:all.results.length>50?releases.at(-1).revision:null};
}

// Latest targeted publication per resource, including a retired latest row as a tombstone.
async function bundleFor(db,version) {
  const rows=(await db.prepare(`WITH ranked AS (
    SELECT r.revision,r.mode,r.title,r.notes,r.removed_at,r.commit_sha,f.path,f.sha256,f.size,
           row_number() OVER (PARTITION BY f.path ORDER BY r.revision DESC) AS pos
    FROM releases r JOIN release_files f ON f.revision=r.revision
    WHERE r.kind='content' AND ? BETWEEN r.min_version AND r.max_version AND f.path IN (?,?)
  ) SELECT revision,mode,title,notes,removed_at,commit_sha,path,sha256,size FROM ranked WHERE pos=1 ORDER BY path`)
    .bind(version,PATH,INTERFACE_PATH).all()).results;
  if(!rows.length)return null;
  const latest=rows.reduce((a,b)=>a.revision>=b.revision?a:b);
  return {revision:latest.revision,mode:latest.removed_at?"silent":latest.mode,title:latest.title,notes:latest.notes,
    files:rows.filter(row=>!row.removed_at).map(({path,sha256,size,revision,commit_sha})=>({
      path,sha256,size,revision,commit:commit_sha,
      url:"https://raw.githubusercontent.com/Jonathha/free-claude-code/"+commit_sha+"/"+path
    })),
    withdrawn:rows.filter(row=>row.removed_at).map(({path,revision})=>({path,revision}))};
}

export async function publicUpdate(db,version,clientRevision,expectedSigner,protocol=1) {
  const [content,apk]=await Promise.all([
    protocol===2?bundleFor(db,version):db.prepare("SELECT r.revision,r.mode,r.title,r.notes FROM releases r WHERE r.kind='content' AND r.protocol=1 AND r.removed_at IS NULL AND ? BETWEEN r.min_version AND r.max_version AND EXISTS (SELECT 1 FROM release_files f WHERE f.revision=r.revision AND f.path=?) ORDER BY r.revision DESC LIMIT 1").bind(version,PATH).first(),
    typeof expectedSigner==="string"&&/^[0-9a-f]{64}$/.test(expectedSigner)
      ? db.prepare("SELECT r.* FROM releases r JOIN built_apks b ON b.version_code=r.apk_version AND b.url=r.apk_url AND b.sha256=r.apk_sha256 AND b.size=r.apk_size AND b.commit_sha=r.commit_sha AND b.version_name=r.apk_name WHERE r.kind='apk' AND r.removed_at IS NULL AND ? BETWEEN r.min_version AND r.max_version AND r.apk_version > ? AND b.signer_sha256=? ORDER BY r.apk_version DESC,r.revision DESC LIMIT 1").bind(version,version,expectedSigner).first()
      : Promise.resolve(null),
  ]);
  const timestamp=Math.floor(Date.now()/1000);
  return {schema:protocol,issuedAt:timestamp,expiresAt:timestamp+300,forVersionCode:version,
    apk:apk?{...apkRow(apk),signerSha256:expectedSigner,title:apk.title,notes:apk.notes}:null,
    content:protocol===2?content:content&&content.revision>=clientRevision?{...content,files:(await filesFor(db,content.revision)).map(file=>({...file,url:"/api/v1/files/"+content.revision+"/"+file.path.split("/").pop()}))}:null};
}

export async function readFile(db,revision,name) {
  const path=CONTENT_PATHS.find(candidate=>candidate==="updates/"+name);
  if(!path)return null;
  const row=await db.prepare("SELECT f.contents,f.sha256,f.size FROM release_files f JOIN releases r ON r.revision=f.revision WHERE f.revision=? AND f.path=? AND r.protocol=1 AND r.removed_at IS NULL")
    .bind(revision,path).first();
  if(row){
    const bytes=enc.encode(row.contents);
    assert(bytes.length===row.size&&await digest(bytes)===row.sha256,503,"A revisão armazenada não passou na verificação de integridade.");
  }
  return row;
}
