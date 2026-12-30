// What the clock at `timeZone` shows at an instant, as if that were UTC (to the
// minute, in milliseconds). Date's UTC methods take and give these, so hours
// and days can be counted without clock changes.
export const wallClock = (timeZone) => {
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
