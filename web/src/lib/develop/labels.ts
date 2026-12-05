import { dayOfMonth, dayRange, time } from "../format";
import type { Locale, T } from "../i18n";

/** «Портрет 400»: the stock's name, by its id, else by its look (test rolls), else the id as it is. */
export function stockLabel(t: T, stock: string, look: string): string {
  for (const key of [`koket.stock.${stock}`, `koket.look.${look}`]) {
    const label = t(key);
    if (label !== key) return label;
  }
  return stock || look;
}

/** «красный светофильтр»: a lens filter by its id, else the id as it is. */
export function filterLabel(t: T, filter: string): string {
  const key = `koket.filter.${filter}`;
  const label = t(key);
  return label !== key ? label : filter;
}

/** «5 декабря, 18:40» (MSK), for when a gallery goes away. */
export function untilLabel(iso: string, locale: Locale): string {
  const day = Number(dayOfMonth(iso));
  return `${dayRange(day, day, iso, locale)}, ${time(iso)}`;
}
