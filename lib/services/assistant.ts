// "Ask Wealthwise" (PRD §5.6). Claude Sonnet answers using read-only tools; every number comes from a tool.
// Without an API key, a deterministic intent engine answers using the very same tools.
import { q } from '../db';
import { HttpError } from '../auth';
import { claude, hasClaude, SMART_MODEL, useAiBudget } from '../ai/claude';
import { addMonths, fmtMonth, monthStart, todayIST, addDays, dayOfMonth } from '../dates';
import { inr, NECESSITY_LABELS, PAYMENT_LABELS } from '../format';
import { findAmounts } from '../ai/hinglish';
import { simulateCut } from '../finance/savings';
import { breakdown, periodRange, periodTotals, incomeTotal, type BreakdownBy } from './analytics';
import { budgetOverview, listGoals, listRecurring } from './resources';
import { getForecast } from './forecast';
import { listCategories } from './categories';

const FOOD_DELIVERY = ['swiggy', 'zomato', 'domino', 'eatsure', 'faasos', 'box8', 'behrouz', 'pizza hut', 'kfc', 'mcdonald'];
const CABS = ['ola', 'uber', 'rapido', 'blusmart', 'cab', 'taxi'];

export const CHIPS = [
  'Where did I spend the most this month?',
  'How much did I spend on food delivery this week?',
  'How much of my spending was unnecessary this month?',
  'Am I on track for my savings goal?',
  'Which budget am I closest to crossing?',
  'Compare this month with last month.',
  'What will I probably spend next month?',
  'If I cut Unnecessary spend by half, how much would I save in a year?',
  'Can I afford a ₹15,000 phone next month?',
  'How much did I pay by UPI vs cash this month?',
  'What are my recurring expenses?',
  'Give me 3 tips to save more this week.',
];

// ---------------- tools ----------------
type Json = Record<string, any>;

async function catId(userId: string, name?: string | null) {
  if (!name) return null;
  const cats = await listCategories(userId);
  const n = name.toLowerCase();
  return cats.find((c) => c.name.toLowerCase() === n) || cats.find((c) => c.name.toLowerCase().includes(n) || n.includes(c.name.toLowerCase().split(' ')[0])) || null;
}

