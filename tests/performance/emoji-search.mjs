import { emojiChoices } from '../../web/messages/reaction-popovers.js';

for (let pass = 0; pass < 5; pass++) {
  const start = performance.now();
  let n = 0;
  for (let i = 0; i < 20; i++)
    for (const q of ['s', 'sm', 'smi', 'smil', 'smile', '👋', 'abc'])
      n += emojiChoices(q, 'popular').length;
  console.log(JSON.stringify({ matches: n, queries: 140, ms: performance.now() - start }));
}
