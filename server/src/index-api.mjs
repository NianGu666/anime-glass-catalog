#!/usr/bin/env node
/** 念孤工具箱 · 云端用户 API 入口（默认 127.0.0.1:8800） */
import { createApiApp } from './app-api.mjs'
import { runMigrations, closeDb } from './db.mjs'

const PORT = Number(process.env.API_PORT || 8800)
const HOST = process.env.API_HOST || '127.0.0.1'

await runMigrations()
const app = createApiApp()
const srv = app.listen(PORT, HOST, () => console.log(`[niangu-api] listening on http://${HOST}:${PORT}`))
process.on('SIGTERM', async () => { srv.close(); await closeDb(); process.exit(0) })
