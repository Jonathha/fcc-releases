# FCC Releases

Painel administrativo, catálogo público e API de distribuição de APKs do Free
Claude Code. O Worker e as páginas vivem neste repositório. Metadados ficam no
D1. Para novas ofertas, o aplicativo baixa o APK da hospedagem escolhida pelo administrador. O R2 continua apenas para as publicações antigas do site.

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

## Publicar um APK

1. Compile e assine o APK com o código de versão e certificado oficiais.
2. A Action assina os metadados da compilação com a keystore do APK e registra a
   prova em `POST /api/internal/apk/proof`. O Worker verifica a assinatura pela
   chave pública fixada. O registro não publica nada.
3. Hospede o APK exato em qualquer serviço que forneça um link HTTPS direto,
   estável e sem login. O painel não baixa o arquivo para testar o link.
4. No painel, cole o link da última compilação assinada, informe o título
   e as notas e clique em Publicar. A oferta inclui todas as versões anteriores.

O site entrega um manifesto assinado com a URL e os dados da compilação
oficial. O app baixa da origem escolhida e exige o mesmo tamanho, SHA-256,
pacote, versão e certificado antes de abrir o instalador Android. Uma URL
que devolve outro arquivo não instala. O catálogo público não exibe a
URL da hospedagem e a retirada interrompe novas ofertas.

As ofertas diretas exigem protocolo 4 (app 1.2 ou posterior).
A versão anterior conserva as ofertas, o transporte e a compatibilidade antigos
(protocolo até 3). O modo direto reaproveita as tabelas existentes do D1;
não há migração nova nem retirada de ofertas antigas.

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
