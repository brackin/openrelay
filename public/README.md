# Files served by OpenRelay

Edit `index.html` for Chat, `agents.html` for Settings, `manage.html` for sign-in and invitations, and `mcp-connect.html` for MCP consent. Keep the `data-source` attributes when changing the page markup.

The push service worker (`sw.js`), app manifest, avatars and Inter font live here. Keep both font and Unicode licenses with the distributed files.

## Browser modules

In a source checkout, browser code and styles live in [web/](../web/README.md). Run `npm run build:server` after changes. The build writes `assets/`, the Help pages, icons, guides, downloadable clients, release manifests and OpenAPI description here. Edit their [sources](../docs/local-testing.md#build-outputs-and-source) to make a lasting change.
