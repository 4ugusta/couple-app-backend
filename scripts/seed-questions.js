// Load the daily question bank (Pulse plan v4, "Ask"). Insert-only by text, so running it again
// adds new questions without touching answers. Run: node scripts/seed-questions.js
require('dotenv').config();
const mongoose = require('mongoose');
const Question = require('../src/models/Question');

const BANK = [
  ['us', 'What did I do this week that made you smile?'],
  ['memory', 'What is a small moment with me you still think about?'],
  ['fun', 'If we had a free Saturday with no phones, what would we do?'],
  ['deep', 'What is something you have never told me you are proud of?'],
  ['future', 'Where do you want us to be a year from today?'],
  ['us', 'What is one thing I do that makes you feel looked after?'],
  ['fun', 'Which song should play the next time we see each other?'],
  ['memory', 'What did you think of me the first time we met?'],
  ['deep', 'What has been weighing on you lately that I might not know about?'],
  ['future', 'Which place should we travel to together first, and why there?'],
  ['us', 'How can I make your week a little easier?'],
  ['fun', 'What food would you cook for me if you had to impress me?'],
  ['memory', 'Which photo of us would you save if you could keep only one?'],
  ['deep', 'What is a fear you have that you rarely say out loud?'],
  ['future', 'What is a habit you would like us to start together?'],
  ['us', 'When did you last feel really close to me?'],
  ['fun', 'If we swapped lives for a day, what would you do first?'],
  ['memory', 'What is the funniest thing that has happened to us?'],
  ['deep', 'What does a good day look like for you right now?'],
  ['future', 'What is one thing you want us to learn together?'],
  ['us', 'What do you wish I asked you about more often?'],
  ['fun', 'What would our perfect lazy Sunday look like?'],
  ['memory', 'Which trip or outing with me do you remember best?'],
  ['deep', 'What is something you are still figuring out about yourself?'],
  ['future', 'What would you like our home to feel like?'],
  ['us', 'What is one thing about me that you would never change?'],
  ['fun', 'Which movie should we watch on our next date night?'],
  ['memory', 'When did you first know you liked me?'],
  ['deep', 'What do you need more of from me when you are stressed?'],
  ['future', 'What is a small dream you have not told anyone yet?'],
  ['us', 'What made you laugh today?'],
  ['fun', 'What is a silly thing you would love us to try once?'],
  ['memory', 'What is a meal with me you would happily eat again?'],
  ['deep', 'What makes you feel most understood?'],
  ['future', 'How would you like us to celebrate our next anniversary?'],
  ['us', 'What is something I did recently that you did not thank me for yet?'],
  ['fun', 'If we started a tiny business together, what would it sell?'],
  ['memory', 'What is a message from me you saved or read twice?'],
  ['deep', 'What is a belief you have changed your mind about?'],
  ['future', 'What should we stop doing so we have more time for each other?']
];

(async () => {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) { console.error('Set MONGODB_URI first.'); process.exit(1); }
  await mongoose.connect(uri);
  const last = await Question.findOne().sort({ order: -1 }).select('order').lean();
  let order = last ? last.order + 1 : 1;
  let added = 0;
  for (const [category, text] of BANK) {
    const exists = await Question.exists({ text });
    if (exists) continue;
    await Question.create({ text, category, order: order++ });
    added++;
  }
  console.log(`Questions added: ${added}. Total: ${await Question.countDocuments()}.`);
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
