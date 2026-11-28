import { createRequire } from 'node:module'

// Мост к экспериментальному node:sqlite для тестов. Vite 5 не считает
// node:sqlite встроенным модулем (его нет в module.builtinModules на Node 22)
// и пытается искать пакет «sqlite» в node_modules. Поэтому грузим настоящий
// драйвер через require в обход сборщика.
const require = createRequire(import.meta.url)
const sqlite = require('node:sqlite') as typeof import('node:sqlite')

export const DatabaseSync = sqlite.DatabaseSync
