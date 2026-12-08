import { useState } from 'react';
import { api } from '../lib/api';
import { useInfo } from '../lib/info';
import { useSession } from '../lib/session';
import { uuid } from '../lib/uuid';
import { Confirm, useToast } from './ui';

/**
 * Practice system only: adds another round of made-up OGs ready to dispatch (from godowns, a company plant and an
 * amanat warehouse; Pohnch and X; credit and cash), with BG-backed company orders behind them.
 */
export function AddPracticeOgs({ onDone, primary }: { onDone?: () => void; primary?: boolean }) {
  const info = useInfo();
  const { can } = useSession();
  const toast = useToast();
  const [ask, setAsk] = useState(false);
  if (!info?.trial || !can('users.manage', 'og.approve')) return null;
  return (
    <>
      <button className={`btn${primary ? ' btn-primary' : ''}`} onClick={() => setAsk(true)}>Add practice OGs</button>
      {ask && (
        <Confirm
          title="Add practice OGs?"
          body="Adds about 15 made-up OGs (13 ready to dispatch, 2 waiting for approval) from the godowns, the Engro plant and the amanat warehouse, plus company orders on the practice BGs that bring the stock in. Nothing already entered is changed."
          confirmLabel="Add practice OGs"
          onClose={() => setAsk(false)}
          onConfirm={async () => {
            const r = await api.post('/api/trial/practice-ogs', {}, uuid());
            toast(`${r.ogs.length} practice OGs added (${r.ogs[0] ?? ''} to ${r.ogs.at(-1) ?? ''})`);
            onDone?.();
          }}
        />
      )}
    </>
  );
}
