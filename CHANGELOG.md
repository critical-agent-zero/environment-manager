# Changelog

All notable changes to this package. Generated from commit messages by [git-cliff](https://git-cliff.org).

## [0.5.0] - 2026-12-04

### Features

- **Breaking:** check rotation.yaml in every command, and refuse values that could misdirect a request
- **Breaking:** toolEnv accepts only NEON_API_KEY and GITHUB_TOKEN and no longer sets environment variables
- **Breaking:** opServiceAccount can name a githubEnvironment or omit a destination; its block is validated
- **Breaking:** rotate --apply lists what it will rotate and asks first, and needs --yes away from a terminal
- the scheduled job rotates only with the rotation.yaml that schedule install approved
- add clear-previous and rotate --clear-previous to drop an old OIDC client secret
- an idp-client secret can be kept as a sha256 digest in the provider database (secretStorage)
- name each new 1Password service account by date, record it, and remind to revoke the old one
- add an optional fingerprintKey so secret fingerprints cannot be tested or compared offline

### Fixes

- sync --apply sets ~/.claude.json to mode 0600; document service account scoping
- **Breaking:** rotate --secret and --service rotate only what they name, and refuse unknown names
- **Breaking:** refuse unknown environment names; a database is rotated only where it has a branch

### Documentation

- add a security policy that says how to report a vulnerability privately
- describe the review rule on main and the admin-only v* release tags under releasing

### Maintenance

- open weekly dependabot pull requests for npm packages and github actions
- run the npm publish job in the npm-publish environment, limited to v* tags

## [0.4.0] - 2026-12-03

### Features

- sync, rotate and verify GitHub environment secrets

### Fixes

- sync exits 1 when a GitHub target fails; verify and sync report each failing target and go on

## [0.3.1] - 2026-10-22

### Fixes

- name the manifest in generated .env headers and drop IDP jargon from --help
- report a missing manifest, rotation.yaml or op CLI in one line

### Documentation

- describe the commit convention and the release steps

### Maintenance

- enforce Conventional Commit messages
- generate CHANGELOG.md and release notes from commit messages

## [0.3.0] - 2026-10-21

### Features

- run scheduled rotation from an approved snapshot (0.3.0)

## [0.2.1] - 2026-10-21

### Features

- environment-manager

