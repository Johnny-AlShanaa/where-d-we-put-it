// The small wrapped present on the tag of a secret thing: one drawing, kept as data so the page (JSX) and the flying copy
// of a tag (plain DOM) draw the same one. Teal box, amber ribbon, ink outline on the bow: the palette of the page.
export const GIFT_SHAPES = [
  ['g-bow', 'M8 5.3C6.6 1.7 3.5 2.2 4.3 4.3C4.7 5.3 6.4 5.4 8 5.3ZM8 5.3C9.4 1.7 12.5 2.2 11.7 4.3C11.3 5.3 9.6 5.4 8 5.3Z'],
  ['g-box', 'M2.8 5.3H13.2A.8.8 0 0 1 14 6.1V8A.8.8 0 0 1 13.2 8.8H2.8A.8.8 0 0 1 2 8V6.1A.8.8 0 0 1 2.8 5.3Z'],
  ['g-box', 'M3.8 9.5H12.2A.8.8 0 0 1 13 10.3V14.2A.8.8 0 0 1 12.2 15H3.8A.8.8 0 0 1 3 14.2V10.3A.8.8 0 0 1 3.8 9.5Z'],
  ['g-rib', 'M7 5.3H9V15H7Z'],
];

/** The present as markup for code that builds its DOM by hand. Static: nothing from outside goes into it. */
export const giftMarkup = () =>
  `<svg class="gift" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${GIFT_SHAPES.map(([cls, d]) => `<path class="${cls}" d="${d}"/>`).join('')}</svg>`;
