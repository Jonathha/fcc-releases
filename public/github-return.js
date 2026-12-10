import { api } from '/common.js';

const status = document.querySelector('#return-status');
const install = document.querySelector('#github-install');
const params = new URLSearchParams(location.search);
const code = params.get('code');
const state = params.get('state');
// Do not preserve the single-use GitHub code in history or send it as a referrer.
history.replaceState(null, '', location.pathname);

if (!code && !state && params.has('installation_id')) {
  // Do not trust the installation ID from the URL; Verify checks the real scoped API.
  location.replace('/admin/#configuracao');
} else try {
  if (!code || !state) throw new Error('Retorno incompleto. Comece pela configuração do painel.');
  const result = await api('/api/admin/github/finish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, state }),
  });
  if (typeof result?.installUrl !== 'string' || !/^https:\/\/github\.com\/apps\/[a-z0-9][a-z0-9-]{0,99}\/installations\/new$/.test(result.installUrl)) {
    throw new Error('O endereço de instalação não foi confirmado. Volte à configuração.');
  }
  status.textContent = 'Integração criada. Na instalação, selecione apenas o repositório Jonathha/free-claude-code.';
  install.href = result.installUrl;
  install.hidden = false;
} catch (error) {
  status.textContent = error?.status === 401
    ? 'A sessão do painel expirou. Entre novamente e comece a conexão em Configuração.'
    : error.message;
}
