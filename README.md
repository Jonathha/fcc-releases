# FCC Releases

Painel administrativo, catálogo público e API de distribuição de APKs do Free
Claude Code. O Worker e as páginas vivem neste repositório. Metadados ficam no
D1. A distribuição aceita tanto APKs do painel quanto links externos. O R2 armazena os APKs gerados pelo painel e as publicações antigas do site.

## Provisionamento

- Configure o D1 `fcc-releases` no binding `DB` e aplique as migrações com
  `wrangler d1 migrations apply fcc-releases --remote`.
- Crie o bucket privado com `wrangler r2 bucket create fcc-release-apks`. O
  binding `APK_STORE` está declarado em `wrangler.toml`.
- Configure `APK_CERT_SHA256` com a impressão digital oficial do certificado
  Android, em 64 dígitos hexadecimais minúsculos.
- Configure os Secrets `UPDATE_SIGNING_JWK`, com a chave privada ECDSA P-256
  que assina manifestos. O registro de novas compilações usa a assinatura da própria build,
  validada pela chave pública `APK_BUILD_PUBLIC_KEY` na configuração do Worker.
  O fluxo legado via GitHub ainda usa `APK_PUBLISHER_TOKEN`, se configurado.
- Configure o acesso administrativo por Cloudflare Access ou pelo modo de
  senha descrito abaixo. O painel deve exigir MFA ou senha forte e aleatória.

### Painel por senha

Defina `ADMIN_AUTH_MODE=password` e `ADMIN_EMAIL` em minúsculas no Worker.
Aplique as migrações `0002_admin_sessions.sql`, `0003_admin_accounts.sql` e
`0005_security_limits.sql`. Gere uma senha e seu verificador em diretório
privado com `node worker/generate-admin.mjs generate /CAMINHO/PRIVADO/senha
/CAMINHO/PRIVADO/verificador`. Registre somente o verificador em
`admin_accounts`. A senha nunca deve ir para o repositório, logs ou mensagens.

O login permite cinco tentativas por minuto por IP e limita globalmente as
tentativas em D1. As sessões duram até 30 dias. Alterar a conta invalida as
sessões existentes.

### Cloudflare Access

Como alternativa ao modo por senha, proteja `/admin`, `/admin/*`, `/api/admin`
e `/api/admin/*` com uma aplicação Access. Configure `ACCESS_TEAM_ORIGIN`,
`ACCESS_AUD` e `ADMIN_EMAIL`. O Worker valida assinatura, emissor, audiência,
expiração e e-mail do token. Sem configuração, o painel falha fechado.

## Conectar a compilação

Instale um GitHub App apenas em `Jonathha/free-claude-code` com permissão
de leitura e escrita em Actions. No Worker, configure `GITHUB_APP_ID` e
`GITHUB_INSTALLATION_ID` e salve o PEM privado do GitHub App como segredo
`GITHUB_APP_KEY`. Essa chave é exclusiva da integração. As credenciais de
assinatura do APK permanecem no ambiente release do GitHub.

O painel dispara apenas `git-runtime.yml` na main com a opção de release.
Mantenha as variáveis e secrets de release do projeto Android, incluindo
`FCC_UPDATE_BASE_URL` igual a `https://fcc-releases.jogonesteterp.workers.dev`.
O Worker confere a prova assinada e os hashes das partes antes de liberar
o APK para download privado. A publicação é uma ação separada.
As tabelas adicionais são criadas de modo idempotente no D1 pelo Worker.

## Publicar um APK

Em Compilações, informe nome e código da versão e escolha Gerar APK.
Quando estiver pronto, escolha Distribuir. Para publicar um link externo,
use Nova atualização e informe a versão, código e URL HTTPS direta. O Worker
lê o arquivo para calcular SHA-256 e tamanho. O Android verifica o pacote e o
certificado antes da instalação.

O alcance padrão contempla todas as versões anteriores. As opções restritas
salvam o hash mais recentemente publicado de cada um dos últimos um ou três
códigos menores que o destino. Exigem o app com presença verificada.
A restrição controla as ofertas e o download no R2 do painel. Os links
externos continuam sujeitos às regras da hospedagem de origem.
Pausar e excluir interrompem a oferta. Excluir o link preserva o histórico
de versões, os hashes e os artefatos da Action.

## Atualização do próprio site

No painel administrativo, **Atualizar site** compara o commit em produção
com a main de `Jonathha/fcc-releases`. O botão usa o **Deploy Hook** dos
Workers Builds, criado para a main em Configurações → Builds da Cloudflare.
Guarde a URL exclusivamente no segredo `FCC_SITE_DEPLOY_HOOK`. A ação não
executa a compilação Android nem publica APKs.

Use o comando normal `wrangler deploy` no Workers Builds. Ele inclui
automaticamente o commit, a identidade da compilação e as migrações de
`migrations/site/` no Worker. A aba confirma a implantação pelo identificador
do build solicitado, não pela resposta inicial do gatilho. Se a consulta ao
GitHub estiver indisponível, o gatilho ainda pode implantar a main. O D1 aplica cada migração
do site ao abrir ou acompanhar essa aba após o deploy, com registro do
hash e aplicação em transação. Se a aba for fechada, a sincronização
acontece na próxima visita a ela.

Para o D1, acrescente **um novo SQL numerado em `migrations/site/`** com uma
operação aditiva: criar tabela ou índice, ou adicionar coluna. Não edite
migrações já aplicadas. Os SQLs antigos na raiz de `migrations/` não entram
nesse fluxo e não são reexecutados. Migrações destrutivas ficam fora da
atualização automática e exigem manutenção separada.

## Atividade

A versão release envia presença a cada minuto em primeiro plano. O Worker
considera online o dispositivo visto nos últimos 150 segundos. A identidade
é um hash do ID Android por app e perfil. O painel conta IDs verificados,
que podem mudar após uma restauração. O D1 guarda a última atividade,
a versão, o hash do APK e a chave pública. A validação exige atestado de
hardware confiável, inicialização verificada e certificado do app oficial.
Versões antigas sem presença e aparelhos sem atestado aceito não entram
na contagem. O alcance padrão continua disponível para esses aparelhos.

## Manifesto e integridade

`GET /api/v1/update?versionCode=132&protocol=4` retorna `{payload,signature}`.
O `payload` é JSON UTF-8 assinado com ECDSA P-256 e SHA-256. Ele identifica a
versão Android de destino, a janela de validade e, quando disponível, a URL do
APK, seu tamanho, SHA-256 e certificado autorizado.

O endpoint R2 permanece disponível para publicações antigas ativas. As novas
ofertas diretas não usam o bucket. O aplicativo
valida o manifesto com a chave pública embutida no build e verifica novamente o
arquivo inteiro e a identidade do pacote antes de chamar o instalador do
Android.

## Verificação local

`npm test` executa os testes do Worker com D1 SQLite local, GitHub e R2
simulados, assinatura de manifestos e autenticação administrativa. Esses testes
não fazem deploy nem instalam o APK em um dispositivo.
