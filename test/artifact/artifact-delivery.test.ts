import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createArtifactDelivery } from '../../packages/runtime-flow/src/artifact/delivery.ts'
import type { StageSnapshot } from '../../packages/runtime-flow/src/artifact/stage.ts'
import { createSettlementReporter } from '../../packages/runtime-flow/src/settlement.ts'
import { createTools } from '../../packages/surfaces-tools/src/tools.ts'
import type { ToolQueue } from '../../packages/surfaces-tools/src/tools/deps.ts'
import type { ToolDefinition } from '../../packages/kernel/src/tool-kit.ts'
import {
  createTask as createTaskUnchecked, getTask as getTaskUnchecked, openLedger, transition as transitionUnchecked,
} from '../../packages/runtime-core/src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../packages/runtime-core/src/ledger.ts'
import type { TaskStatus } from '../../packages/kernel/src/status-facts.ts'
import { asConfig, asDispatcher, tempDir, sampleBrief } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言调用必然成功（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => { assert.ok(value, message); return value }

/** 部分实现收窄成完整依赖接口（同 asDispatcher：调用点仍受接口约束）。 */
const asToolQueue = (fake: object): ToolQueue => fake as ToolQueue

/** 落库的 artifact_stage 是 JSON blob（ArtifactStage 按 unknown 收字段）；按用到的字段显式收窄。 */
const stageOf = (task: Task) => {
  const stage = foundOf(task.artifact_stage)
  return {
    complete: stage.complete, documentsOmitted: stage.documentsOmitted,
    files: stage.files as Array<{ path: string }>, path: stage.path as string,
  }
}

const toolsOf = (deps: Parameters<typeof createTools>[0]): Record<string, ToolDefinition> =>
  Object.fromEntries(createTools(deps).map(tool => [tool.name, tool]))

test('done 请求保持目录占用；当前回合摘要保存完成后才交付和释放，重复结束幂等', async () => {
  const db = await openLedger(tempDir())
  const cwd = tempDir()
  const file = join(cwd, 'out.txt')
  writeFileSync(file, 'A')
  const task = createTask(db, { brief: sampleBrief(), artifactRoot: tempDir(), targetDir: cwd })
  transition(db, task.id, 'running', { target: 'child', sessionId: 'child' })
  const released: Array<string | null> = []
  const notices: Array<Record<string, unknown>> = []
  const dispatcher = asDispatcher({ freezeWork: (id: string) => { assert.equal(id, 'child'); return { ok: true } } })
  const tools = toolsOf({
    db, dispatcher, queue: asToolQueue({ pump() {} }), notifier: { push() {} }, config: asConfig({}), defaultCwd: () => cwd,
  })
  const response = await tools.task_report.execute({ task_id: task.id, status: 'done', summary: 'finished', changedFiles: ['out.txt'] }, { agent: { id: 'child' } })
  assert.match(String(response), /交付请求已记录/)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.equal(foundOf(getTask(db, task.id).delivery_pending).summary, 'finished')
  const session = { id: 'child', events: [{ type: 'workspace/changes', seq: 4 }] }
  const settlement = createSettlementReporter({ db, releaseSession: id => released.push(id), notifier: { push: n => notices.push(n) } })
  const delivery = createArtifactDelivery({
    db, settlement, mainDir: () => cwd, sessionOf: () => session,
    workspaceChanges: () => ({ summary: () => ({ cwd, files: [{ path: 'out.txt' }] }) }),
  })
  const input = { taskId: task.id, stopReason: 'completed' }
  await Promise.all([delivery.report(input), delivery.report(input)])
  const final = getTask(db, task.id)
  assert.equal(final.status, 'delivered')
  assert.equal(final.delivery_pending, null)
  assert.equal(stageOf(final).complete, true)
  assert.equal(released.length, 1)
  assert.equal(notices.length, 1)
  writeFileSync(file, 'B')
  assert.equal(readFileSync(stageOf(final).files[0].path, 'utf8'), 'A')
  db.close()
})

test('收集中停止不会被重新交付，失败清单可见且不重复通知', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief(), artifactRoot: tempDir(), targetDir: tempDir() })
  transition(db, task.id, 'running', { sessionId: 'child', target: 'child' })
  let finish: () => void = () => {}
  const notices: Array<Record<string, unknown>> = []
  const delivery = createArtifactDelivery({
    db, settlement: createSettlementReporter({ db, notifier: { push: n => notices.push(n) } }),
    mainDir: tempDir, sessionOf: () => null, workspaceChanges: () => null,
    collect: () => new Promise<StageSnapshot>(resolve => { finish = () => resolve({} as StageSnapshot) }),
  })
  const pending = delivery.report({ taskId: task.id, stopReason: 'completed' })
  transition(db, task.id, 'cancelled')
  finish()
  await pending
  assert.equal(getTask(db, task.id).status, 'cancelled')
  assert.equal(notices.length, 0)
  db.close()
})

test('done 的显式交付超限持久记录到最终清单，不报告完整输入', async () => {
  const db = await openLedger(tempDir())
  const cwd = tempDir()
  const task = createTask(db, { brief: sampleBrief(), artifactRoot: tempDir(), targetDir: cwd })
  transition(db, task.id, 'running', { sessionId: 'child', target: 'child' })
  writeFileSync(join(cwd, 'report.md'), '# report')
  const tools = toolsOf({
    db, dispatcher: asDispatcher({ freezeWork: () => ({ ok: true }) }), queue: asToolQueue({ pump() {} }),
    notifier: { push() {} }, config: asConfig({}), defaultCwd: () => cwd,
  })
  await tools.task_report.execute({
    task_id: task.id, status: 'done',
    artifacts: Array.from({ length: 23 }, () => ({ path: 'report.md' })),
  }, { agent: { id: 'child' } })
  assert.equal(foundOf(getTask(db, task.id).delivery_pending).artifactsOmitted, 3)
  const delivery = createArtifactDelivery({
    db, settlement: createSettlementReporter({ db }), mainDir: () => cwd,
    sessionOf: () => ({ id: 'child', events: [{ type: 'workspace/changes', seq: 5 }] }),
    workspaceChanges: () => ({ summary: () => ({ cwd, files: [] }) }),
  })
  await delivery.report({ taskId: task.id, stopReason: 'completed', eventSeq: 5 })
  const stage = stageOf(getTask(db, task.id))
  assert.equal(stage.documentsOmitted, 3)
  assert.equal(stage.complete, false)
  assert.equal(JSON.parse(readFileSync(stage.path, 'utf8')).documentsOmitted, 3)
  db.close()
})
