# environment-manager

Keep your app's secrets in 1Password and let this tool put them where they are needed: `.env` files, GitHub Actions secrets, and a few other places. It can also rotate secrets on a schedule.

Everything is driven by YAML files in a `.environment-manager/` directory in your repository. Put `op://` references to secrets in those files, never the secrets themselves; the tool does not stop you.

## Install

```sh
npm install --save-dev @critical-labs/environment-manager
```

You need Node 22 or later and the [1Password CLI](https://developer.1password.com/docs/cli/get-started/) (`op`). Locally, turn on the 1Password desktop app's CLI integration. In CI, set `OP_SERVICE_ACCOUNT_TOKEN`.

Run every command from the root of your repository.

## Render a .env file

The simplest use. Describe the variables in a manifest, using `op://` references for secrets:

```yaml
# .environment-manager/production.manifest.yaml
shared:
  NODE_ENV: production
  DATABASE_URL: "op://My Vault/Database/connection_string"
  SESSION_SECRET: "op://My Vault/App secrets/session_secret"

projects:
  worker:
    QUEUE_CONCURRENCY: "4"
```

Preview the result. Secret values are masked:

```sh
npx environment-manager render production --dry-run
```

```
[DRY RUN] 3 vars (2 secret, 1 literal):
  NODE_ENV=production
  DATABASE_URL=******
  SESSION_SECRET=******
```

Then write the file:

```sh
npx environment-manager render production --out .env
npx environment-manager render production --project worker --out worker.env
```

The file is written with mode `0600`. `--project` adds that project's variables on top of `shared`.

## Keep GitHub Actions secrets in sync

Secrets that GitHub Actions needs are listed in `.environment-manager/rotation.yaml`. Each entry names the 1Password item and field that hold the value, and the repositories that need it:

```yaml
# .environment-manager/rotation.yaml
vault: My Vault

databases: []

secrets:
  - name: deploy-key
    type: external
    onePassword: { itemId: "Deploy key", field: "credential" }
    github:
      - { owner: my-org, repo: my-app, secretName: DEPLOY_KEY }
    environments: [production]
```

Check whether GitHub matches 1Password, then fix any drift:

```sh
npx environment-manager verify production
npx environment-manager sync production          # preview
npx environment-manager sync production --apply  # write
```

GitHub does not let anyone read a secret back, so when `sync` writes a secret it also stores a short fingerprint of the value in a repository variable named `<SECRET>__FINGERPRINT`. `verify` compares those fingerprints. A fingerprint is a truncated SHA-256 hash: it does not reveal a long random secret, but anyone who can read the repository's variables could guess a short or predictable one. Only sync secrets that are long and random.

GitHub access uses `GITHUB_TOKEN` if it is set, and otherwise your `gh` CLI login.

### Environment secrets

A repository secret can be read by a workflow run on any branch. For a powerful credential, such as a write key to production storage or a deploy key, use a GitHub **environment** secret instead. A GitHub environment can be limited to chosen branches and can (depending on your plan) require a reviewer, so only a workflow that runs from a protected branch and names that environment gets the value.

Name the environment on the GitHub target with `githubEnvironment`:

```yaml
secrets:
  - name: storage-write-key
    type: external
    onePassword: { itemId: "Storage write key", field: "secret_access_key" }
    github:
      - { owner: my-org, repo: my-app, githubEnvironment: production-deploy, secretName: STORAGE_SECRET_ACCESS_KEY }
    environments: [production]
```

- **What gets written:** the secret goes to that environment only; nothing is written at repository level for that target. Its fingerprint goes to a variable of the same environment (`STORAGE_SECRET_ACCESS_KEY__FINGERPRINT`), and `verify` reads it from there. So a repository secret and an environment secret with the same name never share a fingerprint.
- **Both kinds at once:** a secret can list a repository target and environment targets side by side.
- **The environment must already exist.** environment-manager never creates one: its branch rules and reviewers are the repository owner's decision, and an environment created without them would only look protected. Create it under the repository's **Settings → Environments**.
  - A missing environment is reported on that target, naming the environment and the repository, in `verify` and `sync` (preview and `--apply`) alike. Other targets still run.
  - **Exit codes:** `verify` and `sync` report a failing GitHub target and carry on with the others, then exit 1. That includes `sync` preview and `sync --apply`, so a scripted sync against a missing environment fails rather than "succeeding" without writing. A preview's mismatch is not a failure.
- **Two kinds of environment:** `githubEnvironment` is a GitHub environment of the repository. It is not one of this tool's `environments` (`production`, `preview`), which pick the 1Password field and the run. A target with `environment:` is refused, so a typo can't quietly write a repository secret instead.
- **Output:** the environment appears beside the repository, for example `my-org/my-app [production-deploy]`.

**Token permissions for environment targets:**
- **Classic token:** the `repo` scope.
- **Fine-grained token**, on that repository:
  - **Environments: read and write**, for the environment's secrets and variables;
  - **Actions: read**, to look the environment up.
  - Repository targets need **Secrets: read and write** and **Variables: read and write**, as before.

## Rotate secrets

Change `type` to tell the tool how to make a new value:

| type | what `rotate` does |
| --- | --- |
| `random` | Generates a new random value (`byteLength`, `format: hex` or `alphanumeric`). |
| `idp-client` | Generates a new OIDC client secret; see [OIDC client secrets](#oidc-client-secrets). |
| `op-service-account` | Creates a new 1Password service account token. Needs a signed-in person. |
| `external` | Nothing. You rotate it by hand; the tool still syncs and verifies it. |
| `github-pat` | Nothing. GitHub has no API for creating fine-grained tokens. |

```yaml
secrets:
  - name: session-secret
    type: random
    byteLength: 32
    rotationIntervalDays: 90
    onePassword: { itemId: "App secrets", field: "session_secret" }
    github:
      - { owner: my-org, repo: my-app, secretName: SESSION_SECRET }
    environments: [production]
```

```sh
npx environment-manager rotate production                # preview
npx environment-manager rotate production --apply        # rotate everything rotatable
npx environment-manager rotate production --apply --secret session-secret
```

A rotation writes the new value to 1Password first, then pushes the secrets it rotated to GitHub and updates any OIDC databases, so they change in the same step. Claude Code settings are only updated by `sync --apply`. Anything else that reads the secret, such as a `.env` file on a server, picks up the new value the next time you render it.

`rotationIntervalDays` says how often a secret should change. `rotate --due` rotates only the secrets that are overdue. For secrets you rotate by hand, run `npx environment-manager record production deploy-key` afterwards to restart the clock; `sync` and `rotate` warn about any that are overdue.

The rotation history is kept on each machine, outside the repository: in `~/Library/Application Support/environment-manager/` on macOS and `~/.local/state/environment-manager/` elsewhere.

## Scheduled rotation on macOS

Some secrets can only be rotated by a signed-in person: creating a 1Password service account needs your 1Password account. `schedule` runs the rotation on your Mac:

```sh
npx environment-manager schedule install production
npx environment-manager schedule status production
npx environment-manager schedule uninstall production
```

`install` adds a LaunchAgent that runs `rotate production --due --apply --notify` when you log in and every day at 10:00 (change it with `--hour`). On a day with nothing due it exits without contacting 1Password. Otherwise it rotates what is due and shows a notification with the result. Logs are in `~/Library/Logs/environment-manager/`.

The agent does not run from your repository. `install` copies two things into `~/Library/Application Support/environment-manager/`:

- this release of the package, downloaded from the public npm registry and checked against the registry's integrity hash, with no install scripts;
- your `rotation.yaml` as it is now.

The agent uses only those copies, so pulling a commit or checking out a branch never changes what it does, and it works even when the repository is in a folder macOS keeps background jobs out of, such as `~/Documents`. After you change `rotation.yaml` or upgrade the package, run `schedule install` again. `schedule status` tells you when the repository's `rotation.yaml` no longer matches the copy.

A scheduled rotation of an `op-service-account` secret cannot update the settings file in your repository. Run `npx environment-manager sync production --apply` there afterwards; the notification reminds you.

On other systems, run `npx environment-manager rotate production --due --apply` from cron or a CI schedule.

## Treat the configuration as code

`rotation.yaml` decides where your secrets go, and the tool acts with your 1Password, GitHub, and Claude Code access. A malicious change to it could send secrets to someone else's repository. Review changes to `.environment-manager/` like code, and read the diff before re-running `schedule install`.

## Environments

The environment name, `production` above, picks the manifest file (`production.manifest.yaml`) and filters `rotation.yaml` entries by their `environments` list. For `rotation.yaml` entries, the `preview` environment reads and writes the 1Password field with `_preview` appended, so one item can hold both values.

## Credentials the tool itself needs

`toolEnv` in `rotation.yaml` loads credentials for the tool from 1Password before a command runs. Every value must be an `op://` reference:

```yaml
toolEnv:
  NEON_API_KEY: "op://My Vault/Neon/credential"
```

The `vault` setting is used when a command looks up an item by ID. The `OP_VAULT` environment variable overrides it.

## Neon databases

`rotate` can reset a [Neon](https://neon.tech) role's password and store the new connection string in 1Password. It needs `NEON_API_KEY`.

```yaml
databases:
  - name: main
    rotationIntervalDays: 90
    neon:
      projectId: "your-project-id"
      productionBranchId: "br-production-id"
      previewBranchId: "br-preview-id"
      roleName: app_user
    onePassword: { itemId: "Database", field: "connection_string" }
```

Restrict a run to databases with `--mode db`, or to secrets with `--mode secrets`.

## OIDC client secrets

If you run your own OIDC provider, the `idp-client` type keeps a client's secret in its database in step with 1Password. The database must have an `oidc_clients` table with `client_id`, `client_secret`, `previous_client_secret`, and `updated_at` columns, and must be one of your `databases`.

```yaml
  - name: web-client-secret
    type: idp-client
    oidcClientId: web-app
    idpDatabase: main
    onePassword: { itemId: "OIDC", field: "web_client_secret" }
    environments: [production]
```

When the secret changes, the old value moves to `previous_client_secret`, so a provider that checks both columns keeps accepting it while clients update. The tool does not clear that column; the old secret stays valid until the next rotation.

## Security notes

- **Fingerprints.** `verify` relies on truncated SHA-256 fingerprints stored as GitHub repository variables. They do not reveal long random secrets, but they would let someone with read access confirm a guess at a short or predictable one.
- **Writing to 1Password.** The tool writes new values with `op item edit`, which takes them as command-line arguments. While that command runs, other users on the same machine can see the value in the process list. Run rotations on a machine you do not share.
- **Old service accounts.** Rotating an `op-service-account` secret creates a new service account and leaves the old one valid until it expires. The 1Password CLI cannot delete service accounts; revoke old ones on 1Password.com.
- **OIDC clients.** The previous client secret stays valid until the next rotation.

To report a security problem that is not listed here, do not open a public issue: follow the [security policy](https://github.com/critical-labs/environment-manager/blob/main/SECURITY.md).

## Commands

| command | does |
| --- | --- |
| `render <name>` | Writes a `.env` file from `<name>.manifest.yaml`. |
| `verify <env>` | Compares GitHub Actions secrets with 1Password. |
| `sync <env>` | Pushes 1Password values to GitHub, OIDC databases, and Claude Code MCP settings. Preview unless `--apply`. |
| `rotate <env>` | Rotates secrets and databases. Preview unless `--apply`. |
| `record <env> <name>` | Records a rotation you did by hand. |
| `schedule install\|status\|uninstall <env>` | Manages scheduled rotation on macOS. |

Run `npx environment-manager <command> --help` for every option.

## Contributing

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org): `feat: ...`, `fix: ...`, `docs: ...`, and so on, with `!` or a `BREAKING CHANGE:` footer for breaking changes. `npm install` sets up a hook that checks each message, and CI rejects pull requests whose commits do not follow the format. [CHANGELOG.md](CHANGELOG.md) is generated from these messages, so write them for the people reading it.

The repository has GitHub's push protection on, so a push that contains a secret GitHub recognises is blocked: use placeholders in tests and examples, as the existing ones do.

## Releasing

1. On a branch, set the version and regenerate the changelog:

   ```sh
   npm version 1.2.3 --no-git-tag-version
   npx git-cliff --tag v1.2.3 -o CHANGELOG.md
   git commit -am "chore(release): v1.2.3"
   ```

2. Open a pull request for it, and merge it to `main` once CI passes and someone else has approved it. Then tag that commit and push the tag, which only a repository admin can do:

   ```sh
   git tag -a v1.2.3 -m v1.2.3 && git push origin v1.2.3
   ```

The publish workflow stages the release on npm, where a maintainer approves it, and creates a GitHub release with the same notes.

Two repository rulesets guard these steps:

- **`main`.** A change reaches `main` only through a pull request that passes CI and has one approving review from an account with write access. You cannot approve your own pull request, and a new push to it dismisses an earlier approval. So the release commit of step 1 needs a second person, like any other change. Repository admins can bypass the ruleset, but only when they merge a pull request: an admin can merge one that has no review or whose checks have not passed, and nobody can push to `main` directly.
- **Release tags.** Only repository admins can create, move or delete a tag matching `v*`. From any other account the push in step 2 is rejected, and so is an attempt to move or delete the tag of an existing release.

The publish workflow refuses a tag whose commit is not on `main`, so a tag pushed by mistake on a commit that `main` has not merged releases nothing.

The job that stages the release runs in the GitHub environment `npm-publish`. That environment's only deployment rule is tags matching `v*`, so GitHub refuses a job that names it from a branch, and a secret stored in it reaches only a workflow run on a `v*` tag. `NPM_TOKEN`, the token the job stages with, belongs there and nowhere else: as a repository or organization secret it could be read by a workflow run on any branch (see [Environment secrets](#environment-secrets)). The rule is only as strong as the limit on who can push a `v*` tag, because such a run uses the workflow file of the tagged commit. The release tags ruleset is that limit.

## License

MIT
