try {
  if (localStorage.getItem('foogle-theme') === 'dark') document.documentElement.dataset.consoleTheme = 'dark';
} catch { /* Theme preferences are optional. */ }

const form = document.getElementById('login-form');
const feedback = document.getElementById('login-error');
const button = form.querySelector('button');

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (button.disabled) return;
  const fields = new FormData(form);
  const next = new URLSearchParams(location.search).get('next');
  feedback.hidden = true;
  button.disabled = true;
  button.textContent = '正在登录…';
  form.setAttribute('aria-busy', 'true');
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: fields.get('email'), password: fields.get('password'), next })
    });
    const result = await response.json();
    if (response.ok && result.ok) {
      location.assign(result.redirect || '/');
      return;
    }
    feedback.textContent = result.error || '登录失败，请重试。';
  } catch {
    feedback.textContent = '无法连接服务，请重试。';
  }
  feedback.hidden = false;
  button.disabled = false;
  button.textContent = '登录';
  form.removeAttribute('aria-busy');
});