export const tools = {
  async get_spend(userId: string, a: Json) {
    const r = periodRange(a.period || 'this_month');
    const where = ['e.user_id=$1', 'e.spent_on between $2 and $3'];
    const params: unknown[] = [userId, r.from, r.to];
    let catLabel: string | null = null;
    if (a.category) {
      const c = await catId(userId, a.category);
      if (c) {
        params.push(c.id);
        where.push(`e.category_id=$${params.length}`);
        catLabel = c.name;
      }
    }
    if (a.necessity) {
      params.push(a.necessity);
      where.push(`e.necessity=$${params.length}::necessity`);
    }
    if (a.payment_mode) {
      params.push(a.payment_mode);
      where.push(`e.payment_mode=$${params.length}::payment_mode`);
    }
    if (a.search) {
      const kws = a.search === 'food_delivery' ? FOOD_DELIVERY : a.search === 'cabs' ? CABS : [String(a.search).toLowerCase()];
      const ors = kws.map((k) => {
        params.push(`%${k}%`);
        return `e.name ilike $${params.length}`;
      });
      where.push(`(${ors.join(' or ')})`);
    }
    const [row] = await q<{ total: number; n: number }>(`select coalesce(sum(e.amount_inr),0) total, count(*)::int n from expenses e where ${where.join(' and ')}`, params);
    return { period: r.label, from: r.from, to: r.to, category: catLabel, necessity: a.necessity ?? null, payment_mode: a.payment_mode ?? null, search: a.search ?? null, total_inr: Math.round(row.total), count: row.n };
  },
  async get_breakdown(userId: string, a: Json) {
    const r = periodRange(a.period || 'this_month');
    const by = (['category', 'necessity', 'payment_mode', 'day'].includes(a.by) ? a.by : 'category') as BreakdownBy;
    const rows = await breakdown(userId, r.from, r.to, by);
    const total = rows.reduce((s: number, x: any) => s + x.value, 0);
    return {
      period: r.label,
      by,
      total_inr: Math.round(total),
      items: rows.filter((x: any) => x.value > 0).slice(0, by === 'day' ? 31 : 12).map((x: any) => ({
        label: by === 'necessity' ? NECESSITY_LABELS[x.label as keyof typeof NECESSITY_LABELS] ?? x.label : by === 'payment_mode' ? PAYMENT_LABELS[x.label as keyof typeof PAYMENT_LABELS] ?? x.label : x.label,
        emoji: x.emoji,
        value_inr: Math.round(x.value),
        share_pct: total ? Math.round((x.value / total) * 100) : 0,
      })),
    };
  },
  async compare_periods(userId: string, a: Json) {
    const ra = periodRange(a.period_a || 'this_month');
    const rb = periodRange(a.period_b || 'last_month');
    const ta = await periodTotals(userId, ra.from, ra.to);
    const tb = await periodTotals(userId, rb.from, rb.to);
    // like-for-like: same number of days into the earlier period
    const days = Math.round((Date.parse(ra.to) - Date.parse(ra.from)) / 86400000);
    const sameTo = addDays(rb.from, days) < rb.to ? addDays(rb.from, days) : rb.to;
    const tbSame = await periodTotals(userId, rb.from, sameTo);
    const ca = await breakdown(userId, ra.from, ra.to, 'category');
    const cb = await breakdown(userId, rb.from, sameTo, 'category');
    const mb = new Map(cb.map((x: any) => [x.label, x.value]));
    const changes = ca
      .map((x: any) => ({ category: x.label, a_inr: Math.round(x.value), b_same_days_inr: Math.round(mb.get(x.label) ?? 0), change_inr: Math.round(x.value - (mb.get(x.label) ?? 0)) }))
      .sort((x: any, y: any) => Math.abs(y.change_inr) - Math.abs(x.change_inr))
      .slice(0, 4);
    return {
      a: { label: ra.label, total_inr: Math.round(ta.total), unnecessary_inr: Math.round(ta.unnecessary), days: days + 1 },
      b: { label: rb.label, total_inr: Math.round(tb.total), same_days_total_inr: Math.round(tbSame.total), unnecessary_same_days_inr: Math.round(tbSame.unnecessary) },
      change_vs_same_days_inr: Math.round(ta.total - tbSame.total),
      change_vs_same_days_pct: tbSame.total ? Math.round(((ta.total - tbSame.total) / tbSame.total) * 100) : null,
      biggest_category_changes: changes,
    };
  },
  async get_budget_status(userId: string, a: Json) {
    const m = a.month && /^\d{4}-\d{2}/.test(a.month) ? monthStart(a.month.slice(0, 7) + '-01') : monthStart(todayIST());
    const b = await budgetOverview(userId, m);
    return {
      month: fmtMonth(m),
      items: b.items.map((i: any) => ({
        category: i.category,
        limit_inr: Math.round(i.limit_inr),
        spent_inr: Math.round(i.spent),
        pct_used: Math.round(i.pct),
        remaining_inr: Math.round(i.remaining),
        projected_month_end_inr: i.projection?.projected ?? null,
        on_pace_to_cross_on: i.projection?.crossDate ?? null,
      })),
    };
  },
  async get_goals(userId: string) {
    const g = await listGoals(userId);
    return {
      goals: g.map((x: any) => ({ name: x.name, target_inr: x.target_inr, saved_inr: x.saved_inr, pct: Math.round(x.pct), deadline: x.deadline, status: x.status, weeks_left: x.weeksLeft, needed_per_week_inr: x.neededPerWeek })),
    };
  },
  async get_forecast(userId: string, a: Json) {
    const m = a.month && /^\d{4}-\d{2}/.test(a.month) ? monthStart(a.month.slice(0, 7) + '-01') : addMonths(monthStart(todayIST()), 1);
    const f = await getForecast(userId, m);
    return {
      month: f.monthLabel,
      predicted_total_inr: f.total.predicted,
      likely_low_inr: f.total.low,
      likely_high_inr: f.total.high,
      method: f.method,
      top_categories: f.categories.slice(0, 6).map((c: any) => ({ category: c.category, predicted_inr: c.predicted, low_inr: c.low, high_inr: c.high })),
      drivers: f.drivers,
      festivals: f.festivals,
    };
  },
  async get_recurring(userId: string) {
    const r = await listRecurring(userId);
    return {
      monthly_total_inr: r.monthlyTotal,
      rules: r.rules.filter((x: any) => x.active).map((x: any) => ({ name: x.name, amount_inr: x.amount_inr, frequency: x.frequency, category: x.category, next_run: x.next_run })),
    };
  },
  async simulate_cut(userId: string, a: Json) {
    const today = todayIST();
    const from = addDays(today, -27);
    const target = String(a.target || 'unnecessary');
    const pct = Math.max(1, Math.min(100, Number(a.pct) || 50));
    let base: { total: number };
    let label = target;
    if (['unnecessary', 'neutral', 'necessary'].includes(target.toLowerCase())) {
      [base] = await q(`select coalesce(sum(amount_inr),0) total from expenses where user_id=$1 and spent_on between $2 and $3 and necessity=$4::necessity`, [userId, from, today, target.toLowerCase()]);
      label = `${NECESSITY_LABELS[target.toLowerCase() as 'unnecessary']} spend`;
    } else if (target.toLowerCase().includes('delivery')) {
      const r = await tools.get_spend(userId, { period: 'last_30_days', search: 'food_delivery' });
      base = { total: r.total_inr * (28 / 30) };
      label = 'food delivery';
    } else {
      const c = await catId(userId, target);
      [base] = await q(`select coalesce(sum(amount_inr),0) total from expenses where user_id=$1 and spent_on between $2 and $3 and category_id=$4`, [userId, from, today, c?.id ?? null]);
      label = c?.name ?? target;
    }
    const weekly = base.total / 4;
    const s = simulateCut(weekly, pct);
    return { target: label, cut_pct: pct, current_weekly_inr: Math.round(weekly), saves_per_week_inr: s.week, saves_per_month_inr: s.month, saves_per_year_inr: s.year, based_on: 'your last 4 weeks' };
  },
  async check_affordability(userId: string, a: Json) {
    const amount = Number(a.amount) || 0;
    const m = a.month && /^\d{4}-\d{2}/.test(a.month) ? monthStart(a.month.slice(0, 7) + '-01') : addMonths(monthStart(todayIST()), 1);
    const f = await getForecast(userId, m);
    const today = todayIST();
    const inc3 = await incomeTotal(userId, addMonths(monthStart(today), -3), addDays(monthStart(today), -1));
    const [p] = await q<any>(`select monthly_income from profiles where id=$1`, [userId]);
    const income = inc3 > 0 ? Math.round(inc3 / 3) : Math.round(p?.monthly_income || 0);
    const goals = await listGoals(userId);
    const goalNeeds = Math.round(goals.filter((g: any) => g.status === 'active' && g.neededPerWeek).reduce((s: number, g: any) => s + g.neededPerWeek * 4.35, 0));
    const headroom = income - f.total.predicted - goalNeeds;
    const headroomHigh = income - f.total.high - goalNeeds;
    let verdict: 'yes' | 'tight' | 'no';
    if (!income) verdict = 'tight';
    else if (amount <= headroomHigh) verdict = 'yes';
    else if (amount <= headroom) verdict = 'tight';
    else verdict = 'no';
    return {
      amount_inr: amount,
      month: f.monthLabel,
      expected_income_inr: income,
      forecast_spend_inr: f.total.predicted,
      forecast_spend_high_inr: f.total.high,
      goal_contributions_needed_inr: goalNeeds,
      headroom_inr: headroom,
      verdict,
      reasons: [
        income ? `Expected income about ${inr(income)} (average of recent months)` : 'No income recorded — add income for a better answer',
        `Forecast spend ${inr(f.total.predicted)} (up to ${inr(f.total.high)})`,
        goalNeeds ? `Goal savings needed ${inr(goalNeeds)} a month` : 'No goal contributions due',
      ],
    };
  },
};

