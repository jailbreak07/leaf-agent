// Only apps/console runs Vitest. A bare invocation at the root must never
// pick up Node test suites or files from another checkout.
export default {
  test: {
    include: [],
    exclude: ['.worktrees/**', '**/.worktrees/**', 'node_modules/**', 'dist/**'],
  },
};
