// Тема ставится до отрисовки, чтобы не было «мигания» светлого экрана.
// Отдельный файл, а не inline-скрипт: production-CSP разрешает только 'self'.
;(function () {
  try {
    var saved = localStorage.getItem('selfcrm-retail:theme')
    var dark = saved
      ? saved === 'dark'
      : window.matchMedia('(prefers-color-scheme: dark)').matches
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light')
  } catch (e) {
    // Приватный режим или отключённый localStorage: тема останется системной.
  }
})()