export type ToolName = keyof typeof tools;

const TOOL_DEFS = [
  {
    name: 'get_spend',
    description: 'Total ₹ spent and number of expenses for a period, optionally filtered. Use search="food_delivery" for Swiggy/Zomato-style orders, "cabs" for Ola/Uber/Rapido.',
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string', description: 'today | yesterday | this_week | last_week | last_7_days | this_month | last_month | last_30_days | last_3_months | this_year | YYYY-MM' },
        category: { type: 'string' },
        necessity: { type: 'string', enum: ['necessary', 'neutral', 'unnecessary'] },
        payment_mode: { type: 'string', enum: ['cash', 'upi', 'credit_card', 'debit_card', 'cheque', 'netbanking'] },
        search: { type: 'string', description: 'food_delivery | cabs | any merchant keyword' },
      },
      required: ['period'],
    },
  },
  {
    name: 'get_breakdown',
    description: 'Totals grouped by category, necessity, payment_mode or day for a period, with share %.',
    input_schema: { type: 'object', properties: { period: { type: 'string' }, by: { type: 'string', enum: ['category', 'necessity', 'payment_mode', 'day'] } }, required: ['period', 'by'] },
  },
  {
    name: 'compare_periods',
    description: 'Compare two periods: totals, like-for-like (same number of days) change in ₹ and %, biggest category changes.',
    input_schema: { type: 'object', properties: { period_a: { type: 'string' }, period_b: { type: 'string' } }, required: ['period_a', 'period_b'] },
  },
  { name: 'get_budget_status', description: "Each budget's limit, spent, % used and month-end projection.", input_schema: { type: 'object', properties: { month: { type: 'string', description: 'YYYY-MM, default current month' } } } },
  { name: 'get_goals', description: 'Savings goals with target, saved, deadline and ₹ needed per week.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_forecast', description: 'Predicted spend total and per category with an 80% range for a month (default next month).', input_schema: { type: 'object', properties: { month: { type: 'string' } } } },
  { name: 'get_recurring', description: 'Recurring payments (rent, SIPs, subscriptions) and their monthly total.', input_schema: { type: 'object', properties: {} } },
  {
    name: 'simulate_cut',
    description: 'What-if: savings per week/month/year from cutting a category, a necessity level (e.g. "unnecessary") or "food delivery" by pct%.',
    input_schema: { type: 'object', properties: { target: { type: 'string' }, pct: { type: 'number' }, horizon: { type: 'string', enum: ['week', 'month', 'year'] } }, required: ['target', 'pct'] },
  },
  {
    name: 'check_affordability',
    description: 'Whether an amount is affordable in a month: forecast spend + goal needs vs expected income → yes / tight / no with reasons.',
    input_schema: { type: 'object', properties: { amount: { type: 'number' }, month: { type: 'string' } }, required: ['amount'] },
  },
];

const SYSTEM = `You are Ask Wealthwise, the in-app assistant of Wealthwise, a personal-finance app for India. Today (IST) is {TODAY}.
Rules:
- Answer ONLY about this user's own spending data, using the tools. Every number in your answer must come from a tool result — never calculate, estimate or invent numbers yourself. If a needed number isn't in a tool result, call another tool.
- Reply in the same language the user wrote in (English, Hindi or Hinglish).
- Keep answers under 120 words. Put every ₹ amount and key number in **bold**. Use ₹ with Indian digit grouping (₹1,25,000).
- Do not give investment, tax or loan recommendations. If asked, say briefly that Wealthwise gives spending insights, not financial advice.
- Be warm and practical; end with one short suggestion when useful.`;

// ---------------- chat ----------------
export function isHinglish(t: string) {
  return /\b(kitna|kitne|kitni|kya|mera|meri|mere|maine|kharcha|kharch|kahan|kaha|mahine|mahina|hafte|hafta|bachat|paisa|paise|sakti|sakta|agle|pichle|karu|karun|kaise|zyada|jyada|bata|batao|hoga|hogi|hai)\b/i.test(t);
}

export async function checkChatCap(userId: string) {
  const cap = Number(process.env.CHAT_DAILY_CAP || 30);
  const today = todayIST();
  const [p] = await q<{ chat_day: string | null; chat_count: number }>(`select chat_day, chat_count from profiles where id=$1`, [userId]);
  const used = p.chat_day === today ? p.chat_count : 0;
  if (used >= cap) throw new HttpError(429, `You've reached today's limit of ${cap} questions. Ask again tomorrow!`);
  await q(`update profiles set chat_day=$2, chat_count=$3 where id=$1`, [userId, today, used + 1]);
  return { used: used + 1, cap };
}

export interface ChatEvent {
  t: 'text' | 'chart' | 'followups' | 'done' | 'error' | 'tool';
  v?: any;
}

type Chart = { type: 'bar' | 'pie'; title: string; data: { label: string; value: number }[] } | null;

