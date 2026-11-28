import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './index.css'

// Точка входа: весь интерфейс собирается в App, чтобы загрузка состояния
// (нужен ли мастер установки, кто вошёл) была в одном месте.
const container = document.getElementById('root')
if (!container) throw new Error('Не найден контейнер #root')

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
