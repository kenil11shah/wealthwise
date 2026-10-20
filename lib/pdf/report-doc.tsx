import path from 'node:path';
import React from 'react';
import { Document, Font, Page, StyleSheet, Text, View } from '@react-pdf/renderer';
import type { ReportData } from '../services/reports';
import { inr } from '../format';

let registered = false;
function fonts() {
  if (registered) return;
  const dir = path.join(process.cwd(), 'lib', 'fonts');
  Font.register({ family: 'DejaVu', fonts: [{ src: path.join(dir, 'DejaVuSans.ttf') }, { src: path.join(dir, 'DejaVuSans-Bold.ttf'), fontWeight: 'bold' }] });
  Font.registerHyphenationCallback((w) => [w]);
  registered = true;
}

const teal = '#0f766e';
const s = StyleSheet.create({
  page: { fontFamily: 'DejaVu', fontSize: 10, padding: 36, color: '#0f172a' },
  brand: { fontSize: 10, color: teal, fontWeight: 'bold', letterSpacing: 1 },
  h1: { fontSize: 22, fontWeight: 'bold', marginTop: 4 },
  sub: { color: '#64748b', marginTop: 2 },
  h2: { fontSize: 12, fontWeight: 'bold', marginTop: 18, marginBottom: 8, color: teal },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 14 },
  card: { width: '31.5%', border: '1pt solid #e2e8f0', borderRadius: 6, padding: 8 },
  cardLabel: { fontSize: 8, color: '#64748b', textTransform: 'uppercase' },
  cardValue: { fontSize: 15, fontWeight: 'bold', marginTop: 3 },
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: 5 },
  barTrack: { flexGrow: 1, height: 8, backgroundColor: '#f1f5f9', borderRadius: 4, marginHorizontal: 8 },
  line: { marginBottom: 5, lineHeight: 1.4 },
  foot: { position: 'absolute', bottom: 24, left: 36, right: 36, fontSize: 8, color: '#94a3b8', flexDirection: 'row', justifyContent: 'space-between' },
});

export function ReportDocument({ d }: { d: ReportData }) {
  fonts();
  const maxCat = Math.max(1, ...d.categories.map((c: any) => c.value));
  const nec = [
    ['Necessary', d.totals.necessary, '#0d9488'],
    ['Neutral', d.totals.neutral, '#d97706'],
    ['Unnecessary', d.totals.unnecessary, '#e11d48'],
  ] as const;
  const change = d.prevTotals.total ? Math.round(((d.totals.total - d.prevTotals.total) / d.prevTotals.total) * 100) : null;
  return (
    <Document title={`Wealthwise report – ${d.label}`} author="Wealthwise">
      <Page size="A4" style={s.page}>
        <Text style={s.brand}>WEALTHWISE · MONTHLY REPORT</Text>
        <Text style={s.h1}>{d.label}</Text>
        <Text style={s.sub}>Prepared for {d.name}{d.isCurrent ? ' · month in progress' : ''}</Text>

        <View style={s.grid}>
          {[
            ['Spent', inr(d.totals.total), change != null ? `${change >= 0 ? '+' : ''}${change}% vs last month` : `${d.totals.n} expenses`],
            ['Income', inr(d.income), d.savingsRate != null ? `Savings rate ${d.savingsRate}%` : '—'],
            ['Kept', inr(d.savings), 'income − spend'],
            ['Avoidable', inr(d.totals.avoidable), `Regret score ${d.totals.regret}/100`],
            ['Weekly targets', `${d.weeks.hit}/${d.weeks.total}`, `${inr(d.weeks.saved)} saved`],
            ['Coins earned', String(d.coinsEarned), `${d.badges.length} badge(s)`],
          ].map(([l, v, sub]) => (
            <View key={l} style={s.card}>
              <Text style={s.cardLabel}>{l}</Text>
              <Text style={s.cardValue}>{v}</Text>
              <Text style={{ fontSize: 8, color: '#64748b', marginTop: 2 }}>{sub}</Text>
            </View>
          ))}
        </View>

        {d.summary && (
          <>
            <Text style={s.h2}>Summary</Text>
            {d.summary.map((l, i) => (
              <Text key={i} style={s.line}>• {l.replace(/\*\*/g, '')}</Text>
            ))}
          </>
        )}

        <Text style={s.h2}>Where it went</Text>
        {d.categories.slice(0, 10).map((c: any) => (
          <View key={c.label} style={s.row}>
            <Text style={{ width: 150 }}>{c.label}</Text>
            <View style={s.barTrack}>
              <View style={{ width: `${(c.value / maxCat) * 100}%`, height: 8, backgroundColor: c.colour || teal, borderRadius: 4 }} />
            </View>
            <Text style={{ width: 70, textAlign: 'right' }}>{inr(c.value)}</Text>
          </View>
        ))}

        <Text style={s.h2}>Necessity split</Text>
        <View style={{ flexDirection: 'row', height: 14, borderRadius: 4, overflow: 'hidden' }}>
          {nec.map(([l, v, col]) => (
            <View key={l} style={{ width: `${d.totals.total ? (v / d.totals.total) * 100 : 0}%`, backgroundColor: col }} />
          ))}
        </View>
        <View style={{ flexDirection: 'row', gap: 14, marginTop: 6 }}>
          {nec.map(([l, v, col]) => (
            <Text key={l} style={{ color: col }}>{l}: {inr(v)}</Text>
          ))}
        </View>

        {d.budgets.total > 0 && (
          <>
            <Text style={s.h2}>Budgets · {d.budgets.kept} of {d.budgets.total} kept</Text>
            {d.budgets.items.map((b: any) => (
              <Text key={b.category} style={s.line}>
                {b.spent <= b.limit_inr ? '✓' : '✗'} {b.category}: {inr(b.spent)} of {inr(b.limit_inr)} ({Math.round(b.pct)}%)
              </Text>
            ))}
          </>
        )}

        {(d.goals.length > 0 || d.badges.length > 0) && (
          <>
            <Text style={s.h2}>Goals & achievements</Text>
            {d.goals.map((g: any) => (
              <Text key={g.name} style={s.line}>
                {g.status === 'completed' ? 'Completed' : 'In progress'} — {g.name}: {inr(g.saved_inr)} of {inr(g.target_inr)}
              </Text>
            ))}
            {d.badges.length > 0 && <Text style={s.line}>Badges earned: {d.badges.map((b: any) => b.name).join(', ')}</Text>}
          </>
        )}

        <View style={s.foot} fixed>
          <Text>Wealthwise gives spending insights, not investment, tax or financial advice.</Text>
          <Text render={({ pageNumber, totalPages }) => `${pageNumber}/${totalPages}`} />
        </View>
      </Page>
    </Document>
  );
}
