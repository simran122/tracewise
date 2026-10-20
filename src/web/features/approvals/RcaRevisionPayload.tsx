import type { ReactElement } from "react";
import { type RcaHeadline, rcaHeadline, rcaRevisionInputSchema } from "../../../shared/schemas/rca.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";

/** The headline facts the compact diff compares, in reading order (lookup list). */
const FIELDS: readonly { readonly key: keyof RcaHeadline; readonly label: string }[] = [
  { key: "title", label: "Title" },
  { key: "rootCause", label: "Root cause" },
  { key: "confidence", label: "Confidence" },
  { key: "fixes", label: "Fixes" },
];

const text = (value: RcaHeadline[keyof RcaHeadline]): string =>
  Array.isArray(value) ? value.join("; ") || "none" : value;

/** The Lead's RCA revision: what changed, then a compact before → after of the headline facts that differ. */
export const RcaRevisionPayload = ({
  input,
}: {
  readonly input: Readonly<Record<string, unknown>>;
}): ReactElement => {
  const parsed = rcaRevisionInputSchema.safeParse(input);
  if (!parsed.success) return <CodeBlock code={JSON.stringify(input, null, 2)} label="Exact input" />;
  const { whatChanged, before, revised } = parsed.data;
  const after = rcaHeadline(revised);
  const changed = FIELDS.filter((field) => text(before[field.key]) !== text(after[field.key]));
  return (
    <div className="stack">
      <ul className="revision-changes">
        {whatChanged.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {changed.length > 0 ? (
        <dl className="revision-diff">
          {changed.map((field) => (
            <div key={field.key} className="revision-row">
              <dt>{field.label}</dt>
              <dd>
                <del>{text(before[field.key])}</del>
                <ins>{text(after[field.key])}</ins>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
};
