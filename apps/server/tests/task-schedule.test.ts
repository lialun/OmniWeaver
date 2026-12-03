import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  calendarSchedule,
  nextCalendarTime,
  calendarOccurrence,
} from '../src/tasks/schedule.ts';
const daily = {
  frequency: 'daily' as const,
  time: '08:00',
  timeZone: 'Asia/Shanghai',
};
test('calendar dates follow local days, weeks and months rather than elapsed intervals', () => {
  assert.equal(
    nextCalendarTime(daily, new Date('2026-11-29T16:00:00Z')),
    '2026-11-30T00:00:00.000Z',
  );
  assert.equal(
    nextCalendarTime(daily, new Date('2026-11-30T00:00:00Z')),
    '2026-12-01T00:00:00.000Z',
  );
  assert.equal(
    nextCalendarTime(
      { ...daily, frequency: 'weekly', weekday: 1, time: '10:00' },
      new Date('2026-11-29T16:00:00Z'),
    ),
    '2026-11-30T02:00:00.000Z',
  );
  assert.equal(
    nextCalendarTime(
      { ...daily, frequency: 'monthly', day: 1, time: '10:30' },
      new Date('2026-11-30T16:00:00Z'),
    ),
    '2026-12-01T02:30:00.000Z',
  );
  assert.equal(
    nextCalendarTime(
      { ...daily, frequency: 'monthly', day: 31 },
      new Date('2027-01-31T00:00:00Z'),
    ),
    '2027-03-31T00:00:00.000Z',
  );
});
test('calendar time handles DST gaps and does not schedule the repeated fall hour twice', () => {
  const gap = { ...daily, time: '02:30', timeZone: 'America/New_York' };
  assert.equal(
    nextCalendarTime(gap, new Date('2026-03-08T05:00:00Z')),
    '2026-03-08T07:30:00.000Z',
  );
  assert.equal(
    nextCalendarTime(gap, new Date('2026-03-08T07:30:00Z')),
    '2026-03-09T06:30:00.000Z',
  );
  const fold = { ...gap, time: '01:30' };
  const first = nextCalendarTime(fold, new Date('2026-11-01T04:00:00Z'));
  assert.equal(first, '2026-11-01T05:30:00.000Z');
  assert.equal(
    nextCalendarTime(fold, new Date(first)),
    '2026-11-02T06:30:00.000Z',
  );
});
test('downtime is coalesced to the latest due occurrence including an exact boundary', () => {
  assert.deepEqual(
    calendarOccurrence(
      daily,
      '2026-11-27T00:00:00.000Z',
      new Date('2026-11-30T01:00:00Z'),
    ),
    { scheduledAt: '2026-11-30T00:00:00.000Z', timeZone: 'Asia/Shanghai' },
  );
  assert.equal(
    calendarOccurrence(
      daily,
      '2026-11-27T00:00:00.000Z',
      new Date('2026-11-30T00:00:00Z'),
    ).scheduledAt,
    '2026-11-30T00:00:00.000Z',
  );
});
test('invalid local clocks, time zones and incompatible calendar fields are rejected', () => {
  for (const value of [
    { ...daily, time: '24:00' },
    { ...daily, time: '8:00' },
    { ...daily, timeZone: 'not/a-zone' },
    { ...daily, weekday: 1 },
    { ...daily, frequency: 'weekly' },
    { ...daily, frequency: 'monthly', day: 0 },
    { ...daily, frequency: 'monthly', day: 32 },
  ])
    assert.equal(calendarSchedule.safeParse(value).success, false);
});
