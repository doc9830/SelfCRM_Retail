import { beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { inflateRawSync } from 'node:zlib'
import {
  createBackupArchive,
  pruneBackupArchives,
  saveBackupArchive,
} from '../server/backup.js'
import { openShift } from '../server/cash.js'
import { openDatabase } from '../server/db.js'
import { createOrder } from '../server/sales.js'
import { runSetup } from '../server/setup.js'
import { createProduct, listPoints } from '../server/store.js'
import type { Point } from '../shared/types.js'

// ZIP-бэкап проверяется как архив, а не как «какие-то байты»: читаем local
// headers, распаковываем manifest.json и убеждаемся, что внутри лежит SQLite.

interface ZipFile {
  name: string
  data: Buffer
}

function readLocalZip(buffer: Buffer): ZipFile[] {
  const files: ZipFile[] = []
  let offset = 0
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength
    const name = buffer.subarray(nameStart, nameStart + nameLength).toString('utf8')
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize)
    const data = method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed)
    files.push({ name, data })
    offset = dataStart + compressedSize
  }
  return files
}

let db: DatabaseSync
let point: Point
let adminId: string

beforeEach(() => {
  db = openDatabase(':memory:')
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка',
  })
  adminId = admin.id
  point = listPoints(db)[0]
  openShift(db, { pointId: point.id, authorId: adminId, openingCash: 0 })
})

describe('Резервная копия', () => {
  it('упаковывает согласованный снимок базы и manifest.json в ZIP', () => {
    const product = createProduct(db, {
      name: 'Кофе',
      sku: 'COF-1',
      unit: 'шт',
      price: 500,
      cost: 300,
      minStock: 0,
      kind: 'product',
    })
    createOrder(db, {
      pointId: point.id,
      authorId: adminId,
      items: [{ productId: product.id, qty: 1 }],
    })

    const archive = createBackupArchive(db)
    expect(archive.filename).toMatch(/^selfcrm-retail-backup-\d{4}-\d{2}-\d{2}-\d{6}\.zip$/)
    expect(archive.buffer.subarray(0, 4).toString('hex')).toBe('504b0304')

    const files = readLocalZip(archive.buffer)
    expect(files.map((file) => file.name)).toEqual([
      expect.stringMatching(/^selfcrm-retail-\d{4}-\d{2}-\d{2}-\d{6}\.db$/),
      'manifest.json',
    ])

    const database = files[0].data
    expect(database.subarray(0, 16).toString('utf8')).toBe('SQLite format 3\0')
    const manifest = JSON.parse(files[1].data.toString('utf8')) as {
      counts: { sales: number; products: number }
      schemaVersion: string
    }
    expect(manifest.counts.sales).toBe(1)
    expect(manifest.counts.products).toBe(1)
    expect(Number(manifest.schemaVersion)).toBeGreaterThanOrEqual(7)
  })

  it('сохраняет автоматические копии в каталог и оставляет последние', () => {
    const dir = mkdtempSync(join(tmpdir(), 'selfcrm-backup-schedule-'))
    try {
      const saved = saveBackupArchive(db, dir)
      expect(existsSync(saved)).toBe(true)
      expect(readdirSync(dir)).toHaveLength(1)

      const archive = createBackupArchive(db)
      for (const day of ['01', '02', '03']) {
        const path = join(dir, `selfcrm-retail-backup-2026-01-${day}-120000.zip`)
        writeFileSync(path, archive.buffer)
        // Разное время изменения задаёт порядок, по которому prune выбирает
        // самые свежие архивы.
        utimesSync(path, new Date(`2026-01-${day}T12:00:00Z`), new Date(`2026-01-${day}T12:00:00Z`))
      }
      const removed = pruneBackupArchives(dir, 3)
      expect(removed).toEqual(['selfcrm-retail-backup-2026-01-01-120000.zip'])
      expect(readdirSync(dir).filter((name) => name.endsWith('.zip'))).toHaveLength(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
