/**
 * Xcrossify repository dependency guard.
 * Keep this intentionally small: workspace package contracts live in package.json
 * and TypeScript project references; this file prevents the highest-risk graph bug.
 */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      comment: 'Workspace source dependencies must remain acyclic.',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|node_modules|generated)(/|$)' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      conditionNames: ['types', 'import', 'node', 'default'],
      exportsFields: ['exports'],
    },
  },
};
