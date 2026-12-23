# Grok Bot Discord Bridge

An unofficial, self-hosted community bridge for connecting Grok Bot to Discord. This project has no affiliation with xAI, SpaceXSI, or Grok.

## Architecture

- `src/domain` defines entities and value objects in dependency-free TypeScript.
- `src/application` defines use cases and ports, using domain types to describe the behavior the bridge needs.
- `src/adapters` implements those ports for Discord, MCP, HTTP, and storage.
- `src/main` is the composition root that wires the application and adapters together.

CI runs ESLint's `no-restricted-imports` rules to keep framework and infrastructure imports out of the domain and application layers and to enforce the direction of dependencies.

This repository starts with the skeleton. Feature modules will land through stacked pull requests.
