const mongoose = require('mongoose');

const symptomSchema = new mongoose.Schema({
  date: {
    type: Date,
    required: true
  },
  type: {
    type: String,
    enum: ['cramps', 'headache', 'mood_swings', 'bloating', 'fatigue', 'breast_tenderness', 'acne', 'back_pain', 'nausea', 'cravings', 'anxiety', 'other'], // cravings and anxiety: the route and the app offered them, the model refused them (1 Dec 2026)
    required: true
  },
  severity: {
    type: Number,
    min: 1,
    max: 5,
    default: 3
  },
  notes: {
    type: String,
    default: null
  }
}, { _id: true });

const periodSchema = new mongoose.Schema({
  startDate: {
    type: Date,
    required: true
  },
  endDate: {
    type: Date,
    default: null
  },
  flow: {
    type: String,
    enum: ['light', 'medium', 'heavy'],
    default: 'medium'
  }
}, { _id: true });

const cycleSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true
  },
  cycleLength: {
    type: Number,
    default: 28,
    min: 21,
    max: 45
  },
  periodLength: {
    type: Number,
    default: 5,
    min: 1,
    max: 10
  },
  periods: {
    type: [periodSchema],
    default: []
  },
  symptoms: {
    type: [symptomSchema],
    default: []
  },
  shareWith: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  lastPeriodStart: {
    type: Date,
    default: null
  },
  lastPeriodEnd: {
    type: Date,
    default: null
  },
  expectedNextPeriod: {
    startDate: {
      type: Date,
      default: null
    },
    endDate: {
      type: Date,
      default: null
    },
    isManuallySet: {
      type: Boolean,
      default: false
    }
  },
  isTracking: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true
});

// Index for shareWith lookup (userId index already created by unique: true)
cycleSchema.index({ shareWith: 1 });

// Get next period (manually set or calculated)
cycleSchema.methods.getNextPeriod = function() {
  // If manually set, return that
  if (this.expectedNextPeriod && this.expectedNextPeriod.isManuallySet && this.expectedNextPeriod.startDate) {
    return {
      startDate: this.expectedNextPeriod.startDate,
      endDate: this.expectedNextPeriod.endDate,
      isManuallySet: true
    };
  }

  // Otherwise calculate from last period
  if (!this.lastPeriodStart) return null;

  const predictedStart = new Date(this.lastPeriodStart);
  predictedStart.setDate(predictedStart.getDate() + this.cycleLength);

  const predictedEnd = new Date(predictedStart);
  predictedEnd.setDate(predictedEnd.getDate() + this.periodLength - 1);

  return {
    startDate: predictedStart,
    endDate: predictedEnd,
    isManuallySet: false
  };
};

// Legacy method for backwards compatibility
cycleSchema.methods.getPredictedNextPeriod = function() {
  const next = this.getNextPeriod();
  return next ? next.startDate : null;
};

// Get last period details
cycleSchema.methods.getLastPeriod = function() {
  if (!this.lastPeriodStart) return null;

  return {
    startDate: this.lastPeriodStart,
    endDate: this.lastPeriodEnd,
    daysAgo: Math.floor((new Date() - this.lastPeriodStart) / (1000 * 60 * 60 * 24))
  };
};

const DAY_MS = 24 * 60 * 60 * 1000;

// Calculate current cycle day: day 1 is the day the last period started. It no longer wraps at the cycle length
// (2 Dec 2026): a period that is late used to read as "Period, day 2" on day 30 of a 28 day cycle.
cycleSchema.methods.getCurrentCycleDay = function(now = new Date()) {
  if (!this.lastPeriodStart) return null;
  const diff = now - this.lastPeriodStart;
  if (diff < 0) return null;
  return Math.floor(diff / DAY_MS) + 1;
};

// The day ovulation is most likely, counted from day 1. The luteal phase is fairly steady at about two weeks, so
// it sits about 14 days before the next period, not on a fixed day 14 (a 35 day cycle ovulates near day 21).
cycleSchema.methods.getOvulationDay = function() {
  const len = this.cycleLength || 28;
  return Math.max(len - 14, (this.periodLength || 5) + 1);
};

// Get current phase. Adds, for the partner tips: daysToNext (negative when late), lateBy and ongoing.
cycleSchema.methods.getCurrentPhase = function(now = new Date()) {
  const day = this.getCurrentCycleDay(now);
  if (!day) return null;
  const len = this.cycleLength || 28;
  const plen = this.periodLength || 5;
  const latest = this.periods && this.periods.length ? this.periods[this.periods.length - 1] : null;
  // A period left open for weeks (never ended in the app) stops counting as ongoing after ten days.
  const ongoing = Boolean(latest && !latest.endDate) && day <= Math.max(plen, 10);
  // If the period was ended in the app, it lasted that long; otherwise assume the usual length.
  const periodDays = this.lastPeriodEnd && this.lastPeriodEnd >= this.lastPeriodStart
    ? Math.floor((this.lastPeriodEnd - this.lastPeriodStart) / DAY_MS) + 1
    : plen;
  const next = this.getNextPeriod();
  const daysToNext = next && next.startDate ? Math.ceil((new Date(next.startDate) - now) / DAY_MS) : null;
  const extra = { day, daysToNext, lateBy: daysToNext !== null && daysToNext < 0 ? -daysToNext : 0, ongoing };

  if (ongoing || day <= periodDays) return { phase: 'menstrual', name: 'Period', ...extra };
  if (extra.lateBy > 0) return { phase: 'late', name: 'Period expected', ...extra };
  const ov = this.getOvulationDay();
  if (day < ov - 2) return { phase: 'follicular', name: 'Follicular Phase', ...extra };
  if (day <= ov + 1) return { phase: 'ovulation', name: 'Ovulation Window', ...extra };
  return { phase: 'luteal', name: 'Luteal Phase', ...extra };
};

// Fertile window: the five days before the likely ovulation day, that day and the day after, from the cycle length.
// (Shown as a date range only; Pulse gives no fertility or contraception advice.)
cycleSchema.methods.getFertileWindow = function() {
  if (!this.lastPeriodStart) return null;
  const ov = this.getOvulationDay() - 1; // offset from the start date (day 1 is offset 0)
  const at = (offset) => new Date(new Date(this.lastPeriodStart).getTime() + offset * DAY_MS);
  return {
    start: at(ov - 5),
    end: at(ov + 1),
    ovulationDay: at(ov)
  };
};

module.exports = mongoose.model('Cycle', cycleSchema);
