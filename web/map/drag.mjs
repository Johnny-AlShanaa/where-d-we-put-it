// Picking up a tag with a mouse or a finger. A plain click stays a click: with a mouse the drag begins after 6 px, with a
// finger after a short hold (moving earlier means scrolling). While a tag is held the page does not scroll.
const START_PX = 6;
const HOLD_MS = 250;

/**
 * @param {{onStart: (item, at) => void, onMove: (at) => void, onEnd: (room: string | null) => void}} on
 *   at: {x, y, room}; room: the id of the room under the pointer. onEnd(null): dropped outside, or cancelled
 * @returns {(event: PointerEvent, item: object) => void} for onPointerDown of a tag
 */
export function createDrag({ onStart, onMove, onEnd }) {
  const at = (e) => ({ x: e.clientX, y: e.clientY, room: document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-room]')?.dataset.room ?? null });

  return function press(down, item) {
    if (!down.isPrimary || down.button !== 0) return;
    const finger = down.pointerType !== 'mouse';
    let held = false;
    let timer = finger ? setTimeout(() => begin(down), HOLD_MS) : null;

    function begin(e) {
      held = true;
      navigator.vibrate?.(12);
      onStart(item, at(e));
    }
    function move(e) {
      if (e.pointerId !== down.pointerId) return;
      const far = Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > START_PX;
      if (held) onMove(at(e));
      else if (far && finger) stop(); // scrolling
      else if (far) begin(e);
    }
    function up(e) {
      if (e.pointerId !== down.pointerId) return;
      const was = held;
      stop();
      if (!was) return;
      // the click that follows a drop on the same tag is not a click
      addEventListener('click', noClick, { capture: true, once: true });
      setTimeout(() => removeEventListener('click', noClick, { capture: true }), 60);
      onEnd(e.type === 'pointerup' ? at(e).room : null);
    }
    const noClick = (e) => { e.preventDefault(); e.stopPropagation(); };
    const noScroll = (e) => { if (held) e.preventDefault(); };
    const key = (e) => {
      if (e.key !== 'Escape' || !held) return;
      stop();
      onEnd(null);
    };
    function stop() {
      clearTimeout(timer);
      timer = null;
      held = false;
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      removeEventListener('touchmove', noScroll);
      removeEventListener('contextmenu', noScroll);
      removeEventListener('keydown', key, true);
    }
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
    addEventListener('touchmove', noScroll, { passive: false });
    addEventListener('contextmenu', noScroll); // a long press on Android opens a menu
    addEventListener('keydown', key, true);
  };
}
