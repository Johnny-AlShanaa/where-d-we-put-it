// Which places hold food, which one is a shopping list, and when two names mean the same food. Read by the brain (what is
// said to the model) and by the items (what is bought is off the list), in the languages the app greets in.

const FOOD_PLACES = new RegExp(
  [
    String.raw`(?<!\p{L})(?:fridge|refrigerator|freezer|pantry|larder)(?!\p{L})`,
    String.raw`(?:k\u00fchl|gefrier|tiefk\u00fchl|vorrats)(?:schrank|truhe|fach|kammer|regal)|speisekammer`,
    String.raw`(?<!\p{L})(?:nevera|frigor\u00edfico|refrigerador|heladera|congelador|despensa|alacena)(?!\p{L})`,
    String.raw`(?<!\p{L})(?:frigo|r\u00e9frig\u00e9rateur|cong\u00e9lateur|garde-manger|placard)(?!\p{L})`,
    String.raw`\u0628\u0631\u0627\u062f|\u062b\u0644\u0627\u062c|\u0641\u0631\u064a\u0632\u0631|\u0645\u0648\u0646\u0629`,
  ].join('|'),
  'iu',
);
const SHOPPING_LIST =
  /(?:shopping|grocery) list|einkaufs?(?:liste|zettel)|lista de (?:la )?compras?|liste (?:de|des) courses|(?:\u0642\u0627\u0626\u0645\u0629|\u0644\u0627\u0626\u062d\u0629) (?:\u0627\u0644)?(?:\u062a\u0633\u0648\u0642|\u0645\u0634\u062a\u0631\u064a\u0627\u062a|\u0634\u0631\u0627\u0621)/iu;

/** A fridge, a freezer or a pantry, alone or in a longer text ("kitchen, fridge", "this is our pantry"). */
export const namesFoodPlace = (value) => FOOD_PLACES.test(String(value ?? ''));

/** A place that is a shopping list: what is "there" is not at home yet. */
export const isShoppingList = (place) => SHOPPING_LIST.test(String(place ?? ''));

/** The same for "Eggs" and "egg", "strawberries" and "strawberry": letter case and the plural do not matter. */
export const foodKey = (name) =>
  String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/ies$/, 'y').replace(/(?<=[oxz]|ss|ch|sh)es$|(?<=[^s])s$/, '');
