import { useState } from 'react';
import type { BulkLocation, BulkRecipient } from '../../src/api/client';

type Props = {
  locations: BulkLocation[];
  selected: ReadonlyMap<string, string>;
  onSelect: (people: BulkRecipient[], checked: boolean) => void;
};

export default function RecipientTree({ locations, selected, onSelect }: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const hasRecipients = locations.some(place => place.people.some(p => p.eligibility === 'eligible'));
  function toggleLocation(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <section aria-labelledby="bulk-recipients" className="min-w-0 rounded-lg border border-slate-200 bg-white p-5">
      <h2 id="bulk-recipients" className="text-lg font-semibold">宛先</h2>
      <p className="mt-1 text-sm text-slate-600">教室にチェックを入れると、その教室で送信対象となる生徒を全員選択できます。生徒ごとに選ぶには、教室名を押してください。</p>
      {locations.length > 0 && !hasRecipients && (
        <p className="mt-4 text-sm text-slate-700">選択できる宛先はありません。</p>
      )}
      {locations.length === 0 ? <p className="mt-5 text-sm text-slate-600">選択できる教室はありません。</p> : (
        <ul className="mt-4 divide-y border-y border-slate-200">
          {locations.map(({ id, name, people }) => {
            const eligible = people.filter(p => p.eligibility === 'eligible');
            const count = eligible.filter(p => selected.has(p.id)).length;
            const open = expanded.has(id);
            return (
              <li key={id}>
                <div className="flex items-center gap-3">
                  <input type="checkbox" aria-label={`${name}の送信対象者を全員選択`} disabled={!eligible.length}
                    checked={eligible.length > 0 && count === eligible.length}
                    ref={(box) => { if (box) box.indeterminate = count > 0 && count < eligible.length; }}
                    onChange={(e) => onSelect(eligible, e.target.checked)}
                    className="size-4 shrink-0 accent-emerald-700" />
                  <button type="button" aria-expanded={open} onClick={() => toggleLocation(id)}
                    className="flex flex-1 items-center gap-2 py-3 text-left font-medium">
                    <span aria-hidden className="w-3 text-xs text-slate-500">{open ? '▾' : '▸'}</span>{name}
                  </button>
                  <span className="shrink-0 text-sm tabular-nums text-slate-500">{eligible.length}人中{count}人を選択</span>
                </div>
                {open && (
                  <ul className="mb-2 ml-7 border-l border-slate-200 pl-4 text-sm">
                    {people.map((person) => (
                      <li key={person.id}>
                        <label className="flex items-center gap-3 py-2">
                          <input type="checkbox" disabled={person.eligibility !== 'eligible'} checked={selected.has(person.id)}
                            onChange={(e) => onSelect([person], e.target.checked)} className="size-4 accent-emerald-700" />
                          {person.name}
                          {person.eligibility !== 'eligible' && <span className="text-slate-600">
                            {person.eligibility === 'opted_out' ? '一斉メールの配信停止済み'
                              : person.eligibility === 'invalid_address' ? 'メールアドレスが無効です' : '送信対象かどうかを確認できません'}
                          </span>}
                        </label>
                      </li>
                    ))}
                    {people.length === 0 && <li className="py-2 text-slate-500">選択できる生徒はいません</li>}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
