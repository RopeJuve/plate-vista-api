// Reads Opening Hours (GLOSSARY.md) against the clock where the restaurant is.
import { WEEKDAYS } from "./profile.schemas.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Next week's same day, and a week more for a range the clock change skips.
const DAYS_AHEAD = 14;

// What the clock there shows at an instant, as if that were UTC. Date.UTC
// takes and gives these, so days can be counted without clock changes.
const wallClock = (timeZone) => {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (instant) => {
    const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  };
};

// The first instant at which the clock shows `wall` or, when the clocks skip
// it, a later time. When it is shown twice, that is the first of the two.
const firstInstantOf = (wall, clockAt) => {
  const offsetAt = (instant) => clockAt(instant) - instant;
  const candidates = [wall - offsetAt(wall - DAY), wall - offsetAt(wall + DAY)].sort((a, b) => a - b);
  const shown = candidates.find((instant) => clockAt(instant) === wall);
  if (shown !== undefined) return shown;
  let instant = candidates[0];
  while (clockAt(instant) < wall) instant += MINUTE;
  return instant;
};

const wallTime = (day, hhmm) => day + (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))) * MINUTE;

// Whether a restaurant with these Opening Hours and timezone is open at `now`
// (an instant in ms), and when it next opens if not. None set at all means
// never closed.
export const openingStatus = ({ openingHours, timezone }, now) => {
  if (WEEKDAYS.every((name) => openingHours[name].length === 0)) return { open: true, nextOpensAt: null };
  const clockAt = wallClock(timezone);
  const today = Math.floor(clockAt(now) / DAY) * DAY;
  // From yesterday, whose last range can run past midnight.
  for (let ahead = -1; ahead <= DAYS_AHEAD; ahead += 1) {
    const day = today + ahead * DAY;
    const ranges = openingHours[WEEKDAYS[(new Date(day).getUTCDay() + 6) % 7]]
      .map(({ open, close }) => ({
        from: firstInstantOf(wallTime(day, open), clockAt),
        to: firstInstantOf(wallTime(close < open ? day + DAY : day, close), clockAt),
      }))
      .filter(({ from, to }) => from < to && now < to)
      .sort((a, b) => a.from - b.from);
    if (ranges.length === 0) continue;
    const [{ from }] = ranges;
    return from <= now ? { open: true, nextOpensAt: null } : { open: false, nextOpensAt: new Date(from).toISOString() };
  }
  return { open: false, nextOpensAt: null };
};
