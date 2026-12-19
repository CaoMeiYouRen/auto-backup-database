import { basename, dirname, extname, join } from 'node:path'
import { lstat, mkdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { glob } from 'glob'
import Debug from 'debug'
import dayjs from 'dayjs'
import { DatabaseProvider, type BackupResult } from './database'
import { copyDirectorySafe, copyFileSafe } from '@/utils/file'
import type { FileProjectConfig } from '@/types/config'

const debug = Debug('backup:provider:file')

/**
 * 生成不冲突的目标路径
 * 若同名文件已存在，在文件名前追加序号（如 app.zip -> app-1.zip）
 */
function uniqueDestPath(dir: string, name: string): string {
    let candidate = join(dir, name)
    let index = 1

    while (existsSync(candidate)) {
        const ext = extname(name)
        const stem = name.slice(0, name.length - ext.length)
        candidate = join(dir, `${stem}-${index}${ext}`)
        index++
    }

    return candidate
}

/**
 * 通用文件/文件夹备份提供者
 * 支持直接备份指定的文件或文件夹，保留源目录结构
 */
export class FileProvider extends DatabaseProvider<FileProjectConfig> {
    readonly type = 'file' as const

    /**
     * 验证路径是否有效
     */
    async validatePath(): Promise<boolean> {
        const files = await this.getDatabaseFiles()
        return files.length > 0
    }

    /**
     * 获取匹配的文件或目录列表
     */
    async getDatabaseFiles(): Promise<string[]> {
        // 使用 Set 去重，避免大目录下数组 includes 的 O(n²) 开销
        const results = new Set<string>()

        for (const pattern of this.config.paths) {
            debug('开始匹配路径: %s', pattern)
            const matches = await glob(pattern, {
                absolute: true,
            })
            debug('路径匹配结果: %d 个', matches.length)

            for (const match of matches) {
                results.add(match)
            }
        }

        const realDirectoryCache = new Map<string, boolean>()
        const isRealDirectory = async (path: string): Promise<boolean> => {
            const cached = realDirectoryCache.get(path)
            if (cached !== undefined) {
                return cached
            }

            try {
                // lstat 不会跟随符号链接：符号链接指向的目录不能被当作已覆盖的父目录
                const pathStats = await lstat(path)
                const result = pathStats.isDirectory()
                realDirectoryCache.set(path, result)
                return result
            } catch {
                realDirectoryCache.set(path, false)
                return false
            }
        }

        const files: string[] = []
        for (const match of results) {
            // 若父目录已经被匹配，父目录的递归复制已包含该路径，避免重复复制
            let parent = dirname(match)
            let hasMatchedAncestor = false
            while (parent !== match) {
                if (results.has(parent) && await isRealDirectory(parent)) {
                    hasMatchedAncestor = true
                    break
                }
                const nextParent = dirname(parent)
                if (nextParent === parent) {
                    break
                }
                parent = nextParent
            }

            if (!hasMatchedAncestor) {
                files.push(match)
            }
        }

        if (files.length !== results.size) {
            debug('已合并嵌套路径: %d -> %d 个', results.size, files.length)
        }

        debug('路径匹配完成: %d 个文件或目录', files.length)

        return files
    }

    /**
     * 执行备份
     * @param outputDir 输出目录
     */
    async backup(outputDir: string): Promise<BackupResult> {
        const timestamp = new Date()
        const timestampStr = dayjs(timestamp).format('YYYY-MM-DD_HH-mm-ss')

        try {
            // 获取匹配的文件或目录列表
            const sources = await this.getDatabaseFiles()

            if (sources.length === 0) {
                return {
                    projectName: this.config.name,
                    backupFiles: [],
                    timestamp,
                    success: false,
                    error: `未找到匹配的文件或文件夹: ${this.config.paths.join(', ')}`,
                }
            }

            // 创建输出目录
            const projectOutputDir = join(outputDir, this.config.name, timestampStr)
            await mkdir(projectOutputDir, { recursive: true })

            // 复制文件或目录
            const backupFiles: string[] = []
            for (const source of sources) {
                const sourceStats = await stat(source)
                debug('开始复制%s: %s', sourceStats.isDirectory() ? '目录' : '文件', source)

                if (sourceStats.isDirectory()) {
                    // 目录：递归复制，保留目录名，同名目录内容合并
                    const destDir = join(projectOutputDir, basename(source))
                    await copyDirectorySafe(source, destDir)
                    backupFiles.push(destDir)
                } else {
                    // 文件：直接复制，重名时追加序号避免覆盖
                    const destPath = uniqueDestPath(projectOutputDir, basename(source))
                    await copyFileSafe(source, destPath)
                    backupFiles.push(destPath)
                }

                debug('复制完成: %s', source)
            }

            return {
                projectName: this.config.name,
                backupFiles,
                timestamp,
                success: true,
            }
        } catch (error) {
            return {
                projectName: this.config.name,
                backupFiles: [],
                timestamp,
                success: false,
                error: error instanceof Error ? error.message : String(error),
            }
        }
    }
}
