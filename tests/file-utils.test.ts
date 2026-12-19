import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanDirectory, copyDirectorySafe, copyFileSafe, removeRecursive } from '@/utils/file'

describe('file utils', () => {
    let tempDir: string

    beforeEach(() => {
        tempDir = join(tmpdir(), `backup-file-utils-test-${Date.now()}`)
        mkdirSync(tempDir, { recursive: true })
    })

    afterEach(() => {
        if (existsSync(tempDir)) {
            rmSync(tempDir, { recursive: true, force: true })
        }
    })

    describe('copyFileSafe', () => {
        it('应该复制文件内容并覆盖已有目标文件', async () => {
            const source = join(tempDir, 'source.txt')
            const destination = join(tempDir, 'destination.txt')
            writeFileSync(source, 'source-data')
            writeFileSync(destination, 'old-data')

            const usedSqliteBackup = await copyFileSafe(source, destination)

            expect(usedSqliteBackup).toBe(false)
            expect(readFileSync(destination, 'utf-8')).toBe('source-data')
        })

        it('应该识别普通非 SQLite 的 .db 文件并回退到分块复制', async () => {
            const source = join(tempDir, 'plain.db')
            const destination = join(tempDir, 'plain-copy.db')
            writeFileSync(source, 'not a sqlite database')

            const usedSqliteBackup = await copyFileSafe(source, destination)

            expect(usedSqliteBackup).toBe(false)
            expect(readFileSync(destination, 'utf-8')).toBe('not a sqlite database')
        })
    })

    describe('copyDirectorySafe', () => {
        it('应该递归复制目录结构并保留符号链接本身', async () => {
            const source = join(tempDir, 'source')
            const destination = join(tempDir, 'destination')
            mkdirSync(join(source, 'nested'), { recursive: true })
            writeFileSync(join(source, 'a.txt'), 'a')
            writeFileSync(join(source, 'nested', 'b.txt'), 'b')
            if (process.platform !== 'win32') {
                symlinkSync('a.txt', join(source, 'link'))
            }

            await copyDirectorySafe(source, destination)

            expect(readFileSync(join(destination, 'a.txt'), 'utf-8')).toBe('a')
            expect(readFileSync(join(destination, 'nested', 'b.txt'), 'utf-8')).toBe('b')
            if (process.platform !== 'win32') {
                expect(readlinkSync(join(destination, 'link'))).toBe('a.txt')
            }
        })

        it('应该复制单个文件源', async () => {
            const source = join(tempDir, 'single.txt')
            const destination = join(tempDir, 'single-copy.txt')
            writeFileSync(source, 'single')

            await copyDirectorySafe(source, destination)

            expect(readFileSync(destination, 'utf-8')).toBe('single')
        })

        it('目录中的 SQLite 应使用在线备份并跳过 WAL 边车文件', async () => {
            let sqlite: typeof import('node:sqlite')
            try {
                sqlite = await import('node:sqlite')
            } catch {
                return
            }
            if (typeof sqlite.backup !== 'function') {
                return
            }

            const source = join(tempDir, 'sqlite-source')
            const destination = join(tempDir, 'sqlite-copy')
            mkdirSync(source, { recursive: true })
            const writer = new sqlite.DatabaseSync(join(source, 'live.db'))
            writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items(id INTEGER); INSERT INTO items VALUES (1);')

            try {
                await copyDirectorySafe(source, destination)

                expect(existsSync(join(destination, 'live.db-wal'))).toBe(false)
                expect(existsSync(join(destination, 'live.db-shm'))).toBe(false)
                const restored = new sqlite.DatabaseSync(join(destination, 'live.db'), { readOnly: true })
                try {
                    const row = restored.prepare('SELECT COUNT(*) AS count FROM items').get() as { count: number }
                    expect(row.count).toBe(1)
                } finally {
                    restored.close()
                }
            } finally {
                writer.close()
            }
        })
    })

    describe('removeRecursive', () => {
        it('应该递归删除嵌套目录和文件', async () => {
            const target = join(tempDir, 'target')
            mkdirSync(join(target, 'nested', 'deep'), { recursive: true })
            writeFileSync(join(target, 'a.txt'), 'a')
            writeFileSync(join(target, 'nested', 'b.txt'), 'b')
            writeFileSync(join(target, 'nested', 'deep', 'c.txt'), 'c')

            await removeRecursive(target)

            expect(existsSync(target)).toBe(false)
        })

        it('应该删除单个文件', async () => {
            const target = join(tempDir, 'single.txt')
            writeFileSync(target, 'content')

            await removeRecursive(target)

            expect(existsSync(target)).toBe(false)
        })

        it('路径不存在时应静默返回', async () => {
            await expect(removeRecursive(join(tempDir, 'nonexistent'))).resolves.toBeUndefined()
        })
    })

    describe('cleanDirectory', () => {
        it('应该清空目录内容但保留目录本身', async () => {
            const target = join(tempDir, 'keep')
            mkdirSync(join(target, 'sub'), { recursive: true })
            writeFileSync(join(target, 'a.txt'), 'a')
            writeFileSync(join(target, 'sub', 'b.txt'), 'b')

            await cleanDirectory(target)

            expect(existsSync(target)).toBe(true)
            expect(readdirSync(target)).toHaveLength(0)
        })

        it('目录不存在时应静默返回', async () => {
            await expect(cleanDirectory(join(tempDir, 'nonexistent'))).resolves.toBeUndefined()
        })
    })
})
