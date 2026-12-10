# FCC Releases

Painel de publicação e catálogo público do Free Claude Code. A interface e a API
vivem no mesmo Cloudflare Worker; os dados persistem em um D1 dedicado. O APK
fica no GitHub Releases. Nada é publicado apenas por fazer push no app.

## Provisionamento

- **D1:** binding `DB` para `fcc-releases`. Aplique a migração antes de abrir
  o painel (`wrangler d1 migrations apply fcc-releases --remote`).
- **Cloudflare Access:** na mesma aplicação Access, proteja as rotas
  `/admin`, `/admin/*`, `/api/admin` e `/api/admin/*`; mantenha `/` e
  `/api/v1/*` públicos. Use um método de login que você controle (por exemplo,
  código de uso único enviado ao endereço autorizado) e uma política de
  permissão apenas para a conta de administração. Não proteja o Worker inteiro
  se o domínio também for servir o catálogo. Não há cadastro público ou senha
  gravada no D1.
- **Variáveis do Worker:** `ACCESS_TEAM_ORIGIN` (origem
  `https://<equipe>.cloudflareaccess.com`, sem barra final), `ACCESS_AUD`
  (audiência da aplicação), `ADMIN_EMAIL` (e-mail permitido), `APK_CERT_SHA256`
  (64 dígitos hex minúsculos da impressão digital do certificado, sem espaços
  nem dois pontos, da chave oficial de APK). O Worker não acredita em cabeçalhos
  de e-mail e verifica assinatura, emissor, audiência, expiração e e-mail do
  JWT do Access. Sem configuração, as rotas administrativas falham fechadas.
- **Secrets do Worker:** `UPDATE_SIGNING_JWK` (JWK **privado** ECDSA P-256
  exclusivo para manifestos; embuta no APK só a chave pública correspondente).
  `APK_PUBLISHER_TOKEN` (token aleatório exclusivo da Action de APK, 32
  caracteres no mínimo; não é o token do GitHub).
- **GitHub opcional:** por padrão a API lê somente o repo público
  `Jonathha/free-claude-code`. Para autenticar essa leitura, crie um GitHub App
  com permissão de repositório **Contents: Read-only** (e Metadata de leitura,
  que é padrão), sem eventos e sem webhook, e instale selecionando só esse
  repo. Configure a variável `GITHUB_APP_ID` e o Secret
  `GITHUB_APP_PRIVATE_JWK` (chave RSA do GitHub App convertida a JWK em
  ambiente seguro). O Worker localiza a instalação do repo e pede um token
  temporário limitado a ele e a leitura; reutiliza até um minuto antes da
  expiração. Sem GitHub App, aceita como alternativa `GITHUB_READ_TOKEN`
  (token de leitura restrito ao repo). Os tokens nunca saem da API.
- A chave **de assinatura do APK** nunca vai no Worker. O pipeline oficial só
  registra um APK depois de validar o certificado com as ferramentas Android,
  obter o tamanho e calcular SHA-256 do arquivo exato publicado.
  `POST /api/internal/apk` com Bearer `APK_PUBLISHER_TOKEN` registra
  JSON `{versionCode,versionName,url,sha256,size,signerSha256,commit}`; não
  publica o anúncio automaticamente. Só são aceitas URLs de GitHub Releases
  do repo `Jonathha/fcc-releases`. O `versionCode` e a URL não podem ser
  reutilizados para um APK diferente. A atestação da instalação no celular é
  separada; o servidor não trata metadados enviados pelo aplicativo como prova
  de autenticidade do APK instalado.

## Revisão de conteúdo

O painel compara commits GitHub e fixa o SHA escolhido no momento de salvar.
A única superfície atualizável neste primeiro contrato é `updates/home.json`,
dados estruturados com formato
`{"schema":1,"title":"Novidades","message":"Texto do aviso","tone":"info"}`.
`tone` é opcional: `neutral`, `info` ou `success`. Nenhum Kotlin, DEX, HTML,
JavaScript ou biblioteca remota é executado. O D1 captura os bytes originais
validados, o tamanho e o SHA-256. A remoção é lógica, com trilha de auditoria;
o arquivo retirado passa a responder 404 pela API. O catálogo não lista retirados.
Retirar um anúncio não apaga um APK do GitHub Releases nem desinstala o APK de
um usuário.

`GET /api/v1/update?versionCode=132&revision=0` responde envelope JSON
`{payload,signature}` (base64url sem padding). `payload` é o JSON em UTF-8
assinado por ECDSA P-256 com SHA-256; a assinatura WebCrypto é `r || s` (64
bytes). O manifesto vincula `forVersionCode`, registra `issuedAt` e
`expiresAt` em segundos Unix, e contém `apk` e `content` anuláveis. O app deve
validar chave, assinatura, versão/intervalo de validade e cada SHA-256 antes de
usar os bytes. Informe a maior revisão vista, inclusive após remoção. A API não
oferece revisões anteriores à informada e devolve `content:null` sem revisão
compatível segura para aquele cliente.

## Teste

`npm test` (Node 22.13+ com `node:sqlite`). Executa migração e consultas SQL em
SQLite real com um adaptador D1 local, JWTs de teste assinados e GitHub simulado.
Não é teste de deploy, Cloudflare Access real ou instalação Android.
