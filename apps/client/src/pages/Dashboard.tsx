import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { bags, d, rs, rsShort, tons } from '../lib/format';
import { toP } from '../lib/money';
import { useSession } from '../lib/session';
import { ErrorBox, Kpi, Loading, PageHead, Panel, useApi } from '../components/ui';

const num = (v: string | null) => (v === null || v === undefined || Number(v) === 0 ? '—' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 }));
const PERIOD_LABEL: Record<string, string> = { today: 'Today vs yesterday', week: 'This week vs last week', month: 'This month vs last month', year: 'This year (July–June) vs last year' };
const t = (v: string | null) => `${num(v) === '—' ? '0' : num(v)} t`;

export function Dashboard() {
  const { me, can } = useSession();
  const { data, error, loading, reload } = useApi(() => api.get('/api/dashboard'), []);
  const payables = useApi(() => (can('purchase.read') ? api.get('/api/purchases/payables') : Promise.resolve(null)), []);
  const fin = useApi(() => (can('finance.read') ? api.get('/api/finance/overview') : Promise.resolve(null)), []);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const x = data!;
  const pend = x.pendingApprovals;
  const pendingTotal = pend.ogs + pend.journals + pend.adjustments + pend.reversals;
  const maxDay = Math.max(1, ...x.daily.map((p: { bags: number }) => p.bags));
  const ageTotal = x.ageing.reduce((s: number, a: { amount: string }) => s + Number(a.amount), 0);
  const ageColors: Record<string, string> = { '0-15': 'var(--a300)', '16-30': 'var(--a500)', '31-60': 'var(--a800)', '60+': 'var(--red)' };
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', hour: 'numeric', hour12: false }).format(new Date()));
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  return (
    <>
      <PageHead kicker="Overview · all branches" title={`${greet}, ${me!.fullName.split(' ')[0]}`} sub={`Business date ${d(x.asOf)} · figures are live from the ledger`}>
        {pendingTotal > 0 && <Link className="btn btn-primary" to="/approvals">Review approvals · {pendingTotal}</Link>}
      </PageHead>

      <div className="grid4" style={{ marginBottom: 20 }}>
        <Kpi label="Cash & bank" value={rsShort(Number(x.cash) + Number(x.bank))} sub={`Cash ${rs(x.cash)} · banks ${rsShort(x.bank)}`} />
        <Kpi label="Receivables" value={rsShort(x.receivable)} sub={`${x.customersOwing} customers owe · advances held ${rsShort(x.advances)}`} to="/customers" />
        <Kpi label="Overdue" value={rsShort(x.overdue.amount)} sub={`${x.overdue.count} OGs past due date`} warn={x.overdue.count > 0} to="/ogs?view=unpaid" />
        <Kpi label="Stock on hand" value={`${bags(x.stockBags)} bags`} sub={tons(x.stockBags)} to="/stock" />
        <Kpi label="Unpurchased exposure" value={`${bags(x.unpurchased.bags)} bags`} sub={`sold ahead of stock · ${x.unpurchased.ogs} OGs`} warn={x.unpurchased.bags > 0} to="/ogs?view=unpurchased" />
        <Kpi label="Sales this month" value={`${bags(x.salesMtd.bags)} bags`} sub={`${rsShort(x.salesMtd.value)} dispatched`} />
        <Kpi label="Waiting for approval" value={String(pendingTotal)} sub={`${pend.ogs} OGs · ${pend.journals} journals · ${pend.reversals} reversals · ${pend.adjustments} stock`} to="/approvals" />
        {can('reports.read')
          ? <Kpi label="Gross profit" value="By product" sub="sales against the average purchase cost" to="/reports/gross-profit" />
          : <Kpi label="BGs expiring this week" value={rsShort(x.tonnage.bgDueWeek.amount)} sub={`${x.tonnage.bgDueWeek.count} guarantees`} warn={x.tonnage.bgDueWeek.count > 0} />}
      </div>

      {x.periods && (
        <Panel title="Sales against the same stretch before" pad={false}>
          <table className="t">
            <thead><tr><th>Period</th><th className="num">Net sales</th><th className="num">Before</th><th className="num">Change</th><th className="num">Bags</th><th className="num">Bags before</th><th className="num">Collected</th><th className="num">Collected before</th></tr></thead>
            <tbody>{x.periods.map((p: any) => {
              const cur = Number(p.value), prev = Number(p.prevValue);
              const ch = prev ? Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10 : null;
              return (
                <tr key={p.period}>
                  <td>{PERIOD_LABEL[p.period]}</td>
                  <td className="num">{rsShort(p.value)}</td><td className="num muted">{rsShort(p.prevValue)}</td>
                  <td className="num" style={ch === null ? undefined : { color: ch >= 0 ? 'var(--green-tx, #1a7f37)' : 'var(--red-tx)' }}>{ch === null ? '—' : `${ch >= 0 ? '+' : ''}${ch}%`}</td>
                  <td className="num">{bags(p.bags)}</td><td className="num muted">{bags(p.prevBags)}</td>
                  <td className="num">{rsShort(p.collected)}</td><td className="num muted">{rsShort(p.prevCollected)}</td>
                </tr>
              );
            })}</tbody>
          </table>
        </Panel>
      )}

      <div className="grid4" style={{ margin: '20px 0' }}>
        {x.chequesInHand && <Kpi label="Cheques in hand" value={rsShort(x.chequesInHand.amount)} sub={`${x.chequesInHand.count} not yet cleared · security ${rsShort(x.chequesInHand.securityAmount)}`} to={can('receipt.read') ? '/cheques' : undefined} />}
        {x.cashInTransit && <Kpi label="Cash in transit to bank" value={rsShort(x.cashInTransit.amount)} sub={`${x.cashInTransit.count} deposit(s) not confirmed`} warn={x.cashInTransit.count > 0} to={can('voucher.create') ? '/cash-deposits' : undefined} />}
        {x.fbr && x.fbr.mode !== 'off' && <Kpi label="FBR: not yet reported" value={String(x.fbr.unsent)} sub={x.fbr.mode === 'practice' ? 'practice mode' : 'sale invoices'} warn={x.fbr.unsent > 0} to={can('fbr.read') ? '/fbr' : undefined} />}
        {can('ledger.read') && <Kpi label="Books health" value="Check" sub="sub-ledgers against the general ledger" to="/reports/books-health" />}
      </div>

      {(x.topProducts?.length > 0 || x.lowStock?.length > 0) && (
        <div className="grid2" style={{ marginBottom: 20 }}>
          <Panel title="Top 5 products this month" pad={false}>
            {!x.topProducts.length ? <div className="small muted" style={{ padding: 12 }}>No dispatches this month.</div> : (
              <table className="t"><tbody>{x.topProducts.map((p: any, i: number) => (
                <tr key={p.id}><td>{i + 1}. {p.name_en}</td><td className="num">{bags(p.bags)} bags</td><td className="num">{rsShort(p.value)}</td></tr>
              ))}</tbody></table>
            )}
          </Panel>
          <Panel title="Running low (under 7 days of sales)" pad={false}>
            {!x.lowStock.length ? <div className="small muted" style={{ padding: 12 }}>Nothing running low.</div> : (
              <table className="t"><thead><tr><th>Product</th><th className="num">On hand</th><th className="num">Sold a day</th><th className="num">Days left</th></tr></thead>
                <tbody>{x.lowStock.map((p: any) => (
                  <tr key={p.id}><td>{p.name_en}</td><td className="num">{bags(p.on_hand)}</td><td className="num">{Number(p.per_day)}</td><td className="num" style={{ color: 'var(--red-tx)' }}>{p.days_left ?? 0}</td></tr>
                ))}</tbody></table>
            )}
          </Panel>
        </div>
      )}

      <div className="grid4" style={{ marginBottom: 20 }}>
        <Kpi label="Booked today" value={t(x.tonnage.booked.todayTons)} sub={`${rsShort(x.tonnage.booked.todayValue)} on approved OGs`} to="/ogs" />
        <Kpi label="Booked this month" value={t(x.tonnage.booked.mtdTons)} sub={`${rsShort(x.tonnage.booked.mtdValue)} · of which sold before purchase ${t(x.tonnage.unpurchased.mtdTons)}`} />
        <Kpi label="Company orders over 30 days" value={t(x.tonnage.oldOrders.tons)} sub={`still to lift on ${x.tonnage.oldOrders.orders} orders`} warn={x.tonnage.oldOrders.orders > 0} to={can('reports.read') ? '/reports/pending-orders' : undefined} />
        <Kpi label="BGs expiring this week" value={rsShort(x.tonnage.bgDueWeek.amount)} sub={`${x.tonnage.bgDueWeek.count} guarantees`} warn={x.tonnage.bgDueWeek.count > 0} to={can('finance.read') ? '/finance/securities' : undefined} />
      </div>

      {x.tonnage.companyOrders.length > 0 && (
        <Panel title="Company orders by product (tons)" pad={false}>
          <table className="t">
            <thead><tr><th>Product</th><th className="num">Today</th><th className="num">Last 30 days</th><th className="num">30 days, still to lift</th><th className="num">Last 12 months</th></tr></thead>
            <tbody>
              {x.tonnage.companyOrders.map((p: any) => (
                <tr key={p.product_id}><td>{p.product_name}</td><td className="num">{num(p.today_tons)}</td><td className="num">{num(p.d30_tons)}</td><td className="num">{num(p.d30_remaining_tons)}</td><td className="num">{num(p.y1_tons)}</td></tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}
      <div style={{ marginBottom: 20 }} />

      {payables.data && (
        <div className="grid4" style={{ marginBottom: 20 }}>
          <Kpi label="Owed to companies" value={rsShort(payables.data.totals.balance)} sub="trade payables, net of advances" to="/purchases" />
          <Kpi label="Company invoices overdue" value={rsShort(payables.data.totals.overdue)} sub="past the due date" warn={toP(payables.data.totals.overdue) > 0n} to="/purchases" />
          <Kpi label="Due to companies in 7 days" value={rsShort(payables.data.totals.due7d)} sub="plan the payments" to="/purchases" />
          {fin.data && <Kpi label="Finance reminders today" value={String(fin.data.alerts.today)} sub={`${fin.data.alerts.urgent} urgent · net liabilities ${rsShort(fin.data.total.netLiabilities)}`} warn={fin.data.alerts.urgent > 0} to="/finance/alerts" />}
        </div>
      )}

      <div className="grid2" style={{ marginBottom: 20 }}>
        <Panel title="Bags dispatched · last 30 days">
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 150 }}>
            {x.daily.map((p: { date: string; bags: number }) => (
              <div key={p.date} title={`${d(p.date)}: ${bags(p.bags)} bags`} style={{ flex: 1, height: `${(p.bags / maxDay) * 100}%`, minHeight: 2, background: p.date === x.asOf ? 'var(--accent)' : 'var(--a800)' }} />
            ))}
          </div>
          <div className="row small muted" style={{ marginTop: 6 }}><span>{d(x.daily[0]?.date)}</span><span className="spacer" /><span>{d(x.asOf)}</span></div>
        </Panel>
        <Panel title="Receivables ageing" actions={<span className="muted small">by OG date, dispatched OGs</span>}>
          {x.ageing.length === 0 ? (
            <div className="muted">Nothing outstanding on dispatched OGs.</div>
          ) : (
            <>
              <div style={{ display: 'flex', height: 18, marginBottom: 12 }}>
                {x.ageing.map((a: { bucket: string; amount: string }) => (
                  <div key={a.bucket} style={{ flex: `${Number(a.amount)} 1 0`, background: ageColors[a.bucket] }} title={`${a.bucket} days: ${rs(a.amount)}`} />
                ))}
              </div>
              <table className="t">
                <tbody>
                  {x.ageing.map((a: { bucket: string; amount: string; count: string }) => (
                    <tr key={a.bucket}>
                      <td><span className="dot" style={{ background: ageColors[a.bucket], borderRadius: 0, marginRight: 8 }} />{a.bucket} days</td>
                      <td className="num">{rs(a.amount)}</td>
                      <td className="num muted">{Math.round((Number(a.amount) / ageTotal) * 100)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </Panel>
      </div>

      <Panel title="Alerts">
        <div className="stack">
          {x.alerts.returnedCheques.map((c: any) => (
            <div key={c.return_no} className="note note-red row">
              <strong>Cheque {c.instrument_no} returned</strong>
              <span>{c.party_name} · {rs(c.amount)} · {d(c.business_date)} · {c.reason}</span>
              <span className="spacer" />
              <Link to={`/customers/${c.party_id}`}>Open customer</Link>
            </div>
          ))}
          {x.alerts.unlockedDays.length > 0 && (
            <div className="note note-amber row">
              <strong>Days not yet closed:</strong> {x.alerts.unlockedDays.map(d).join(', ')}
              <span className="spacer" /><Link to="/days">Go to day close</Link>
            </div>
          )}
          {x.alerts.inactiveCustomers.length > 0 && (
            <div className="note row">
              <strong>{x.alerts.inactiveCustomers.length} customers inactive 45+ days:</strong>
              {x.alerts.inactiveCustomers.slice(0, 5).map((c: any) => `${c.name_en} (${c.days} days)`).join(', ')}
            </div>
          )}
          {x.alerts.returnedCheques.length === 0 && x.alerts.unlockedDays.length === 0 && x.alerts.inactiveCustomers.length === 0 && (
            <div className="muted">No alerts.</div>
          )}
          {can('finance.alerts', 'finance.read') && <div className="note row">Bank guarantee, facility and company due-date reminders are on the finance reminders screen.<span className="spacer" /><Link to="/finance/alerts">Open reminders</Link></div>}
        </div>
      </Panel>
    </>
  );
}
