// Local civil time on the control computer. Never replay missed calendar days.
export function dailyDue(rule, now) {
  const date = new Date(now);
  const [hh, mm] = rule.at.split(':').map(Number);
  date.setHours(hh, mm, 0, 0);
  const marker = date.getTime();
  return marker > now || marker < rule.createdAt || marker <= (rule.lastFired || 0) ? null : marker;
}
