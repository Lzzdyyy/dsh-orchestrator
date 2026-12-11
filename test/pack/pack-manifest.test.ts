import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PACK_SCHEMA_VERSION, defaultHealth, relativePathProblem, validateManifest, validateSkillMarkdown, exactVersionProblem,
} from '../../packages/pack/src/manifest.ts'
import type { ManifestResult } from '../../packages/pack/src/manifest.ts'
import { manifestOf, validManifest } from './pack-fixtures.ts'

// P1：manifest 校验的边界用例。每条都对应「手改/工厂生成的包真的能被带坏」的一种方式，
// 不是 schema 自我欣赏：越界路径、latest、非白名单 registry、凭据值落盘、技能名重复
// 都是凭一条就能把「包内隔离 / 供应链可追溯 / 不托管凭据」破坏掉的项。

const errorText = (result: ManifestResult): string => result.errors.join('；')

/** 只取错误文本：非 ok 时才有 errors。 */
const errorOf = (overrides: Record<string, unknown> = {}): string => errorText(validateManifest(validManifest(overrides)))

test('P1 manifest：合法包通过并补默认值（publisher/order/health 归一化）', () => {
  const result = validateManifest(validManifest())
  assert.equal(result.ok, true, errorText(result))
  const manifest = manifestOf(result)
  assert.equal(manifest.schemaVersion, PACK_SCHEMA_VERSION); assert.equal(manifest.preset.order, 210)
  assert.equal(manifest.skillsDir, 'skills'); assert.deepEqual(manifest.platforms, ['desktop'])
  // 没给 skillsDir 时默认 skills；没给 health 时由 defaultHealth 生成最小集。
  const bare = validateManifest({ ...validManifest(), skillsDir: undefined })
  assert.equal(bare.ok, true, errorText(bare))
  const bareManifest = manifestOf(bare)
  assert.equal(bareManifest.skillsDir, 'skills'); assert.deepEqual(defaultHealth(bareManifest).map(item => item.kind), ['files'])
})

test('P1 manifest：schemaVersion / id / name / publisher 的非法值都被拒', () => {
  assert.match(errorOf({ schemaVersion: 1 }), /schemaVersion/)
  assert.match(errorOf({ id: 'Demo Pack' }), /id 不合法/); assert.match(errorOf({ id: '../escape' }), /id 不合法/)
  assert.match(errorOf({ name: '' }), /name 不能为空/); assert.match(errorOf({ publisher: 'third-party' }), /publisher/)
  assert.match(errorOf({ platforms: ['web'] }), /不支持的 platform/); assert.match(errorOf({ platforms: [] }), /platforms 不能为空/)
})

test('P1 manifest：版本必须精确（latest / ^ / ~ / 范围一律拒绝）', () => {
  for (const bad of ['latest', '^2.0.12', '~2.0.12', '>=2.0.12', '2.x', '2.0']) {
    assert.match(errorOf({ version: bad }), /version/)
  }
  assert.equal(exactVersionProblem('2.0.12'), undefined); assert.equal(exactVersionProblem('0.1.0-rc.1'), undefined)
})

test('P1 manifest：技能名 kebab-case、不重复、每个都要 description', () => {
  assert.match(errorOf({ skills: [] }), /skills 必须是非空数组/); assert.match(errorOf({ skills: [{ name: 'Bad_Name', description: 'x' }] }), /kebab-case/)
  assert.match(errorOf({ skills: [{ name: 'a-skill', description: 'x' }, { name: 'a-skill', description: 'y' }] }), /技能名重复/)
  assert.match(errorOf({ skills: [{ name: 'a-skill', description: '' }] }), /description 不能为空/)
})

test('P1 manifest：skillsDir / health 路径不允许越界', () => {
  for (const bad of ['../outside', 'C:\\packs', '/abs/path', 'a/../../b', 'a//b']) {
    assert.notEqual(relativePathProblem(bad), undefined, `应拒绝：${bad}`)
  }
  assert.equal(relativePathProblem('skills/sub'), undefined); assert.match(errorOf({ skillsDir: '../escape' }), /skillsDir/)
  assert.match(errorOf({ health: [{ id: 'files', kind: 'files', spec: { paths: ['../x.md'] } }] }), /health\[0\]\.spec\.paths/)})
