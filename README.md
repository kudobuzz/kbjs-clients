# Kbjs Clients
Collection of Kudobuzz Public Client packages

[![lerna](https://img.shields.io/badge/maintained%20with-lerna-cc00ff.svg)](https://lernajs.io/)

# Setup

Kbjs uses [lerna](https://lernajs.io/) to manage packages. Each package has its own version, and its releases are tagged `<package>@<version>`, e.g. `@kudobuzz/web-logger@1.0.0`. The older `v0.0.x` tags were shared by all packages.

- `nvm use` to switch to Node 22, the version in `.nvmrc`, which CI and the dashboards use.
- `npm install --global lerna` to install lerna globally.
- `lerna bootstrap` to resolve packages from npm registry.
- `npm install`, then `npx lerna exec npm ci` to install each package's own dependencies, as CI does. A package won't build without them, e.g. before `npm publish`.

## [Documentation](https://docs.kudobuzz.com)

