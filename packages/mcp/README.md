# @trafficlab/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) stdio server for TrafficLab, the Cloudflare Workers A/B experimentation platform.

It exposes the TrafficLab command layer as MCP tools. Tools are **generated at startup from the Worker's action catalog** (`GET /api/actions-catalog`): add an action to the Worker registry and the corresponding MCP tool appears automatically. There is no handwritten tool list.

- Node.js **>= 20**.
- Pure HTTP client: no database access, no business logic re-implemented, no data persisted. The token is read from the environment at startup.
- One tool per non-session-only action. Session-only actions (API-token management) are omitted because they require a live browser session.
- Tool names are action names with dots replaced by underscores: `assignment.assign` → `assignment_assign`.
- Role checks, tenant isolation, validation, and audit logging all remain enforced by the Worker; this package forwards the Worker's error codes unchanged.

## Quick start

1. In TrafficLab, open **Settings → API tokens** (`/admin/tokens`) and create a token. The plaintext (`tl_` + 64 hex characters) is shown **once**; copy it now.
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
| `TRAFFICLAB_TIMEOUT_MS` | no | `10000` | Per-request timeout in milliseconds; must be a positive integer. |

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

The tool set is the Worker's action catalog at startup, minus session-only actions. Each tool description includes the action's description and an explicit role-requirement note. The input schema is the action's zod input schema, converted to JSON Schema by the Worker; MCP forwards it verbatim.

For example, the M2 catalog includes:

| Tool | Action | Purpose |
| --- | --- | --- |
| `layer_create` | `layer.create` | Create a layer with a salt. |
| `layer_list` | `layer.list` | List the tenant's layers. |
| `experiment_create` | `experiment.create` | Create an experiment and draft config. |
| `experiment_start` | `experiment.start` | Start a draft experiment. |
| `assignment_config` | `assignment.config` | Fetch the bucketing config for a layer. |
| `assignment_assign` | `assignment.assign` | Assign a unit to a variant. |

Write actions require `tenant_admin` or `experimenter`; `assignment.*` and most reads are available to any authenticated role. A missing role comes back as the Worker's `403` unchanged.

## Errors and troubleshooting

Tool failures are returned as MCP results with `isError: true` and text such as:

```text
error: forbidden (HTTP 403)
```

The stdio connection stays alive, and later calls are unaffected.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `401 unauthorized` | Token is invalid, revoked, or its user was disabled. | Create a new token in `/admin/tokens` and update the client env. |
| `403 forbidden` | The token's account lacks the required role. | Use an account with the right role, or ask an administrator for access. |
| `400 invalid_params` (with `issues`) | Arguments do not match the tool's input schema. | Compare the call with the tool schema; `issues` points at the offending field. |
| `error: timeout` | A request exceeded `TRAFFICLAB_TIMEOUT_MS`. | Raise the variable. |
| `error: network_error: …` | Wrong base URL, TLS failure, or the instance is unreachable. | Check `TRAFFICLAB_BASE_URL` and network access. |
| `404 unknown_action` | The Worker does not have that action registered (client and server versions differ). | Restart the MCP client so it reloads the catalog. |

## How generation works

1. On startup, the server calls `GET /api/actions-catalog` with the configured Bearer token.
2. Each catalog entry with `sessionOnly: false` is registered as a tool. `sessionOnly` actions are filtered out.
3. A tool call is forwarded to `POST /api/actions/{name}` with the tool arguments as the JSON body.
4. The Worker still validates the payload, checks permissions, writes the audit row, and executes the handler. Success returns the action output; failures map the `{ error, issues? }` envelope to an `isError` tool result.

Because step 2 is driven entirely by the catalog, a new action needs no change in this package.

## Security

- The token is read from the environment only. It is never written to disk, included in URLs, or logged.
- Use a dedicated account per agent and grant the minimum role/membership it needs.
- Revoke a leaked token immediately in `/admin/tokens`; revocation takes effect on the next request.
- The server does not add a second permission model: every authorization decision remains the Worker's.

## Development

```bash
pnpm --filter @trafficlab/mcp build
pnpm --filter @trafficlab/mcp test
```
