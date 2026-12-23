/**
 * 念孤工具箱 · 云端服务 · 数据库适配层
 *
 * 两种模式：
 *   - DATABASE_URL 存在 → 使用真实 PostgreSQL（pg 连接池，生产环境）
 *   - 没有 DATABASE_URL → 使用 PGlite（嵌入式 PostgreSQL 兼容引擎，本地开发 / 自动测试）
 *
 * 这两种模式使用同一份 SQL 迁移文件（migrations/*.sql），业务代码不区分。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(__dirname, '..')

let impl = null
let kind = ''

export async function openDb() {
  if (impl) return impl
  if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg')
    impl = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 })
    // p23 修复：pg Pool 无 exec()，补转发到 query（与服务器副本补丁等价）
    if (typeof impl.exec !== 'function') {
      impl.exec = async (sql) => { const r = await impl.query(sql); return Array.isArray(r) ? r[r.length - 1] : r }
    }
    kind = 'postgresql'
  } else {
    const { PGlite } = await import('@electric-sql/pglite')
    const dir = process.env.PGLITE_DIR || path.join(SERVER_ROOT, 'data', 'pgdata')
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    impl = new PGlite(dir)
    kind = 'pglite'
  }
  return impl
}

export function dbKind() { return kind }

export async function query(text, params = []) {
  const db = await openDb()
  const r = await db.query(text, params)
  return r.rows
}

export async function one(text, params = []) {
  const rows = await query(text, params)
  return rows[0] || null
}

export async function exec(sql) {
  const db = await openDb()
  await db.exec(sql)
}

export async function closeDb() {
  if (!impl) return
  try { await impl.end?.() ?? await impl.close?.() } catch { /* ignore */ }
  impl = null
}

export const MIGRATIONS_DIR = path.join(SERVER_ROOT, 'migrations')

export async function runMigrations() {
  const db = await openDb()
  await db.exec('create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())')
  const done = new Set((await query('select id from schema_migrations')).map((r) => r.id))
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()
  const applied = []
  for (const f of files) {
    if (done.has(f)) continue
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8')
    await db.exec(sql)
    await query('insert into schema_migrations (id) values ($1)', [f])
    applied.push(f)
  }
  return applied
}