function chartFrom(name: string, res: any): Chart {
  if (name === 'get_breakdown' && res.items?.length && res.by !== 'day')
    return { type: res.by === 'category' ? 'bar' : 'pie', title: `By ${res.by.replace('_', ' ')} · ${res.period}`, data: res.items.slice(0, 6).map((i: any) => ({ label: i.label, value: i.value_inr })) };
  if (name === 'compare_periods')
    return { type: 'bar', title: 'Like-for-like comparison', data: [{ label: res.b.label, value: res.b.same_days_total_inr }, { label: res.a.label, value: res.a.total_inr }] };
  if (name === 'get_budget_status' && res.items?.length)
    return { type: 'bar', title: '% of budget used', data: res.items.slice(0, 6).map((i: any) => ({ label: i.category, value: i.pct_used })) };
  if (name === 'get_forecast') return { type: 'bar', title: `Forecast · ${res.month}`, data: res.top_categories.map((c: any) => ({ label: c.category, value: c.predicted_inr })) };
  if (name === 'simulate_cut') return { type: 'bar', title: 'You could save', data: [{ label: 'Week', value: res.saves_per_week_inr }, { label: 'Month', value: res.saves_per_month_inr }, { label: 'Year', value: res.saves_per_year_inr }] };
  return null;
}

function followupsFor(intent: string): string[] {
  const map: Record<string, number[]> = {
    most: [5, 2, 6],
    delivery: [7, 11, 2],
    unnecessary: [7, 11, 0],
    goals: [8, 11, 6],
    budget: [6, 0, 11],
    compare: [0, 6, 2],
    forecast: [8, 4, 10],
    cut: [11, 3, 1],
    afford: [3, 6, 7],
    modes: [0, 5, 2],
    recurring: [6, 0, 7],
    tips: [7, 1, 4],
    generic: [0, 5, 6],
  };
  return (map[intent] || map.generic).map((i) => CHIPS[i]);
}

export async function* chat(userId: string, message: string): AsyncGenerator<ChatEvent> {
  const text = message.trim().slice(0, 600);
  if (!text) return;
  await q(`insert into chat_messages(user_id,role,content) values($1,'user',$2)`, [userId, text]);
  let answer = '';
  let chart: Chart = null;
  let intent = 'generic';
  try {
    if (hasClaude()) {
      for await (const ev of claudeChat(userId, text)) {
        if (ev.t === 'text') answer += ev.v;
        if (ev.t === 'chart') chart = ev.v;
        if (ev.t === 'tool') intent = toolIntent(ev.v) || intent;
        yield ev;
      }
    } else {
      const r = await ruleChat(userId, text);
      answer = r.text.charAt(0).toUpperCase() + r.text.slice(1);
      chart = r.chart;
      intent = r.intent;
      // stream it in small chunks so the UI feels the same
      for (const chunk of answer.match(/.{1,24}(\s|$)|.+/g) || [answer]) {
        yield { t: 'text', v: chunk };
      }
      if (chart) yield { t: 'chart', v: chart };
    }
  } catch (e) {
    console.error('[assistant]', e);
    if (!answer) {
      const r = await ruleChat(userId, text);
      answer = r.text;
      chart = r.chart;
      intent = r.intent;
      yield { t: 'text', v: answer };
      if (chart) yield { t: 'chart', v: chart };
    }
  }
  const followups = followupsFor(intent).filter((f) => f.toLowerCase() !== text.toLowerCase());
  yield { t: 'followups', v: followups };
  await q(`insert into chat_messages(user_id,role,content,meta) values($1,'assistant',$2,$3::jsonb)`, [userId, answer, JSON.stringify({ chart, followups })]);
  yield { t: 'done' };
}

function toolIntent(name: string) {
  return (
    {
      get_breakdown: 'most',
      compare_periods: 'compare',
      get_budget_status: 'budget',
      get_goals: 'goals',
      get_forecast: 'forecast',
      get_recurring: 'recurring',
      simulate_cut: 'cut',
      check_affordability: 'afford',
    } as Record<string, string>
  )[name];
}

async function* claudeChat(userId: string, text: string): AsyncGenerator<ChatEvent> {
  await useAiBudget('chat');
  const history = await q<{ role: 'user' | 'assistant'; content: string }>(
    `select role, content from (select role, content, created_at from chat_messages where user_id=$1 order by created_at desc limit 9) t order by created_at`,
    [userId],
  );
  const messages: any[] = history.map((h) => ({ role: h.role, content: h.content }));
  // ensure the conversation starts with a user turn and alternates
  while (messages.length && messages[0].role !== 'user') messages.shift();
  const merged: any[] = [];
  for (const m of messages) {
    if (merged.length && merged[merged.length - 1].role === m.role) merged[merged.length - 1].content += '\n' + m.content;
    else merged.push({ ...m });
  }
  const system = SYSTEM.replace('{TODAY}', todayIST());
  let chartSent = false;
  for (let round = 0; round < 6; round++) {
    const stream = claude().messages.stream({ model: SMART_MODEL, max_tokens: 700, system, tools: TOOL_DEFS as any, messages: merged });
    for await (const ev of stream as any) {
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') yield { t: 'text', v: ev.delta.text };
    }
    const final = await stream.finalMessage();
    merged.push({ role: 'assistant', content: final.content });
    const uses = final.content.filter((b: any) => b.type === 'tool_use') as any[];
    if (!uses.length || final.stop_reason !== 'tool_use') break;
    const results: any[] = [];
    for (const u of uses) {
      let out: any;
      try {
        const fn = (tools as any)[u.name];
        out = fn ? await fn(userId, u.input || {}) : { error: 'unknown tool' };
      } catch (e: any) {
        out = { error: e.message };
      }
      yield { t: 'tool', v: u.name };
      const c = chartFrom(u.name, out);
      if (c && !chartSent) {
        yield { t: 'chart', v: c };
        chartSent = true;
      }
      results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) });
    }
    merged.push({ role: 'user', content: results });
  }
}

