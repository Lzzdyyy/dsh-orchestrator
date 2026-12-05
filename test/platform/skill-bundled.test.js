// 随包技能统一注册器（0.44.0）：原 grill-me 单技能模块与 orch-guides 批量模块合并后的唯一入口。
// 两层断言：
//   1. `skills/grill-me/SKILL.md` 本身格式合规、协议要点齐全（拷问式澄清的九条硬口径）；
//   2. `src/skill-bundled.js` 把正文注册成**预设作用域**的运行时技能，失败只 warn、不让预设挂载崩。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUNDLED_SKILL_NAMES, apply, inject, name, readBundledSkill,
} from '../../src/skill-bundled.js'
import { parseSkillMarkdown } from '../../src/skill-markdown.js'

/** 替身：预设作用域上下文（真宿主会注入 skills 服务与 logger）。 */
function fakeSkillCtx() {
  const registered = []
  const warnings = []
  return {
    registered,
    warnings,
    ctx: {
      logger: { warn: message => warnings.push(message) },
      skills: { register(skill) { registered.push(skill); return () => {} } },
    },
  }
}

test('SKILL.md 格式合规：frontmatter name=kebab / description 必填 / 含 whenToUse', () => {
  const skill = readBundledSkill('grill-me')
  assert.equal(skill.name, 'grill-me')
  assert.match(skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.ok(skill.description.length > 10, 'description 要能当路由摘要（不是一句话占位）')
  assert.ok(typeof skill.whenToUse === 'string' && skill.whenToUse.length > 10, 'whenToUse 必填')
  // 正文是 frontmatter 之后的正文：标题打头，frontmatter 键不泄进技能内容。
  assert.match(skill.content, /^# grill-me/)
  assert.equal(skill.content.includes('whenToUse:'), false)
  assert.ok(skill.path.endsWith('skills/grill-me/SKILL.md') || skill.path.endsWith('skills\\grill-me\\SKILL.md'), skill.path)
})

test('SKILL.md 协议要点齐全：前沿提问 / 每问带推荐 / 事实自己查 / 决策归用户 / 2 轮 8 问 / 三栏 / T2-T3 / grill≠批准', () => {
  const { content } = readBundledSkill('grill-me')
  const required = [
    ['一次只问一个决定性问题', /一次只问一个决定性问题/],
    ['每问带我的推荐', /每问必须带我的推荐/],
    ['事实我自己查', /事实我自己查/],
    ['决策归用户', /决策归用户/],
    ['前沿提问', /前沿提问/],
    ['2 轮 / 8 问上限', /2 轮 \/ 8 问/],
    ['决策记录三栏', /决策点\s*\|\s*你定的\s*\|\s*影响/],
    ['与 T2 衔接', /T2/],
    ['与 T3 衔接', /T3/],
    ['grill ≠ 批准', /grill ≠ 批准/],
    ['不替代计划批准', /不替代计划批准|计划批准仍然/],
    ['停止条件', /停止条件/],
  ]
  for (const [label, pattern] of required) assert.match(content, pattern, `技能正文缺「${label}」`)
  // 归属：灵感来自 Matt Pocock 的 grilling（MIT），措辞重写；不能把 GPL 版本抄进来。
  assert.match(content, /Matt Pocock/)
  assert.match(content, /MIT/)
})

test('karpathy-guidelines 随包：四条准则要点齐全（先想后写 / 最小方案 / 外科手术式改动 / 目标可验证）', () => {
  const skill = readBundledSkill('karpathy-guidelines')
  assert.equal(skill.name, 'karpathy-guidelines')
  assert.ok(skill.description.length > 20, 'description 要能当路由摘要')
  assert.ok(typeof skill.whenToUse === 'string' && skill.whenToUse.length > 20, 'whenToUse 必填（写码/评审/重构前触发）')
  for (const pattern of [
    /## 1\. Think Before Coding/,
    /## 2\. Simplicity First/,
    /## 3\. Surgical Changes/,
    /## 4\. Goal-Driven Execution/,
    /Karpathy/,
  ]) {
    assert.match(skill.content, pattern)
  }
})

test('refactor 随包：正文要点齐全（行为不变 / 小步 / 代码坏味道 / 常用操作），两份预设各自可见', () => {
  const skill = readBundledSkill('refactor')
  assert.equal(skill.name, 'refactor')
  assert.ok(skill.description.length > 20, 'description 要能当路由摘要')
  assert.ok(typeof skill.whenToUse === 'string' && skill.whenToUse.length > 20, 'whenToUse 必填（重构类任务开工前触发）')
  for (const pattern of [
    /## Overview/,
    /## Refactoring Principles/,
    /Behavior is preserved/,
    /## Common Code Smells & Fixes/,
    /## Common Refactoring Operations/,
    /Extract Method/,
  ]) {
    assert.match(skill.content, pattern)
  }
  // 协调者预设（不带 config = 全量）与 worker 预设子集都要能注册到 refactor。
  const coordinator = fakeSkillCtx()
  apply(coordinator.ctx)
  assert.ok(coordinator.registered.some(item => item.name === 'refactor'), '协调者全量注册缺 refactor')
  const worker = fakeSkillCtx()
  apply(worker.ctx, { skills: ['karpathy-guidelines', 'refactor'] })
  assert.deepEqual(worker.registered.map(item => item.name), ['karpathy-guidelines', 'refactor'])
  // karpathy-guidelines 仍在：路由的另一半，不许在半路被删掉。
  assert.ok(BUNDLED_SKILL_NAMES.includes('karpathy-guidelines'))
})

test('apply 注册全部随包技能：预设作用域、source=bundled、正文不带 frontmatter', () => {
  assert.deepEqual(inject, ['skills'], '要声明 skills 服务依赖，否则预设里拿不到注册表')
  const { ctx, registered, warnings } = fakeSkillCtx()
  const result = apply(ctx)
  assert.deepEqual(warnings, [])
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.registered, [...BUNDLED_SKILL_NAMES])
  assert.equal(registered.length, BUNDLED_SKILL_NAMES.length)
  const skill = registered.find(item => item.name === 'grill-me')
  assert.equal(skill.source, 'bundled')
  assert.ok(skill.description.length > 0)
  assert.ok(skill.whenToUse !== undefined)
  assert.match(skill.content, /^# grill-me/)
  assert.ok(skill.path.endsWith('SKILL.md'), '注册里带绝对路径，排障时能定位到真文件')
  assert.equal(name, 'dsh-orchestrator-skill-bundled')
})

// 统一注册器的核心不变量：清单与 skills/ 目录必须一一对应。
// 漏登记 = 运行时只 warn 跳过、会话里静默少一个技能；多出目录 = 随包发了没人注册的死文件。
test('BUNDLED_SKILL_NAMES 与 skills/ 目录一一对应', () => {
  const dirs = readdirSync(new URL('../../skills/', import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  assert.deepEqual([...BUNDLED_SKILL_NAMES].sort(), dirs)
})

test('config.skills 只注册子集（worker 预设用：不把编排指引泄漏给子会话）', () => {
  const { ctx, registered, warnings } = fakeSkillCtx()
  apply(ctx, { skills: ['grill-me'] })
  assert.deepEqual(warnings, [])
  assert.deepEqual(registered.map(item => item.name), ['grill-me'])
})

test('SKILL.md 缺失只 warn、不抛、不注册：技能是增强项，不能让预设挂载失败', () => {
  const { ctx, registered, warnings } = fakeSkillCtx()
  apply(ctx, { skills: ['grill-me'], skillPaths: { 'grill-me': join(mkdtempSync(join(tmpdir(), 'orch-skill-')), 'missing.md') } })
  assert.equal(registered.length, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /grill-me 技能加载失败/)
  assert.match(warnings[0], /ENOENT|no such file/i)
})

test('parseSkillMarkdown 对坏 frontmatter 给可读报错（而不是静默注册空技能）', () => {
  assert.throws(() => parseSkillMarkdown('# 没有 frontmatter\n'), /缺少 YAML frontmatter/)
  assert.throws(() => parseSkillMarkdown('---\nname: grill-me\ndescription: d\n'), /没有结束的 ---/)
  assert.throws(() => parseSkillMarkdown('---\ndescription: d\n---\nbody'), /缺少 name/)
  assert.throws(() => parseSkillMarkdown('---\nname: Grill-Me\ndescription: d\n---\nbody'), /kebab-case/)
  assert.throws(() => parseSkillMarkdown('---\nname: grill-me\n---\nbody'), /缺少 description/)
  assert.throws(() => parseSkillMarkdown('---\nname: grill-me\ndescription: d\n---\n\n'), /没有正文/)
  // 引号与注释按 YAML 习惯处理，顶层标量以外的行给可读报错。
  const quoted = parseSkillMarkdown('---\n# 注释\nname: "grill-me"\ndescription: \'带引号的描述\'\nwhenToUse: 用时\n---\n正文')
  assert.deepEqual(quoted, { name: 'grill-me', description: '带引号的描述', whenToUse: '用时', content: '正文' })
  assert.throws(() => parseSkillMarkdown('---\nname: grill-me\ndescription: d\nnested:\n  key: v\n---\nbody'), /不支持嵌套|无法解析 frontmatter 行/)
})

test('apply 在注册失败时也只 warn（平台校验拒绝不影响预设启动）', () => {
  const { warnings } = fakeSkillCtx()
  const ctx = {
    logger: { warn: message => warnings.push(message) },
    skills: { register() { throw new Error('invalid skill name') } },
  }
  const result = apply(ctx, { skills: ['grill-me'] })
  assert.deepEqual(result.registered, [])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /grill-me 技能注册失败/)
})

test('技能正文随文件走：改 SKILL.md（临时副本）就能换正文，模块不内嵌副本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-skill-'))
  const file = join(dir, 'SKILL.md')
  writeFileSync(file, '---\nname: grill-me\ndescription: 临时描述\nwhenToUse: 临时\n---\n# grill-me\n临时正文', 'utf8')
  const { ctx, registered } = fakeSkillCtx()
  apply(ctx, { skills: ['grill-me'], skillPaths: { 'grill-me': file } })
  assert.equal(registered[0].description, '临时描述')
  assert.match(registered[0].content, /临时正文/)
  // name 与技能身份不一致时拒绝注册（避免把别的技能挂在 grill-me 名下）。
  writeFileSync(file, '---\nname: other-skill\ndescription: d\n---\nbody', 'utf8')
  const second = fakeSkillCtx()
  apply(second.ctx, { skills: ['grill-me'], skillPaths: { 'grill-me': file } })
  assert.equal(second.registered.length, 0)
  assert.match(second.warnings[0], /应为「grill-me」/)
})
