#!/usr/bin/env node
/**
 * 念孤工具箱 · 独立运营管理后台入口（默认 127.0.0.1:8801）
 * 同时提供后台静态页面（server/admin/*）与管理 API。
 */
import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdminApp, seedAdmin, seedSourceConfigs } from './app-admin.mjs'
import { runMigrations, closeDb } from './db.mjs'
import { startScheduler, stopScheduler } from './dispatch.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.ADMIN_PORT || 8801)
const HOST = process.env.ADMIN_HOST || '127.0.0.1'

await runMigrations()
await seedAdmin()
await seedSourceConfigs()

const app = createAdminApp()
// 静态管理后台（独立页面，无 App 入口）
app.use(express.static(path.join(__dirname, '..', 'admin')))
app.get('/', (_req, res) => res.redirect('/login.html'))
app.get('/admin', (_req, res) => res.redirect('/login.html'))

const srv = app.listen(PORT, HOST, () => console.log(`[niangu-admin] listening on http://${HOST}:${PORT}`))
// 第二十四轮：数据源智能调度定时器随 admin 进程（DISPATCH_AUTOSTART=0 可关，测试用）
if (process.env.DISPATCH_AUTOSTART !== '0') startScheduler()
process.on('SIGTERM', async () => { stopScheduler(); srv.close(); await closeDb(); process.exit(0) })
