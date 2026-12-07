import test from 'node:test'
import assert from 'node:assert/strict'

import { BUNDLED_SKILL_NAMES, readBundledSkill } from '../../src/skill-bundled.js'
import { builtinRoleOf } from '../../src/builtin-roles.js'
import { buildRolePresetDefinition } from '../../src/role-preset.js'
import { PLAN_FIRST_DETAIL, PLAN_PHASE_LINES } from '../../src/copy.js'
import { renderDecisionPolicy, renderWorkerPolicy } from '../../src/prompt-layers.js'

/** 角色预设里计划模式的系统提示（与 be01adf 的落点一致：正文口径只在这里）。 */
const planPolicySection = () => {
  const definition = buildRolePresetDefinition(builtinRoleOf('plan'))
  const planning = definition.plugins.find(row => row.id === 'planning')
  const planMode = planning.config.find(row => row.id === 'plan-mode')
  return planMode.config.section
}

test('plan-protocol 随包技能：登记、frontmatter 与关键判据齐全', () => {
  assert.ok(BUNDLED_SKILL_NAMES.includes('plan-protocol'), 'plan-protocol 未登记到随包技能清单')
  const skill = readBundledSkill('plan-protocol')
  assert.equal(skill.name, 'plan-protocol')
  assert.ok(skill.description.length > 20, 'description 太短，无法做技能路由')
  assert.ok(typeof skill.whenToUse === 'string' && skill.whenToUse.length > 20, '缺 whenToUse')
  for (const anchor of ['不变量', '入口矩阵', '接缝', 'verified', 'artifact_save', '3–5']) {
    assert.ok(skill.content.includes(anchor), `技能缺关键判据：${anchor}`)
  }
  assert.equal(skill.content.includes('whenToUse:'), false, 'frontmatter 不许泄进正文')
})

test('计划角色的 plan:policy 同时保留 Codex 3–5 小节与机制分析要求', () => {
  const section = planPolicySection()
  assert.match(section, /3–5 个短小节/, '最近定的 Codex final-plan 结构被覆盖了')
  assert.match(section, /plan-protocol/)
  assert.match(section, /verified.*mechanism.*static/s)
  assert.match(section, /artifact_save/)
})

test('机制分析不回到 task_detail：正文格式与分析协议只在 plan:policy', () => {
  // be01adf：计划正文口径只放在计划模式系统提示，任务详情不再重复格式。
  assert.equal(PLAN_FIRST_DETAIL.includes(PLAN_PHASE_LINES.concise), false)
  assert.equal(PLAN_FIRST_DETAIL.includes(PLAN_PHASE_LINES.evidence), false)
})

test('角色与协调者评审口径：计划先做机制分析，缺证据打回', () => {
  assert.match(builtinRoleOf('plan').responsibility, /不变量/)
  assert.match(builtinRoleOf('plan').responsibility, /证据分级/)
  assert.match(builtinRoleOf('refactor').responsibility, /判据/)
  assert.match(renderDecisionPolicy(), /不变量或复现证据/)
  assert.match(renderWorkerPolicy(), /plan-protocol/)
})