test('P1 manifest：CLI 只认 pnpm + 白名单 registry + integrity/license/sourceUrl', () => {
  const install = {
    manager: 'npm', package: 'demo-cli', version: '1.0.0', scope: 'pack-local',
    registry: 'https://registry.npmjs.org', integrity: 'sha512-x', license: 'MIT', sourceUrl: 'https://example.com',
  }
  const withInstall = (patch: Record<string, string>) =>
    errorOf({ cli: [{ id: 'demo-cli', purpose: '演示 CLI', install: { ...install, ...patch } }] })
  assert.match(withInstall({}), /manager 只支持/)
  assert.match(withInstall({ manager: 'pnpm', registry: 'https://evil.example.com' }), /registry 不在白名单/)
  assert.match(withInstall({ manager: 'pnpm', version: 'latest' }), /install\.version/)
  const ok = validateManifest(validManifest({ cli: [{
    id: 'demo-cli', purpose: '演示',
    install: { ...install, manager: 'pnpm', package: '@scope/demo', license: 'Apache-2.0' },
  }] }))
  assert.equal(ok.ok, true, errorText(ok)); assert.equal(manifestOf(ok).cli[0].optional, true)
})

test('P1 manifest：env 只声明变量名/用途，值字段出现即拒', () => {
  const base = { ref: 'DEMO_TOKEN', kind: 'secret', required: true, purpose: '演示凭据' }
  const ok = validateManifest(validManifest({ env: [base] }))
  assert.equal(ok.ok, true, errorText(ok)); assert.match(errorOf({ env: [{ ...base, ref: 'demo' }] }), /env\[0\]\.ref/)
  assert.match(errorOf({ env: [base, base] }), /env 变量名重复/); assert.match(errorOf({ env: [{ ...base, kind: 'text' }] }), /kind 只能是/)
  for (const field of ['value', 'default', 'secret', 'token']) {
    assert.match(errorOf({ env: [{ ...base, [field]: 'x' }] }), /不得包含/, `${field} 字段必须被拒（manifest 不落盘任何值）`)
  }
})

test('P1 manifest：health 合法形状通过并保留 soft 标记', () => {
  const ok = validateManifest(validManifest({
    health: [
      { id: 'skills', kind: 'files', spec: { paths: ['skills/demo-skill/SKILL.md'] } },
      { id: 'env', kind: 'env', spec: { refs: ['DEMO_TOKEN'] }, soft: true },
    ],
  }))
  assert.equal(ok.ok, true, errorText(ok)); assert.equal(manifestOf(ok).health[1].soft, true)
})

test('P1 技能文件：frontmatter 合法、name 与清单一致、正文非空', () => {
  const text = '---\nname: demo-skill\ndescription: 演示技能\n---\n\n正文内容\n'
  assert.equal(validateSkillMarkdown(text, { expectedName: 'demo-skill' }).ok, true)
  assert.match(validateSkillMarkdown(text, { expectedName: 'other-skill' }).errors.join(''), /不一致/)
  assert.match(validateSkillMarkdown('没有 frontmatter', { file: 'a.md' }).errors.join(''), /缺少 YAML frontmatter/)
  assert.match(validateSkillMarkdown('---\nname: demo-skill\n---\n\n正文\n', { file: 'b.md' }).errors.join(''), /缺少 description/)
})

test('P1 manifest：env 声明里 required 缺省为 true（面板按 required 分级）', () => {
  const result = validateManifest(validManifest({ env: [{ ref: 'DEMO_ID', kind: 'plain', purpose: '演示 id' }] }))
  assert.equal(result.ok, true); assert.equal(manifestOf(result).env[0].required, true)
})

test('P1 manifest：非对象输入不抛，返回可读错误', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    const result = validateManifest(bad)
    assert.equal(result.ok, false); assert.match(result.errors.join(''), /manifest 必须是对象/)
  }
})

