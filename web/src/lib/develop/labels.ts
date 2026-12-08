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

/** «двойная экспозиция», «красный светофильтр», «со вспышкой»: how a frame was taken, when it was more than one
 *  exposure, through a lens filter or with the flash (none, some or all of them). */
export function gearLabels(t: T, shot: { filter?: string; flash?: string; exposures?: number }): string[] {
  const labels: string[] = [];
  if (shot.exposures && shot.exposures > 1) {
    labels.push(shot.exposures === 2 ? t("koket.double") : t("koket.multi", { n: shot.exposures }));
  }
  if (shot.filter) labels.push(filterLabel(t, shot.filter));
  if (shot.flash) labels.push(t("koket.flash"));
  return labels;
}

/** «5 декабря, 18:40» (MSK), for when a gallery goes away. */
export function untilLabel(iso: string, locale: Locale): string {
  const day = Number(dayOfMonth(iso));
  return `${dayRange(day, day, iso, locale)}, ${time(iso)}`;
}
