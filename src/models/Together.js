const mongoose = require('mongoose');
const { Schema } = mongoose;
const ref = (model) => ({ type: Schema.Types.ObjectId, ref: model, required: true });

/* What two people share in Pulse beyond status and location (plan v4, 29 Nov 2026). */

// A heartbeat held and sent: the pattern is the press lengths in milliseconds, replayed as haptics.
const heartbeatSchema = new Schema({
  connectionId: ref('Connection'),
  from: ref('User'),
  pattern: { type: [Number], default: [] }
}, { timestamps: true });
heartbeatSchema.index({ connectionId: 1, createdAt: -1 });

// A note for the other person's home-screen widget: a line of text, a doodle (SVG path data), or both.
const noteSchema = new Schema({
  connectionId: ref('Connection'),
  from: ref('User'),
  text: { type: String, trim: true, maxlength: 140, default: '' },
  doodle: { type: String, maxlength: 20000, default: '' }
}, { timestamps: true });
noteSchema.index({ connectionId: 1, createdAt: -1 });

// A swipe on a date idea. Only ideas both people liked are shown as matches.
const dateLikeSchema = new Schema({
  connectionId: ref('Connection'),
  userId: ref('User'),
  ideaId: { type: String, required: true },
  liked: { type: Boolean, required: true }
}, { timestamps: true });
dateLikeSchema.index({ connectionId: 1, userId: 1, ideaId: 1 }, { unique: true });

// A planned date, counted down on both phones.
const datePlanSchema = new Schema({
  connectionId: ref('Connection'),
  createdBy: ref('User'),
  ideaId: { type: String, default: null },
  title: { type: String, required: true, trim: true, maxlength: 80 },
  at: { type: Date, required: true }
}, { timestamps: true });
datePlanSchema.index({ connectionId: 1, at: 1 });

// A trip to somewhere the other person should hear about: "on the way" while it runs, then "arrived" once the
// traveller's shared location comes within the radius. One open trip per traveller.
const tripSchema = new Schema({
  connectionId: ref('Connection'),
  userId: ref('User'),
  label: { type: String, trim: true, maxlength: 60, required: true },
  latitude: { type: Number, required: true },
  longitude: { type: Number, required: true },
  radius: { type: Number, default: 150, min: 50, max: 2000 },
  startedAt: { type: Date, default: Date.now },
  arrivedAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  lastDistance: { type: Number, default: null }
}, { timestamps: true });
tripSchema.index({ userId: 1, endedAt: 1 });

module.exports = {
  Trip: mongoose.model('Trip', tripSchema),
  Heartbeat: mongoose.model('Heartbeat', heartbeatSchema),
  Note: mongoose.model('Note', noteSchema),
  DateLike: mongoose.model('DateLike', dateLikeSchema),
  DatePlan: mongoose.model('DatePlan', datePlanSchema)
};
