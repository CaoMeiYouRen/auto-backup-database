import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileProjectConfig } from '@/types/config'

const { globMock, lstatMock } = vi.hoisted(() => ({
    globMock: vi.fn(),
    lstatMock: vi.fn(),
}))

vi.mock('glob', () => ({
    glob: globMock,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    return {
        ...actual,
        lstat: lstatMock,
    }
})

import { FileProvider } from '@/providers/file'

function createProject(paths: string[]): FileProjectConfig {
    return {
        name: 'large-file-backup',
        dbType: 'file',
        paths,
        backupSchedule: '0 3 * * *',
        compress: {
            enabled: false,
            password: false,
        },
        retention: {
            local: {
                days: 7,
                maxSize: '2GB',
            },
            remote: {
                days: 30,
                maxSize: '10GB',
            },
        },
        options: {
            localEnabled: true,
            remoteEnabled: false,
        },
    }
}

describe('FileProvider 大量路径', () => {
    beforeEach(() => {
        globMock.mockReset()
        lstatMock.mockReset()
        lstatMock.mockResolvedValue({ isDirectory: () => true })
    })

    it('应该在线性时间内完成路径去重', async () => {
        const matches = Array.from({ length: 100_000 }, (_, index) => `/data/files/file-${index}.txt`)
        globMock.mockResolvedValue(matches)

        const provider = new FileProvider(createProject(['/data/files/**/*']))
        const startedAt = performance.now()
        const files = await provider.getDatabaseFiles()
        const elapsed = performance.now() - startedAt

        expect(files).toHaveLength(100_000)
        expect(elapsed).toBeLessThan(3000)
    })

    it('多个 pattern 命中同一路径时只保留一份', async () => {
        globMock
            .mockResolvedValueOnce(['/data/a.txt', '/data/b.txt'])
            .mockResolvedValueOnce(['/data/b.txt', '/data/c.txt'])

        const provider = new FileProvider(createProject(['/data/*.txt', '/data/*']))
        await expect(provider.getDatabaseFiles()).resolves.toEqual([
            '/data/a.txt',
            '/data/b.txt',
            '/data/c.txt',
        ])
    })

    it('父目录已匹配时应丢弃其子路径，避免重复复制', async () => {
        globMock.mockResolvedValue([
            '/data',
            '/data/a.txt',
            '/data/sub',
            '/data/sub/b.txt',
            '/other',
        ])

        const provider = new FileProvider(createProject(['/data/**/*', '/other']))
        await expect(provider.getDatabaseFiles()).resolves.toEqual(['/data', '/other'])
    })

    it('父路径是符号链接时不应丢弃其子路径', async () => {
        globMock.mockResolvedValue([
            '/data/link',
            '/data/link/file.txt',
            '/data/real',
            '/data/real/file.txt',
        ])
        lstatMock.mockImplementation(async (path: string) => ({
            isDirectory: () => path === '/data/real',
        }))

        const provider = new FileProvider(createProject(['/data/**/*']))
        await expect(provider.getDatabaseFiles()).resolves.toEqual([
            '/data/link',
            '/data/link/file.txt',
            '/data/real',
        ])
    })
})