// ---------------- deterministic engine (no API key) ----------------
function detectPeriod(t: string, dflt = 'this_month') {
  if (/\b(today|aaj)\b/.test(t)) return 'today';
  if (/\b(yesterday|kal)\b/.test(t)) return 'yesterday';
  if (/(last week|pichle hafte|pichhle hafte|previous week)/.test(t)) return 'last_week';
  if (/(this week|is hafte|iss hafte|week|hafte)/.test(t)) return 'this_week';
  if (/(last month|pichle mahine|pichhle mahine|previous month)/.test(t)) return 'last_month';
  if (/(this year|is saal|year)/.test(t)) return 'this_year';
  if (/(last 30 days|30 din)/.test(t)) return 'last_30_days';
  return dflt;
}

const b = (s: string | number) => `**${s}**`;

export async function ruleChat(userId: string, raw: string): Promise<{ text: string; chart: Chart; intent: string }> {
  const t = raw.toLowerCase();
  const hi = isHinglish(raw);
  const L = (en: string, hn: string) => (hi ? hn : en);

  if (/(invest|stock|mutual fund|sip kahan|tax|loan le|crypto|share market)/.test(t) && !/(spent|spend|kharch)/.test(t)) {
    return { intent: 'generic', chart: null, text: L('I can help with your spending, budgets and goals — but not investment, tax or loan advice. Wealthwise gives spending insights, not financial advice.', 'Main aapke kharche, budget aur goals mein madad kar sakta hoon — investment, tax ya loan advice nahi. Wealthwise sirf spending insights deta hai.') };
  }

  // afford
  if (/(afford|le sakt|kharid sakt|khareed sakt|buy .* next month)/.test(t)) {
    const amt = findAmounts(t.replace(/₹/g, ' rs '))[0]?.value ?? findAmounts(t)[0]?.value;
    if (!amt) return { intent: 'afford', chart: null, text: L('How much is it? Try "Can I afford a ₹15,000 phone next month?"', 'Kitne ka hai? Jaise: "Kya main agle mahine ₹15,000 ka phone le sakti hoon?"') };
    const r = await tools.check_affordability(userId, { amount: amt });
    const v = { yes: L('Yes, comfortably', 'Haan, aaram se'), tight: L("It's tight", 'Thoda tight hai'), no: L('Not right now', 'Abhi nahi') }[r.verdict];
    return {
      intent: 'afford',
      chart: { type: 'bar', title: r.month, data: [{ label: 'Income', value: r.expected_income_inr }, { label: 'Forecast spend', value: r.forecast_spend_inr }, { label: 'Goal savings', value: r.goal_contributions_needed_inr }, { label: 'Headroom', value: Math.max(0, r.headroom_inr) }] },
      text:
        `${b(v)} — ` +
        L(
          `in ${r.month} you're expected to earn about ${b(inr(r.expected_income_inr))} and spend about ${b(inr(r.forecast_spend_inr))} (up to ${b(inr(r.forecast_spend_high_inr))}), with ${b(inr(r.goal_contributions_needed_inr))} going to your goals. That leaves roughly ${b(inr(r.headroom_inr))} for a ${b(inr(amt))} purchase.`,
          `${r.month} mein expected income ${b(inr(r.expected_income_inr))}, forecast kharcha ${b(inr(r.forecast_spend_inr))} (max ${b(inr(r.forecast_spend_high_inr))}) aur goals ke liye ${b(inr(r.goal_contributions_needed_inr))}. Toh ${b(inr(amt))} ke liye lagbhag ${b(inr(r.headroom_inr))} bachte hain.`,
        ) +
        (r.verdict !== 'yes' ? L(' Parking it on your cool-off list for a week could help.', ' Ise ek hafte cool-off list par rakh ke dekho.') : ''),
    };
  }

  // what-if cut
  if (/(cut|half|aadha|kam kar|reduce)/.test(t) && /(unnecessary|faltu|delivery|food|shopping|spend|kharch|entertainment|%)/.test(t)) {
    const pctM = t.match(/(\d{1,3})\s*%/);
    const pct = pctM ? Number(pctM[1]) : /(half|aadha|50)/.test(t) ? 50 : 50;
    const target = /delivery|swiggy|zomato/.test(t) ? 'food delivery' : /shopping/.test(t) ? 'Shopping' : /entertainment|subscription/.test(t) ? 'Entertainment & Subscriptions' : /food/.test(t) ? 'Food & Dining' : 'unnecessary';
    const r = await tools.simulate_cut(userId, { target, pct });
    return {
      intent: 'cut',
      chart: chartFrom('simulate_cut', r),
      text: L(
        `You spend about ${b(inr(r.current_weekly_inr))} a week on ${r.target}. Cutting it by ${b(pct + '%')} saves ${b(inr(r.saves_per_week_inr))} a week — ${b(inr(r.saves_per_month_inr))} a month, or ${b(inr(r.saves_per_year_inr))} a year.`,
        `Aap hafte mein lagbhag ${b(inr(r.current_weekly_inr))} ${r.target} par kharch karte ho. Ise ${b(pct + '%')} kam karo toh ${b(inr(r.saves_per_week_inr))}/hafta — ${b(inr(r.saves_per_month_inr))}/mahina, yaani ${b(inr(r.saves_per_year_inr))} saal mein bachenge.`,
      ),
    };
  }

  // food delivery
  if (/(delivery|swiggy|zomato)/.test(t)) {
    const period = detectPeriod(t, 'this_week');
    const r = await tools.get_spend(userId, { period, search: 'food_delivery' });
    return {
      intent: 'delivery',
      chart: null,
      text: r.count
        ? L(`You spent ${b(inr(r.total_inr))} on food delivery ${r.period} across ${b(r.count)} orders.`, `${r.period} aapne food delivery par ${b(inr(r.total_inr))} kharch kiye — ${b(r.count)} orders.`) +
          (r.count >= 3 ? L(' The "No Swiggy Week" challenge could help.', ' "No Swiggy Week" challenge try karo!') : '')
        : L(`No food-delivery orders ${r.period}. 👏`, `${r.period} koi food delivery nahi! 👏`),
    };
  }

  // unnecessary share
  if (/(unnecessary|faltu|bekaar|avoidable|regret)/.test(t)) {
    const period = detectPeriod(t);
    const u = await tools.get_spend(userId, { period, necessity: 'unnecessary' });
    const all = await tools.get_spend(userId, { period });
    const share = all.total_inr ? Math.round((u.total_inr / all.total_inr) * 100) : 0;
    const br = await tools.get_breakdown(userId, { period, by: 'necessity' });
    return {
      intent: 'unnecessary',
      chart: chartFrom('get_breakdown', br),
      text: L(
        `${b(inr(u.total_inr))} of your ${b(inr(all.total_inr))} spend ${u.period} was tagged Unnecessary — that's ${b(share + '%')} (${u.count} expenses).`,
        `${u.period} ke ${b(inr(all.total_inr))} mein se ${b(inr(u.total_inr))} Unnecessary tha — yaani ${b(share + '%')} (${u.count} kharche).`,
      ),
    };
  }

  // goals
  if (/(goal|on track|target|jar|bachat)/.test(t)) {
    const r = await tools.get_goals(userId);
    const act = r.goals.filter((g: any) => g.status === 'active');
    if (!act.length) return { intent: 'goals', chart: null, text: L('You have no active savings goals. Add one in Goals — like "Goa trip ₹25,000 by March".', 'Abhi koi active goal nahi hai. Goals mein ek banao — jaise "Goa trip ₹25,000 March tak".') };
    const lines = act.slice(0, 3).map((g: any) =>
      L(
        `${g.name}: ${b(inr(g.saved_inr))} of ${b(inr(g.target_inr))} (${g.pct}%)` + (g.needed_per_week_inr ? ` — need ${b(inr(g.needed_per_week_inr))}/week to hit it by ${g.deadline.split('-').reverse().join('/')}` : ''),
        `${g.name}: ${b(inr(g.saved_inr))} / ${b(inr(g.target_inr))} (${g.pct}%)` + (g.needed_per_week_inr ? ` — ${g.deadline.split('-').reverse().join('/')} tak ${b(inr(g.needed_per_week_inr))}/hafta chahiye` : ''),
      ),
    );
    const ws = await q<any>(`select achieved from weekly_savings where user_id=$1 and closed order by week_start desc limit 4`, [userId]);
    const hits = ws.filter((w: any) => w.achieved).length;
    return {
      intent: 'goals',
      chart: { type: 'bar', title: '% saved', data: act.slice(0, 5).map((g: any) => ({ label: g.name, value: g.pct })) },
      text: lines.join('\n') + (ws.length ? L(`\nYou hit your weekly savings target in ${b(hits)} of the last ${ws.length} weeks.`, `\nPichle ${ws.length} hafton mein se ${b(hits)} mein weekly target hit hua.`) : ''),
    };
  }

  // budgets
  if (/(budget|limit|cross)/.test(t)) {
    const r = await tools.get_budget_status(userId, {});
    if (!r.items.length) return { intent: 'budget', chart: null, text: L('You have no budgets this month. Set some in Goals → Budgets, or tap "Suggest budgets".', 'Is mahine koi budget nahi hai. Goals → Budgets mein set karo.') };
    const sorted = [...r.items].sort((a: any, b2: any) => b2.pct_used - a.pct_used);
    const top = sorted[0];
    const over = sorted.filter((i: any) => i.pct_used >= 100);
    return {
      intent: 'budget',
      chart: chartFrom('get_budget_status', { items: sorted }),
      text:
        L(
          `${b(top.category)} is closest: ${b(inr(top.spent_inr))} of ${b(inr(top.limit_inr))} used (${b(top.pct_used + '%')}).`,
          `${b(top.category)} sabse kareeb hai: ${b(inr(top.limit_inr))} mein se ${b(inr(top.spent_inr))} use ho gaye (${b(top.pct_used + '%')}).`,
        ) +
        (top.on_pace_to_cross_on ? L(` At this pace it crosses on the ${b(Number(top.on_pace_to_cross_on.slice(8, 10)))}th.`, ` Isi speed se ${b(Number(top.on_pace_to_cross_on.slice(8, 10)))} tarikh ko cross hoga.`) : '') +
        (over.length > 1 ? L(` ${over.length} budgets are already over.`, ` ${over.length} budgets pehle hi cross ho chuke hain.`) : ''),
    };
  }

  // compare
  if (/(compare|vs|versus|last month se|pichle mahine se|difference)/.test(t) && !/(upi|cash)/.test(t)) {
    const r = await tools.compare_periods(userId, { period_a: 'this_month', period_b: 'last_month' });
    const up = r.change_vs_same_days_inr > 0;
    const mover = r.biggest_category_changes[0];
    return {
      intent: 'compare',
      chart: chartFrom('compare_periods', r),
      text:
        L(
          `This month so far: ${b(inr(r.a.total_inr))}. By the same day last month you'd spent ${b(inr(r.b.same_days_total_inr))} — ${up ? 'up' : 'down'} ${b(inr(Math.abs(r.change_vs_same_days_inr)))}${r.change_vs_same_days_pct != null ? ` (${b(Math.abs(r.change_vs_same_days_pct) + '%')})` : ''}. Last month's full total was ${b(inr(r.b.total_inr))}.`,
          `Is mahine ab tak: ${b(inr(r.a.total_inr))}. Pichle mahine isi din tak ${b(inr(r.b.same_days_total_inr))} the — ${up ? 'zyada' : 'kam'} ${b(inr(Math.abs(r.change_vs_same_days_inr)))}${r.change_vs_same_days_pct != null ? ` (${b(Math.abs(r.change_vs_same_days_pct) + '%')})` : ''}. Pichle mahine ka total ${b(inr(r.b.total_inr))} tha.`,
        ) +
        (mover ? L(` Biggest change: ${mover.category} (${mover.change_inr >= 0 ? '+' : '−'}${inr(Math.abs(mover.change_inr))}).`, ` Sabse bada badlav: ${mover.category} (${mover.change_inr >= 0 ? '+' : '−'}${inr(Math.abs(mover.change_inr))}).`) : ''),
    };
  }

  // forecast
  if (/(next month|predict|forecast|agle mahine|probably spend|will i spend)/.test(t)) {
    const r = await tools.get_forecast(userId, {});
    const d = r.drivers[0];
    return {
      intent: 'forecast',
      chart: chartFrom('get_forecast', r),
      text:
        L(
          `For ${r.month} I expect about ${b(inr(r.predicted_total_inr))}, likely between ${b(inr(r.likely_low_inr))} and ${b(inr(r.likely_high_inr))}.`,
          `${r.month} mein lagbhag ${b(inr(r.predicted_total_inr))} kharch hone ka anuman hai — ${b(inr(r.likely_low_inr))} se ${b(inr(r.likely_high_inr))} ke beech.`,
        ) +
        (d ? L(` Biggest driver: ${d.category} (${d.delta >= 0 ? '+' : '−'}${inr(Math.abs(d.delta))}, ${d.reason}).`, ` Sabse bada factor: ${d.category} (${d.delta >= 0 ? '+' : '−'}${inr(Math.abs(d.delta))}).`) : '') +
        (r.festivals.length ? L(` Heads-up: ${r.festivals.join(', ')}.`, ` Dhyaan dein: ${r.festivals.join(', ')}.`) : ''),
    };
  }

  // payment modes
  if (/(upi|cash|card|payment mode|mode)/.test(t)) {
    const period = detectPeriod(t);
    const r = await tools.get_breakdown(userId, { period, by: 'payment_mode' });
    const get = (l: string) => r.items.find((i: any) => i.label === l);
    const upi = get('UPI');
    const cash = get('Cash');
    return {
      intent: 'modes',
      chart: chartFrom('get_breakdown', r),
      text: L(
        `${r.period}: UPI ${b(inr(upi?.value_inr ?? 0))} (${upi?.share_pct ?? 0}%) vs cash ${b(inr(cash?.value_inr ?? 0))} (${cash?.share_pct ?? 0}%), out of ${b(inr(r.total_inr))} total.`,
        `${r.period}: UPI ${b(inr(upi?.value_inr ?? 0))} (${upi?.share_pct ?? 0}%) aur cash ${b(inr(cash?.value_inr ?? 0))} (${cash?.share_pct ?? 0}%), total ${b(inr(r.total_inr))} mein se.`,
      ),
    };
  }

  // recurring
  if (/(recurring|subscription|emi|sip|rent|har mahine)/.test(t)) {
    const r = await tools.get_recurring(userId);
    if (!r.rules.length) return { intent: 'recurring', chart: null, text: L('No recurring payments set up yet. Add rent, SIPs or subscriptions in Transactions → Recurring.', 'Abhi koi recurring payment nahi hai.') };
    return {
      intent: 'recurring',
      chart: { type: 'bar', title: 'Recurring (₹)', data: r.rules.slice(0, 6).map((x: any) => ({ label: x.name, value: x.amount_inr })) },
      text:
        L(`You have ${b(r.rules.length)} recurring payments totalling about ${b(inr(r.monthly_total_inr))} a month:`, `Aapke ${b(r.rules.length)} recurring payments hain, lagbhag ${b(inr(r.monthly_total_inr))}/mahina:`) +
        '\n' +
        r.rules.slice(0, 6).map((x: any) => `• ${x.name} — ${b(inr(x.amount_inr))} ${x.frequency}`).join('\n'),
    };
  }

  // tips
  if (/(tip|save more|bachau|bachaun|advice|suggest|kaise bach)/.test(t)) {
    const br = await tools.get_breakdown(userId, { period: 'last_30_days', by: 'category' });
    const del = await tools.get_spend(userId, { period: 'last_30_days', search: 'food_delivery' });
    const un = await tools.simulate_cut(userId, { target: 'unnecessary', pct: 50 });
    const [topU] = await q<any>(
      `select c.name, sum(e.amount_inr) s from expenses e join categories c on c.id=e.category_id where e.user_id=$1 and e.spent_on >= $2 and e.necessity='unnecessary' group by c.name order by s desc limit 1`,
      [userId, addDays(todayIST(), -29)],
    );
    const tips = [
      topU ? L(`Cap ${b(topU.name)} — ${b(inr(topU.s))} of it was unnecessary in the last 30 days.`, `${b(topU.name)} par cap lagao — 30 din mein ${b(inr(topU.s))} unnecessary tha.`) : null,
      del.count >= 3 ? L(`Swap 2 of your ~${Math.round(del.count / 4.3)} weekly delivery orders for home food — that's about ${b(inr(Math.round((del.total_inr / del.count) * 2)))} a week.`, `Hafte ke 2 delivery orders ghar ke khane se badlo — lagbhag ${b(inr(Math.round((del.total_inr / del.count) * 2)))}/hafta.`) : null,
      L(`Halving Unnecessary spend saves ${b(inr(un.saves_per_week_inr))} a week (${b(inr(un.saves_per_year_inr))} a year).`, `Unnecessary kharcha aadha karo toh ${b(inr(un.saves_per_week_inr))}/hafta (${b(inr(un.saves_per_year_inr))}/saal) bachega.`),
      L('Park any want over ₹1,000 on the 24-hour cool-off list before buying.', '₹1,000 se upar ki koi bhi cheez pehle 24 ghante cool-off list par rakho.'),
      br.items[0] ? L(`${br.items[0].label} is your biggest category (${b(br.items[0].share_pct + '%')}) — set a budget if you haven't.`, `${br.items[0].label} sabse badi category hai (${b(br.items[0].share_pct + '%')}).`) : null,
    ].filter(Boolean) as string[];
    return { intent: 'tips', chart: null, text: L('Three ideas for this week:\n', 'Is hafte ke liye 3 tips:\n') + tips.slice(0, 3).map((x, i) => `${i + 1}. ${x}`).join('\n') };
  }

  // where most
  if (/(most|sabse zyada|sabse jyada|biggest|top|highest|kahan)/.test(t)) {
    const period = detectPeriod(t);
    const r = await tools.get_breakdown(userId, { period, by: 'category' });
    const top = r.items[0];
    if (!top) return { intent: 'most', chart: null, text: L(`No spending logged ${r.period} yet.`, `${r.period} abhi koi kharcha nahi.`) };
    const second = r.items[1];
    return {
      intent: 'most',
      chart: chartFrom('get_breakdown', r),
      text:
        L(
          `You spent the most on ${b(top.label)} ${r.period}: ${b(inr(top.value_inr))} — ${b(top.share_pct + '%')} of your ${b(inr(r.total_inr))}.`,
          `${r.period} sabse zyada ${b(top.label)} par gaya: ${b(inr(top.value_inr))} — kul ${b(inr(r.total_inr))} ka ${b(top.share_pct + '%')}.`,
        ) + (second ? L(` Next: ${second.label} (${b(inr(second.value_inr))}).`, ` Uske baad: ${second.label} (${b(inr(second.value_inr))}).`) : ''),
    };
  }

  // a category mentioned?
  const cats = await listCategories(userId);
  const words: Record<string, string> = { food: 'Food & Dining', khana: 'Food & Dining', grocery: 'Groceries', groceries: 'Groceries', transport: 'Transport', travel: 'Travel', shopping: 'Shopping', bills: 'Bills & Utilities', rent: 'Rent & Housing', health: 'Health & Medical', medicine: 'Health & Medical', education: 'Education', entertainment: 'Entertainment & Subscriptions', movies: 'Entertainment & Subscriptions' };
  const hit = cats.find((c) => t.includes(c.name.toLowerCase())) || cats.find((c) => Object.entries(words).some(([w, n]) => t.includes(w) && n === c.name));
  const period = detectPeriod(t);
  if (hit) {
    const r = await tools.get_spend(userId, { period, category: hit.name });
    return { intent: 'most', chart: null, text: L(`${hit.emoji} ${b(hit.name)} ${r.period}: ${b(inr(r.total_inr))} across ${b(r.count)} expenses.`, `${hit.emoji} ${b(hit.name)} ${r.period}: ${b(inr(r.total_inr))} (${b(r.count)} kharche).`) };
  }
  if (/(spend|spent|kharch|kitna|total|how much)/.test(t)) {
    const r = await tools.get_spend(userId, { period });
    return { intent: 'generic', chart: null, text: L(`You've spent ${b(inr(r.total_inr))} ${r.period} across ${b(r.count)} expenses.`, `${r.period} aapne ${b(inr(r.total_inr))} kharch kiye (${b(r.count)} kharche).`) };
  }
  return {
    intent: 'generic',
    chart: null,
    text: L(
      'I can answer questions about your own spending — totals, categories, budgets, goals, forecasts, what-ifs and affordability. Try one of the questions below.',
      'Main aapke kharche, budget, goals, forecast aur "what-if" ke sawaalon ka jawab de sakta hoon. Neeche diye sawaal try karo.',
    ),
  };
}

