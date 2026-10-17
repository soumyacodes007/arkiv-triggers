"use client";

type Props = {
  /** The exact fields the rule will carry on Arkiv (already truncated where they are long). */
  publicFields: { label: string; value: string }[];
  /** What never goes on Arkiv, and where it lives instead. */
  privateItems: string[];
};

export function PrivacyPanel({ publicFields, privateItems }: Props) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="brut p-4 space-y-3">
        <div className="flex items-center gap-2">
          <span className="pill bg-yellow">Public</span>
          <h3 className="font-bold uppercase">Goes on Arkiv</h3>
        </div>
        <dl className="space-y-2 text-sm">
          {publicFields.map((f) => (
            <div key={f.label} className="grid grid-cols-[7rem_1fr] gap-2">
              <dt className="font-bold">{f.label}</dt>
              <dd className="break-all font-mono">{f.value}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="brut p-4 space-y-3 bg-cyan/30">
        <div className="flex items-center gap-2">
          <span className="pill bg-white">Private</span>
          <h3 className="font-bold uppercase">Never leaves your control</h3>
        </div>
        <ul className="list-disc space-y-2 pl-5 text-sm">
          {privateItems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
