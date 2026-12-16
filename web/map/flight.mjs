// A tag that changed its room flies there, so one sees that the text did something. Plain DOM and the Web Animations
// API: React draws the new state at once, this only plays the way from the old spot to the new one.
import { giftMarkup } from './gift.mjs';

const MS = 900;

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const centre = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const tagOf = (id) => document.querySelector(`[data-tag="${CSS.escape(id)}"]`);
const spotIn = (room) => document.querySelector(`[data-room="${room}"] .h-content`) ?? document.querySelector(`[data-room="${room}"]`);

/** Where a thing hangs right now, in page coordinates (the page can scroll before it flies). */
export function spotOf(id, room) {
  const el = tagOf(id) ?? spotIn(room);
  if (!el) return null;
  const { x, y } = centre(el.getBoundingClientRect());
  return { x: x + scrollX, y: y + scrollY };
}

/** Where a message comes from: the middle of the message bar, in page coordinates. */
export function barSpot() {
  const bar = document.querySelector('.bar');
  if (!bar) return null;
  const { x, y } = centre(bar.getBoundingClientRect());
  return { x: x + scrollX, y: y + scrollY };
}

/** The house may be growing a storey for this room: wait until it stands, else the tag lands beside its hook. */
const houseStands = () =>
  Promise.race([
    wait(900),
    Promise.allSettled(document.getAnimations().filter((a) => a.effect?.target?.closest?.('.h-scene') && a.effect.getComputedTiming().endTime < 900).map((a) => a.finished)),
  ]);

/** Bring a room into view when it is not, and wait until the page stands still. */
async function showRoom(room) {
  const el = document.querySelector(`[data-room="${room}"]`);
  if (!el) return;
  const r = el.getBoundingClientRect();
  const bar = document.querySelector('.bar')?.getBoundingClientRect().top ?? innerHeight;
  if (r.top >= 0 && r.bottom <= Math.min(innerHeight, bar)) return;
  el.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
  await wait(reducedMotion() ? 0 : 420);
}

/**
 * Fly a thing from `from` (spotOf before the change) to where it hangs now.
 * @param {{id: string, name: string, secret?: boolean, room: string, from: {x: number, y: number} | null, follow: boolean}} flight
 *   secret: the tag carries the present of a secret thing, the flying copy too
 *   follow: the page may scroll to the room (the person just wrote the text; not for somebody else's change)
 */
export async function fly({ id, name, secret = false, room, from, follow }) {
  const real = tagOf(id);
  if (real) real.style.visibility = 'hidden'; // until it has landed
  try {
    await houseStands();
    if (follow) await showRoom(room);
    const end = tagOf(id) ?? spotIn(room);
    if (!end || !from || reducedMotion()) return;
    const to = centre(end.getBoundingClientRect());
    const dx = from.x - scrollX - to.x;
    const dy = from.y - scrollY - to.y;
    const copy = document.createElement('div');
    copy.className = 'tag is-flying';
    copy.setAttribute('aria-hidden', 'true');
    copy.innerHTML = `<span class="paper"><span class="hole"></span>${secret ? `<span class="name-row">${giftMarkup()}<span class="word"></span></span>` : '<span class="word"></span>'}</span>`;
    copy.querySelector('.word').textContent = name;
    copy.style.left = `${to.x}px`;
    copy.style.top = `${to.y}px`;
    document.body.append(copy);
    const at = (x, y, turn, size) => ({ transform: `translate(-50%, -50%) translate(${x}px, ${y}px) rotate(${turn}deg) scale(${size})` });
    const lift = Math.min(dy, 0) - 90 - Math.abs(dx) * 0.12; // the top of the arc: above the higher end
    await copy.animate(
      [
        { ...at(dx, dy, 0, 1), easing: 'cubic-bezier(.3, 0, .5, 1)' },
        { ...at(dx * 0.5, lift, dx > 0 ? -10 : 10, 1.25), offset: 0.5, easing: 'cubic-bezier(.5, 0, .7, 1)' },
        at(0, 0, 0, 1),
      ],
      { duration: MS, fill: 'forwards' },
    ).finished;
    copy.remove();
  } finally {
    const landed = tagOf(id);
    if (real) real.style.visibility = '';
    if (landed) landed.style.visibility = '';
    if (!reducedMotion()) {
      landed?.animate([{ rotate: '9deg' }, { rotate: '-6deg' }, { rotate: '3deg' }, { rotate: '-1deg' }, { rotate: '0deg' }], { duration: 800, easing: 'ease-out' });
    }
    const el = document.querySelector(`[data-room="${room}"]`);
    if (el) {
      el.dataset.landed = '';
      setTimeout(() => delete el.dataset.landed, 1400);
    }
  }
}
