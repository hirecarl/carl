import { formatUsd } from "@carl/core";
import { modelName, modelOptionValue } from "@carl/slack";
import type { KeyProvider, ModelKeysHome } from "@carl/slack";
import { Check } from "lucide-react";
import {
  Badge,
  Confirm,
  Notice,
  PageTitle,
  SaveButton,
  Setting,
  SettingsForm,
  TeamField,
  Toast,
  askAdmin,
} from "../dashboard-ui.js";
import type { Route } from "./+types/model.js";

export { action, modelLoader as loader } from "../settings-route.js";

const names: Record<KeyProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  openrouter: "OpenRouter",
};

const modes = [
  {
    value: "credits",
    label: "Carl credits",
    help: "Carl pays the provider and takes it from your credits.",
  },
  {
    value: "own",
    label: "Your own key",
    help: "Your provider bills you for AI usage directly.",
  },
] as const;

function ProviderKeys({
  keys,
  team,
}: {
  readonly keys: ModelKeysHome;
  readonly team: string | undefined;
}) {
  return (
    <div className="panel">
      {keys.providers.map(({ provider, status }) => {
        const saved = status === "stored";
        const label = `${names[provider]} key`;
        return (
          <Setting
            key={provider}
            id={`key-${provider}`}
            label={label}
            status={
              saved ? (
                <Badge tone="ok">
                  <Check size={13} aria-hidden="true" />
                  Saved
                </Badge>
              ) : (
                <Badge>Not set</Badge>
              )
            }
          >
            {keys.storage ? (
              <SettingsForm team={team} kind="save-key" className="inline-form" once>
                <input type="hidden" name="provider" value={provider} />
                <input
                  className="field"
                  aria-label={label}
                  name="key"
                  type="password"
                  autoComplete="off"
                  placeholder={saved ? "Paste a new key to replace it" : "Paste a key"}
                  required
                  maxLength={512}
                />
                <SaveButton>{saved ? "Replace" : "Save"}</SaveButton>
              </SettingsForm>
            ) : (
              <p className="fine">
                Key storage is unavailable. Ask whoever runs Carl to enable it.
              </p>
            )}
            {provider === "openrouter" && keys.storage && (
              <form method="post" action="/app/model/openrouter/start" className="form">
                <TeamField team={team} />
                <button type="submit" className="btn">
                  Sign in with OpenRouter
                </button>
              </form>
            )}
            {saved && keys.storage && (
              <SettingsForm team={team} kind="remove-key">
                <input type="hidden" name="provider" value={provider} />
                <Confirm label="Remove key" message={`Remove the saved ${label}?`} />
              </SettingsForm>
            )}
          </Setting>
        );
      })}
    </div>
  );
}

type Settings = NonNullable<Route.ComponentProps["loaderData"]["settings"]>;

function DefaultModel({
  model,
  team,
}: {
  readonly model: Settings["model"];
  readonly team: string | undefined;
}) {
  const current = modelOptionValue(model.current);
  if (!model.options?.length) {
    return (
      <p>
        {modelName(model.current)} <span className="fine">via {model.current.provider}</span>
      </p>
    );
  }
  return (
    <SettingsForm key={current} team={team} kind="model" className="inline-form">
      <select className="field" name="value" aria-label="Default model" defaultValue={current}>
        {!model.options.some((option) => modelOptionValue(option) === current) && (
          <option value={current} disabled>
            {modelName(model.current)} (current)
          </option>
        )}
        {model.options.map((option) => (
          <option value={modelOptionValue(option)} key={modelOptionValue(option)}>
            {modelName(option)} · {option.provider}
            {option.price &&
              ` · ${formatUsd(option.price.input)} in / ${formatUsd(option.price.output)} out`}
          </option>
        ))}
      </select>
      <SaveButton />
    </SettingsForm>
  );
}

export default function Model({ loaderData, actionData }: Route.ComponentProps) {
  const { team, settings, notice, openRouter } = loaderData;
  const admin = settings?.role === "admin";
  const mode = settings?.aiMode?.mode;
  return (
    <>
      <PageTitle title="Model and keys">
        Choose the default model and how this workspace pays for AI.
      </PageTitle>
      <Notice>{notice}</Notice>
      {settings && !admin && <p className="fine">{askAdmin}</p>}
      {settings && (
        <div className="panel">
          <Setting
            id="default-model"
            label="Default model"
            help="Prices are per million tokens in Carl credits mode."
          >
            <DefaultModel model={settings.model} team={team} />
          </Setting>
          {mode && (
            <Setting id="ai-mode" label="AI mode" help="Who pays the model provider.">
              {admin ? (
                <SettingsForm key={mode} team={team} kind="mode">
                  <fieldset className="choices" aria-labelledby="ai-mode">
                    {modes.map(({ value, label, help }) => (
                      <label key={value} className="choice">
                        <input
                          type="radio"
                          name="mode"
                          value={value}
                          defaultChecked={mode === value}
                        />
                        {label}
                        <span className="fine">{help}</span>
                      </label>
                    ))}
                  </fieldset>
                  <SaveButton />
                </SettingsForm>
              ) : (
                <p>{modes.find(({ value }) => value === mode)?.label}</p>
              )}
            </Setting>
          )}
        </div>
      )}
      {admin && settings.modelKeys && (
        <>
          <div className="section-head">
            <div>
              <h2>Provider keys</h2>
              <p className="fine">
                Used when AI mode is your own key. A saved key is never shown again.
              </p>
            </div>
          </div>
          <ProviderKeys keys={settings.modelKeys} team={team} />
        </>
      )}
      <Toast result={actionData ?? openRouter} />
    </>
  );
}
