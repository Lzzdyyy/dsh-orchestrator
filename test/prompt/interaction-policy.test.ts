// 交互三闸门（0.26.0）：开工前确认（T0–T3）→ 执行期少打扰（B1–B4）→ 变更先评估（R0–R2）。
//
// 这里只锁结构与外部契约：段落在 L1 的位置、堵塞项口径与 W1 同源、常驻段引用的技能真实可注册。
// 技能正文与提示词的具体措辞不写内容断言——它们可以直接读，改一句话不值得让测试红。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { renderCoordinatorPolicy, renderInteractionPolicy } from '../../index.ts'
import { renderBrief } from '../../src/brief.ts'
import { BLOCKER_RULE } from '../../src/copy.ts'
import { renderWorkerPolicy } from '../../src/prompt-layers.ts'
import { BUNDLED_SKILL_NAMES, apply as applyBundledSkills, readBundledSkill } from '../../src/skill-bundled.ts'
import type { SkillRegistration } from '../../src/skill-bundled.ts'

/** 技能名是否已登记（运行时清单是冻结的联合类型，测试输入来自文件名，按字符串集合查询）。 */
const isBundledSkill = (name: string): boolean => (BUNDLED_SKILL_NAMES as readonly string[]).includes(name)

const policy = () => renderCoordinatorPolicy({})
const section = () => renderInteractionPolicy()

test('交互闸门是 L1 的独立一段：排硬规则之后、worktree 与写域之前', () => {
  const text = policy()
  const gate = text.indexOf('## 交互三闸门')
  const identity = text.indexOf('你是 dsh-orchestrator 的协调者')
  assert.ok(identity >= 0, 'L1 缺少身份句')
  assert.ok(text.includes('## 交互三闸门（开工前确认 → 执行期少打扰 → 变更先评估）'), 'L1 缺少交互三闸门段落')
  // 硬规则在最前（判级是硬规则的补充，不改写既有口径）。
  assert.ok(identity < gate, '身份句与硬规则应在交互闸门之前')
  // 交互判级决定「要不要派单、怎么派」，逻辑上先于隔离与写域判定。
  assert.ok(gate < text.indexOf('## worktree 隔离'), '交互闸门必须在 worktree 段之前')
  assert.ok(gate < text.indexOf('## 同写域并发防护'), '交互闸门必须在写域段之前')
})

test('堵塞项四类与 W1 同源：L1 与 W1 都逐字引用 copy.ts 的 BLOCKER_RULE', () => {
  assert.ok(section().includes(BLOCKER_RULE), 'L1 的堵塞项一句必须逐字引用 BLOCKER_RULE')
  assert.ok(renderWorkerPolicy().includes(BLOCKER_RULE), 'W1 的 BLOCKED_HINT 必须逐字引用 BLOCKER_RULE')
  // taskId 是历史字段，brief 只认 taskRef；保留它锁「不认识的字段被忽略」。
  const legacyBriefInput = { taskId: 't-1a2b3c4d', taskRef: undefined }
  assert.equal(renderBrief(legacyBriefInput).includes(BLOCKER_RULE), false, 'brief 不再内联堵塞项口径（归 W1）')
})

// 常驻段里每个 skill({ name: 'xxx' }) 指针都必须真实可达——目录存在且已登记注册。
// 注册失败只 warn（协调者看不到），所以「指针悬空」必须在测试里变成红。
test('常驻 policy 的 skill 指针不悬空：技能目录存在 + 已登记注册清单', () => {
  const text = policy()
  const names = [...text.matchAll(/skill\(\{ name: '([^']+)' \}\)/g)].map(match => match[1])
  assert.ok(names.length >= 5, `常驻 policy 的 skill 指针只有 ${names.length} 个：下沉细节必须留够按需取回入口`)
  const dirs = readdirSync(new URL('../../skills/', import.meta.url))
  for (const name of new Set(names)) {
    assert.ok(dirs.includes(name), `L1 指向的技能目录 skills/${name} 不存在（指针悬空）`)
    assert.ok(
      isBundledSkill(name),
      `${name} 没登记到 BUNDLED_SKILL_NAMES：注册失败只 warn，协调者看不到`,
    )
  }
  // 反向：两个新技能必须真的被常驻段引用（登记了却没人加载 = 细节永远取不回来）。
  for (const name of ['dispatch-gates', 'approval-flow']) {
    assert.ok(names.includes(name), `常驻段没有引用 ${name}，下沉的细节没有入口`)
  }
})

// 第二批瘦身：两个新技能必须真的注册进协调者预设作用域，否则 L1 的指针是死链。
// 0.44.0 起单技能/批量注册器已合并成 src/skill-bundled.js 的同一份清单。
test('两个新技能已注册且能加载：目录 / frontmatter / 预设作用域注册表', () => {
  // ① 目录与注册清单：技能名 = `skills/<name>/SKILL.md` 的目录名。
  const dirs = readdirSync(new URL('../../skills/', import.meta.url))
  for (const name of ['dispatch-gates', 'approval-flow']) {
    assert.ok(dirs.includes(name), `技能目录 skills/${name} 不存在`)
    assert.ok(isBundledSkill(name), `src/skill-bundled.js 的 BUNDLED_SKILL_NAMES 没登记 ${name}`)
  }
  // ② frontmatter：name 与目录同名、description/whenToUse 能当路由摘要，正文不带 frontmatter 键。
  for (const name of ['dispatch-gates', 'approval-flow']) {
    const skill = readBundledSkill(name)
    assert.equal(skill.name, name)
    assert.ok(skill.description.length > 20, `${name} 的 description 太短，无法做路由`)
    assert.ok(typeof skill.whenToUse === 'string' && skill.whenToUse.length > 20, `${name} 缺 whenToUse`)
    assert.equal(skill.content.includes('whenToUse:'), false, 'frontmatter 不许泄进正文')
    assert.ok(skill.path.endsWith(`skills/${name}/SKILL.md`) || skill.path.endsWith(`skills\\${name}\\SKILL.md`), skill.path)
  }
  // ③ 注册：apply 后两者都进注册表，source=bundled，路径可定位（排障用）。
  const registered: SkillRegistration[] = []
  const warnings: string[] = []
  const result = applyBundledSkills({
    logger: { warn: (message: string) => warnings.push(message) },
    skills: { register(skill: SkillRegistration) { registered.push(skill); return () => {} } },
  })
  assert.deepEqual(warnings, [], `注册不该有 warn：${warnings.join(' | ')}`)
  assert.deepEqual(result.failed, [])
  for (const name of ['dispatch-gates', 'approval-flow']) {
    const skill = registered.find(item => item.name === name)
    assert.ok(skill !== undefined, `${name} 没被注册`)
    assert.equal(skill.source, 'bundled')
    assert.ok(skill.path.endsWith('SKILL.md'))
  }
})