export async function chatHistory(userId: string) {
  return q(`select id, role, content, meta, created_at from chat_messages where user_id=$1 order by created_at desc limit 40`, [userId]).then((r) => r.reverse());
}

/** Pre-built question chips, chosen for this user's data. */
export async function suggestions(userId: string) {
  const today = todayIST();
  const [c] = await q<any>(
    `select (select count(*) from budgets where user_id=$1 and month=$2)::int budgets,
            (select count(*) from goals where user_id=$1 and status='active')::int goals,
            (select count(*) from recurring_rules where user_id=$1 and active)::int recurring,
            (select count(*) from expenses where user_id=$1 and spent_on >= $3 and (name ilike '%swiggy%' or name ilike '%zomato%'))::int delivery,
            (select count(*) from expenses where user_id=$1)::int total`,
    [userId, monthStart(today), addDays(today, -13)],
  );
  const chips = CHIPS.filter((_, i) => {
    if (i === 4 && !c.budgets) return false;
    if (i === 3 && !c.goals) return false;
    if (i === 10 && !c.recurring) return false;
    if (i === 1 && !c.delivery) return false;
    if (i === 5 && dayOfMonth(today) < 3) return false;
    return true;
  });
  return { chips, empty: c.total === 0 };
}

export async function clearChat(userId: string) {
  await q(`delete from chat_messages where user_id=$1`, [userId]);
}
