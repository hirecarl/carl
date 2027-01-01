import { brandLimits } from "@carl/core";
import type { ConnectionsBinding } from "../src/connections-binding.js";
import { Panel, SaveButton, SettingsForm } from "./dashboard-ui.js";

type Settings = Awaited<ReturnType<ConnectionsBinding["settings"]>>;
type Brand = NonNullable<Extract<Settings, { role: "admin" | "member" }>["brand"]>;

/** Admins only: the logo, colours, font and tone Carl uses for the files he makes. */
export function BrandPanel({
  brand,
  team,
}: {
  readonly brand: Brand;
  readonly team: string | undefined;
}) {
  return (
    <Panel
      id="brand-kit"
      title="Brand kit"
      help="Carl uses this for the documents, slides, PDFs and charts he makes, and mentions the colours and tone when he makes images. Members can ask for a file without it."
    >
      <div className="panel-body">
        <SettingsForm key={JSON.stringify(brand)} team={team} kind="brand-kit" upload>
          {brand.logo && (
            <>
              <img className="brand-logo" src={brand.logo} alt="Saved logo" />
              <label className="check">
                <input type="checkbox" name="removeLogo" value="yes" />
                Remove the logo
              </label>
            </>
          )}
          <label className="labelled">
            {brand.logo ? "Replace the logo" : "Logo"}
            <input className="field" type="file" name="logo" accept="image/png,image/jpeg" />
          </label>
          <p className="fine">PNG or JPEG, up to {brandLimits.logoBytes / 1024} KB.</p>
          <label className="labelled">
            Colours
            <input
              className="field"
              name="colors"
              defaultValue={brand.colors}
              maxLength={100}
              placeholder="#0a2540, #ff5500"
            />
          </label>
          <p className="fine">Up to {brandLimits.colors} hex codes, the main colour first.</p>
          <label className="labelled">
            Font name
            <input
              className="field"
              name="font"
              defaultValue={brand.font}
              maxLength={brandLimits.font}
              placeholder="Inter"
            />
          </label>
          <p className="fine">
            Used in Word and PowerPoint files. PDFs and charts use Carl's own font.
          </p>
          <label className="labelled">
            Tone
            <textarea
              className="field"
              name="tone"
              rows={3}
              defaultValue={brand.tone}
              maxLength={brandLimits.tone}
              placeholder="Plain and direct. No exclamation marks."
            />
          </label>
          <SaveButton />
        </SettingsForm>
      </div>
    </Panel>
  );
}
