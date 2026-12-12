#!/usr/bin/env node
// Staging and test stand-in for curl (capabilities/providers/video/feeds.js): answers the one fixed command line the
// feed builds, for the MOCK feed only, without any network. Never part of a release; a feed file may name it only
// because its addresses are on .invalid hosts (feeds-config.js).
//   node fake-curl.mjs <the feed's curl arguments>
// The page: new video numbers every time it is asked for (letters of the clock), so a video an earlier replay watched
// never stands in the way of the next. In order: one whose metadata takes four seconds, one that takes twelve (fake-ytdlp.mjs
// `SLOWISH`, `LATER`), one over the length limit, and an entry without its fields.
// The copy of the cookies must be in the working directory, a regular file of mode 0600; one containing MOCK-EXPIRED is
// answered as signed out.
// `--mock-feed` alone prints operator/providers/video-feeds.json without its `curl` (what staging completes and writes).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MOCK_FEED = Object.freeze({
  schemaVersion: 1, site: 'MOCK', url: 'https://feed.video.mock.invalid/newest?kind=video', link: 'https://video.mock.invalid/v/{id}',
  items: 'mock.list', fields: { id: 'deep.number', title: 'deep.name', uploader: 'by.name', duration: 'deep.length' },
  code: 'result', okCodes: [0], loginCodes: [1], blockedCodes: [2], blockedHttp: [412],
});

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), after = name => args[args.indexOf(name) + 1];
  if (args.length === 1 && args[0] === '--mock-feed') { process.stdout.write(JSON.stringify(MOCK_FEED) + '\n'); process.exit(0); }
  const refuse = line => { process.stderr.write(`MOCK-USAGE ${line}\n`); process.exit(2); };
  if (args[0] !== '-q' || after('--proto') !== '=https' || after('--max-redirs') !== '0' || !args.includes('--max-time') || !args.includes('--max-filesize') || args.some(arg => /^(-A|--user-agent|-H|--header|-L|--location)/.test(arg))) refuse('unexpected options');
  if (args.at(-2) !== '--url' || args.at(-1) !== MOCK_FEED.url) refuse('unsupported address');
  let stat; try { stat = fs.lstatSync('cookies.txt'); } catch { refuse('no cookie file'); }
  if (after('--cookie') !== 'cookies.txt' || !stat.isFile() || (stat.mode & 0o777) !== 0o600) refuse('cookie file not a private copy in the working directory');
  const jar = fs.readFileSync('cookies.txt', 'utf8'), now = [...String(Date.now())].map(digit => 'KMNPQRTVWX'[digit]).join('');
  const entry = (id, length) => ({ deep: { number: id, name: `MOCK 视频 ${id}`, length }, by: { name: 'MOCK-UP' } });
  const answer = jar.includes('MOCK-EXPIRED') ? { result: 1 } : { result: 0, mock: { list: [entry(`MOCKSLOWISHFEED${now}`, '01:35'), entry(`MOCKLATERFEED${now}`, '01:35'), entry(`MOCKLONGFEED${now}`, '24:00:00'), { deep: null }] } };
  process.stdout.write(JSON.stringify(answer) + '\n200');
}
