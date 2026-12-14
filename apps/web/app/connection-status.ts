export const connectionStatus = {
  pending: "Waiting for sign-in",
  active: "Connected",
  needs_auth: "Needs reconnecting",
  disabled: "Turned off",
  failed: "Connection failed",
};

export const connectionTone = {
  pending: "warn",
  active: "ok",
  needs_auth: "warn",
  disabled: "",
  failed: "danger",
} as const;
