/** Days like "2026-04-01" have no time zone, but JavaScript reads them as
 *  midnight in London and writes them that way too. Going through these keeps a
 *  day the same day, wherever the user is and whenever the clocks change. */

export function toDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function fromDay(day: string): Date {
  const [year, month, date] = day.slice(0, 10).split("-").map(Number);
  return new Date(year, month - 1, date);
}

export function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

/** Every `interval` days from `start`, for a number of months. */
export function everyDays(start: Date, interval: number, months: number): string[] {
  const end = new Date(start);
  end.setMonth(end.getMonth() + months);
  const days: string[] = [];
  for (let date = start; date <= end; date = addDays(date, interval)) {
    days.push(toDay(date));
  }
  return days;
}

/** The same day every `interval` months, for a number of months. Months count
 *  from 0 and may go past 11. A `dayOfMonth` of 0 is the last day. */
export function everyMonths(
  year: number,
  month: number,
  dayOfMonth: number,
  interval: number,
  months: number
): string[] {
  const count = Math.ceil(months / interval);
  return Array.from({ length: count }, (_, i) => {
    const m = month + i * interval;
    return toDay(dayOfMonth === 0 ? new Date(year, m + 1, 0) : new Date(year, m, dayOfMonth));
  });
}
