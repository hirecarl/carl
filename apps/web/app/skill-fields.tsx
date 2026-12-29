import { skillLimits } from "@carl/core";

/** The two fields every skill has, for a new skill and for editing one. */
export function SkillFields({
  description,
  instructions,
}: {
  readonly description?: string;
  readonly instructions?: string;
}) {
  return (
    <>
      <label className="labelled">
        When to use it
        <textarea
          className="field"
          name="description"
          rows={2}
          maxLength={skillLimits.description}
          required
          defaultValue={description}
          placeholder="Writes the weekly report. Use for status updates and summaries of the week."
        />
        <span className="fine">
          Carl always sees the first {skillLimits.catalogDescription} characters, and picks the
          skill by them.
        </span>
      </label>
      <label className="labelled">
        Instructions
        <textarea
          className="field"
          name="instructions"
          rows={16}
          maxLength={skillLimits.fileBytes}
          required
          defaultValue={instructions}
          placeholder="Write the steps, the format you want and what to avoid."
        />
      </label>
    </>
  );
}
