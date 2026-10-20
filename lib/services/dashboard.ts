import { q } from '../db';
import { addMonths, fmtMonth, monthEnd, monthStart, todayIST, hourIST, addDays } from '../dates';
import { costInHours, opportunityCost } from '../finance/savings';
import { periodTotals } from './analytics';
import { quickAddTiles, inPaydayMode } from './expenses';
import { gamificationStatus } from './gamification';
import { weeklyStatus } from './savings';
import { budgetOverview } from './resources';
import { getForecast, overspendWarnings, projectMonth } from './forecast';
import { insightOfTheDay } from './insights';
import { getProfile } from './profile';
import { upcomingFestivals } from '../finance/festivals';

export async function dashboard(userId: string) {
  const today = todayIST();
  const month = monthStart(today);
  const p = await getProfile(userId);
  const totals = await periodTotals(userId, month, today, p.neutral_cut_pct);
  const budgets = await budgetOverview(userId, month);
  const recent = await q(
    `select e.*, c.name as category, c.emoji as category_emoji, c.colour as category_colour from expenses e
     left join categories c on c.id=e.category_id where e.user_id=$1 order by e.spent_on desc, e.created_at desc limit 5`,
    [userId],
  );
  const [due] = await q<{ s: number }>(
    `select coalesce(sum(amount_inr),0) s from recurring_rules where user_id=$1 and active and frequency='monthly' and next_run between $2 and $3`,
    [userId, addDays(today, 1), monthEnd(today)],
  );
  const [rec] = await q<{ s: number }>(
    `select coalesce(sum(amount_inr),0) s from expenses where user_id=$1 and is_recurring and spent_on between $2 and $3`,
    [userId, month, today],
  );
  const budgetedSpent = budgets.items.reduce((s: number, i: any) => s + i.spent, 0);
  const forecast = await getForecast(userId, addMonths(month, 1));
  const g = await gamificationStatus(userId);
  const showMoneyNudges = p.has_income && p.occupation !== 'student';
  // monthly avoidable over last 30 days → opportunity cost nudge
  const last30 = await periodTotals(userId, addDays(today, -29), today, p.neutral_cut_pct);
  const [largestUnnec] = await q<any>(
    `select name, amount_inr from expenses where user_id=$1 and spent_on >= $2 and necessity='unnecessary' order by amount_inr desc limit 1`,
    [userId, addDays(today, -6)],
  );
  const h = hourIST();
  return {
    profile: { name: p.name, occupation: p.occupation, has_income: p.has_income, onboarded: p.onboarded, avatar_frame: p.avatar_frame, is_demo: p.is_demo },
    greeting: h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening',
    today,
    monthLabel: fmtMonth(month),
    month: {
      spent: totals.total,
      count: totals.n,
      budget: budgets.totalLimit,
      projected: Math.round(rec.s + projectMonth(totals.total - rec.s, today, due.s)),
      budgetedSpent,
      fixedSpent: rec.s,
      avoidable: totals.avoidable,
      unnecessary: totals.unnecessary,
      regret: totals.regret,
    },
    week: await weeklyStatus(userId, today),
    gamification: g,
    forecast: { month: forecast.monthLabel, total: forecast.total, explanation: forecast.explanation, festivals: forecast.festivals },
    insight: await insightOfTheDay(userId, today),
    recent,
    quickAdd: await quickAddTiles(userId),
    warnings: (await overspendWarnings(userId)).slice(0, 2),
    budgetsNear: budgets.items.filter((i: any) => i.state !== 'ok').slice(0, 3),
    paydayMode: await inPaydayMode(userId, today),
    nudges: showMoneyNudges
      ? {
          opportunity: { monthlyAvoidable: Math.round(last30.avoidable), in10y: opportunityCost(Math.round(last30.avoidable), 0.12, 10) },
          costInHours: largestUnnec ? { name: largestUnnec.name, amount: largestUnnec.amount_inr, hours: costInHours(largestUnnec.amount_inr, p.monthly_income) } : null,
        }
      : null,
    festivals: upcomingFestivals(today, 2),
    noSpendToday: (await q(`select 1 from day_marks where user_id=$1 and day=$2`, [userId, today])).length > 0,
  };
}
