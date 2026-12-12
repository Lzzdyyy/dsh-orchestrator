// 0.36.0 多协调者（用户拍板决策 1）：单任务通知按 item 投给**派它的那个协调者**；
// 汇总/系统类通知固定投主协调者；目标由 index.js 的 send 解析（这里锁 notify 层的分组与透传）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNotifier } from '../../packages/runtime-core/src/notify.ts'
import type { NotifyItem, NotifyRecordEntry } from '../../packages/runtime-core/src/notify.ts'
/** 路由用到的额外字段（NotifyItem 只描述公共面；协调者归属由 send/targetOf 读取）。 */
interface RoutedItem extends NotifyItem {
  coordinatorSession?: string
}
const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}
const targetOf = (item: NotifyItem): string | undefined => (item as RoutedItem).coordinatorSession
const taskItem = (id: string, coordinator: string | undefined, status = 'done', summary = '好了'): RoutedItem => ({
  taskId: id, title: id, displayName: id, ref: `tk-${id}`, status, summary, coordinatorSession: coordinator,
})
interface SendCall {
  text: string
  ids: Array<string | undefined>
  target: string | undefined
}
/** 注入 targetOf 的 notifier + 调用记录（路由用例共用同一套 fake send）。 */
const routed = (target = targetOf) => {
  const calls: SendCall[] = []
  const notifier = createNotifier({
    send: async (text, items, route) => { calls.push({ text, ids: items.map(item => item.taskId), target: route }); return { delivered: true } },
    targetOf: target,
    mergeWindowMs: 0,
  })
  return { calls, notifier }
}
test('notify 路由：同一批里两个协调者的任务 → 两条消息，各自投给对应会话', async () => {
  const { calls, notifier } = routed()
  notifier.push(taskItem('t-a1', 's-a'))
  notifier.push(taskItem('t-b1', 's-b'))
  await notifier.drain()
  assert.equal(calls.length, 2, '两个目标 → 两条独立消息（不再合并成一条发给主协调者）')
  const byTarget = new Map(calls.map(call => [call.target, call]))
  assert.deepEqual(foundOf(byTarget.get('s-a')).ids, ['t-a1'])
  assert.deepEqual(foundOf(byTarget.get('s-b')).ids, ['t-b1'])
  assert.match(foundOf(byTarget.get('s-a')).text, /t-a1/)
  assert.doesNotMatch(foundOf(byTarget.get('s-a')).text, /t-b1/, '不能把别人的任务串进这条消息')
})
test('notify 路由：同一协调者的多任务仍合并成一条（合并窗口语义不变）', async () => {
  const { calls, notifier } = routed()
  notifier.push(taskItem('t-a1', 's-a'))
  notifier.push(taskItem('t-a2', 's-a'))
  await notifier.drain()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].ids, ['t-a1', 't-a2'])
  assert.equal(calls[0].target, 's-a')
})
test('notify 路由：没有 coordinatorSession / targetOf 抛错 / 未注入 → target 为 undefined（= 主协调者兜底）', async () => {
  const { calls, notifier } = routed(item => {
    if (item.taskId === 't-boom') throw new Error('boom')
    return (item as RoutedItem).coordinatorSession
  })
  notifier.push(taskItem('t-nobody', undefined))
  notifier.push(taskItem('t-boom', 's-x'))
  await notifier.drain()
  assert.equal(calls.length, 1, '两个「取不到目标」的任务落进同一个兜底组，合并成一条')
  assert.equal(calls[0].target, undefined, '取不到目标一律回落主协调者，不丢通知')
  assert.deepEqual(calls[0].ids, ['t-nobody', 't-boom'])
  const bareCalls: SendCall[] = []
  const noTarget = createNotifier({
    send: async (text, items, route) => { bareCalls.push({ text, ids: items.map(item => item.taskId), target: route }); return { delivered: true } },
    mergeWindowMs: 0,
  })
  noTarget.push(taskItem('t-a1', 's-a'))
  await noTarget.drain()
  assert.equal(bareCalls.length, 1)
  assert.equal(bareCalls[0].target, undefined, '未注入 targetOf 时行为与旧版一致')
})
test('notify 路由：打断级（blocked）也按任务协调者投递', async () => {
  const { calls, notifier } = routed()
  notifier.push(taskItem('t-blocked', 's-b', 'blocked', '需要决定'))
  await Promise.resolve()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, 's-b')
  assert.match(calls[0].text, /需要你/)
})
test('notify 路由：汇总通知（summary）固定投主协调者（target undefined），不按任务拆', async () => {
  const { calls, notifier } = routed()
  const outcome = recordOf(await notifier.summary([taskItem('t-a1', 's-a'), taskItem('t-b1', 's-b')], '启动对账：2 个任务会话丢失'))
  assert.equal(outcome.delivered, true, '异步 send 成功 → { delivered: true }')
  assert.equal(calls.length, 1, '汇总只投一次')
  assert.equal(calls[0].target, undefined)
  assert.deepEqual(calls[0].ids, ['t-a1', 't-b1'])
})
test('notify 路由：某个目标投递失败不影响另一个目标的落库与投递', async () => {
  const records: NotifyRecordEntry[] = []
  const calls: SendCall[] = []
  const notifier = createNotifier({
    send: async (text, items, route) => {
      calls.push({ text, ids: items.map(item => item.taskId), target: route })
      if (route === 's-b') throw new Error('s-b 掉线')
      return { delivered: true }
    },
    record: entry => records.push(entry),
    targetOf,
    mergeWindowMs: 0,
    onWarn: () => {},
  })
  notifier.push(taskItem('t-a1', 's-a'))
  notifier.push(taskItem('t-b1', 's-b'))
  const outcome = await notifier.drain()
  // flush 的分组投递：a 成功、b 失败 → 聚合 delivered=false，但两条都各有投递尝试与审计行。
  assert.equal(calls.length, 2)
  const b1 = foundOf(records.find(entry => entry.taskId === 't-b1'))
  const a1 = foundOf(records.find(entry => entry.taskId === 't-a1'))
  assert.equal(b1.status, 'failed')
  assert.equal(a1.status, 'delivered')
  // drain() 的返回值由宿主兜底，不承诺形状；这里只锁「a 没被 b 的失败连坐」。
  void outcome
})
