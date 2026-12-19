import { chmod, lstat, mkdir, open, readdir, readlink, rmdir, stat, symlink, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import Debug from 'debug'

const debug = Debug('backup:file')

const SQLITE_HEADER = 'SQLite format 3\0'
const SQLITE_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3'])
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal']
const COPY_BUFFER_SIZE = 1024 * 1024
const copyBufferPool: Buffer[] = []

type SqliteBackup = (source: string, destination: string) => Promise<void>
let sqliteBackupPromise: Promise<SqliteBackup | null> | undefined

/**
 * 根据文件名或路径获取 MIME 类型
 * @param filePath 文件名或路径
 * @returns MIME 类型
 */
export function getMimeType(filePath: string): string {
    const ext = extname(filePath).toLowerCase()

    const mimeMap: Record<string, string> = {
        '.gz': 'application/gzip',
        '.tgz': 'application/gzip',
        '.tar': 'application/x-tar',
        '.zip': 'application/zip',
        '.sqlite': 'application/x-sqlite3',
        '.db': 'application/x-sqlite3',
        '.sql': 'application/sql',
        '.json': 'application/json',
        '.txt': 'text/plain',
        '.log': 'text/plain',
        '.enc': 'application/octet-stream',
    }

    // 处理 .tar.gz 这种双后缀
    if (filePath.toLowerCase().endsWith('.tar.gz')) {
        return 'application/gzip'
    }

    return mimeMap[ext] || 'application/octet-stream'
}

/**
 * 获取 SQLite 在线备份实现（Node 22.5+ 的 node:sqlite）
 */
async function getSqliteBackup(): Promise<SqliteBackup | null> {
    sqliteBackupPromise ??= import('node:sqlite')
        .then((sqlite) => {
            if (typeof sqlite.backup !== 'function' || typeof sqlite.DatabaseSync !== 'function') {
                return null
            }
            return async (source: string, destination: string): Promise<void> => {
                const database = new sqlite.DatabaseSync(source, { readOnly: true })
                try {
                    await sqlite.backup(database, destination)
                } finally {
                    database.close()
                }
            }
        })
        .catch(() => null)
    return sqliteBackupPromise
}

/**
 * 判断文件是否为 SQLite 数据库（读取文件头）
 */
async function isSqliteFile(filePath: string): Promise<boolean> {
    try {
        const fileHandle = await open(filePath, 'r')
        try {
            const buffer = Buffer.alloc(SQLITE_HEADER.length)
            const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, 0)
            return bytesRead === buffer.length && buffer.toString('utf8') === SQLITE_HEADER
        } finally {
            await fileHandle.close()
        }
    } catch {
        return false
    }
}

/**
 * 尝试用 SQLite 在线备份 API 复制数据库，成功返回 true
 */
async function tryBackupSqlite(source: string, destination: string): Promise<boolean> {
    if (!SQLITE_EXTENSIONS.has(extname(source).toLowerCase())) {
        return false
    }

    const backupSqlite = await getSqliteBackup()
    if (!backupSqlite || !await isSqliteFile(source)) {
        return false
    }

    try {
        await backupSqlite(source, destination)
        const sourceStats = await stat(source)
        await chmod(destination, sourceStats.mode).catch(() => undefined)
        return true
    } catch (error) {
        debug('SQLite 在线备份失败，回退到分块复制: %s', error)
        await unlink(destination).catch(() => undefined)
        return false
    }
}

/**
 * 安全复制单个文件
 *
 * 不使用 fs.copyFile/fs.cp：libuv 的 copyfile 实现按初始文件大小循环调用 sendfile，
 * 若源文件在复制过程中被截断/缩小（如活跃 SQLite 数据库），sendfile 返回 0 但
 * bytes_to_send 不会减少，会无限空转占满 CPU。这里改成分块读写，读到 EOF 即结束。
 *
 * SQLite 数据库会优先使用在线备份 API，保证复制期间的一致性。
 *
 * @returns 是否通过 SQLite 在线备份完成
 */
export async function copyFileSafe(source: string, destination: string): Promise<boolean> {
    if (await tryBackupSqlite(source, destination)) {
        return true
    }

    const sourceHandle = await open(source, 'r')
    const buffer = copyBufferPool.pop() ?? Buffer.allocUnsafe(COPY_BUFFER_SIZE)
    let destinationHandle: Awaited<ReturnType<typeof open>> | undefined
    let failed = false

    try {
        const sourceStats = await sourceHandle.stat()
        destinationHandle = await open(destination, 'w', sourceStats.mode)
        let position = 0
        while (true) {
            const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, position)
            if (bytesRead === 0) {
                break
            }

            let written = 0
            while (written < bytesRead) {
                const { bytesWritten } = await destinationHandle.write(
                    buffer,
                    written,
                    bytesRead - written,
                    position + written,
                )
                if (bytesWritten === 0) {
                    throw new Error(`写入备份文件失败: ${destination}`)
                }
                written += bytesWritten
            }
            position += bytesRead
        }
    } catch (error) {
        failed = destinationHandle !== undefined
        throw error
    } finally {
        await destinationHandle?.close().catch(() => undefined)
        await sourceHandle.close().catch(() => undefined)
        copyBufferPool.push(buffer)
        if (failed) {
            await unlink(destination).catch(() => undefined)
        }
    }

    return false
}

