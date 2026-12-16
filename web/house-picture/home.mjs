// What the picture is told about a home, and where each thing hangs. No browser in here.
import { ELSEWHERE, extraRooms, roomOf } from '../map/rooms.mjs';
import { safeLang } from './texts.mjs';

const MAX_NAME = 120; // a tag is cut long before; this only keeps a wrong document small
const text = (value, most = MAX_NAME) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, most) : '');

/**
 * The home to draw: what the server put into the page, or the built-in sample when it put nothing there. Only the
 * fields the picture uses are kept, and a wrong shape never stops the drawing.
 * @param {unknown} given window.__HOUSE__ @param {object} sample
 * @returns {{given: boolean, title: string, lang: string, date: string | null, items: {name: string, place: string, held_by: string | null, count: number | null}[]}}
 */
export function readHouse(given, sample) {
  const real = Boolean(given) && typeof given === 'object' && Array.isArray(given.items);
  const from = real ? given : sample;
  return {
    given: real,
    title: text(from.title),
    lang: safeLang(from.lang),
    date: typeof from.date === 'string' ? from.date : null,
    items: from.items
      .filter((item) => item && typeof item === 'object' && text(item.name))
      .map((item) => ({
        name: text(item.name),
        place: text(item.place, 200),
        held_by: text(item.held_by, 60) || null,
        count: Number.isInteger(item.count) && item.count >= 0 ? item.count : null,
      })),
  };
}

/**
 * Where every thing hangs, as on the live map: a thing somebody has is outside the front door whatever its place is, a
 * room the house has no space left for and a place that is no room are "elsewhere".
 * @param {{name: string, place: string, held_by: string | null}[]} items
 * @returns {{extra: {id: string, name: string, kind: string}[], spots: Record<string, object[]>, counts: Record<string, number>, storeys: number, perStorey: number[]}}
 *   storeys and perStorey: how many storeys the house grew by (as web/map/House.jsx builds them) and the fullest room of each
 */
export function arrange(items) {
  const extra = extraRooms(items);
  const known = new Set(extra.map((room) => room.id));
  const spots = {};
  for (const item of items) {
    const room = roomOf(item.place);
    const spot = item.held_by ? 'door' : room.startsWith('x:') && !known.has(room) ? ELSEWHERE.id : room;
    (spots[spot] ??= []).push(item);
  }
  const counts = Object.fromEntries(Object.entries(spots).map(([id, list]) => [id, list.length]));
  const n = extra.length, top = n > 3 ? Math.ceil(n / 2) : n;
  const storeys = n > 3 ? 2 : Math.min(n, 1);
  const full = (rooms) => Math.max(0, ...rooms.map((room) => counts[room.id] ?? 0));
  return { extra, spots, counts, storeys, perStorey: [full(extra.slice(0, top)), full(extra.slice(top))].slice(0, storeys) };
}
