import { createInterface } from 'node:readline/promises'
import { openDatabase } from './db.js'
import { lanAddresses, loadConfig } from './env.js'
import { isInitialized, runSetup, setupFromEnv, type SetupInput } from './setup.js'
import { HttpError } from './util.js'

// Мастер установки в терминале: `npm run setup` или
// `docker compose run --rm app npm run setup`.
// Нужен, когда удобнее ввести данные в консоли, а не в браузере.

function printHelp(): void {
  console.log(`
SelfCRM Retail — первичная установка

Мастер спросит реквизиты организации, администратора и первую торговую точку.
Если система уже настроена, ничего не меняется.

Без вопросов можно так:
  SELCRM_ADMIN_LOGIN=admin SELCRM_ADMIN_PASSWORD=... npm run setup
`)
}

async function askHidden(question: string): Promise<string> {
  process.stdout.write(question)
  const stdin = process.stdin
  if (!stdin.isTTY) {
    // Без терминала (например, `npm run setup < answers.txt`) эхо отключить
    // нельзя — читаем строку как обычно.
    const rl = createInterface({ input: stdin, output: process.stdout })
    const answer = await rl.question('')
    rl.close()
    return answer.trim()
  }
  return new Promise<string>((resolvePromise, rejectPromise) => {
    stdin.resume()
    stdin.setRawMode(true)
    stdin.setEncoding('utf8')
    let value = ''
    const cleanup = (): void => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', onData)
    }
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          cleanup()
          process.stdout.write('\n')
          resolvePromise(value)
          return
        }
        if (char === '\u0003') {
          cleanup()
          process.stdout.write('\n')
          rejectPromise(new Error('Установка отменена'))
          return
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1)
          continue
        }
        value += char
      }
    }
    stdin.on('data', onData)
  })
}

async function ask(rl: ReturnType<typeof createInterface>, question: string, fallback = ''): Promise<string> {
  const answer = (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim()
  return answer || fallback
}

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp()
    return
  }

  const config = loadConfig()
  const db = openDatabase(config.dbFile)

  try {
    if (isInitialized(db)) {
      console.log('Система уже настроена — менять данные установки не нужно.')
      console.log(`База: ${config.dbFile}`)
      return
    }

    // Переменные окружения позволяют пройти установку скриптом.
    const fromEnv = setupFromEnv(db, process.env)
    if (fromEnv) {
      console.log(`Готово: администратор «${fromEnv.login}» создан из переменных окружения.`)
    } else {
      console.log('\nSelfCRM Retail — установка\n')
      console.log('Данные можно изменить позже в разделе «Настройки».\n')

      const rl = createInterface({ input: process.stdin, output: process.stdout })
      let input: SetupInput
      try {
        const companyName = await ask(rl, 'Название организации (для документов)', '')
        const pointName = await ask(rl, 'Название первой торговой точки', 'Основная точка')
        const pointAddress = await ask(rl, 'Адрес точки (необязательно)', '')
        const adminName = await ask(rl, 'Имя администратора', 'Администратор')
        const adminLogin = await ask(rl, 'Логин администратора', 'admin')
        const adminPassword = await askHidden('Пароль администратора (не короче 8 символов): ')
        const repeat = await askHidden('Повторите пароль: ')
        if (adminPassword !== repeat) throw new Error('Пароли не совпадают')
        input = {
          adminName,
          adminLogin,
          adminPassword,
          pointName,
          pointAddress,
          company: { name: companyName },
        }
      } finally {
        rl.close()
      }

      const admin = runSetup(db, input)
      console.log(`\nГотово: администратор «${admin.login}» и точка «${input.pointName}» созданы.`)
    }

    console.log('\nОткройте интерфейс в браузере:')
    console.log(`  http://localhost:${config.port}`)
    for (const address of lanAddresses()) {
      console.log(`  http://${address}:${config.port}`)
    }
    console.log('')
  } catch (error) {
    if (error instanceof HttpError) {
      console.error(`\nНе удалось установить: ${error.message}`)
    } else if (error instanceof Error) {
      console.error(`\nНе удалось установить: ${error.message}`)
    } else {
      console.error('\nНе удалось установить: неизвестная ошибка')
    }
    process.exitCode = 1
  } finally {
    db.close()
  }
}

void main()
