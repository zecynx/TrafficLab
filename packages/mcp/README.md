# @trafficlab/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) stdio server for TrafficLab, the Cloudflare Workers A/B experimentation platform.

It exposes the TrafficLab command layer as MCP tools. Tools are **generated at startup from the Worker's action catalog** (`GET {TRAFFICLAB_API_PREFIX}/actions-catalog`): add an action to the Worker registry and the corresponding MCP tool appears automatically. There is no handwritten tool list.

- Node.js **>= 20**.
- Pure HTTP client: no database access, no business logic re-implemented, no data persisted. The token is read from the environment at startup.
- One tool per non-session-only action. Session-only actions (API-token management) are omitted because they require a live browser session.
- Tool names are action names with dots replaced by underscores: `assignment.assign` → `assignment_assign`.
- Tool descriptions append a pinned `Requires human confirmation (trust policy)` note for actions whose tenant-effective trust mode is `confirm`. API-token calls to those actions fail with `403 trust_requires_human`; a logged-in human session is unaffected.
- Role checks, tenant isolation, validation, trust policy, and audit logging all remain enforced by the Worker; this package forwards the Worker's error codes unchanged.

## Quick start

1. In TrafficLab, open **Settings → API tokens** (`/settings/tokens`) and create a token. The plaintext (`tl_` + 64 hex characters) is shown **once**; copy it now.
2. Add the server to your MCP client with the two required environment variables (see below).
3. Ask your agent something like: *"List my layers and experiments, then assign unit `user-42` in the checkout layer."*

For least privilege, create a dedicated account with only the role the agent needs and issue the token from that account. Do not hand a `tenant_admin` token to an agent that only reads experiment configuration.

## Configuration

The package is run with `npx` and configured exclusively through environment variables.

```bash
npx -y @trafficlab/mcp
```

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TRAFFICLAB_BASE_URL` | yes | — | Instance root, e.g. `https://trafficlab.example.com`. Must be an absolute `http(s)` URL; trailing slashes are trimmed. |
| `TRAFFICLAB_API_TOKEN` | yes | — | API token (`tl_` + 64 hex). Sent as `Authorization: Bearer …`. |
| `TRAFFICLAB_API_PREFIX` | no | `/v1` | API path prefix. `/v1` is the formal API; `/api` is a frozen alias kept for older servers. Leading and trailing slashes are normalized (`api/` → `/api`); empty falls back to `/v1`. |
| `TRAFFICLAB_TIMEOUT_MS` | no | `10000` | Per-request timeout in milliseconds; must be a positive integer. |

Set `TRAFFICLAB_API_PREFIX=/api` only when connecting to a TrafficLab server older than 0.2.0, which predates the `/v1` prefix. Current servers accept both prefixes, so the default `/v1` needs no configuration.

If a required variable is missing or invalid, the process exits non-zero and prints copy-paste examples for Claude Code, Cursor, and Codex to stderr. Tokens are never printed or logged.

### Claude Code

```bash
claude mcp add trafficlab \
  -e TRAFFICLAB_BASE_URL=https://trafficlab.example.com \
  -e "TRAFFICLAB_API_TOKEN=<your-token>" \
  -- npx -y @trafficlab/mcp
```

Or add the equivalent entry under `mcpServers` in `~/.claude.json`:

```json
{
  "mcpServers": {
    "trafficlab": {
      "command": "npx",
      "args": ["-y", "@trafficlab/mcp"],
      "env": {
        "TRAFFICLAB_BASE_URL": "https://trafficlab.example.com",
        "TRAFFICLAB_API_TOKEN": "<your-token>"
      }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "trafficlab": {
      "command": "npx",
      "args": ["-y", "@trafficlab/mcp"],
      "env": {
        "TRAFFICLAB_BASE_URL": "https://trafficlab.example.com",
        "TRAFFICLAB_API_TOKEN": "<your-token>",
        "TRAFFICLAB_TIMEOUT_MS": "10000"
      }
    }
  }
}
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.trafficlab]
command = "npx"
args = ["-y", "@trafficlab/mcp"]
env = { TRAFFICLAB_BASE_URL = "https://trafficlab.example.com", TRAFFICLAB_API_TOKEN = "<your-token>", TRAFFICLAB_TIMEOUT_MS = "10000" }
```

## Tools

The tool set is the Worker's action catalog at startup, minus session-only actions. Each tool description includes the action's description and an explicit role-requirement note. Actions whose tenant-effective trust mode is `confirm` also carry the pinned trust note:

```text
Requires human confirmation (trust policy): calls via API token are rejected with trust_requires_human unless the tenant sets this action to auto.
```

