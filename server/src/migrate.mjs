#!/usr/bin/env node
/** 念孤工具箱 · 云端服务 · 执行数据库迁移（幂等） */
import { runMigrations, closeDb, dbKind } from './db.mjs'
const applied = await runMigrations()
console.log('db=' + dbKind(), 'applied=' + (applied.length ? applied.join(',') : 'none'))
await closeDb()
