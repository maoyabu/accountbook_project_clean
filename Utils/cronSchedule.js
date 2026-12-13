const cron = require('node-cron');

// Spread jobs with the same scheduled minute across deterministic one-minute
// slots. Deterministic slots keep a job's time stable across restarts.
const jobSlots = new Map();
const MAX_STAGGER_MINUTES = 10;
const MAX_HOURLY_JOBS_PER_SLOT = 10;

const scheduleCron = (expression, task, options = {}) => {
  const timezone = options.timezone || 'Asia/Tokyo';
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return cron.schedule(expression, task, options);

  const originalMinute = Number(parts[0]);
  if (!Number.isInteger(originalMinute) || originalMinute < 0 || originalMinute > 59) {
    return cron.schedule(expression, task, options);
  }

  const key = `${timezone}:${parts.slice(1).join(' ')}:${originalMinute}`;
  let slot = jobSlots.get(key);
  if (slot === undefined) {
    const slotKeys = Array.from(jobSlots.keys()).filter(existingKey => (
      existingKey.startsWith(`${timezone}:${parts.slice(1).join(' ')}:`)
      && existingKey.endsWith(`:${originalMinute}`)
    ));
    const sameSlotCount = slotKeys.length;
    const sameMinuteJobs = Array.from(jobSlots.entries())
      .filter(([existingKey, assignedSlot]) => existingKey.startsWith(`${timezone}:`)
        && existingKey.endsWith(`:${originalMinute}`)
        && assignedSlot === sameSlotCount).length;
    slot = Math.min(sameMinuteJobs, MAX_STAGGER_MINUTES - 1);
    jobSlots.set(key, slot);
  }

  // Allocate separate minute slots within the original scheduled hour. Hourly
  // jobs cycle through the first ten minutes to keep their configured hour.
  const shiftedMinute = originalMinute + slot;
  const minute = originalMinute === 0 && parts[1] === '*'
    ? slot % MAX_HOURLY_JOBS_PER_SLOT
    : shiftedMinute;
  if (minute > 59) throw new Error(`Cron stagger exceeds the hour for schedule ${expression} (${timezone})`);
  const shifted = [String(minute), ...parts.slice(1)].join(' ');
  return cron.schedule(shifted, task, { ...options, timezone });
};

module.exports = { scheduleCron };
