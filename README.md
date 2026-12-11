# FCC Releases

Painel administrativo, catálogo público e API de distribuição de APKs do Free
Claude Code. O Worker e as páginas vivem neste repositório. Metadados ficam no
D1 e os APKs publicados são baixados do GitHub e armazenados no R2 privado.

## Provisionamento

- Configure o D1 `fcc-releases` no binding `DB` e aplique as migrações com
  `wrangler d1 migrations apply fcc-releases --remote`.
- Crie o bucket privado com `wrangler r2 bucket create fcc-release-apks`. O
  binding `APK_STORE` está declarado em `wrangler.toml`.
- Configure `APK_CERT_SHA256` com a impressão digital oficial do certificado
  Android, em 64 dígitos hexadecimais minúsculos.
- Configure os Secrets `UPDATE_SIGNING_JWK`, com a chave privada ECDSA P-256
  que assina manifestos, e `APK_PUBLISHER_TOKEN`, com um token aleatório de ao
  menos 32 caracteres usado apenas pelo pipeline de APK.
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
tentativas em D1. As sessões duram até oito horas. Alterar a conta invalida as
sessões existentes.

### Cloudflare Access

Como alternativa ao modo por senha, proteja `/admin`, `/admin/*`, `/api/admin`
e `/api/admin/*` com uma aplicação Access. Configure `ACCESS_TEAM_ORIGIN`,
`ACCESS_AUD` e `ADMIN_EMAIL`. O Worker valida assinatura, emissor, audiência,
expiração e e-mail do token. Sem configuração, o painel falha fechado.

## Publicar um APK

1. Compile e assine o APK com o código de versão e certificado oficiais.
2. Publique o APK em uma GitHub Release pública de
   `Jonathha/fcc-releases`.
3. O pipeline oficial valida pacote, versão, certificado, tamanho e SHA-256 e
   registra esses metadados em `POST /api/internal/apk` usando
   `APK_PUBLISHER_TOKEN`.
4. Copie a URL exata do asset `.apk`, abra o painel e valide o link.
5. Informe o título, as notas e a menor versão compatível, depois publique.

O Worker confirma a URL contra a release pública e contra o registro assinado
pelo pipeline. Ele baixa o APK do GitHub e grava os bytes no R2 antes de criar a
oferta no D1. O celular consulta o manifesto assinado e baixa o APK pelo próprio
site. SHA-256, pacote, versão e certificado são conferidos antes de abrir o
instalador Android. A instalação pede confirmação do usuário.

O endpoint público do APK exige uma oferta ativa que corresponda ao código de
versão e ao SHA-256. Retirar uma oferta remove o objeto do R2 e impede novos
downloads. O catálogo público não revela a URL do GitHub nem lista versões
retiradas.

Clientes anteriores ao protocolo 3 recebem temporariamente a URL original do
GitHub para permitir a migração inicial do app instalado. O APK com protocolo 3
usa o arquivo hospedado pelo site. Clientes antigos de conteúdo recebem uma
retirada assinada das duas configurações remotas legadas. A migração D1 0006
remove os registros antigos de revisão de conteúdo e as tabelas da conexão
GitHub que eram exclusivas daquele recurso.

## Manifesto e integridade

`GET /api/v1/update?versionCode=132&protocol=3` retorna `{payload,signature}`.
O `payload` é JSON UTF-8 assinado com ECDSA P-256 e SHA-256. Ele identifica a
versão Android de destino, a janela de validade e, quando disponível, a URL do
APK no próprio Worker, seu tamanho, SHA-256 e certificado autorizado.

O APK permanece privado no R2. A URL pública do site só entrega um objeto
quando o D1 contém uma publicação ativa com o mesmo código e hash. O aplicativo
valida o manifesto com a chave pública embutida no build e verifica novamente o
arquivo inteiro e a identidade do pacote antes de chamar o instalador do
Android.

## Verificação local

`npm test` executa os testes do Worker com D1 SQLite local, GitHub e R2
simulados, assinatura de manifestos e autenticação administrativa. Esses testes
não fazem deploy nem instalam o APK em um dispositivo.
