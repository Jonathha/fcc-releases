import {PATH, assert, fields, int} from "./policy.mjs";

const filesFor = async (db,revision) => (await db.prepare(
  "SELECT path,sha256,size FROM release_files WHERE revision = ? ORDER BY path"
).bind(revision).all()).results;

const releaseRow = x => ({revision:x.revision,kind:x.kind,mode:x.mode,title:x.title,notes:x.notes,
  minVersion:x.min_version,maxVersion:x.max_version,commit:x.commit_sha,createdAt:x.created_at,removedAt:x.removed_at,
  versionCode:x.apk_version??null,versionName:x.apk_name??null});
const apkRow = x => ({versionCode:x.apk_version??x.version_code,versionName:x.apk_name??x.version_name,
  url:x.apk_url??x.url,sha256:x.apk_sha256??x.sha256,size:x.apk_size??x.size,commit:x.commit_sha});

export async function adminList(db) {
  assert(db,503,"Banco ainda não configurado.");
  const [all, builds] = await Promise.all([
    db.prepare("SELECT * FROM releases ORDER BY revision DESC LIMIT 80").all(),
    db.prepare("SELECT * FROM built_apks ORDER BY version_code DESC LIMIT 50").all(),
  ]);
  const releases=[];
  // One bounded query avoids one D1 subrequest per release.
  const snapshotRows=await db.prepare("SELECT revision,path,sha256,size FROM release_files WHERE revision IN (SELECT revision FROM releases ORDER BY revision DESC LIMIT 80) ORDER BY path").all();
  for(const row of all.results){
    releases.push({...releaseRow(row),files:snapshotRows.results.filter(x=>x.revision===row.revision).map(({path,sha256,size})=>({path,sha256,size}))});
  }
  return {releases,apkBuilds:builds.results.map(apkRow)};
}

const audit=(db,operation,key,actor) => db.prepare(
  operation==="publish" ?
    "INSERT INTO release_audit(revision,action,actor) SELECT revision,'publish',? FROM releases WHERE publish_key=?" :
    "INSERT INTO release_audit(revision,action,actor) SELECT revision,'remove',? FROM releases WHERE remove_key=?"
).bind(actor,key);

export async function publishContent(db,data,snapshot,actor) {
  const k=crypto.randomUUID();
  const statements=[
    db.prepare("INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,commit_sha) VALUES (?,'content',?,?,?,?,?,?) RETURNING revision")
      .bind(k,data.mode,data.title,data.notes,data.minVersion,data.maxVersion,data.commit),
    db.prepare("INSERT INTO release_files(revision,path,contents,size,sha256) SELECT revision,?,?,?,? FROM releases WHERE publish_key=?")
      .bind(snapshot.path,snapshot.text,snapshot.size,snapshot.sha256,k),
    audit(db,"publish",k,actor),
  ];
  const [first]=await db.batch(statements);
  return {revision:first.results[0].revision};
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

export async function publishApk(db,raw,actor) {
  const data=fields(raw), version=int(raw.versionCode,1),k=crypto.randomUUID();
  assert(data.maxVersion<version,400,"O APK novo deve ter número interno maior do que cada versão alvo.");
  const stm=db.prepare(`INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,commit_sha,apk_version,apk_name,apk_url,apk_sha256,apk_size)
    SELECT ?,'apk','notice',?,?,?,?,commit_sha,version_code,version_name,url,sha256,size FROM built_apks WHERE version_code=? RETURNING revision`);
  const [first]=await db.batch([stm.bind(k,data.title,data.notes,data.minVersion,data.maxVersion,version),audit(db,"publish",k,actor)]);
  assert(first.results.length===1,404,"A Action ainda não registrou esse APK assinado.");
  return {revision:first.results[0].revision};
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

export async function publicList(db) {
  const all=await db.prepare("SELECT * FROM releases WHERE removed_at IS NULL ORDER BY revision DESC LIMIT 50").all();
  return {releases:all.results.map(row=>({revision:row.revision,kind:row.kind,mode:row.mode,title:row.title,notes:row.notes,createdAt:row.created_at,
    ...(row.kind==="apk"?{versionCode:row.apk_version,versionName:row.apk_name,url:row.apk_url}:{})}))};
}

export async function publicUpdate(db,version,clientRevision) {
  const [content,apk]=await Promise.all([
    db.prepare("SELECT revision,mode,title,notes FROM releases WHERE kind='content' AND removed_at IS NULL AND ? BETWEEN min_version AND max_version ORDER BY revision DESC LIMIT 1").bind(version).first(),
    db.prepare("SELECT * FROM releases WHERE kind='apk' AND removed_at IS NULL AND ? BETWEEN min_version AND max_version AND apk_version > ? ORDER BY apk_version DESC,revision DESC LIMIT 1").bind(version,version).first(),
  ]);
  const timestamp=Math.floor(Date.now()/1000);
  return {schema:1,issuedAt:timestamp,expiresAt:timestamp+300,forVersionCode:version,
    apk:apk?{...apkRow(apk),title:apk.title,notes:apk.notes}:null,
    content:content&&content.revision>=clientRevision?{...content,files:(await filesFor(db,content.revision)).map(file=>({...file,url:"/api/v1/files/"+content.revision+"/"+file.path.split("/").pop()}))}:null};
}

export async function readFile(db,revision,name) {
  if(name!=="home.json")return null;
  return db.prepare("SELECT f.contents,f.sha256 FROM release_files f JOIN releases r ON r.revision=f.revision WHERE f.revision=? AND f.path=? AND r.removed_at IS NULL")
    .bind(revision,PATH).first();
}
