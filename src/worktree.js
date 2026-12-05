// worktree 隔离门面：宿主侧 git 能力实现在 src/worktree/service.js，这里只做原样再导出——调用点的
// import 路径统一成 `../worktree.js`，内部怎么拆文件不再外泄。
//
// 目录内其余文件按职责直接引用（不进门面）：
//   facts.js    状态事实源（叶子模块，不 import 任何东西）
//   request.js  结构化请求校验 + 约定式命名 + 展示文案（纯函数）
//   service.js  宿主侧 git 能力（探测 / 建树 / 删树 / 写 exclude / 目标换算）
export * from './worktree/service.js'
