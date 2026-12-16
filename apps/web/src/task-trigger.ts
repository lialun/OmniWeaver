import { activeLanguage } from './i18n';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);

export interface CalendarSchedule {
  frequency: 'daily' | 'weekly' | 'monthly';
  time: string;
  timeZone: string;
  weekday?: number;
  day?: number;
}
export function calendarDateLabel(value: string, timeZone: string) {
  return new Intl.DateTimeFormat(activeLanguage() === 'en' ? 'en' : 'zh-CN', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}
interface TriggerConfiguration {
  enabled: boolean;
  intervalSeconds?: number;
  onSchedule?: CalendarSchedule;
  onSourceFailure?:{sourceIds:string[]};
  onCollection?: { onlyNew?: boolean; contentKinds: string[] };
  onTable?: { tableId: string; operations?: string[] };
}

/** Automatic configuration and manual run actions are separate concepts. */
export function taskTrigger(task: TriggerConfiguration, tableTitle?: string) {
  const automation = !task.enabled
    ? tr('自动运行未启用', 'Automatic runs off')
    : tr('自动运行已启用', 'Automatic runs on');
  if(task.onSourceFailure) return {
    title:tr('采集失败后','After a collection failure'),
    detail:task.onSourceFailure.sourceIds.length?task.onSourceFailure.sourceIds.length+tr(' 个数据源',' sources'):tr('全部数据源','All sources'),
    automation,
  };
  if (task.onCollection)
    return {
      title: task.onCollection.onlyNew
        ? tr('首次采集成功后', 'After first collection')
        : tr('采集内容新增或更新后', 'After content is collected or updated'),
      detail: task.onCollection.contentKinds
        .map(
          (kind) =>
            ({
              document: tr('文档', 'Documents'),
              message: tr('消息', 'Messages'),
              record: tr('记录', 'Records'),
            })[kind] ?? kind,
        )
        .join(' / '),
      automation,
    };
  if (task.onTable)
    return {
      title: tr('数据表变化后', 'After table changes'),
      detail:
        (tableTitle ?? task.onTable.tableId) +
        ' · ' +
        (task.onTable.operations ?? ['put', 'delete'])
          .map((operation) =>
            operation === 'put'
              ? tr('写入或更新', 'Write or update')
              : tr('删除', 'Delete'),
          )
          .join(' / '),
      automation,
    };
  if (task.onSchedule) {
    const schedule = task.onSchedule;
    const days =
      activeLanguage() === 'en'
        ? [
            'Monday',
            'Tuesday',
            'Wednesday',
            'Thursday',
            'Friday',
            'Saturday',
            'Sunday',
          ]
        : ['一', '二', '三', '四', '五', '六', '日'];
    const frequency =
      schedule.frequency === 'daily'
        ? tr('每天', 'Daily')
        : schedule.frequency === 'weekly'
          ? tr(
              '每周' + days[(schedule.weekday ?? 1) - 1],
              'Every ' + days[(schedule.weekday ?? 1) - 1],
            )
          : tr(`每月 ${schedule.day} 日`, `Day ${schedule.day} of each month`);
    return {
      title: frequency + ' ' + schedule.time,
      detail: schedule.timeZone,
      automation,
    };
  }
  return {
    title: task.intervalSeconds
      ? tr(
          `每 ${task.intervalSeconds / 60} 分钟`,
          `Every ${task.intervalSeconds / 60} minutes`,
        )
      : tr('按已保存间隔', 'At the saved interval'),
    detail: tr('定时运行', 'Scheduled run'),
    automation,
  };
}
