/**
 * 对运行中的 Node 进程做 CPU 采样，输出火焰图数据和热点函数表
 *
 * 用法：
 *   1. 在目标容器内触发 inspector：kill -USR1 <pid>（容器内主进程通常是 1）
 *   2. node scripts/cpu-profile.mjs [采样秒数] [输出文件]
 *
 * 容器内完整操作示例：
 *   docker exec auto-backup-database kill -USR1 1
 *   docker cp scripts/cpu-profile.mjs auto-backup-database:/tmp/cpu-profile.mjs
 *   docker exec auto-backup-database node /tmp/cpu-profile.mjs 30
 *   docker cp auto-backup-database:/tmp/cpu.cpuprofile ./cpu.cpuprofile
 *
 * 默认连接 127.0.0.1:9229，采样 30 秒，输出到 /tmp/cpu.cpuprofile
 *
 * 注意：SIGUSR1 依赖 Node 自带 inspector。执行后先确认 docker logs 出现
 * "Debugger listening on ws://127.0.0.1:9229"，再运行本脚本；若镜像裁剪了
 * inspector，SIGUSR1 可能直接终止进程。
 */
import { writeFile } from 'node:fs/promises'

const port = Number(process.env.INSPECTOR_PORT || 9229)
const seconds = Number(process.argv[2] || 30)
const outputFile = process.argv[3] || '/tmp/cpu.cpuprofile'

async function main() {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((res) => res.json())
    const target = targets.find((item) => item.webSocketDebuggerUrl)
    if (!target) {
        throw new Error('未找到可连接的 inspector target，请先执行 kill -USR1 <pid>')
    }

    const socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true })
        socket.addEventListener('error', reject, { once: true })
    })

    let messageId = 0
    const pending = new Map()
    socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data)
        const handler = pending.get(message.id)
        if (!handler) {
            return
        }
        pending.delete(message.id)
        if (message.error) {
            handler.reject(new Error(message.error.message))
        } else {
            handler.resolve(message.result)
        }
    })

    const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++messageId
        pending.set(id, { resolve, reject })
        socket.send(JSON.stringify({ id, method, params }))
    })

    await send('Profiler.enable')
    await send('Profiler.setSamplingInterval', { interval: 1000 })
    await send('Profiler.start')
    console.log(`开始采样 ${seconds} 秒...`)
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
    const { profile } = await send('Profiler.stop')
    await send('Inspector.disable').catch(() => {})
    socket.close()

    await writeFile(outputFile, JSON.stringify(profile))
    console.log(`采样完成: ${outputFile}（可用 Chrome DevTools Performance 面板打开）`)

    const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
    const rows = [...nodes.values()]
        .map((node) => ({
            hits: node.hitCount || 0,
            functionName: node.callFrame.functionName || '(anonymous)',
            url: node.callFrame.url || '(native)',
            line: node.callFrame.lineNumber + 1,
        }))
        .filter((row) => row.hits > 0)
        .sort((a, b) => b.hits - a.hits)

    const totalHits = rows.reduce((sum, row) => sum + row.hits, 0) || 1
    console.log(`\n总采样数: ${totalHits}`)
    console.log('热点函数（self time）:')
    for (const row of rows.slice(0, 30)) {
        console.log(`${((row.hits / totalHits) * 100).toFixed(1).padStart(5)}%  ${row.functionName}  ${row.url}:${row.line}`)
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
})
