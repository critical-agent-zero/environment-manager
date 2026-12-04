export type {
  SecretStore, DatabaseProvider, IdpDatabaseWriter, OidcClientSecrets, SecretStorage, CISecretStore,
  Adapters, Manifest,
  DatabaseRotationConfig, SecretRotationConfig, RotationConfig, GitHubMapping,
  RotationOutcome, RotateResult, RotateOptions, CreatedServiceAccount,
  RotationStalenessWarning,
  ClaudeCodeMapping,
} from './types.js'

export { loadManifest, loadRotationConfig } from './manifest.js'
export { computeRender, renderDotenv, writeEnvFile, type RenderResult, type RenderOptions } from './render.js'
export { rotateDatabase, rotateSecret, type RotateSecretOptions } from './rotate.js'
export { serviceAccountName, parseExpiresIn, serviceAccountExpiry } from './new-service-account.js'
export {
  loadServiceAccounts, recordServiceAccount, supersededServiceAccounts, markServiceAccountRevoked, serviceAccountsFile,
  type ServiceAccountRecord, type MarkRevokedResult,
} from './service-accounts.js'
export {
  reconcileOidcClients, storedSecretMatches, hashClientSecret,
  type OidcReconcileResult, type OidcSecretColumn, type IdpClientSecret,
} from './reconcile-oidc.js'
export { clearPreviousClientSecret, findIdpClientSecret, type ClearPreviousResult } from './clear-previous.js'
export { validateRotationConfig } from './config-validation.js'
export { neonBranchId, knownEnvironments } from './environments.js'
export { checkStaleness, recordRotation, loadRotationState, saveRotationState, rotationKey } from './rotation-state.js'
export { reconcileClaudeCode, type ClaudeCodeReconcileResult } from './reconcile-claude-code.js'

export { OnePasswordSecretStore } from './adapters/onepassword.js'
export { NeonDatabaseProvider } from './adapters/neon.js'
export { PostgresIdpDatabaseWriter } from './adapters/idp-postgres.js'
export { GitHubCISecretStore } from './adapters/github.js'
