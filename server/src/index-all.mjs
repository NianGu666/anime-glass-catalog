#!/usr/bin/env node
/**
 * 念孤工具箱 · 云端服务 · 本地联合启动（开发/内测用）
 * 同一进程同时监听用户 API(8800) 与独立管理后台(8801)，共享同一个数据库。
 * 生产部署请分别运行 index-api.mjs 与 index-admin.mjs，并设置 DATABASE_URL 指向同一个 PostgreSQL。
 */
import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApiApp } from './app-api.mjs'
import { createAdminApp, seedAdmin, seedSourceConfigs } from './app-admin.mjs'
import { runMigrations, closeDb } from './db.mjs'
import { startScheduler, stopScheduler } from './dispatch.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const API_PORT = Number(process.env.API_PORT || 8800)
const ADMIN_PORT = Number(process.env.ADMIN_PORT || 8801)
const HOST = process.env.API_HOST || '127.0.0.1'

await runMigrations(); await seedAdmin(); await seedSourceConfigs()

const api = createApiApp()
const admin = createAdminApp()
admin.use(express.static(path.join(__dirname, '..', 'admin')))
admin.get('/', (_req, res) => res.redirect('/login.html'))

const s1 = api.listen(API_PORT, HOST, () => console.log(`[niangu-api] listening on http://${HOST}:${API_PORT}`))
const s2 = admin.listen(ADMIN_PORT, HOST, () => console.log(`[niangu-admin] listening on http://${HOST}:${ADMIN_PORT}`))
// 第二十四轮：调度定时器随 admin 侧（本地联合启动同进程；DISPATCH_AUTOSTART=0 可关）
if (process.env.DISPATCH_AUTOSTART !== '0') startScheduler()
process.on('SIGTERM', async () => { stopScheduler(); s1.close(); s2.close(); await closeDb(); process.exit(0) })
