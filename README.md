# FCC Releases

Painel administrativo, catálogo público e API de distribuição de APKs do Free
Claude Code. O Worker e as páginas vivem neste repositório. Metadados ficam no
D1. A distribuição aceita tanto APKs do painel quanto links externos. O R2 armazena os APKs gerados pelo painel e as publicações antigas do site.

## Provisionamento

- Configure o D1 `fcc-releases` no binding `DB`. Só use
  `wrangler d1 migrations apply fcc-releases --remote` em um banco novo e vazio.
  No banco existente, preserve os dados e use o fluxo aditivo de **Atualizar site**:
  a migração histórica `0006_apk_only.sql` remove dados e tabelas de conteúdo.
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

Atualize primeiro o workflow Android na main. Configure no GitHub um webhook
JSON de eventos `workflow_run` em `/api/internal/apk/workflow` na origem do
Worker. Use o mesmo segredo aleatório no webhook e em `WORKFLOW_SECRET` no
Worker. O painel consulta o D1. O botão Atualizar reconcilia execuções
pendentes com o GitHub quando necessário. Sem webhook, a prova final ainda
registra o resultado, mas falhas anteriores ao envio exigem essa consulta.

Em Compilações, dê um nome opcional à OB. O destino é sempre o R2 privado.
O nome da OB pode ser diferente do versionName. O código interno avança a partir do maior registro
conhecido. Confira se o D1 contém a versão mais recente já distribuída antes
da primeira compilação. O painel não recupera números de bancos externos.

- **R2** guarda as partes de 32 MiB em `releases/<sha256>/<índice>`.
  Mantenha o bucket privado, sem domínio público ou r2.dev. O D1 recebe
  o registro da compilação e da OB em lote após a conferência das partes.
- A Action não disponibiliza o APK assinado como artefato. Em uma execução
  de release, o APK de depuração também fica fora dos artefatos.

### Liberar uma OB e publicar uma atualização

1. Após a conferência da compilação, a nova OB aparece em **OB das Versões**
   como **Aguardando liberação**. O administrador pode baixar o APK privado.
   O Worker recusa a presença com HTTP 423 e a OB fica fora da Distribuição.
2. Use **Liberar OB** e confirme o código e o SHA-256. O Worker passa a
   aceitar o cadastro de instalações legítimas, inclusive de um APK recebido
   por fora do atualizador. O atestado Android, a assinatura e os bloqueios
   continuam obrigatórios. O arquivo permanece privado no R2.
3. Em **Distribuição → Nova atualização**, selecione uma OB ativa,
   escolha a origem e o público e use **Publicar**. Para links externos,
   informe o HTTPS direto do mesmo APK registrado. O protocolo 3 recebe
   arquivos R2 e o protocolo 4 aceita também links externos.

Pausar ou excluir uma oferta preserva a autorização da OB. Retomar exige
uma OB ativa. Versões já cadastradas mantêm o estado anterior, inclusive
as antigas sem política explícita. Reenviar uma prova de compilação não
altera o estado. O Worker cria o gatilho e as consultas do D1 na inicialização.

**Apagar OB** retira a combinação de código e SHA-256 de todas as abas,
inclusive da seleção manual, dos filtros e dos gráficos. O painel mantém
as instalações e o histórico das ofertas por revisão. A exclusão preserva
o APK, a política de acesso e as ofertas existentes. Para interromper a
distribuição, pause ou exclua o link. Uma OB apagada não pode voltar a
ser publicada ou retomada. Novos públicos restritos ignoram OBs apagadas.

O alcance padrão contempla todas as versões anteriores. As opções restritas
salvam o hash mais recentemente publicado de cada um dos últimos um ou três
códigos menores que o destino. Exigem o app com presença verificada.
A restrição controla as ofertas e o download no R2 do painel. Os links
externos continuam sujeitos às regras da hospedagem de origem.
Pausar e excluir interrompem a oferta. Excluir o link preserva o histórico
de versões, os hashes e as partes no R2.

Em Compilações ou OB das Versões, **Apagar do R2** exige confirmação.
O Worker encerra as ofertas desse arquivo no D1, impede reenvios da mesma
prova e remove os objetos do bucket. A OB e as publicações externas ficam
preservadas. Se a remoção não for confirmada, use **Concluir exclusão** na
aba de OBs. Para substituir um APK apagado, gere um novo código Android.

## Atualização do próprio site

No painel administrativo, **Atualizar site** mostra a revisão em produção.
O botão usa o **Deploy Hook** dos Workers Builds, ligado à main de
`Jonathha/fcc-releases` em Configurações → Builds da Cloudflare. A Cloudflare
busca a revisão; essa aba não chama a API do GitHub.
Guarde a URL exclusivamente no segredo `FCC_SITE_DEPLOY_HOOK`. A ação não
executa a compilação Android nem publica APKs.

Use o comando normal `wrangler deploy` no Workers Builds. Ele inclui
automaticamente o commit, a identidade da compilação e as migrações de
`migrations/site/` no Worker. A aba confirma a implantação pelo identificador
do build solicitado, não pela resposta inicial do gatilho. O D1 aplica cada
migração do site ao abrir ou acompanhar essa aba após o deploy, com registro do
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
hardware confiável, certificado do app oficial e assinatura da presença.
O Worker aceita boot verificado ou o estado Android UNVERIFIED (laranja)
com bootloader desbloqueado no próprio atestado. Neste último caso o
sistema operacional pode ter sido modificado. O cadastro não comprova
que o sistema está íntegro. Falha de boot, estado desconhecido, atestado
somente de software ou cadeia inválida impedem o cadastro.
Versões antigas sem presença e aparelhos sem atestado aceito não entram
na contagem. O alcance padrão continua disponível para esses aparelhos.

A aba OB das Versões controla o acesso por código e hash. Descontinuar
retira a oferta e mantém o canal de atualização. Suspender ou bloquear
também recusa a presença e o acesso a públicos restritos. O banimento é por
identificador de perfil. Desbanir não altera o estado da OB. O catálogo
público e as atualizações gerais continuam acessíveis sem autenticação.
A medida não controla URLs públicas externas ou serviços de terceiros.

A frequência mede sinais de presença em primeiro plano. A atividade diária
usa UTC. A contagem de downloads mede transmissões completas do Worker,
não instalações. O app agrupa os logs por cinco minutos e aproveita a
presença assinada para enviar até 20 eventos por minuto em primeiro plano.
O Worker aceita até 24 para manter compatibilidade. Cada registro contém
horário, gravidade, origem e contexto categorizado, sem texto livre.
O índice exclusivo por instalação e UID impede que reenvios dupliquem
eventos. Os registros legados sem UID continuam disponíveis. A confirmação
do último UID só é emitida depois de gravar a transação. A consulta pagina
50 eventos por data e sequência. Defina a retenção
de logs de acordo com a política do serviço antes da operação prolongada.

O download público via R2 permite três inícios por IP em uma janela móvel
de 20 minutos. O cliente guarda o cabeçalho `X-FCC-Transfer` e envia o valor
mais recente em conjunto com `Range` para retomar. A autorização da retomada
expira com a janela e é vinculada ao endereço e ao arquivo. O HTTP 429 inclui
`Retry-After` em segundos.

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

Para validar também o streaming no runtime local, instale
`npm install --no-save --package-lock=false miniflare@4.20260730.0`
e execute `node tools/test-r2.mjs` com Node 24 na raiz do site.
O teste aceita como argumento opcional um APK maior que 32 MiB.
Ele usa chaves efêmeras e bancos isolados. Não valida o certificado
de produção nem publica o arquivo.
