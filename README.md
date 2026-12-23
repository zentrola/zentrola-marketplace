# Zentrola Marketplace

English | [简体中文](./README.zh-CN.md)

The Zentrola marketplace for plugins and skills. It currently contains the `zentrola` plugin, whose skills generate images directly through Zentrola, query token usage and quotas, identify the current service provider, and recommend third-party skills.

## Client entry points

| Client | How to invoke after installation |
| --- | --- |
| Claude Code | `/imagegen <description>` for an image; `/usage` for usage; `/quota` for personal quota; `/upstream-quota openai` for provider subscription quotas; `/member-management <request>` for groups, ordinary members, and Keys; `/knowledge-base <question>` to search knowledge bases; `/provider gpt-5.6-sol` for the provider |
| Codex | `$zentrola:imagegen <description>`, `$zentrola:usage`, `$zentrola:quota`, `$zentrola:upstream-quota openai`, `$zentrola:member-management <request>`, `$zentrola:knowledge-base <question>`, or `$zentrola:provider gpt-5.6-sol` |

Custom prompt slash commands have been deprecated in Codex, and regular skills cannot register custom slash commands. Codex therefore uses namespaced native skill syntax such as `$zentrola:imagegen`. Claude Code uses wrappers such as `/imagegen`. Both clients use the same skills packaged by the plugin.

With no parameters, the plugin queries from 00:00 on the first day of the current calendar month in the device time zone through the current instant, and sends both boundaries to the service in UTC. The monthly quota reported by `get_quota` still counts and resets by UTC calendar month, so the current-month usage shown by the two tools can differ slightly. When the user gives a time range in natural language, the skill converts it into UTC RFC3339 `from` (inclusive) and `to` (exclusive) values ending in `Z`; for example, “show usage from September 1 through September 15.” A custom range can span at most 366 days. The tool preserves the UTC values returned by the service and also formats the reporting period for the device time zone used to run the plugin. Provider queries call `/api/v1/me/provider?model=<model>` and return the service-provided `data.name` value.

`get_quota` returns the current UTC month's all-model usage and personal quota; with a model, it also returns the minimum remaining quota across the member and applicable groups. `get_upstream_quota` requires per-Key authorization and needs no model: it returns, in one request, the quota of every provider subscription account the Key can be routed to, one entry per account, optionally filtered by provider name such as OpenAI. Snapshots younger than 5 minutes are returned as is; older accounts are refreshed from the upstream on demand. Each quota window reports its length, remaining percentage, and reset time in UTC and device-local time. When a refresh fails, the previous snapshot is returned as `STALE` with the refresh error code; accounts never checked are reported as `UNKNOWN`.

`list_groups` lists active groups for choosing where a new member belongs. `create_member` creates an ordinary member in at least one of those groups together with an active first Virtual Key. `issue_member_key` issues an ordinary Key for an existing member without changing member status; disabled members are rejected with `MEMBER_DISABLED`. `set_member_status` enables or disables an ordinary member: disabling blocks all of that member's Keys immediately without revoking them, and enabling requires at least one valid Key. These tools require individual member-management authorization on the calling Key, cannot target the caller or members holding management permission, cannot create an administrator, and never pass management permission to a newly issued Key. The full new Key is returned only once.

`list_knowledge_bases` lists the knowledge bases the Key can search, `list_knowledge_categories` lists the categories of one knowledge base, and `search_knowledge_base` runs hybrid vector and keyword search and returns the most relevant chunks with their title, heading path, category path, and PDF page range so answers can cite their sources. Access comes from the knowledge bases an administrator granted to user groups, and works with both member and application Keys; a knowledge base without access, missing, or disabled returns 404. The tokens used to embed and rerank the query count toward the monthly quota of the Key owner and of the granting groups, and an exhausted quota returns 429 `BUDGET_EXCEEDED`. These tools call the `/api/v1/me/knowledge-bases` endpoints and require a Zentrola server with group knowledge base access.

The image tool calls Zentrola's `/v1/responses` endpoint directly and does not access the ChatGPT Codex upstream. Requests always use `store: false`, `stream: true`, and the `image_generation` tool. The default model is `gpt-5.6-sol`, while callers may explicitly select another model. The MCP incrementally reads the SSE stream, takes the PNG from the completed event's `result` or the latest `partial_image_b64`, validates it, and returns native MCP `image` content. The parser has no fixed 64 KiB line limit and supports multi-megabyte image events.

## Directory structure

```text
.
├── LICENSE.txt                           # Apache License 2.0
├── .agents/plugins/marketplace.json     # Codex Marketplace
├── .claude-plugin/marketplace.json      # Claude Plugin Marketplace
└── plugins/zentrola
    ├── plugin.json                       # Portable Codex/OpenAI plugin manifest
    ├── mcp.json                          # Codex MCP launcher (--client=codex)
    ├── .mcp.json                         # Claude MCP launcher (--client=claude)
    ├── .codex-plugin/plugin.json
    ├── .claude-plugin/plugin.json
    ├── commands/imagegen.md              # Claude /imagegen command
    ├── commands/usage.md                 # Claude /usage command
    ├── commands/quota.md                 # Claude /quota command
    ├── commands/upstream-quota.md        # Claude /upstream-quota command
    ├── commands/member-management.md     # Claude /member-management command
    ├── commands/knowledge-base.md        # Claude /knowledge-base command
    ├── commands/provider.md              # Claude /provider command
    ├── scripts/zentrola-mcp.mjs          # Shared Zentrola MCP server
    ├── skills
    │   ├── imagegen                      # Zentrola image generation workflow
    │   │   ├── SKILL.md
    │   │   └── agents/openai.yaml
    │   ├── usage                         # Token usage workflow
    │   │   ├── SKILL.md
    │   │   └── agents/openai.yaml
    │   ├── quota                         # Monthly Token quota workflow
    │   ├── upstream-quota                # Authorized subscription quota
    │   ├── member-management             # Groups and explicit ordinary-member actions
    │   ├── knowledge-base                # Search granted knowledge bases with citations
    │   ├── provider                      # Provider lookup workflow
    │   │   ├── SKILL.md
    │   │   └── agents/openai.yaml
    │   └── recommended                   # Third-party Skill directory shortcut
    │       └── SKILL.md
    └── catalog
        └── recommended-skills.json       # Third-party source metadata only
```

