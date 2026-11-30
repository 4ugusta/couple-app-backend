const mongoose = require('mongoose');

// One answer per person per day per pair. The partner's answer is only returned to someone who
// has answered too (curiosity gap, plan v4).
const answerSchema = new mongoose.Schema({
  connectionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Connection', required: true },
  questionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Question', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  dayKey: { type: String, required: true }, // YYYY-MM-DD in the pair's time zone
  text: { type: String, required: true, trim: true, maxlength: 600 }
}, { timestamps: true });

answerSchema.index({ connectionId: 1, dayKey: 1, userId: 1 }, { unique: true });
answerSchema.index({ connectionId: 1, dayKey: -1 });

module.exports = mongoose.model('Answer', answerSchema);
