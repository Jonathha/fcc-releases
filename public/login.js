import { api } from '/common.js';

const form = document.querySelector('#login-form');
const input = document.querySelector('#login-password');
const toggle = document.querySelector('#show-password');
const submit = document.querySelector('#login-submit');
const status = document.querySelector('#login-status');
const errorBox = document.querySelector('#login-error');
const email = document.querySelector('#login-email');
let pending = false;

api('/api/admin/session').then(() => {
  if (!pending) window.location.replace('/admin/');
}).catch(() => {
  // Sem sessão ativa, o formulário continua disponível.
});

toggle.addEventListener('change', () => {
  input.type = toggle.checked ? 'text' : 'password';
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (pending) return;
  pending = true;
  submit.disabled = true;
  submit.textContent = 'Entrando…';
  status.hidden = false;
  status.textContent = 'Validando acesso…';
  errorBox.hidden = true;
  let leaving = false;
  try {
    const reply = await api('/api/auth/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({email: email.value.trim(), password: input.value}),
    });
    if (reply?.ok !== true) throw new Error('Não foi possível confirmar o acesso.');
    leaving = true;
    input.value = '';
    window.location.replace('/admin/');
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    input.focus();
    input.select();
  } finally {
    if (!leaving) {
      pending = false;
      submit.disabled = false;
      submit.textContent = 'Entrar';
      status.hidden = true;
    }
  }
});
