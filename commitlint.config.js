export default {
  extends: ['@commitlint/config-conventional'],
  // Dependabot writes "build(deps): Bump x from 1 to 2", which subject-case refuses.
  // Its subjects are generated, so skip them rather than relax the rule for everyone.
  ignores: [(message) => /^(build|ci)\(deps(-dev)?\): Bump /.test(message)],
}
