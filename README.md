# environment-manager

Keep your app's secrets in 1Password and let this tool put them where they are needed: `.env` files, GitHub Actions secrets, and a few other places. It can also rotate secrets on a schedule.

Everything is driven by YAML files in a `.environment-manager/` directory in your repository. Put `op://` references to secrets in those files, never the secrets themselves; the tool does not stop you.

## Install

```sh
npm install --save-dev @critical-labs/environment-manager
```

You need Node 22.12 or later (commander, which parses the command line, requires it) and the [1Password CLI](https://developer.1password.com/docs/cli/get-started/) (`op`). Locally, turn on the 1Password desktop app's CLI integration. In CI, set `OP_SERVICE_ACCOUNT_TOKEN`.

Run every command from the root of your repository.

If you come from 0.4.0, read [Upgrading from 0.4](#upgrading-from-04) first: later releases refuse several things that it accepted. From 0.5.0, read [Upgrading from 0.5](#upgrading-from-05): 0.6.0 needs Node 22.12.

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

GitHub does not let anyone read a secret back, so when `sync` writes a secret it also stores a fingerprint of the value in a repository variable named `<SECRET>__FINGERPRINT`. `verify` compares those fingerprints. Unless you set a [fingerprint key](#fingerprint-key), a fingerprint is a truncated SHA-256 hash: it does not reveal a long random secret, but anyone who can read the repository's variables could guess a short or predictable one. Only sync secrets that are long and random. Such a reader can also test a value obtained elsewhere against a fingerprint, and see which targets hold the same value; a fingerprint key prevents all three.

GitHub access uses `GITHUB_TOKEN` if it is set, in the environment or under [`toolEnv`](#credentials-the-tool-itself-needs), and otherwise your `gh` CLI login.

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
- **A 1Password service account token** names its environment inside its own block, with `opServiceAccount.githubEnvironment`; see [Where the token goes](#where-the-token-goes).

**Token permissions for environment targets:**
- **Classic token:** the `repo` scope.
- **Fine-grained token**, on that repository:
  - **Environments: read and write**, for the environment's secrets and variables;
  - **Actions: read**, to look the environment up.
  - Repository targets need **Secrets: read and write** and **Variables: read and write**, as before.

### Fingerprint key

Without a key, a fingerprint is `fp:` and the first 16 hex characters of the value's SHA-256. Anyone can work that out from a value. So whoever can read the repository's variables can do three things without ever trying a value against the service it belongs to:

- confirm a guess at a short or predictable secret;
- test a value obtained elsewhere, such as one found in a log or a backup, to learn whether it is the current secret;
- see that two targets hold the same value, because equal values have equal fingerprints.

The last two work on long random secrets as well. `fingerprintKey` closes all three. It is a top-level key of `rotation.yaml`, and an `op://` reference to a key that you keep in 1Password:

```yaml
fingerprintKey: "op://My Vault/environment-manager/fingerprint_key"
```

With it, a fingerprint is `fp2:` and an HMAC-SHA-256, as 64 hex characters, made with that key. Without the key nobody can work a fingerprint out from a value, so a reader of the variables has nothing to test a value against. What is hashed is the target and the value together: the owner, the repository, the GitHub environment if the target has one, the secret name, and the value. So one value at two targets gives two different fingerprints.

- **Make the key long and random**, and use it for nothing else. For example, store the output of `openssl rand -hex 32` in a field of a 1Password item, and name that field in the reference. A key that can be guessed protects nothing. The tool refuses an empty key and cannot judge any other.
- **The key must be readable wherever `sync`, `rotate` or `verify` run:** on your machine, in CI and in the [scheduled job](#scheduled-rotation-on-macos). A [1Password service account](#1password-service-account-tokens) that runs one of them needs the key's item in its vault. Each command reads the key once, and only when it has a GitHub target to check: `rotate --due` with nothing due still exits without contacting 1Password.
- **A key that cannot be read is an error.** The command names `fingerprintKey`, exits 1, and compares and writes nothing. It never falls back to a fingerprint without a key. `sync` and `rotate --apply` read the key before they write or rotate anything.
- **Migration needs no command.** An `fp:` fingerprint never equals an `fp2:` one, so the next `sync <env> --apply` writes each secret again, with its new fingerprint. Run it once for each of your [environments](#environments). Until then, `verify` and the `sync` preview report such a target as `OLD FORMAT` and not as a mismatch, because a fingerprint made without the key does not say whether the value changed. `verify` still exits 1:

  ```
  GitHub Secrets (my-org/my-app):
    DEPLOY_KEY: OLD FORMAT (its fingerprint was made without fingerprintKey; sync --apply rewrites the secret and its fingerprint)
  ```

- **Run `schedule install` again after you add the key.** A [scheduled job](#scheduled-rotation-on-macos) uses its own copy of `rotation.yaml`, taken before the key was there. Until then it writes an `fp:` fingerprint for each secret it rotates, which `verify` reports as `OLD FORMAT` and the next `sync --apply` rewrites. A release of this package from before the key ignores it and does the same, so upgrade wherever `sync` or `rotate` runs.
- **A new key rewrites everything, like a new value.** After the key changes, `verify` reports every target as `MISMATCH`, and the next `sync --apply` writes each secret and its fingerprint again. The same happens to one target when its name changes in `rotation.yaml`, even if only the case of a letter changes: the names are hashed as they are written there. When the key is removed, the next `sync --apply` goes back to `fp:` fingerprints.
- **What a fingerprint still shows.** A fingerprint that changes shows that the value changed, and GitHub shows when. One that returns to what it was shows that the earlier value is back. The key hides what a value is and which targets share it, not that it was replaced.

`rotation.yaml` is [refused](#rules-for-rotationyaml) when `fingerprintKey` is not an `op://` reference that names a vault, an item and a field. A key written into the file itself is refused like any other value that is not a reference: the file is committed and reviewed, and the key belongs in 1Password.

## Rotate secrets

Change `type` to tell the tool how to make a new value:

| type | what `rotate` does |
| --- | --- |
| `random` | Generates a new random value (`byteLength`, `format: hex` or `alphanumeric`). |
| `idp-client` | Generates a new OIDC client secret; see [OIDC client secrets](#oidc-client-secrets). |
| `op-service-account` | Creates a new 1Password service account token; see [1Password service account tokens](#1password-service-account-tokens). Needs a signed-in person. |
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
npx environment-manager rotate production                                  # preview
npx environment-manager rotate production --apply                          # rotate everything rotatable, after asking
npx environment-manager rotate production --apply --secret session-secret  # rotate only that secret
npx environment-manager rotate production --apply --yes                    # rotate without asking: for cron, CI and scripts
```

`rotate --apply` first lists what it is about to rotate, then asks:

```
About to rotate in production:
  main            database, Neon branch br-production-id: the current password of app_user stops working
  session-secret  secret (random)
Rotate 2 item(s) in production? [y/N]
```

Only `y` or `Y` goes ahead. Any other answer, `yes` and Enter alone included, rotates nothing and exits 1, and so do Ctrl-C and Ctrl-D. The list has every [database](#neon-databases) that would get a new password, with its branch, and every secret that would get a new value; what the rotation skips is not in it. With [`--clear-previous`](#rotating-after-a-leak) it ends with the previous OIDC client secret that will be cleared. The list and the question come before any credential is read, so a "no" contacts none of 1Password, Neon or GitHub.

`--yes` skips the question. It is required when the command is not run from a terminal, such as from cron, CI, a script or a pipe, where nobody can be asked: without it, `rotate --apply` prints the list, rotates nothing and exits 1. That holds with nothing selected or nothing due as well, so a scheduled command that lacks `--yes` fails on its first run and not on the first day something is due. A preview needs no `--yes`, and `sync --apply`, which only copies what 1Password holds, does not ask.

`--secret <name>` and `--service <name>` select only what they name: `--secret` rotates that secret and no [database](#neon-databases), `--service` that database and no secret, and the two together exactly those two. Without either, `rotate` selects every secret and every database; `--mode secrets` or `--mode db` keeps it to one kind. A name that `rotation.yaml` does not define is an error, and nothing is rotated. Of what is selected, a secret is rotated only if it lists the [environment](#environments), and a database only if it has a branch for it.

A rotation writes the new value to 1Password first, then pushes the secrets it rotated to GitHub and updates any OIDC databases, so they change in the same step. A rotated `op-service-account` token is also written to its Claude Code settings file when the entry names one, except in a scheduled run. [Claude Code MCP servers](#claude-code-mcp-servers) are only updated by `sync --apply`. Anything else that reads the secret, such as a `.env` file on a server, picks up the new value the next time you render it. For a database password that cannot wait: see [Neon databases](#neon-databases).

`rotationIntervalDays` says how often a secret or a database password should change. `rotate --due` rotates only the secrets and databases that are overdue. Combined with `--secret`, `--service` or `--mode`, it rotates what is both selected and overdue: `rotate production --due --secret session-secret` reports "nothing due" when that secret is not yet due, even if a database is. For secrets you rotate by hand, run `npx environment-manager record production deploy-key` afterwards to restart the clock; `sync` and `rotate` warn about any that are overdue. After those warnings they list the 1Password service accounts that a rotation replaced and that are still valid; see [Superseded accounts](#superseded-accounts).

The rotation history is kept on each machine, outside the repository: in `~/Library/Application Support/environment-manager/` on macOS and `~/.local/state/environment-manager/` elsewhere. The record of the service accounts that rotations created, `service-accounts.json`, is kept beside it.

## Scheduled rotation on macOS

Some secrets can only be rotated by a signed-in person: creating a 1Password service account needs your 1Password account. `schedule` runs the rotation on your Mac:

```sh
npx environment-manager schedule install production
npx environment-manager schedule status production
npx environment-manager schedule uninstall production
```

`install` adds a LaunchAgent that runs `rotate production --due --apply --notify --yes` when you log in and every day at 10:00 (change it with `--hour`). The job has no terminal to [ask](#rotate-secrets) in, which is why its command has `--yes`. On a day with nothing due it exits without contacting 1Password. Otherwise it rotates what is due and shows a notification with the result. Logs are in `~/Library/Logs/environment-manager/`.

The agent does not run from your repository. `install` copies two things into `~/Library/Application Support/environment-manager/`:

- this release of the package, downloaded from the public npm registry and checked against the registry's integrity hash, with no install scripts;
- your `rotation.yaml` as it is now.

The agent uses only those copies, so pulling a commit or checking out a branch never changes what it does, and it works even when the repository is in a folder macOS keeps background jobs out of, such as `~/Documents`. After you change `rotation.yaml` or upgrade the package, run `schedule install` again. `install` refuses a `rotation.yaml` that is [not valid](#rules-for-rotationyaml) before it copies it. It reads the file once, so the copy is the file as it was checked, also when the file changes while the release is downloaded.

Running `install` is how you approve a `rotation.yaml` for the agent. `install` records the SHA-256 of the copy it took in `approved.json`, beside the copy. On every run the agent reads its copy once and compares the bytes it read with that hash before it uses them. If the copy has changed since `install`, or `approved.json` is missing or cannot be read, the run rotates nothing, starts neither `op` nor `gh`, contacts nothing and exits 1. Its notification and the log tell you to run `schedule install` again, which takes a new copy from the repository and approves that.

`schedule status` compares both files with `approved.json`. When the agent's copy is not the approved one, it says:

```
  the schedule's copy of rotation.yaml is not the one install approved: it was changed after install, or approved.json cannot be read. A scheduled run refuses it and rotates nothing. Re-run install.
```

The agent has stopped rotating. When only the file in your repository differs, it says:

```
  rotation.yaml has changed since install; the schedule still uses the old copy. Re-run install to approve it.
```

The agent still rotates, with the `rotation.yaml` you approved earlier. When both differ, it prints the first line, and a second that says the repository's file does not match what `install` approved either. Read that file before you run `install`, which approves it as it is now.

An agent that was installed by a release without this check keeps running that release, and uses its copy as it is, until you run `schedule install` again. `schedule status` shows the pinned release. When that is not the release you run, the first line does not say that a scheduled run refuses the copy: it says that this release refuses such a copy and that the pinned release may use it as it is.

The check finds a copy that is no longer what you approved, for example after a hand edit or a restored backup. It does not stop a program that runs as you: that program can rewrite `approved.json`, the LaunchAgent and the installed release as easily as the copy. The copy and `approved.json` belong to the repository and not to one environment, so `schedule install` for one environment also renews them for the agents of its other environments.

A scheduled rotation of an `op-service-account` secret cannot update the settings file in your repository. Run `npx environment-manager sync production --apply` there afterwards; the notification reminds you. An entry without `settingsLocalPath` has no settings file, and needs no sync afterwards. An entry with `settingsLocalPath` and no `onePassword` is not rotated by a scheduled run: that file would be the token's only copy, so the run reports the entry as failed and creates no account. Rotate it in the repository with `rotate --apply`, or give it `onePassword`.

Such a rotation also leaves the service account it replaced valid. The notification names that account, for you to revoke on 1Password.com, and `schedule status` lists the accounts that were replaced and are still valid; see [Superseded accounts](#superseded-accounts). The agent and the commands you run in the repository share one record of them. An agent that was installed by a release without that record creates its accounts under the bare `accountName` and records none, until you run `schedule install` again.

On other systems, run `npx environment-manager rotate production --due --apply --yes` from cron or a CI schedule. `--yes` is needed there: without a terminal, `rotate --apply` [rotates nothing](#rotate-secrets) and exits 1. Such a run, like one you start in a terminal, uses the `rotation.yaml` of the directory it is started in and compares it with nothing. The comparison with `approved.json` is made only where `EM_SCHEDULED` is set, which the LaunchAgent does for its job. Do not set it anywhere else: `rotate` then looks for `approved.json` one level above the directory it runs in, and rotates nothing without it.

## Treat the configuration as code

`rotation.yaml` decides where your secrets go, and the tool acts with your 1Password, GitHub, and Claude Code access. A malicious change to it could send secrets to someone else's repository. Review changes to `.environment-manager/` like code, and read the diff before re-running `schedule install`, which is what approves the file for the [scheduled job](#scheduled-rotation-on-macos).

The tool refuses a `rotation.yaml` whose values cannot be what they claim to be; see [Rules for rotation.yaml](#rules-for-rotationyaml). It cannot tell your repository from someone else's: that is still for the review.

## Rules for rotation.yaml

`sync`, `verify`, `rotate`, `clear-previous`, `record`, `schedule install` and `schedule status` check `rotation.yaml` before they do anything else. A file that breaks a rule is refused: the command lists every problem, naming the entry and the key, and exits 1 before it calls 1Password, GitHub or Neon, and before it writes a file.

```
Rotation failed: config validation failed:
  x secret "session-secret": environments must be a list of environment names
  x secret "deploy-key": github[0].repo "../other-app" may only contain letters, digits, ".", "_" and "-", and cannot be "." or ".."
```

An entry is named as it is in the file, `secret "deploy-key"` or `database "main"`, or by its position (`secrets[2]`, counting from 0) when it has no name. `github[0]` is the first target of its `github` list.

The file is a mapping, and its `databases` and `secrets` are lists. Each entry needs these keys:

| entry | key | rule |
| --- | --- | --- |
| secret | `name` | Required. No control characters, such as a tab, a line break or an escape sequence: the commands print the name as it is. Spaces and punctuation are fine. |
| secret | `type` | Required: one of the [types](#rotate-secrets). |
| secret | `environments` | Required: a list of [environment](#environments) names. An empty list is allowed; the secret then belongs to no environment. |
| secret | `byteLength` | Optional: a whole number, 16 or more. It is how many random bytes `rotate` generates for a `random` or an `idp-client` secret, or how many characters with `format: alphanumeric`; without it, 32. |
| secret | `oidcClientId` and `idpDatabase` | Required on an `idp-client` secret: the id of its client, with no control characters, and the name of one of the `databases`; see [OIDC client secrets](#oidc-client-secrets). |
| secret | `onePassword` | Optional. When it is there, it needs `itemId` and `field`. |
| secret | `github` | Optional: a list of targets, each with `owner`, `repo` and `secretName`. |
| secret | `claudeCode` | Optional: a list of mappings; see [Claude Code MCP servers](#claude-code-mcp-servers). |
| secret | `opServiceAccount` | Optional. When it is there, it needs `accountName`, `vault`, `permissions` and `expiresIn`; see [1Password service account tokens](#1password-service-account-tokens). |
| secret | `secretStorage` | Optional, and only on an `idp-client` secret: `plaintext` or `sha256`; see [Hashed client secrets](#hashed-client-secrets). |
| database | `name` | Required. No control characters, as for the `name` of a secret. |
| database | `neon` | Required, with `projectId`, `roleName` and at least one branch: `productionBranchId`, `previewBranchId` or an entry under `branches`. |
| database | `onePassword` | Required, with `itemId` and `field`. |

Some values become part of an API address, an argument of the `op` command or the path of a file. Each must look like what it is, so a typo fails here with a clear message, and a value that would send a request or a token somewhere else cannot hide in a review:

| value | rule |
| --- | --- |
| `owner` and `repo` of a `github` target | Letters, digits, `.`, `_` and `-`. Never `.` or `..`. |
| `secretName` of a `github` target | Letters, digits and `_`, not starting with a digit: [GitHub's rule for secret names](https://docs.github.com/en/actions/reference/security/secrets). |
| `githubEnvironment` of a `github` target | Not empty. Never `.` or `..`, and no control characters. Spaces and other punctuation are fine. |
| `neon.projectId` | Letters, digits and `-`. |
| `neon.productionBranchId`, `neon.previewBranchId` and every id under `neon.branches` | Letters, digits and `-`. |
| `neon.roleName` | Never `.` or `..`, and no control characters. |
| `onePassword.itemId` and `onePassword.field` | Not empty, and not starting with `-`, which `op` would read as an option. |
| `opServiceAccount.accountName` | Not empty, and not starting with `-`. |
| `opServiceAccount.vault`, `opServiceAccount.permissions` and `opServiceAccount.expiresIn` | Not empty. Each is text: write `expiresIn: 90d`, not `expiresIn: 90`. |
| `opServiceAccount.githubRepo` | One owner and one repository, as `owner/repo`. Each follows the rule for `owner` and `repo`. |
| `opServiceAccount.githubSecretName` | The rule for `secretName`. |
| `opServiceAccount.githubEnvironment` | The rule for `githubEnvironment` of a `github` target. |
| `opServiceAccount.settingsLocalPath` | A relative path to a file inside the repository. An absolute path is refused, and so is one that leaves the repository through `..`. |
| `mcpServer`, and `envVar` or `header`, of a `claudeCode` mapping | Not empty, and not `__proto__`, which cannot be set as a key of `~/.claude.json`. Each mapping needs `mcpServer` and at least one of the other two. |

In an `opServiceAccount` block, `settingsLocalPath`, `githubRepo`, `githubSecretName` and `githubEnvironment` can be left out, and their rules apply when they are there. A key that is there needs a value. The keys that depend on each other are listed under [Where the token goes](#where-the-token-goes).

When a request is built, each of these names is also encoded as one segment of the address, so a name can never move a request to another path.

Other sections give the rules for their own keys: `toolEnv` under [Credentials the tool itself needs](#credentials-the-tool-itself-needs), `fingerprintKey` under [Fingerprint key](#fingerprint-key), `environment` on a GitHub target under [Environment secrets](#environment-secrets), a database's branches under [Neon databases](#neon-databases), and an `idp-client` secret's database under [OIDC client secrets](#oidc-client-secrets).

## Environments

For `render`, the name (`production` above) picks the manifest file, `production.manifest.yaml`. For every other command it is an environment, and picks what in `rotation.yaml` the command acts on:

- a **secret** belongs to the environments in its `environments` list;
- a **database** belongs to the environments it has a Neon branch for; see [Neon databases](#neon-databases).

`production` and `preview` always exist. Another name exists once a secret lists it or a database has a branch for it. `sync`, `verify`, `rotate`, `clear-previous`, `record` and `schedule install` refuse any other name: they list the names there are and exit 1 before they read a credential, so a mistyped `rotate prod --apply` changes nothing.

```
Rotation failed: "prod" is not an environment in rotation.yaml (environments: production, preview, staging). To add one, list it in a secret's `environments` or give a database a branch for it under `neon.branches`.
```

Names are compared exactly: `Production` is not `production`.

One name never stands for another. Where only a secret lists `staging`, `rotate staging --apply` rotates that secret and no database: a database with no `staging` branch is shown as `skipped`, in the preview too, and `rotate staging --due` never finds it due.

For `rotation.yaml` entries, the `preview` environment reads and writes the 1Password field with `_preview` appended, so one item can hold both values. Every other environment uses the field as it is written.

## Credentials the tool itself needs

`toolEnv` in `rotation.yaml` loads credentials for the tool from 1Password before `sync`, `rotate`, `clear-previous` or `verify` runs. Every value must be an `op://` reference:

```yaml
toolEnv:
  NEON_API_KEY: "op://My Vault/Neon/credential"
  GITHUB_TOKEN: "op://My Vault/GitHub token/credential"
```

It accepts these two names and no other:

| name | what the tool uses it for |
| --- | --- |
| `NEON_API_KEY` | The Neon API. `rotate` and `sync` need it when `rotation.yaml` has a database or an `idp-client` secret, and `clear-previous` always; see [Neon databases](#neon-databases). |
| `GITHUB_TOKEN` | The GitHub API, for Actions secrets and their fingerprint variables. Optional: with no `GITHUB_TOKEN` here or in the environment, your `gh` CLI login is used. |

- **Any other name is refused.** `rotation.yaml` then fails its [check](#rules-for-rotationyaml), and the message lists the accepted names:

  ```
  Error: config validation failed:
    x toolEnv "PGSSLMODE": toolEnv accepts only NEON_API_KEY and GITHUB_TOKEN
  ```

  `toolEnv` is not a way to set other environment variables, for the tool or for the programs it starts. Set those in the environment the command runs in. For `OP_VAULT`, use the `vault` key.
- **The environment wins.** When `NEON_API_KEY` or `GITHUB_TOKEN` is already set in the environment, that value is used and its `toolEnv` reference is not read from 1Password. A variable that is set but empty counts as not set.
- **The values stay inside the tool.** They go to the Neon and GitHub requests only. They are not added to the tool's environment, so `op`, `gh` and any other program a command starts do not receive them.
- **The scheduled job does not have your shell's environment.** The [LaunchAgent](#scheduled-rotation-on-macos) is not started from your shell, so a variable you export there does not reach it. It takes `NEON_API_KEY` from `toolEnv`, and its GitHub access from `toolEnv` or your `gh` login.

The `vault` setting is used when a command looks up an item by ID. The `OP_VAULT` environment variable overrides it.

The key of the GitHub fingerprints is not a `toolEnv` entry. It has a key of its own, [`fingerprintKey`](#fingerprint-key), which is always read from 1Password and never from the environment.

## Neon databases

`rotate` can reset a [Neon](https://neon.tech) role's password and store the new connection string in 1Password. It needs `NEON_API_KEY`, from the environment or from [`toolEnv`](#credentials-the-tool-itself-needs).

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

`neon` says which branch each environment uses:

- `productionBranchId` is the branch of `production`, and `previewBranchId` the branch of `preview`. Either can be left out.
- `branches` maps an environment name to a branch id, for environments with other names:

  ```yaml
      neon:
        projectId: "your-project-id"
        branches:
          live: "br-production-id"
          staging: "br-production-id"
          preview: "br-preview-id"
        roleName: app_user
  ```

  `branches.production` and `branches.preview` mean the same as the two keys above. Both forms can be used together; an environment given two different branch ids is refused.

A database is rotated only in an [environment](#environments) it has a branch for. No name falls back to the production branch: in an environment without one, `rotate` leaves the database alone and shows it as `skipped`. The preview prints the branch that `--apply` would reset:

```
~ main/production                   dry-run  branch br-production-id
~ session-secret/production         dry-run
```

The new connection string goes to the `onePassword` field, and for `preview` to that field with `_preview` appended. Only `preview` has a field of its own, so every other environment of a database must use the same branch, as `live` and `staging` do above. `rotation.yaml` is refused when two environments with different branches would write to the same field. That includes `production` and `preview` when the field is written with `_preview` already, because such a field is used as it is.

**A running service cannot reconnect until it has the new connection string.** Rotating a database resets the password of `roleName` on that branch. Neon accepts the old password only until the reset finishes, and drops the connections that are open. The new connection string is in 1Password as soon as the rotation is done, but nothing that already runs has it: render the `.env` of each service that uses the database again and restart it right after the rotation, and expect failed connections until then. This is why `rotate --apply` names each database and its branch and [asks](#rotate-secrets) before it resets anything.

`rotate production --service main` rotates only that database, and no secret. Without `--service` or `--secret`, `--mode db` rotates every database and no secret, `--mode secrets` every secret and no database, and `--mode all`, the default, both. Any other `--mode` value is an error, and so is a name flag of the kind `--mode` leaves out, such as `--mode db --secret session-secret`.

## OIDC client secrets

If you run your own OIDC provider, the `idp-client` type keeps a client's secret in its database in step with 1Password. The database must have an `oidc_clients` table with `client_id`, `client_secret`, `previous_client_secret`, and `updated_at` columns, and must be one of your `databases`. That database needs a branch for every environment the secret lists: `rotation.yaml` is refused otherwise, because a rotation would put the new secret in 1Password and could not write it to the database.

Both secret columns hold the secret itself, in plaintext, unless the entry has `secretStorage: sha256`: see [Hashed client secrets](#hashed-client-secrets) for what each column holds in each mode.

```yaml
  - name: web-client-secret
    type: idp-client
    oidcClientId: web-app
    idpDatabase: main
    onePassword: { itemId: "OIDC", field: "web_client_secret" }
    environments: [production]
```

When the secret changes, the old value moves to `previous_client_secret`, so a provider that checks both columns keeps accepting it while clients update. `rotate --apply` and `sync --apply` say so under each client they update, and name the command that clears it:

```
OIDC Client Secrets:
  + web-app (web-client-secret): updated
    The old value was kept as previous_client_secret: a provider that checks both columns still accepts it. To clear it: environment-manager clear-previous production web-client-secret --apply
```

Nothing clears that column unless you ask for it: the old secret stays valid until the next rotation replaces it, or until you clear it.

```sh
npx environment-manager clear-previous production web-client-secret          # preview
npx environment-manager clear-previous production web-client-secret --apply  # clear
```

`clear-previous <env> <secret>` sets `previous_client_secret` of that one client to `NULL` and leaves `client_secret` as it is. It finds the database branch and the 1Password field the way `sync` does, and needs `NEON_API_KEY` like `sync`. It changes nothing in 1Password, and does not restart the secret's `rotationIntervalDays` clock.

- **It clears only when the database holds the value 1Password has.** When the two differ, the new value is not in place yet: the command clears nothing, exits 1 and tells you to run `sync <env> --apply` first. With [`secretStorage: sha256`](#hashed-client-secrets) the database holds a digest, and the command compares it with the digest of the value 1Password has.
- **It exits 1, having cleared nothing,** for a name `rotation.yaml` does not define, for a secret that is not `idp-client` or does not list the environment, and for a client that is missing from the database. All but the last are refused before any credential is read.
- **It does not ask.** The preview is the check: it reads the database and 1Password, says what `--apply` would clear, and writes nothing. `--apply` clears at once, in a terminal or not.
- **The column must allow `NULL`.** If `previous_client_secret` is declared `NOT NULL`, the database refuses the statement, and the command reports that and exits 1.
- **Clients that still use the old value stop authenticating** once it is cleared; see [Rotating after a leak](#rotating-after-a-leak), which also has the one-step form, `rotate --clear-previous`.

### Hashed client secrets

Without `secretStorage`, anyone who can read the `oidc_clients` table, or a backup of it, has the current and the previous secret of every client in it. If your provider can check a secret against a digest, `secretStorage: sha256` keeps only digests in the database:

```yaml
  - name: web-client-secret
    type: idp-client
    oidcClientId: web-app
    idpDatabase: main
    secretStorage: sha256   # default: plaintext
    onePassword: { itemId: "OIDC", field: "web_client_secret" }
    environments: [production]
```

What the two columns hold:

| `secretStorage` | `client_secret` | `previous_client_secret` |
| --- | --- | --- |
| `plaintext`, or no key | The secret itself. | The secret it replaced, itself, or `NULL`. |
| `sha256` | `sha256:` and the lowercase hex SHA-256 of the secret's UTF-8 bytes: 71 characters. | The same form, for the secret it replaced, or `NULL`. |

1Password holds the secret itself in both modes: it is what clients are given, and what a `github` target of the entry receives. The `sha256:` prefix is what tells a digest from a secret, because a generated secret is 64 hex characters, like a digest. Both columns need room for the 71 characters.

- **The provider must accept `sha256:` values before you set the key.** It has to hash the secret a client presents and compare the result with both columns. A provider that compares the columns with the presented secret as text rejects every client whose row is hashed, and accepts the digest in place of the secret, so the digest protects nothing. The tool cannot check what your provider does. Have the provider accept both forms, a value without the prefix as plaintext and one with it as a digest: rows are converted one `sync` at a time, and a [scheduled job](#scheduled-rotation-on-macos) may still write plaintext, as described below.
- **The first `sync <env> --apply` converts the row.** Every value without the prefix, in either column, is replaced by its digest in place: the plaintext of `client_secret` does not move to `previous_client_secret`, and the secret itself does not change, so no client needs a new one. A preview reports what is pending and writes nothing:

  ```
  OIDC Client Secrets:
    ! web-app (web-client-secret): in sync, NOT HASHED: client_secret and previous_client_secret hold plaintext, which --apply replaces in place with its sha256 digest
  ```

  After `--apply`, which reports the client as `hashed in place`, every value in the two columns that is not `NULL` has the prefix, and the next `sync` reports the client as in sync. The row is written only if it still holds what was read. If something else changed it in between, the client is reported as an error and nothing is written: run the command again.
- **A rotation stores the digest of the new secret** and moves the old digest to `previous_client_secret`, as a plaintext rotation moves the old secret. `sync --apply` does the same when 1Password has a value the database does not. If `client_secret` still held plaintext then, the digest of that plaintext is what is kept.
- **`clear-previous` and `rotate --clear-previous` work as before.** They accept a `client_secret` that is the digest of the value 1Password has, and refuse any other as drift. A `client_secret` that is that value and not hashed yet is accepted too; the next `sync --apply` hashes it.
- **The digest is not salted, which is sound only for a long random secret.** The secrets `rotate` generates are 32 random bytes unless `byteLength` says otherwise, and no salt or slow hash would add to that; an unsalted digest is also what lets the tool compare the database with 1Password. A `byteLength` under 16 is [refused](#rules-for-rotationyaml) on any secret, hashed or not. `sync` writes whatever 1Password holds, though: a secret you put there by hand must be as long and as random, or it can be found from its digest by trying candidates.
- **A value that starts with `sha256:` is taken for a digest** and is never hashed again, whatever follows the prefix. So the value in 1Password must not start that way: 1Password holds the secret, never its digest. For such a value the client is reported as an error, and its row is neither read nor written.
- **Run `schedule install` again as soon as you set the key.** A [scheduled job](#scheduled-rotation-on-macos) uses its own copy of `rotation.yaml`, taken before the key was set, and treats the client as plaintext until then. A scheduled rotation of the secret stores the new one in plaintext, over the digest; the next `sync --apply` from the repository hashes the row again. When the job rotates anything else in that environment, it leaves the row of the hashed client as it is and says so in its log:

  ```
  OIDC Client Secrets:
    ~ web-app (web-client-secret): left unchanged: the database holds a sha256 digest and this rotation.yaml has no secretStorage for the secret. Add `secretStorage: sha256` to its entry; if this is the copy a schedule uses, run `environment-manager schedule install production` again.
  ```

  The same goes for any `rotate --apply` with a `rotation.yaml` that has no `secretStorage` key for the client: after a rotation, a digest is written over only for a secret that run rotated. The run does not fail for the client it left alone. A release of this package from before the key ignores it, and writes the secret itself over the digest on every `sync --apply` and after every rotation, so upgrade wherever `sync` or `rotate` runs.
- **Switching back to `plaintext` loses the previous secret.** The next `sync --apply` writes the secret itself over its digest, and that digest takes the place of the previous secret's in `previous_client_secret`. With `secretStorage: plaintext` written out, the next `rotate --apply` of anything in that environment does so too; with the key removed, only `sync --apply` and a rotation of the secret itself do, as described above. The tool cannot turn a digest back into a secret, so the previous secret is gone from then on, and clients that still use it stop authenticating. A provider that compares as text accepts the digest left in `previous_client_secret` as if it were a secret: clear it with `clear-previous`.

`rotation.yaml` is [refused](#rules-for-rotationyaml) for a `secretStorage` other than `plaintext` or `sha256`, and for the key on a secret that is not `idp-client`.

## 1Password service account tokens

A [1Password service account](https://developer.1password.com/docs/service-accounts/) lets `op` read a vault without a signed-in person: in CI, and in Claude Code sessions. An `op-service-account` entry creates the account's token when it is rotated, and puts it where the entry says: in a GitHub Actions secret, in a Claude Code settings file, or in both.

```yaml
secrets:
  - name: op-token
    type: op-service-account
    rotationIntervalDays: 60
    opServiceAccount:
      accountName: my-app-automation
      vault: My Vault
      permissions: read_items
      expiresIn: 90d
      settingsLocalPath: .claude/settings.local.json
      githubRepo: my-org/my-app
      githubSecretName: OP_SERVICE_ACCOUNT_TOKEN
    onePassword: { itemId: "Service account", field: "credential" }
    environments: [production]
```

`onePassword` names the item and field where the token itself is kept. The first four `opServiceAccount` keys describe the account and are required. The others say where the token goes, and each can be left out:

| key | | meaning |
| --- | --- | --- |
| `accountName` | required | The name of the service account, without its date. Every rotation creates a new account, named with this name, a `-` and the UTC date and time of the rotation, such as `my-app-automation-20261204T143544Z`; see [Superseded accounts](#superseded-accounts). It cannot start with `-`. |
| `vault` | required | The vault the account can use. It gets no other vault. |
| `permissions` | required | What the account may do in that vault: `read_items`, or a comma-separated list such as `read_items,write_items`. See [What to grant](#what-to-grant). |
| `expiresIn` | required | How long the new token is valid, as `op` writes a duration: `90d`, `12w`, `2160h`. Make it longer than `rotationIntervalDays`, or the token expires before it is replaced. |
| `settingsLocalPath` | optional | The Claude Code settings file that receives the token, as `env.OP_SERVICE_ACCOUNT_TOKEN`. A path from the repository root, usually `.claude/settings.local.json`: it must be relative and stay inside the repository. The file is created if it is missing, and its other settings are kept. Without this key, no settings file is written. |
| `githubRepo` | optional, with `githubSecretName` | The repository, as `owner/repo`, that receives the token as an Actions secret. The owner and the repository may contain letters, digits, `.`, `_` and `-`. |
| `githubSecretName` | optional, with `githubRepo` | The name of that secret, usually `OP_SERVICE_ACCOUNT_TOKEN`: letters, digits and `_`, not starting with a digit. |
| `githubEnvironment` | optional, needs the two keys above | A GitHub environment of `githubRepo`. The secret and its fingerprint then go to that environment only, and nothing is written at repository level. Without this key, the secret is a repository secret. |

`rotation.yaml` is refused when one of these values breaks its rule, for example a `settingsLocalPath` of `../settings.json` or `/tmp/settings.json`, which would put the token outside the repository; see [Rules for rotation.yaml](#rules-for-rotationyaml).

What each command does with the entry:

- **`rotate <env> --apply`** runs `op service-account create <accountName>-<UTC date and time> --expires-in <expiresIn> --vault <vault>:<permissions>` and stores the new token in the `onePassword` field. It records the account's name, creation time and expiry, and names the account it replaced; see [Superseded accounts](#superseded-accounts). It then writes the token to the settings file and pushes it to the GitHub secret, for each of the two the entry names. Creating a service account needs a signed-in person, so the entry is refused while `OP_SERVICE_ACCOUNT_TOKEN` is set. A [scheduled](#scheduled-rotation-on-macos) run leaves the settings file alone.
- **`sync <env> --apply`** reads the token from 1Password and writes it to the GitHub secret and to the settings file, for each of the two the entry names.
- **`verify <env>`** checks the GitHub secret's fingerprint, as for any other GitHub target.

`rotate` reports an `op-service-account` entry that has no `opServiceAccount` block as failed, and creates nothing for it. `sync` and `verify` treat such an entry like an `external` secret.

Claude Code sets the `env` entries of its settings for the session and for every command the session runs. So with the token in the settings file, `op` in a Claude Code session in that repository acts as the service account.

The account that a rotation replaces stays valid until it expires, or until you revoke it on 1Password.com; see [Superseded accounts](#superseded-accounts).

### Where the token goes

Every rotation stores the token in the entry's `onePassword` field. From there it goes to the places the entry names:

| the entry has | the token goes to |
| --- | --- |
| `settingsLocalPath` | That settings file. |
| `githubRepo` and `githubSecretName` | A repository secret of that name, with its fingerprint in a repository variable. |
| those two and `githubEnvironment` | A secret of that GitHub environment, with its fingerprint in a variable of the same environment. Nothing at repository level. |
| a `github:` list | Each target of the list, as for any other secret, in addition to the above. |
| none of these | 1Password only. |

Give the entry `onePassword`. `sync` and `verify` read the token from there, so without it the token reaches no GitHub secret, and the settings file that `rotate --apply` writes is its only copy. An entry with neither `onePassword` nor `settingsLocalPath` would keep the token nowhere: `rotate --apply` reports it as failed and creates no account. It does the same for an entry with `settingsLocalPath` only, in a [scheduled run](#scheduled-rotation-on-macos), which does not write that file, and when the file is there and is not valid JSON.

A repository secret can be read by a workflow run on any branch, and this token can read a whole vault. `githubEnvironment` keeps it to the workflow jobs that name the environment, which GitHub can limit to chosen branches and reviewers; see [Environment secrets](#environment-secrets) for how such a target is written, verified and reported, and for the token permissions it needs:

```yaml
secrets:
  - name: op-token-ci
    type: op-service-account
    rotationIntervalDays: 60
    opServiceAccount:
      accountName: my-app-ci
      vault: My Vault
      permissions: read_items
      expiresIn: 90d
      githubRepo: my-org/my-app
      githubSecretName: OP_SERVICE_ACCOUNT_TOKEN
      githubEnvironment: production-deploy
    onePassword: { itemId: "Service account (CI)", field: "credential" }
    environments: [production]
```

- **The environment must already exist**, as for any environment target. A missing one is reported on that target, and `sync` and `verify` exit 1.
- **Only jobs that name the environment receive the token.** A workflow job gets an environment's secrets when it declares `environment: production-deploy`. In every other job, `secrets.OP_SERVICE_ACCOUNT_TOKEN` no longer comes from this entry.
- **The old repository secret stays until you delete it.** Adding `githubEnvironment` to an entry that was synced before moves nothing: the tool stops writing the repository secret `OP_SERVICE_ACCOUNT_TOKEN` and its repository variable `OP_SERVICE_ACCOUNT_TOKEN__FINGERPRINT`, and leaves both where they are. Until they are deleted, a job that does not name the environment still reads the repository secret: the token of the last sync before the change, which stays valid until its service account expires. After the first `sync --apply` or rotation with the new key, delete both by hand:

  ```sh
  gh secret delete OP_SERVICE_ACCOUNT_TOKEN --repo my-org/my-app
  gh variable delete OP_SERVICE_ACCOUNT_TOKEN__FINGERPRINT --repo my-org/my-app
  ```

  The same holds when `githubRepo` and `githubSecretName` are removed from an entry, and for a settings file whose `settingsLocalPath` is removed: the tool stops writing them and deletes nothing.

`rotation.yaml` is [refused](#rules-for-rotationyaml), before anything is created or written, when the block

- lacks `accountName`, `vault`, `permissions` or `expiresIn`;
- has `githubRepo` without `githubSecretName`, or the other way round;
- has `githubEnvironment` without those two;
- has a `githubRepo` that is not `owner/repo`;
- has a `settingsLocalPath` or a `githubEnvironment` with no value;
- has `environment`, which is not a key: it would be ignored, and the token written as a repository secret. A GitHub environment is named with `githubEnvironment`.

```
Error: config validation failed:
  x secret "op-token": opServiceAccount has `environment`; a GitHub environment is named with `githubEnvironment` (the secret's own `environments` list is something else)
```

### What to grant

A token reaches whatever its `vault` and `permissions` allow, from every place it is stored. Keep both small:

- **`permissions: read_items`.** `render`, `verify` and `sync` only read from 1Password; only `rotate` writes to it. A token for CI or for Claude Code sessions needs no more than `read_items`.
- **A vault that holds only what the token's users need.** The account can read every item in its vault. Keep the items that CI and local sessions read in a vault of their own, and name that vault here.
- **A separate account for an automated `rotate`.** A `rotate` that runs under a service account token, from cron or CI, needs `read_items,write_items` to store the new values. Give that job a service account of its own, and do not give its token to anything that only reads. Such a run can rotate the other types, but not an `op-service-account` entry, which needs a signed-in person.

`vault`, `permissions` and `expiresIn` are only used when `rotate` creates an account. Changing them in `rotation.yaml` does nothing to a token that already exists: the new scope starts with the next rotation, and the old account keeps its own until it expires or you revoke it.

### One token for CI and local sessions

An entry with both `settingsLocalPath` and a GitHub secret gives CI and your local Claude Code sessions the same token. A leak from either place exposes what both can reach. Separate accounts are better: each gets only the vault and permissions it needs, and one can be replaced without the other.

Use one entry for each. The entry for CI names the GitHub secret, in an environment, and no settings file, as `op-token-ci` does under [Where the token goes](#where-the-token-goes). The entry for local sessions names the settings file and no GitHub secret:

```yaml
secrets:
  - name: op-token-local
    type: op-service-account
    rotationIntervalDays: 60
    opServiceAccount:
      accountName: my-app-local
      vault: My Vault
      permissions: read_items
      expiresIn: 90d
      settingsLocalPath: .claude/settings.local.json
    onePassword: { itemId: "Service account (local)", field: "credential" }
    environments: [production]
```

Give the two entries different `onePassword` items, or different fields of one item: each rotation overwrites its own field.

### Superseded accounts

Every rotation of an `op-service-account` secret creates a new service account. The account it replaces is superseded, not ended: its token works until the account expires. The 1Password CLI cannot delete a service account, so the tool cannot end it either. It tells you which account that is, and goes on listing it until it has expired or you say that you revoked it.

- **Each account has a name of its own.** `rotate` creates the account as `accountName`, a `-` and the UTC date and time of the rotation: `my-app-automation-20261204T143544Z`. On 1Password.com the old and the new account can so be told apart. `rotation.yaml` needs no change: `accountName` stays the name without the date. A second rotation in the same second gets `-2` after its name. The name is 17 characters longer than `accountName`. If 1Password refuses it, the rotation fails with what `op` said, before any token exists: give the entry a shorter `accountName`.
- **Each creation is recorded.** Once the new token is stored, the rotation adds the account to `service-accounts.json`, beside the [rotation history](#rotate-secrets): the environment, the secret, the account's name, when it was created, `expiresIn` as `rotation.yaml` has it, and the expiry worked out from the two. The file has mode `0600` and never holds a token. A [scheduled](#scheduled-rotation-on-macos) run and the commands you run in the repository share it. If it cannot be written, the rotation warns and is still done, but the list further down will not show the account it replaced.

  ```json
  {
    "accounts": [
      {
        "env": "production",
        "secret": "op-token",
        "accountName": "my-app-automation-20261204T143544Z",
        "createdAt": "2026-12-04T14:35:44.512Z",
        "expiresIn": "90d",
        "expiresAt": "2027-03-04T14:35:44.512Z"
      }
    ]
  }
  ```

- **The rotation names the account it replaced**, under its summary:

  ```
  1Password service account of op-token: created my-app-automation-20261204T143544Z (expires 2027-03-04).
    ! It replaces my-app-automation-20261005T101500Z, which still works: expires 2027-01-03.
      Revoke it on 1Password.com, then run `environment-manager mark-revoked production op-token my-app-automation-20261005T101500Z`.
  ```

  With `--notify`, the notification says which account to revoke. Both say it also when another secret of the same run fails. When the secret has no earlier account on record, as in the first rotation with this record, the tool cannot name the old account exactly. It then gives `accountName`: look on 1Password.com for an account whose name is that, or begins with it.
- **Superseded accounts stay listed.** `sync` and `rotate`, after their overdue warnings, and `schedule status` list the accounts of the environment that a later rotation replaced and that are still valid:

  ```
  Superseded 1Password service accounts, still valid:
    ! my-app-automation-20261005T101500Z (op-token): expires 2027-01-03
    Revoke each on 1Password.com, then run `environment-manager mark-revoked production <secret> <account-name>` to take it off this list.
  ```

  An account stays on the list until its expiry has passed or `mark-revoked` is run for it. The newest account of a secret is the one in use, and is never listed.
- **`mark-revoked <env> <secret> <account-name>`** takes one account off the list, once you have revoked it on 1Password.com. It only edits `service-accounts.json`, where it notes the time. It revokes nothing, does not ask 1Password whether the account is gone, and never runs `op`. It does not read `rotation.yaml`, so it also works for a secret that is no longer defined there. For a name that is not on record it changes nothing, lists the names that are, and exits 1.
- **An `expiresIn` the tool cannot read is shown as written.** The tool works out the expiry from whole numbers of seconds, minutes, hours, days and weeks: `90d`, `12w`, `2160h`, `1h30m`. Any other value still goes to `op` as it is, but the tool does not guess what it means: the record keeps no expiry, the output shows `created 2026-12-04, expiresIn: 3 months` in place of a date, and the account stays listed until `mark-revoked` is run for it.

The record is a reminder, not a check. It is kept on the machine that rotated, and the tool never asks 1Password which accounts exist. It does not know the accounts that were created before it existed, on another machine, or by a [scheduled job](#scheduled-rotation-on-macos) that still runs an earlier release. Look through the service accounts on 1Password.com once after upgrading, and run `schedule install` again.

## Claude Code MCP servers

An MCP server that Claude Code runs often needs a secret: an API key in the server's environment, or a token in a request header. `claudeCode` on a `rotation.yaml` entry keeps such a value in step with 1Password. The entry can be of any type, and needs `onePassword`:

```yaml
secrets:
  - name: docs-api-key
    type: external
    onePassword: { itemId: "Docs API", field: "credential" }
    claudeCode:
      - { mcpServer: docs, envVar: DOCS_API_KEY }
      - { mcpServer: docs-remote, header: Authorization, headerPrefix: "Bearer " }
    environments: [production]
```

`claudeCode` is a list of mappings. Each one names a server and either `envVar` or `header`; `rotation.yaml` is [refused](#rules-for-rotationyaml) when a mapping has no `mcpServer`, or neither `envVar` nor `header`:

| key | meaning |
| --- | --- |
| `mcpServer` | The name of an MCP server that `~/.claude.json` already defines. Required, and not empty. |
| `envVar` | Sets `env.<envVar>` of that server to the value. Not empty. |
| `header` | Sets `headers.<header>` of that server to the value. Not empty. Ignored when the mapping also has `envVar`. |
| `headerPrefix` | Text to put in front of the value in the header, such as `"Bearer "`. Only used with `header`. |

- **Only `sync <env> --apply` writes these.** A preview does not look at them, and `rotate` does not push to them: run `sync --apply` after a rotation.
- **Which server:** one under the top-level `mcpServers` of `~/.claude.json` if there is one of that name, otherwise the first project in the file that defines one. Only that one is updated. A project's own `.mcp.json` is never read or written.
- **The server must already exist.** The tool never adds one. A name it cannot find is reported on its own line; the other mappings are still written, and the exit code does not change.
- **The value** is read from the entry's `field` exactly as written, in every environment: `_preview` is not appended for these mappings.
- **The file** is rewritten only when a value changed, and is then set to mode `0600`; see [Security notes](#security-notes). The rest of the file is kept.

## Rotating after a leak

A routine rotation lets what it replaces go on working for a while, so that nothing breaks before it has the new value. After a leak that is the part to undo: whoever holds the old value can go on using it until it is cut off.

**An OIDC client secret.** A rotation of an [`idp-client`](#oidc-client-secrets) secret keeps the old value in `previous_client_secret`. With a provider that checks both columns, someone who holds the leaked value can keep authenticating as that client until the column is cleared. Rotate and clear in one step:

```sh
npx environment-manager rotate production --apply --secret web-client-secret --clear-previous
```

The list that `rotate --apply` shows before it [asks](#rotate-secrets) ends with the pending clear:

```
About to rotate in production:
  web-client-secret  secret (idp-client)
Then clear the previous client secret of web-app (web-client-secret): clients that still use the old value stop authenticating.
Rotate 1 item(s) in production? [y/N]
```

- **Clients that still use the old value stop authenticating once it is cleared.** After a routine rotation they would have gone on working until the next one. Now each fails until it has the new secret: render its `.env` again and restart it right after the command. The GitHub secrets the entry lists are pushed by the same command.
- **The order** is the new value to 1Password, the new value to the database, then the clear. The previous value is cleared only after the database is read back with the new one in it.
- **When something fails, nothing is cleared.** If the rotation fails, the command stops before it touches the database. If the database could not be given the new value, or refuses the clear, the command says that the previous client secret was not cleared, prints the commands that finish the job, and exits 1.
- **`--clear-previous` needs `--secret`**, naming one `idp-client` secret of that environment, and clears that client only. It is refused, before anything is rotated, without `--secret`, for a secret of another type, for one with `skipRotation`, and with `--skip-sync`, which leaves out the write to the database that the clear waits for. With `--due`, a secret that is not due is neither rotated nor cleared, and the command says so.
- **A preview** (without `--apply`) names what `--apply` would clear, and reads and writes nothing in the database.

If the secret has been rotated already, do not rotate it again. `npx environment-manager clear-previous production web-client-secret --apply` drops the old value and keeps the current one, so there is no second new value to hand out; see [OIDC client secrets](#oidc-client-secrets).

**A 1Password service account token.** A rotation of an [`op-service-account`](#1password-service-account-tokens) secret creates a new account with a new token and does not end the old account. Whoever holds the leaked token can use it until that account expires, which with `expiresIn: 90d` can be months away. Rotate, revoke the old account, then record that you did:

```sh
npx environment-manager rotate production --apply --secret op-token
```

1. The output names the account the rotation replaced, such as `my-app-automation-20261005T101500Z`, and when it expires. With no earlier account on record it gives `accountName`, which the old account's name is or begins with.
2. Revoke that account on 1Password.com. Only this cuts the leaked token off: the 1Password CLI cannot delete a service account, and so neither can the tool.
3. Run `npx environment-manager mark-revoked production op-token my-app-automation-20261005T101500Z`. It takes the account off the list that `sync`, `rotate` and `schedule status` show. It only edits the tool's record and checks nothing with 1Password, so run it after step 2, not in place of it.

If the leaked token may be older than the last rotation, every account on that list is one to revoke; see [Superseded accounts](#superseded-accounts). The rotation has already stored the new token in 1Password and put it in the GitHub secret and the settings file, for each of the two the entry names.

## Security notes

- **Fingerprints.** `verify` relies on fingerprints stored as GitHub variables, which anyone with read access to the repository's variables can read. Without a [fingerprint key](#fingerprint-key) they are truncated SHA-256 hashes. They do not reveal long random secrets, but they let such a reader confirm a guess at a short or predictable one, and, for any secret, test a value obtained elsewhere without trying it against its service. Equal values also have equal fingerprints, so the reader sees which targets hold the same value, where `rotation.yaml` does not already say so. With `fingerprintKey` a fingerprint is an HMAC under a key kept in 1Password, made for its one target: without the key it can be neither tested nor compared with another. With or without a key, a fingerprint that changes still shows that the value changed.
- **Secrets on disk.** Three kinds of file receive secret values in plaintext:
  - **`.env` files**, written by `render` to the path given with `--out` (`./.env` by default). Mode `0600`, set on every write.
  - **The Claude Code settings file** at `opServiceAccount.settingsLocalPath`, for an entry that names one, which holds the service account token as `env.OP_SERVICE_ACCOUNT_TOKEN`. Written by `sync --apply`, and by `rotate --apply` except in a scheduled run. Mode `0600`, set whenever the token in it changes.
  - **`~/.claude.json`**, where each `claudeCode` mapping puts its value in an MCP server's `env` or `headers`. Written by `sync --apply`. Mode `0600`, set whenever a value in it changes. Claude Code writes this file too and may replace it afterwards, so the mode is best effort; if it cannot be set, `sync` warns and carries on.

  Mode `0600` keeps other users of the machine out. It does not keep out a program that runs as you: anything you run can read these files. For the settings file that is the purpose, because Claude Code hands the token to the session and the commands it runs. What matters is how much each secret can reach; see [What to grant](#what-to-grant).

  The tool does not check that these files are ignored by git. Add your `.env` files and the settings file to `.gitignore` before the first write.
- **Writing to 1Password.** The tool writes new values with `op item edit`, which takes them as command-line arguments. While that command runs, other users on the same machine can see the value in the process list. Run rotations on a machine you do not share.
- **Old service accounts.** Rotating an `op-service-account` secret creates a new service account and leaves the old one valid until it expires. The 1Password CLI cannot delete service accounts; revoke old ones on 1Password.com. The rotation names the account it replaced, and `sync`, `rotate` and `schedule status` list it until it expires or you run `mark-revoked` for it; see [Superseded accounts](#superseded-accounts). That list comes from the tool's own record, `service-accounts.json`, which holds names and dates and no token, and is never compared with 1Password.
- **OIDC clients.** With a provider that checks both columns, the previous client secret stays valid until the next rotation, or until you clear it with `clear-previous` or `rotate --clear-previous`; see [Rotating after a leak](#rotating-after-a-leak). The database holds the current and the previous secret of each client in plaintext, so reading the `oidc_clients` table or a backup of it yields both, unless the entry has `secretStorage: sha256`; see [Hashed client secrets](#hashed-client-secrets).

To report a security problem that is not listed here, do not open a public issue: follow the [security policy](https://github.com/critical-labs/environment-manager/blob/main/SECURITY.md).

## Commands

| command | does |
| --- | --- |
| `render <name>` | Writes a `.env` file from `<name>.manifest.yaml`. |
| `verify <env>` | Compares GitHub Actions secrets with 1Password. |
| `sync <env>` | Pushes 1Password values to GitHub, OIDC databases, and Claude Code (MCP servers and a service account's settings file). Preview unless `--apply`. For an OIDC client with `secretStorage: sha256`, also hashes what the database still holds in plaintext. |
| `rotate <env>` | Rotates secrets and databases. Preview unless `--apply`, which lists what it will rotate and asks first; `--yes` skips the question and is required away from a terminal. With `--secret <name> --clear-previous`, also clears the previous value of that OIDC client secret. |
| `clear-previous <env> <secret>` | Clears the previous OIDC client secret that a rotation kept in the database, so the old value stops working. Preview unless `--apply`. |
| `record <env> <name>` | Records a rotation you did by hand. |
| `mark-revoked <env> <secret> <account-name>` | Records that you revoked a superseded 1Password service account on 1Password.com, which takes it off the list of [superseded accounts](#superseded-accounts). Changes only the tool's record. |
| `schedule install\|status\|uninstall <env>` | Manages scheduled rotation on macOS. |

Run `npx environment-manager <command> --help` for every option.

## Upgrading from 0.5

0.6.0 needs Node 22.12 or later; 0.5.0 ran on any Node 22. Commands, options, output and exit codes are unchanged.

- **What changes.** On Node 22.0 to 22.11, npm warns that the package does not support that version, or refuses to install it when `engine-strict` is set.
- **What to do.** Check `node --version` wherever the tool runs: on your machine, in CI and in cron. Upgrade any Node older than 22.12, then upgrade the package. A [scheduled job](#scheduled-rotation-on-macos) runs the Node it was installed with, so run `schedule install` again after you upgrade.

## Upgrading from 0.4

Releases after 0.4.0 refuse several things that 0.4.0 accepted, and `rotate --apply` asks before it acts. This section lists each such change: what you see, and what to do. `render` and the manifests are unchanged.

Upgrade the package wherever the tool runs: on your machine, in CI and in cron. Then run a preview for each environment you use:

```sh
npx environment-manager rotate production
```

A preview rotates nothing. It first checks `rotation.yaml` and the environment name, before it reads a credential, and says what is wrong with them. When both are in order it shows what `--apply` would rotate, with the Neon branch of each database.

### `rotate --apply` asks first, and needs `--yes` where it cannot ask

- **What changes.** In a terminal, `rotate --apply` lists what it is about to rotate and waits for `y`. Anywhere else, such as cron, CI, a script or a pipe, it rotates nothing and exits 1 unless it has `--yes`. That holds on a day with nothing due as well.
- **What to do.** Add `--yes` to every `rotate ... --apply` that runs unattended:

  ```sh
  npx environment-manager rotate production --due --apply --yes
  ```

  0.4.0 does not know `--yes` and fails on it, so add it when you upgrade, not before. A wrapper that runs the command on a pseudo-terminal needs it too. The LaunchAgent gets it from `schedule install`; see [The scheduled job on macOS](#the-scheduled-job-on-macos) below. [Rotate secrets](#rotate-secrets) has the details.

### `--secret` and `--service` rotate only what they name

- **What changes.** In 0.4.0, `rotate <env> --secret <name>` rotated that secret and every database, and `--service <name>` that database and every secret. Each now rotates only what it names.
- **What to do.** Where a script relied on the rest being rotated too, give it a second command: `rotate <env> --mode db` rotates every database, and `rotate <env> --mode secrets` every secret.
- **Now an error.** Each of these exits 1 and rotates nothing, where 0.4.0 exited 0 and rotated something else, or nothing. Correct the command:
  - a `--secret` or `--service` name that `rotation.yaml` does not define;
  - a `--mode` other than `db`, `secrets` or `all`;
  - `--mode db` with `--secret`, and `--mode secrets` with `--service`.

### An environment name no longer falls back to production

- **What changes.** For a database, 0.4.0 took every name except `preview` to mean the production branch. So `rotate staging --apply`, or a mistyped `rotate prod --apply`, reset the production password. Now:
  - a database is rotated only in an [environment](#environments) it has a branch for, and is shown as `skipped` in any other;
  - `sync`, `verify`, `rotate`, `record` and `schedule install` exit 1 for a name that `rotation.yaml` does not use. The names it uses are `production`, `preview`, those in a secret's `environments`, and the keys of a database's `neon.branches`.
- **What to do.** `productionBranchId` and `previewBranchId` work as before, for `production` and `preview`. If you run commands under another name that should reach a database, such as a production environment called `live`, give the database a branch for that name:

  ```yaml
      neon:
        projectId: "your-project-id"
        branches:
          live: "br-production-id"
        roleName: app_user
  ```

  Until then the database is skipped under that name. All environments of a database except `preview` are kept in one 1Password field, so they must name the same branch; see [Neon databases](#neon-databases). Where a script or a cron line passes a name that is not used, correct the name.

### Every command checks `rotation.yaml`

- **What changes.** 0.4.0 checked two things, in `sync`, `verify` and `rotate`: that each `toolEnv` value is an `op://` reference, and how a GitHub target names its environment. Now `sync`, `verify`, `rotate`, `record`, `schedule install` and `schedule status` check the whole file against the [rules for rotation.yaml](#rules-for-rotationyaml) before they do anything else. A file that breaks a rule is refused: the command lists every problem, naming the entry and the key, and exits 1.
- **What to do.** Correct what the list names. A file that 0.4.0 loaded is refused when it has:

  | `rotation.yaml` has | what to do |
  | --- | --- |
  | a secret without `environments` | Add the list. With `environments: []` the secret belongs to no environment. |
  | a secret without a `name`, or with a `type` that is not one of the [types](#rotate-secrets) | Give it both. |
  | a database without `onePassword`, or with no branch | Give it `onePassword` with `itemId` and `field`, and `productionBranchId`, `previewBranchId` or an entry under `neon.branches`. |
  | `productionBranchId` or `previewBranchId` with an empty value | Leave the key out. |
  | a database whose `field` ends in `_preview`, with different branches for `production` and `preview` | Write the field as `production` has it. The tool appends `_preview` for `preview`. |
  | an `idp-client` secret without `oidcClientId` or `idpDatabase`, or with an `idpDatabase` that is not the `name` of a database | Add what is missing, or correct the name. 0.4.0 rotated such a secret in 1Password and never wrote it to the database. |
  | an `idp-client` secret that lists an environment its database has no branch for | Add the branch under `neon.branches`, or take the environment off the list. |
  | a `byteLength` that is not a whole number of 16 or more | Raise it, or leave it out for 32. Write a number, not text: `byteLength: 32`. |
  | a control character, such as a tab, a line break or an escape sequence, in the `name` of a secret or a database or in `oidcClientId` | Remove it. |
  | a `secretName` with anything but letters, digits and `_`, or one that starts with a digit | Correct it. GitHub accepts no such name. |
  | an `owner` or a `repo` with anything but letters, digits, `.`, `_` and `-` | Correct it. |
  | a Neon `projectId` or branch id with anything but letters, digits and `-` | Correct it. |
  | an `itemId`, a `field` or an `accountName` that starts with `-` | Name the item by its ID, or rename the field or the account. |
  | a `claudeCode` mapping with neither `envVar` nor `header` | Add one of the two, or remove the mapping. |
  | a `settingsLocalPath` that is absolute, or that leaves the repository through `..` | Use a path from the repository root to a file inside the repository. |
  | a list or a bare value where the file should be a mapping | Write the keys `databases` and `secrets` at the top level. 0.4.0 loaded such a file as an empty one. |

  `toolEnv` and `opServiceAccount` have rules of their own, in the next two sections.
- **`schedule status` checks the file too.** It exits 1 for a `rotation.yaml` that is not valid, and for a missing one it no longer prints the status before the error.
- **Scripts that read the output.** The list of problems follows `Error: config validation failed:`, or `Rotation failed: config validation failed:` from `rotate`. `sync` and `verify` of 0.4.0 printed `Config validation failed:`.

### `toolEnv` takes two names, and sets no environment variable

- **What changes.** `toolEnv` accepts `NEON_API_KEY` and `GITHUB_TOKEN` only. A file with any other name there is refused, by every command that checks it. The two values go to the Neon and GitHub requests and are no longer added to the tool's environment, so `op`, `gh` and any other program a command starts do not receive them.
- **What to do.** Remove every other entry, and set that variable in the environment the command runs in: the shell, the CI job or the cron line. For `OP_VAULT`, use the top-level `vault` key. A wrapper that read `NEON_API_KEY` or `GITHUB_TOKEN` from the environment of a program the tool started must get it from the real environment. See [Credentials the tool itself needs](#credentials-the-tool-itself-needs).

### `opServiceAccount` is checked as a whole

- **What changes.** An `opServiceAccount` block is checked by every command, on any secret that has one, also one that is never rotated. `rotation.yaml` is refused when the block:
  - lacks `accountName`, `vault`, `permissions` or `expiresIn`, or gives one of them a value that is not text. Write `expiresIn: 90d`, not `expiresIn: 90`;
  - has `environment`. 0.4.0 ignored that key. Remove it, or rename it to `githubEnvironment` if you meant a GitHub environment secret;
  - has `githubRepo` without `githubSecretName`, or the other way round. Give both, or neither;
  - has a `githubRepo` that is not one owner and one repository. 0.4.0 took `my-org/my-app/extra` for `my-org/my-app`.

  [Where the token goes](#where-the-token-goes) has the whole list.
- **A token that would be kept nowhere is not created.** `rotate --apply` reports an entry as failed, and creates no account, when the entry has neither `onePassword` nor `settingsLocalPath`. It does the same for an entry with `settingsLocalPath` and no `onePassword` in a scheduled run, which does not write that file, and when the file is not valid JSON. 0.4.0 created the account in each case and lost its token. Give the entry `onePassword`.
- **New accounts have the date in their name.** A rotation creates the account as `accountName`, a `-` and the UTC date and time, such as `my-app-automation-20261204T143544Z`. `rotation.yaml` needs no change. The tool now records the accounts it creates and lists the ones a rotation replaced, until they expire or you run `mark-revoked`. It has no record of the accounts 0.4.0 created: look through the service accounts on 1Password.com once, and revoke the ones that were replaced. See [Superseded accounts](#superseded-accounts).

### The scheduled job on macOS

- **What changes.** A LaunchAgent that 0.4.0 installed keeps running 0.4.0, with the copy of `rotation.yaml` it took then, whatever you install in the repository. `schedule status <env>` shows the release it is pinned to.
- **What to do.** Once `rotation.yaml` passes the preview above, run this in the repository, for each environment that has an agent:

  ```sh
  npx environment-manager schedule install production
  ```

  It pins the agent to the release you run, writes its command with `--yes`, and copies and approves `rotation.yaml` as it is now. From then on the agent compares its copy with that approval on every run, and rotates nothing when the two differ; see [Scheduled rotation on macOS](#scheduled-rotation-on-macos). `schedule install` refuses a `rotation.yaml` that is not valid, and an environment name that is not used.
- **`EM_SCHEDULED` belongs to the LaunchAgent.** It was never documented. If a cron line or a CI job of yours sets it, remove it there: with the variable set, `rotate` looks for the agent's `approved.json`, and rotates nothing without it.

### What needs nothing from you

- `sync --apply` sets `~/.claude.json` to mode `0600` when it changes a value in it.
- `rotate` prints the Neon branch beside each database. `rotate --apply` and `sync --apply` print one more line under an OIDC client they update, which names the command that clears the previous secret.
- These are new and optional: `neon.branches`, `opServiceAccount.githubEnvironment`, an `opServiceAccount` block without `settingsLocalPath` or without a GitHub secret, [`secretStorage`](#hashed-client-secrets), [`fingerprintKey`](#fingerprint-key), and the commands [`clear-previous`](#oidc-client-secrets) and [`mark-revoked`](#superseded-accounts). A release from before a key ignores it, so upgrade everywhere before you set `secretStorage` or `fingerprintKey`.

### If you import the package

- `validateRotationConfig` returns the errors listed above, and `loadRotationConfig` throws for a file that is not a mapping.
- `rotateDatabase` returns a `skipped` outcome for an environment the database has no branch for, and `reconcileOidcClients` an error for that client. Neither uses the production branch for another name.
- `rotateSecret` creates a service account under the dated name, and returns an `error` outcome in the three cases above in which the token would be kept nowhere.
- `GitHubCISecretStore` and `NeonDatabaseProvider` throw for an owner, repository, secret name, environment, project, branch or role that is empty, `.` or `..`. `OnePasswordSecretStore` throws for an item or a field that starts with `-`.
- In the types, `neon.productionBranchId` and `neon.previewBranchId` are optional, and so are `settingsLocalPath`, `githubRepo` and `githubSecretName` of `opServiceAccount`.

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

The changelog has one line for each change: the subject of its commit. What a breaking change asks of the people who upgrade is not in it. That is written in this README, as [Upgrading from 0.4](#upgrading-from-04) is for the releases after 0.4.0.

The publish workflow stages the release on npm, where a maintainer approves it, and creates a GitHub release with the same notes.

Two repository rulesets guard these steps:

- **`main`.** A change reaches `main` only through a pull request that passes CI and has one approving review from an account with write access. You cannot approve your own pull request, and a new push to it dismisses an earlier approval. So the release commit of step 1 needs a second person, like any other change. Repository admins can bypass the ruleset, but only when they merge a pull request: an admin can merge one that has no review or whose checks have not passed, and nobody can push to `main` directly.
- **Release tags.** Only repository admins can create, move or delete a tag matching `v*`. From any other account the push in step 2 is rejected, and so is an attempt to move or delete the tag of an existing release.

The publish workflow refuses a tag whose commit is not on `main`, so a tag pushed by mistake on a commit that `main` has not merged releases nothing.

The job that stages the release runs in the GitHub environment `npm-publish`. That environment's only deployment rule is tags matching `v*`, so GitHub refuses a job that names it from a branch, and a secret stored in it reaches only a workflow run on a `v*` tag. `NPM_TOKEN`, the token the job stages with, belongs there and nowhere else: as a repository or organization secret it could be read by a workflow run on any branch (see [Environment secrets](#environment-secrets)). The rule is only as strong as the limit on who can push a `v*` tag, because such a run uses the workflow file of the tagged commit. The release tags ruleset is that limit.

## License

MIT
