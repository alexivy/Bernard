// Apply before styles/first paint. No instance settings or authentication data.
(() => {
  const key = 'bernard-observer-theme';
  let theme;
  try { theme = localStorage.getItem(key); } catch { /* Private/blocked storage. */ }
  if (theme !== 'light' && theme !== 'dark') {
    try { theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; }
    catch { theme = 'light'; }
  }
  const apply = () => { document.documentElement.dataset.theme = theme; };
  apply();
  document.addEventListener('DOMContentLoaded', () => {
    const button = document.getElementById('theme-toggle');
    if (!button) return;
    const label = () => {
      button.textContent = '深色模式';
      button.setAttribute('aria-pressed', String(theme === 'dark'));
      button.title = theme === 'dark' ? '切换为浅色模式' : '切换为深色模式';
    };
    label();
    button.addEventListener('click', () => {
      theme = theme === 'dark' ? 'light' : 'dark'; apply(); label();
      try { localStorage.setItem(key, theme); } catch { /* Keep the in-page choice. */ }
    });
  });
})();
