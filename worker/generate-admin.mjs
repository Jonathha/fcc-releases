// Write credentials only to exclusive, owner-readable files outside this repository.
import {readFileSync,realpathSync,writeFileSync} from "node:fs";
import {dirname,basename,isAbsolute,join} from "node:path";
import {fileURLToPath} from "node:url";
import {ITERATIONS,STRONG_ITERATIONS,derivePassword} from "./password.mjs";
import {base64url} from "./policy.mjs";

const repo=realpathSync(fileURLToPath(new URL("../",import.meta.url)));
const [mode,passwordArg,verifierArg,workFactor]=process.argv.slice(2);
const safe=argument=>{
  if(!argument||!isAbsolute(argument))throw Error("Use caminhos absolutos num diretório particular, fora do repositório.");
  const target=join(realpathSync(dirname(argument)),basename(argument));
  if(target===repo||target.startsWith(repo+"/"))throw Error("Não grave credenciais no repositório.");
  return target;
};
try{
  if(!["generate","existing"].includes(mode)||!(workFactor===undefined||workFactor==="strong"))throw Error("Uso: node worker/generate-admin.mjs generate|existing /arquivo-da-senha /arquivo-do-verificador [strong]");
  const iterations=workFactor==="strong"?STRONG_ITERATIONS:ITERATIONS;
  const pw=safe(passwordArg), vr=safe(verifierArg);
  if(pw===vr)throw Error("Escolha dois arquivos distintos.");
  // Generation always uses 144 random bits. The existing mode accepts only a
  // similarly long base64url credential from a trusted password generator.
  const password=mode==="generate"?base64url(crypto.getRandomValues(new Uint8Array(18))):readFileSync(pw,"utf8").trim();
  if(!/^[A-Za-z0-9_-]{24,100}$/.test(password))throw Error("Use uma credencial aleatória em base64url de pelo menos 24 caracteres.");
  const salt=crypto.getRandomValues(new Uint8Array(16));
  const key=await derivePassword(password,salt,iterations);
  if(mode==="generate")writeFileSync(pw,password+"\n",{mode:0o600,flag:"wx"});
  writeFileSync(vr,"pbkdf2-sha256:"+iterations+":"+base64url(salt)+":"+base64url(key)+"\n",{mode:0o600,flag:"wx"});
  console.log("Arquivos de credencial preparados. Os valores não foram impressos.");
}catch(e){
  console.error(e?.message??"Não foi possível preparar as credenciais.");
  process.exitCode=1;
}