The input schema is the action's zod input schema, converted to JSON Schema by the Worker; MCP forwards it verbatim.

The current registry yields 45 tools (the three `token.*` actions are session-only):

| Tool | Action | Trust | Purpose |
| --- | --- | --- | --- |
| `layer_create` | `layer.create` | confirm | Create an experiment layer. |
| `layer_list` | `layer.list` | auto | List layers with their experiment ranges. |
| `layer_get` | `layer.get` | auto | Get one layer by id. |
| `layer_delete` | `layer.delete` | confirm | Delete a layer that has no experiments. |
| `experiment_create` | `experiment.create` | confirm | Create a draft experiment. |
| `experiment_list` | `experiment.list` | auto | List experiments, optionally filtered by layer. |
| `experiment_get` | `experiment.get` | auto | Get an experiment with config history. |
| `experiment_update` | `experiment.update` | confirm | Update a draft or paused experiment. |
| `experiment_delete` | `experiment.delete` | confirm | Delete a draft or archived experiment. |
| `experiment_start` | `experiment.start` | confirm | Start a draft experiment. |
| `experiment_pause` | `experiment.pause` | confirm | Pause a running experiment. |
| `experiment_resume` | `experiment.resume` | confirm | Resume a paused experiment. |
| `experiment_conclude` | `experiment.conclude` | confirm | Conclude with a rollout, rollback, or extend decision. |
| `experiment_archive` | `experiment.archive` | confirm | Archive a concluded experiment. |
| `assignment_config` | `assignment.config` | auto | Fetch a layer's bucketing config. |
| `assignment_assign` | `assignment.assign` | auto | Resolve unit ids against a layer's running experiments. |
| `link_create` | `link.create` | confirm | Create a sister-project link. |
| `link_list` | `link.list` | auto | List sister-project links. |
| `link_get` | `link.get` | auto | Get one link with its token redacted. |
| `link_update` | `link.update` | confirm | Update a link's name/endpoint or token. |
| `link_delete` | `link.delete` | confirm | Delete an unreferenced link. |
| `link_test` | `link.test` | auto | Probe a link's credentials. |
| `experiment_qj_configure` | `experiment.qj.configure` | confirm | Configure QueryJudge for an experiment. |
| `experiment_sb_configure` | `experiment.sb.configure` | confirm | Enable or disable the CaseLoop block. |
| `link_qjLaunch` | `link.qjLaunch` | confirm | Launch one QueryJudge round per variant. |
| `link_qjFail` | `link.qjFail` | confirm | Force-fail an experiment's non-terminal QueryJudge tracking rows (escape hatch). |
| `metric_create` | `metric.create` | confirm | Create a metric definition. |
| `metric_list` | `metric.list` | auto | List metric definitions. |
| `metric_get` | `metric.get` | auto | Get one metric and its experiment links. |
| `metric_update` | `metric.update` | confirm | Update a metric's name, direction, or guardrail flag. |
| `metric_delete` | `metric.delete` | confirm | Delete an unattached metric. |
| `metric_attach` | `metric.attach` | confirm | Attach a metric to an experiment. |
| `metric_detach` | `metric.detach` | confirm | Detach a non-primary metric. |
| `event_ingest` | `event.ingest` | auto | Ingest a batch of up to 500 raw events. |
| `event_backfill` | `event.backfill` | auto | Re-upload pre-aggregated metric counts. |
| `event_setWebhook` | `event.setWebhook` | confirm | Set or disable the event export webhook. |
| `event_getWebhook` | `event.getWebhook` | auto | Get the event export webhook. |
| `member_invite` | `member.invite` | confirm | Invite a member to the tenant. |
| `member_list` | `member.list` | auto | List tenant members. |
| `member_resetPassword` | `member.resetPassword` | confirm | Reset a member's password. |
| `member_disable` | `member.disable` | confirm | Disable a member. |
| `report_refresh` | `report.refresh` | auto | Recompute report snapshots. |
| `report_get` | `report.get` | auto | Get an experiment's live report. |
| `trust_get` | `trust.get` | auto | Get the effective trust policy map. |
| `trust_set` | `trust.set` | confirm | Override one action's trust mode. |

Write actions require `tenant_admin` or `experimenter`; reads are generally available to any authenticated role, and `assignment.*` is available to all roles. A missing role comes back as the Worker's `403` unchanged.

## Hosted HTTP transport

The Worker also exposes the same generated tool set over HTTP:

The endpoint is available under both `/v1/mcp` (formal) and the frozen `/api/mcp` alias. The examples below use `/v1`; older clients that already reference `/api/mcp` keep working unchanged.

