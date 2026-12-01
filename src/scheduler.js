/**
 * Download scheduler rules (IDM-style): start waiting downloads at a set time on chosen days,
 * and optionally stop them again at a set time. Kept free of timers so it can be tested
 * with any clock: the manager calls scheduleAction() every few seconds.
 */
export const DEFAULT_SCHEDULE = { enabled: false, start: '02:00', stop: '', days: [0, 1, 2, 3, 4, 5, 6] };

export const toMinutes = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return +m[1] * 60 + +m[2];
};

export function normalizeSchedule(s = {}) {
  const out = { ...DEFAULT_SCHEDULE, ...s };
  out.enabled = !!out.enabled;
  if (toMinutes(out.start) == null) out.start = DEFAULT_SCHEDULE.start;
  if (toMinutes(out.stop) == null || out.stop === out.start) out.stop = '';
  out.days = [...new Set((Array.isArray(out.days) ? out.days : []).map(Number).filter((d) => d >= 0 && d <= 6))].sort();
  if (!out.days.length) out.days = [...DEFAULT_SCHEDULE.days];
  return out;
}

const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/**
 * What should happen at `date`? Returns 'start', 'stop' or null, updating `state`
 * ({ active, lastStartDay }) in place. With no stop time, 'start' fires once per chosen day.
 * With a stop time, downloads run inside the window (which may cross midnight).
 */
export function scheduleAction(schedule, date, state) {
  if (!schedule.enabled) {
    state.active = false;
    return null;
  }
  const start = toMinutes(schedule.start);
  const stop = toMinutes(schedule.stop);
  const t = date.getHours() * 60 + date.getMinutes();

  if (stop == null) {
    const today = dayKey(date);
    if (t >= start && state.lastStartDay !== today && schedule.days.includes(date.getDay())) {
      state.lastStartDay = today;
      return 'start';
    }
    return null;
  }

  const overnight = start > stop;
  const inWindow = overnight ? t >= start || t < stop : t >= start && t < stop;
  const openedOn = overnight && t < stop ? (date.getDay() + 6) % 7 : date.getDay(); // window opened yesterday
  if (inWindow && !state.active && schedule.days.includes(openedOn)) {
    state.active = true;
    return 'start';
  }
  if (!inWindow && state.active) {
    state.active = false;
    return 'stop';
  }
  return null;
}
