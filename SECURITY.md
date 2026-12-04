# Security policy

environment-manager reads and writes credentials, so please report a security problem in it privately.

## Reporting a vulnerability

Use the private **Report a vulnerability** form on the repository's [Security tab](https://github.com/critical-labs/environment-manager/security), or open it directly at <https://github.com/critical-labs/environment-manager/security/advisories/new>. Only you and the maintainers can read the report.

- Do not open a public issue or pull request for it.
- Never paste real secret values or tokens into a report. Replace them with placeholders, as the README's examples do.
- Say which version you used (`npx environment-manager --version`, run in the project where it is installed), what you ran, and what happened.

## Supported versions

Only the latest release on npm gets fixes. Every release is published from `main`: the publish workflow refuses a tag whose commit is not on `main`. So a fix arrives as a new release, never as a patch to an older one. Upgrade to the latest release to get it.

## What to expect

- The maintainers acknowledge your report as soon as they can. There is no fixed response time.
- A confirmed problem is fixed in a new release.
- The maintainers then publish a security advisory for it, and credit you if you want that.

## Already known

The README's [Security notes](https://github.com/critical-labs/environment-manager#security-notes) list the trade-offs that are already known. They are documented, so you can discuss them in public [issues](https://github.com/critical-labs/environment-manager/issues).

Problems in the services and CLIs the tool calls, such as 1Password and its `op` CLI, GitHub and its `gh` CLI, Neon, and the npm registry, belong with their vendors. Report here only what environment-manager itself gets wrong when it uses them.
