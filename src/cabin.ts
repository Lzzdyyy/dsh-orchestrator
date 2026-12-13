// 指挥舱工作区：主会话的固定落脚点。启动时确保目录存在并登记成宿主工作区，
// 客户端随后只按标题查找，不再依赖当前会话的 cwd。
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-orchestrator-cabin'
export const inject = ['workspaceRegistry']

const CABIN_TITLE = '指挥舱'

export interface CabinWorkspace {
  id?: string
  title?: string
}

export interface CabinRegistry {
  resolveByPath(path: string): Promise<CabinWorkspace | null | undefined>
  create(path: string, title?: string): Promise<CabinWorkspace | undefined>
}

export interface CabinContext {
  workspaceRegistry: CabinRegistry
  logger?: { warn?: (message: string) => unknown }
}

export const cabinPath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(env.DSH_HOME?.trim() || join(home, '.dsh'), 'state', 'orchestrator', 'workspace')

export async function apply(ctx: CabinContext): Promise<void> {
  const path = cabinPath()
  try {
    await mkdir(path, { recursive: true })
    const found = await ctx.workspaceRegistry.resolveByPath(path)
    if (found !== undefined && found !== null) return
    await ctx.workspaceRegistry.create(path, CABIN_TITLE)
  } catch (error) {
    ctx.logger?.warn?.(`orchestrator: 指挥舱工作区初始化失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
