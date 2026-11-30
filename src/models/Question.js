const mongoose = require('mongoose');

// One question a day for a pair (Pulse plan v4, "Ask"). Scarcity by design: the same question
// stays open until midnight, then the next one comes.
const questionSchema = new mongoose.Schema({
  text: { type: String, required: true, trim: true },
  category: { type: String, enum: ['deep', 'fun', 'memory', 'future', 'us'], default: 'us' },
  order: { type: Number, required: true, index: true },
  active: { type: Boolean, default: true }
}, { timestamps: true });

module.exports = mongoose.model('Question', questionSchema);
