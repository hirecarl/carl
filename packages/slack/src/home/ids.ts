/** Interaction identifiers. Every App Home action and modal starts with `home:`. */
export const HOME_ACTIONS = Object.freeze({
  selectModel: "home:model:select",
  selectAiMode: "home:ai-mode:select",
  openKey: "home:key:open",
  removeKey: "home:key:remove",
  openLimit: "home:limit:open",
  openDefaultLimit: "home:default-limit:open",
  deleteMemory: "home:memory:delete",
  learningChannels: "home:learning:channels",
  openInstructions: "home:instructions:open",
  openAutoTopUp: "home:auto-top-up:open",
  openAccess: "home:access:open",
  openBrand: "home:brand:open",
  /** A link button. Slack still sends the click, which needs no handling. */
  addCredits: "home:auto-top-up:credits",
  manageConnections: "home:connections:web",
  openOwnOAuthApp: "home:connections:oauth-app",
});

/** A member's own buttons, so they don't go through the admins-only `home:` route. */
export const SCHEDULE_ACTIONS = Object.freeze({
  pause: "myschedules:pause",
  resume: "myschedules:resume",
});

export const HOME_MODALS = Object.freeze({
  key: "home:key:submit",
  limit: "home:limit:submit",
  defaultLimit: "home:default-limit:submit",
  autoTopUp: "home:auto-top-up:submit",
  /** Asked after a key is saved on Carl's AI: switch to the workspace's own key now. */
  switchToOwn: "home:switch-own:submit",
  instructions: "home:instructions:submit",
  access: "home:access:submit",
  brand: "home:brand:submit",
  ownOAuthApp: "home:connections:oauth-app:submit",
});

/** Block and action ids of modal inputs, as they appear in `view.state.values`. */
export const HOME_INPUTS = Object.freeze({
  key: "key",
  provider: "provider",
  member: "member",
  amount: "amount",
  enabled: "enabled",
  threshold: "threshold",
  monthlyCap: "monthlyCap",
  instructions: "instructions",
  access: "access",
  chosen: "chosen_members",
  brandColors: "brand_colors",
  brandFont: "brand_font",
  brandTone: "brand_tone",
  mcpUrl: "mcp_url",
  mcpVisibility: "mcp_visibility",
  clientId: "client_id",
  clientSecret: "client_secret",
  scopes: "scopes",
});