## Recommended third-party skills

The `recommended` Skill is a directory and shortcut, not a package manager. It matches a
name or alias in `plugins/zentrola/catalog/recommended-skills.json` and tells the client
where the upstream Skill or Plugin lives. Zentrola does not copy or execute third-party
code; Codex or Claude Code remains responsible for the actual installation and loading
flow.

For example, `grill-me` is currently registered as:

```text
repository: https://github.com/mattpocock/skills.git
path: skills/productivity/grill-me
ref: main
```

Ask for `grill-me` after installing the Zentrola plugin to receive the source location
and the client-specific next step.

## Developing plugins and skills

This repository also serves as a starter template for new plugins and skills. Use
`plugins/zentrola` as the reference implementation and keep each plugin self-contained
under `plugins/<plugin-name>/`.

- `plugin.json` is the portable plugin manifest. Update the client-specific manifests in
  `.codex-plugin/plugin.json` and `.claude-plugin/plugin.json` whenever the plugin name,
  version, description, or client-facing metadata changes; client-specific version formats
  may differ when required by that client.
- Add a skill under `skills/<skill-name>/SKILL.md`. The YAML front matter must include
  the skill `name` and a precise `description`; add `agents/openai.yaml` when the skill
  needs Codex-specific metadata.
- Put Claude Code slash-command wrappers in `commands/`. Codex invokes namespaced
  skills such as `$plugin-name:skill-name` and does not use custom slash commands.
- Put shared MCP or other runtime code in `scripts/`, and use `mcp.json` for Codex and
  `.mcp.json` for Claude Code when the clients need different launch arguments.
- Register every new plugin in both `.agents/plugins/marketplace.json` and
  `.claude-plugin/marketplace.json` so it is discoverable by both clients.

When adding a plugin, copy the `plugins/zentrola` layout, replace its name, version,
description, manifests, commands, skills, and tests, then remove files that are not
needed. Keep credentials out of source, prompts, fixtures, and logs. Add runtime tests
under `plugins/<plugin-name>/tests/` and run them with Node's built-in test runner, for
example:

```text
node --test plugins/<plugin-name>/tests/*.test.mjs
```

Update this README and `README.zh-CN.md` when the marketplace layout or client
installation behavior changes.

## Installation

Install the plugin from the GitHub repository.

Claude Code:

```text
/plugin marketplace add https://github.com/zentrola/zentrola-marketplace
/plugin install zentrola@zentrola-marketplace
```

Codex CLI:

```text
codex plugin marketplace add zentrola/zentrola-marketplace
codex plugin add zentrola@zentrola-marketplace
```

You can also add this GitHub Marketplace repository in the plugin management interface, then install “Zentrola”. For internal enterprise distribution, an administrator can make the Marketplace available to the organization.

## Requirements

Codex and Claude Code use separate MCP manifests. Each manifest passes an explicit client argument to the shared server, which then rereads only that client's Zentrola gateway endpoint and Access Key. The server never infers the client from ambient environment markers, never falls through to the other client's configuration, and does not cache credentials:

- Codex: reads the active model provider's `base_url` from `~/.codex/config.toml`, then obtains its Access Key from the provider's configured environment variable, the compatibility-only `experimental_bearer_token` field, or the file-backed `~/.codex/auth.json` credential store. Prefer an environment variable over an inline bearer token.
- Claude Code: reads `ANTHROPIC_BASE_URL` together with `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` from the current process environment or `~/.claude/settings.json`.
- Codex environment fallback: `OPENAI_BASE_URL` and `OPENAI_API_KEY`.

Users only configure Codex or Claude Code to use Zentrola as usual; `zentrola:imagegen` and `zentrola:usage` need no separate endpoint or Access Key. A Codex invocation never reads Claude Code settings, and a Claude Code invocation never reads Codex settings. File-backed credential changes are picked up on the next call. Changes made only to the process environment still require restarting the corresponding client.

The local MCP runs with `node` resolved from the system `PATH` and requires Node.js 18 or later.

## Security

The MCP reads the gateway endpoint and Access Key only from the current client configuration and sends the key as a Bearer credential only to that endpoint. It never returns the key to the model, writes it to logs, or persists it in the plugin. Because `auth.json` and an inline `experimental_bearer_token` contain plaintext credentials, continue to protect them like password files.

Prefer HTTPS whenever the deployment supports it. If an IP-based or internal deployment must use HTTP, run it only over a trusted, protected network. Never commit real service credentials to the repository.

## License

Licensed under the [Apache License 2.0](./LICENSE.txt).
