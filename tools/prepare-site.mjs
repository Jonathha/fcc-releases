import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const dir = new URL('../migrations/site/',import.meta.url);
const pattern = /^\d{4}_[a-z0-9_]+\.sql$/;
const identifier = '[a-z][a-z0-9_]*';
const allowed = new RegExp(
  '^\\s*(?:CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+'+identifier+'\\s*\\(|'+
  'CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+'+identifier+'\\s+ON\\s+'+identifier+'\\s*\\(|'+
  'ALTER\\s+TABLE\\s+'+identifier+'\\s+ADD\\s+(?:COLUMN\\s+)?'+identifier+'\\s+)', 'i'
);
const names = readdirSync(dir).filter(name=>name.endsWith('.sql')).sort();
if (names.length>96 || names.some(name=>!pattern.test(name)) ||
    new Set(names.map(name=>name.slice(0,4))).size!==names.length) throw Error('Numeração de migrações do site inválida.');
const migrations = names.map(name=>{
  const raw=readFileSync(new URL(name,dir),'utf8');
  const sql=raw.replace(/^\s*--[^\r\n]*$/gm,'').trim().replace(/;$/,'').trim();
  if (raw.length>18000 || sql.includes(';') || !allowed.test(sql)) {
    throw Error(name+': use uma única operação de criação de tabela/índice ou adição de coluna.');
  }
  return {name,hash:createHash('sha256').update(raw).digest('hex'),sql};
});
const build=process.env.WORKERS_CI_BUILD_UUID||null;
const advertised=process.env.WORKERS_CI_COMMIT_SHA||null;
const revision=/^[a-f0-9]{40}$/;
let commit=null;
if (build || advertised || process.env.WORKERS_CI === '1') {
  if (!build || !/^[a-zA-Z0-9-]{8,80}$/.test(build)) {
    throw Error('A Cloudflare não informou o identificador do build.');
  }
  // Gatilhos por branch podem não anunciar um SHA. Use o commit efetivamente baixado.
  commit=execFileSync('git',['rev-parse','--verify','HEAD'],{
    cwd:fileURLToPath(new URL('../',import.meta.url)),encoding:'utf8'
  }).trim();
  if(!revision.test(commit) || (revision.test(advertised??'') && advertised!==commit)) {
    throw Error('O commit baixado não corresponde à revisão da compilação.');
  }
}
writeFileSync(fileURLToPath(new URL('../worker/site-build.mjs',import.meta.url)),
  'export const siteBuild = '+JSON.stringify({commit,build,migrations})+';\n');
