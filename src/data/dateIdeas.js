/* The date idea deck (plan v4, "Date night ideas"). Each idea is one of: apart (two cities, done at the same
 * time), together, at home; `free` marks the ones that cost nothing. Ids are stable: likes reference them. */
const IDEAS = [
  ['stargaze', 'apart', true, 30, 'Stargaze from two cities', 'Go outside at the same time and call while you find the same star.'],
  ['same-recipe', 'apart', false, 60, 'Cook the same recipe', 'Pick one dish, shop for it separately and cook it together on a video call.'],
  ['film-sync', 'apart', true, 120, 'Watch a film in sync', 'Press play on the count of three and keep a call open for the good parts.'],
  ['playlist-swap', 'apart', true, 30, 'Swap playlists', 'Pick ten songs for each other that say how your week went, then listen on a walk.'],
  ['letter', 'apart', true, 45, 'Write a real letter', 'Paper, a pen and a stamp. Post it the same day and guess when it arrives.'],
  ['sunrise-call', 'apart', true, 20, 'Sunrise call', 'Wake up early together and watch the sky change from two windows.'],
  ['museum-online', 'apart', true, 60, 'Walk a museum online', 'Pick a museum with a virtual tour and choose your favourite room.'],
  ['quiz-night', 'apart', true, 45, 'Quiz each other', 'Ten questions each about your own childhood. Loser plans the next date.'],
  ['picnic', 'together', false, 120, 'Picnic somewhere new', 'A park neither of you has been to, one blanket and food you both chose.'],
  ['street-food', 'together', false, 90, 'Street food crawl', 'Three stalls, one dish each, and you share everything.'],
  ['bookshop', 'together', false, 60, 'Choose each other a book', 'Twenty minutes in a bookshop. Buy the book the other one picked for you.'],
  ['long-walk', 'together', true, 90, 'A long walk with no plan', 'Leave the phones in your pockets and turn wherever looks interesting.'],
  ['sunset-spot', 'together', true, 45, 'Find a sunset spot', 'Somewhere high or by water. Go early and wait for it together.'],
  ['class', 'together', false, 120, 'Take a class together', 'Pottery, dance or cooking: something neither of you is good at yet.'],
  ['market', 'together', false, 90, 'Morning market', 'Go early, buy breakfast from three stalls and eat it on a bench.'],
  ['photo-walk', 'together', true, 60, 'Photo walk', 'Each of you takes ten photos of the other. Swap phones at the end.'],
  ['temple-or-park', 'together', true, 60, 'Somewhere quiet', 'A garden, a temple or a library. An hour of being near each other.'],
  ['cook-new', 'home', false, 90, 'Cook something new', 'A dish from a country neither of you has visited.'],
  ['blanket-fort', 'home', true, 60, 'Build a blanket fort', 'Every cushion in the house, fairy lights if you have them, and a film.'],
  ['game-night', 'home', true, 90, 'Game night', 'Cards, a board game or a puzzle, with a small prize for the winner.'],
  ['old-photos', 'home', true, 45, 'Go through old photos', 'Your phones from the year you met. Tell the story behind five of them.'],
  ['spa-night', 'home', false, 60, 'Spa night', 'Face masks, warm water for your feet and a playlist with no lyrics.'],
  ['dessert', 'home', false, 60, 'Make a dessert from scratch', 'Something that takes patience. Lick the spoon.'],
  ['plan-trip', 'home', true, 60, 'Plan a trip you will take', 'Pick a place, a month and a budget, and write the first day down.'],
  ['dance', 'home', true, 30, 'Dance in the kitchen', 'Three songs, lights low, no one watching.'],
  ['questions-36', 'home', true, 60, 'Thirty six questions', 'Take turns with questions that go a little deeper each time.'],
  ['breakfast-bed', 'home', false, 45, 'Breakfast in bed', 'Take turns: one of you cooks this week, the other next week.'],
  ['letters-future', 'home', true, 30, 'Letters to next year', 'Write each other a letter to open on your next anniversary.'],
];

// Each idea's picture (1 Dec 2026) lives in src/public/ideas/<id>.jpg and is served at /media/ideas/<id>.jpg.
// An idea without a file gets no `image`, so the card falls back to text rather than a broken picture.
const fs = require('fs');
const path = require('path');
const imageFor = (id) => (fs.existsSync(path.join(__dirname, '..', 'public', 'ideas', `${id}.jpg`)) ? `/media/ideas/${id}.jpg` : undefined);

module.exports = IDEAS.map(([id, kind, free, minutes, title, text]) => ({ id, kind, free, minutes, title, text, image: imageFor(id) }));
