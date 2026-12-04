// --- Port: SecretStore ---

export interface SecretStore {
  canResolve(value: string): boolean
  resolve(value: string): Promise<string>
  write(itemId: string, field: string, value: string): Promise<void>
}

// --- Port: DatabaseProvider ---

export interface DatabaseProvider {
  resetRolePassword(projectId: string, branchId: string, roleName: string): Promise<string>
  getConnectionUri(projectId: string, branchId: string, roleName: string): Promise<string>
}

// --- Port: IdpDatabaseWriter ---

/**
 * How the provider's database keeps a client secret: `plaintext`, the value
 * itself, or `sha256`, as `sha256:` and the lowercase hex SHA-256 of the
 * value's UTF-8 bytes.
 */
export type SecretStorage = 'plaintext' | 'sha256'

/** The two secret columns of one `oidc_clients` row, as the database holds them. */
export interface OidcClientSecrets {
  clientSecret: string | null
  previousClientSecret: string | null
}

export interface IdpDatabaseWriter {
  readOidcClientSecret(connectionUri: string, oidcClientId: string): Promise<string | null>
  updateOidcClientSecret(connectionUri: string, oidcClientId: string, newSecret: string): Promise<void>
  clearPreviousOidcClientSecret(connectionUri: string, oidcClientId: string): Promise<void>
  /**
   * Both columns of one client, or null for a client the table does not have.
   * Only a secret with `secretStorage: sha256` needs this method and the next:
   * an adapter without them serves every other secret as before.
   */
  readOidcClientSecrets?(connectionUri: string, oidcClientId: string): Promise<OidcClientSecrets | null>
  /**
   * Sets both columns to `to`, in place: nothing moves from one column to the
   * other. It writes only if the row still holds `from`, what was read, and
   * throws otherwise, so a rotation that ran in between is never overwritten.
   */
  replaceOidcClientSecrets?(
    connectionUri: string,
    oidcClientId: string,
    from: OidcClientSecrets,
    to: OidcClientSecrets,
  ): Promise<void>
}

// --- Port: CISecretStore ---

/**
 * GitHub Actions secrets. `environment` names a GitHub environment of the
 * repository; without it, the secret and its fingerprint are the
 * repository's own.
 */
export interface CISecretStore {
  upsertSecret(owner: string, repo: string, secretName: string, value: string, environment?: string): Promise<void>
  upsertFingerprint(owner: string, repo: string, secretName: string, fingerprint: string, environment?: string): Promise<void>
  getFingerprint(owner: string, repo: string, secretName: string, environment?: string): Promise<string | null>
}

// --- Adapter bundle passed to core functions ---

export interface Adapters {
  secrets: SecretStore
  database?: DatabaseProvider
  idpDatabase?: IdpDatabaseWriter
  ciSecrets?: CISecretStore
}

// --- Manifest types ---

export interface Manifest {
  shared: Record<string, string>
  projects: Record<string, Record<string, string>>
  ignore?: string[]
}

// --- Annotated manifest types ---

export type ManifestValue = string | { value: string; from: string }

export interface RawManifest {
  shared: Record<string, ManifestValue>
  projects: Record<string, Record<string, ManifestValue>>
}

// --- Rotation config types ---

export interface DatabaseRotationConfig {
  name: string
  rotationIntervalDays?: number
  neon: {
    projectId: string
    /** The branch of the `production` environment: the same as `branches.production`. */
    productionBranchId?: string
    /** The branch of the `preview` environment: the same as `branches.preview`. */
    previewBranchId?: string
    /**
     * Environment name to Neon branch id. An environment with no branch here
     * (or, for production and preview, in the two keys above) has none: the
     * database is left alone in it. Read it with `neonBranchId`.
     */
    branches?: Record<string, string>
    roleName: string
  }
  onePassword: {
    itemId: string
    field: string
  }
}

export interface GitHubMapping {
  owner: string
  repo: string
  secretName: string
  /**
   * A GitHub environment of the repository (its Settings → Environments), not
   * one of this tool's own `environments` such as production or preview. When
   * set, the secret and its fingerprint are written to that environment only.
   * It must already exist.
   */
  githubEnvironment?: string
}

