---
name: refactor
description: 'Surgical code refactoring to improve maintainability without changing behavior. Covers extracting functions, renaming variables, breaking down god functions, improving type safety, eliminating code smells, and applying design patterns. Less drastic than repo-rebuilder; use for gradual improvements.'
whenToUse: 重构类任务开工前（只改结构不改行为：提取/合并函数、改名、拆 god function、删死代码、消除重复、消除代码坏味道）；用户说「重构一下」「清理这段代码」「improve this」时。混入行为变更的任务不按重构处理。
license: MIT
---

# Refactor

## Overview

Improve code structure and readability without changing external behavior. Refactoring is gradual evolution, not revolution. Use this for improving existing code, not rewriting from scratch.

## When to Use

Use this skill when:

- Code is hard to understand or maintain
- Functions/classes are too large
- Code smells need addressing
- Adding features is difficult due to code structure
- User asks "clean up this code", "refactor this", "improve this"

## The Golden Rules

1. **Behavior is preserved** - Refactoring doesn't change what the code does, only how.
2. **Small steps** - Make tiny changes, test after each.
3. **Version control is your friend** - Commit before and after each safe state.
4. **Tests are essential** - Without tests, you're not refactoring, you're editing.
5. **One thing at a time** - Don't mix refactoring with feature changes.

## Safe Refactoring Process

1. **PREPARE**: Ensure tests exist and pass before editing.
2. **IDENTIFY**: Name the concrete code smell (long function, duplication, deep nesting, dead code, weak types, inappropriate intimacy).
3. **REFACTOR (small steps)**: Make one focused structural change at a time and re-run tests.
4. **VERIFY**: Re-run full typecheck/test suite; confirm behavior is unchanged.
5. **CLEAN UP**: Remove orphaned imports/helpers left by your change; keep diff tight.

## Refactoring Checklist

- [ ] Functions are small, focused, and clearly named
- [ ] Duplicated logic consolidated without speculative abstractions
- [ ] Guard clauses / early returns replace deep nesting
- [ ] Dead code and unused imports introduced or exposed by the refactor are removed
- [ ] Strict types preserved (no bulk `any` casts)
- [ ] All existing and new tests pass
