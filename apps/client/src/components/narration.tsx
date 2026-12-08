import { useEffect, useState } from 'react';
import { api } from '../lib/api';

let cache: Promise<{ short_word: string; description: string; active: boolean }[]> | null = null;

/**
 * A narration box that offers the ready-made narrations (EduSoft "voucher remarks"): pick one from the list,
 * or type its short word and leave the box to have it filled in.
 */
export function NarrationInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const [remarks, setRemarks] = useState<{ short_word: string; description: string }[]>([]);
  useEffect(() => {
    cache ??= api.get('/api/voucher-remarks').catch(() => []);
    void cache.then((r) => setRemarks(r.filter((x) => x.active)));
  }, []);
  return (
    <>
      <input className="input" list="voucher-remarks" value={value} placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => {
          const hit = remarks.find((r) => r.short_word.toLowerCase() === value.trim().toLowerCase());
          if (hit) onChange(hit.description);
        }} />
      <datalist id="voucher-remarks">
        {remarks.map((r) => <option key={r.short_word} value={r.description}>{r.short_word}</option>)}
      </datalist>
    </>
  );
}
