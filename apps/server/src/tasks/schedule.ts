import { z } from 'zod';
import { CronExpressionParser } from 'cron-parser';

export const calendarSchedule = z
  .object({
    frequency: z.enum(['daily', 'weekly', 'monthly']),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    timeZone: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: value }).format();
          return true;
        } catch {
          return false;
        }
      }, 'Use a valid IANA time zone'),
    weekday: z
      .number()
      .int()
      .min(1)
      .max(7)
      .optional()
      .describe(
        'Required only for weekly schedules: 1 Monday through 7 Sunday.',
      ),
    day: z
      .number()
      .int()
      .min(1)
      .max(31)
      .optional()
      .describe(
        'Required only for monthly schedules; months without this date are skipped.',
      ),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.frequency === 'weekly') !== (value.weekday !== undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['weekday'],
        message:
          'Weekly schedules require weekday 1–7; other frequencies omit it',
      });
    if ((value.frequency === 'monthly') !== (value.day !== undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['day'],
        message: 'Monthly schedules require a day; other frequencies omit it',
      });
  });
export type CalendarSchedule = z.output<typeof calendarSchedule>;
function expression(schedule: CalendarSchedule) {
  const [hour, minute] = schedule.time.split(':').map(Number);
  return `0 ${minute} ${hour} ${schedule.frequency === 'monthly' ? schedule.day : '*'} * ${schedule.frequency === 'weekly' ? schedule.weekday : '*'}`;
}
export function nextCalendarTime(
  schedule: CalendarSchedule,
  after: Date,
): string {
  return CronExpressionParser.parse(expression(schedule), {
    currentDate: after,
    tz: schedule.timeZone,
  })
    .next()
    .toDate()
    .toISOString();
}
/** Coalesce downtime into the latest due calendar occurrence, never replay every missed slot. */
export function calendarOccurrence(
  schedule: CalendarSchedule,
  dueAt: string,
  now: Date,
) {
  const latest = CronExpressionParser.parse(expression(schedule), {
    currentDate: new Date(now.getTime() + 1),
    tz: schedule.timeZone,
  })
    .prev()
    .toDate();
  return {
    scheduledAt: new Date(
      Math.max(Date.parse(dueAt), latest.getTime()),
    ).toISOString(),
    timeZone: schedule.timeZone,
  };
}
