import { z } from "zod";
import { timezoneOrigin } from "./output/context";
import { maxErrorMessageLength, maxFields, ToolFailure } from "./output/errors";
import { buildReportQuery, calendarDate, DEFAULT_TIMEFRAME, DEFAULT_TIMEZONE, timeRangeInput, type ReportInput } from "./shared";

export { calendarDate };
export const reportInterval = z.enum(["minute", "hour", "day", "week", "month"]);
export const reportPeriod = z.union([
  z.strictObject({ preset: z.enum(["today", "yesterday", "last7days", "last30days"]) }),
  z.strictObject({ startDate: calendarDate, endDate: calendarDate }),
]);
export const reportTimeInput = {
  ...timeRangeInput,
  period: reportPeriod.optional().describe("Use a calendar preset or explicit startDate and endDate, at most 90 days."),
};
export const paginationInput = {
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
};
export const filterValue = z.string().min(1).max(255);
export const reportLongValue = z.string().min(1).max(2048);
export const reportPath = reportLongValue.regex(/^\/[^?#]*$/, "Use a path without a query or fragment.");
const reportEventName = filterValue.regex(/^(?!\s*\[)[^,]+$/, "Event names cannot contain commas or start with an opening bracket.");
export const eventNames = z.array(reportEventName).max(50).refine(uniqueValues, "Event names must be unique.");

export type CalendarRange = { startDate: string; endDate: string };
type CalendarInput = ReportInput & { period?: z.infer<typeof reportPeriod> };

export function uniqueValues<T>(values: readonly T[]): boolean {
  return new Set(values).size === values.length;
}

export function pickFields<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.flatMap((key) => value[key] === undefined ? [] : [[key, value[key]]])) as Pick<T, K>;
}

export function rejectUnsupported(value: object | undefined, allowed: readonly string[], report: string): void {
  const unsupported = Object.entries(value ?? {}).filter(([key, entry]) => entry !== undefined && !allowed.includes(key));
  if (unsupported.length) {
    const supported = allowed.length ? `Supported: ${allowed.join(", ")}.` : "It takes no filters.";
    throw new Error(`unsupported-filter: ${unsupported.map(([key]) => key).join(", ")} is unsupported for ${report}. ${supported}`);
  }
}

/** Parses one tool argument, naming the argument and what it accepts when it is invalid. */
export function parseArgument<T extends z.ZodType>(name: string, schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, maxFields).map((issue) => ({ field: [name, ...issue.path].join("."), message: issue.message }));
  throw new ToolFailure(
    "invalid-arguments",
    issues.map(({ field, message }) => `${field}: ${message}`).join("; ").slice(0, maxErrorMessageLength),
    { fields: issues.map(({ field }) => field) },
  );
}

export function unknownDimension(report: string, supported: readonly string[]): ToolFailure {
  return new ToolFailure("invalid-arguments", `Unknown ${report} dimension. Supported: ${supported.join(", ")}.`, { fields: ["dimension"] });
}

export const scopeKeys = ["tenantId", "sourceId"];
export const calendarKeys = [...scopeKeys, "period", "timeframe", "startDate", "endDate", "timezone"];

/** Drops arguments that cannot change the result and names them for the response. */
export function ignoreArguments<T extends object, K extends keyof T & string>(input: T, keys: readonly K[]) {
  const ignored = keys.filter((key) => input[key] !== undefined);
  const kept = Object.fromEntries(Object.entries(input).filter(([key]) => !(keys as readonly string[]).includes(key))) as Omit<T, K>;
  return { kept, ignored };
}

export function shiftDays(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

export function calendarDays(range: CalendarRange): number {
  return (Date.parse(range.endDate) - Date.parse(range.startDate)) / 86_400_000 + 1;
}

export function validateRange(range: CalendarRange): CalendarRange {
  if (!calendarDate.safeParse(range.startDate).success || !calendarDate.safeParse(range.endDate).success || range.startDate > range.endDate) {
    throw new Error("invalid-date-range: Provide real dates with startDate on or before endDate.");
  }
  if (calendarDays(range) > 90) {
    throw new Error("range-too-large: A report period can contain at most 90 calendar days. Use a separate call for each part of a longer period. Do not add up unique visitors across calls.");
  }
  return range;
}

export function sameRange(left: CalendarRange, right: CalendarRange): boolean {
  return left.startDate === right.startDate && left.endDate === right.endDate;
}

export function resolveCalendar(input: CalendarInput, now = new Date()): CalendarRange {
  const timezone = input.timezone ?? DEFAULT_TIMEZONE;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    throw new Error("invalid-timezone: Provide a valid IANA timezone.");
  }

  const { period, timeframe, startDate, endDate } = input;
  if (period && (timeframe !== undefined || startDate !== undefined || endDate !== undefined)) {
    const range = resolveCalendar({ ...input, timeframe: undefined, startDate: undefined, endDate: undefined }, now);
    const datesOmitted = timeframe === "custom" && startDate === undefined && endDate === undefined && "startDate" in period;
    if (!datesOmitted && !sameRange(range, resolveCalendar({ ...input, period: undefined }, now))) {
      throw new Error("invalid-arguments: period and the timeframe or date fields describe different dates. Use only period.");
    }
    return range;
  }
  if (period && "startDate" in period) return validateRange(period);
  if (timeframe === "custom" || startDate !== undefined || endDate !== undefined) {
    if (!startDate || !endDate) throw new Error("invalid-date-range: Provide both startDate and endDate for a custom date range.");
    return validateRange({ startDate, endDate });
  }
  const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${parts.year!.padStart(4, "0")}-${parts.month}-${parts.day}`;
  const preset = period?.preset ?? timeframe ?? DEFAULT_TIMEFRAME;
  const days = { today: 0, yesterday: 1, last7days: 6, last30days: 29 };
  const start = shiftDays(today, -days[preset as keyof typeof days]);
  return { startDate: start, endDate: preset === "yesterday" ? start : today };
}

export function calendarQuery(input: CalendarInput) {
  const range = resolveCalendar(input);
  const { query, filters } = buildReportQuery({ ...input, ...range, timeframe: "custom" });
  return { query, filters, range, scope: { filters, range, timezoneOrigin: timezoneOrigin(input) } };
}

export function validatePointBudget(range: CalendarRange, interval: z.infer<typeof reportInterval>, series = 1) {
  const days = calendarDays(range);
  const points = { minute: days * 1440, hour: days * 24, day: days, week: Math.ceil(days / 7) + 1, month: Math.ceil(days / 28) + 1 };
  if (points[interval] * series > 2000) {
    throw new Error("response-too-large: Choose a coarser interval or a shorter date range.");
  }
}