/**
 * 复制符号链接本身（不跟随目标）
 */
async function copySymlink(source: string, destination: string): Promise<void> {
    const target = await readlink(source)
    await unlink(destination).catch(() => undefined)
    await symlink(target, destination)
}

/**
 * 获取 SQLite 边车文件（-wal/-shm/-journal）对应的主库文件名
 */
function getSqliteSidecarBase(name: string): string | undefined {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        if (name.endsWith(suffix)) {
            return name.slice(0, -suffix.length)
        }
    }
    return undefined
}

/**
 * 以固定并发度执行异步任务
 */
async function forEachWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let nextIndex = 0
    const runWorker = async (): Promise<void> => {
        while (true) {
            const currentIndex = nextIndex
            nextIndex++
            if (currentIndex >= items.length) {
                return
            }
            await worker(items[currentIndex])
        }
    }

    const results = await Promise.allSettled(
        Array.from({ length: Math.min(limit, items.length) }, () => runWorker()),
    )
    const rejected = results.find((result) => result.status === 'rejected')
    if (rejected?.status === 'rejected') {
        throw rejected.reason
    }
}

/**
 * 递归复制目录内容
 */
async function copyDirectoryContents(source: string, destination: string): Promise<void> {
    const entries = await readdir(source, { withFileTypes: true })
    const files: string[] = []
    const directories: string[] = []
    const sidecars: typeof entries = []
    const sqliteBackedUpBases = new Set<string>()

    for (const entry of entries) {
        if (getSqliteSidecarBase(entry.name)) {
            sidecars.push(entry)
            continue
        }

        const sourcePath = join(source, entry.name)
        const destinationPath = join(destination, entry.name)

        if (entry.isSymbolicLink()) {
            await copySymlink(sourcePath, destinationPath)
        } else if (entry.isDirectory()) {
            directories.push(entry.name)
        } else if (entry.isFile()) {
            files.push(entry.name)
        } else {
            const entryStats = await lstat(sourcePath)
            if (entryStats.isSymbolicLink()) {
                await copySymlink(sourcePath, destinationPath)
            } else if (entryStats.isDirectory()) {
                directories.push(entry.name)
            } else if (entryStats.isFile()) {
                files.push(entry.name)
            } else {
                debug('跳过特殊文件: %s', sourcePath)
            }
        }
    }

    await forEachWithConcurrency(files, 8, async (name) => {
        if (await copyFileSafe(join(source, name), join(destination, name))) {
            sqliteBackedUpBases.add(name)
        }
    })

    for (const name of directories) {
        await mkdir(join(destination, name), { recursive: true })
        await copyDirectoryContents(join(source, name), join(destination, name))
    }

    for (const entry of sidecars) {
        const baseName = getSqliteSidecarBase(entry.name)
        if (baseName && sqliteBackedUpBases.has(baseName)) {
            debug('SQLite 在线备份已包含最新数据，跳过边车文件: %s', join(source, entry.name))
            continue
        }

        const sourcePath = join(source, entry.name)
        const destinationPath = join(destination, entry.name)
        if (entry.isFile() || (await lstat(sourcePath)).isFile()) {
            await copyFileSafe(sourcePath, destinationPath)
        }
    }
}

/**
 * 安全复制文件或目录
 * @param source 源文件或目录
 * @param destination 目标路径
 */
export async function copyDirectorySafe(source: string, destination: string): Promise<void> {
    const sourceStats = await stat(source)
    if (!sourceStats.isDirectory()) {
        await copyFileSafe(source, destination)
        return
    }

    await mkdir(destination, { recursive: true })
    await copyDirectoryContents(source, destination)
}

/**
 * 递归删除文件或目录（逐个删除文件后自底向上删除目录，不依赖 shell 命令）
 * @param targetPath 目标文件或目录路径，不存在时静默返回
 */
export async function removeRecursive(targetPath: string): Promise<void> {
    let stats
    try {
        stats = await lstat(targetPath)
    } catch {
        return
    }

    if (stats.isDirectory()) {
        const entries = await readdir(targetPath)
        for (const entry of entries) {
            await removeRecursive(join(targetPath, entry))
        }
        await rmdir(targetPath)
        return
    }

    await unlink(targetPath)
}

/**
 * 清空目录内容但保留目录本身
 * @param dirPath 目录路径，不存在时静默返回
 */
export async function cleanDirectory(dirPath: string): Promise<void> {
    let entries: string[]
    try {
        entries = await readdir(dirPath)
    } catch {
        return
    }

    for (const entry of entries) {
        await removeRecursive(join(dirPath, entry))
    }
}