export interface ClaudeCodeMapping {
  mcpServer: string
  envVar?: string
  header?: string
  headerPrefix?: string
}


export interface SecretRotationConfig {
  name: string
  type: 'random' | 'idp-client' | 'external' | 'op-service-account' | 'github-pat'
  byteLength?: number
  format?: 'hex' | 'alphanumeric'
  skipRotation?: boolean
  rotationIntervalDays?: number
  oidcClientId?: string
  idpDatabase?: string
  /**
   * For an `idp-client` secret: how its `idpDatabase` keeps the client secret.
   * Without it, `plaintext`.
   */
  secretStorage?: SecretStorage
  opServiceAccount?: {
    accountName: string
    vault: string
    permissions: string
    expiresIn: string
    /**
     * The Claude Code settings file that receives the token. Without it, no
     * settings file is written.
     */
    settingsLocalPath?: string
    /**
     * `githubRepo` (as `owner/repo`) and `githubSecretName` go together: the
     * GitHub secret the entry brings with it. Without them it has none, and
     * only the `github` targets are used. Read them with `getGitHubTargets`.
     */
    githubSecretName?: string
    githubRepo?: string
    /**
     * A GitHub environment of `githubRepo`. When set, the token and its
     * fingerprint are written to that environment only, as for a `github`
     * target. It must already exist.
     */
    githubEnvironment?: string
  }
  pat?: {
    name: string
    expirationDays: number
    permissions: { repository?: Record<string, string> }
    repositories: string[]
    owner: string
  }
  onePassword?: {
    itemId: string
    field: string
  }
  github?: GitHubMapping[]
  claudeCode?: ClaudeCodeMapping[]
  environments: string[]
}

export interface RotationConfig {
  /** 1Password vault holding the items below; OP_VAULT in the environment wins. */
  vault?: string
  /**
   * op:// references for the credentials the tool itself needs. Only
   * NEON_API_KEY and GITHUB_TOKEN are accepted; the same variable in the
   * environment wins.
   */
  toolEnv?: Record<string, string>
  /**
   * An op:// reference to the key of the GitHub fingerprints. With it, a
   * fingerprint is `fp2:` and an HMAC-SHA-256 of the target and the value;
   * without it, `fp:` and a truncated SHA-256 of the value. Read it with
   * `fingerprintKeyReader`.
   */
  fingerprintKey?: string
  databases: DatabaseRotationConfig[]
  secrets: SecretRotationConfig[]
}

// --- GitHub secret verification types ---

export interface GitHubSecretVerification {
  secretName: string
  repo: string
  /** The GitHub environment the secret belongs to, when it is not the repository's own. */
  githubEnvironment?: string
  /**
   * `old-format`: rotation.yaml has `fingerprintKey` and the stored
   * fingerprint was made without a key, so it says nothing either way about
   * the value.
   */
  status: 'ok' | 'mismatch' | 'unverified' | 'old-format' | 'error'
  opFingerprint?: string
  githubFingerprint?: string | null
  error?: string
}

// --- Rotate result types ---

/**
 * A 1Password service account that `rotate` created: its name and times,
 * never its token.
 */
export interface CreatedServiceAccount {
  /** The name the account was created with: `opServiceAccount.accountName` and the UTC date and time. */
  accountName: string
  /** ISO 8601. */
  createdAt: string
  /** `opServiceAccount.expiresIn`, as rotation.yaml has it. */
  expiresIn: string
  /** ISO 8601: `createdAt` plus `expiresIn`. Null when the tool cannot parse `expiresIn`. */
  expiresAt: string | null
}

export interface RotationOutcome {
  name: string
  env: string
  status: 'ok' | 'dry-run' | 'skipped' | 'error'
  error?: string
  /** For a database: the Neon branch whose role password is (dry-run) or was (ok) reset. */
  branchId?: string
  /** For an `op-service-account` secret that was rotated: the account that was created. */
  serviceAccount?: CreatedServiceAccount
}

export interface RotationStalenessWarning {
  name: string
  daysSinceRotation: number
  rotationIntervalDays: number
}

export interface RotateResult {
  results: RotationOutcome[]
}

export interface RotateOptions {
  dryRun: boolean
  service?: string
  secret?: string
  mode: 'db' | 'secrets' | 'all'
}
