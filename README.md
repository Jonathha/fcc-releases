# FCC Releases

Painel de publicação e catálogo público do Free Claude Code. A interface e a API
vivem no mesmo Cloudflare Worker; os dados persistem em um D1 dedicado. O APK
fica no GitHub Releases. Nada é publicado apenas por fazer push no app.

## Provisionamento

- **D1:** binding `DB` para `fcc-releases`. Aplique a migração antes de abrir
  o painel (`wrangler d1 migrations apply fcc-releases --remote`).
- **Login do painel por senha:** defina no Worker as variáveis
  `ADMIN_AUTH_MODE=password` e `ADMIN_EMAIL` (e-mail canônico em minúsculas).
  Aplique as migrações `0002_admin_sessions.sql` e `0003_admin_accounts.sql`.
  Cadastre a única conta no D1 em `admin_accounts`, usando uma inserção com
  parâmetros `email` e `password_verifier` e `enabled=1`. O verificador é
  derivado da senha com salt aleatório; a senha em si nunca é guardada no D1.
  Não coloque senha ou verificador no repo, nos logs ou no chat. Abra
  `/admin/login/` após provisionar a conta. Não há cadastro público.
  O binding `LOGIN_RATE_LIMIT` (já declarado em `wrangler.toml`, Wrangler
  4.36+) reduz tentativas a 5 por minuto por IP e por local Cloudflare; este
  limite é aproximado. A migração `0005_security_limits.sql` acrescenta uma janela
  global de até 60 tentativas por minuto e revoga sessões ao desativar ou alterar
  a conta. A janela curta pode limitar logins legítimos sob carga; para proteção
  adicional, configure Cloudflare Access com MFA para o painel e login,
  inclua as rotas de autenticação na aplicação Access e defina
  `ADMIN_REQUIRE_ACCESS=true` junto às variáveis de Access. Conta inexistente,
  inativa ou sem verificador válido é recusada.
- **Gerar e trocar a senha:** em diretório privado fora de qualquer repositório,
  execute `node worker/generate-admin.mjs generate /CAMINHO/privado/password /CAMINHO/privado/verifier`.
  A senha tem 144 bits aleatórios; os dois arquivos são de acesso restrito
  e nenhum valor vai para o terminal. Guarde a senha em um gerenciador de
  senhas e use o conteúdo de `verifier` no registro do D1. Depois, apague
  as cópias temporárias quando a guarda segura for confirmada. Para que o
  dono escolha a própria credencial, ele pode gerar no seu gerenciador uma
  senha aleatória de 24 caracteres ou mais em base64url e usar a opção
  `existing` com o arquivo privado correspondente. Trocar o verificador
  invalida as sessões antigas. O argumento opcional `strong` gera um verificador
  PBKDF2 de 600.000 iterações; valide primeiro o orçamento de CPU do Worker.
  Verificadores existentes de 12.000 iterações continuam aceitos, exclusivamente
  com credenciais aleatórias fortes. Cada sessão dura até 8h e o D1 guarda apenas o
  hash do token; a ação **Sair** revoga a sessão atual.
- **Cloudflare Access opcional:** sem modo por senha,
  o Worker pode usar Access, sem senha própria. Proteja na mesma aplicação
  Access as rotas `/admin`, `/admin/*`, `/api/admin` e `/api/admin/*`; mantenha
  `/` e `/api/v1/*` públicos. Configure `ACCESS_TEAM_ORIGIN` (origem
  `https://<equipe>.cloudflareaccess.com`, sem barra final), `ACCESS_AUD`
  (audiência da aplicação) e `ADMIN_EMAIL` (e-mail permitido). O Worker
  não acredita em cabeçalhos de e-mail: verifica assinatura, emissor,
  audiência, expiração e e-mail. Sem configuração, o acesso falha fechado.
- **Certificado do APK:** `APK_CERT_SHA256` (64 dígitos hex minúsculos da
  impressão digital do certificado, sem espaços nem dois pontos, da chave
  oficial de APK).
- **Secrets do Worker:** `UPDATE_SIGNING_JWK` (JWK **privado** ECDSA P-256
  exclusivo para manifestos; embuta no APK só a chave pública correspondente).
  `APK_PUBLISHER_TOKEN` (token aleatório exclusivo da Action de APK, 32
  caracteres no mínimo; não é o token do GitHub).
