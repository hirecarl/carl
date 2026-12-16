# 0041: Bring your own OAuth app for MCP servers without dynamic registration

- Status: Proposed
- Date: 2026-12-15
- Builds on: [0026](0026-mcp-connections.md), [0030](0030-preset-connectors.md), [0039](0039-web-dashboard.md)

Some MCP servers require a customer to register an OAuth app in their own tenant. A deployment-wide client cannot cover those tenants.

## Decision

Slack workspace admins can select **Use your own OAuth app** for a custom MCP server in the hosted dashboard or, on self-hosted deployments, in Carl's App Home. The form shows the agent's exact `/mcp/callback` URL. Admins supply the client ID and can add a client secret and space-separated scopes. If automatic registration fails during Slack setup, Carl sends the admin to the form.

The App Home modal shows the client secret as you type, and Slack includes it in the modal's submission state. The hosted dashboard masks the field.

The workspace stores the configuration in `mcp_credentials` and seals it with `MCP_TOKEN_ENCRYPTION_KEY`. The encryption binds the configuration to the organization, workspace and connection. The admin's dashboard shows that an app is saved. Disconnecting deletes the configuration with the rest of the connection.

Carl uses the same pre-registered client flow and shared callback as its OAuth presets. It uses the supplied scopes when present and otherwise takes scopes from OAuth discovery. Carl binds the client to its discovered issuer. Custom connections with no app configured continue to use automatic OAuth setup.
