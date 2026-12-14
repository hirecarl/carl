import type { SlackName, SlackNames } from "@carl/slack";
import { Search } from "lucide-react";
import { useState } from "react";
import { z } from "zod";

/** Enough to browse. A bigger workspace narrows the list by typing. */
const SHOWN = 100;
const textInput = z.object({ value: z.string() });

/** Finds people or channels by name and posts their Slack IDs, which survive a rename. */
export function NamePicker({
  field,
  label,
  prefix = "",
  directory,
  chosen = [],
  unlisted = "",
  max = 1,
}: {
  readonly field: string;
  readonly label: string;
  readonly prefix?: string;
  readonly directory: SlackNames;
  readonly chosen?: readonly string[];
  /** Shown for a chosen ID that has no name here. */
  readonly unlisted?: string;
  readonly max?: number;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(chosen));
  const [typed, setTyped] = useState("");
  const { names, partial } = directory;
  const known = new Set(names.map(({ id }) => id));
  const first = new Set(chosen);
  const options: readonly SlackName[] = [
    ...chosen.filter((id) => !known.has(id)).map((id) => ({ id, name: unlisted, detail: id })),
    ...names.filter(({ id }) => first.has(id)),
    ...names.filter(({ id }) => !first.has(id)),
  ];
  const search = typed.trim().replace(/^[#@]/, "").toLowerCase();
  const matches = options.filter(
    ({ id, name, detail = "" }) =>
      picked.has(id) || `${name} ${detail}`.toLowerCase().includes(search),
  );
  // What is picked always stays in view, because only what is on the page gets posted.
  const hidden = matches.length - SHOWN;
  const shown = matches.filter(({ id }, index) => index < SHOWN || picked.has(id));
  const full = max > 1 && picked.size >= max;
  return (
    <fieldset className="names">
      <legend className={max > 1 ? "sr-only" : undefined}>{label}</legend>
      <span className="search">
        <Search size={16} aria-hidden="true" />
        <input
          className="field"
          type="search"
          aria-label={`Search: ${label}`}
          placeholder="Search by name"
          value={typed}
          onChange={(event) => {
            // Searching isn't an edit, so it doesn't light up the save button.
            event.stopPropagation();
            setTyped(textInput.parse(event.currentTarget).value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
        />
      </span>
      <div className="names-list">
        {shown.map(({ id, name, detail }) => (
          <label key={id}>
            <input
              type={max > 1 ? "checkbox" : "radio"}
              name={field}
              value={id}
              required={max === 1}
              checked={picked.has(id)}
              disabled={full && !picked.has(id)}
              onChange={() => {
                const next = new Set(max > 1 ? picked : []);
                if (!next.delete(id)) next.add(id);
                setPicked(next);
              }}
            />
            <span>
              {known.has(id) && prefix}
              {name}
            </span>
            {detail && <span className="fine">{detail}</span>}
          </label>
        ))}
        {!shown.length && <p className="fine">Nothing matches “{typed}”.</p>}
      </div>
      <p className="fine" role="status">
        {max > 1 && `${String(picked.size)} of up to ${String(max)} chosen. `}
        {hidden > 0 && `Type to find ${hidden.toLocaleString("en-US")} more. `}
        {partial &&
          "This workspace has more than fit here. Find the rest in Carl’s Home tab in Slack."}
      </p>
    </fieldset>
  );
}

export function NamesUnavailable() {
  return (
    <p className="fine">
      Couldn’t load names from Slack. Reload in a minute, or use Carl’s Home tab in Slack.
    </p>
  );
}