```text
POST https://trafficlab.example.com/v1/mcp
Authorization: Bearer <TRAFFICLAB_API_TOKEN>
Content-Type: application/json
```

The endpoint implements the JSON-RPC 2.0 subset MCP clients need. Responses are JSON (no SSE stream), and only `POST` is allowed.

| Method | Behaviour |
| --- | --- |
| `initialize` | Returns `serverInfo` (`trafficlab` / `1.0.0`), `capabilities.tools`, and the shared instructions. |
| `notifications/initialized` | `202 Accepted` with an empty body. |
| `tools/list` | Returns the generated tools, minus session-only actions. |
| `tools/call` | Dispatches the action; failures return `isError: true` results instead of protocol errors. |

Both transports read the same Worker catalog, so tool names, descriptions, schemas, and trust notes are identical. Below are copy-paste examples using the endpoint directly:

```bash
# Initialize
curl -sS https://trafficlab.example.com/v1/mcp \
  -H "Authorization: Bearer $TRAFFICLAB_API_TOKEN" \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'

# List tools
curl -sS https://trafficlab.example.com/v1/mcp \
  -H "Authorization: Bearer $TRAFFICLAB_API_TOKEN" \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

# Call a tool
curl -sS https://trafficlab.example.com/v1/mcp \
  -H "Authorization: Bearer $TRAFFICLAB_API_TOKEN" \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"layer_list","arguments":{}}}'
```

Clients that support remote HTTP MCP servers can point at the same URL with an `Authorization: Bearer <token>` header; no stdio process is needed.

## Errors and troubleshooting

Tool failures are returned as MCP results with `isError: true` and text such as:

```text
error: forbidden (HTTP 403)
```

The stdio connection stays alive, and later calls are unaffected.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `401 unauthorized` | Token is invalid, revoked, or its user was disabled. | Create a new token in `/settings/tokens` and update the client env. |
| `403 forbidden` | The token's account lacks the required role. | Use an account with the right role, or ask an administrator for access. |
| `403 trust_requires_human` | The action's trust mode is `confirm` for this tenant, so an API token may not run it. | Run the action as a logged-in human in the TrafficLab UI, or have an administrator set that action to `auto` (Trust policy page / `trust.set`) if automation is intended. |
| `400 invalid_params` (with `issues`) | Arguments do not match the tool's input schema. | Compare the call with the tool schema; `issues` points at the offending field. |
| `error: timeout` | A request exceeded `TRAFFICLAB_TIMEOUT_MS`. | Raise the variable. |
| `error: network_error: …` | Wrong base URL, TLS failure, or the instance is unreachable. | Check `TRAFFICLAB_BASE_URL` and network access. |
| `404 unknown_action` | The Worker does not have that action registered (client and server versions differ). | Restart the MCP client so it reloads the catalog. |

## How generation works

1. On startup, the server calls `GET {TRAFFICLAB_API_PREFIX}/actions-catalog` with the configured Bearer token.
2. Each catalog entry with `sessionOnly: false` is registered as a tool. `sessionOnly` actions are filtered out. The catalog also publishes `trustDefault` and `requiresHuman`; `requiresHuman: true` entries get the pinned trust note appended to their description.
3. A tool call is forwarded to `POST {TRAFFICLAB_API_PREFIX}/actions/{name}` with the tool arguments as the JSON body. The hosted HTTP transport resolves the same catalog and dispatches directly.
4. The Worker still validates the payload, checks permissions and trust policy, writes the audit row, and executes the handler. Success returns the action output; failures map the `{ error, issues? }` envelope to an `isError` tool result.

Because step 2 is driven entirely by the catalog, a new action needs no change in this package.

## Security

- The token is read from the environment only. It is never written to disk, included in URLs, or logged.
- Use a dedicated account per agent and grant the minimum role/membership it needs.
- Revoke a leaked token immediately in `/settings/tokens`; revocation takes effect on the next request.
- The server does not add a second permission model: every authorization decision remains the Worker's.

## Publishing

This package is publish-ready for npm but is **not** published automatically.
Maintainers publish it manually after a green build and test run:

```bash
pnpm --filter @trafficlab/mcp build
(cd packages/mcp && npm publish)
```

- `private` is removed and `publishConfig.access` is `public`, required for the
  `@trafficlab` scope.
- `files` limits the tarball to `dist/`, `README.md`, and `LICENSE`; the
  AGPL-3.0 license text ships with the package.
- Run `npm pack --dry-run` in `packages/mcp` before publishing to review the
  file list.

## Development

```bash
pnpm --filter @trafficlab/mcp build
pnpm --filter @trafficlab/mcp test
```
