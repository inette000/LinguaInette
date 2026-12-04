// Daily activity (for the streak) and reading time. Everything stays on the device.
import { dayKey } from './srs.js';

const DAYS = 'activityDays';
const READING = 'readingSeconds';

export function logActivity(store, kind) {
    try {
        const days = store.getSetting(DAYS, {});
        const key = dayKey();
        days[key] = (days[key] || 0) + 1;
        store.setSetting(DAYS, Object.fromEntries(Object.entries(days).sort().slice(-400)));
        if (kind === 'review') store.setSetting('reviewedTotal', Number(store.getSetting('reviewedTotal', 0)) + 1);
    } catch (error) { console.warn('Could not record activity.', error); }
}

export function readingSecondsToday(store, now = Date.now()) {
    return Number(store.getSetting(READING, {})[dayKey(now)] || 0);
}

/** Adds seconds of reading to today's total; the first full minute of the day also counts as activity for the streak. */
export function addReadingTime(store, seconds, now = Date.now()) {
    if (!(seconds > 0)) return 0;
    try {
        const all = store.getSetting(READING, {});
        const key = dayKey(now);
        const before = Number(all[key] || 0);
        all[key] = before + seconds;
        store.setSetting(READING, Object.fromEntries(Object.entries(all).sort().slice(-90)));
        if (before < 60 && all[key] >= 60) logActivity(store, 'reading');
        return all[key];
    } catch (error) { console.warn('Could not record reading time.', error); return 0; }
}

export const formatMinutes = (seconds) => {
    const minutes = Math.floor(seconds / 60);
    return minutes >= 60 ? `${Math.floor(minutes / 60)} ч ${minutes % 60} мин` : `${minutes} мин`;
};
