# Changelog

All notable changes to this package. Generated from commit messages by [git-cliff](https://git-cliff.org).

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

