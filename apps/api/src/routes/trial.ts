import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import { ownerUrl } from '../cli/migrate.js';
import { trialReset } from '../cli/trial.js';
import { addPracticeData } from '../cli/practice.js';
import pg from 'pg';
import { audit } from '../lib/audit.js';
import { forbidden, rule } from '../lib/errors.js';

/** Practice system only: the owner or an admin can wipe everything back to the demo data. */
export async function trialRoutes(app: FastifyInstance) {
  const { config } = app.deps;
  app.post('/reset', { preHandler: requirePerm('users.manage') }, async (req) => {
    if (!config.TRIAL_MODE) throw forbidden('This is not a trial system');
    const { confirm } = z.object({ confirm: z.string() }).parse(req.body);
    if (confirm !== 'RESET') throw rule('Type RESET to confirm');
    const url = ownerUrl();
    if (!url) throw rule('The trial system has no owner database connection configured');
    const log: string[] = [];
    await trialReset(url, (s) => log.push(s));
    req.log.warn({ by: req.user!.username }, 'trial data reset');
    return { ok: true, log };
  });

  // Practice system only: add another round of made-up OGs (and BG-backed company orders behind them)
  // for the logistics team to dispatch, without wiping what they have done so far.
  app.post('/practice-ogs', { preHandler: requirePerm('users.manage', 'og.approve') }, async (req) => {
    if (!config.TRIAL_MODE) throw forbidden('Practice OGs can only be added on the practice system');
    const url = ownerUrl();
    if (!url) throw rule('The trial system has no owner database connection configured');
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('TimeZone', 'Asia/Karachi', true)");
      const r = await addPracticeData(c, app.today());
      await audit(c as never, req.user!.id, 'practice_data', 'database', null, r);
      await c.query('commit');
      req.log.warn({ by: req.user!.username, ogs: r.ogs.length }, 'practice OGs added');
      return r;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      await c.end();
    }
  });
}
