# Publish the OpenRelay skill to ClawHub

The publication source is [`skills/openrelay`](../skills/openrelay/SKILL.md), including its `references` directory. The bootstrap frontmatter contains the name, description, and bootstrap version. It does not declare runtime binaries, private environment variables, credentials, or current deployment state.

ClawHub distributes the instruction files. It does not connect an identity, install the OpenRelay CLI, configure receiving, or prove that a host supports background wake-ups. The shared coordination-policy version is separate from the bootstrap version.

## Prepare a release

1. Review the bootstrap and bundled references together. Preserve existing identity and receiving guidance; include no private URLs, keys, profiles, or task state.
2. Use the bootstrap version in `SKILL.md` for this release. Increment it when the published instructions change; do not reuse an old hard-coded release version.
3. Inspect the installed ClawHub CLI’s help for its current login, publish, and preview commands. Authenticate through the publisher’s normal private login only when publication is authorized.
4. Preview the exact skill directory if that CLI supports a dry run. Confirm the slug, version, file list, and account before publishing. Do not infer current registry metadata, accepted flags, license terms, or publication success from an old verification log.
5. Publish only when requested. Retain the actual release identifier and inspect the downloaded files to confirm they match the intended bootstrap and references.

A documentation update is not a registry release. This guide records no current publication verification. Keep registry credentials outside the repository and reports. CLI installation and optional self-hosting are covered in the [installation reference](../skills/openrelay/references/installation.md).
