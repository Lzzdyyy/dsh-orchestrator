import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectProblems } from '../../scripts/check-docs.ts'
import { tempDir } from '../helpers.ts'

function checkIntro(intro: string): string[] {
  const root = tempDir('orch-readme-')
  try {
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'package.json'), '{}')
    writeFileSync(join(root, 'README.md'), [
      '# dsh-orchestrator', '', intro, '', '## 安装',
      '兼容基线 DSH 0.2.2-rc.5', '@wjj865-code/dsh-orchestrator@1.6.1', '## 三分钟跑通',
    ].join('\n'))
    return collectProblems(root).problems
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('README 开头接受自然语言和带标签的引用简介', () => {
  assert.deepEqual(checkIntro('让多个 AI 分工写代码。'), [])
  assert.deepEqual(checkIntro('> **一句话定位**：让多个 AI 分工写代码。'), [])
})

test('README 不能用后续章节、徽章、代码或空标签代替简介', () => {
  for (const intro of [
    '', '![CI](https://example.org/ci)', '[![CI](https://example.org/ci)](https://example.org)',
    '```mermaid\nflowchart TD\n```', '> **一句话定位**：', '<!-- 这里是注释 -->',
  ]) {
    assert.match(checkIntro(intro).join('\n'), /简介/, intro)
  }
})