- **Conexão pelo painel:** aplique também `0004_github_connection.sql` e configure
  o Secret `GITHUB_CONNECTION_KEY`, de 32 bytes aleatórios codificados em
  Base64URL sem preenchimento (43 caracteres). Não reutilize a chave de
  manifesto ou a de APK. Em **Configuração → GitHub**, use **Conectar GitHub**,
  registre o app privado, instale selecionando somente o repositório abaixo e
  clique em **Verificar conexão**. A chave do GitHub App fica criptografada no D1;
  a chave usada para cifrar esse registro fica nos Secrets do Worker. Revogue
  a instalação nas configurações do GitHub caso queira retirar o acesso.
- **GitHub (configuração manual opcional):** sem uma conexão ativa, a API lê somente o repo público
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

As APIs públicas usam `PUBLIC_RATE_LIMIT` (300 consultas por minuto por IP e
local Cloudflare). Aplique as migrações e disponibilize o binding antes de
ativar esta versão. APKs registrados são novamente filtrados pelo certificado
autorizado na publicação e na consulta. No registro e na publicação, o Worker
confere tamanho e SHA-256 com o asset público retornado pelo GitHub Releases,
sem reutilizar o token de leitura do repositório Android. A verificação do
certificado dos bytes do APK continua na compilação oficial e no Android.

## Revisão de conteúdo

O painel compara commits GitHub e fixa o SHA escolhido no momento de salvar.
O contrato legado (protocolo 1) distribui somente `updates/home.json`,
dados estruturados com formato
`{"schema":1,"title":"Novidades","message":"Texto do aviso","tone":"info"}`.
`tone` é opcional: `neutral`, `info` ou `success`. O protocolo 2 também aceita `updates/interface.json`, com
`{"schema":1,"welcome":"Como posso ajudar?","spacingDp":16}`.
O app interpreta a saudação e o espaçamento por componentes Compose nativos.
Uma publicação pode incluir ambos os arquivos, verificados no mesmo commit;
apenas os metadados são gravados numa única transação. O protocolo 2 oferece a última revisão de cada
recurso para a versão-alvo: omitir um recurso numa publicação não o remove.
Retirar a publicação mais recente de um recurso o remove do lote, sem reativar
automaticamente uma revisão anterior. O manifesto v2 registra a retirada
assinada por caminho e revisão em `withdrawn`, inclusive quando todos os
recursos foram retirados, para impedir a reativação de versões antigas. Clientes legados
continuam recebendo apenas publicações antigas do protocolo 1. Nenhum Kotlin, DEX, HTML,
JavaScript ou biblioteca remota é executado. Para novas publicações, o D1 guarda
caminho, commit, tamanho e SHA-256, não os bytes: o app baixa o recurso diretamente
do commit imutável no GitHub e verifica o hash informado no manifesto assinado.
A remoção é lógica, com trilha de auditoria; arquivos legados retirados continuam
respondendo 404 pela API. O catálogo não lista retirados nem traz o link do APK; o app o recebe somente no manifesto assinado.
Retirar um anúncio não apaga um APK do GitHub Releases nem desinstala o APK de
um usuário.

`GET /api/v1/update?versionCode=132&revision=0` responde envelope JSON
`{payload,signature}` (base64url sem padding). `payload` é o JSON em UTF-8
assinado por ECDSA P-256 com SHA-256; a assinatura WebCrypto é `r || s` (64
bytes). O manifesto vincula `forVersionCode`, registra `issuedAt` e
`expiresAt` em segundos Unix, e contém `apk` e `content` anuláveis. O app deve
validar chave, assinatura, versão/intervalo de validade e cada SHA-256 antes de
usar os bytes. Informe a maior revisão vista, inclusive após remoção. No protocolo 1, a API não oferece revisões anteriores à informada e devolve
`content:null` sem revisão compatível segura para aquele cliente.
Use `protocol=2` para receber o estado completo por recurso, com as marcas de
retirada; o cliente v2 verifica a monotonicidade de cada origem de recurso e
aceita apenas URLs canônicas do repositório e commit assinados.

Ao selecionar arquivos não compatíveis com recursos remotos, o painel
encaminha a revisão para o fluxo de APK e filtra compilações registradas pelo
commit selecionado. A compilação é iniciada separadamente no GitHub; o Worker
continua com acesso somente de leitura ao repositório de código. A instalação
do APK completo requer confirmação do Android.

## Teste

`npm test` (Node 22.13+ com `node:sqlite`). Executa migração e consultas SQL em
SQLite real com um adaptador D1 local, JWTs de teste assinados, GitHub e rate limiter simulados, PBKDF2 e sessões reais no SQLite.
Não é teste de deploy, Cloudflare Access real ou instalação Android.
